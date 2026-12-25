#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>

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
#elif defined(__APPLE__)
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/hid/IOHIDManager.h>
#include <IOKit/hid/IOHIDKeys.h>
#include <IOKit/hid/IOHIDUsageTables.h>
#endif

#define BPN_MAX_PADS 4

#define BPN_PAD_SOUTH      (1u << 0)
#define BPN_PAD_EAST       (1u << 1)
#define BPN_PAD_WEST       (1u << 2)
#define BPN_PAD_NORTH      (1u << 3)
#define BPN_PAD_LB         (1u << 4)
#define BPN_PAD_RB         (1u << 5)
#define BPN_PAD_SELECT     (1u << 6)
#define BPN_PAD_START      (1u << 7)
#define BPN_PAD_LSTICK     (1u << 8)
#define BPN_PAD_RSTICK     (1u << 9)
#define BPN_PAD_DPAD_UP    (1u << 10)
#define BPN_PAD_DPAD_DOWN  (1u << 11)
#define BPN_PAD_DPAD_LEFT  (1u << 12)
#define BPN_PAD_DPAD_RIGHT (1u << 13)

typedef struct BpnAxisCal {
    int32_t min_v;
    int32_t max_v;
    int32_t flat;
    int32_t valid;
} BpnAxisCal;

typedef struct BpnPadSlot {
    int fd;
    int event_num;
    int connected;
    int has_rumble;
    int ff_id;
    int synthetic;
    int has_analog_lt;
    int has_analog_rt;
    int use_cardinal_xy;
    int sync_dropped;
    uint32_t buttons;
    float lx;
    float ly;
    float rx;
    float ry;
    float lt;
    float rt;
    BpnAxisCal ax_lx;
    BpnAxisCal ax_ly;
    BpnAxisCal ax_rx;
    BpnAxisCal ax_ry;
    BpnAxisCal ax_lt;
    BpnAxisCal ax_rt;
#ifdef __APPLE__
    IOHIDDeviceRef hid_dev;
#elif defined(_WIN32)
    int rumble_active;
    ULONGLONG rumble_end_tick;
#endif
} BpnPadSlot;

typedef struct BpnGamepadMgr {
    BpnPadSlot slots[BPN_MAX_PADS];
    uint32_t scan_countdown;
#ifdef __APPLE__
    CFRunLoopRef run_loop;
    IOHIDManagerRef hid_mgr;
#endif
} BpnGamepadMgr;

static float norm_stick(int32_t raw, const BpnAxisCal *cal) {
    int32_t mn = cal->valid ? cal->min_v : -32768;
    int32_t mx = cal->valid ? cal->max_v : 32767;
    if (mx <= mn) return 0.0f;
    float mid = 0.5f * ((float)mn + (float)mx);
    float half = 0.5f * ((float)mx - (float)mn);
    if (half < 1.0f) return 0.0f;
    float v = ((float)raw - mid) / half;
    if (v < -1.0f) v = -1.0f;
    if (v > 1.0f) v = 1.0f;
    return v;
}

static float norm_trigger(int32_t raw, const BpnAxisCal *cal) {
    int32_t mn = cal->valid ? cal->min_v : 0;
    int32_t mx = cal->valid ? cal->max_v : 255;
    if (mx <= mn) return 0.0f;
    float v = ((float)raw - (float)mn) / ((float)mx - (float)mn);
    if (v < 0.0f) v = 0.0f;
    if (v > 1.0f) v = 1.0f;
    return v;
}

static float clamp_unit_finite(float v) {
    if (!isfinite(v) || v <= 0.0f) return 0.0f;
    if (v >= 1.0f) return 1.0f;
    return v;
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
    memset(s, 0, sizeof(*s));
    s->fd = -1;
    s->event_num = -1;
    s->ff_id = -1;
}

