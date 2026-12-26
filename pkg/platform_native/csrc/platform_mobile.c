#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <math.h>

#ifdef __APPLE__
#include <TargetConditionals.h>
#endif

#if defined(__ANDROID__)
#include <android/native_window.h>
#include <android/input.h>
#endif

#define BPN_MOBILE_MAX_TOUCHES 10u
#define BPN_MOBILE_MAX_TOUCH_EVENTS 64u

#define BPN_MOBILE_PLATFORM_DESKTOP_SIM 0u
#define BPN_MOBILE_PLATFORM_IOS         1u
#define BPN_MOBILE_PLATFORM_ANDROID     2u

#define BPN_MOBILE_LIFECYCLE_ACTIVE     0u
#define BPN_MOBILE_LIFECYCLE_PAUSED     1u
#define BPN_MOBILE_LIFECYCLE_RESUMED    2u
#define BPN_MOBILE_LIFECYCLE_LOW_MEMORY 3u
#define BPN_MOBILE_LIFECYCLE_TERMINATED 4u

typedef struct BpnMobileTouch {
    uint32_t active;
    uint64_t id;
    float x;
    float y;
    float pressure;
    uint32_t phase;
} BpnMobileTouch;

typedef struct BpnMobileTouchEvent {
    uint64_t id;
    float x;
    float y;
    float pressure;
    uint32_t phase;
} BpnMobileTouchEvent;

typedef struct BpnMobileState {
    uint64_t surface_handle;
    uint32_t surface_width;
    uint32_t surface_height;
    float surface_scale;
    uint32_t lifecycle;
    uint32_t lifecycle_changed;
    BpnMobileTouch touches[BPN_MOBILE_MAX_TOUCHES];
    BpnMobileTouchEvent events[BPN_MOBILE_MAX_TOUCH_EVENTS];
    uint32_t event_count;
} BpnMobileState;

static BpnMobileState g_mobile = {
    0ULL,
    0u,
    0u,
    1.0f,
    BPN_MOBILE_LIFECYCLE_ACTIVE,
    0u,
    {{0u, 0ULL, 0.0f, 0.0f, 0.0f, 0u}},
    {{0ULL, 0.0f, 0.0f, 0.0f, 0u}},
    0u
};

uint32_t bpn_mobile_platform_kind(void) {
#if defined(__APPLE__) && TARGET_OS_IPHONE
    return BPN_MOBILE_PLATFORM_IOS;
#elif defined(__ANDROID__)
    return BPN_MOBILE_PLATFORM_ANDROID;
#else
    return BPN_MOBILE_PLATFORM_DESKTOP_SIM;
#endif
}

void bpn_mobile_reset(void) {
    memset(&g_mobile, 0, sizeof(g_mobile));
    g_mobile.surface_scale = 1.0f;
    g_mobile.lifecycle = BPN_MOBILE_LIFECYCLE_ACTIVE;
}

void bpn_mobile_set_surface(uint64_t handle, uint32_t width, uint32_t height, float scale) {
    g_mobile.surface_handle = handle;
    g_mobile.surface_width = width;
    g_mobile.surface_height = height;
    g_mobile.surface_scale = (isfinite(scale) && scale > 0.0f) ? scale : 1.0f;
}

uint64_t bpn_mobile_surface_handle(void) {
    return g_mobile.surface_handle;
}

uint32_t bpn_mobile_surface_width(void) {
    return g_mobile.surface_width;
}

uint32_t bpn_mobile_surface_height(void) {
    return g_mobile.surface_height;
}

float bpn_mobile_surface_scale(void) {
    return g_mobile.surface_scale;
}

void bpn_mobile_set_lifecycle(uint32_t state) {
    if (state > BPN_MOBILE_LIFECYCLE_TERMINATED) {
        state = BPN_MOBILE_LIFECYCLE_ACTIVE;
    }
    if (g_mobile.lifecycle != state) {
        g_mobile.lifecycle = state;
        g_mobile.lifecycle_changed = 1u;
    }
}

uint32_t bpn_mobile_get_lifecycle(void) {
    return g_mobile.lifecycle;
}

uint32_t bpn_mobile_poll_lifecycle_changed(void) {
    uint32_t changed = g_mobile.lifecycle_changed;
    g_mobile.lifecycle_changed = 0u;
    return changed;
}

static int bpn_mobile_id_in_events(uint64_t id) {
    for (uint32_t i = 0u; i < g_mobile.event_count; ++i) {
        if (g_mobile.events[i].id == id) return 1;
    }
    return 0;
}

