#include <stdint.h>
#include <stddef.h>

#if defined(__wasm__)
#define BLOODY_WASM_EXPORT(name) __attribute__((export_name(#name)))
#else
#define BLOODY_WASM_EXPORT(name)
#endif

static uint64_t g_bloody_wasm_slot = 0;

typedef struct BloodyWasmPad {
    uint32_t connected;
    uint32_t buttons;
    float lx, ly, rx, ry, lt, rt;
    float rumble_low;
    float rumble_high;
    uint32_t rumble_ms;
} BloodyWasmPad;

static BloodyWasmPad g_bloody_wasm_pads[4];

BLOODY_WASM_EXPORT(bloody_wasm_slot_get)
uint64_t bloody_wasm_slot_get(void) {
    return g_bloody_wasm_slot;
}

BLOODY_WASM_EXPORT(bloody_wasm_slot_set)
void bloody_wasm_slot_set(uint64_t v) {
    g_bloody_wasm_slot = v;
}

#define BLOODY_WASM_MAX_STORAGE_SLOTS 16u

static uint64_t g_bloody_wasm_storage_slots[BLOODY_WASM_MAX_STORAGE_SLOTS];

BLOODY_WASM_EXPORT(bloody_wasm_storage_slot_count)
uint32_t bloody_wasm_storage_slot_count(void) {
    return BLOODY_WASM_MAX_STORAGE_SLOTS;
}

BLOODY_WASM_EXPORT(bloody_wasm_storage_slot_get_at)
uint64_t bloody_wasm_storage_slot_get_at(uint32_t slot) {
    return slot < BLOODY_WASM_MAX_STORAGE_SLOTS ? g_bloody_wasm_storage_slots[slot] : 0u;
}

