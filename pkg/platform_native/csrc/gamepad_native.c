#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include "gamepad_native_internal.h"

#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#ifdef __linux__
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <sys/ioctl.h>
#include <linux/input.h>
#ifndef SYN_DROPPED
#define SYN_DROPPED 3
#endif
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <xinput.h>
#endif

static void reset_slot_fields(BpnPadSlot *s) {
    memset(s, 0, sizeof(*s));
    s->fd = -1;
    s->event_num = -1;
    s->ff_id = -1;
}

static float norm_stick(int32_t raw, const BpnAxisCal *cal) {
    int32_t mn = cal->valid ? cal->min_v : -32768;
    int32_t mx = cal->valid ? cal->max_v : 32767;
    if (mx <= mn) return 0.0f;
    if (mn == -32768 && mx == 32767) {
        if (raw == 0) return 0.0f;
        float v = raw < 0 ? ((float)raw / 32768.0f) : ((float)raw / 32767.0f);
        return bpn_clamp_signed_finite(v);
    }
    float mid = 0.5f * ((float)mn + (float)mx);
    float half = 0.5f * ((float)mx - (float)mn);
    if (half < 1.0f) return 0.0f;
    float v = ((float)raw - mid) / half;
    return bpn_clamp_signed_finite(v);
}

static float norm_trigger(int32_t raw, const BpnAxisCal *cal) {
    int32_t mn = cal->valid ? cal->min_v : 0;
    int32_t mx = cal->valid ? cal->max_v : 255;
    if (mx <= mn) return 0.0f;
    float v = ((float)raw - (float)mn) / ((float)mx - (float)mn);
    return bpn_clamp_unit_finite(v);
}

static void apply_evdev_event(BpnPadSlot *s, uint16_t type, uint16_t code, int32_t value) {
    if (type == 1u) {
        uint32_t bit = 0u;
        switch (code) {
            case 304: bit = BPN_PAD_SOUTH; break;
            case 305: bit = BPN_PAD_EAST; break;
            case 307:
                bit = s->use_cardinal_xy ? BPN_PAD_NORTH : BPN_PAD_WEST;
                break;
            case 308:
                bit = s->use_cardinal_xy ? BPN_PAD_WEST : BPN_PAD_NORTH;
                break;
            case 310: bit = BPN_PAD_LB; break;
            case 311: bit = BPN_PAD_RB; break;
            case 312:
                if (!s->has_analog_lt) s->lt = value ? 1.0f : 0.0f;
                return;
            case 313:
                if (!s->has_analog_rt) s->rt = value ? 1.0f : 0.0f;
                return;
            case 314: bit = BPN_PAD_SELECT; break;
            case 315: bit = BPN_PAD_START; break;
            case 317: bit = BPN_PAD_LSTICK; break;
            case 318: bit = BPN_PAD_RSTICK; break;
            case 544: bit = BPN_PAD_DPAD_UP; break;
            case 545: bit = BPN_PAD_DPAD_DOWN; break;
            case 546: bit = BPN_PAD_DPAD_LEFT; break;
            case 547: bit = BPN_PAD_DPAD_RIGHT; break;
            default: break;
        }
        if (bit != 0u) {
            if (value != 0) s->buttons |= bit;
            else s->buttons &= ~bit;
        }
    } else if (type == 3u) {
        switch (code) {
            case 0: s->lx = norm_stick(value, &s->ax_lx); break;
            case 1: s->ly = norm_stick(value, &s->ax_ly); break;
            case 2: s->has_analog_lt = 1; s->lt = norm_trigger(value, &s->ax_lt); break;
            case 3: s->rx = norm_stick(value, &s->ax_rx); break;
            case 4: s->ry = norm_stick(value, &s->ax_ry); break;
            case 5: s->has_analog_rt = 1; s->rt = norm_trigger(value, &s->ax_rt); break;
            case 16:
                s->buttons &= ~(BPN_PAD_DPAD_LEFT | BPN_PAD_DPAD_RIGHT);
                if (value < 0) s->buttons |= BPN_PAD_DPAD_LEFT;
                else if (value > 0) s->buttons |= BPN_PAD_DPAD_RIGHT;
                break;
            case 17:
                s->buttons &= ~(BPN_PAD_DPAD_UP | BPN_PAD_DPAD_DOWN);
                if (value < 0) s->buttons |= BPN_PAD_DPAD_UP;
                else if (value > 0) s->buttons |= BPN_PAD_DPAD_DOWN;
                break;
            default: break;
        }
    }
}