void bpn_mobile_inject_touch(uint64_t id, float x, float y, float pressure, uint32_t phase) {
    if (phase > 3u) phase = 3u;

    int slot = -1;
    uint32_t active_count = 0u;
    for (uint32_t i = 0u; i < BPN_MOBILE_MAX_TOUCHES; ++i) {
        if (g_mobile.touches[i].active) {
            active_count++;
            if (g_mobile.touches[i].id == id) {
                slot = (int)i;
            }
        }
    }

    if (phase >= 2u) {
        if (slot < 0) return;
        g_mobile.touches[slot].active = 0u;
        if (g_mobile.event_count >= BPN_MOBILE_MAX_TOUCH_EVENTS) {
            for (uint32_t i = g_mobile.event_count; i > 0u; --i) {
                if (g_mobile.events[i - 1u].phase == 1u) {
                    memmove(&g_mobile.events[i - 1u], &g_mobile.events[i],
                            (size_t)(g_mobile.event_count - i) * sizeof(BpnMobileTouchEvent));
                    g_mobile.event_count--;
                    break;
                }
            }
        }
        if (g_mobile.event_count < BPN_MOBILE_MAX_TOUCH_EVENTS) {
            BpnMobileTouchEvent *ev = &g_mobile.events[g_mobile.event_count++];
            ev->id = id;
            ev->x = x;
            ev->y = y;
            ev->pressure = pressure;
            ev->phase = phase;
        }
        return;
    }

    int free_slot = slot;
    if (free_slot < 0) {
        for (uint32_t i = 0u; i < BPN_MOBILE_MAX_TOUCHES; ++i) {
            if (!g_mobile.touches[i].active) {
                free_slot = (int)i;
                break;
            }
        }
    }

    if (phase == 0u) {
        if (free_slot < 0) return;
        /* Reserve one queue slot per active touch so Ended/Cancelled is never dropped. */
        uint32_t next_active = (slot >= 0) ? active_count : (active_count + 1u);
        if (g_mobile.event_count + 1u + next_active > BPN_MOBILE_MAX_TOUCH_EVENTS) {
            return;
        }
        BpnMobileTouchEvent *ev = &g_mobile.events[g_mobile.event_count++];
        ev->id = id;
        ev->x = x;
        ev->y = y;
        ev->pressure = pressure;
        ev->phase = 0u;
    } else {
        if (slot < 0) return;
        /* Coalesce consecutive Moved events for the same touch without overwriting Started/Ended/Cancelled. */
        int coalesced = 0;
        for (uint32_t i = g_mobile.event_count; i > 0u; --i) {
            if (g_mobile.events[i - 1u].id == id) {
                if (g_mobile.events[i - 1u].phase == 1u) {
                    g_mobile.events[i - 1u].x = x;
                    g_mobile.events[i - 1u].y = y;
                    g_mobile.events[i - 1u].pressure = pressure;
                    coalesced = 1;
                }
                break;
            }
        }
        if (!coalesced && g_mobile.event_count + 1u + active_count <= BPN_MOBILE_MAX_TOUCH_EVENTS) {
            BpnMobileTouchEvent *ev = &g_mobile.events[g_mobile.event_count++];
            ev->id = id;
            ev->x = x;
            ev->y = y;
            ev->pressure = pressure;
            ev->phase = 1u;
        }
    }

    g_mobile.touches[free_slot].active = 1u;
    g_mobile.touches[free_slot].id = id;
    g_mobile.touches[free_slot].x = x;
    g_mobile.touches[free_slot].y = y;
    g_mobile.touches[free_slot].pressure = pressure;
    g_mobile.touches[free_slot].phase = 1u;
}

uint32_t bpn_mobile_touch_count(void) {
    uint32_t c = g_mobile.event_count;
    for (uint32_t i = 0u; i < BPN_MOBILE_MAX_TOUCHES; ++i) {
        if (g_mobile.touches[i].active && !bpn_mobile_id_in_events(g_mobile.touches[i].id)) {
            c++;
        }
    }
    return c;
}

uint64_t bpn_mobile_touch_get(uint32_t idx, float *out_data, size_t out_len) {
    if (idx < g_mobile.event_count) {
        const BpnMobileTouchEvent *ev = &g_mobile.events[idx];
        if (out_data && out_len >= 4u) {
            out_data[0] = ev->x;
            out_data[1] = ev->y;
            out_data[2] = ev->pressure;
            out_data[3] = (float)ev->phase;
        }
        return ev->id;
    }
    uint32_t seen = g_mobile.event_count;
    for (uint32_t i = 0u; i < BPN_MOBILE_MAX_TOUCHES; ++i) {
        if (!g_mobile.touches[i].active) continue;
        if (bpn_mobile_id_in_events(g_mobile.touches[i].id)) continue;
        if (seen == idx) {
            if (out_data && out_len >= 4u) {
                out_data[0] = g_mobile.touches[i].x;
                out_data[1] = g_mobile.touches[i].y;
                out_data[2] = g_mobile.touches[i].pressure;
                out_data[3] = 1.0f; /* Active stationary touch reports Moved */
            }
            return g_mobile.touches[i].id;
        }
        seen++;
    }
    return 0ULL;
}

