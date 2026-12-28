#ifndef BLOODY_GAMEPAD_NATIVE_INTERNAL_H
#define BLOODY_GAMEPAD_NATIVE_INTERNAL_H

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <math.h>

#define BPN_MAX_PADS 4
#define BPN_RUMBLE_MAX_MS 30000u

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
    void *mac_slot;
#elif defined(_WIN32)
    int rumble_active;
    uint64_t rumble_end_tick;
#endif
} BpnPadSlot;

typedef struct BpnGamepadMgr {
    BpnPadSlot slots[BPN_MAX_PADS];
    uint32_t scan_countdown;
    uint32_t pending_vacated_mask;
    int synthetic_only;
#ifdef __APPLE__
    int mac_initialized;
#endif
} BpnGamepadMgr;

static inline float bpn_clamp_unit_finite(float v) {
    if (!isfinite(v) || v <= 0.0f) return 0.0f;
    if (v >= 1.0f) return 1.0f;
    return v;
}

static inline float bpn_clamp_signed_finite(float v) {
    if (!isfinite(v) || v == 0.0f) return 0.0f;
    if (v <= -1.0f) return -1.0f;
    if (v >= 1.0f) return 1.0f;
    return v;
}

static inline float bpn_negate_axis(float v) {
    float c = bpn_clamp_signed_finite(v);
    return c == 0.0f ? 0.0f : (0.0f - c);
}

static inline uint32_t bpn_clamp_rumble_ms(uint32_t duration_ms) {
    return duration_ms > BPN_RUMBLE_MAX_MS ? BPN_RUMBLE_MAX_MS : duration_ms;
}

#ifdef __APPLE__
void bpn_pad_mac_init(BpnGamepadMgr *m);
void bpn_pad_mac_poll(BpnGamepadMgr *m);
void bpn_pad_mac_shutdown(BpnGamepadMgr *m);
void bpn_pad_mac_release_slot(BpnPadSlot *s);
uint32_t bpn_pad_mac_rumble(BpnPadSlot *s, float low_freq, float high_freq, uint32_t duration_ms);
#endif

#endif