#ifdef __linux__
static int bpn_ioctl_retry(int fd, unsigned long req, void *arg) {
    int r;
    do {
        r = ioctl(fd, req, arg);
    } while (r < 0 && errno == EINTR);
    return r;
}

static int bpn_ioctl_int_retry(int fd, unsigned long req, int arg) {
    int r;
    do {
        r = ioctl(fd, req, arg);
    } while (r < 0 && errno == EINTR);
    return r;
}

static ssize_t bpn_write_retry(int fd, const void *buf, size_t len) {
    ssize_t r;
    do {
        r = write(fd, buf, len);
    } while (r < 0 && errno == EINTR);
    return r;
}

static int test_bit_u8(const uint8_t *arr, int bit) {
    return (arr[bit / 8] >> (bit % 8)) & 1;
}

static int query_axis(int fd, int abs_code, BpnAxisCal *out) {
    struct input_absinfo info;
    memset(&info, 0, sizeof(info));
    if (bpn_ioctl_retry(fd, EVIOCGABS(abs_code), &info) == 0 && info.maximum > info.minimum) {
        out->min_v = info.minimum;
        out->max_v = info.maximum;
        out->flat = info.flat;
        out->valid = 1;
        return 1;
    }
    out->valid = 0;
    return 0;
}

static int detect_cardinal_xy(int fd) {
    struct input_id id;
    memset(&id, 0, sizeof(id));
    if (bpn_ioctl_retry(fd, EVIOCGID, &id) == 0) {
        /* Sony (hid-sony/hid-playstation), Nintendo (hid-nintendo), Google Stadia follow cardinal BTN_NORTH/BTN_WEST. */
        if (id.vendor == 0x054cu || id.vendor == 0x057eu || id.vendor == 0x18d1u) {
            return 1;
        }
    }
    char name[128];
    memset(name, 0, sizeof(name));
    if (bpn_ioctl_retry(fd, EVIOCGNAME(sizeof(name) - 1u), name) >= 0) {
        if (strstr(name, "DualSense") || strstr(name, "DualShock") ||
            strstr(name, "PLAYSTATION") || strstr(name, "Nintendo") ||
            strstr(name, "Pro Controller") || strstr(name, "Joy-Con")) {
            return 1;
        }
    }
    /* Default to XInput/xpad convention: BTN_X (307) = WEST, BTN_Y (308) = NORTH. */
    return 0;
}

static void resync_evdev_slot(BpnPadSlot *s) {
    if (!s || s->fd < 0) return;
    s->buttons = 0u;
    if (!s->has_analog_lt) s->lt = 0.0f;
    if (!s->has_analog_rt) s->rt = 0.0f;

    uint8_t key_state[(KEY_MAX / 8) + 1];
    memset(key_state, 0, sizeof(key_state));
    if (bpn_ioctl_retry(s->fd, EVIOCGKEY(sizeof(key_state)), key_state) >= 0) {
        static const uint16_t k_codes[] = {
            304u, 305u, 307u, 308u, 310u, 311u, 312u, 313u,
            314u, 315u, 317u, 318u, 544u, 545u, 546u, 547u
        };
        for (size_t i = 0; i < sizeof(k_codes) / sizeof(k_codes[0]); ++i) {
            uint16_t code = k_codes[i];
            if (code <= KEY_MAX && test_bit_u8(key_state, code)) {
                apply_evdev_event(s, EV_KEY, code, 1);
            }
        }
    }

    uint8_t abs_bits[(ABS_MAX / 8) + 1];
    memset(abs_bits, 0, sizeof(abs_bits));
    int have_abs_bits = (bpn_ioctl_retry(s->fd, EVIOCGBIT(EV_ABS, sizeof(abs_bits)), abs_bits) >= 0);

    static const uint16_t a_codes[] = {
        ABS_X, ABS_Y, ABS_Z, ABS_RX, ABS_RY, ABS_RZ, ABS_HAT0X, ABS_HAT0Y
    };
    for (size_t i = 0; i < sizeof(a_codes) / sizeof(a_codes[0]); ++i) {
        uint16_t code = a_codes[i];
        if ((code == ABS_X && !s->ax_lx.valid) ||
            (code == ABS_Y && !s->ax_ly.valid) ||
            (code == ABS_Z && !s->ax_lt.valid) ||
            (code == ABS_RX && !s->ax_rx.valid) ||
            (code == ABS_RY && !s->ax_ry.valid) ||
            (code == ABS_RZ && !s->ax_rt.valid) ||
            ((code == ABS_HAT0X || code == ABS_HAT0Y) &&
             (!have_abs_bits || code > ABS_MAX || !test_bit_u8(abs_bits, code)))) {
            continue;
        }
        struct input_absinfo info;
        memset(&info, 0, sizeof(info));
        if (bpn_ioctl_retry(s->fd, EVIOCGABS(code), &info) == 0) {
            apply_evdev_event(s, EV_ABS, code, info.value);
        }
    }
}