static void try_open_evdev_node(BpnGamepadMgr *m, int ev) {
    int already = 0;
    int free_slot = -1;
    for (int i = 0; i < BPN_MAX_PADS; i++) {
        if (m->slots[i].fd >= 0 && m->slots[i].event_num == ev) {
            already = 1;
            break;
        }
        if (free_slot < 0 && !m->slots[i].connected && m->slots[i].fd < 0) {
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
    memset(s, 0, sizeof(*s));
    s->fd = fd;
    s->event_num = ev;
    s->connected = 1;
    s->ff_id = -1;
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
        try_open_evdev_node(m, (int)ev);
    }
    closedir(dir);
}
#endif

#ifdef __APPLE__
static const CFStringRef BPN_HID_RUNLOOP_MODE = CFSTR("BloodyGamepadHIDMode");

static float bpn_hid_norm_signed(CFIndex val, CFIndex lmin, CFIndex lmax) {
    if (lmax <= lmin) return 0.0f;
    double mid = 0.5 * ((double)lmin + (double)lmax);
    double half = 0.5 * ((double)lmax - (double)lmin);
    if (half < 1.0) return 0.0f;
    float v = (float)(((double)val - mid) / half);
    if (v < -1.0f) v = -1.0f;
    if (v > 1.0f) v = 1.0f;
    return v;
}

static float bpn_hid_norm_unit(CFIndex val, CFIndex lmin, CFIndex lmax) {
    if (lmax <= lmin) return 0.0f;
    float v = (float)(((double)val - (double)lmin) / ((double)lmax - (double)lmin));
    if (v < 0.0f) v = 0.0f;
    if (v > 1.0f) v = 1.0f;
    return v;
}

static BpnPadSlot *bpn_hid_find_slot(BpnGamepadMgr *m, IOHIDDeviceRef dev) {
    for (int i = 0; i < BPN_MAX_PADS; ++i) {
        if (!m->slots[i].synthetic && m->slots[i].hid_dev == dev) {
            return &m->slots[i];
        }
    }
    return NULL;
}

static void bpn_hid_device_matched(void *ctx, IOReturn res, void *sender, IOHIDDeviceRef dev) {
    (void)res; (void)sender;
    BpnGamepadMgr *m = (BpnGamepadMgr *)ctx;
    if (!m || !dev) return;
    if (bpn_hid_find_slot(m, dev) != NULL) return;
    for (int i = 0; i < BPN_MAX_PADS; ++i) {
        BpnPadSlot *s = &m->slots[i];
        if (!s->connected && !s->synthetic && !s->hid_dev) {
            memset(s, 0, sizeof(*s));
            s->fd = -1;
            s->event_num = -1;
            s->ff_id = -1;
            s->connected = 1;
            s->hid_dev = dev;
            break;
        }
    }
}

static void bpn_hid_device_removed(void *ctx, IOReturn res, void *sender, IOHIDDeviceRef dev) {
    (void)res; (void)sender;
    BpnGamepadMgr *m = (BpnGamepadMgr *)ctx;
    if (!m || !dev) return;
    BpnPadSlot *s = bpn_hid_find_slot(m, dev);
    if (!s) return;
    memset(s, 0, sizeof(*s));
    s->fd = -1;
    s->event_num = -1;
    s->ff_id = -1;
}

static void bpn_hid_input_value(void *ctx, IOReturn res, void *sender, IOHIDValueRef val) {
    (void)res; (void)sender;
    BpnGamepadMgr *m = (BpnGamepadMgr *)ctx;
    if (!m || !val) return;
    IOHIDElementRef elem = IOHIDValueGetElement(val);
    if (!elem) return;
    IOHIDDeviceRef dev = IOHIDElementGetDevice(elem);
    BpnPadSlot *s = bpn_hid_find_slot(m, dev);
    if (!s) return;

    uint32_t page = IOHIDElementGetUsagePage(elem);
    uint32_t usage = IOHIDElementGetUsage(elem);
    CFIndex ival = IOHIDValueGetIntegerValue(val);
    CFIndex lmin = IOHIDElementGetLogicalMin(elem);
    CFIndex lmax = IOHIDElementGetLogicalMax(elem);

    if (page == kHIDPage_Button) {
        uint32_t bit = 0u;
        switch (usage) {
            case 1u:  bit = BPN_PAD_SOUTH; break;
            case 2u:  bit = BPN_PAD_EAST; break;
            case 3u:  bit = BPN_PAD_WEST; break;
            case 4u:  bit = BPN_PAD_NORTH; break;
            case 5u:  bit = BPN_PAD_LB; break;
            case 6u:  bit = BPN_PAD_RB; break;
            case 7u:  s->lt = ival ? 1.0f : 0.0f; return;
            case 8u:  s->rt = ival ? 1.0f : 0.0f; return;
            case 9u:  bit = BPN_PAD_SELECT; break;
            case 10u: bit = BPN_PAD_START; break;
            case 11u: bit = BPN_PAD_LSTICK; break;
            case 12u: bit = BPN_PAD_RSTICK; break;
            default: break;
        }
        if (bit != 0u) {
            if (ival != 0) s->buttons |= bit;
            else s->buttons &= ~bit;
        }
    } else if (page == kHIDPage_GenericDesktop) {
        switch (usage) {
            case kHIDUsage_GD_X:
                s->lx = bpn_hid_norm_signed(ival, lmin, lmax);
                break;
            case kHIDUsage_GD_Y:
                s->ly = bpn_hid_norm_signed(ival, lmin, lmax);
                break;
            case kHIDUsage_GD_Z:
                s->rx = bpn_hid_norm_signed(ival, lmin, lmax);
                break;
            case kHIDUsage_GD_Rz:
                s->ry = bpn_hid_norm_signed(ival, lmin, lmax);
                break;
            case kHIDUsage_GD_Rx:
                s->lt = bpn_hid_norm_unit(ival, lmin, lmax);
                break;
            case kHIDUsage_GD_Ry:
                s->rt = bpn_hid_norm_unit(ival, lmin, lmax);
                break;
            case kHIDUsage_GD_Hatswitch: {
                s->buttons &= ~(BPN_PAD_DPAD_UP | BPN_PAD_DPAD_DOWN | BPN_PAD_DPAD_LEFT | BPN_PAD_DPAD_RIGHT);
                CFIndex dir = ival - lmin;
                if (ival >= lmin && ival <= lmax) {
                    if (lmax - lmin == 7) {
                        if (dir == 0 || dir == 1 || dir == 7) s->buttons |= BPN_PAD_DPAD_UP;
                        if (dir == 1 || dir == 2 || dir == 3) s->buttons |= BPN_PAD_DPAD_RIGHT;
                        if (dir == 3 || dir == 4 || dir == 5) s->buttons |= BPN_PAD_DPAD_DOWN;
                        if (dir == 5 || dir == 6 || dir == 7) s->buttons |= BPN_PAD_DPAD_LEFT;
                    } else if (lmax - lmin == 3) {
                        if (dir == 0) s->buttons |= BPN_PAD_DPAD_UP;
                        else if (dir == 1) s->buttons |= BPN_PAD_DPAD_RIGHT;
                        else if (dir == 2) s->buttons |= BPN_PAD_DPAD_DOWN;
                        else if (dir == 3) s->buttons |= BPN_PAD_DPAD_LEFT;
                    }
                }
                break;
            }
            case kHIDUsage_GD_DPadUp:
                if (ival) s->buttons |= BPN_PAD_DPAD_UP; else s->buttons &= ~BPN_PAD_DPAD_UP;
                break;
            case kHIDUsage_GD_DPadDown:
                if (ival) s->buttons |= BPN_PAD_DPAD_DOWN; else s->buttons &= ~BPN_PAD_DPAD_DOWN;
                break;
            case kHIDUsage_GD_DPadLeft:
                if (ival) s->buttons |= BPN_PAD_DPAD_LEFT; else s->buttons &= ~BPN_PAD_DPAD_LEFT;
                break;
            case kHIDUsage_GD_DPadRight:
                if (ival) s->buttons |= BPN_PAD_DPAD_RIGHT; else s->buttons &= ~BPN_PAD_DPAD_RIGHT;
                break;
            default: break;
        }
    } else if (page == kHIDPage_Simulation) {
        if (usage == kHIDUsage_Sim_Brake) {
            s->lt = bpn_hid_norm_unit(ival, lmin, lmax);
        } else if (usage == kHIDUsage_Sim_Accelerator) {
            s->rt = bpn_hid_norm_unit(ival, lmin, lmax);
        }
    } else if (page == kHIDPage_Consumer) {
        if (usage == kHIDUsage_Csmr_ACBack) {
            if (ival) s->buttons |= BPN_PAD_SELECT; else s->buttons &= ~BPN_PAD_SELECT;
        } else if (usage == kHIDUsage_Csmr_Menu || usage == kHIDUsage_Csmr_ACHome) {
            if (ival) s->buttons |= BPN_PAD_START; else s->buttons &= ~BPN_PAD_START;
        }
    }
}

static CFDictionaryRef bpn_make_hid_match(uint32_t page, uint32_t usage) {
    CFMutableDictionaryRef dict = CFDictionaryCreateMutable(
        kCFAllocatorDefault, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    if (!dict) return NULL;
    CFNumberRef pnum = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &page);
    CFNumberRef unum = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &usage);
    if (pnum) {
        CFDictionarySetValue(dict, CFSTR(kIOHIDDeviceUsagePageKey), pnum);
        CFRelease(pnum);
    }
    if (unum) {
        CFDictionarySetValue(dict, CFSTR(kIOHIDDeviceUsageKey), unum);
        CFRelease(unum);
    }
    return dict;
}