void bpn_mobile_clear_ended_touches(void) {
    g_mobile.event_count = 0u;
    for (uint32_t i = 0u; i < BPN_MOBILE_MAX_TOUCHES; ++i) {
        if (g_mobile.touches[i].active && g_mobile.touches[i].phase >= 2u) {
            g_mobile.touches[i].active = 0u;
        }
    }
}

#if defined(__APPLE__) && TARGET_OS_IPHONE
void bpn_mobile_ios_attach_metal_layer(void *ca_metal_layer, uint32_t width, uint32_t height, float content_scale) {
    bpn_mobile_set_surface((uint64_t)(uintptr_t)ca_metal_layer, width, height, content_scale);
}

void bpn_mobile_ios_handle_touch(uint64_t touch_id, float x, float y, float force, uint32_t uikit_phase) {
    /* UITouchPhase: 0=Began, 1=Moved, 2=Stationary->Moved, 3=Ended, 4=Cancelled */
    uint32_t phase = 1u;
    if (uikit_phase == 0u) phase = 0u;
    else if (uikit_phase == 3u) phase = 2u;
    else if (uikit_phase >= 4u) phase = 3u;
    bpn_mobile_inject_touch(touch_id, x, y, force > 0.0f ? force : 1.0f, phase);
}

void bpn_mobile_ios_lifecycle_event(uint32_t state) {
    bpn_mobile_set_lifecycle(state);
}
#endif

#if defined(__ANDROID__)
void bpn_mobile_android_attach_window(ANativeWindow *win, float density) {
    if (!win) {
        bpn_mobile_set_surface(0ULL, 0u, 0u, 1.0f);
        return;
    }
    int32_t w = ANativeWindow_getWidth(win);
    int32_t h = ANativeWindow_getHeight(win);
    bpn_mobile_set_surface(
        (uint64_t)(uintptr_t)win,
        w > 0 ? (uint32_t)w : 0u,
        h > 0 ? (uint32_t)h : 0u,
        density > 0.0f ? density : 1.0f);
}

int32_t bpn_mobile_android_handle_input(const AInputEvent *ev) {
    if (!ev || AInputEvent_getType(ev) != AINPUT_EVENT_TYPE_MOTION) {
        return 0;
    }
    int32_t action = AMotionEvent_getAction(ev);
    int32_t masked = action & AMOTION_EVENT_ACTION_MASK;
    if (masked != AMOTION_EVENT_ACTION_DOWN &&
        masked != AMOTION_EVENT_ACTION_POINTER_DOWN &&
        masked != AMOTION_EVENT_ACTION_MOVE &&
        masked != AMOTION_EVENT_ACTION_UP &&
        masked != AMOTION_EVENT_ACTION_POINTER_UP &&
        masked != AMOTION_EVENT_ACTION_CANCEL) {
        return 0;
    }
    int32_t action_idx = (action & AMOTION_EVENT_ACTION_POINTER_INDEX_MASK) >> AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT;
    size_t count = AMotionEvent_getPointerCount(ev);
    if (count > BPN_MOBILE_MAX_TOUCHES) count = BPN_MOBILE_MAX_TOUCHES;

    for (size_t i = 0u; i < count; ++i) {
        int32_t raw_id = AMotionEvent_getPointerId(ev, i);
        uint64_t pid = raw_id >= 0 ? (uint64_t)raw_id : 0ULL;
        float x = AMotionEvent_getX(ev, i);
        float y = AMotionEvent_getY(ev, i);
        float pressure = AMotionEvent_getPressure(ev, i);
        uint32_t phase = 1u;
        if (masked == AMOTION_EVENT_ACTION_CANCEL) {
            phase = 3u;
        } else if ((masked == AMOTION_EVENT_ACTION_DOWN || masked == AMOTION_EVENT_ACTION_POINTER_DOWN) && (int32_t)i == action_idx) {
            phase = 0u;
        } else if ((masked == AMOTION_EVENT_ACTION_UP || masked == AMOTION_EVENT_ACTION_POINTER_UP) && (int32_t)i == action_idx) {
            phase = 2u;
        }
        bpn_mobile_inject_touch(pid, x, y, pressure, phase);
    }
    return 1;
}

void bpn_mobile_android_lifecycle_event(uint32_t state) {
    bpn_mobile_set_lifecycle(state);
}
#endif