static int is_evdev_gamepad(int fd) {
    uint8_t ev_bits[(EV_MAX / 8) + 1];
    uint8_t key_bits[(KEY_MAX / 8) + 1];
    uint8_t abs_bits[(ABS_MAX / 8) + 1];
    memset(ev_bits, 0, sizeof(ev_bits));
    memset(key_bits, 0, sizeof(key_bits));
    memset(abs_bits, 0, sizeof(abs_bits));

    if (bpn_ioctl_retry(fd, EVIOCGBIT(0, sizeof(ev_bits)), ev_bits) < 0) return 0;
    if (!test_bit_u8(ev_bits, EV_KEY)) return 0;
    if (bpn_ioctl_retry(fd, EVIOCGBIT(EV_KEY, sizeof(key_bits)), key_bits) < 0) return 0;

    int has_gamepad_btn = test_bit_u8(key_bits, BTN_SOUTH) || test_bit_u8(key_bits, BTN_GAMEPAD) || test_bit_u8(key_bits, BTN_TRIGGER);
    if (!has_gamepad_btn) return 0;

    if (test_bit_u8(ev_bits, EV_ABS)) {
        if (bpn_ioctl_retry(fd, EVIOCGBIT(EV_ABS, sizeof(abs_bits)), abs_bits) >= 0) {
            if (test_bit_u8(abs_bits, ABS_X) && test_bit_u8(abs_bits, ABS_Y)) return 1;
        }
    }
    return has_gamepad_btn;
}

static void close_slot(BpnPadSlot *s) {
    if (s->fd >= 0) {
        if (s->has_rumble && s->ff_id >= 0) {
            (void)bpn_ioctl_int_retry(s->fd, EVIOCRMFF, s->ff_id);
        }
        close(s->fd);
    }
    reset_slot_fields(s);
}

static void try_open_evdev_node(BpnGamepadMgr *m, int ev, uint32_t blocked_mask) {
    int already = 0;
    int free_slot = -1;
    for (int i = 0; i < BPN_MAX_PADS; i++) {
        if (m->slots[i].fd >= 0 && m->slots[i].event_num == ev) {
            already = 1;
            break;
        }
        if (free_slot < 0 && !m->slots[i].connected && m->slots[i].fd < 0 &&
            (blocked_mask & (1u << (uint32_t)i)) == 0u) {
            free_slot = i;
        }
    }
    if (already || free_slot < 0) return;

    char path[64];
    snprintf(path, sizeof(path), "/dev/input/event%d", ev);
    int can_write = 1;
    int fd;
    do {
        fd = open(path, O_RDWR | O_NONBLOCK | O_CLOEXEC);
    } while (fd < 0 && errno == EINTR);
    if (fd < 0) {
        can_write = 0;
        do {
            fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        } while (fd < 0 && errno == EINTR);
    }
    if (fd < 0) return;

    if (!is_evdev_gamepad(fd)) {
        close(fd);
        return;
    }

    BpnPadSlot *s = &m->slots[free_slot];
    reset_slot_fields(s);
    s->fd = fd;
    s->event_num = ev;
    s->connected = 1;
    s->use_cardinal_xy = detect_cardinal_xy(fd);

    query_axis(fd, ABS_X, &s->ax_lx);
    query_axis(fd, ABS_Y, &s->ax_ly);
    query_axis(fd, ABS_RX, &s->ax_rx);
    query_axis(fd, ABS_RY, &s->ax_ry);
    s->has_analog_lt = query_axis(fd, ABS_Z, &s->ax_lt);
    s->has_analog_rt = query_axis(fd, ABS_RZ, &s->ax_rt);

    if (can_write) {
        uint8_t ff_bits[(FF_MAX / 8) + 1];
        memset(ff_bits, 0, sizeof(ff_bits));
        if (bpn_ioctl_retry(fd, EVIOCGBIT(EV_FF, sizeof(ff_bits)), ff_bits) >= 0) {
            if (test_bit_u8(ff_bits, FF_RUMBLE)) {
                s->has_rumble = 1;
            }
        }
    }

    /* Populate initial axis/button state for already-held inputs at connect time. */
    resync_evdev_slot(s);
}