static void bpn_mac_init_hid(BpnGamepadMgr *m) {
    m->run_loop = CFRunLoopGetCurrent();
    m->hid_mgr = IOHIDManagerCreate(kCFAllocatorDefault, kIOHIDOptionsTypeNone);
    if (!m->hid_mgr) return;

    CFDictionaryRef matches[3];
    matches[0] = bpn_make_hid_match(kHIDPage_GenericDesktop, kHIDUsage_GD_GamePad);
    matches[1] = bpn_make_hid_match(kHIDPage_GenericDesktop, kHIDUsage_GD_Joystick);
    matches[2] = bpn_make_hid_match(kHIDPage_GenericDesktop, kHIDUsage_GD_MultiAxisController);
    CFArrayRef arr = CFArrayCreate(
        kCFAllocatorDefault, (const void **)matches, 3, &kCFTypeArrayCallBacks);
    for (int i = 0; i < 3; ++i) {
        if (matches[i]) CFRelease(matches[i]);
    }
    if (arr) {
        IOHIDManagerSetDeviceMatchingMultiple(m->hid_mgr, arr);
        CFRelease(arr);
    }

    IOHIDManagerRegisterDeviceMatchingCallback(m->hid_mgr, bpn_hid_device_matched, m);
    IOHIDManagerRegisterDeviceRemovalCallback(m->hid_mgr, bpn_hid_device_removed, m);
    IOHIDManagerRegisterInputValueCallback(m->hid_mgr, bpn_hid_input_value, m);
    IOHIDManagerScheduleWithRunLoop(m->hid_mgr, m->run_loop, BPN_HID_RUNLOOP_MODE);
    IOReturn ret = IOHIDManagerOpen(m->hid_mgr, kIOHIDOptionsTypeNone);
    if (ret != kIOReturnSuccess) {
        IOHIDManagerUnscheduleFromRunLoop(m->hid_mgr, m->run_loop, BPN_HID_RUNLOOP_MODE);
        CFRelease(m->hid_mgr);
        m->hid_mgr = NULL;
    }
}
#endif