BLOODY_WASM_EXPORT(bloody_wasm_storage_slot_set_at)
void bloody_wasm_storage_slot_set_at(uint32_t slot, uint64_t v) {
    if (slot < BLOODY_WASM_MAX_STORAGE_SLOTS) {
        g_bloody_wasm_storage_slots[slot] = v;
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_storage_slot_get)
uint64_t bloody_wasm_storage_slot_get(void) {
    return g_bloody_wasm_storage_slots[0];
}

BLOODY_WASM_EXPORT(bloody_wasm_storage_slot_set)
void bloody_wasm_storage_slot_set(uint64_t v) {
    g_bloody_wasm_storage_slots[0] = v;
}

static uint64_t g_gpu_completed_fence = 0u;

BLOODY_WASM_EXPORT(bloody_wasm_gpu_mark_fence_completed)
void bloody_wasm_gpu_mark_fence_completed(uint32_t lo, uint32_t hi) {
    uint64_t id = ((uint64_t)hi << 32) | (uint64_t)lo;
    if (id > g_gpu_completed_fence) {
        g_gpu_completed_fence = id;
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_gpu_completed_fence_lo)
uint32_t bloody_wasm_gpu_completed_fence_lo(void) {
    return (uint32_t)(g_gpu_completed_fence & 0xFFFFFFFFULL);
}

BLOODY_WASM_EXPORT(bloody_wasm_gpu_completed_fence_hi)
uint32_t bloody_wasm_gpu_completed_fence_hi(void) {
    return (uint32_t)(g_gpu_completed_fence >> 32);
}

/* Matches gpu_api.TEX_COPY_SRC (0x01) | gpu_api.TEX_COPY_DST (0x02) | gpu_api.TEX_RENDER_ATTACHMENT (0x10). */
static uint32_t g_gpu_swapchain_usage = 0x01u | 0x02u | 0x10u;

BLOODY_WASM_EXPORT(bloody_wasm_gpu_set_swapchain_usage)
void bloody_wasm_gpu_set_swapchain_usage(uint32_t usage) {
    g_gpu_swapchain_usage = usage;
}

BLOODY_WASM_EXPORT(bloody_wasm_gpu_swapchain_usage)
uint32_t bloody_wasm_gpu_swapchain_usage(void) {
    return g_gpu_swapchain_usage;
}

uint32_t bloody_wasm_slice_ptr(const uint8_t *ptr, size_t len) {
    (void)len;
    return (uint32_t)(uintptr_t)ptr;
}

BLOODY_WASM_EXPORT(bloody_wasm_pad_set)
void bloody_wasm_pad_set(
    uint32_t slot, uint32_t connected, uint32_t buttons,
    float lx, float ly, float rx, float ry, float lt, float rt
) {
    if (slot >= 4u) return;
    BloodyWasmPad *p = &g_bloody_wasm_pads[slot];
    p->connected = connected;
    p->buttons = buttons;
    p->lx = lx; p->ly = ly;
    p->rx = rx; p->ry = ry;
    p->lt = lt; p->rt = rt;
}

uint32_t bloody_wasm_pad_connected(uint32_t slot) {
    return slot < 4u ? g_bloody_wasm_pads[slot].connected : 0u;
}

uint32_t bloody_wasm_pad_buttons(uint32_t slot) {
    return slot < 4u ? g_bloody_wasm_pads[slot].buttons : 0u;
}

float bloody_wasm_pad_axis(uint32_t slot, uint32_t axis_idx) {
    if (slot >= 4u) return 0.0f;
    BloodyWasmPad *p = &g_bloody_wasm_pads[slot];
    switch (axis_idx) {
        case 0u: return p->lx;
        case 1u: return p->ly;
        case 2u: return p->rx;
        case 3u: return p->ry;
        case 4u: return p->lt;
        case 5u: return p->rt;
        default: return 0.0f;
    }
}

void bloody_wasm_rumble_set(uint32_t slot, float low_freq, float high_freq, uint32_t duration_ms) {
    if (slot >= 4u) return;
    g_bloody_wasm_pads[slot].rumble_low = low_freq;
    g_bloody_wasm_pads[slot].rumble_high = high_freq;
    g_bloody_wasm_pads[slot].rumble_ms = duration_ms;
}

BLOODY_WASM_EXPORT(bloody_wasm_rumble_pop_ms)
uint32_t bloody_wasm_rumble_pop_ms(uint32_t slot) {
    if (slot >= 4u) return 0u;
    uint32_t ms = g_bloody_wasm_pads[slot].rumble_ms;
    g_bloody_wasm_pads[slot].rumble_ms = 0u;
    return ms;
}

BLOODY_WASM_EXPORT(bloody_wasm_rumble_low)
float bloody_wasm_rumble_low(uint32_t slot) {
    return slot < 4u ? g_bloody_wasm_pads[slot].rumble_low : 0.0f;
}

BLOODY_WASM_EXPORT(bloody_wasm_rumble_high)
float bloody_wasm_rumble_high(uint32_t slot) {
    return slot < 4u ? g_bloody_wasm_pads[slot].rumble_high : 0.0f;
}

static float g_pointer_x = 0.0f;
static float g_pointer_y = 0.0f;
static float g_pointer_dx = 0.0f;
static float g_pointer_dy = 0.0f;
static uint32_t g_pointer_buttons = 0u;
static uint32_t g_pointer_down_edges = 0u;
static uint32_t g_pointer_up_edges = 0u;
static float g_pointer_wheel = 0.0f;
static float g_pointer_wheel_x = 0.0f;
static uint32_t g_pointer_scroll_unit = 0u;
static int32_t g_pointer_lock_req = -1;
static uint32_t g_pointer_locked = 0u;

BLOODY_WASM_EXPORT(bloody_wasm_pointer_set)
void bloody_wasm_pointer_set(float x, float y, uint32_t buttons, float wheel) {
    uint32_t newly_down = buttons & ~g_pointer_buttons;
    uint32_t newly_up = g_pointer_buttons & ~buttons;
    g_pointer_down_edges |= newly_down;
    g_pointer_up_edges |= newly_up;
    g_pointer_x = x;
    g_pointer_y = y;
    g_pointer_buttons = buttons;
    g_pointer_wheel += wheel;
}

BLOODY_WASM_EXPORT(bloody_wasm_pointer_set_edges)
void bloody_wasm_pointer_set_edges(uint32_t down_edges, uint32_t up_edges) {
    g_pointer_down_edges |= down_edges;
    g_pointer_up_edges |= up_edges;
}

BLOODY_WASM_EXPORT(bloody_wasm_pointer_add_wheel)
void bloody_wasm_pointer_add_wheel(float wheel_x, float wheel_y, uint32_t scroll_unit) {
    g_pointer_wheel_x += wheel_x;
    g_pointer_wheel += wheel_y;
    g_pointer_scroll_unit = scroll_unit <= 2u ? scroll_unit : 0u;
}

BLOODY_WASM_EXPORT(bloody_wasm_pointer_add_delta)
void bloody_wasm_pointer_add_delta(float dx, float dy) {
    g_pointer_dx += dx;
    g_pointer_dy += dy;
}

float bloody_wasm_pointer_x(void) {
    return g_pointer_x;
}

float bloody_wasm_pointer_y(void) {
    return g_pointer_y;
}

float bloody_wasm_pointer_dx(void) {
    float dx = g_pointer_dx;
    g_pointer_dx = 0.0f;
    return dx;
}

float bloody_wasm_pointer_dy(void) {
    float dy = g_pointer_dy;
    g_pointer_dy = 0.0f;
    return dy;
}

uint32_t bloody_wasm_pointer_buttons(void) {
    return g_pointer_buttons;
}

uint32_t bloody_wasm_pointer_down_edges(void) {
    uint32_t e = g_pointer_down_edges;
    g_pointer_down_edges = 0u;
    return e;
}

uint32_t bloody_wasm_pointer_up_edges(void) {
    uint32_t e = g_pointer_up_edges;
    g_pointer_up_edges = 0u;
    return e;
}

float bloody_wasm_pointer_wheel(void) {
    float w = g_pointer_wheel;
    g_pointer_wheel = 0.0f;
    return w;
}

float bloody_wasm_pointer_wheel_x(void) {
    float w = g_pointer_wheel_x;
    g_pointer_wheel_x = 0.0f;
    return w;
}

uint32_t bloody_wasm_pointer_scroll_unit(void) {
    uint32_t u = g_pointer_scroll_unit;
    g_pointer_scroll_unit = 0u;
    return u;
}

BLOODY_WASM_EXPORT(bloody_wasm_pointer_lock_request)
void bloody_wasm_pointer_lock_request(uint32_t locked) {
    g_pointer_lock_req = locked ? 1 : 0;
}

BLOODY_WASM_EXPORT(bloody_wasm_pointer_lock_take_request)
int32_t bloody_wasm_pointer_lock_take_request(void) {
    int32_t req = g_pointer_lock_req;
    g_pointer_lock_req = -1;
    return req;
}

BLOODY_WASM_EXPORT(bloody_wasm_pointer_lock_set_state)
void bloody_wasm_pointer_lock_set_state(uint32_t locked) {
    g_pointer_locked = locked ? 1u : 0u;
}

BLOODY_WASM_EXPORT(bloody_wasm_pointer_lock_is_locked)
uint32_t bloody_wasm_pointer_lock_is_locked(void) {
    return g_pointer_locked;
}

static uint64_t g_hid_words[4];
static uint64_t g_hid_pressed[4];
static uint64_t g_hid_released[4];

BLOODY_WASM_EXPORT(bloody_wasm_hid_set_word)
void bloody_wasm_hid_set_word(uint32_t word_idx, uint64_t bits) {
    if (word_idx < 4u) {
        uint64_t prev = g_hid_words[word_idx];
        g_hid_pressed[word_idx] |= bits & ~prev;
        g_hid_released[word_idx] |= prev & ~bits;
        g_hid_words[word_idx] = bits;
    }
}

uint64_t bloody_wasm_hid_get_word(uint32_t word_idx) {
    return word_idx < 4u ? g_hid_words[word_idx] : 0u;
}

uint64_t bloody_wasm_hid_take_pressed_word(uint32_t word_idx) {
    if (word_idx >= 4u) return 0u;
    uint64_t v = g_hid_pressed[word_idx];
    g_hid_pressed[word_idx] = 0u;
    return v;
}

uint64_t bloody_wasm_hid_take_released_word(uint32_t word_idx) {
    if (word_idx >= 4u) return 0u;
    uint64_t v = g_hid_released[word_idx];
    g_hid_released[word_idx] = 0u;
    return v;
}

BLOODY_WASM_EXPORT(bloody_wasm_hid_set_u32)
void bloody_wasm_hid_set_u32(uint32_t half_idx, uint32_t bits) {
    if (half_idx >= 8u) return;
    uint32_t w = half_idx >> 1;
    uint32_t prev_half = (half_idx & 1u) == 0u
        ? (uint32_t)(g_hid_words[w] & 0xFFFFFFFFULL)
        : (uint32_t)(g_hid_words[w] >> 32);
    uint32_t down = bits & ~prev_half;
    uint32_t up = prev_half & ~bits;
    if ((half_idx & 1u) == 0u) {
        g_hid_words[w] = (g_hid_words[w] & 0xFFFFFFFF00000000ULL) | (uint64_t)bits;
        g_hid_pressed[w] |= (uint64_t)down;
        g_hid_released[w] |= (uint64_t)up;
    } else {
        g_hid_words[w] = (g_hid_words[w] & 0x00000000FFFFFFFFULL) | ((uint64_t)bits << 32);
        g_hid_pressed[w] |= ((uint64_t)down << 32);
        g_hid_released[w] |= ((uint64_t)up << 32);
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_hid_set_edges_u32)
void bloody_wasm_hid_set_edges_u32(uint32_t half_idx, uint32_t pressed_bits, uint32_t released_bits) {
    if (half_idx >= 8u) return;
    uint32_t w = half_idx >> 1;
    if ((half_idx & 1u) == 0u) {
        g_hid_pressed[w] |= (uint64_t)pressed_bits;
        g_hid_released[w] |= (uint64_t)released_bits;
    } else {
        g_hid_pressed[w] |= ((uint64_t)pressed_bits << 32);
        g_hid_released[w] |= ((uint64_t)released_bits << 32);
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_hid_set_key)
void bloody_wasm_hid_set_key(uint32_t hid_code, uint32_t down) {
    if (hid_code == 0u || hid_code >= 256u) return;
    uint32_t w = hid_code >> 6;
    uint64_t mask = 1ULL << (hid_code & 63u);
    if (down) {
        if ((g_hid_words[w] & mask) == 0u) g_hid_pressed[w] |= mask;
        g_hid_words[w] |= mask;
    } else {
        if ((g_hid_words[w] & mask) != 0u) g_hid_released[w] |= mask;
        g_hid_words[w] &= ~mask;
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_hid_clear)
void bloody_wasm_hid_clear(void) {
    for (uint32_t i = 0u; i < 4u; ++i) {
        g_hid_words[i] = 0u;
        g_hid_pressed[i] = 0u;
        g_hid_released[i] = 0u;
    }
}

static uint32_t g_canvas_width = 1280u;
static uint32_t g_canvas_height = 720u;
static float g_canvas_dpr = 1.0f;

BLOODY_WASM_EXPORT(bloody_wasm_canvas_set)
void bloody_wasm_canvas_set(uint32_t width, uint32_t height, float dpr) {
    g_canvas_width = width;
    g_canvas_height = height;
    g_canvas_dpr = dpr;
}

uint32_t bloody_wasm_canvas_width(void) {
    return g_canvas_width;
}

uint32_t bloody_wasm_canvas_height(void) {
    return g_canvas_height;
}

float bloody_wasm_canvas_dpr(void) {
    return g_canvas_dpr;
}

static uint32_t g_cursor_style = 0u;

void bloody_wasm_cursor_set(uint32_t style) {
    g_cursor_style = style;
}

BLOODY_WASM_EXPORT(bloody_wasm_cursor_get)
uint32_t bloody_wasm_cursor_get(void) {
    return g_cursor_style;
}

#define BLOODY_WASM_MAX_TOUCHES 10u

typedef struct BloodyWasmTouch {
    uint32_t active;
    uint32_t id;
    float x;
    float y;
    uint32_t phase;
} BloodyWasmTouch;

static BloodyWasmTouch g_touches[BLOODY_WASM_MAX_TOUCHES];

BLOODY_WASM_EXPORT(bloody_wasm_touch_set)
void bloody_wasm_touch_set(uint32_t id, float x, float y, uint32_t phase) {
    if (phase > 3u) phase = 3u;
    int slot = -1;
    for (uint32_t i = 0u; i < BLOODY_WASM_MAX_TOUCHES; ++i) {
        if (g_touches[i].active && g_touches[i].id == id) {
            slot = (int)i;
            break;
        }
    }
    if (slot < 0) {
        for (uint32_t i = 0u; i < BLOODY_WASM_MAX_TOUCHES; ++i) {
            if (!g_touches[i].active) {
                slot = (int)i;
                break;
            }
        }
    }
    if (slot < 0) return;
    g_touches[slot].active = 1u;
    g_touches[slot].id = id;
    g_touches[slot].x = x;
    g_touches[slot].y = y;
    g_touches[slot].phase = phase;
}

BLOODY_WASM_EXPORT(bloody_wasm_touch_clear_ended)
void bloody_wasm_touch_clear_ended(void) {
    for (uint32_t i = 0u; i < BLOODY_WASM_MAX_TOUCHES; ++i) {
        if (g_touches[i].active && g_touches[i].phase >= 2u) {
            g_touches[i].active = 0u;
        }
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_touch_clear_all)
void bloody_wasm_touch_clear_all(void) {
    for (uint32_t i = 0u; i < BLOODY_WASM_MAX_TOUCHES; ++i) {
        g_touches[i].active = 0u;
        g_touches[i].id = 0u;
        g_touches[i].x = 0.0f;
        g_touches[i].y = 0.0f;
        g_touches[i].phase = 0u;
    }
}

static const BloodyWasmTouch *bloody_wasm_touch_at(uint32_t idx) {
    uint32_t seen = 0u;
    for (uint32_t i = 0u; i < BLOODY_WASM_MAX_TOUCHES; ++i) {
        if (!g_touches[i].active) continue;
        if (seen == idx) return &g_touches[i];
        seen++;
    }
    return NULL;
}

uint32_t bloody_wasm_touch_count(void) {
    uint32_t c = 0u;
    for (uint32_t i = 0u; i < BLOODY_WASM_MAX_TOUCHES; ++i) {
        if (g_touches[i].active) c++;
    }
    return c;
}

uint32_t bloody_wasm_touch_id(uint32_t idx) {
    const BloodyWasmTouch *t = bloody_wasm_touch_at(idx);
    return t ? t->id : 0u;
}

float bloody_wasm_touch_x(uint32_t idx) {
    const BloodyWasmTouch *t = bloody_wasm_touch_at(idx);
    return t ? t->x : 0.0f;
}

float bloody_wasm_touch_y(uint32_t idx) {
    const BloodyWasmTouch *t = bloody_wasm_touch_at(idx);
    return t ? t->y : 0.0f;
}

uint32_t bloody_wasm_touch_phase(uint32_t idx) {
    const BloodyWasmTouch *t = bloody_wasm_touch_at(idx);
    return t ? t->phase : 0u;
}

static float g_gesture_pinch = 0.0f;
static float g_gesture_rotate = 0.0f;

BLOODY_WASM_EXPORT(bloody_wasm_gesture_add)
void bloody_wasm_gesture_add(float pinch_delta, float rotate_rad) {
    g_gesture_pinch += pinch_delta;
    g_gesture_rotate += rotate_rad;
}

float bloody_wasm_gesture_pinch(void) {
    float v = g_gesture_pinch;
    g_gesture_pinch = 0.0f;
    return v;
}

float bloody_wasm_gesture_rotate(void) {
    float v = g_gesture_rotate;
    g_gesture_rotate = 0.0f;
    return v;
}

#define BLOODY_WASM_IME_PREEDIT_CAP 4096u
#define BLOODY_WASM_IME_COMMIT_CAP 16384u

static uint8_t g_ime_preedit[BLOODY_WASM_IME_PREEDIT_CAP];
static uint32_t g_ime_preedit_len = 0u;
static uint32_t g_ime_cursor_start = 0u;
static uint32_t g_ime_cursor_end = 0u;
static uint32_t g_ime_active = 0u;

static uint8_t g_ime_commit_ring[BLOODY_WASM_IME_COMMIT_CAP];
static uint32_t g_ime_commit_head = 0u;
static uint32_t g_ime_commit_count = 0u;

static uint32_t utf8_floor_boundary(const uint8_t *buf, uint32_t len) {
    if (len == 0u) return 0u;
    uint32_t i = len;
    while (i > 0u && (buf[i - 1u] & 0xC0u) == 0x80u) {
        i--;
    }
    if (i == 0u) return 0u;
    uint32_t lead_idx = i - 1u;
    uint8_t lead = buf[lead_idx];
    uint32_t expected = 1u;
    if ((lead & 0x80u) == 0x00u) expected = 1u;
    else if ((lead & 0xE0u) == 0xC0u) expected = 2u;
    else if ((lead & 0xF0u) == 0xE0u) expected = 3u;
    else if ((lead & 0xF8u) == 0xF0u) expected = 4u;
    else return lead_idx;
    if (len - lead_idx < expected) return lead_idx;
    if (len - lead_idx > expected) return lead_idx + expected;
    return len;
}

BLOODY_WASM_EXPORT(bloody_wasm_ime_preedit_ptr)
uint32_t bloody_wasm_ime_preedit_ptr(void) {
    return (uint32_t)(uintptr_t)g_ime_preedit;
}

BLOODY_WASM_EXPORT(bloody_wasm_ime_preedit_cap)
uint32_t bloody_wasm_ime_preedit_cap(void) {
    return BLOODY_WASM_IME_PREEDIT_CAP;
}

BLOODY_WASM_EXPORT(bloody_wasm_ime_set_preedit_len)
void bloody_wasm_ime_set_preedit_len(uint32_t len, uint32_t cursor_start, uint32_t cursor_end) {
    if (len > BLOODY_WASM_IME_PREEDIT_CAP) len = BLOODY_WASM_IME_PREEDIT_CAP;
    len = utf8_floor_boundary(g_ime_preedit, len);
    g_ime_preedit_len = len;
    g_ime_cursor_start = cursor_start <= len ? utf8_floor_boundary(g_ime_preedit, cursor_start) : len;
    g_ime_cursor_end = cursor_end <= len ? utf8_floor_boundary(g_ime_preedit, cursor_end) : len;
    if (len > 0u) g_ime_active = 1u;
}

BLOODY_WASM_EXPORT(bloody_wasm_ime_preedit_write_byte)
void bloody_wasm_ime_preedit_write_byte(uint32_t idx, uint32_t byte_val) {
    if (idx < BLOODY_WASM_IME_PREEDIT_CAP) {
        g_ime_preedit[idx] = (uint8_t)(byte_val & 0xFFu);
    }
}

uint32_t bloody_wasm_ime_preedit_len(void) {
    return g_ime_preedit_len;
}

uint32_t bloody_wasm_ime_preedit_byte(uint32_t idx) {
    return idx < g_ime_preedit_len ? (uint32_t)g_ime_preedit[idx] : 0u;
}

uint32_t bloody_wasm_ime_cursor_start(void) {
    return g_ime_cursor_start;
}

uint32_t bloody_wasm_ime_cursor_end(void) {
    return g_ime_cursor_end;
}

uint32_t bloody_wasm_ime_is_active(void) {
    return g_ime_active;
}

BLOODY_WASM_EXPORT(bloody_wasm_ime_set_active)
void bloody_wasm_ime_set_active(uint32_t active) {
    g_ime_active = active ? 1u : 0u;
    if (!g_ime_active) {
        g_ime_preedit_len = 0u;
        g_ime_cursor_start = 0u;
        g_ime_cursor_end = 0u;
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_ime_commit_push_byte)
void bloody_wasm_ime_commit_push_byte(uint32_t byte_val) {
    uint32_t tail = (g_ime_commit_head + g_ime_commit_count) % BLOODY_WASM_IME_COMMIT_CAP;
    if (g_ime_commit_count == BLOODY_WASM_IME_COMMIT_CAP) {
        g_ime_commit_ring[tail] = (uint8_t)(byte_val & 0xFFu);
        g_ime_commit_head = (g_ime_commit_head + 1u) % BLOODY_WASM_IME_COMMIT_CAP;
        /* Never leave orphaned UTF-8 continuation bytes at the ring head. */
        while (g_ime_commit_count > 1u && (g_ime_commit_ring[g_ime_commit_head] & 0xC0u) == 0x80u) {
            g_ime_commit_head = (g_ime_commit_head + 1u) % BLOODY_WASM_IME_COMMIT_CAP;
            g_ime_commit_count--;
        }
    } else {
        g_ime_commit_ring[tail] = (uint8_t)(byte_val & 0xFFu);
        g_ime_commit_count++;
    }
}

uint32_t bloody_wasm_ime_commit_len(void) {
    return g_ime_commit_count;
}

uint32_t bloody_wasm_ime_commit_pop_byte(void) {
    if (g_ime_commit_count == 0u) return 0u;
    uint32_t v = (uint32_t)g_ime_commit_ring[g_ime_commit_head];
    g_ime_commit_head = (g_ime_commit_head + 1u) % BLOODY_WASM_IME_COMMIT_CAP;
    g_ime_commit_count--;
    return v;
}

BLOODY_WASM_EXPORT(bloody_wasm_ime_commit_clear)
void bloody_wasm_ime_commit_clear(void) {
    g_ime_commit_head = 0u;
    g_ime_commit_count = 0u;
}

BLOODY_WASM_EXPORT(bloody_wasm_ime_clear)
void bloody_wasm_ime_clear(void) {
    g_ime_active = 0u;
    g_ime_preedit_len = 0u;
    g_ime_cursor_start = 0u;
    g_ime_cursor_end = 0u;
    g_ime_commit_head = 0u;
    g_ime_commit_count = 0u;
}

#define BLOODY_WASM_ENDED_VOICE_CAP 4096u

static uint32_t g_audio_ended_voices[BLOODY_WASM_ENDED_VOICE_CAP];
static uint32_t g_audio_ended_head = 0u;
static uint32_t g_audio_ended_count = 0u;
static double g_audio_clock_sec = 0.0;

BLOODY_WASM_EXPORT(bloody_wasm_audio_set_clock)
void bloody_wasm_audio_set_clock(double sec) {
    if (sec >= 0.0 && (sec - sec) == 0.0) {
        g_audio_clock_sec = sec;
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_audio_get_clock)
double bloody_wasm_audio_get_clock(void) {
    return g_audio_clock_sec;
}

BLOODY_WASM_EXPORT(bloody_wasm_audio_push_ended_voice)
void bloody_wasm_audio_push_ended_voice(uint32_t voice_id) {
    if (voice_id == 0u) return;
    uint32_t tail = (g_audio_ended_head + g_audio_ended_count) % BLOODY_WASM_ENDED_VOICE_CAP;
    if (g_audio_ended_count == BLOODY_WASM_ENDED_VOICE_CAP) {
        g_audio_ended_voices[tail] = voice_id;
        g_audio_ended_head = (g_audio_ended_head + 1u) % BLOODY_WASM_ENDED_VOICE_CAP;
    } else {
        g_audio_ended_voices[tail] = voice_id;
        g_audio_ended_count++;
    }
}

BLOODY_WASM_EXPORT(bloody_wasm_audio_ended_voice_len)
uint32_t bloody_wasm_audio_ended_voice_len(void) {
    return g_audio_ended_count;
}

BLOODY_WASM_EXPORT(bloody_wasm_audio_ended_voice_cap)
uint32_t bloody_wasm_audio_ended_voice_cap(void) {
    return BLOODY_WASM_ENDED_VOICE_CAP;
}

uint32_t bloody_wasm_audio_pop_ended_voice(void) {
    if (g_audio_ended_count == 0u) return 0u;
    uint32_t v = g_audio_ended_voices[g_audio_ended_head];
    g_audio_ended_head = (g_audio_ended_head + 1u) % BLOODY_WASM_ENDED_VOICE_CAP;
    g_audio_ended_count--;
    return v;
}

void bloody_wasm_audio_clear_ended_voices(void) {
    g_audio_ended_head = 0u;
    g_audio_ended_count = 0u;
}