static void scan_evdev_devices(BpnGamepadMgr *m) {
    uint32_t blocked = m->pending_vacated_mask;
    m->pending_vacated_mask = 0u;
    DIR *dir = opendir("/dev/input");
    if (!dir) return;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        if (strncmp(ent->d_name, "event", 5) != 0) continue;
        const char *num_str = ent->d_name + 5;
        if (num_str[0] < '0' || num_str[0] > '9') continue;
        char *endp = NULL;
        long ev = strtol(num_str, &endp, 10);
        if (!endp || *endp != '\0' || ev < 0 || ev > 65535) continue;
        try_open_evdev_node(m, (int)ev, blocked);
    }
    closedir(dir);
}
#endif

#ifdef _WIN32
static float norm_xinput_axis(SHORT raw) {
    float v = raw < 0 ? ((float)raw / 32768.0f) : ((float)raw / 32767.0f);
    return bpn_clamp_signed_finite(v);
}

static void poll_xinput_slots(BpnGamepadMgr *m) {
    uint64_t now = (uint64_t)GetTickCount64();
    uint32_t blocked = m->pending_vacated_mask;
    m->pending_vacated_mask = 0u;
    for (DWORD i = 0; i < BPN_MAX_PADS; ++i) {
        BpnPadSlot *s = &m->slots[i];
        if (s->synthetic) continue;
        if ((blocked & (1u << (uint32_t)i)) != 0u) continue;
        if (s->rumble_active && now >= s->rumble_end_tick) {
            XINPUT_VIBRATION vib;
            vib.wLeftMotorSpeed = 0;
            vib.wRightMotorSpeed = 0;
            (void)XInputSetState(i, &vib);
            s->rumble_active = 0;
        }
        XINPUT_STATE st;
        memset(&st, 0, sizeof(st));
        if (XInputGetState(i, &st) == ERROR_SUCCESS) {
            WORD b = st.Gamepad.wButtons;
            uint32_t mask = 0u;
            if (b & XINPUT_GAMEPAD_A)              mask |= BPN_PAD_SOUTH;
            if (b & XINPUT_GAMEPAD_B)              mask |= BPN_PAD_EAST;
            if (b & XINPUT_GAMEPAD_X)              mask |= BPN_PAD_WEST;
            if (b & XINPUT_GAMEPAD_Y)              mask |= BPN_PAD_NORTH;
            if (b & XINPUT_GAMEPAD_LEFT_SHOULDER)  mask |= BPN_PAD_LB;
            if (b & XINPUT_GAMEPAD_RIGHT_SHOULDER) mask |= BPN_PAD_RB;
            if (b & XINPUT_GAMEPAD_BACK)           mask |= BPN_PAD_SELECT;
            if (b & XINPUT_GAMEPAD_START)          mask |= BPN_PAD_START;
            if (b & XINPUT_GAMEPAD_LEFT_THUMB)     mask |= BPN_PAD_LSTICK;
            if (b & XINPUT_GAMEPAD_RIGHT_THUMB)    mask |= BPN_PAD_RSTICK;
            if (b & XINPUT_GAMEPAD_DPAD_UP)        mask |= BPN_PAD_DPAD_UP;
            if (b & XINPUT_GAMEPAD_DPAD_DOWN)      mask |= BPN_PAD_DPAD_DOWN;
            if (b & XINPUT_GAMEPAD_DPAD_LEFT)      mask |= BPN_PAD_DPAD_LEFT;
            if (b & XINPUT_GAMEPAD_DPAD_RIGHT)     mask |= BPN_PAD_DPAD_RIGHT;
            s->connected = 1;
            s->has_rumble = 1;
            s->buttons = mask;
            s->lx = bpn_clamp_signed_finite(norm_xinput_axis(st.Gamepad.sThumbLX));
            /* Match Linux evdev convention: stick up = -1.0 */
            s->ly = bpn_negate_axis(norm_xinput_axis(st.Gamepad.sThumbLY));
            s->rx = bpn_clamp_signed_finite(norm_xinput_axis(st.Gamepad.sThumbRX));
            s->ry = bpn_negate_axis(norm_xinput_axis(st.Gamepad.sThumbRY));
            s->lt = bpn_clamp_unit_finite((float)st.Gamepad.bLeftTrigger / 255.0f);
            s->rt = bpn_clamp_unit_finite((float)st.Gamepad.bRightTrigger / 255.0f);
        } else {
            s->connected = 0;
            s->has_rumble = 0;
            s->rumble_active = 0;
            s->buttons = 0u;
            s->lx = s->ly = s->rx = s->ry = s->lt = s->rt = 0.0f;
        }
    }
}
#endif