#ifdef _WIN32
static float norm_xinput_axis(SHORT raw) {
    float v = raw < 0 ? ((float)raw / 32768.0f) : ((float)raw / 32767.0f);
    if (v < -1.0f) v = -1.0f;
    if (v > 1.0f) v = 1.0f;
    return v;
}

static void poll_xinput_slots(BpnGamepadMgr *m) {
    ULONGLONG now = GetTickCount64();
    for (DWORD i = 0; i < BPN_MAX_PADS; ++i) {
        BpnPadSlot *s = &m->slots[i];
        if (s->synthetic) continue;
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
            s->lx = norm_xinput_axis(st.Gamepad.sThumbLX);
            /* Match Linux evdev convention: stick up = -1.0 */
            s->ly = -norm_xinput_axis(st.Gamepad.sThumbLY);
            s->rx = norm_xinput_axis(st.Gamepad.sThumbRX);
            s->ry = -norm_xinput_axis(st.Gamepad.sThumbRY);
            s->lt = (float)st.Gamepad.bLeftTrigger / 255.0f;
            s->rt = (float)st.Gamepad.bRightTrigger / 255.0f;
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

uint64_t bpn_pad_init(void) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)calloc(1, sizeof(BpnGamepadMgr));
    if (!m) return 0;
    for (int i = 0; i < BPN_MAX_PADS; i++) {
        m->slots[i].fd = -1;
        m->slots[i].event_num = -1;
        m->slots[i].ff_id = -1;
    }
#ifdef __linux__
    scan_evdev_devices(m);
    m->scan_countdown = 60u;
#elif defined(_WIN32)
    poll_xinput_slots(m);
#elif defined(__APPLE__)
    bpn_mac_init_hid(m);
#endif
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
    for (DWORD i = 0; i < BPN_MAX_PADS; ++i) {
        if (m->slots[i].connected && !m->slots[i].synthetic) {
            XINPUT_VIBRATION vib;
            vib.wLeftMotorSpeed = 0;
            vib.wRightMotorSpeed = 0;
            (void)XInputSetState(i, &vib);
        }
    }
#elif defined(__APPLE__)
    if (m->hid_mgr) {
        if (m->run_loop) {
            IOHIDManagerUnscheduleFromRunLoop(m->hid_mgr, m->run_loop, BPN_HID_RUNLOOP_MODE);
        }
        IOHIDManagerClose(m->hid_mgr, kIOHIDOptionsTypeNone);
        CFRelease(m->hid_mgr);
        m->hid_mgr = NULL;
    }
    m->run_loop = NULL;
#endif
    free(m);
}