static void release_slot(BpnPadSlot *s, uint32_t slot) {
#ifdef __linux__
    (void)slot;
    close_slot(s);
#elif defined(__APPLE__)
    (void)slot;
    bpn_pad_mac_release_slot(s);
    reset_slot_fields(s);
#elif defined(_WIN32)
    if (s->connected && !s->synthetic && s->rumble_active) {
        XINPUT_VIBRATION vib;
        vib.wLeftMotorSpeed = 0;
        vib.wRightMotorSpeed = 0;
        (void)XInputSetState((DWORD)slot, &vib);
    }
    reset_slot_fields(s);
#else
    (void)slot;
    reset_slot_fields(s);
#endif
}

static BpnGamepadMgr *alloc_gamepad_mgr(void) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)calloc(1, sizeof(BpnGamepadMgr));
    if (!m) return NULL;
    for (int i = 0; i < BPN_MAX_PADS; i++) {
        m->slots[i].fd = -1;
        m->slots[i].event_num = -1;
        m->slots[i].ff_id = -1;
    }
    return m;
}

uint64_t bpn_pad_init(void) {
    BpnGamepadMgr *m = alloc_gamepad_mgr();
    if (!m) return 0;
#ifdef __linux__
    scan_evdev_devices(m);
    m->scan_countdown = 60u;
#elif defined(_WIN32)
    poll_xinput_slots(m);
#elif defined(__APPLE__)
    bpn_pad_mac_init(m);
#endif
    return (uint64_t)(uintptr_t)m;
}

uint64_t bpn_pad_init_synthetic(void) {
    BpnGamepadMgr *m = alloc_gamepad_mgr();
    if (!m) return 0;
    m->synthetic_only = 1;
    return (uint64_t)(uintptr_t)m;
}

void bpn_pad_shutdown(uint64_t mgr_h) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m) return;
#ifdef __linux__
    for (int i = 0; i < BPN_MAX_PADS; i++) {
        close_slot(&m->slots[i]);
    }
#elif defined(_WIN32)
    if (!m->synthetic_only) {
        for (DWORD i = 0; i < BPN_MAX_PADS; ++i) {
            if (m->slots[i].connected && !m->slots[i].synthetic) {
                XINPUT_VIBRATION vib;
                vib.wLeftMotorSpeed = 0;
                vib.wRightMotorSpeed = 0;
                (void)XInputSetState(i, &vib);
            }
        }
    }
#elif defined(__APPLE__)
    bpn_pad_mac_shutdown(m);
#endif
    free(m);
}