void bpn_pad_poll(uint64_t mgr_h) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m) return;
#ifdef __linux__
    if (m->scan_countdown == 0u) {
        scan_evdev_devices(m);
        m->scan_countdown = 60u;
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
    if (m->hid_mgr && m->run_loop) {
        CFRunLoopRunInMode(BPN_HID_RUNLOOP_MODE, 0.0, false);
    }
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

uint32_t bpn_pad_rumble(uint64_t mgr_h, uint32_t slot, float low_freq, float high_freq, uint32_t duration_ms) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || slot >= BPN_MAX_PADS) return 0u;
#ifdef __linux__
    BpnPadSlot *s = &m->slots[slot];
    if (s->fd < 0 || !s->connected || !s->has_rumble) return 0u;
    low_freq = clamp_unit_finite(low_freq);
    high_freq = clamp_unit_finite(high_freq);

    if (duration_ms == 0u || (low_freq <= 0.0f && high_freq <= 0.0f)) {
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
    eff.replay.length = (uint16_t)(duration_ms > 32767u ? 32767u : duration_ms);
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
    low_freq = clamp_unit_finite(low_freq);
    high_freq = clamp_unit_finite(high_freq);
    XINPUT_VIBRATION vib;
    if (duration_ms == 0u || (low_freq <= 0.0f && high_freq <= 0.0f)) {
        vib.wLeftMotorSpeed = 0;
        vib.wRightMotorSpeed = 0;
        s->rumble_active = 0;
        return XInputSetState((DWORD)slot, &vib) == ERROR_SUCCESS ? 1u : 0u;
    }
    vib.wLeftMotorSpeed = (WORD)(low_freq * 65535.0f);
    vib.wRightMotorSpeed = (WORD)(high_freq * 65535.0f);
    if (XInputSetState((DWORD)slot, &vib) == ERROR_SUCCESS) {
        s->rumble_active = 1;
        s->rumble_end_tick = GetTickCount64() + (ULONGLONG)(duration_ms > 32767u ? 32767u : duration_ms);
        return 1u;
    }
    return 0u;
#else
    (void)low_freq; (void)high_freq; (void)duration_ms;
    return 0u;
#endif
}

void bpn_pad_inject_evdev(uint64_t mgr_h, uint32_t slot, uint32_t connected, uint32_t ev_type, uint32_t ev_code, int32_t ev_value) {
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;
    if (!m || slot >= BPN_MAX_PADS) return;
    BpnPadSlot *s = &m->slots[slot];
    if (!connected) {
        s->connected = 0;
        s->synthetic = 0;
        s->has_analog_lt = 0;
        s->has_analog_rt = 0;
        s->use_cardinal_xy = 0;
        s->sync_dropped = 0;
        s->buttons = 0u;
        s->lx = s->ly = s->rx = s->ry = s->lt = s->rt = 0.0f;
        return;
    }
    s->connected = 1;
    s->synthetic = 1;
    if (ev_type != 0u) {
        apply_evdev_event(s, (uint16_t)ev_type, (uint16_t)ev_code, ev_value);
    }
}