void bpn_pad_poll(uint64_t mgr_h) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || m->synthetic_only) return;
#ifdef __linux__
    int had_pending_vacancy = (m->pending_vacated_mask != 0u);
    if (had_pending_vacancy || m->scan_countdown == 0u) {
        scan_evdev_devices(m);
        m->scan_countdown = had_pending_vacancy ? 0u : 60u;
    } else {
        m->scan_countdown--;
    }

    for (int i = 0; i < BPN_MAX_PADS; i++) {
        BpnPadSlot *s = &m->slots[i];
        if (s->fd < 0) continue;
        struct input_event evs[32];
        for (;;) {
            ssize_t n = read(s->fd, evs, sizeof(evs));
            if (n < 0) {
                if (errno == EINTR) continue;
                if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                if (errno == ENODEV || errno == EIO) {
                    close_slot(s);
                    m->scan_countdown = 0u;
                }
                break;
            }
            if (n == 0) break;
            size_t count = (size_t)n / sizeof(struct input_event);
            for (size_t k = 0; k < count; k++) {
                if (evs[k].type == EV_SYN) {
                    if (evs[k].code == SYN_DROPPED) {
                        s->sync_dropped = 1;
                    } else if (evs[k].code == SYN_REPORT && s->sync_dropped) {
                        s->sync_dropped = 0;
                        resync_evdev_slot(s);
                    }
                    continue;
                }
                if (!s->sync_dropped) {
                    apply_evdev_event(s, evs[k].type, evs[k].code, evs[k].value);
                }
            }
        }
        if (s->fd >= 0 && s->sync_dropped) {
            s->sync_dropped = 0;
            resync_evdev_slot(s);
        }
    }
#elif defined(_WIN32)
    poll_xinput_slots(m);
#elif defined(__APPLE__)
    bpn_pad_mac_poll(m);
#endif
}

uint32_t bpn_pad_connected(uint64_t mgr_h, uint32_t slot) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || slot >= BPN_MAX_PADS) return 0u;
    return m->slots[slot].connected ? 1u : 0u;
}

uint32_t bpn_pad_buttons(uint64_t mgr_h, uint32_t slot) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || slot >= BPN_MAX_PADS || !m->slots[slot].connected) return 0u;
    return m->slots[slot].buttons;
}

float bpn_pad_axis(uint64_t mgr_h, uint32_t slot, uint32_t axis_idx) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || slot >= BPN_MAX_PADS || !m->slots[slot].connected) return 0.0f;
    BpnPadSlot *s = &m->slots[slot];
    switch (axis_idx) {
        case 0u: return s->lx;
        case 1u: return s->ly;
        case 2u: return s->rx;
        case 3u: return s->ry;
        case 4u: return s->lt;
        case 5u: return s->rt;
        default: return 0.0f;
    }
}

uint64_t bpn_pad_snapshot(uint64_t mgr_h, uint32_t slot, float *out_axes, size_t out_len) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || slot >= BPN_MAX_PADS) return 0ull;
    BpnPadSlot *s = &m->slots[slot];
    if (!s->connected) {
        if (out_axes && out_len >= 6u) {
            out_axes[0] = 0.0f;
            out_axes[1] = 0.0f;
            out_axes[2] = 0.0f;
            out_axes[3] = 0.0f;
            out_axes[4] = 0.0f;
            out_axes[5] = 0.0f;
        }
        return 0ull;
    }
    if (out_axes && out_len >= 6u) {
        out_axes[0] = s->lx;
        out_axes[1] = s->ly;
        out_axes[2] = s->rx;
        out_axes[3] = s->ry;
        out_axes[4] = s->lt;
        out_axes[5] = s->rt;
    }
    return (1ull << 32) | (uint64_t)s->buttons;
}

uint32_t bpn_pad_rumble(uint64_t mgr_h, uint32_t slot, float low_freq, float high_freq, uint32_t duration_ms) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || slot >= BPN_MAX_PADS) return 0u;
#ifdef __linux__
    BpnPadSlot *s = &m->slots[slot];
    if (s->fd < 0 || !s->connected || s->synthetic || !s->has_rumble) return 0u;
    low_freq = bpn_clamp_unit_finite(low_freq);
    high_freq = bpn_clamp_unit_finite(high_freq);
    uint32_t clamped_ms = bpn_clamp_rumble_ms(duration_ms);

    if (clamped_ms == 0u || (low_freq <= 0.0f && high_freq <= 0.0f)) {
        if (s->ff_id >= 0) {
            struct input_event stop_ev;
            memset(&stop_ev, 0, sizeof(stop_ev));
            stop_ev.type = EV_FF;
            stop_ev.code = (uint16_t)s->ff_id;
            stop_ev.value = 0;
            if (bpn_write_retry(s->fd, &stop_ev, sizeof(stop_ev)) < 0) return 0u;
        }
        return 1u;
    }

    struct ff_effect eff;
    memset(&eff, 0, sizeof(eff));
    eff.type = FF_RUMBLE;
    eff.id = (int16_t)s->ff_id;
    eff.u.rumble.strong_magnitude = (uint16_t)(low_freq * 65535.0f);
    eff.u.rumble.weak_magnitude = (uint16_t)(high_freq * 65535.0f);
    eff.replay.length = (uint16_t)clamped_ms;
    eff.replay.delay = 0;

    if (bpn_ioctl_retry(s->fd, EVIOCSFF, &eff) < 0) return 0u;
    s->ff_id = eff.id;

    struct input_event play;
    memset(&play, 0, sizeof(play));
    play.type = EV_FF;
    play.code = (uint16_t)eff.id;
    play.value = 1;
    if (bpn_write_retry(s->fd, &play, sizeof(play)) < 0) return 0u;
    return 1u;
#elif defined(_WIN32)
    BpnPadSlot *s = &m->slots[slot];
    if (!s->connected || s->synthetic) return 0u;
    low_freq = bpn_clamp_unit_finite(low_freq);
    high_freq = bpn_clamp_unit_finite(high_freq);
    uint32_t clamped_ms = bpn_clamp_rumble_ms(duration_ms);
    XINPUT_VIBRATION vib;
    if (clamped_ms == 0u || (low_freq <= 0.0f && high_freq <= 0.0f)) {
        vib.wLeftMotorSpeed = 0;
        vib.wRightMotorSpeed = 0;
        s->rumble_active = 0;
        return XInputSetState((DWORD)slot, &vib) == ERROR_SUCCESS ? 1u : 0u;
    }
    vib.wLeftMotorSpeed = (WORD)(low_freq * 65535.0f);
    vib.wRightMotorSpeed = (WORD)(high_freq * 65535.0f);
    if (XInputSetState((DWORD)slot, &vib) == ERROR_SUCCESS) {
        s->rumble_active = 1;
        s->rumble_end_tick = (uint64_t)GetTickCount64() + (uint64_t)clamped_ms;
        return 1u;
    }
    return 0u;
#elif defined(__APPLE__)
    return bpn_pad_mac_rumble(&m->slots[slot], low_freq, high_freq, duration_ms);
#else
    (void)low_freq; (void)high_freq; (void)duration_ms;
    return 0u;
#endif
}

uint32_t bpn_pad_clamp_rumble_ms(uint32_t duration_ms) {
    return bpn_clamp_rumble_ms(duration_ms);
}

float bpn_pad_clamp_rumble_intensity(float v) {
    return bpn_clamp_unit_finite(v);
}

void bpn_pad_inject_evdev(uint64_t mgr_h, uint32_t slot, uint32_t connected, uint32_t ev_type, uint32_t ev_code, int32_t ev_value) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || slot >= BPN_MAX_PADS) return;
    BpnPadSlot *s = &m->slots[slot];
    if (!connected) {
        int was_connected = s->connected;
        release_slot(s, slot);
        if (was_connected) {
            m->pending_vacated_mask |= (1u << slot);
        }
        return;
    }
    if (!s->synthetic) {
        release_slot(s, slot);
    }
    m->pending_vacated_mask &= ~(1u << slot);
    s->connected = 1;
    s->synthetic = 1;
    if (ev_type != 0u) {
        apply_evdev_event(s, (uint16_t)ev_type, (uint16_t)ev_code, ev_value);
    }
}
