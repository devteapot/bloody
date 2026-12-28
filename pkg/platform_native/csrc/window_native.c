#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef __linux__
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <locale.h>
#include <poll.h>
#include <signal.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/keysym.h>
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <imm.h>
#endif

#define BPN_BACKEND_HEADLESS 0u
#define BPN_BACKEND_WAYLAND  1u
#define BPN_BACKEND_X11      2u
#define BPN_BACKEND_WIN32    4u

#define BPN_MAX_TOUCHES 10u
#define BPN_MAX_TOUCH_EVENTS 64u
#define BPN_MAX_CLIPBOARD_BYTES (64u * 1024u * 1024u)
#define BPN_MAX_TEXT_BYTES (1024u * 1024u)

typedef struct BpnTouchPoint {
    uint32_t active;
    uint64_t id;
    float x;
    float y;
    float pressure;
    uint32_t phase;
} BpnTouchPoint;

typedef struct BpnTouchEvent {
    uint64_t id;
    float x;
    float y;
    float pressure;
    uint32_t phase;
} BpnTouchEvent;

/* Trims `len` down so it never cuts inside a multi-byte UTF-8 character. */
static size_t bpn_utf8_trim_len(const uint8_t *buf, size_t len) {
    if (!buf || len == 0u) return 0u;
    size_t i = len;
    /* Walk back over continuation bytes (10xxxxxx), at most 3 bytes. */
    size_t cont = 0u;
    while (i > 0u && cont < 3u && (buf[i - 1u] & 0xC0u) == 0x80u) {
        i--;
        cont++;
    }
    if (i == 0u) return 0u;
    uint8_t lead = buf[i - 1u];
    size_t need = 1u;
    if ((lead & 0x80u) == 0x00u) need = 1u;
    else if ((lead & 0xE0u) == 0xC0u) need = 2u;
    else if ((lead & 0xF0u) == 0xE0u) need = 3u;
    else if ((lead & 0xF8u) == 0xF0u) need = 4u;
    else return i - 1u;
    size_t have = len - (i - 1u);
    if (have < need) return i - 1u;
    return len;
}

static int bpn_is_valid_utf8(const uint8_t *s, size_t len) {
    size_t i = 0u;
    while (i < len) {
        uint8_t c = s[i];
        if (c < 0x80u) {
            i += 1u;
        } else if ((c & 0xE0u) == 0xC0u) {
            if (i + 1u >= len || (s[i + 1u] & 0xC0u) != 0x80u) return 0;
            uint32_t cp = ((uint32_t)(c & 0x1Fu) << 6) | (uint32_t)(s[i + 1u] & 0x3Fu);
            if (cp < 0x80u) return 0;
            i += 2u;
        } else if ((c & 0xF0u) == 0xE0u) {
            if (i + 2u >= len || (s[i + 1u] & 0xC0u) != 0x80u || (s[i + 2u] & 0xC0u) != 0x80u) return 0;
            uint32_t cp = ((uint32_t)(c & 0x0Fu) << 12) | ((uint32_t)(s[i + 1u] & 0x3Fu) << 6) | (uint32_t)(s[i + 2u] & 0x3Fu);
            if (cp < 0x800u || (cp >= 0xD800u && cp <= 0xDFFFu)) return 0;
            i += 3u;
        } else if ((c & 0xF8u) == 0xF0u) {
            if (i + 3u >= len || (s[i + 1u] & 0xC0u) != 0x80u || (s[i + 2u] & 0xC0u) != 0x80u || (s[i + 3u] & 0xC0u) != 0x80u) return 0;
            uint32_t cp = ((uint32_t)(c & 0x07u) << 18) | ((uint32_t)(s[i + 1u] & 0x3Fu) << 12) |
                          ((uint32_t)(s[i + 2u] & 0x3Fu) << 6) | (uint32_t)(s[i + 3u] & 0x3Fu);
            if (cp < 0x10000u || cp > 0x10FFFFu) return 0;
            i += 4u;
        } else {
            return 0;
        }
    }
    return 1;
}

static int bpn_buf_append(uint8_t **buf, uint32_t *len, uint32_t *cap, const uint8_t *src, size_t src_len, size_t max_bytes) {
    if (!buf || !len || !cap || !src || src_len == 0u) return 0;
    if ((size_t)(*len) > max_bytes || src_len > max_bytes - (size_t)(*len)) return 0;
    size_t need = (size_t)(*len) + src_len;
    if (need > (size_t)(*cap)) {
        size_t new_cap = (*cap == 0u) ? 256u : (size_t)(*cap);
        while (new_cap < need) {
            if (new_cap >= max_bytes / 2u) {
                new_cap = max_bytes;
                break;
            }
            new_cap *= 2u;
        }
        uint8_t *nb = (uint8_t *)realloc(*buf, new_cap);
        if (!nb) return 0;
        *buf = nb;
        *cap = (uint32_t)new_cap;
    }
    memcpy((*buf) + (*len), src, src_len);
    *len += (uint32_t)src_len;
    return 1;
}

static int bpn_buf_set(uint8_t **buf, uint32_t *len, uint32_t *cap, const uint8_t *src, size_t src_len, size_t max_bytes) {
    if (!buf || !len || !cap) return 0;
    *len = 0u;
    if (!src || src_len == 0u) return 1;
    return bpn_buf_append(buf, len, cap, src, src_len, max_bytes);
}

#ifdef __linux__
static int bpn_buf_append_latin1_as_utf8(uint8_t **buf, uint32_t *len, uint32_t *cap, const uint8_t *src, size_t src_len, size_t max_bytes) {
    if (!buf || !len || !cap || !src) return 0;
    if (src_len == 0u) return 1;
    if ((size_t)(*len) > max_bytes) return 0;
    size_t rem_cap = max_bytes - (size_t)(*len);
    size_t out_len = 0u;
    for (size_t i = 0u; i < src_len; ++i) {
        size_t add = (src[i] < 0x80u) ? 1u : 2u;
        if (add > rem_cap - out_len) return 0;
        out_len += add;
    }
    size_t need = (size_t)(*len) + out_len;
    if (need > (size_t)(*cap)) {
        size_t new_cap = (*cap == 0u) ? 256u : (size_t)(*cap);
        while (new_cap < need) {
            if (new_cap >= max_bytes / 2u) {
                new_cap = max_bytes;
                break;
            }
            new_cap *= 2u;
        }
        uint8_t *nb = (uint8_t *)realloc(*buf, new_cap);
        if (!nb) return 0;
        *buf = nb;
        *cap = (uint32_t)new_cap;
    }
    uint8_t *dst = (*buf) + (*len);
    for (size_t i = 0u; i < src_len; ++i) {
        uint8_t b = src[i];
        if (b < 0x80u) {
            *dst++ = b;
        } else {
            *dst++ = (uint8_t)(0xC0u | (b >> 6));
            *dst++ = (uint8_t)(0x80u | (b & 0x3Fu));
        }
    }
    *len += (uint32_t)out_len;
    return 1;
}

static uint8_t *bpn_utf8_to_latin1(const uint8_t *src, size_t src_len, size_t *out_len) {
    if (!out_len) return NULL;
    *out_len = 0u;
    size_t alloc_len = src_len > 0u ? src_len : 1u;
    uint8_t *dst = (uint8_t *)malloc(alloc_len);
    if (!dst) return NULL;
    size_t i = 0u;
    size_t n = 0u;
    while (i < src_len) {
        uint8_t b0 = src[i];
        if (b0 < 0x80u) {
            dst[n++] = b0;
            i += 1u;
        } else if ((b0 & 0xE0u) == 0xC0u && i + 1u < src_len &&
                   (src[i + 1u] & 0xC0u) == 0x80u) {
            uint32_t cp = ((uint32_t)(b0 & 0x1Fu) << 6) | (uint32_t)(src[i + 1u] & 0x3Fu);
            dst[n++] = (cp >= 0x80u && cp <= 0xFFu) ? (uint8_t)cp : (uint8_t)'?';
            i += 2u;
        } else if ((b0 & 0xF0u) == 0xE0u && i + 2u < src_len &&
                   (src[i + 1u] & 0xC0u) == 0x80u &&
                   (src[i + 2u] & 0xC0u) == 0x80u) {
            dst[n++] = (uint8_t)'?';
            i += 3u;
        } else if ((b0 & 0xF8u) == 0xF0u && i + 3u < src_len &&
                   (src[i + 1u] & 0xC0u) == 0x80u &&
                   (src[i + 2u] & 0xC0u) == 0x80u &&
                   (src[i + 3u] & 0xC0u) == 0x80u) {
            dst[n++] = (uint8_t)'?';
            i += 4u;
        } else {
            dst[n++] = (uint8_t)'?';
            i += 1u;
        }
    }
    *out_len = n;
    return dst;
}

static long bpn_elapsed_ms(struct timespec start_ts, struct timespec now_ts) {
    return (now_ts.tv_sec - start_ts.tv_sec) * 1000l +
           (now_ts.tv_nsec - start_ts.tv_nsec) / 1000000l;
}
#endif

static uint64_t g_bpn_next_window_id = 1ULL;

#define BPN_BIT_W      (1ULL << 0)
#define BPN_BIT_S      (1ULL << 1)
#define BPN_BIT_A      (1ULL << 2)
#define BPN_BIT_D      (1ULL << 3)
#define BPN_BIT_UP     (1ULL << 4)
#define BPN_BIT_DOWN   (1ULL << 5)
#define BPN_BIT_LEFT   (1ULL << 6)
#define BPN_BIT_RIGHT  (1ULL << 7)
#define BPN_BIT_SPACE  (1ULL << 8)
#define BPN_BIT_ENTER  (1ULL << 9)
#define BPN_BIT_ESC    (1ULL << 10)
#define BPN_BIT_J      (1ULL << 11)
#define BPN_BIT_K      (1ULL << 12)
#define BPN_BIT_E      (1ULL << 13)
#define BPN_BIT_P      (1ULL << 14)
#define BPN_BIT_1      (1ULL << 15)
#define BPN_BIT_2      (1ULL << 16)
#define BPN_BIT_3      (1ULL << 17)
#define BPN_BIT_Q      (1ULL << 18)
#define BPN_BIT_R      (1ULL << 19)
#define BPN_BIT_LSHIFT (1ULL << 20)
#define BPN_BIT_LCTRL  (1ULL << 21)
#define BPN_BIT_C      (1ULL << 22)
#define BPN_BIT_B      (1ULL << 23)
#define BPN_BIT_G      (1ULL << 24)
#define BPN_BIT_4      (1ULL << 25)
#define BPN_BIT_5      (1ULL << 26)
#define BPN_BIT_TAB    (1ULL << 27)
#define BPN_BIT_M      (1ULL << 28)

static void bpn_hid_set(uint64_t words[4], uint8_t hid) {
    if (hid == 0u) return;
    words[hid >> 6] |= (1ULL << (hid & 63u));
}

static void bpn_hid_clear(uint64_t words[4], uint8_t hid) {
    if (hid == 0u) return;
    words[hid >> 6] &= ~(1ULL << (hid & 63u));
}

static int bpn_hid_is_set(const uint64_t words[4], uint8_t hid) {
    if (hid == 0u) return 0;
    return (words[hid >> 6] & (1ULL << (hid & 63u))) != 0ULL;
}

#ifdef __linux__

struct bpn_wl_display;
struct bpn_wl_event_queue;
struct bpn_wl_proxy;
struct bpn_wl_array;
struct bpn_wl_interface;

typedef int32_t bpn_wl_fixed_t;

struct bpn_wl_message {
    const char *name;
    const char *signature;
    const struct bpn_wl_interface **types;
};

struct bpn_wl_interface {
    const char *name;
    int version;
    int method_count;
    const struct bpn_wl_message *methods;
    int event_count;
    const struct bpn_wl_message *events;
};

struct bpn_wl_array {
    size_t size;
    size_t alloc;
    void *data;
};

struct bpn_xkb_context;
struct bpn_xkb_keymap;
struct bpn_xkb_state;

typedef struct BpnXkbApi {
    int probed;
    int ok;
    void *lib;
    struct bpn_xkb_context *(*context_new)(int flags);
    void (*context_unref)(struct bpn_xkb_context *ctx);
    struct bpn_xkb_keymap *(*keymap_new_from_string)(
        struct bpn_xkb_context *ctx, const char *str, int format, int flags);
    struct bpn_xkb_keymap *(*keymap_new_from_names)(
        struct bpn_xkb_context *ctx, const void *names, int flags);
    void (*keymap_unref)(struct bpn_xkb_keymap *km);
    struct bpn_xkb_state *(*state_new)(struct bpn_xkb_keymap *km);
    void (*state_unref)(struct bpn_xkb_state *st);
    uint32_t (*state_update_mask)(
        struct bpn_xkb_state *st,
        uint32_t depressed_mods, uint32_t latched_mods, uint32_t locked_mods,
        uint32_t depressed_layout, uint32_t latched_layout, uint32_t locked_layout);
    int (*state_key_get_utf8)(struct bpn_xkb_state *st, uint32_t key, char *buf, size_t size);
    int (*keysym_to_utf8)(uint32_t keysym, char *buf, size_t size);
} BpnXkbApi;

static BpnXkbApi g_xkb_api;

static int bpn_xkb_ensure_loaded(void) {
    if (g_xkb_api.probed) return g_xkb_api.ok;
    g_xkb_api.probed = 1;
    g_xkb_api.lib = dlopen("libxkbcommon.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!g_xkb_api.lib) g_xkb_api.lib = dlopen("libxkbcommon.so", RTLD_LAZY | RTLD_LOCAL);
    if (!g_xkb_api.lib) return 0;

    void *s;
    s = dlsym(g_xkb_api.lib, "xkb_context_new"); if (s) memcpy(&g_xkb_api.context_new, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_context_unref"); if (s) memcpy(&g_xkb_api.context_unref, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_keymap_new_from_string"); if (s) memcpy(&g_xkb_api.keymap_new_from_string, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_keymap_new_from_names"); if (s) memcpy(&g_xkb_api.keymap_new_from_names, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_keymap_unref"); if (s) memcpy(&g_xkb_api.keymap_unref, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_state_new"); if (s) memcpy(&g_xkb_api.state_new, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_state_unref"); if (s) memcpy(&g_xkb_api.state_unref, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_state_update_mask"); if (s) memcpy(&g_xkb_api.state_update_mask, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_state_key_get_utf8"); if (s) memcpy(&g_xkb_api.state_key_get_utf8, &s, sizeof(s));
    s = dlsym(g_xkb_api.lib, "xkb_keysym_to_utf8"); if (s) memcpy(&g_xkb_api.keysym_to_utf8, &s, sizeof(s));

    if (g_xkb_api.context_new && g_xkb_api.context_unref &&
        g_xkb_api.keymap_new_from_string && g_xkb_api.keymap_new_from_names &&
        g_xkb_api.keymap_unref && g_xkb_api.state_new && g_xkb_api.state_unref &&
        g_xkb_api.state_update_mask && g_xkb_api.state_key_get_utf8) {
        g_xkb_api.ok = 1;
    }
    return g_xkb_api.ok;
}

/* libwayland-cursor.so.0 runtime ABI for visible Wayland cursors without cursor-shape. */
struct bpn_wl_cursor_theme;
struct bpn_wl_cursor_image {
    uint32_t width;
    uint32_t height;
    uint32_t hotspot_x;
    uint32_t hotspot_y;
    uint32_t delay;
};
struct bpn_wl_cursor {
    unsigned int image_count;
    struct bpn_wl_cursor_image **images;
    char *name;
};

typedef struct BpnWlCursorApi {
    int probed;
    int ok;
    void *lib;
    struct bpn_wl_cursor_theme *(*theme_load)(const char *name, int size, struct bpn_wl_proxy *shm);
    void (*theme_destroy)(struct bpn_wl_cursor_theme *theme);
    struct bpn_wl_cursor *(*theme_get_cursor)(struct bpn_wl_cursor_theme *theme, const char *name);
    struct bpn_wl_proxy *(*image_get_buffer)(struct bpn_wl_cursor_image *image);
} BpnWlCursorApi;

static BpnWlCursorApi g_wl_cursor_api;

static int bpn_wl_cursor_ensure_loaded(void) {
    if (g_wl_cursor_api.probed) return g_wl_cursor_api.ok;
    g_wl_cursor_api.probed = 1;
    g_wl_cursor_api.lib = dlopen("libwayland-cursor.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!g_wl_cursor_api.lib) g_wl_cursor_api.lib = dlopen("libwayland-cursor.so", RTLD_LAZY | RTLD_LOCAL);
    if (!g_wl_cursor_api.lib) return 0;

    void *s;
    s = dlsym(g_wl_cursor_api.lib, "wl_cursor_theme_load"); if (s) memcpy(&g_wl_cursor_api.theme_load, &s, sizeof(s));
    s = dlsym(g_wl_cursor_api.lib, "wl_cursor_theme_destroy"); if (s) memcpy(&g_wl_cursor_api.theme_destroy, &s, sizeof(s));
    s = dlsym(g_wl_cursor_api.lib, "wl_cursor_theme_get_cursor"); if (s) memcpy(&g_wl_cursor_api.theme_get_cursor, &s, sizeof(s));
    s = dlsym(g_wl_cursor_api.lib, "wl_cursor_image_get_buffer"); if (s) memcpy(&g_wl_cursor_api.image_get_buffer, &s, sizeof(s));

    if (g_wl_cursor_api.theme_load && g_wl_cursor_api.theme_destroy &&
        g_wl_cursor_api.theme_get_cursor && g_wl_cursor_api.image_get_buffer) {
        g_wl_cursor_api.ok = 1;
    }
    return g_wl_cursor_api.ok;
}

typedef struct BpnWlApi {
    void *lib;
    struct bpn_wl_display *(*display_connect)(const char *name);
    void (*display_disconnect)(struct bpn_wl_display *display);
    int (*display_roundtrip)(struct bpn_wl_display *display);
    int (*display_dispatch_pending)(struct bpn_wl_display *display);
    int (*display_dispatch_queue_pending)(struct bpn_wl_display *display, struct bpn_wl_event_queue *queue);
    int (*display_flush)(struct bpn_wl_display *display);
    int (*display_prepare_read)(struct bpn_wl_display *display);
    int (*display_read_events)(struct bpn_wl_display *display);
    void (*display_cancel_read)(struct bpn_wl_display *display);
    int (*display_get_fd)(struct bpn_wl_display *display);
    int (*display_get_error)(struct bpn_wl_display *display);
    struct bpn_wl_event_queue *(*display_create_queue)(struct bpn_wl_display *display);
    void (*event_queue_destroy)(struct bpn_wl_event_queue *queue);
    void (*proxy_set_queue)(struct bpn_wl_proxy *proxy, struct bpn_wl_event_queue *queue);
    void (*proxy_marshal)(struct bpn_wl_proxy *p, uint32_t opcode, ...);
    struct bpn_wl_proxy *(*proxy_marshal_constructor)(
        struct bpn_wl_proxy *proxy,
        uint32_t opcode,
        const struct bpn_wl_interface *interface,
        ...);
    struct bpn_wl_proxy *(*proxy_marshal_constructor_versioned)(
        struct bpn_wl_proxy *proxy,
        uint32_t opcode,
        const struct bpn_wl_interface *interface,
        uint32_t version,
        ...);
    int (*proxy_add_listener)(struct bpn_wl_proxy *proxy, void (**implementation)(void), void *data);
    void (*proxy_destroy)(struct bpn_wl_proxy *proxy);
    const struct bpn_wl_interface *wl_registry_interface;
    const struct bpn_wl_interface *wl_compositor_interface;
    const struct bpn_wl_interface *wl_surface_interface;
    const struct bpn_wl_interface *wl_seat_interface;
    const struct bpn_wl_interface *wl_pointer_interface;
    const struct bpn_wl_interface *wl_keyboard_interface;
    const struct bpn_wl_interface *wl_touch_interface;
    const struct bpn_wl_interface *wl_shm_interface;
    const struct bpn_wl_interface *wl_data_device_manager_interface;
    const struct bpn_wl_interface *wl_data_device_interface;
    const struct bpn_wl_interface *wl_data_source_interface;
    const struct bpn_wl_interface *wl_data_offer_interface;
} BpnWlApi;

static const struct bpn_wl_interface bpn_xdg_wm_base_interface;
static const struct bpn_wl_interface bpn_xdg_surface_interface;
static const struct bpn_wl_interface bpn_xdg_toplevel_interface;
static const struct bpn_wl_interface bpn_zwp_pointer_constraints_v1_interface;
static const struct bpn_wl_interface bpn_zwp_locked_pointer_v1_interface;
static const struct bpn_wl_interface bpn_zwp_relative_pointer_manager_v1_interface;
static const struct bpn_wl_interface bpn_zwp_relative_pointer_v1_interface;
static const struct bpn_wl_interface bpn_wp_cursor_shape_manager_v1_interface;
static const struct bpn_wl_interface bpn_wp_cursor_shape_device_v1_interface;

static const struct bpn_wl_interface *bpn_xdg_null_types[6] = { NULL, NULL, NULL, NULL, NULL, NULL };
static const struct bpn_wl_interface *bpn_xdg_get_surface_types[2] = { &bpn_xdg_surface_interface, NULL };
static const struct bpn_wl_interface *bpn_xdg_get_toplevel_types[1] = { &bpn_xdg_toplevel_interface };
static const struct bpn_wl_interface *bpn_xdg_get_popup_types[3] = { NULL, &bpn_xdg_surface_interface, NULL };
static const struct bpn_wl_interface *bpn_xdg_set_parent_types[1] = { &bpn_xdg_toplevel_interface };
static const struct bpn_wl_interface *bpn_lock_pointer_types[5] = { &bpn_zwp_locked_pointer_v1_interface, NULL, NULL, NULL, NULL };
static const struct bpn_wl_interface *bpn_get_rel_pointer_types[2] = { &bpn_zwp_relative_pointer_v1_interface, NULL };
static const struct bpn_wl_interface *bpn_cursor_shape_get_ptr_types[2] = { &bpn_wp_cursor_shape_device_v1_interface, NULL };

static const struct bpn_wl_message bpn_xdg_wm_base_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
    { "create_positioner", "n", bpn_xdg_null_types },
    { "get_xdg_surface", "no", bpn_xdg_get_surface_types },
    { "pong", "u", bpn_xdg_null_types },
};

static const struct bpn_wl_message bpn_xdg_wm_base_events[] = {
    { "ping", "u", bpn_xdg_null_types },
};

static const struct bpn_wl_interface bpn_xdg_wm_base_interface = {
    "xdg_wm_base", 1,
    4, bpn_xdg_wm_base_requests,
    1, bpn_xdg_wm_base_events,
};

static const struct bpn_wl_message bpn_xdg_surface_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
    { "get_toplevel", "n", bpn_xdg_get_toplevel_types },
    { "get_popup", "n?oo", bpn_xdg_get_popup_types },
    { "set_window_geometry", "iiii", bpn_xdg_null_types },
    { "ack_configure", "u", bpn_xdg_null_types },
};

static const struct bpn_wl_message bpn_xdg_surface_events[] = {
    { "configure", "u", bpn_xdg_null_types },
};

static const struct bpn_wl_interface bpn_xdg_surface_interface = {
    "xdg_surface", 1,
    5, bpn_xdg_surface_requests,
    1, bpn_xdg_surface_events,
};

static const struct bpn_wl_message bpn_xdg_toplevel_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
    { "set_parent", "?o", bpn_xdg_set_parent_types },
    { "set_title", "s", bpn_xdg_null_types },
    { "set_app_id", "s", bpn_xdg_null_types },
    { "show_window_menu", "ouii", bpn_xdg_null_types },
    { "move", "ou", bpn_xdg_null_types },
    { "resize", "ouu", bpn_xdg_null_types },
    { "set_max_size", "ii", bpn_xdg_null_types },
    { "set_min_size", "ii", bpn_xdg_null_types },
    { "set_maximized", "", bpn_xdg_null_types },
    { "unset_maximized", "", bpn_xdg_null_types },
    { "set_fullscreen", "?o", bpn_xdg_null_types },
    { "unset_fullscreen", "", bpn_xdg_null_types },
    { "set_minimized", "", bpn_xdg_null_types },
};

static const struct bpn_wl_message bpn_xdg_toplevel_events[] = {
    { "configure", "iia", bpn_xdg_null_types },
    { "close", "", bpn_xdg_null_types },
};

static const struct bpn_wl_interface bpn_xdg_toplevel_interface = {
    "xdg_toplevel", 1,
    14, bpn_xdg_toplevel_requests,
    2, bpn_xdg_toplevel_events,
};

static const struct bpn_wl_message bpn_zwp_pointer_constraints_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
    { "lock_pointer", "noo?ou", bpn_lock_pointer_types },
    { "confine_pointer", "noo?ou", bpn_xdg_null_types },
};

static const struct bpn_wl_interface bpn_zwp_pointer_constraints_v1_interface = {
    "zwp_pointer_constraints_v1", 1,
    3, bpn_zwp_pointer_constraints_requests,
    0, NULL,
};

static const struct bpn_wl_message bpn_zwp_locked_pointer_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
    { "set_cursor_position_hint", "ff", bpn_xdg_null_types },
    { "set_region", "?o", bpn_xdg_null_types },
};

static const struct bpn_wl_message bpn_zwp_locked_pointer_events[] = {
    { "locked", "", bpn_xdg_null_types },
    { "unlocked", "", bpn_xdg_null_types },
};

static const struct bpn_wl_interface bpn_zwp_locked_pointer_v1_interface = {
    "zwp_locked_pointer_v1", 1,
    3, bpn_zwp_locked_pointer_requests,
    2, bpn_zwp_locked_pointer_events,
};

static const struct bpn_wl_message bpn_zwp_rel_mgr_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
    { "get_relative_pointer", "no", bpn_get_rel_pointer_types },
};

static const struct bpn_wl_interface bpn_zwp_relative_pointer_manager_v1_interface = {
    "zwp_relative_pointer_manager_v1", 1,
    2, bpn_zwp_rel_mgr_requests,
    0, NULL,
};

static const struct bpn_wl_message bpn_zwp_rel_ptr_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
};

static const struct bpn_wl_message bpn_zwp_rel_ptr_events[] = {
    { "relative_motion", "uuffff", bpn_xdg_null_types },
};

static const struct bpn_wl_interface bpn_zwp_relative_pointer_v1_interface = {
    "zwp_relative_pointer_v1", 1,
    1, bpn_zwp_rel_ptr_requests,
    1, bpn_zwp_rel_ptr_events,
};

/* wp_cursor_shape_manager_v1 / wp_cursor_shape_device_v1 protocol interfaces */
static const struct bpn_wl_message bpn_wp_cursor_shape_mgr_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
    { "get_pointer", "no", bpn_cursor_shape_get_ptr_types },
    { "get_tablet_tool_v2", "no", bpn_xdg_null_types },
};

static const struct bpn_wl_interface bpn_wp_cursor_shape_manager_v1_interface = {
    "wp_cursor_shape_manager_v1", 1,
    3, bpn_wp_cursor_shape_mgr_requests,
    0, NULL,
};

static const struct bpn_wl_message bpn_wp_cursor_shape_dev_requests[] = {
    { "destroy", "", bpn_xdg_null_types },
    { "set_shape", "uu", bpn_xdg_null_types },
};

static const struct bpn_wl_interface bpn_wp_cursor_shape_device_v1_interface = {
    "wp_cursor_shape_device_v1", 1,
    2, bpn_wp_cursor_shape_dev_requests,
    0, NULL,
};

#define BPN_LOAD_SYM(lib_h, dst, name) do { \
    void *_sym = dlsym((lib_h), (name)); \
    if (!_sym) return 0; \
    memcpy(&(dst), &_sym, sizeof(dst)); \
} while (0)

static int bpn_wl_load_api(BpnWlApi *api) {
    memset(api, 0, sizeof(*api));
    api->lib = dlopen("libwayland-client.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!api->lib) return 0;

    BPN_LOAD_SYM(api->lib, api->display_connect, "wl_display_connect");
    BPN_LOAD_SYM(api->lib, api->display_disconnect, "wl_display_disconnect");
    BPN_LOAD_SYM(api->lib, api->display_roundtrip, "wl_display_roundtrip");
    BPN_LOAD_SYM(api->lib, api->display_dispatch_pending, "wl_display_dispatch_pending");
    BPN_LOAD_SYM(api->lib, api->display_dispatch_queue_pending, "wl_display_dispatch_queue_pending");
    BPN_LOAD_SYM(api->lib, api->display_flush, "wl_display_flush");
    BPN_LOAD_SYM(api->lib, api->display_prepare_read, "wl_display_prepare_read");
    BPN_LOAD_SYM(api->lib, api->display_read_events, "wl_display_read_events");
    BPN_LOAD_SYM(api->lib, api->display_cancel_read, "wl_display_cancel_read");
    BPN_LOAD_SYM(api->lib, api->display_get_fd, "wl_display_get_fd");
    BPN_LOAD_SYM(api->lib, api->display_get_error, "wl_display_get_error");
    BPN_LOAD_SYM(api->lib, api->display_create_queue, "wl_display_create_queue");
    BPN_LOAD_SYM(api->lib, api->event_queue_destroy, "wl_event_queue_destroy");
    BPN_LOAD_SYM(api->lib, api->proxy_set_queue, "wl_proxy_set_queue");
    BPN_LOAD_SYM(api->lib, api->proxy_marshal, "wl_proxy_marshal");
    BPN_LOAD_SYM(api->lib, api->proxy_marshal_constructor, "wl_proxy_marshal_constructor");
    BPN_LOAD_SYM(api->lib, api->proxy_marshal_constructor_versioned, "wl_proxy_marshal_constructor_versioned");
    BPN_LOAD_SYM(api->lib, api->proxy_add_listener, "wl_proxy_add_listener");
    BPN_LOAD_SYM(api->lib, api->proxy_destroy, "wl_proxy_destroy");

    api->wl_registry_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_registry_interface");
    api->wl_compositor_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_compositor_interface");
    api->wl_surface_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_surface_interface");
    api->wl_seat_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_seat_interface");
    api->wl_pointer_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_pointer_interface");
    api->wl_keyboard_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_keyboard_interface");
    api->wl_touch_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_touch_interface");
    api->wl_shm_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_shm_interface");
    api->wl_data_device_manager_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_data_device_manager_interface");
    api->wl_data_device_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_data_device_interface");
    api->wl_data_source_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_data_source_interface");
    api->wl_data_offer_interface = (const struct bpn_wl_interface *)dlsym(api->lib, "wl_data_offer_interface");

    if (!api->wl_registry_interface || !api->wl_compositor_interface ||
        !api->wl_surface_interface || !api->wl_seat_interface ||
        !api->wl_pointer_interface || !api->wl_keyboard_interface) {
        dlclose(api->lib);
        memset(api, 0, sizeof(*api));
        return 0;
    }

    bpn_xdg_get_surface_types[1] = api->wl_surface_interface;
    bpn_lock_pointer_types[1] = api->wl_surface_interface;
    bpn_lock_pointer_types[2] = api->wl_pointer_interface;
    bpn_get_rel_pointer_types[1] = api->wl_pointer_interface;
    bpn_cursor_shape_get_ptr_types[1] = api->wl_pointer_interface;
    return 1;
}

#define BPN_MAX_X11_INCR_SENDS    8u
#define BPN_MAX_WL_CLIP_SENDS     8u
#define BPN_X11_FILTERED_INIT_CAP 64u
#define BPN_X11_FILTERED_MAX_CAP  8192u
#define BPN_CLIP_INCR_IDLE_MS     10000l
#define BPN_CLIP_READ_IDLE_MS     200l
#define BPN_CLIP_READ_TOTAL_MS    10000l

typedef struct BpnX11FilteredKey {
    uint8_t active;
    uint8_t is_release;
    unsigned int keycode;
    Time time;
    uint64_t session_gen;
    uint64_t seq;
} BpnX11FilteredKey;

typedef struct BpnX11IncrSend {
    int active;
    Window requestor;
    Atom property;
    Atom target;
    uint8_t *data;
    size_t len;
    size_t offset;
    size_t chunk_size;
    struct timespec last_activity;
} BpnX11IncrSend;

typedef struct BpnWlClipSend {
    int active;
    int fd;
    uint8_t *data;
    size_t len;
    size_t offset;
    struct timespec last_activity;
} BpnWlClipSend;

#endif

typedef struct BpnWindow {
    uint64_t window_id;
    uint32_t backend_kind;
    uint32_t focused;
#ifdef __linux__
    struct BpnWindow *linux_next;
    Display *dpy;
    Window win;
    Atom wm_delete;
    Atom atom_clipboard;
    Atom atom_utf8;
    Atom atom_targets;
    Atom atom_prop;
    Atom atom_incr;
    Atom atom_net_wm_name;
    BpnX11IncrSend x11_incr_sends[BPN_MAX_X11_INCR_SENDS];
    BpnWlClipSend wl_clip_sends[BPN_MAX_WL_CLIP_SENDS];
    Cursor blank_cursor;
    XIM xim;
    XIC xic;
    uint32_t x11_xim_is_local;
    uint32_t x11_xim_has_retry_ts;
    struct timespec x11_xim_last_retry_ts;
    uint64_t x11_text_session_gen;
    BpnX11FilteredKey *x11_filtered_keys;
    uint32_t x11_filtered_cap;
    uint64_t x11_filtered_seq;
    uint32_t wants_cursor_grab;
    uint32_t warp_pending;
    int warp_target_x;
    int warp_target_y;
    BpnWlApi wl;
    struct bpn_wl_display *wl_display;
    struct bpn_wl_event_queue *wl_clip_queue;
    struct bpn_wl_proxy *wl_registry;
    struct bpn_wl_proxy *wl_compositor;
    struct bpn_wl_proxy *wl_surface;
    struct bpn_wl_proxy *wl_shm;
    struct bpn_wl_proxy *xdg_wm_base;
    struct bpn_wl_proxy *xdg_surface;
    struct bpn_wl_proxy *xdg_toplevel;
    struct bpn_wl_proxy *wl_seat;
    struct bpn_wl_proxy *wl_keyboard;
    struct bpn_wl_proxy *wl_pointer;
    struct bpn_wl_proxy *wl_touch;
    struct bpn_wl_proxy *wl_ptr_constraints;
    struct bpn_wl_proxy *wl_locked_ptr;
    struct bpn_wl_proxy *wl_rel_ptr_mgr;
    struct bpn_wl_proxy *wl_rel_ptr;
    struct bpn_wl_proxy *wl_cursor_shape_mgr;
    struct bpn_wl_proxy *wl_cursor_shape_dev;
    struct bpn_wl_proxy *wl_cursor_surface;
    struct bpn_wl_cursor_theme *wl_cursor_theme;
    struct bpn_wl_proxy *wl_data_device_mgr;
    struct bpn_wl_proxy *wl_data_device;
    struct bpn_wl_proxy *wl_data_source;
    struct bpn_wl_proxy *wl_selection_offer;
    struct bpn_wl_proxy *wl_pending_offer;
    uint32_t wl_pending_offer_has_utf8;
    uint32_t wl_pending_offer_has_plain;
    uint32_t wl_pending_offer_is_own;
    uint32_t wl_selection_has_utf8;
    uint32_t wl_selection_has_plain;
    uint32_t wl_selection_is_own;
    uint64_t wl_selection_seq;
    uint32_t wl_pointer_enter_serial;
    uint32_t wl_last_input_serial;
    uint32_t wl_configured;
    int32_t wl_pending_w;
    int32_t wl_pending_h;
    struct bpn_xkb_context *xkb_ctx;
    struct bpn_xkb_keymap *xkb_keymap;
    struct bpn_xkb_state *xkb_state;
#elif defined(_WIN32)
    HINSTANCE hinstance;
    HWND hwnd;
    WINDOWPLACEMENT saved_placement;
    DWORD saved_style;
    int raw_input_registered;
    int cursor_hidden_by_us;
    uint32_t wants_cursor_grab;
    wchar_t high_surrogate;
    HIMC ime_ctx;
    uint32_t win32_dead_key_pending;
    UINT ime_resolved_vk;
    struct {
        uint64_t bit;
        uint8_t hid;
        uint8_t valid;
    } win32_scancode_keys[512];
#endif
    uint32_t width;
    uint32_t height;
    float scale_factor;
    uint32_t text_input_enabled;
    uint64_t keys_mask;
    uint64_t keys_pressed_mask;
    uint64_t keys_released_mask;
    uint64_t hid_words[4];
    uint64_t hid_pressed_words[4];
    uint64_t hid_released_words[4];
    float mouse_x;
    float mouse_y;
    float mouse_dx;
    float mouse_dy;
    float scroll_delta;
    float scroll_x;
    float pinch_delta;
    float rotate_delta;
    float last_raw_x;
    float last_raw_y;
    uint32_t has_last_raw;
    uint32_t cursor_grabbed;
    uint32_t cursor_visible;
    uint32_t fullscreen;
    uint32_t ignore_next_warp;
    uint32_t mouse_buttons;
    uint32_t mouse_pressed;
    uint32_t mouse_released;
    uint32_t should_close;
    uint32_t resized;
    uint8_t *text_buf;
    uint32_t text_len;
    uint32_t text_cap;
    uint8_t *ime_preedit_buf;
    uint32_t ime_preedit_len;
    uint32_t ime_preedit_cap;
    uint8_t *ime_commit_buf;
    uint32_t ime_commit_len;
    uint32_t ime_commit_cap;
    BpnTouchPoint touches[BPN_MAX_TOUCHES];
    BpnTouchEvent touch_events[BPN_MAX_TOUCH_EVENTS];
    uint32_t touch_event_count;
    struct {
        uint32_t kind;
        uint64_t bit;
        uint8_t hid;
        float x;
        float y;
    } synth_events[32];
    uint32_t synth_count;
} BpnWindow;

static void bpn_update_pointer_from_button(BpnWindow *w, float rx, float ry) {
    if (!w) return;
    w->mouse_x = rx;
    w->mouse_y = ry;
    if (!w->cursor_grabbed || !w->has_last_raw) {
        w->last_raw_x = rx;
        w->last_raw_y = ry;
        w->has_last_raw = 1u;
    }
}

static void bpn_record_key_down(BpnWindow *w, uint64_t bit, uint8_t hid) {
    if (!w) return;
    if (bit != 0ULL) {
        if ((w->keys_mask & bit) == 0ULL) {
            w->keys_pressed_mask |= bit;
        }
        w->keys_mask |= bit;
    }
    if (hid != 0u) {
        if (!bpn_hid_is_set(w->hid_words, hid)) {
            bpn_hid_set(w->hid_pressed_words, hid);
        }
        bpn_hid_set(w->hid_words, hid);
    }
}

static void bpn_record_key_up(BpnWindow *w, uint64_t bit, uint8_t hid) {
    if (!w) return;
    if (bit != 0ULL) {
        if ((w->keys_mask & bit) != 0ULL) {
            w->keys_released_mask |= bit;
        }
        w->keys_mask &= ~bit;
    }
    if (hid != 0u) {
        if (bpn_hid_is_set(w->hid_words, hid)) {
            bpn_hid_set(w->hid_released_words, hid);
        }
        bpn_hid_clear(w->hid_words, hid);
    }
}

static void bpn_record_mouse_down(BpnWindow *w, uint32_t bit) {
    if (!w || bit == 0u) return;
    if ((w->mouse_buttons & bit) == 0u) {
        w->mouse_pressed |= bit;
    }
    w->mouse_buttons |= bit;
}

static void bpn_record_mouse_up(BpnWindow *w, uint32_t bit) {
    if (!w || bit == 0u) return;
    if ((w->mouse_buttons & bit) != 0u) {
        w->mouse_released |= bit;
    }
    w->mouse_buttons &= ~bit;
}

#if defined(__linux__) || defined(_WIN32)
static void bpn_clear_all_held_on_blur(BpnWindow *w) {
    if (!w) return;
    w->keys_released_mask |= w->keys_mask;
    w->keys_mask = 0ULL;
    for (int i = 0; i < 4; ++i) {
        w->hid_released_words[i] |= w->hid_words[i];
        w->hid_words[i] = 0ULL;
    }
    w->mouse_released |= w->mouse_buttons;
    w->mouse_buttons = 0u;
}
#endif

#ifdef __linux__
static BpnWindow *g_linux_windows = NULL;
static BpnWindow *g_active_linux_win = NULL;

static void bpn_linux_register_win(BpnWindow *w) {
    if (!w) return;
    w->linux_next = g_linux_windows;
    g_linux_windows = w;
    g_active_linux_win = w;
}

static void bpn_linux_unregister_win(BpnWindow *w) {
    if (!w) return;
    BpnWindow **pp = &g_linux_windows;
    while (*pp) {
        if (*pp == w) {
            *pp = w->linux_next;
            break;
        }
        pp = &(*pp)->linux_next;
    }
    w->linux_next = NULL;
    if (g_active_linux_win == w) {
        g_active_linux_win = g_linux_windows;
    }
}

static void bpn_linux_set_active_if_registered(BpnWindow *w) {
    if (!w) return;
    for (BpnWindow *cur = g_linux_windows; cur; cur = cur->linux_next) {
        if (cur == w) {
            g_active_linux_win = w;
            return;
        }
    }
}

static int bpn_x11_is_own_window(Window owner) {
    if (owner == None) return 0;
    for (BpnWindow *cur = g_linux_windows; cur; cur = cur->linux_next) {
        if (cur->backend_kind == BPN_BACKEND_X11 && cur->dpy && cur->win == owner) {
            return 1;
        }
    }
    return 0;
}

static uint64_t g_wl_clip_seq = 0ULL;
static uint64_t g_wl_clip_own_seq = 0ULL;
static char g_wl_clip_own_mime[64] = { 0 };

static const char *bpn_wl_ensure_own_mime(void) {
    if (g_wl_clip_own_mime[0] == '\0') {
        snprintf(g_wl_clip_own_mime, sizeof(g_wl_clip_own_mime),
                 "application/x-bloody-clip-%lu", (unsigned long)getpid());
    }
    return g_wl_clip_own_mime;
}

static int bpn_wl_display_is_disconnected(BpnWindow *w) {
    if (!w || w->backend_kind != BPN_BACKEND_WAYLAND || !w->wl_display) return 1;
    if (w->wl.display_get_error && w->wl.display_get_error(w->wl_display) != 0) {
        return 1;
    }
    if (w->wl.display_get_fd) {
        int fd = w->wl.display_get_fd(w->wl_display);
        if (fd < 0) return 1;
        struct pollfd pfd;
        pfd.fd = fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int pr;
        do {
            pr = poll(&pfd, 1, 0);
        } while (pr < 0 && errno == EINTR);
        if (pr < 0 || (pfd.revents & (POLLERR | POLLHUP | POLLNVAL))) {
            return 1;
        }
    }
    return 0;
}

static int bpn_wl_dispatch_clip_queue_pending(BpnWindow *w) {
    if (!w || w->backend_kind != BPN_BACKEND_WAYLAND || !w->wl_display) return -1;
    if (bpn_wl_display_is_disconnected(w)) return -1;
    if (w->wl_clip_queue && w->wl.display_dispatch_queue_pending) {
        if (w->wl.display_dispatch_queue_pending(w->wl_display, w->wl_clip_queue) < 0) {
            return -1;
        }
    }
    return 0;
}

static int bpn_wl_has_own_data_source(BpnWindow *active_win) {
    BpnWindow *saved_active = g_active_linux_win;
    int has_live_source = 0;
    for (BpnWindow *cur = g_linux_windows; cur; cur = cur->linux_next) {
        if (cur->backend_kind != BPN_BACKEND_WAYLAND || !cur->wl_display || cur->wl_data_source == NULL) {
            continue;
        }
        if (bpn_wl_dispatch_clip_queue_pending(cur) < 0) {
            continue;
        }
        if (cur->wl_data_source != NULL) {
            has_live_source = 1;
            break;
        }
    }
    int result = has_live_source;
    if (active_win && active_win->backend_kind == BPN_BACKEND_WAYLAND && active_win->wl_display) {
        (void)bpn_wl_dispatch_clip_queue_pending(active_win);
        if (active_win->wl_selection_offer != NULL) {
            if (active_win->wl_selection_is_own) {
                result = has_live_source;
            } else if (active_win->wl_selection_seq > g_wl_clip_own_seq) {
                result = 0;
            }
        }
    }
    g_active_linux_win = saved_active;
    return result;
}
#endif

#ifndef _WIN32
static uint8_t *g_clip_owned_buf = NULL;
static uint32_t g_clip_owned_len = 0u;
static uint32_t g_clip_owned_cap = 0u;
#endif

static uint8_t *g_clip_read_buf = NULL;
static uint32_t g_clip_read_len = 0u;
static uint32_t g_clip_read_cap = 0u;
static int g_clip_read_valid = 0;

static void bpn_window_free_buffers(BpnWindow *w) {
    if (!w) return;
    free(w->text_buf);
    free(w->ime_preedit_buf);
    free(w->ime_commit_buf);
    w->text_buf = NULL;
    w->ime_preedit_buf = NULL;
    w->ime_commit_buf = NULL;
    w->text_len = w->text_cap = 0u;
    w->ime_preedit_len = w->ime_preedit_cap = 0u;
    w->ime_commit_len = w->ime_commit_cap = 0u;
}

static int bpn_touch_id_in_events(const BpnWindow *w, uint64_t id) {
    for (uint32_t i = 0u; i < w->touch_event_count; ++i) {
        if (w->touch_events[i].id == id) return 1;
    }
    return 0;
}

static void bpn_text_append(BpnWindow *w, const uint8_t *bytes, size_t len) {
    if (!w || !w->text_input_enabled || !bytes || len == 0u) return;
    (void)bpn_buf_append(&w->text_buf, &w->text_len, &w->text_cap, bytes, len, BPN_MAX_TEXT_BYTES);
}

static void bpn_text_append_filtered(BpnWindow *w, const uint8_t *bytes, size_t len) {
    if (!w || !w->text_input_enabled || !bytes || len == 0u) return;
    if (!bpn_is_valid_utf8(bytes, len)) return;
    size_t i = 0u;
    while (i < len) {
        uint8_t c = bytes[i];
        size_t clen = 1u;
        uint32_t cp = c;
        if ((c & 0x80u) == 0u) {
            clen = 1u;
            cp = c;
        } else if ((c & 0xE0u) == 0xC0u) {
            clen = 2u;
            cp = ((uint32_t)(c & 0x1Fu) << 6) | (uint32_t)(bytes[i + 1u] & 0x3Fu);
        } else if ((c & 0xF0u) == 0xE0u) {
            clen = 3u;
            cp = ((uint32_t)(c & 0x0Fu) << 12) | ((uint32_t)(bytes[i + 1u] & 0x3Fu) << 6) |
                 (uint32_t)(bytes[i + 2u] & 0x3Fu);
        } else {
            clen = 4u;
            cp = ((uint32_t)(c & 0x07u) << 18) | ((uint32_t)(bytes[i + 1u] & 0x3Fu) << 12) |
                 ((uint32_t)(bytes[i + 2u] & 0x3Fu) << 6) | (uint32_t)(bytes[i + 3u] & 0x3Fu);
        }
        if (!(cp < 0x20u || cp == 0x7Fu || (cp >= 0xF700u && cp <= 0xF8FFu))) {
            bpn_text_append(w, bytes + i, clen);
        }
        i += clen;
    }
}

#if defined(__linux__) || defined(_WIN32)
static void bpn_touch_upsert(BpnWindow *w, uint64_t id, float x, float y, float pressure, uint32_t phase) {
    if (!w) return;
    if (phase > 3u) phase = 3u;

    int slot = -1;
    uint32_t active_count = 0u;
    for (uint32_t i = 0u; i < BPN_MAX_TOUCHES; ++i) {
        if (w->touches[i].active) {
            active_count++;
            if (w->touches[i].id == id) {
                slot = (int)i;
            }
        }
    }

    if (phase >= 2u) {
        if (slot < 0) return;
        w->touches[slot].active = 0u;
        if (w->touch_event_count >= BPN_MAX_TOUCH_EVENTS) {
            for (uint32_t i = w->touch_event_count; i > 0u; --i) {
                if (w->touch_events[i - 1u].phase == 1u) {
                    memmove(&w->touch_events[i - 1u], &w->touch_events[i],
                            (size_t)(w->touch_event_count - i) * sizeof(BpnTouchEvent));
                    w->touch_event_count--;
                    break;
                }
            }
        }
        if (w->touch_event_count < BPN_MAX_TOUCH_EVENTS) {
            BpnTouchEvent *ev = &w->touch_events[w->touch_event_count++];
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
        for (uint32_t i = 0u; i < BPN_MAX_TOUCHES; ++i) {
            if (!w->touches[i].active) {
                free_slot = (int)i;
                break;
            }
        }
    }

    if (phase == 0u) {
        if (free_slot < 0) return;
        /* Reserve one queue slot per active touch so Ended/Cancelled is never dropped. */
        uint32_t next_active = (slot >= 0) ? active_count : (active_count + 1u);
        if (w->touch_event_count + 1u + next_active > BPN_MAX_TOUCH_EVENTS) {
            return;
        }
        BpnTouchEvent *ev = &w->touch_events[w->touch_event_count++];
        ev->id = id;
        ev->x = x;
        ev->y = y;
        ev->pressure = pressure;
        ev->phase = 0u;
    } else {
        if (slot < 0) return;
        /* Coalesce consecutive Moved events for the same touch without overwriting Started/Ended/Cancelled. */
        int coalesced = 0;
        for (uint32_t i = w->touch_event_count; i > 0u; --i) {
            if (w->touch_events[i - 1u].id == id) {
                if (w->touch_events[i - 1u].phase == 1u) {
                    w->touch_events[i - 1u].x = x;
                    w->touch_events[i - 1u].y = y;
                    w->touch_events[i - 1u].pressure = pressure;
                    coalesced = 1;
                }
                break;
            }
        }
        if (!coalesced && w->touch_event_count + 1u + active_count <= BPN_MAX_TOUCH_EVENTS) {
            BpnTouchEvent *ev = &w->touch_events[w->touch_event_count++];
            ev->id = id;
            ev->x = x;
            ev->y = y;
            ev->pressure = pressure;
            ev->phase = 1u;
        }
    }

    w->touches[free_slot].active = 1u;
    w->touches[free_slot].id = id;
    w->touches[free_slot].x = x;
    w->touches[free_slot].y = y;
    w->touches[free_slot].pressure = pressure;
    w->touches[free_slot].phase = 1u;
}
#endif

#ifdef _WIN32
static void bpn_ime_set_preedit(BpnWindow *w, const uint8_t *bytes, size_t len) {
    if (!w) return;
    if (!bytes || len == 0u) {
        w->ime_preedit_len = 0u;
        return;
    }
    if (!w->text_input_enabled || !w->focused) return;
    (void)bpn_buf_set(&w->ime_preedit_buf, &w->ime_preedit_len, &w->ime_preedit_cap, bytes, len, BPN_MAX_TEXT_BYTES);
}

static void bpn_ime_append_commit(BpnWindow *w, const uint8_t *bytes, size_t len) {
    if (!w || !w->text_input_enabled || !w->focused || !bytes || len == 0u) return;
    (void)bpn_buf_append(&w->ime_commit_buf, &w->ime_commit_len, &w->ime_commit_cap, bytes, len, BPN_MAX_TEXT_BYTES);
}
#endif

#ifdef __linux__

static uint64_t map_x11_keysym(KeySym ks) {
    switch (ks) {
        case XK_w: case XK_W: return BPN_BIT_W;
        case XK_s: case XK_S: return BPN_BIT_S;
        case XK_a: case XK_A: return BPN_BIT_A;
        case XK_d: case XK_D: return BPN_BIT_D;
        case XK_Up: return BPN_BIT_UP;
        case XK_Down: return BPN_BIT_DOWN;
        case XK_Left: return BPN_BIT_LEFT;
        case XK_Right: return BPN_BIT_RIGHT;
        case XK_space: return BPN_BIT_SPACE;
        case XK_Shift_L: case XK_Shift_R: return BPN_BIT_LSHIFT;
        case XK_Control_L: case XK_Control_R: return BPN_BIT_LCTRL;
        case XK_Return: return BPN_BIT_ENTER;
        case XK_Escape: return BPN_BIT_ESC;
        case XK_Tab: return BPN_BIT_TAB;
        case XK_j: case XK_J: case XK_f: case XK_F: return BPN_BIT_J;
        case XK_k: case XK_K: return BPN_BIT_K;
        case XK_e: case XK_E: return BPN_BIT_E;
        case XK_p: case XK_P: return BPN_BIT_P;
        case XK_c: case XK_C: return BPN_BIT_C;
        case XK_b: case XK_B: return BPN_BIT_B;
        case XK_g: case XK_G: return BPN_BIT_G;
        case XK_m: case XK_M: return BPN_BIT_M;
        case XK_1: return BPN_BIT_1;
        case XK_2: return BPN_BIT_2;
        case XK_3: return BPN_BIT_3;
        case XK_4: return BPN_BIT_4;
        case XK_5: return BPN_BIT_5;
        case XK_q: case XK_Q: return BPN_BIT_Q;
        case XK_r: case XK_R: return BPN_BIT_R;
        default: return 0ULL;
    }
}

static uint8_t map_x11_keysym_hid(KeySym ks) {
    if (ks >= XK_a && ks <= XK_z) return (uint8_t)(4 + (ks - XK_a));
    if (ks >= XK_A && ks <= XK_Z) return (uint8_t)(4 + (ks - XK_A));
    if (ks >= XK_1 && ks <= XK_9) return (uint8_t)(30 + (ks - XK_1));
    if (ks == XK_0) return 39u;
    if (ks >= XK_F1 && ks <= XK_F12) return (uint8_t)(58 + (ks - XK_F1));
    switch (ks) {
        case XK_Return: return 40u;
        case XK_Escape: return 41u;
        case XK_BackSpace: return 42u;
        case XK_Tab: return 43u;
        case XK_space: return 44u;
        case XK_minus: return 45u;
        case XK_equal: return 46u;
        case XK_bracketleft: return 47u;
        case XK_bracketright: return 48u;
        case XK_backslash: return 49u;
        case XK_semicolon: return 51u;
        case XK_apostrophe: return 52u;
        case XK_grave: return 53u;
        case XK_comma: return 54u;
        case XK_period: return 55u;
        case XK_slash: return 56u;
        case XK_Caps_Lock: return 57u;
        case XK_Insert: return 73u;
        case XK_Home: return 74u;
        case XK_Page_Up: return 75u;
        case XK_Delete: return 76u;
        case XK_End: return 77u;
        case XK_Page_Down: return 78u;
        case XK_Right: return 79u;
        case XK_Left: return 80u;
        case XK_Down: return 81u;
        case XK_Up: return 82u;
        case XK_Control_L: return 224u;
        case XK_Shift_L: return 225u;
        case XK_Alt_L: return 226u;
        case XK_Super_L: return 227u;
        case XK_Control_R: return 228u;
        case XK_Shift_R: return 229u;
        case XK_Alt_R: return 230u;
        case XK_Super_R: return 231u;
        default: return 0u;
    }
}

static uint64_t map_linux_keycode(uint32_t key) {
    switch (key) {
        case 17u:  return BPN_BIT_W;
        case 31u:  return BPN_BIT_S;
        case 30u:  return BPN_BIT_A;
        case 32u:  return BPN_BIT_D;
        case 103u: return BPN_BIT_UP;
        case 108u: return BPN_BIT_DOWN;
        case 105u: return BPN_BIT_LEFT;
        case 106u: return BPN_BIT_RIGHT;
        case 57u:  return BPN_BIT_SPACE;
        case 42u:  case 54u: return BPN_BIT_LSHIFT;
        case 29u:  case 97u: return BPN_BIT_LCTRL;
        case 28u:  return BPN_BIT_ENTER;
        case 1u:   return BPN_BIT_ESC;
        case 15u:  return BPN_BIT_TAB;
        case 36u:  case 33u: return BPN_BIT_J;
        case 37u:  return BPN_BIT_K;
        case 18u:  return BPN_BIT_E;
        case 25u:  return BPN_BIT_P;
        case 46u:  return BPN_BIT_C;
        case 48u:  return BPN_BIT_B;
        case 34u:  return BPN_BIT_G;
        case 50u:  return BPN_BIT_M;
        case 2u:   return BPN_BIT_1;
        case 3u:   return BPN_BIT_2;
        case 4u:   return BPN_BIT_3;
        case 5u:   return BPN_BIT_4;
        case 6u:   return BPN_BIT_5;
        case 16u:  return BPN_BIT_Q;
        case 19u:  return BPN_BIT_R;
        default:   return 0ULL;
    }
}

static uint8_t map_linux_keycode_hid(uint32_t key) {
    switch (key) {
        case 30u: return 4u;
        case 48u: return 5u;
        case 46u: return 6u;
        case 32u: return 7u;
        case 18u: return 8u;
        case 33u: return 9u;
        case 34u: return 10u;
        case 35u: return 11u;
        case 23u: return 12u;
        case 36u: return 13u;
        case 37u: return 14u;
        case 38u: return 15u;
        case 50u: return 16u;
        case 49u: return 17u;
        case 24u: return 18u;
        case 25u: return 19u;
        case 16u: return 20u;
        case 19u: return 21u;
        case 31u: return 22u;
        case 20u: return 23u;
        case 22u: return 24u;
        case 47u: return 25u;
        case 17u: return 26u;
        case 45u: return 27u;
        case 21u: return 28u;
        case 44u: return 29u;
        case 2u:  return 30u;
        case 3u:  return 31u;
        case 4u:  return 32u;
        case 5u:  return 33u;
        case 6u:  return 34u;
        case 7u:  return 35u;
        case 8u:  return 36u;
        case 9u:  return 37u;
        case 10u: return 38u;
        case 11u: return 39u;
        case 28u: return 40u;
        case 1u:  return 41u;
        case 14u: return 42u;
        case 15u: return 43u;
        case 57u: return 44u;
        case 12u: return 45u;
        case 13u: return 46u;
        case 26u: return 47u;
        case 27u: return 48u;
        case 43u: return 49u;
        case 39u: return 51u;
        case 40u: return 52u;
        case 41u: return 53u;
        case 51u: return 54u;
        case 52u: return 55u;
        case 53u: return 56u;
        case 58u: return 57u;
        case 59u: return 58u;
        case 60u: return 59u;
        case 61u: return 60u;
        case 62u: return 61u;
        case 63u: return 62u;
        case 64u: return 63u;
        case 65u: return 64u;
        case 66u: return 65u;
        case 67u: return 66u;
        case 68u: return 67u;
        case 87u: return 68u;
        case 88u: return 69u;
        case 110u: return 73u;
        case 102u: return 74u;
        case 104u: return 75u;
        case 111u: return 76u;
        case 107u: return 77u;
        case 109u: return 78u;
        case 106u: return 79u;
        case 105u: return 80u;
        case 108u: return 81u;
        case 103u: return 82u;
        case 29u:  return 224u;
        case 42u:  return 225u;
        case 56u:  return 226u;
        case 125u: return 227u;
        case 97u:  return 228u;
        case 54u:  return 229u;
        case 100u: return 230u;
        case 126u: return 231u;
        default: return 0u;
    }
}

static int bpn_wl_ensure_xkb_state(BpnWindow *w) {
    if (!w) return 0;
    if (w->xkb_state) return 1;
    if (!bpn_xkb_ensure_loaded()) return 0;
    if (!w->xkb_ctx) {
        w->xkb_ctx = g_xkb_api.context_new(0);
        if (!w->xkb_ctx) return 0;
    }
    if (!w->xkb_keymap) {
        w->xkb_keymap = g_xkb_api.keymap_new_from_names(w->xkb_ctx, NULL, 0);
        if (!w->xkb_keymap) return 0;
    }
    w->xkb_state = g_xkb_api.state_new(w->xkb_keymap);
    return w->xkb_state != NULL;
}

static void bpn_wl_kbd_keymap(void *data, struct bpn_wl_proxy *kbd, uint32_t fmt, int32_t fd, uint32_t size) {
    (void)kbd;
    BpnWindow *w = (BpnWindow *)data;
    if (!w || fmt != 1u || fd < 0 || size == 0u) {
        if (fd >= 0) close(fd);
        return;
    }
    if (!bpn_xkb_ensure_loaded()) {
        close(fd);
        return;
    }
    void *mapped = mmap(NULL, (size_t)size, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    if (mapped == MAP_FAILED) return;

    char *copy = (char *)malloc((size_t)size + 1u);
    if (copy) {
        memcpy(copy, mapped, (size_t)size);
        copy[size] = '\0';
        if (!w->xkb_ctx) {
            w->xkb_ctx = g_xkb_api.context_new(0);
        }
        if (w->xkb_ctx) {
            struct bpn_xkb_keymap *km = g_xkb_api.keymap_new_from_string(w->xkb_ctx, copy, 1, 0);
            if (km) {
                struct bpn_xkb_state *st = g_xkb_api.state_new(km);
                if (st) {
                    if (w->xkb_state) g_xkb_api.state_unref(w->xkb_state);
                    if (w->xkb_keymap) g_xkb_api.keymap_unref(w->xkb_keymap);
                    w->xkb_keymap = km;
                    w->xkb_state = st;
                } else {
                    g_xkb_api.keymap_unref(km);
                }
            }
        }
        free(copy);
    }
    munmap(mapped, (size_t)size);
}

static void bpn_wl_kbd_enter(void *data, struct bpn_wl_proxy *kbd, uint32_t serial, struct bpn_wl_proxy *surf, struct bpn_wl_array *keys) {
    (void)kbd; (void)surf;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    w->wl_last_input_serial = serial;
    w->focused = 1u;
    bpn_linux_set_active_if_registered(w);
    w->keys_mask = 0ULL;
    memset(w->hid_words, 0, sizeof(w->hid_words));
    if (keys && keys->data && keys->size >= sizeof(uint32_t)) {
        const uint32_t *arr = (const uint32_t *)keys->data;
        size_t n = keys->size / sizeof(uint32_t);
        for (size_t i = 0; i < n; ++i) {
            uint64_t bit = map_linux_keycode(arr[i]);
            if (bit) w->keys_mask |= bit;
            uint8_t hid = map_linux_keycode_hid(arr[i]);
            if (hid) bpn_hid_set(w->hid_words, hid);
        }
    }
}

static void bpn_wl_kbd_leave(void *data, struct bpn_wl_proxy *kbd, uint32_t serial, struct bpn_wl_proxy *surf) {
    (void)kbd; (void)serial; (void)surf;
    BpnWindow *w = (BpnWindow *)data;
    if (w) {
        w->focused = 0u;
        w->ime_preedit_len = 0u;
        bpn_clear_all_held_on_blur(w);
    }
}

static void bpn_wl_kbd_key(void *data, struct bpn_wl_proxy *kbd, uint32_t serial, uint32_t time_ms, uint32_t key, uint32_t state) {
    (void)kbd; (void)time_ms;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    w->wl_last_input_serial = serial;
    uint64_t bit = map_linux_keycode(key);
    uint8_t hid = map_linux_keycode_hid(key);
    if (state != 0u) {
        bpn_record_key_down(w, bit, hid);
    } else {
        bpn_record_key_up(w, bit, hid);
    }
    if (state != 0u && w->text_input_enabled && w->focused) {
        int ctrl_down = ((w->hid_words[3] & ((1ULL << (224u & 63u)) | (1ULL << (228u & 63u)))) != 0ULL);
        int alt_down = ((w->hid_words[3] & (1ULL << (226u & 63u))) != 0ULL);
        if (!ctrl_down && !alt_down && bpn_wl_ensure_xkb_state(w)) {
            char utf8[64];
            int n = g_xkb_api.state_key_get_utf8(w->xkb_state, key + 8u, utf8, sizeof(utf8));
            if (n > 0) {
                if ((size_t)n < sizeof(utf8)) {
                    if (!(n == 1 && ((unsigned char)utf8[0] < 0x20u || (unsigned char)utf8[0] == 0x7Fu))) {
                        bpn_text_append(w, (const uint8_t *)utf8, (size_t)n);
                    }
                } else if ((size_t)n <= BPN_MAX_TEXT_BYTES) {
                    size_t need = (size_t)n + 1u;
                    char *dyn = (char *)malloc(need);
                    if (dyn) {
                        int dn = g_xkb_api.state_key_get_utf8(w->xkb_state, key + 8u, dyn, need);
                        if (dn > 0 && (size_t)dn < need) {
                            if (!(dn == 1 && ((unsigned char)dyn[0] < 0x20u || (unsigned char)dyn[0] == 0x7Fu))) {
                                bpn_text_append(w, (const uint8_t *)dyn, (size_t)dn);
                            }
                        }
                        free(dyn);
                    }
                }
            }
        }
    }
}

static void bpn_wl_kbd_modifiers(void *data, struct bpn_wl_proxy *kbd, uint32_t serial, uint32_t dep, uint32_t lat, uint32_t lock, uint32_t grp) {
    (void)kbd; (void)serial;
    BpnWindow *w = (BpnWindow *)data;
    if (w && w->xkb_state && g_xkb_api.state_update_mask) {
        g_xkb_api.state_update_mask(w->xkb_state, dep, lat, lock, 0u, 0u, grp);
    }
}

static void bpn_wl_kbd_repeat_info(void *data, struct bpn_wl_proxy *kbd, int32_t rate, int32_t delay) {
    (void)data; (void)kbd; (void)rate; (void)delay;
}

struct bpn_wl_keyboard_listener {
    void (*keymap)(void *, struct bpn_wl_proxy *, uint32_t, int32_t, uint32_t);
    void (*enter)(void *, struct bpn_wl_proxy *, uint32_t, struct bpn_wl_proxy *, struct bpn_wl_array *);
    void (*leave)(void *, struct bpn_wl_proxy *, uint32_t, struct bpn_wl_proxy *);
    void (*key)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t, uint32_t, uint32_t);
    void (*modifiers)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
    void (*repeat_info)(void *, struct bpn_wl_proxy *, int32_t, int32_t);
};

static const struct bpn_wl_keyboard_listener bpn_wl_kbd_listener = {
    bpn_wl_kbd_keymap,
    bpn_wl_kbd_enter,
    bpn_wl_kbd_leave,
    bpn_wl_kbd_key,
    bpn_wl_kbd_modifiers,
    bpn_wl_kbd_repeat_info,
};

static void bpn_wl_rel_motion(
    void *data, struct bpn_wl_proxy *rp,
    uint32_t utime_hi, uint32_t utime_lo,
    bpn_wl_fixed_t dx, bpn_wl_fixed_t dy,
    bpn_wl_fixed_t dx_unaccel, bpn_wl_fixed_t dy_unaccel) {
    (void)rp; (void)utime_hi; (void)utime_lo; (void)dx; (void)dy;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    w->mouse_dx += (float)dx_unaccel / 256.0f;
    w->mouse_dy += (float)dy_unaccel / 256.0f;
}

struct bpn_wl_rel_ptr_listener {
    void (*relative_motion)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t, bpn_wl_fixed_t, bpn_wl_fixed_t, bpn_wl_fixed_t, bpn_wl_fixed_t);
};

static const struct bpn_wl_rel_ptr_listener bpn_wl_rel_listener = {
    bpn_wl_rel_motion,
};

static void bpn_wl_locked_on(void *data, struct bpn_wl_proxy *lp) { (void)data; (void)lp; }
static void bpn_wl_locked_off(void *data, struct bpn_wl_proxy *lp) { (void)data; (void)lp; }

struct bpn_wl_locked_ptr_listener {
    void (*locked)(void *, struct bpn_wl_proxy *);
    void (*unlocked)(void *, struct bpn_wl_proxy *);
};

static const struct bpn_wl_locked_ptr_listener bpn_wl_locked_listener = {
    bpn_wl_locked_on,
    bpn_wl_locked_off,
};

static void bpn_wl_apply_cursor(BpnWindow *w) {
    if (!w || !w->wl_pointer || !w->wl.proxy_marshal) return;
    if (w->cursor_grabbed || !w->cursor_visible) {
        w->wl.proxy_marshal(w->wl_pointer, 0u, w->wl_pointer_enter_serial, NULL, 0, 0);
        return;
    }
    /* Show the default visible cursor via wp_cursor_shape_device_v1 or wl_cursor_theme. */
    if (w->wl_cursor_shape_dev) {
        /* wp_cursor_shape_device_v1::set_shape(serial, WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_DEFAULT=1) */
        w->wl.proxy_marshal(w->wl_cursor_shape_dev, 1u, w->wl_pointer_enter_serial, 1u);
        return;
    }
    if (w->wl_shm && w->wl_compositor && bpn_wl_cursor_ensure_loaded()) {
        if (!w->wl_cursor_theme) {
            w->wl_cursor_theme = g_wl_cursor_api.theme_load(NULL, 24, w->wl_shm);
        }
        if (w->wl_cursor_theme) {
            struct bpn_wl_cursor *cur = g_wl_cursor_api.theme_get_cursor(w->wl_cursor_theme, "left_ptr");
            if (!cur) cur = g_wl_cursor_api.theme_get_cursor(w->wl_cursor_theme, "default");
            if (cur && cur->image_count > 0u && cur->images && cur->images[0]) {
                struct bpn_wl_cursor_image *img = cur->images[0];
                struct bpn_wl_proxy *buf = g_wl_cursor_api.image_get_buffer(img);
                if (buf) {
                    if (!w->wl_cursor_surface && w->wl.proxy_marshal_constructor && w->wl.wl_surface_interface) {
                        w->wl_cursor_surface = w->wl.proxy_marshal_constructor(
                            w->wl_compositor, 0u, w->wl.wl_surface_interface, NULL);
                    }
                    if (w->wl_cursor_surface) {
                        w->wl.proxy_marshal(w->wl_cursor_surface, 1u, buf, 0, 0); /* attach */
                        w->wl.proxy_marshal(w->wl_cursor_surface, 2u, 0, 0, (int32_t)img->width, (int32_t)img->height); /* damage */
                        w->wl.proxy_marshal(w->wl_cursor_surface, 6u); /* commit */
                        w->wl.proxy_marshal(w->wl_pointer, 0u, w->wl_pointer_enter_serial,
                            w->wl_cursor_surface, (int32_t)img->hotspot_x, (int32_t)img->hotspot_y);
                        return;
                    }
                }
            }
        }
    }
}

static void bpn_wl_apply_grab(BpnWindow *w) {
    if (!w) return;
    if (w->cursor_grabbed) {
        if (w->wl_pointer) {
            bpn_wl_apply_cursor(w);
            if (w->wl_ptr_constraints && w->wl_surface && !w->wl_locked_ptr) {
                /* lifetime = 2 (persistent) */
                w->wl_locked_ptr = w->wl.proxy_marshal_constructor(
                    w->wl_ptr_constraints, 1u, &bpn_zwp_locked_pointer_v1_interface,
                    NULL, w->wl_surface, w->wl_pointer, NULL, 2u);
                if (w->wl_locked_ptr) {
                    w->wl.proxy_add_listener(w->wl_locked_ptr, (void (**)(void))&bpn_wl_locked_listener, w);
                }
            }
            if (w->wl_rel_ptr_mgr && !w->wl_rel_ptr) {
                w->wl_rel_ptr = w->wl.proxy_marshal_constructor(
                    w->wl_rel_ptr_mgr, 1u, &bpn_zwp_relative_pointer_v1_interface,
                    NULL, w->wl_pointer);
                if (w->wl_rel_ptr) {
                    w->wl.proxy_add_listener(w->wl_rel_ptr, (void (**)(void))&bpn_wl_rel_listener, w);
                }
            }
            if (w->wl_display && w->wl.display_flush) w->wl.display_flush(w->wl_display);
        }
    } else {
        if (w->wl_rel_ptr) {
            w->wl.proxy_marshal(w->wl_rel_ptr, 0u);
            w->wl.proxy_destroy(w->wl_rel_ptr);
            w->wl_rel_ptr = NULL;
        }
        if (w->wl_locked_ptr) {
            w->wl.proxy_marshal(w->wl_locked_ptr, 0u);
            w->wl.proxy_destroy(w->wl_locked_ptr);
            w->wl_locked_ptr = NULL;
        }
        bpn_wl_apply_cursor(w);
        if (w->wl_display && w->wl.display_flush) w->wl.display_flush(w->wl_display);
    }
}

static void bpn_wl_ptr_enter(void *data, struct bpn_wl_proxy *ptr, uint32_t serial, struct bpn_wl_proxy *surf, bpn_wl_fixed_t sx, bpn_wl_fixed_t sy) {
    (void)ptr; (void)surf;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    w->wl_pointer_enter_serial = serial;
    w->wl_last_input_serial = serial;
    float rx = (float)sx / 256.0f;
    float ry = (float)sy / 256.0f;
    w->last_raw_x = rx;
    w->last_raw_y = ry;
    w->has_last_raw = 1u;
    w->mouse_x = rx;
    w->mouse_y = ry;
    bpn_wl_apply_cursor(w);
}

static void bpn_wl_ptr_leave(void *data, struct bpn_wl_proxy *ptr, uint32_t serial, struct bpn_wl_proxy *surf) {
    (void)ptr; (void)serial; (void)surf;
    BpnWindow *w = (BpnWindow *)data;
    if (w) {
        w->has_last_raw = 0u;
    }
}

static void bpn_wl_ptr_motion(void *data, struct bpn_wl_proxy *ptr, uint32_t time_ms, bpn_wl_fixed_t sx, bpn_wl_fixed_t sy) {
    (void)ptr; (void)time_ms;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    float rx = (float)sx / 256.0f;
    float ry = (float)sy / 256.0f;
    w->mouse_x = rx;
    w->mouse_y = ry;
    if (!w->wl_rel_ptr && w->has_last_raw) {
        w->mouse_dx += rx - w->last_raw_x;
        w->mouse_dy += ry - w->last_raw_y;
    }
    w->last_raw_x = rx;
    w->last_raw_y = ry;
    w->has_last_raw = 1u;
}

static void bpn_wl_ptr_button(void *data, struct bpn_wl_proxy *ptr, uint32_t serial, uint32_t time_ms, uint32_t button, uint32_t state) {
    (void)ptr; (void)time_ms;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    w->wl_last_input_serial = serial;
    uint32_t bit = 0u;
    if (button == 0x110u) bit = 1u;
    else if (button == 0x111u) bit = 2u;
    else if (button == 0x112u) bit = 4u;
    else if (button == 0x113u) bit = 8u;
    else if (button == 0x114u) bit = 16u;
    if (bit) {
        if (state != 0u) bpn_record_mouse_down(w, bit);
        else bpn_record_mouse_up(w, bit);
    }
}

static void bpn_wl_ptr_axis(void *data, struct bpn_wl_proxy *ptr, uint32_t time_ms, uint32_t axis, bpn_wl_fixed_t value) {
    (void)ptr; (void)time_ms;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    float v = (float)value / 256.0f;
    if (axis == 0u) {
        /* Wayland vertical scroll positive is downward; invert to match X11 up=+1 */
        w->scroll_delta -= v * 0.1f;
    } else if (axis == 1u) {
        w->scroll_x += v * 0.1f;
    }
}

static void bpn_wl_ptr_frame(void *data, struct bpn_wl_proxy *ptr) { (void)data; (void)ptr; }
static void bpn_wl_ptr_axis_source(void *data, struct bpn_wl_proxy *ptr, uint32_t src) { (void)data; (void)ptr; (void)src; }
static void bpn_wl_ptr_axis_stop(void *data, struct bpn_wl_proxy *ptr, uint32_t t, uint32_t a) { (void)data; (void)ptr; (void)t; (void)a; }
static void bpn_wl_ptr_axis_discrete(void *data, struct bpn_wl_proxy *ptr, uint32_t a, int32_t d) { (void)data; (void)ptr; (void)a; (void)d; }
static void bpn_wl_ptr_axis_value120(void *data, struct bpn_wl_proxy *ptr, uint32_t a, int32_t v) { (void)data; (void)ptr; (void)a; (void)v; }
static void bpn_wl_ptr_axis_reldir(void *data, struct bpn_wl_proxy *ptr, uint32_t a, uint32_t d) { (void)data; (void)ptr; (void)a; (void)d; }
static void bpn_wl_ptr_warp(void *data, struct bpn_wl_proxy *ptr, bpn_wl_fixed_t x, bpn_wl_fixed_t y) { (void)data; (void)ptr; (void)x; (void)y; }

struct bpn_wl_pointer_listener {
    void (*enter)(void *, struct bpn_wl_proxy *, uint32_t, struct bpn_wl_proxy *, bpn_wl_fixed_t, bpn_wl_fixed_t);
    void (*leave)(void *, struct bpn_wl_proxy *, uint32_t, struct bpn_wl_proxy *);
    void (*motion)(void *, struct bpn_wl_proxy *, uint32_t, bpn_wl_fixed_t, bpn_wl_fixed_t);
    void (*button)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t, uint32_t, uint32_t);
    void (*axis)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t, bpn_wl_fixed_t);
    void (*frame)(void *, struct bpn_wl_proxy *);
    void (*axis_source)(void *, struct bpn_wl_proxy *, uint32_t);
    void (*axis_stop)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t);
    void (*axis_discrete)(void *, struct bpn_wl_proxy *, uint32_t, int32_t);
    void (*axis_value120)(void *, struct bpn_wl_proxy *, uint32_t, int32_t);
    void (*axis_relative_direction)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t);
    void (*warp)(void *, struct bpn_wl_proxy *, bpn_wl_fixed_t, bpn_wl_fixed_t);
};

static const struct bpn_wl_pointer_listener bpn_wl_ptr_listener = {
    bpn_wl_ptr_enter,
    bpn_wl_ptr_leave,
    bpn_wl_ptr_motion,
    bpn_wl_ptr_button,
    bpn_wl_ptr_axis,
    bpn_wl_ptr_frame,
    bpn_wl_ptr_axis_source,
    bpn_wl_ptr_axis_stop,
    bpn_wl_ptr_axis_discrete,
    bpn_wl_ptr_axis_value120,
    bpn_wl_ptr_axis_reldir,
    bpn_wl_ptr_warp,
};

static void bpn_wl_touch_down(void *data, struct bpn_wl_proxy *touch, uint32_t serial, uint32_t time_ms, struct bpn_wl_proxy *surf, int32_t id, bpn_wl_fixed_t x, bpn_wl_fixed_t y) {
    (void)touch; (void)time_ms; (void)surf;
    BpnWindow *w = (BpnWindow *)data;
    if (w) {
        w->wl_last_input_serial = serial;
        bpn_touch_upsert(w, (uint64_t)id + 1ULL, (float)x / 256.0f, (float)y / 256.0f, 1.0f, 0u);
    }
}

static void bpn_wl_touch_up(void *data, struct bpn_wl_proxy *touch, uint32_t serial, uint32_t time_ms, int32_t id) {
    (void)touch; (void)serial; (void)time_ms;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    uint64_t tid = (uint64_t)id + 1ULL;
    float lx = 0.0f, ly = 0.0f;
    for (uint32_t i = 0u; i < BPN_MAX_TOUCHES; ++i) {
        if (w->touches[i].active && w->touches[i].id == tid) {
            lx = w->touches[i].x;
            ly = w->touches[i].y;
            break;
        }
    }
    bpn_touch_upsert(w, tid, lx, ly, 0.0f, 2u);
}

static void bpn_wl_touch_motion(void *data, struct bpn_wl_proxy *touch, uint32_t time_ms, int32_t id, bpn_wl_fixed_t x, bpn_wl_fixed_t y) {
    (void)touch; (void)time_ms;
    BpnWindow *w = (BpnWindow *)data;
    if (w) bpn_touch_upsert(w, (uint64_t)id + 1ULL, (float)x / 256.0f, (float)y / 256.0f, 1.0f, 1u);
}

static void bpn_wl_touch_frame(void *data, struct bpn_wl_proxy *touch) { (void)data; (void)touch; }

static void bpn_wl_cancel_all_touches(BpnWindow *w) {
    if (!w) return;
    for (uint32_t i = 0u; i < BPN_MAX_TOUCHES; ++i) {
        if (w->touches[i].active) {
            uint64_t tid = w->touches[i].id;
            float lx = w->touches[i].x;
            float ly = w->touches[i].y;
            bpn_touch_upsert(w, tid, lx, ly, 0.0f, 3u);
        }
    }
}

static void bpn_wl_touch_cancel(void *data, struct bpn_wl_proxy *touch) {
    (void)touch;
    bpn_wl_cancel_all_touches((BpnWindow *)data);
}

static void bpn_wl_touch_shape(void *data, struct bpn_wl_proxy *touch, int32_t id, bpn_wl_fixed_t maj, bpn_wl_fixed_t min) {
    (void)data; (void)touch; (void)id; (void)maj; (void)min;
}

static void bpn_wl_touch_orientation(void *data, struct bpn_wl_proxy *touch, int32_t id, bpn_wl_fixed_t orient) {
    (void)data; (void)touch; (void)id; (void)orient;
}

struct bpn_wl_touch_listener {
    void (*down)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t, struct bpn_wl_proxy *, int32_t, bpn_wl_fixed_t, bpn_wl_fixed_t);
    void (*up)(void *, struct bpn_wl_proxy *, uint32_t, uint32_t, int32_t);
    void (*motion)(void *, struct bpn_wl_proxy *, uint32_t, int32_t, bpn_wl_fixed_t, bpn_wl_fixed_t);
    void (*frame)(void *, struct bpn_wl_proxy *);
    void (*cancel)(void *, struct bpn_wl_proxy *);
    void (*shape)(void *, struct bpn_wl_proxy *, int32_t, bpn_wl_fixed_t, bpn_wl_fixed_t);
    void (*orientation)(void *, struct bpn_wl_proxy *, int32_t, bpn_wl_fixed_t);
};

static const struct bpn_wl_touch_listener bpn_wl_touch_listener = {
    bpn_wl_touch_down,
    bpn_wl_touch_up,
    bpn_wl_touch_motion,
    bpn_wl_touch_frame,
    bpn_wl_touch_cancel,
    bpn_wl_touch_shape,
    bpn_wl_touch_orientation,
};

/* Wayland clipboard selection (wl_data_device_manager / wl_data_device / wl_data_source / wl_data_offer) */
static void bpn_wl_data_offer_offer(void *data, struct bpn_wl_proxy *offer, const char *mime) {
    BpnWindow *w = (BpnWindow *)data;
    if (!w || !mime || offer != w->wl_pending_offer) return;
    if (strcmp(mime, "text/plain;charset=utf-8") == 0 || strcmp(mime, "UTF8_STRING") == 0) {
        w->wl_pending_offer_has_utf8 = 1u;
    } else if (strcmp(mime, "text/plain") == 0) {
        w->wl_pending_offer_has_plain = 1u;
    } else if (strcmp(mime, bpn_wl_ensure_own_mime()) == 0) {
        w->wl_pending_offer_is_own = 1u;
    }
}

static void bpn_wl_data_offer_src_actions(void *data, struct bpn_wl_proxy *offer, uint32_t actions) {
    (void)data; (void)offer; (void)actions;
}

static void bpn_wl_data_offer_action(void *data, struct bpn_wl_proxy *offer, uint32_t action) {
    (void)data; (void)offer; (void)action;
}

struct bpn_wl_data_offer_listener {
    void (*offer)(void *, struct bpn_wl_proxy *, const char *);
    void (*source_actions)(void *, struct bpn_wl_proxy *, uint32_t);
    void (*action)(void *, struct bpn_wl_proxy *, uint32_t);
};

static const struct bpn_wl_data_offer_listener bpn_wl_data_offer_listener = {
    bpn_wl_data_offer_offer,
    bpn_wl_data_offer_src_actions,
    bpn_wl_data_offer_action,
};

static void bpn_wl_data_source_target(void *data, struct bpn_wl_proxy *src, const char *mime) {
    (void)data; (void)src; (void)mime;
}

static ssize_t bpn_write_pipe_nosigpipe(int fd, const uint8_t *buf, size_t len) {
    sigset_t pipe_set, old_set, pending_set;
    sigemptyset(&pipe_set);
    sigaddset(&pipe_set, SIGPIPE);
    int had_pending = 0;
    if (sigpending(&pending_set) == 0 && sigismember(&pending_set, SIGPIPE) == 1) {
        had_pending = 1;
    }
    int blocked = (sigprocmask(SIG_BLOCK, &pipe_set, &old_set) == 0);
    ssize_t wr = write(fd, buf, len);
    int saved_errno = errno;
    if (blocked) {
        if (!had_pending && wr < 0 && saved_errno == EPIPE) {
            struct timespec zero_ts = { 0, 0 };
            while (sigtimedwait(&pipe_set, NULL, &zero_ts) < 0 && errno == EINTR) {}
        }
        (void)sigprocmask(SIG_SETMASK, &old_set, NULL);
    }
    errno = saved_errno;
    return wr;
}

static void bpn_wl_free_clip_send(BpnWlClipSend *s) {
    if (!s || !s->active) return;
    if (s->fd >= 0) close(s->fd);
    free(s->data);
    memset(s, 0, sizeof(*s));
    s->fd = -1;
}

static void bpn_wl_pump_clip_sends(BpnWindow *w) {
    if (!w) return;
    struct timespec now_ts;
    clock_gettime(CLOCK_MONOTONIC, &now_ts);
    for (uint32_t i = 0u; i < BPN_MAX_WL_CLIP_SENDS; ++i) {
        BpnWlClipSend *s = &w->wl_clip_sends[i];
        if (!s->active) continue;
        if (bpn_elapsed_ms(s->last_activity, now_ts) >= BPN_CLIP_INCR_IDLE_MS) {
            bpn_wl_free_clip_send(s);
            continue;
        }
        struct pollfd pfd;
        pfd.fd = s->fd;
        pfd.events = POLLOUT;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, 0);
        if (pr < 0) {
            if (errno != EINTR) bpn_wl_free_clip_send(s);
            continue;
        }
        if (pr == 0) continue;
        if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) {
            bpn_wl_free_clip_send(s);
            continue;
        }
        while (s->offset < s->len) {
            ssize_t wr = bpn_write_pipe_nosigpipe(s->fd, s->data + s->offset, s->len - s->offset);
            if (wr > 0) {
                s->offset += (size_t)wr;
                clock_gettime(CLOCK_MONOTONIC, &s->last_activity);
                continue;
            }
            if (wr < 0 && errno == EINTR) continue;
            if (wr < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
            bpn_wl_free_clip_send(s);
            break;
        }
        if (s->active && s->offset >= s->len) {
            bpn_wl_free_clip_send(s);
        }
    }
}

static void bpn_wl_data_source_send(void *data, struct bpn_wl_proxy *src, const char *mime, int32_t fd) {
    (void)src; (void)mime;
    if (fd < 0) return;
    if (!g_clip_owned_buf || g_clip_owned_len == 0u) {
        close(fd);
        return;
    }
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) (void)fcntl(fd, F_SETFL, fl | O_NONBLOCK);

    size_t total = (size_t)g_clip_owned_len;
    size_t off = 0u;
    while (off < total) {
        ssize_t wr = bpn_write_pipe_nosigpipe(fd, g_clip_owned_buf + off, total - off);
        if (wr > 0) {
            off += (size_t)wr;
            continue;
        }
        if (wr < 0 && errno == EINTR) continue;
        if (wr < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            break;
        }
        close(fd);
        return;
    }
    if (off >= total) {
        close(fd);
        return;
    }

    BpnWindow *w = (BpnWindow *)data;
    if (!w) {
        close(fd);
        return;
    }
    bpn_wl_pump_clip_sends(w);
    int slot = -1;
    for (uint32_t i = 0u; i < BPN_MAX_WL_CLIP_SENDS; ++i) {
        if (!w->wl_clip_sends[i].active) {
            slot = (int)i;
            break;
        }
    }
    if (slot < 0) {
        slot = 0;
        bpn_wl_free_clip_send(&w->wl_clip_sends[0]);
    }
    size_t rem = total - off;
    uint8_t *copy = (uint8_t *)malloc(rem);
    if (!copy) {
        close(fd);
        return;
    }
    memcpy(copy, g_clip_owned_buf + off, rem);
    BpnWlClipSend *s = &w->wl_clip_sends[slot];
    s->active = 1;
    s->fd = fd;
    s->data = copy;
    s->len = rem;
    s->offset = 0u;
    clock_gettime(CLOCK_MONOTONIC, &s->last_activity);
}

static void bpn_wl_data_source_cancelled(void *data, struct bpn_wl_proxy *src) {
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    if (w->wl_data_source == src) {
        w->wl_data_source = NULL;
    }
    if (src && w->wl.proxy_marshal && w->wl.proxy_destroy) {
        w->wl.proxy_marshal(src, 1u); /* wl_data_source::destroy */
        w->wl.proxy_destroy(src);
    }
}

static void bpn_wl_data_source_dnd_drop(void *data, struct bpn_wl_proxy *src) { (void)data; (void)src; }
static void bpn_wl_data_source_dnd_fin(void *data, struct bpn_wl_proxy *src) { (void)data; (void)src; }
static void bpn_wl_data_source_action(void *data, struct bpn_wl_proxy *src, uint32_t act) { (void)data; (void)src; (void)act; }

struct bpn_wl_data_source_listener {
    void (*target)(void *, struct bpn_wl_proxy *, const char *);
    void (*send)(void *, struct bpn_wl_proxy *, const char *, int32_t);
    void (*cancelled)(void *, struct bpn_wl_proxy *);
    void (*dnd_drop_performed)(void *, struct bpn_wl_proxy *);
    void (*dnd_finished)(void *, struct bpn_wl_proxy *);
    void (*action)(void *, struct bpn_wl_proxy *, uint32_t);
};

static const struct bpn_wl_data_source_listener bpn_wl_data_source_listener = {
    bpn_wl_data_source_target,
    bpn_wl_data_source_send,
    bpn_wl_data_source_cancelled,
    bpn_wl_data_source_dnd_drop,
    bpn_wl_data_source_dnd_fin,
    bpn_wl_data_source_action,
};

static void bpn_wl_data_dev_offer(void *data, struct bpn_wl_proxy *dev, struct bpn_wl_proxy *id) {
    (void)dev;
    BpnWindow *w = (BpnWindow *)data;
    if (!w || !id) return;
    if (w->wl_pending_offer && w->wl_pending_offer != w->wl_selection_offer) {
        w->wl.proxy_marshal(w->wl_pending_offer, 2u); /* wl_data_offer::destroy */
        w->wl.proxy_destroy(w->wl_pending_offer);
    }
    w->wl_pending_offer = id;
    w->wl_pending_offer_has_utf8 = 0u;
    w->wl_pending_offer_has_plain = 0u;
    w->wl_pending_offer_is_own = 0u;
    w->wl.proxy_add_listener(id, (void (**)(void))&bpn_wl_data_offer_listener, w);
}

static void bpn_wl_data_dev_enter(void *data, struct bpn_wl_proxy *dev, uint32_t serial, struct bpn_wl_proxy *surf, bpn_wl_fixed_t x, bpn_wl_fixed_t y, struct bpn_wl_proxy *id) {
    (void)data; (void)dev; (void)serial; (void)surf; (void)x; (void)y; (void)id;
}
static void bpn_wl_data_dev_leave(void *data, struct bpn_wl_proxy *dev) { (void)data; (void)dev; }
static void bpn_wl_data_dev_motion(void *data, struct bpn_wl_proxy *dev, uint32_t t, bpn_wl_fixed_t x, bpn_wl_fixed_t y) { (void)data; (void)dev; (void)t; (void)x; (void)y; }
static void bpn_wl_data_dev_drop(void *data, struct bpn_wl_proxy *dev) { (void)data; (void)dev; }

static void bpn_wl_data_dev_selection(void *data, struct bpn_wl_proxy *dev, struct bpn_wl_proxy *id) {
    (void)dev;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    if (w->wl_selection_offer && w->wl_selection_offer != id) {
        w->wl.proxy_marshal(w->wl_selection_offer, 2u); /* wl_data_offer::destroy */
        w->wl.proxy_destroy(w->wl_selection_offer);
    }
    w->wl_selection_offer = id;
    if (id && id == w->wl_pending_offer) {
        w->wl_selection_has_utf8 = w->wl_pending_offer_has_utf8;
        w->wl_selection_has_plain = w->wl_pending_offer_has_plain;
        w->wl_selection_is_own = w->wl_pending_offer_is_own;
        w->wl_selection_seq = w->wl_selection_is_own ? 0ULL : (++g_wl_clip_seq);
        w->wl_pending_offer = NULL;
        w->wl_pending_offer_is_own = 0u;
    } else if (id) {
        w->wl_selection_is_own = 0u;
        w->wl_selection_seq = ++g_wl_clip_seq;
    } else {
        w->wl_selection_has_utf8 = 0u;
        w->wl_selection_has_plain = 0u;
        w->wl_selection_is_own = 0u;
        w->wl_selection_seq = 0ULL;
    }
}

struct bpn_wl_data_device_listener {
    void (*data_offer)(void *, struct bpn_wl_proxy *, struct bpn_wl_proxy *);
    void (*enter)(void *, struct bpn_wl_proxy *, uint32_t, struct bpn_wl_proxy *, bpn_wl_fixed_t, bpn_wl_fixed_t, struct bpn_wl_proxy *);
    void (*leave)(void *, struct bpn_wl_proxy *);
    void (*motion)(void *, struct bpn_wl_proxy *, uint32_t, bpn_wl_fixed_t, bpn_wl_fixed_t);
    void (*drop)(void *, struct bpn_wl_proxy *);
    void (*selection)(void *, struct bpn_wl_proxy *, struct bpn_wl_proxy *);
};

static const struct bpn_wl_data_device_listener bpn_wl_data_dev_listener = {
    bpn_wl_data_dev_offer,
    bpn_wl_data_dev_enter,
    bpn_wl_data_dev_leave,
    bpn_wl_data_dev_motion,
    bpn_wl_data_dev_drop,
    bpn_wl_data_dev_selection,
};

static void bpn_wl_maybe_bind_data_device(BpnWindow *w) {
    if (!w || w->wl_data_device || !w->wl_data_device_mgr || !w->wl_seat || !w->wl.wl_data_device_interface) return;
    w->wl_data_device = w->wl.proxy_marshal_constructor(
        w->wl_data_device_mgr, 1u, w->wl.wl_data_device_interface, NULL, w->wl_seat);
    if (w->wl_data_device) {
        if (w->wl_clip_queue && w->wl.proxy_set_queue) {
            w->wl.proxy_set_queue(w->wl_data_device, w->wl_clip_queue);
        }
        w->wl.proxy_add_listener(w->wl_data_device, (void (**)(void))&bpn_wl_data_dev_listener, w);
    }
}

static void bpn_wl_seat_caps(void *data, struct bpn_wl_proxy *seat, uint32_t caps) {
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    if ((caps & 1u) && !w->wl_pointer) {
        w->wl_pointer = w->wl.proxy_marshal_constructor(seat, 0u, w->wl.wl_pointer_interface, NULL);
        if (w->wl_pointer) {
            w->wl.proxy_add_listener(w->wl_pointer, (void (**)(void))&bpn_wl_ptr_listener, w);
            if (w->wl_cursor_shape_mgr && !w->wl_cursor_shape_dev) {
                w->wl_cursor_shape_dev = w->wl.proxy_marshal_constructor(
                    w->wl_cursor_shape_mgr, 1u, &bpn_wp_cursor_shape_device_v1_interface, NULL, w->wl_pointer);
            }
            if (w->cursor_grabbed) {
                bpn_wl_apply_grab(w);
            }
        }
    } else if (!(caps & 1u) && w->wl_pointer) {
        if (w->wl_cursor_shape_dev) {
            w->wl.proxy_marshal(w->wl_cursor_shape_dev, 0u);
            w->wl.proxy_destroy(w->wl_cursor_shape_dev);
            w->wl_cursor_shape_dev = NULL;
        }
        if (w->wl_rel_ptr) {
            w->wl.proxy_marshal(w->wl_rel_ptr, 0u);
            w->wl.proxy_destroy(w->wl_rel_ptr);
            w->wl_rel_ptr = NULL;
        }
        if (w->wl_locked_ptr) {
            w->wl.proxy_marshal(w->wl_locked_ptr, 0u);
            w->wl.proxy_destroy(w->wl_locked_ptr);
            w->wl_locked_ptr = NULL;
        }
        w->wl.proxy_destroy(w->wl_pointer);
        w->wl_pointer = NULL;
        w->mouse_released |= w->mouse_buttons;
        w->mouse_buttons = 0u;
        w->has_last_raw = 0u;
    }

    if ((caps & 2u) && !w->wl_keyboard) {
        w->wl_keyboard = w->wl.proxy_marshal_constructor(seat, 1u, w->wl.wl_keyboard_interface, NULL);
        if (w->wl_keyboard) {
            w->wl.proxy_add_listener(w->wl_keyboard, (void (**)(void))&bpn_wl_kbd_listener, w);
        }
    } else if (!(caps & 2u) && w->wl_keyboard) {
        w->wl.proxy_destroy(w->wl_keyboard);
        w->wl_keyboard = NULL;
        w->focused = 0u;
        w->ime_preedit_len = 0u;
        w->keys_released_mask |= w->keys_mask;
        w->keys_mask = 0ULL;
        for (int i = 0; i < 4; ++i) {
            w->hid_released_words[i] |= w->hid_words[i];
            w->hid_words[i] = 0ULL;
        }
    }

    if ((caps & 4u) && !w->wl_touch && w->wl.wl_touch_interface) {
        w->wl_touch = w->wl.proxy_marshal_constructor(seat, 2u, w->wl.wl_touch_interface, NULL);
        if (w->wl_touch) {
            w->wl.proxy_add_listener(w->wl_touch, (void (**)(void))&bpn_wl_touch_listener, w);
        }
    } else if (!(caps & 4u) && w->wl_touch) {
        w->wl.proxy_destroy(w->wl_touch);
        w->wl_touch = NULL;
        bpn_wl_cancel_all_touches(w);
    }
}

static void bpn_wl_seat_name(void *data, struct bpn_wl_proxy *seat, const char *name) {
    (void)data; (void)seat; (void)name;
}

struct bpn_wl_seat_listener {
    void (*capabilities)(void *, struct bpn_wl_proxy *, uint32_t);
    void (*name)(void *, struct bpn_wl_proxy *, const char *);
};

static const struct bpn_wl_seat_listener bpn_wl_seat_listener = {
    bpn_wl_seat_caps,
    bpn_wl_seat_name,
};

static void bpn_xdg_wm_base_ping(void *data, struct bpn_wl_proxy *wm_base, uint32_t serial) {
    BpnWindow *w = (BpnWindow *)data;
    if (w) {
        w->wl.proxy_marshal(wm_base, 3u, serial);
    }
}

struct bpn_xdg_wm_base_listener {
    void (*ping)(void *, struct bpn_wl_proxy *, uint32_t);
};

static const struct bpn_xdg_wm_base_listener bpn_xdg_wm_base_listener = {
    bpn_xdg_wm_base_ping,
};

static void bpn_xdg_surface_configure(void *data, struct bpn_wl_proxy *xdg_surf, uint32_t serial) {
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    w->wl.proxy_marshal(xdg_surf, 4u, serial);
    if (w->wl_pending_w > 0 && w->wl_pending_h > 0) {
        uint32_t nw = (uint32_t)w->wl_pending_w;
        uint32_t nh = (uint32_t)w->wl_pending_h;
        if (nw != w->width || nh != w->height) {
            w->width = nw;
            w->height = nh;
            w->resized = 1u;
        }
        w->wl_pending_w = 0;
        w->wl_pending_h = 0;
    }
    w->wl_configured = 1u;
    if (w->wl_surface) {
        w->wl.proxy_marshal(w->wl_surface, 6u);
    }
}

struct bpn_xdg_surface_listener {
    void (*configure)(void *, struct bpn_wl_proxy *, uint32_t);
};

static const struct bpn_xdg_surface_listener bpn_xdg_surface_listener = {
    bpn_xdg_surface_configure,
};

static void bpn_xdg_toplevel_configure(void *data, struct bpn_wl_proxy *tl, int32_t width, int32_t height, struct bpn_wl_array *states) {
    (void)tl; (void)states;
    BpnWindow *w = (BpnWindow *)data;
    if (!w) return;
    if (width > 0 && height > 0) {
        w->wl_pending_w = width;
        w->wl_pending_h = height;
    }
}

static void bpn_xdg_toplevel_close(void *data, struct bpn_wl_proxy *tl) {
    (void)tl;
    BpnWindow *w = (BpnWindow *)data;
    if (w) w->should_close = 1u;
}

struct bpn_xdg_toplevel_listener {
    void (*configure)(void *, struct bpn_wl_proxy *, int32_t, int32_t, struct bpn_wl_array *);
    void (*close)(void *, struct bpn_wl_proxy *);
};

static const struct bpn_xdg_toplevel_listener bpn_xdg_toplevel_listener = {
    bpn_xdg_toplevel_configure,
    bpn_xdg_toplevel_close,
};

static void bpn_wl_reg_global(void *data, struct bpn_wl_proxy *reg, uint32_t name, const char *iface, uint32_t version) {
    BpnWindow *w = (BpnWindow *)data;
    if (!w || !iface) return;
    if (strcmp(iface, "wl_compositor") == 0 && !w->wl_compositor) {
        uint32_t v = version < 4u ? version : 4u;
        w->wl_compositor = w->wl.proxy_marshal_constructor_versioned(
            reg, 0u, w->wl.wl_compositor_interface, v, name, iface, v, NULL);
    } else if (strcmp(iface, "wl_shm") == 0 && !w->wl_shm && w->wl.wl_shm_interface) {
        w->wl_shm = w->wl.proxy_marshal_constructor_versioned(
            reg, 0u, w->wl.wl_shm_interface, 1u, name, iface, 1u, NULL);
    } else if (strcmp(iface, "xdg_wm_base") == 0 && !w->xdg_wm_base) {
        w->xdg_wm_base = w->wl.proxy_marshal_constructor_versioned(
            reg, 0u, &bpn_xdg_wm_base_interface, 1u, name, iface, 1u, NULL);
        if (w->xdg_wm_base) {
            w->wl.proxy_add_listener(w->xdg_wm_base, (void (**)(void))&bpn_xdg_wm_base_listener, w);
        }
    } else if (strcmp(iface, "wl_seat") == 0 && !w->wl_seat) {
        w->wl_seat = w->wl.proxy_marshal_constructor_versioned(
            reg, 0u, w->wl.wl_seat_interface, 1u, name, iface, 1u, NULL);
        if (w->wl_seat) {
            w->wl.proxy_add_listener(w->wl_seat, (void (**)(void))&bpn_wl_seat_listener, w);
            bpn_wl_maybe_bind_data_device(w);
        }
    } else if (strcmp(iface, "wl_data_device_manager") == 0 && !w->wl_data_device_mgr && w->wl.wl_data_device_manager_interface) {
        w->wl_data_device_mgr = w->wl.proxy_marshal_constructor_versioned(
            reg, 0u, w->wl.wl_data_device_manager_interface, 1u, name, iface, 1u, NULL);
        if (w->wl_data_device_mgr) {
            bpn_wl_maybe_bind_data_device(w);
        }
    } else if (strcmp(iface, "wp_cursor_shape_manager_v1") == 0 && !w->wl_cursor_shape_mgr) {
        w->wl_cursor_shape_mgr = w->wl.proxy_marshal_constructor_versioned(
            reg, 0u, &bpn_wp_cursor_shape_manager_v1_interface, 1u, name, iface, 1u, NULL);
        if (w->wl_cursor_shape_mgr && w->wl_pointer && !w->wl_cursor_shape_dev) {
            w->wl_cursor_shape_dev = w->wl.proxy_marshal_constructor(
                w->wl_cursor_shape_mgr, 1u, &bpn_wp_cursor_shape_device_v1_interface, NULL, w->wl_pointer);
        }
    } else if (strcmp(iface, "zwp_pointer_constraints_v1") == 0 && !w->wl_ptr_constraints) {
        w->wl_ptr_constraints = w->wl.proxy_marshal_constructor_versioned(
            reg, 0u, &bpn_zwp_pointer_constraints_v1_interface, 1u, name, iface, 1u, NULL);
    } else if (strcmp(iface, "zwp_relative_pointer_manager_v1") == 0 && !w->wl_rel_ptr_mgr) {
        w->wl_rel_ptr_mgr = w->wl.proxy_marshal_constructor_versioned(
            reg, 0u, &bpn_zwp_relative_pointer_manager_v1_interface, 1u, name, iface, 1u, NULL);
    }
}

static void bpn_wl_reg_global_remove(void *data, struct bpn_wl_proxy *reg, uint32_t name) {
    (void)data; (void)reg; (void)name;
}

struct bpn_wl_registry_listener {
    void (*global)(void *, struct bpn_wl_proxy *, uint32_t, const char *, uint32_t);
    void (*global_remove)(void *, struct bpn_wl_proxy *, uint32_t);
};

static const struct bpn_wl_registry_listener bpn_wl_reg_listener = {
    bpn_wl_reg_global,
    bpn_wl_reg_global_remove,
};

static void bpn_close_wayland(BpnWindow *w) {
    if (!w) return;
    for (uint32_t i = 0u; i < BPN_MAX_WL_CLIP_SENDS; ++i) {
        bpn_wl_free_clip_send(&w->wl_clip_sends[i]);
    }
    if (w->xkb_state && g_xkb_api.state_unref) { g_xkb_api.state_unref(w->xkb_state); w->xkb_state = NULL; }
    if (w->xkb_keymap && g_xkb_api.keymap_unref) { g_xkb_api.keymap_unref(w->xkb_keymap); w->xkb_keymap = NULL; }
    if (w->xkb_ctx && g_xkb_api.context_unref) { g_xkb_api.context_unref(w->xkb_ctx); w->xkb_ctx = NULL; }
    if (w->wl_cursor_theme && g_wl_cursor_api.theme_destroy) {
        g_wl_cursor_api.theme_destroy(w->wl_cursor_theme);
        w->wl_cursor_theme = NULL;
    }
    if (!w->wl.lib) return;
    if (w->wl_cursor_surface) {
        w->wl.proxy_marshal(w->wl_cursor_surface, 0u);
        w->wl.proxy_destroy(w->wl_cursor_surface);
        w->wl_cursor_surface = NULL;
    }
    if (w->wl_cursor_shape_dev) {
        w->wl.proxy_marshal(w->wl_cursor_shape_dev, 0u);
        w->wl.proxy_destroy(w->wl_cursor_shape_dev);
        w->wl_cursor_shape_dev = NULL;
    }
    if (w->wl_cursor_shape_mgr) {
        w->wl.proxy_marshal(w->wl_cursor_shape_mgr, 0u);
        w->wl.proxy_destroy(w->wl_cursor_shape_mgr);
        w->wl_cursor_shape_mgr = NULL;
    }
    if (w->wl_pending_offer && w->wl_pending_offer != w->wl_selection_offer) {
        w->wl.proxy_marshal(w->wl_pending_offer, 2u);
        w->wl.proxy_destroy(w->wl_pending_offer);
        w->wl_pending_offer = NULL;
    }
    if (w->wl_selection_offer) {
        w->wl.proxy_marshal(w->wl_selection_offer, 2u);
        w->wl.proxy_destroy(w->wl_selection_offer);
        w->wl_selection_offer = NULL;
    }
    if (w->wl_data_source) {
        w->wl.proxy_marshal(w->wl_data_source, 1u);
        w->wl.proxy_destroy(w->wl_data_source);
        w->wl_data_source = NULL;
    }
    if (w->wl_data_device) { w->wl.proxy_destroy(w->wl_data_device); w->wl_data_device = NULL; }
    if (w->wl_data_device_mgr) { w->wl.proxy_destroy(w->wl_data_device_mgr); w->wl_data_device_mgr = NULL; }
    if (w->wl_clip_queue) { w->wl.event_queue_destroy(w->wl_clip_queue); w->wl_clip_queue = NULL; }
    if (w->wl_rel_ptr) {
        w->wl.proxy_marshal(w->wl_rel_ptr, 0u);
        w->wl.proxy_destroy(w->wl_rel_ptr);
        w->wl_rel_ptr = NULL;
    }
    if (w->wl_locked_ptr) {
        w->wl.proxy_marshal(w->wl_locked_ptr, 0u);
        w->wl.proxy_destroy(w->wl_locked_ptr);
        w->wl_locked_ptr = NULL;
    }
    if (w->wl_rel_ptr_mgr) {
        w->wl.proxy_marshal(w->wl_rel_ptr_mgr, 0u);
        w->wl.proxy_destroy(w->wl_rel_ptr_mgr);
        w->wl_rel_ptr_mgr = NULL;
    }
    if (w->wl_ptr_constraints) {
        w->wl.proxy_marshal(w->wl_ptr_constraints, 0u);
        w->wl.proxy_destroy(w->wl_ptr_constraints);
        w->wl_ptr_constraints = NULL;
    }
    if (w->wl_touch) { w->wl.proxy_destroy(w->wl_touch); w->wl_touch = NULL; }
    if (w->wl_keyboard) { w->wl.proxy_destroy(w->wl_keyboard); w->wl_keyboard = NULL; }
    if (w->wl_pointer) { w->wl.proxy_destroy(w->wl_pointer); w->wl_pointer = NULL; }
    if (w->wl_seat) { w->wl.proxy_destroy(w->wl_seat); w->wl_seat = NULL; }
    if (w->xdg_toplevel) {
        w->wl.proxy_marshal(w->xdg_toplevel, 0u);
        w->wl.proxy_destroy(w->xdg_toplevel);
        w->xdg_toplevel = NULL;
    }
    if (w->xdg_surface) {
        w->wl.proxy_marshal(w->xdg_surface, 0u);
        w->wl.proxy_destroy(w->xdg_surface);
        w->xdg_surface = NULL;
    }
    if (w->wl_surface) {
        w->wl.proxy_marshal(w->wl_surface, 0u);
        w->wl.proxy_destroy(w->wl_surface);
        w->wl_surface = NULL;
    }
    if (w->xdg_wm_base) {
        w->wl.proxy_marshal(w->xdg_wm_base, 0u);
        w->wl.proxy_destroy(w->xdg_wm_base);
        w->xdg_wm_base = NULL;
    }
    if (w->wl_shm) { w->wl.proxy_destroy(w->wl_shm); w->wl_shm = NULL; }
    if (w->wl_compositor) { w->wl.proxy_destroy(w->wl_compositor); w->wl_compositor = NULL; }
    if (w->wl_registry) { w->wl.proxy_destroy(w->wl_registry); w->wl_registry = NULL; }
    if (w->wl_display) { w->wl.display_disconnect(w->wl_display); w->wl_display = NULL; }
    dlclose(w->wl.lib);
    memset(&w->wl, 0, sizeof(w->wl));
}

static BpnWindow *bpn_try_open_wayland(const char *title_buf, uint32_t width, uint32_t height) {
    const char *wl_env = getenv("WAYLAND_DISPLAY");
    if (!wl_env || wl_env[0] == '\0') return NULL;

    BpnWindow *w = (BpnWindow *)calloc(1, sizeof(BpnWindow));
    if (!w) return NULL;
    if (!bpn_wl_load_api(&w->wl)) {
        free(w);
        return NULL;
    }

    w->wl_display = w->wl.display_connect(NULL);
    if (!w->wl_display) {
        dlclose(w->wl.lib);
        free(w);
        return NULL;
    }
    w->wl_clip_queue = w->wl.display_create_queue(w->wl_display);

    w->window_id = g_bpn_next_window_id++;
    w->backend_kind = BPN_BACKEND_WAYLAND;
    w->focused = 1u;
    w->width = width;
    w->height = height;
    w->scale_factor = 1.0f;
    w->cursor_visible = 1u;

    w->wl_registry = w->wl.proxy_marshal_constructor(
        (struct bpn_wl_proxy *)w->wl_display, 1u, w->wl.wl_registry_interface, NULL);
    if (!w->wl_registry) {
        bpn_close_wayland(w);
        free(w);
        return NULL;
    }
    w->wl.proxy_add_listener(w->wl_registry, (void (**)(void))&bpn_wl_reg_listener, w);
    w->wl.display_roundtrip(w->wl_display);

    if (!w->wl_compositor || !w->xdg_wm_base) {
        bpn_close_wayland(w);
        free(w);
        return NULL;
    }

    w->wl_surface = w->wl.proxy_marshal_constructor(
        w->wl_compositor, 0u, w->wl.wl_surface_interface, NULL);
    if (!w->wl_surface) {
        bpn_close_wayland(w);
        free(w);
        return NULL;
    }

    w->xdg_surface = w->wl.proxy_marshal_constructor(
        w->xdg_wm_base, 2u, &bpn_xdg_surface_interface, NULL, w->wl_surface);
    if (!w->xdg_surface) {
        bpn_close_wayland(w);
        free(w);
        return NULL;
    }
    w->wl.proxy_add_listener(w->xdg_surface, (void (**)(void))&bpn_xdg_surface_listener, w);

    w->xdg_toplevel = w->wl.proxy_marshal_constructor(
        w->xdg_surface, 1u, &bpn_xdg_toplevel_interface, NULL);
    if (!w->xdg_toplevel) {
        bpn_close_wayland(w);
        free(w);
        return NULL;
    }
    w->wl.proxy_add_listener(w->xdg_toplevel, (void (**)(void))&bpn_xdg_toplevel_listener, w);

    w->wl.proxy_marshal(w->xdg_toplevel, 2u, title_buf);
    w->wl.proxy_marshal(w->xdg_toplevel, 3u, "bloody");
    w->wl.proxy_marshal(w->wl_surface, 6u);
    w->wl.display_roundtrip(w->wl_display);
    if (w->wl_clip_queue && w->wl.display_dispatch_queue_pending) {
        (void)w->wl.display_dispatch_queue_pending(w->wl_display, w->wl_clip_queue);
    }
    w->resized = 0u;

    return w;
}

static Cursor bpn_make_blank_cursor(Display *dpy, Window win) {
    char data[1] = { 0 };
    Pixmap blank = XCreateBitmapFromData(dpy, win, data, 1, 1);
    if (blank == None) return None;
    XColor black;
    memset(&black, 0, sizeof(black));
    Cursor cursor = XCreatePixmapCursor(dpy, blank, blank, &black, &black, 0, 0);
    XFreePixmap(dpy, blank);
    return cursor;
}

static int bpn_encode_utf8(uint32_t cp, char out[8]) {
    if (cp < 0x20u || cp == 0x7Fu || (cp >= 0xD800u && cp <= 0xDFFFu) || cp > 0x10FFFFu) return 0;
    if (cp < 0x80u) {
        out[0] = (char)cp;
        return 1;
    } else if (cp < 0x800u) {
        out[0] = (char)(0xC0u | (cp >> 6));
        out[1] = (char)(0x80u | (cp & 0x3Fu));
        return 2;
    } else if (cp < 0x10000u) {
        out[0] = (char)(0xE0u | (cp >> 12));
        out[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        out[2] = (char)(0x80u | (cp & 0x3Fu));
        return 3;
    } else {
        out[0] = (char)(0xF0u | (cp >> 18));
        out[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
        out[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        out[3] = (char)(0x80u | (cp & 0x3Fu));
        return 4;
    }
}

static int bpn_x11_keysym_to_utf8(KeySym ks, char out[16]) {
    if (ks == NoSymbol) return 0;
    if (bpn_xkb_ensure_loaded() && g_xkb_api.keysym_to_utf8) {
        int n = g_xkb_api.keysym_to_utf8((uint32_t)ks, out, 16u);
        if (n > 1) {
            /* xkb_keysym_to_utf8 returns byte count INCLUDING NUL terminator. */
            int blen = n - 1;
            if (blen == 1 && ((unsigned char)out[0] < 0x20u || (unsigned char)out[0] == 0x7Fu)) return 0;
            return blen;
        }
    }
    if ((ks >= 0x0020u && ks <= 0x007Eu) || (ks >= 0x00A0u && ks <= 0x00FFu)) {
        return bpn_encode_utf8((uint32_t)ks, out);
    }
    if (ks == XK_EuroSign) {
        return bpn_encode_utf8(0x20ACu, out);
    }
    if ((ks & 0xFF000000u) == 0x01000000u) {
        return bpn_encode_utf8((uint32_t)(ks & 0x00FFFFFFu), out);
    }
    return 0;
}

static int bpn_x11_try_grab_pointer(BpnWindow *w) {
    if (!w || !w->dpy || !w->win || !w->focused) return 0;
    if (w->cursor_grabbed) return 1;
    if (!w->blank_cursor) {
        w->blank_cursor = bpn_make_blank_cursor(w->dpy, w->win);
    }
    int res = XGrabPointer(w->dpy, w->win, False,
        ButtonPressMask | ButtonReleaseMask | PointerMotionMask,
        GrabModeAsync, GrabModeAsync, w->win, w->blank_cursor, CurrentTime);
    if (res != GrabSuccess) {
        return 0;
    }
    w->cursor_grabbed = 1u;
    w->mouse_dx = 0.0f;
    w->mouse_dy = 0.0f;
    int cx = (int)(w->width / 2u);
    int cy = (int)(w->height / 2u);
    XWarpPointer(w->dpy, None, w->win, 0, 0, 0, 0, cx, cy);
    w->last_raw_x = (float)cx;
    w->last_raw_y = (float)cy;
    w->has_last_raw = 1u;
    w->warp_pending = 1u;
    w->warp_target_x = cx;
    w->warp_target_y = cy;
    XFlush(w->dpy);
    return 1;
}

static int g_x11_last_error = 0;

static int bpn_x11_nonfatal_error_handler(Display *dpy, XErrorEvent *ev) {
    (void)dpy;
    if (ev) g_x11_last_error = ev->error_code;
    return 0;
}

static size_t bpn_x11_max_prop_bytes(Display *dpy) {
    long max_req = XExtendedMaxRequestSize(dpy);
    if (max_req <= 0) max_req = XMaxRequestSize(dpy);
    if (max_req <= 64) return 16384u;
    size_t max_bytes = (size_t)max_req * 4u - 256u;
    if (max_bytes > 262144u) max_bytes = 262144u;
    return max_bytes;
}

static void bpn_x11_set_title(Display *dpy, Window win, Atom atom_utf8, Atom atom_net_wm_name, const char *utf8, size_t len) {
    if (!dpy || !win || !utf8) return;
    XStoreName(dpy, win, utf8);
    if (atom_net_wm_name != None && atom_utf8 != None) {
        XChangeProperty(dpy, win, atom_net_wm_name, atom_utf8, 8, PropModeReplace,
                        (const unsigned char *)utf8, (int)len);
    }
}

static void bpn_x11_free_incr_send(BpnWindow *w, BpnX11IncrSend *s, int deselect) {
    if (!s || !s->active) return;
    Window req_win = s->requestor;
    free(s->data);
    memset(s, 0, sizeof(*s));
    if (deselect && w && w->dpy && req_win != None && req_win != w->win) {
        int still_used = 0;
        for (uint32_t i = 0u; i < BPN_MAX_X11_INCR_SENDS; ++i) {
            if (w->x11_incr_sends[i].active && w->x11_incr_sends[i].requestor == req_win) {
                still_used = 1;
                break;
            }
        }
        if (!still_used) {
            g_x11_last_error = 0;
            XErrorHandler prev = XSetErrorHandler(bpn_x11_nonfatal_error_handler);
            XSelectInput(w->dpy, req_win, 0);
            XSync(w->dpy, False);
            (void)XSetErrorHandler(prev);
        }
    }
}

static void bpn_x11_prune_incr_sends(BpnWindow *w) {
    if (!w) return;
    struct timespec now_ts;
    clock_gettime(CLOCK_MONOTONIC, &now_ts);
    for (uint32_t i = 0u; i < BPN_MAX_X11_INCR_SENDS; ++i) {
        BpnX11IncrSend *s = &w->x11_incr_sends[i];
        if (s->active && bpn_elapsed_ms(s->last_activity, now_ts) >= BPN_CLIP_INCR_IDLE_MS) {
            bpn_x11_free_incr_send(w, s, 1);
        }
    }
}

static void bpn_x11_handle_property_delete(BpnWindow *w, const XPropertyEvent *pev) {
    if (!w || !w->dpy || !pev || pev->state != PropertyDelete) return;
    for (uint32_t i = 0u; i < BPN_MAX_X11_INCR_SENDS; ++i) {
        BpnX11IncrSend *s = &w->x11_incr_sends[i];
        if (!s->active || s->requestor != pev->window || s->property != pev->atom) continue;
        g_x11_last_error = 0;
        XErrorHandler prev = XSetErrorHandler(bpn_x11_nonfatal_error_handler);
        if (s->offset < s->len) {
            size_t rem = s->len - s->offset;
            size_t n = rem < s->chunk_size ? rem : s->chunk_size;
            XChangeProperty(w->dpy, s->requestor, s->property, s->target, 8, PropModeReplace,
                            s->data + s->offset, (int)n);
            XSync(w->dpy, False);
            (void)XSetErrorHandler(prev);
            if (g_x11_last_error != 0) {
                bpn_x11_free_incr_send(w, s, 0);
            } else {
                s->offset += n;
                clock_gettime(CLOCK_MONOTONIC, &s->last_activity);
            }
        } else {
            XChangeProperty(w->dpy, s->requestor, s->property, s->target, 8, PropModeReplace,
                            (const unsigned char *)"", 0);
            XSync(w->dpy, False);
            (void)XSetErrorHandler(prev);
            bpn_x11_free_incr_send(w, s, 1);
        }
        return;
    }
}

static void bpn_x11_handle_selection_request(BpnWindow *w, const XSelectionRequestEvent *req) {
    if (!w || !w->dpy || !req) return;
    XEvent resp;
    memset(&resp, 0, sizeof(resp));
    resp.xselection.type = SelectionNotify;
    resp.xselection.display = req->display;
    resp.xselection.requestor = req->requestor;
    resp.xselection.selection = req->selection;
    resp.xselection.target = req->target;
    resp.xselection.time = req->time;
    resp.xselection.property = None;

    Atom prop = (req->property != None) ? req->property : req->target;
    bpn_x11_prune_incr_sends(w);

    if (req->selection == w->atom_clipboard) {
        if (req->target == w->atom_targets) {
            Atom targets[3] = { w->atom_targets, w->atom_utf8, XA_STRING };
            g_x11_last_error = 0;
            XErrorHandler prev = XSetErrorHandler(bpn_x11_nonfatal_error_handler);
            XChangeProperty(w->dpy, req->requestor, prop, XA_ATOM, 32, PropModeReplace,
                            (const unsigned char *)targets, 3);
            XSync(w->dpy, False);
            if (g_x11_last_error == 0) {
                resp.xselection.property = prop;
                XSendEvent(w->dpy, req->requestor, False, 0, &resp);
                XSync(w->dpy, False);
            }
            (void)XSetErrorHandler(prev);
            return;
        }
        if (req->target == w->atom_utf8 || req->target == XA_STRING) {
            uint8_t *converted = NULL;
            size_t total_len = (size_t)g_clip_owned_len;
            const unsigned char *data = g_clip_owned_buf ? (const unsigned char *)g_clip_owned_buf : (const unsigned char *)"";
            if (req->target == XA_STRING) {
                converted = bpn_utf8_to_latin1(g_clip_owned_buf, (size_t)g_clip_owned_len, &total_len);
                if (!converted) {
                    goto send_reject;
                }
                data = converted;
            }
            size_t chunk_limit = bpn_x11_max_prop_bytes(w->dpy);

            if (total_len > chunk_limit) {
                /* Cancel any previous INCR transfer targeting the same (requestor, prop). */
                int slot = -1;
                for (uint32_t i = 0u; i < BPN_MAX_X11_INCR_SENDS; ++i) {
                    if (w->x11_incr_sends[i].active &&
                        w->x11_incr_sends[i].requestor == req->requestor &&
                        w->x11_incr_sends[i].property == prop) {
                        bpn_x11_free_incr_send(w, &w->x11_incr_sends[i], 0);
                        slot = (int)i;
                        break;
                    }
                    if (!w->x11_incr_sends[i].active && slot < 0) {
                        slot = (int)i;
                    }
                }
                if (slot < 0) {
                    slot = 0;
                    bpn_x11_free_incr_send(w, &w->x11_incr_sends[0], 1);
                }
                uint8_t *copy = converted ? converted : (uint8_t *)malloc(total_len);
                if (copy) {
                    if (!converted) memcpy(copy, data, total_len);
                    converted = NULL;
                    unsigned long lower_bound = (unsigned long)total_len;
                    g_x11_last_error = 0;
                    XErrorHandler prev = XSetErrorHandler(bpn_x11_nonfatal_error_handler);
                    if (req->requestor != w->win) {
                        XSelectInput(w->dpy, req->requestor, PropertyChangeMask);
                    }
                    XChangeProperty(w->dpy, req->requestor, prop, w->atom_incr, 32, PropModeReplace,
                                    (const unsigned char *)&lower_bound, 1);
                    XSync(w->dpy, False);
                    if (g_x11_last_error == 0) {
                        resp.xselection.property = prop;
                        XSendEvent(w->dpy, req->requestor, False, 0, &resp);
                        XSync(w->dpy, False);
                    }
                    (void)XSetErrorHandler(prev);
                    if (g_x11_last_error == 0) {
                        BpnX11IncrSend *s = &w->x11_incr_sends[slot];
                        s->active = 1;
                        s->requestor = req->requestor;
                        s->property = prop;
                        s->target = req->target;
                        s->data = copy;
                        s->len = total_len;
                        s->offset = 0u;
                        s->chunk_size = chunk_limit;
                        clock_gettime(CLOCK_MONOTONIC, &s->last_activity);
                    } else {
                        free(copy);
                    }
                    return;
                }
            } else {
                g_x11_last_error = 0;
                XErrorHandler prev = XSetErrorHandler(bpn_x11_nonfatal_error_handler);
                XChangeProperty(w->dpy, req->requestor, prop, req->target, 8, PropModeReplace,
                                data, (int)total_len);
                XSync(w->dpy, False);
                if (g_x11_last_error == 0) {
                    resp.xselection.property = prop;
                    XSendEvent(w->dpy, req->requestor, False, 0, &resp);
                    XSync(w->dpy, False);
                }
                (void)XSetErrorHandler(prev);
                free(converted);
                return;
            }
            free(converted);
        }
    }

send_reject:
    g_x11_last_error = 0;
    XErrorHandler prev = XSetErrorHandler(bpn_x11_nonfatal_error_handler);
    XSendEvent(w->dpy, req->requestor, False, 0, &resp);
    XSync(w->dpy, False);
    (void)XSetErrorHandler(prev);
}

static int bpn_x11_append_prop_bytes(Atom actual_type, const unsigned char *prop_data, size_t nitems) {
    if (nitems == 0u || !prop_data) return 1;
    if (actual_type == XA_STRING) {
        return bpn_buf_append_latin1_as_utf8(&g_clip_read_buf, &g_clip_read_len, &g_clip_read_cap,
                                             prop_data, nitems, BPN_MAX_CLIPBOARD_BYTES);
    }
    return bpn_buf_append(&g_clip_read_buf, &g_clip_read_len, &g_clip_read_cap,
                          prop_data, nitems, BPN_MAX_CLIPBOARD_BYTES);
}

/* Returns 1 on complete success, 0 if target is unsupported, -1 on transfer error/timeout. */
static int bpn_x11_read_selection(BpnWindow *w, Atom target) {
    if (!w || !w->dpy || !w->win) return -1;
    XDeleteProperty(w->dpy, w->win, w->atom_prop);
    XConvertSelection(w->dpy, w->atom_clipboard, target, w->atom_prop, w->win, CurrentTime);
    XFlush(w->dpy);

    int xfd = ConnectionNumber(w->dpy);
    struct timespec start_ts;
    clock_gettime(CLOCK_MONOTONIC, &start_ts);

    for (;;) {
        XEvent ev;
        if (XCheckTypedWindowEvent(w->dpy, w->win, SelectionRequest, &ev)) {
            bpn_x11_handle_selection_request(w, &ev.xselectionrequest);
            continue;
        }
        if (XCheckTypedWindowEvent(w->dpy, w->win, SelectionNotify, &ev)) {
            if (ev.xselection.property == None) return 0;
            g_clip_read_len = 0u;
            unsigned long offset = 0ul;
            int is_incr = 0;
            int read_ok = 1;
            for (;;) {
                Atom actual_type = None;
                int actual_fmt = 0;
                unsigned long nitems = 0ul;
                unsigned long bytes_after = 0ul;
                unsigned char *prop_data = NULL;
                int st = XGetWindowProperty(w->dpy, w->win, w->atom_prop, (long)offset, 65536l,
                                            False, AnyPropertyType, &actual_type, &actual_fmt,
                                            &nitems, &bytes_after, &prop_data);
                if (st != Success) {
                    if (prop_data) XFree(prop_data);
                    read_ok = 0;
                    break;
                }
                if (actual_type == w->atom_incr) {
                    is_incr = 1;
                    if (prop_data) XFree(prop_data);
                    break;
                }
                if (actual_fmt == 8 && nitems > 0ul && prop_data) {
                    if (!bpn_x11_append_prop_bytes(actual_type, prop_data, (size_t)nitems)) {
                        XFree(prop_data);
                        read_ok = 0;
                        break;
                    }
                    offset += (nitems + 3ul) / 4ul;
                }
                if (prop_data) XFree(prop_data);
                if (bytes_after == 0ul) break;
            }
            if (!read_ok) {
                XDeleteProperty(w->dpy, w->win, w->atom_prop);
                XFlush(w->dpy);
                g_clip_read_len = 0u;
                return -1;
            }
            if (!is_incr) {
                XDeleteProperty(w->dpy, w->win, w->atom_prop);
                XFlush(w->dpy);
                return 1;
            }

            /* Drain stale PropertyNotify events from before we acknowledge INCR by deleting the property. */
            while (XCheckTypedWindowEvent(w->dpy, w->win, PropertyNotify, &ev)) {
                if (ev.xproperty.atom != w->atom_prop) {
                    bpn_x11_handle_property_delete(w, &ev.xproperty);
                }
            }
            XDeleteProperty(w->dpy, w->win, w->atom_prop);
            XFlush(w->dpy);

            /* INCR transfer: read chunks on PropertyNotify, restarting the idle timer on every chunk. */
            struct timespec incr_start_ts, last_chunk_ts;
            clock_gettime(CLOCK_MONOTONIC, &incr_start_ts);
            last_chunk_ts = incr_start_ts;
            for (;;) {
                if (XCheckTypedWindowEvent(w->dpy, w->win, SelectionRequest, &ev)) {
                    bpn_x11_handle_selection_request(w, &ev.xselectionrequest);
                    continue;
                }
                if (XCheckTypedWindowEvent(w->dpy, w->win, PropertyNotify, &ev)) {
                    if (ev.xproperty.atom == w->atom_prop && ev.xproperty.state == PropertyNewValue) {
                        unsigned long chunk_off = 0ul;
                        int chunk_ok = 1;
                        int got_eof = 0;
                        int missing_prop = 0;
                        for (;;) {
                            Atom actual_type = None;
                            int actual_fmt = 0;
                            unsigned long nitems = 0ul, bytes_after = 0ul;
                            unsigned char *prop_data = NULL;
                            int st = XGetWindowProperty(w->dpy, w->win, w->atom_prop, (long)chunk_off, 65536l,
                                                        False, AnyPropertyType, &actual_type, &actual_fmt,
                                                        &nitems, &bytes_after, &prop_data);
                            if (st != Success) {
                                if (prop_data) XFree(prop_data);
                                chunk_ok = 0;
                                break;
                            }
                            if (actual_type == None) {
                                if (prop_data) XFree(prop_data);
                                if (chunk_off == 0ul) missing_prop = 1;
                                break;
                            }
                            if (chunk_off == 0ul && nitems == 0ul && bytes_after == 0ul) {
                                if (prop_data) XFree(prop_data);
                                got_eof = 1;
                                break;
                            }
                            if (actual_fmt == 8 && nitems > 0ul && prop_data) {
                                if (!bpn_x11_append_prop_bytes(actual_type, prop_data, (size_t)nitems)) {
                                    XFree(prop_data);
                                    chunk_ok = 0;
                                    break;
                                }
                                chunk_off += (nitems + 3ul) / 4ul;
                            }
                            if (prop_data) XFree(prop_data);
                            if (bytes_after == 0ul) break;
                        }
                        if (missing_prop) {
                            continue;
                        }
                        XDeleteProperty(w->dpy, w->win, w->atom_prop);
                        XFlush(w->dpy);
                        if (!chunk_ok) {
                            g_clip_read_len = 0u;
                            return -1;
                        }
                        if (got_eof) {
                            return 1;
                        }
                        clock_gettime(CLOCK_MONOTONIC, &last_chunk_ts);
                        continue;
                    }
                }
                struct timespec now_ts;
                clock_gettime(CLOCK_MONOTONIC, &now_ts);
                long idle_ms = bpn_elapsed_ms(last_chunk_ts, now_ts);
                long total_ms = bpn_elapsed_ms(incr_start_ts, now_ts);
                if (idle_ms >= BPN_CLIP_READ_IDLE_MS || total_ms >= BPN_CLIP_READ_TOTAL_MS) {
                    XDeleteProperty(w->dpy, w->win, w->atom_prop);
                    XFlush(w->dpy);
                    g_clip_read_len = 0u;
                    return -1;
                }
                long wait_idle = BPN_CLIP_READ_IDLE_MS - idle_ms;
                long wait_total = BPN_CLIP_READ_TOTAL_MS - total_ms;
                int wait_ms = (int)(wait_idle < wait_total ? wait_idle : wait_total);
                if (wait_ms < 1) wait_ms = 1;
                struct pollfd pfd = { xfd, POLLIN, 0 };
                int pr = poll(&pfd, 1, wait_ms);
                if (pr < 0 && errno != EINTR) {
                    XDeleteProperty(w->dpy, w->win, w->atom_prop);
                    XFlush(w->dpy);
                    g_clip_read_len = 0u;
                    return -1;
                }
                if (pr > 0) (void)XPending(w->dpy);
            }
        }
        struct timespec now_ts;
        clock_gettime(CLOCK_MONOTONIC, &now_ts);
        long elapsed_ms = bpn_elapsed_ms(start_ts, now_ts);
        if (elapsed_ms >= 150l) {
            g_clip_read_len = 0u;
            return -1;
        }
        struct pollfd pfd = { xfd, POLLIN, 0 };
        int pr = poll(&pfd, 1, (int)(150l - elapsed_ms));
        if (pr < 0 && errno != EINTR) {
            g_clip_read_len = 0u;
            return -1;
        }
        if (pr > 0) (void)XPending(w->dpy);
    }
}

static int bpn_wl_read_selection(BpnWindow *w) {
    if (!w || !w->wl_selection_offer || !w->wl_display || !w->wl.proxy_marshal) return 0;
    const char *mime = w->wl_selection_has_utf8 ? "text/plain;charset=utf-8" :
                       (w->wl_selection_has_plain ? "text/plain" : NULL);
    if (!mime) return 0;
    int fds[2];
    if (pipe(fds) != 0) return 0;
    int flags = fcntl(fds[0], F_GETFL, 0);
    if (flags >= 0) (void)fcntl(fds[0], F_SETFL, flags | O_NONBLOCK);

    w->wl.proxy_marshal(w->wl_selection_offer, 1u, mime, fds[1]); /* wl_data_offer::receive */
    close(fds[1]);
    if (w->wl.display_flush) w->wl.display_flush(w->wl_display);

    g_clip_read_len = 0u;
    struct timespec start_ts, last_chunk_ts;
    clock_gettime(CLOCK_MONOTONIC, &start_ts);
    last_chunk_ts = start_ts;
    uint8_t chunk[4096];
    int ok = 0;
    for (;;) {
        ssize_t n = read(fds[0], chunk, sizeof(chunk));
        if (n > 0) {
            if (!bpn_buf_append(&g_clip_read_buf, &g_clip_read_len, &g_clip_read_cap,
                                chunk, (size_t)n, BPN_MAX_CLIPBOARD_BYTES)) {
                ok = 0;
                break;
            }
            clock_gettime(CLOCK_MONOTONIC, &last_chunk_ts);
            continue;
        }
        if (n == 0) {
            ok = 1;
            break;
        }
        if (errno == EINTR) continue;
        if (errno != EAGAIN && errno != EWOULDBLOCK) {
            ok = 0;
            break;
        }
        struct timespec now_ts;
        clock_gettime(CLOCK_MONOTONIC, &now_ts);
        long idle_ms = bpn_elapsed_ms(last_chunk_ts, now_ts);
        long total_ms = bpn_elapsed_ms(start_ts, now_ts);
        if (idle_ms >= BPN_CLIP_READ_IDLE_MS || total_ms >= BPN_CLIP_READ_TOTAL_MS) {
            ok = 0;
            break;
        }
        long wait_idle = BPN_CLIP_READ_IDLE_MS - idle_ms;
        long wait_total = BPN_CLIP_READ_TOTAL_MS - total_ms;
        int wait_ms = (int)(wait_idle < wait_total ? wait_idle : wait_total);
        if (wait_ms < 1) wait_ms = 1;
        struct pollfd pfd = { fds[0], POLLIN, 0 };
        int pr = poll(&pfd, 1, wait_ms);
        if (pr < 0) {
            if (errno == EINTR) continue;
            ok = 0;
            break;
        }
        if (pr == 0) {
            ok = 0;
            break;
        }
        if ((pfd.revents & (POLLERR | POLLNVAL)) && !(pfd.revents & POLLIN)) {
            ok = 0;
            break;
        }
    }
    close(fds[0]);
    if (!ok) {
        g_clip_read_len = 0u;
        return 0;
    }
    return 1;
}

static void bpn_x11_xim_destroy_cb(XIM xim, XPointer client_data, XPointer call_data) {
    (void)xim; (void)call_data;
    BpnWindow *w = (BpnWindow *)client_data;
    if (w) {
        w->xic = NULL;
        w->xim = NULL;
        w->x11_xim_is_local = 0u;
        w->x11_xim_has_retry_ts = 0u;
        w->x11_text_session_gen++;
    }
}

static int bpn_x11_modifiers_use_local_im(const char *mods) {
    if (!mods || mods[0] == '\0') return 1;
    const char *im = strstr(mods, "@im=");
    if (!im) return 1;
    im += 4;
    if (im[0] == '\0' || im[0] == '@') return 1;
    if (strncmp(im, "none", 4) == 0 && (im[4] == '\0' || im[4] == '@')) return 1;
    if (strncmp(im, "local", 5) == 0 && (im[5] == '\0' || im[5] == '@')) return 1;
    return 0;
}

static Bool bpn_x11_xic_destroy_cb(XIC xic, XPointer client_data, XPointer call_data) {
    (void)xic; (void)call_data;
    BpnWindow *w = (BpnWindow *)client_data;
    if (w) {
        w->xic = NULL;
        w->x11_xim_has_retry_ts = 0u;
    }
    return True;
}

static void bpn_x11_attach_im_callbacks(BpnWindow *w, XIM im, XIC ic) {
    if (im) {
        XIMCallback im_cb;
        im_cb.client_data = (XPointer)w;
        im_cb.callback = bpn_x11_xim_destroy_cb;
        (void)XSetIMValues(im, XNDestroyCallback, &im_cb, NULL);
    }
    if (ic) {
        XICCallback ic_cb;
        ic_cb.client_data = (XPointer)w;
        ic_cb.callback = bpn_x11_xic_destroy_cb;
        (void)XSetICValues(ic, XNDestroyCallback, &ic_cb, NULL);
    }
}

static void bpn_x11_push_filtered_key(BpnWindow *w, uint8_t is_release, unsigned int keycode, Time ev_time) {
    if (!w || keycode == 0u || ev_time == 0) return;
    int slot = -1;
    uint32_t oldest_idx = 0u;
    uint64_t oldest_seq = UINT64_MAX;
    for (uint32_t i = 0u; i < w->x11_filtered_cap; ++i) {
        if (!w->x11_filtered_keys[i].active) {
            slot = (int)i;
            break;
        }
        if (w->x11_filtered_keys[i].seq < oldest_seq) {
            oldest_seq = w->x11_filtered_keys[i].seq;
            oldest_idx = i;
        }
    }
    if (slot < 0 && w->x11_filtered_cap < BPN_X11_FILTERED_MAX_CAP) {
        uint32_t new_cap = (w->x11_filtered_cap == 0u) ? BPN_X11_FILTERED_INIT_CAP : (w->x11_filtered_cap * 2u);
        if (new_cap > BPN_X11_FILTERED_MAX_CAP) new_cap = BPN_X11_FILTERED_MAX_CAP;
        BpnX11FilteredKey *nb = (BpnX11FilteredKey *)realloc(
            w->x11_filtered_keys, (size_t)new_cap * sizeof(BpnX11FilteredKey));
        if (nb) {
            memset(nb + w->x11_filtered_cap, 0,
                   (size_t)(new_cap - w->x11_filtered_cap) * sizeof(BpnX11FilteredKey));
            slot = (int)w->x11_filtered_cap;
            w->x11_filtered_keys = nb;
            w->x11_filtered_cap = new_cap;
        }
    }
    if (slot < 0 && w->x11_filtered_cap == 0u) return;
    uint32_t dst = (slot >= 0) ? (uint32_t)slot : oldest_idx;
    w->x11_filtered_keys[dst].active = 1u;
    w->x11_filtered_keys[dst].is_release = is_release;
    w->x11_filtered_keys[dst].keycode = keycode;
    w->x11_filtered_keys[dst].time = ev_time;
    w->x11_filtered_keys[dst].session_gen = w->x11_text_session_gen;
    w->x11_filtered_keys[dst].seq = ++w->x11_filtered_seq;
}

static int bpn_x11_consume_filtered_key(BpnWindow *w, uint8_t is_release, unsigned int keycode, Time ev_time, uint64_t *out_gen) {
    if (!w || !w->x11_filtered_keys || keycode == 0u || ev_time == 0) return 0;
    int best = -1;
    uint64_t best_seq = UINT64_MAX;
    for (uint32_t i = 0u; i < w->x11_filtered_cap; ++i) {
        BpnX11FilteredKey *e = &w->x11_filtered_keys[i];
        if (e->active && e->is_release == is_release && e->keycode == keycode && e->time == ev_time) {
            if (e->seq < best_seq) {
                best_seq = e->seq;
                best = (int)i;
            }
        }
    }
    if (best < 0) return 0;
    if (out_gen) *out_gen = w->x11_filtered_keys[best].session_gen;
    w->x11_filtered_keys[best].active = 0u;
    return 1;
}

static void bpn_x11_ensure_xic(BpnWindow *w) {
    if (!w || w->backend_kind != BPN_BACKEND_X11 || !w->dpy || !w->win) return;
    static int x11_locale_init = 0;
    if (!x11_locale_init) {
        x11_locale_init = 1;
        const char *cur_ctype = setlocale(LC_CTYPE, NULL);
        if (!cur_ctype || strcmp(cur_ctype, "C") == 0 || strcmp(cur_ctype, "POSIX") == 0) {
            (void)setlocale(LC_CTYPE, "");
        }
        if (XSupportsLocale() && XSetLocaleModifiers(NULL) == NULL) {
            (void)XSetLocaleModifiers("");
        }
    }
    if (!w->xim) {
        w->x11_xim_is_local = 0u;
        w->xim = XOpenIM(w->dpy, NULL, NULL, NULL);
        if (w->xim) {
            w->x11_xim_is_local = bpn_x11_modifiers_use_local_im(XSetLocaleModifiers(NULL)) ? 1u : 0u;
            bpn_x11_attach_im_callbacks(w, w->xim, NULL);
        } else {
            clock_gettime(CLOCK_MONOTONIC, &w->x11_xim_last_retry_ts);
            w->x11_xim_has_retry_ts = 1u;
        }
    }
    if (w->xim && !w->xic) {
        w->xic = XCreateIC(w->xim,
            XNInputStyle, XIMPreeditNothing | XIMStatusNothing,
            XNClientWindow, w->win,
            XNFocusWindow, w->win,
            NULL);
        if (w->xic) {
            bpn_x11_attach_im_callbacks(w, NULL, w->xic);
        } else {
            clock_gettime(CLOCK_MONOTONIC, &w->x11_xim_last_retry_ts);
            w->x11_xim_has_retry_ts = 1u;
        }
    }
}

static void bpn_x11_close_xim(BpnWindow *w) {
    if (!w) return;
    if (w->xic) {
        char *rem = Xutf8ResetIC(w->xic);
        if (rem) XFree(rem);
        XUnsetICFocus(w->xic);
        XDestroyIC(w->xic);
        w->xic = NULL;
    }
    if (w->xim) {
        XCloseIM(w->xim);
        w->xim = NULL;
    }
    w->x11_xim_is_local = 0u;
    w->x11_xim_has_retry_ts = 0u;
}

static void bpn_x11_maybe_reopen_xic(BpnWindow *w) {
    if (!w || w->backend_kind != BPN_BACKEND_X11 || !w->text_input_enabled || !w->focused || w->xic) return;
    struct timespec now_ts;
    clock_gettime(CLOCK_MONOTONIC, &now_ts);
    if (w->x11_xim_has_retry_ts && bpn_elapsed_ms(w->x11_xim_last_retry_ts, now_ts) < 500l) {
        return;
    }
    w->x11_xim_last_retry_ts = now_ts;
    w->x11_xim_has_retry_ts = 1u;
    bpn_x11_ensure_xic(w);
    if (w->xic) {
        w->x11_xim_has_retry_ts = 0u;
        XSetICFocus(w->xic);
    }
}

static void bpn_x11_set_focused(BpnWindow *w, int focused) {
    if (!w) return;
    if (focused) {
        if (w->focused) return;
        w->focused = 1u;
        bpn_linux_set_active_if_registered(w);
        if (w->text_input_enabled) {
            if (!w->xic) bpn_x11_ensure_xic(w);
            if (w->xic) XSetICFocus(w->xic);
        }
        if (w->wants_cursor_grab && !w->cursor_grabbed) {
            (void)bpn_x11_try_grab_pointer(w);
        }
    } else {
        if (w->focused) {
            w->focused = 0u;
            w->x11_text_session_gen++;
        }
        bpn_x11_close_xim(w);
        w->ime_preedit_len = 0u;
        bpn_clear_all_held_on_blur(w);
        if (w->cursor_grabbed) {
            XUngrabPointer(w->dpy, CurrentTime);
            w->cursor_grabbed = 0u;
            w->warp_pending = 0u;
            w->has_last_raw = 0u;
        }
    }
}

#endif

#ifdef _WIN32

static void bpn_win32_clear_dead_key(BpnWindow *w) {
    if (!w) return;
    BYTE empty_state[256];
    WCHAR dummy[4];
    memset(empty_state, 0, sizeof(empty_state));
    (void)ToUnicodeEx(VK_SPACE, MapVirtualKeyW(VK_SPACE, MAPVK_VK_TO_VSC),
                      empty_state, dummy, 4, 0, GetKeyboardLayout(0));
    w->win32_dead_key_pending = 0u;
}

static void bpn_win32_cancel_ime(BpnWindow *w, int owned_focus) {
    if (!w) return;
    if (w->ime_ctx) {
        ImmNotifyIME(w->ime_ctx, NI_COMPOSITIONSTR, CPS_CANCEL, 0);
    } else if (w->hwnd && (owned_focus || GetFocus() == w->hwnd)) {
        HIMC himc = ImmGetContext(w->hwnd);
        if (himc) {
            ImmNotifyIME(himc, NI_COMPOSITIONSTR, CPS_CANCEL, 0);
            ImmReleaseContext(w->hwnd, himc);
        }
    }
    w->ime_preedit_len = 0u;
    w->high_surrogate = 0;
}

static void bpn_win32_read_ime_string(BpnWindow *w, HWND hwnd, DWORD index, int is_commit) {
    if (!w || !w->text_input_enabled || !w->focused) return;
    HIMC himc = ImmGetContext(hwnd);
    if (!himc) return;
    LONG bytes = ImmGetCompositionStringW(himc, index, NULL, 0);
    if (bytes > 0 && (size_t)bytes <= BPN_MAX_TEXT_BYTES) {
        wchar_t *wbuf = (wchar_t *)malloc((size_t)bytes);
        if (wbuf) {
            LONG got = ImmGetCompositionStringW(himc, index, wbuf, (DWORD)bytes);
            if (got > 0) {
                int wchars = (int)(got / (LONG)sizeof(wchar_t));
                if (wchars > 0) {
                    int need = WideCharToMultiByte(CP_UTF8, 0, wbuf, wchars, NULL, 0, NULL, NULL);
                    if (need > 0) {
                        char *utf8 = (char *)malloc((size_t)need);
                        if (utf8) {
                            int n = WideCharToMultiByte(CP_UTF8, 0, wbuf, wchars, utf8, need, NULL, NULL);
                            if (n > 0) {
                                if (is_commit) bpn_ime_append_commit(w, (const uint8_t *)utf8, (size_t)n);
                                else bpn_ime_set_preedit(w, (const uint8_t *)utf8, (size_t)n);
                            }
                            free(utf8);
                        }
                    }
                }
            }
            free(wbuf);
        }
    } else if (!is_commit) {
        w->ime_preedit_len = 0u;
    }
    ImmReleaseContext(hwnd, himc);
}

static void bpn_win32_enable_dpi(void) {
    static int done = 0;
    if (done) return;
    done = 1;
    HMODULE u32 = GetModuleHandleA("user32.dll");
    if (!u32) return;
    typedef BOOL (WINAPI *SetDpiCtxFn)(HANDLE);
    SetDpiCtxFn set_ctx = (SetDpiCtxFn)GetProcAddress(u32, "SetProcessDpiAwarenessContext");
    if (set_ctx) {
        set_ctx((HANDLE)(intptr_t)-4);
    } else {
        typedef BOOL (WINAPI *SetDpiAwareFn)(void);
        SetDpiAwareFn set_aware = (SetDpiAwareFn)GetProcAddress(u32, "SetProcessDPIAware");
        if (set_aware) set_aware();
    }
}

static float bpn_win32_window_scale(HWND hwnd) {
    HMODULE u32 = GetModuleHandleA("user32.dll");
    if (u32 && hwnd) {
        typedef UINT (WINAPI *GetDpiFn)(HWND);
        GetDpiFn get_dpi = (GetDpiFn)GetProcAddress(u32, "GetDpiForWindow");
        if (get_dpi) {
            UINT dpi = get_dpi(hwnd);
            if (dpi >= 96u) return (float)dpi / 96.0f;
        }
    }
    return 1.0f;
}

static void bpn_win32_sync_cursor(BpnWindow *w) {
    if (!w) return;
    int should_hide = (w->cursor_grabbed || !w->cursor_visible) ? 1 : 0;
    if (should_hide && !w->cursor_hidden_by_us) {
        ShowCursor(FALSE);
        w->cursor_hidden_by_us = 1;
    } else if (!should_hide && w->cursor_hidden_by_us) {
        ShowCursor(TRUE);
        w->cursor_hidden_by_us = 0;
    }
}

static void bpn_win32_apply_cursor_grab(BpnWindow *w) {
    if (!w || !w->hwnd || !w->wants_cursor_grab || !w->focused) return;
    RECT cr;
    if (!GetClientRect(w->hwnd, &cr)) return;
    if (cr.right <= cr.left || cr.bottom <= cr.top) return;
    POINT tl = { cr.left, cr.top };
    POINT br = { cr.right, cr.bottom };
    ClientToScreen(w->hwnd, &tl);
    ClientToScreen(w->hwnd, &br);
    RECT clip = { tl.x, tl.y, br.x, br.y };
    if (!ClipCursor(&clip)) return;
    int was_grabbed = (w->cursor_grabbed != 0u);
    w->cursor_grabbed = 1u;
    bpn_win32_sync_cursor(w);
    if (!was_grabbed) {
        w->has_last_raw = 0u;
        POINT center = { (tl.x + br.x) / 2, (tl.y + br.y) / 2 };
        SetCursorPos(center.x, center.y);
        w->ignore_next_warp = 1u;
    }
}

static void bpn_win32_release_cursor_grab(BpnWindow *w) {
    if (!w) return;
    if (w->cursor_grabbed) {
        ClipCursor(NULL);
        w->cursor_grabbed = 0u;
    }
    bpn_win32_sync_cursor(w);
    w->ignore_next_warp = 0u;
    w->has_last_raw = 0u;
}

static uint64_t map_win32_vk(WPARAM vk) {
    switch (vk) {
        case 'W': return BPN_BIT_W;
        case 'S': return BPN_BIT_S;
        case 'A': return BPN_BIT_A;
        case 'D': return BPN_BIT_D;
        case VK_UP: return BPN_BIT_UP;
        case VK_DOWN: return BPN_BIT_DOWN;
        case VK_LEFT: return BPN_BIT_LEFT;
        case VK_RIGHT: return BPN_BIT_RIGHT;
        case VK_SPACE: return BPN_BIT_SPACE;
        case VK_RETURN: return BPN_BIT_ENTER;
        case VK_ESCAPE: return BPN_BIT_ESC;
        case VK_TAB: return BPN_BIT_TAB;
        case 'J': case 'F': return BPN_BIT_J;
        case 'K': return BPN_BIT_K;
        case 'E': return BPN_BIT_E;
        case 'P': return BPN_BIT_P;
        case 'C': return BPN_BIT_C;
        case 'B': return BPN_BIT_B;
        case 'G': return BPN_BIT_G;
        case 'M': return BPN_BIT_M;
        case '1': return BPN_BIT_1;
        case '2': return BPN_BIT_2;
        case '3': return BPN_BIT_3;
        case '4': return BPN_BIT_4;
        case '5': return BPN_BIT_5;
        case 'Q': return BPN_BIT_Q;
        case 'R': return BPN_BIT_R;
        case VK_SHIFT: case VK_LSHIFT: case VK_RSHIFT: return BPN_BIT_LSHIFT;
        case VK_CONTROL: case VK_LCONTROL: case VK_RCONTROL: return BPN_BIT_LCTRL;
        default: return 0ULL;
    }
}

static uint8_t map_win32_vk_hid(WPARAM vk, LPARAM lp) {
    if (vk >= 'A' && vk <= 'Z') return (uint8_t)(4 + (vk - 'A'));
    if (vk >= '1' && vk <= '9') return (uint8_t)(30 + (vk - '1'));
    if (vk == '0') return 39u;
    if (vk >= VK_F1 && vk <= VK_F12) return (uint8_t)(58 + (vk - VK_F1));
    int ext = (int)((lp >> 24) & 1);
    switch (vk) {
        case VK_RETURN: return ext ? 88u : 40u;
        case VK_ESCAPE: return 41u;
        case VK_BACK: return 42u;
        case VK_TAB: return 43u;
        case VK_SPACE: return 44u;
        case VK_OEM_MINUS: return 45u;
        case VK_OEM_PLUS: return 46u;
        case VK_OEM_4: return 47u;
        case VK_OEM_6: return 48u;
        case VK_OEM_5: return 49u;
        case VK_OEM_1: return 51u;
        case VK_OEM_7: return 52u;
        case VK_OEM_3: return 53u;
        case VK_OEM_COMMA: return 54u;
        case VK_OEM_PERIOD: return 55u;
        case VK_OEM_2: return 56u;
        case VK_CAPITAL: return 57u;
        case VK_INSERT: return 73u;
        case VK_HOME: return 74u;
        case VK_PRIOR: return 75u;
        case VK_DELETE: return 76u;
        case VK_END: return 77u;
        case VK_NEXT: return 78u;
        case VK_RIGHT: return 79u;
        case VK_LEFT: return 80u;
        case VK_DOWN: return 81u;
        case VK_UP: return 82u;
        case VK_CONTROL: return ext ? 228u : 224u;
        case VK_LCONTROL: return 224u;
        case VK_RCONTROL: return 228u;
        case VK_SHIFT: return (((lp >> 16) & 0xFF) == 0x36) ? 229u : 225u;
        case VK_LSHIFT: return 225u;
        case VK_RSHIFT: return 229u;
        case VK_MENU: return ext ? 230u : 226u;
        case VK_LMENU: return 226u;
        case VK_RMENU: return 230u;
        case VK_LWIN: return 227u;
        case VK_RWIN: return 231u;
        default: return 0u;
    }
}

static WPARAM bpn_win32_resolve_vk(BpnWindow *w, WPARAM wp, LPARAM lp, UINT *out_sc_idx) {
    UINT sc = (UINT)((lp >> 16) & 0xFFu);
    UINT ext = (UINT)((lp >> 24) & 1u);
    if (out_sc_idx) *out_sc_idx = (ext << 8) | sc;
    if (wp != VK_PROCESSKEY) return wp;
    if (w && w->ime_resolved_vk != 0u) return (WPARAM)w->ime_resolved_vk;
    if (sc != 0u) {
        UINT sc_ex = (ext ? 0xE000u : 0u) | sc;
        UINT mapped = MapVirtualKeyW(sc_ex, MAPVK_VSC_TO_VK_EX);
        if (mapped != 0u) return (WPARAM)mapped;
    }
    return wp;
}

static LRESULT CALLBACK bpn_win32_wndproc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)GetWindowLongPtrW(hwnd, GWLP_USERDATA);
    if (!w) {
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
    switch (msg) {
        case WM_CLOSE:
            w->should_close = 1u;
            return 0;
        case WM_DESTROY:
            w->should_close = 1u;
            return 0;
        case WM_SETFOCUS:
            w->focused = 1u;
            if (w->wants_cursor_grab) {
                bpn_win32_apply_cursor_grab(w);
            }
            return 0;
        case WM_KILLFOCUS: {
            int was_focused = (w->focused != 0u);
            int had_ime_or_dead = (w->text_input_enabled != 0u || w->win32_dead_key_pending != 0u);
            w->focused = 0u;
            memset(w->win32_scancode_keys, 0, sizeof(w->win32_scancode_keys));
            bpn_win32_cancel_ime(w, was_focused);
            if (was_focused && had_ime_or_dead) {
                bpn_win32_clear_dead_key(w);
            } else {
                w->win32_dead_key_pending = 0u;
            }
            bpn_clear_all_held_on_blur(w);
            if (GetCapture() == hwnd) {
                ReleaseCapture();
            }
            bpn_win32_release_cursor_grab(w);
            return 0;
        }
        case WM_SYSCOMMAND:
            if ((wp & 0xFFF0u) == SC_KEYMENU && lp != (LPARAM)' ') {
                return 0;
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        case WM_CAPTURECHANGED:
            if ((HWND)lp != hwnd) {
                w->mouse_released |= w->mouse_buttons;
                w->mouse_buttons = 0u;
            }
            return 0;
        case WM_IME_STARTCOMPOSITION:
            w->ime_preedit_len = 0u;
            if (!w->text_input_enabled || !w->focused) return 0;
            return DefWindowProcW(hwnd, msg, wp, lp);
        case WM_IME_COMPOSITION:
            if (!w->text_input_enabled || !w->focused) {
                w->ime_preedit_len = 0u;
                return 0;
            }
            if (lp == 0) {
                w->ime_preedit_len = 0u;
            }
            if (lp & GCS_RESULTSTR) {
                bpn_win32_read_ime_string(w, hwnd, GCS_RESULTSTR, 1);
                w->ime_preedit_len = 0u;
            }
            if (lp & GCS_COMPSTR) {
                bpn_win32_read_ime_string(w, hwnd, GCS_COMPSTR, 0);
            }
            if (lp & GCS_RESULTSTR) {
                return 0;
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        case WM_IME_ENDCOMPOSITION:
            w->ime_preedit_len = 0u;
            if (!w->text_input_enabled || !w->focused) return 0;
            return DefWindowProcW(hwnd, msg, wp, lp);
#ifdef WM_TOUCH
        case WM_TOUCH: {
            UINT count = LOWORD(wp);
            if (count > BPN_MAX_TOUCHES) count = BPN_MAX_TOUCHES;
            HMODULE u32 = GetModuleHandleA("user32.dll");
            if (u32 && count > 0u) {
                typedef BOOL (WINAPI *GetTouchInfoFn)(HTOUCHINPUT, UINT, PTOUCHINPUT, int);
                typedef BOOL (WINAPI *CloseTouchFn)(HTOUCHINPUT);
                GetTouchInfoFn get_info = (GetTouchInfoFn)(void *)GetProcAddress(u32, "GetTouchInputInfo");
                CloseTouchFn close_touch = (CloseTouchFn)(void *)GetProcAddress(u32, "CloseTouchInputHandle");
                if (get_info && close_touch) {
                    TOUCHINPUT pts[BPN_MAX_TOUCHES];
                    if (get_info((HTOUCHINPUT)lp, count, pts, (int)sizeof(TOUCHINPUT))) {
                        for (UINT i = 0; i < count; ++i) {
                            POINT pt;
                            pt.x = pts[i].x / 100;
                            pt.y = pts[i].y / 100;
                            ScreenToClient(hwnd, &pt);
                            uint32_t phase = 1u;
                            if (pts[i].dwFlags & TOUCHEVENTF_DOWN) phase = 0u;
                            else if (pts[i].dwFlags & TOUCHEVENTF_UP) phase = 2u;
                            bpn_touch_upsert(w, (uint64_t)pts[i].dwID + 1ULL, (float)pt.x, (float)pt.y, 1.0f, phase);
                        }
                        close_touch((HTOUCHINPUT)lp);
                        return 0;
                    }
                }
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        }
#endif
        case WM_SIZE: {
            uint32_t nw = (uint32_t)(lp & 0xFFFFu);
            uint32_t nh = (uint32_t)((lp >> 16) & 0xFFFFu);
            w->scale_factor = bpn_win32_window_scale(hwnd);
            if (nw > 0u && nh > 0u && (nw != w->width || nh != w->height)) {
                w->width = nw;
                w->height = nh;
                w->resized = 1u;
            }
            if (w->cursor_grabbed && nw > 0u && nh > 0u) {
                bpn_win32_apply_cursor_grab(w);
            }
            return 0;
        }
        case WM_KEYDOWN: {
            UINT sc = (UINT)((lp >> 16) & 0xFFu);
            UINT sc_idx = (((UINT)((lp >> 24) & 1u)) << 8) | sc;
            uint64_t bit = 0ULL;
            uint8_t hid = 0u;
            if (sc != 0u && w->win32_scancode_keys[sc_idx].valid) {
                bit = w->win32_scancode_keys[sc_idx].bit;
                hid = w->win32_scancode_keys[sc_idx].hid;
            } else {
                WPARAM vk = bpn_win32_resolve_vk(w, wp, lp, &sc_idx);
                bit = map_win32_vk(vk);
                hid = map_win32_vk_hid(vk, lp);
                if (sc != 0u) {
                    w->win32_scancode_keys[sc_idx].bit = bit;
                    w->win32_scancode_keys[sc_idx].hid = hid;
                    w->win32_scancode_keys[sc_idx].valid = 1u;
                }
            }
            bpn_record_key_down(w, bit, hid);
            return 0;
        }
        case WM_SYSKEYDOWN: {
            UINT sc = (UINT)((lp >> 16) & 0xFFu);
            UINT sc_idx = (((UINT)((lp >> 24) & 1u)) << 8) | sc;
            uint64_t bit = 0ULL;
            uint8_t hid = 0u;
            if (sc != 0u && w->win32_scancode_keys[sc_idx].valid) {
                bit = w->win32_scancode_keys[sc_idx].bit;
                hid = w->win32_scancode_keys[sc_idx].hid;
            } else {
                WPARAM vk = bpn_win32_resolve_vk(w, wp, lp, &sc_idx);
                bit = map_win32_vk(vk);
                hid = map_win32_vk_hid(vk, lp);
                if (sc != 0u) {
                    w->win32_scancode_keys[sc_idx].bit = bit;
                    w->win32_scancode_keys[sc_idx].hid = hid;
                    w->win32_scancode_keys[sc_idx].valid = 1u;
                }
            }
            bpn_record_key_down(w, bit, hid);
            return DefWindowProcW(hwnd, msg, wp, lp);
        }
        case WM_KEYUP: {
            UINT sc_idx = 0u;
            WPARAM vk = bpn_win32_resolve_vk(w, wp, lp, &sc_idx);
            uint64_t bit = 0ULL;
            uint8_t hid = 0u;
            if ((sc_idx & 0xFFu) != 0u && w->win32_scancode_keys[sc_idx].valid) {
                bit = w->win32_scancode_keys[sc_idx].bit;
                hid = w->win32_scancode_keys[sc_idx].hid;
                w->win32_scancode_keys[sc_idx].valid = 0u;
            } else {
                bit = map_win32_vk(vk);
                hid = map_win32_vk_hid(vk, lp);
            }
            bpn_record_key_up(w, bit, hid);
            return 0;
        }
        case WM_SYSKEYUP: {
            UINT sc_idx = 0u;
            WPARAM vk = bpn_win32_resolve_vk(w, wp, lp, &sc_idx);
            uint64_t bit = 0ULL;
            uint8_t hid = 0u;
            if ((sc_idx & 0xFFu) != 0u && w->win32_scancode_keys[sc_idx].valid) {
                bit = w->win32_scancode_keys[sc_idx].bit;
                hid = w->win32_scancode_keys[sc_idx].hid;
                w->win32_scancode_keys[sc_idx].valid = 0u;
            } else {
                bit = map_win32_vk(vk);
                hid = map_win32_vk_hid(vk, lp);
            }
            bpn_record_key_up(w, bit, hid);
            return DefWindowProcW(hwnd, msg, wp, lp);
        }
        case WM_DEADCHAR:
        case WM_SYSDEADCHAR:
            if (!w->text_input_enabled || !w->focused) {
                w->win32_dead_key_pending = 0u;
                return 0;
            }
            w->win32_dead_key_pending = 1u;
            return 0;
        case WM_CHAR: {
            w->win32_dead_key_pending = 0u;
            if (!w->text_input_enabled || !w->focused) {
                w->high_surrogate = 0;
                return 0;
            }
            wchar_t ch = (wchar_t)wp;
            if (ch >= 0xD800u && ch <= 0xDBFFu) {
                w->high_surrogate = ch;
                return 0;
            }
            if (ch >= 0xDC00u && ch <= 0xDFFFu) {
                if (w->high_surrogate != 0) {
                    wchar_t pair[2] = { w->high_surrogate, ch };
                    w->high_surrogate = 0;
                    char utf8[8];
                    int n = WideCharToMultiByte(CP_UTF8, 0, pair, 2, utf8, (int)sizeof(utf8), NULL, NULL);
                    if (n > 0) bpn_text_append(w, (const uint8_t *)utf8, (size_t)n);
                }
                return 0;
            }
            w->high_surrogate = 0;
            if (ch >= 0x20u && ch != 0x7Fu) {
                char utf8[8];
                int n = WideCharToMultiByte(CP_UTF8, 0, &ch, 1, utf8, (int)sizeof(utf8), NULL, NULL);
                if (n > 0) bpn_text_append(w, (const uint8_t *)utf8, (size_t)n);
            }
            return 0;
        }
#ifdef WM_INPUT
        case WM_INPUT: {
            if (w->cursor_grabbed && w->raw_input_registered) {
                UINT sz = 0;
                if (GetRawInputData((HRAWINPUT)lp, RID_INPUT, NULL, &sz, sizeof(RAWINPUTHEADER)) == 0 &&
                    sz > 0 && sz <= 128) {
                    uint8_t raw_buf[128];
                    if (GetRawInputData((HRAWINPUT)lp, RID_INPUT, raw_buf, &sz, sizeof(RAWINPUTHEADER)) == sz) {
                        const RAWINPUT *ri = (const RAWINPUT *)raw_buf;
                        if (ri->header.dwType == RIM_TYPEMOUSE &&
                            !(ri->data.mouse.usFlags & MOUSE_MOVE_ABSOLUTE)) {
                            w->mouse_dx += (float)ri->data.mouse.lLastX;
                            w->mouse_dy += (float)ri->data.mouse.lLastY;
                        }
                    }
                }
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        }
#endif
        case WM_MOUSEMOVE: {
            int ix = (int)(short)(lp & 0xFFFFu);
            int iy = (int)(short)((lp >> 16) & 0xFFFFu);
            float rx = (float)ix;
            float ry = (float)iy;
            w->mouse_x = rx;
            w->mouse_y = ry;
            if (w->cursor_grabbed) {
                if (!w->raw_input_registered) {
                    float cx = (float)(w->width / 2u);
                    float cy = (float)(w->height / 2u);
                    if (w->ignore_next_warp && ix == (int)cx && iy == (int)cy) {
                        w->ignore_next_warp = 0u;
                    } else {
                        w->mouse_dx += rx - cx;
                        w->mouse_dy += ry - cy;
                        POINT pt;
                        pt.x = (LONG)cx;
                        pt.y = (LONG)cy;
                        ClientToScreen(hwnd, &pt);
                        SetCursorPos(pt.x, pt.y);
                        w->ignore_next_warp = 1u;
                    }
                }
            } else {
                if (w->has_last_raw) {
                    w->mouse_dx += rx - w->last_raw_x;
                    w->mouse_dy += ry - w->last_raw_y;
                }
                w->last_raw_x = rx;
                w->last_raw_y = ry;
                w->has_last_raw = 1u;
            }
            return 0;
        }
        case WM_LBUTTONDOWN:
            bpn_update_pointer_from_button(w, (float)(int)(short)(lp & 0xFFFFu), (float)(int)(short)((lp >> 16) & 0xFFFFu));
            if (w->mouse_buttons == 0u) SetCapture(hwnd);
            bpn_record_mouse_down(w, 1u);
            return 0;
        case WM_LBUTTONUP:
            bpn_update_pointer_from_button(w, (float)(int)(short)(lp & 0xFFFFu), (float)(int)(short)((lp >> 16) & 0xFFFFu));
            bpn_record_mouse_up(w, 1u);
            if (w->mouse_buttons == 0u && GetCapture() == hwnd) ReleaseCapture();
            return 0;
        case WM_RBUTTONDOWN:
            bpn_update_pointer_from_button(w, (float)(int)(short)(lp & 0xFFFFu), (float)(int)(short)((lp >> 16) & 0xFFFFu));
            if (w->mouse_buttons == 0u) SetCapture(hwnd);
            bpn_record_mouse_down(w, 2u);
            return 0;
        case WM_RBUTTONUP:
            bpn_update_pointer_from_button(w, (float)(int)(short)(lp & 0xFFFFu), (float)(int)(short)((lp >> 16) & 0xFFFFu));
            bpn_record_mouse_up(w, 2u);
            if (w->mouse_buttons == 0u && GetCapture() == hwnd) ReleaseCapture();
            return 0;
        case WM_MBUTTONDOWN:
            bpn_update_pointer_from_button(w, (float)(int)(short)(lp & 0xFFFFu), (float)(int)(short)((lp >> 16) & 0xFFFFu));
            if (w->mouse_buttons == 0u) SetCapture(hwnd);
            bpn_record_mouse_down(w, 4u);
            return 0;
        case WM_MBUTTONUP:
            bpn_update_pointer_from_button(w, (float)(int)(short)(lp & 0xFFFFu), (float)(int)(short)((lp >> 16) & 0xFFFFu));
            bpn_record_mouse_up(w, 4u);
            if (w->mouse_buttons == 0u && GetCapture() == hwnd) ReleaseCapture();
            return 0;
        case WM_XBUTTONDOWN: {
            WORD xb = HIWORD(wp);
            bpn_update_pointer_from_button(w, (float)(int)(short)(lp & 0xFFFFu), (float)(int)(short)((lp >> 16) & 0xFFFFu));
            if (w->mouse_buttons == 0u) SetCapture(hwnd);
            if (xb == XBUTTON1) bpn_record_mouse_down(w, 8u);
            else if (xb == XBUTTON2) bpn_record_mouse_down(w, 16u);
            return TRUE;
        }
        case WM_XBUTTONUP: {
            WORD xb = HIWORD(wp);
            bpn_update_pointer_from_button(w, (float)(int)(short)(lp & 0xFFFFu), (float)(int)(short)((lp >> 16) & 0xFFFFu));
            if (xb == XBUTTON1) bpn_record_mouse_up(w, 8u);
            else if (xb == XBUTTON2) bpn_record_mouse_up(w, 16u);
            if (w->mouse_buttons == 0u && GetCapture() == hwnd) ReleaseCapture();
            return TRUE;
        }
        case WM_MOUSEWHEEL: {
            short delta = (short)((wp >> 16) & 0xFFFFu);
            w->scroll_delta += (float)delta / 120.0f;
            return 0;
        }
#ifdef WM_MOUSEHWHEEL
        case WM_MOUSEHWHEEL: {
            short delta = (short)((wp >> 16) & 0xFFFFu);
            w->scroll_x += (float)delta / 120.0f;
            return 0;
        }
#endif
        default:
            return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

#endif

uint64_t bpn_window_open(const uint8_t *title, size_t title_len, uint32_t width, uint32_t height) {
    if (width == 0u || height == 0u) return 0;
    char title_buf[256];
    size_t n = title_len < 255u ? title_len : 255u;
    if (title && n > 0u) {
        if (title_len > 255u) n = bpn_utf8_trim_len(title, n);
        memcpy(title_buf, title, n);
    }
    title_buf[n] = '\0';

#ifdef __linux__
    BpnWindow *wl_win = bpn_try_open_wayland(title_buf, width, height);
    if (wl_win) {
        bpn_linux_register_win(wl_win);
        return (uint64_t)(uintptr_t)wl_win;
    }

    Display *dpy = XOpenDisplay(NULL);
    if (!dpy) return 0;

    int scr = DefaultScreen(dpy);
    Window root = RootWindow(dpy, scr);
    Window win = XCreateSimpleWindow(
        dpy, root, 64, 64, width, height, 0,
        BlackPixel(dpy, scr), BlackPixel(dpy, scr));
    if (!win) {
        XCloseDisplay(dpy);
        return 0;
    }

    Atom atom_utf8 = XInternAtom(dpy, "UTF8_STRING", False);
    Atom atom_net_wm_name = XInternAtom(dpy, "_NET_WM_NAME", False);
    bpn_x11_set_title(dpy, win, atom_utf8, atom_net_wm_name, title_buf, n);

    Atom wm_delete = XInternAtom(dpy, "WM_DELETE_WINDOW", False);
    XSetWMProtocols(dpy, win, &wm_delete, 1);
    XSelectInput(dpy, win,
        ExposureMask | StructureNotifyMask | FocusChangeMask | PropertyChangeMask |
        KeyPressMask | KeyReleaseMask |
        ButtonPressMask | ButtonReleaseMask | PointerMotionMask);
    XMapWindow(dpy, win);
    XFlush(dpy);

    BpnWindow *w = (BpnWindow *)calloc(1, sizeof(BpnWindow));
    if (!w) {
        XDestroyWindow(dpy, win);
        XCloseDisplay(dpy);
        return 0;
    }
    w->window_id = g_bpn_next_window_id++;
    w->backend_kind = BPN_BACKEND_X11;
    w->dpy = dpy;
    w->win = win;
    w->wm_delete = wm_delete;
    w->atom_clipboard = XInternAtom(dpy, "CLIPBOARD", False);
    w->atom_utf8 = atom_utf8;
    w->atom_targets = XInternAtom(dpy, "TARGETS", False);
    w->atom_prop = XInternAtom(dpy, "BLOODY_CLIPBOARD", False);
    w->atom_incr = XInternAtom(dpy, "INCR", False);
    w->atom_net_wm_name = atom_net_wm_name;
    w->width = width;
    w->height = height;
    w->scale_factor = 1.0f;
    w->cursor_visible = 1u;
    {
        Window focus_win = None;
        int revert_to = RevertToNone;
        XGetInputFocus(dpy, &focus_win, &revert_to);
        w->focused = (focus_win == win) ? 1u : 0u;
    }
    bpn_linux_register_win(w);
    return (uint64_t)(uintptr_t)w;

#elif defined(_WIN32)
    bpn_win32_enable_dpi();
    HINSTANCE hinst = GetModuleHandleW(NULL);
    WNDCLASSW wc;
    memset(&wc, 0, sizeof(wc));
    wc.lpfnWndProc = bpn_win32_wndproc;
    wc.hInstance = hinst;
    wc.hCursor = LoadCursorW(NULL, MAKEINTRESOURCEW(32512));
    wc.lpszClassName = L"BloodyPlatformWindowW";
    RegisterClassW(&wc);

    wchar_t wtitle[256];
    int wn = MultiByteToWideChar(CP_UTF8, 0, title_buf, -1, wtitle, 256);
    if (wn <= 0) {
        wtitle[0] = L'B'; wtitle[1] = L'l'; wtitle[2] = L'o';
        wtitle[3] = L'o'; wtitle[4] = L'd'; wtitle[5] = L'y'; wtitle[6] = L'\0';
    }

    DWORD style = WS_OVERLAPPEDWINDOW;
    RECT rc = { 0, 0, (LONG)width, (LONG)height };
    AdjustWindowRectEx(&rc, style, FALSE, 0);

    HWND hwnd = CreateWindowExW(
        0, wc.lpszClassName, wtitle, style,
        CW_USEDEFAULT, CW_USEDEFAULT,
        rc.right - rc.left, rc.bottom - rc.top,
        NULL, NULL, hinst, NULL);
    if (!hwnd) return 0;

    BpnWindow *w = (BpnWindow *)calloc(1, sizeof(BpnWindow));
    if (!w) {
        DestroyWindow(hwnd);
        return 0;
    }
    w->window_id = g_bpn_next_window_id++;
    w->backend_kind = BPN_BACKEND_WIN32;
    w->focused = 1u;
    w->hinstance = hinst;
    w->hwnd = hwnd;
    w->width = width;
    w->height = height;
    w->scale_factor = bpn_win32_window_scale(hwnd);
    w->cursor_visible = 1u;
    w->saved_placement.length = sizeof(WINDOWPLACEMENT);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, (LONG_PTR)(uintptr_t)w);

#ifdef WM_INPUT
    RAWINPUTDEVICE rid;
    rid.usUsagePage = 0x01;
    rid.usUsage = 0x02;
    rid.dwFlags = 0;
    rid.hwndTarget = hwnd;
    if (RegisterRawInputDevices(&rid, 1, sizeof(rid))) {
        w->raw_input_registered = 1;
    }
#endif

    ImmAssociateContext(hwnd, NULL);
    ShowWindow(hwnd, SW_SHOW);
    UpdateWindow(hwnd);
    w->focused = (GetFocus() == hwnd) ? 1u : 0u;
#ifdef WM_TOUCH
    {
        HMODULE u32 = GetModuleHandleA("user32.dll");
        if (u32) {
            typedef BOOL (WINAPI *RegTouchFn)(HWND, ULONG);
            RegTouchFn reg_touch = (RegTouchFn)(void *)GetProcAddress(u32, "RegisterTouchWindow");
            if (reg_touch) reg_touch(hwnd, 0);
        }
    }
#endif
    return (uint64_t)(uintptr_t)w;

#else
    (void)title_buf; (void)width; (void)height;
    return 0;
#endif
}

void bpn_window_close(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return;
#ifdef __linux__
    int was_x11_clip_owner = 0;
    if (w->backend_kind == BPN_BACKEND_X11 && w->dpy && w->win) {
        was_x11_clip_owner = (XGetSelectionOwner(w->dpy, w->atom_clipboard) == w->win) ? 1 : 0;
    }
    bpn_linux_unregister_win(w);
    if (was_x11_clip_owner && g_active_linux_win &&
        g_active_linux_win->backend_kind == BPN_BACKEND_X11 &&
        g_active_linux_win->dpy && g_active_linux_win->win) {
        XSetSelectionOwner(g_active_linux_win->dpy, g_active_linux_win->atom_clipboard,
                           g_active_linux_win->win, CurrentTime);
        XFlush(g_active_linux_win->dpy);
    }
    if (w->backend_kind == BPN_BACKEND_WAYLAND) {
        bpn_close_wayland(w);
    } else if (w->backend_kind == BPN_BACKEND_X11 && w->dpy) {
        for (uint32_t i = 0u; i < BPN_MAX_X11_INCR_SENDS; ++i) {
            bpn_x11_free_incr_send(w, &w->x11_incr_sends[i], 0);
        }
        if (w->cursor_grabbed) XUngrabPointer(w->dpy, CurrentTime);
        bpn_x11_close_xim(w);
        free(w->x11_filtered_keys);
        w->x11_filtered_keys = NULL;
        w->x11_filtered_cap = 0u;
        if (w->blank_cursor) XFreeCursor(w->dpy, w->blank_cursor);
        if (w->win) XDestroyWindow(w->dpy, w->win);
        XCloseDisplay(w->dpy);
    }
#elif defined(_WIN32)
    {
        int owns_focus = (w->hwnd && GetFocus() == w->hwnd);
        int was_focused = (owns_focus || w->focused != 0u);
        int had_ime_or_dead = (w->text_input_enabled != 0u || w->win32_dead_key_pending != 0u);
        w->text_input_enabled = 0u;
        bpn_win32_cancel_ime(w, was_focused);
        if (was_focused && had_ime_or_dead) {
            bpn_win32_clear_dead_key(w);
        } else {
            w->win32_dead_key_pending = 0u;
        }
    }
    w->wants_cursor_grab = 0u;
    bpn_win32_release_cursor_grab(w);
    w->cursor_visible = 1u;
    bpn_win32_sync_cursor(w);
    ClipCursor(NULL);
    if (w->hwnd) {
        ImmAssociateContext(w->hwnd, NULL);
        if (GetCapture() == w->hwnd) ReleaseCapture();
        SetWindowLongPtrW(w->hwnd, GWLP_USERDATA, 0);
        DestroyWindow(w->hwnd);
    }
    if (w->ime_ctx) {
        ImmDestroyContext(w->ime_ctx);
        w->ime_ctx = NULL;
    }
#endif
    bpn_window_free_buffers(w);
    free(w);
}

uint32_t bpn_window_poll(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return 0u;
    w->resized = 0u;
    w->keys_pressed_mask = 0ULL;
    w->keys_released_mask = 0ULL;
    memset(w->hid_pressed_words, 0, sizeof(w->hid_pressed_words));
    memset(w->hid_released_words, 0, sizeof(w->hid_released_words));
    w->mouse_pressed = 0u;
    w->mouse_released = 0u;
    w->mouse_dx = 0.0f;
    w->mouse_dy = 0.0f;
    w->scroll_delta = 0.0f;
    w->scroll_x = 0.0f;
    w->pinch_delta = 0.0f;
    w->rotate_delta = 0.0f;
    w->touch_event_count = 0u;
    for (uint32_t ti = 0u; ti < BPN_MAX_TOUCHES; ++ti) {
        if (w->touches[ti].active && w->touches[ti].phase >= 2u) {
            w->touches[ti].active = 0u;
        }
    }

#ifdef __linux__
    if (w->backend_kind == BPN_BACKEND_WAYLAND && w->wl_display) {
        if (w->wl.display_dispatch_pending(w->wl_display) < 0) {
            w->should_close = 1u;
            return w->should_close;
        }
        if (w->wl_clip_queue && w->wl.display_dispatch_queue_pending &&
            w->wl.display_dispatch_queue_pending(w->wl_display, w->wl_clip_queue) < 0) {
            w->should_close = 1u;
            return w->should_close;
        }
        errno = 0;
        if (w->wl.display_flush(w->wl_display) < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
            w->should_close = 1u;
            return w->should_close;
        }
        if (w->wl.display_prepare_read(w->wl_display) == 0) {
            struct pollfd pfd;
            pfd.fd = w->wl.display_get_fd(w->wl_display);
            pfd.events = POLLIN;
            pfd.revents = 0;
            int pr = poll(&pfd, 1, 0);
            if (pr < 0) {
                w->wl.display_cancel_read(w->wl_display);
                if (errno != EINTR) w->should_close = 1u;
            } else if (pr > 0 && (pfd.revents & (POLLERR | POLLHUP | POLLNVAL))) {
                w->wl.display_cancel_read(w->wl_display);
                w->should_close = 1u;
            } else if (pr > 0 && (pfd.revents & POLLIN)) {
                if (w->wl.display_read_events(w->wl_display) < 0) {
                    w->should_close = 1u;
                }
            } else {
                w->wl.display_cancel_read(w->wl_display);
            }
        } else {
            if (w->wl.display_dispatch_pending(w->wl_display) < 0) {
                w->should_close = 1u;
                return w->should_close;
            }
        }
        if (!w->should_close && w->wl.display_dispatch_pending(w->wl_display) < 0) {
            w->should_close = 1u;
        }
        if (!w->should_close && w->wl_clip_queue && w->wl.display_dispatch_queue_pending &&
            w->wl.display_dispatch_queue_pending(w->wl_display, w->wl_clip_queue) < 0) {
            w->should_close = 1u;
        }
        bpn_wl_pump_clip_sends(w);
    } else if (w->backend_kind == BPN_BACKEND_X11 && w->dpy) {
        int need_recenter = 0;
        bpn_x11_prune_incr_sends(w);
        while (XPending(w->dpy) > 0) {
            XEvent ev;
            XNextEvent(w->dpy, &ev);
            if (ev.xany.window != w->win) {
                if (w->xim && XFilterEvent(&ev, None)) {
                    continue;
                }
                if (ev.type == PropertyNotify) {
                    bpn_x11_handle_property_delete(w, &ev.xproperty);
                }
                continue;
            }
            if (ev.type == KeyPress) {
                /* Map physical scancodes from evdev keycode (X11 keycode - 8), layout-independent.
                 * Match pending XIM-filtered keys by exact FIFO (keycode, time) and session generation.
                 * Stale replays belonged to a closed XIM session and are dropped cleanly; same-session
                 * replays run through the focused XIC's XFilterEvent before Xutf8LookupString. */
                uint64_t replay_gen = 0ULL;
                int is_xim_replay = bpn_x11_consume_filtered_key(w, 0u, ev.xkey.keycode, ev.xkey.time, &replay_gen);
                if (is_xim_replay) {
                    if (!w->text_input_enabled || !w->focused || replay_gen != w->x11_text_session_gen) {
                        continue;
                    }
                } else if (ev.xkey.keycode != 0u) {
                    uint64_t bit = 0ULL;
                    uint8_t hid = 0u;
                    if (ev.xkey.keycode >= 8u) {
                        uint32_t evdev_kc = (uint32_t)ev.xkey.keycode - 8u;
                        bit = map_linux_keycode(evdev_kc);
                        hid = map_linux_keycode_hid(evdev_kc);
                    }
                    if (bit == 0ULL || hid == 0u) {
                        KeySym ks_fallback = XLookupKeysym(&ev.xkey, 0);
                        if (bit == 0ULL) bit = map_x11_keysym(ks_fallback);
                        if (hid == 0u) hid = map_x11_keysym_hid(ks_fallback);
                    }
                    bpn_record_key_down(w, bit, hid);
                }

                if (w->text_input_enabled && w->focused) {
                    if (!w->xic) bpn_x11_maybe_reopen_xic(w);
                    int is_shortcut = (ev.xkey.keycode != 0u &&
                                       (ev.xkey.state & (ControlMask | Mod1Mask)) != 0u);
                    if (w->xic && !(w->x11_xim_is_local && is_shortcut) && XFilterEvent(&ev, None)) {
                        if (!w->x11_xim_is_local) {
                            bpn_x11_push_filtered_key(w, 0u, ev.xkey.keycode, ev.xkey.time);
                        }
                        continue;
                    }
                    if (!is_shortcut) {
                        char utf8[64];
                        KeySym txt_ks = NoSymbol;
                        if (w->xic) {
                            Status status = 0;
                            int n = Xutf8LookupString(w->xic, &ev.xkey, utf8, (int)sizeof(utf8), &txt_ks, &status);
                            if (status == XBufferOverflow) {
                                if (n > 0 && (size_t)n <= BPN_MAX_TEXT_BYTES) {
                                    char *dyn = (char *)malloc((size_t)n);
                                    if (dyn) {
                                        Status dyn_status = 0;
                                        int dn = Xutf8LookupString(w->xic, &ev.xkey, dyn, n, &txt_ks, &dyn_status);
                                        if (dn > 0 && (dyn_status == XLookupChars || dyn_status == XLookupBoth) &&
                                            bpn_is_valid_utf8((const uint8_t *)dyn, (size_t)dn) &&
                                            !(dn == 1 && ((unsigned char)dyn[0] < 0x20u || (unsigned char)dyn[0] == 0x7Fu))) {
                                            bpn_text_append(w, (const uint8_t *)dyn, (size_t)dn);
                                        }
                                        free(dyn);
                                    }
                                }
                            } else if ((status == XLookupChars || status == XLookupBoth) && n > 0 &&
                                       bpn_is_valid_utf8((const uint8_t *)utf8, (size_t)n) &&
                                       !(n == 1 && ((unsigned char)utf8[0] < 0x20u || (unsigned char)utf8[0] == 0x7Fu))) {
                                bpn_text_append(w, (const uint8_t *)utf8, (size_t)n);
                            }
                        } else {
                            char tmp[16];
                            (void)XLookupString(&ev.xkey, tmp, (int)sizeof(tmp), &txt_ks, NULL);
                            if (txt_ks != NoSymbol) {
                                int utf8_len = bpn_x11_keysym_to_utf8(txt_ks, utf8);
                                if (utf8_len > 0 &&
                                    !(utf8_len == 1 && ((unsigned char)utf8[0] < 0x20u || (unsigned char)utf8[0] == 0x7Fu))) {
                                    bpn_text_append(w, (const uint8_t *)utf8, (size_t)utf8_len);
                                }
                            }
                        }
                    }
                }
                continue;
            } else if (ev.type == KeyRelease) {
                uint64_t replay_gen = 0ULL;
                int is_xim_replay = bpn_x11_consume_filtered_key(w, 1u, ev.xkey.keycode, ev.xkey.time, &replay_gen);
                if (is_xim_replay) {
                    if (w->text_input_enabled && w->focused && w->xic &&
                        replay_gen == w->x11_text_session_gen) {
                        (void)XFilterEvent(&ev, None);
                    }
                    continue;
                }
                if (ev.xkey.keycode != 0u) {
                    int is_repeat = 0;
                    if (XPending(w->dpy) > 0) {
                        XEvent next_ev;
                        XPeekEvent(w->dpy, &next_ev);
                        if (next_ev.type == KeyPress &&
                            next_ev.xkey.window == ev.xkey.window &&
                            next_ev.xkey.time == ev.xkey.time &&
                            next_ev.xkey.keycode == ev.xkey.keycode) {
                            is_repeat = 1;
                        }
                    }
                    if (!is_repeat) {
                        uint64_t bit = 0ULL;
                        uint8_t hid = 0u;
                        if (ev.xkey.keycode >= 8u) {
                            uint32_t evdev_kc = (uint32_t)ev.xkey.keycode - 8u;
                            bit = map_linux_keycode(evdev_kc);
                            hid = map_linux_keycode_hid(evdev_kc);
                        }
                        if (bit == 0ULL || hid == 0u) {
                            KeySym ks_fallback = XLookupKeysym(&ev.xkey, 0);
                            if (bit == 0ULL) bit = map_x11_keysym(ks_fallback);
                            if (hid == 0u) hid = map_x11_keysym_hid(ks_fallback);
                        }
                        bpn_record_key_up(w, bit, hid);
                    }
                }
                if (w->text_input_enabled && w->focused && w->xic && XFilterEvent(&ev, None)) {
                    if (!w->x11_xim_is_local) {
                        bpn_x11_push_filtered_key(w, 1u, ev.xkey.keycode, ev.xkey.time);
                    }
                }
                continue;
            }
            if (w->xim &&
                ev.type != FocusIn && ev.type != FocusOut &&
                ev.type != ConfigureNotify && ev.type != MapNotify && ev.type != UnmapNotify &&
                XFilterEvent(&ev, None)) {
                continue;
            }
            if (ev.type == ClientMessage) {
                if ((Atom)ev.xclient.data.l[0] == w->wm_delete) {
                    w->should_close = 1u;
                }
            } else if (ev.type == SelectionRequest) {
                bpn_x11_handle_selection_request(w, &ev.xselectionrequest);
            } else if (ev.type == PropertyNotify) {
                bpn_x11_handle_property_delete(w, &ev.xproperty);
            } else if (ev.type == MapNotify) {
                if (ev.xmap.window == w->win && w->wants_cursor_grab && !w->cursor_grabbed) {
                    (void)bpn_x11_try_grab_pointer(w);
                }
            } else if (ev.type == UnmapNotify) {
                if (ev.xunmap.window == w->win) {
                    bpn_x11_set_focused(w, 0);
                }
            } else if (ev.type == FocusIn) {
                if (ev.xfocus.mode != NotifyGrab &&
                    ev.xfocus.mode != NotifyWhileGrabbed &&
                    ev.xfocus.detail != NotifyPointerRoot &&
                    ev.xfocus.detail != NotifyDetailNone) {
                    bpn_x11_set_focused(w, 1);
                    bpn_linux_set_active_if_registered(w);
                    if (w->wants_cursor_grab && !w->cursor_grabbed) {
                        (void)bpn_x11_try_grab_pointer(w);
                    }
                }
            } else if (ev.type == FocusOut) {
                if (ev.xfocus.detail != NotifyInferior &&
                    ev.xfocus.detail != NotifyPointerRoot &&
                    ev.xfocus.detail != NotifyDetailNone) {
                    bpn_x11_set_focused(w, 0);
                }
            } else if (ev.type == ConfigureNotify) {
                if (ev.xconfigure.window == w->win) {
                    uint32_t nw = (uint32_t)ev.xconfigure.width;
                    uint32_t nh = (uint32_t)ev.xconfigure.height;
                    if (nw > 0u && nh > 0u && (nw != w->width || nh != w->height)) {
                        w->width = nw;
                        w->height = nh;
                        w->resized = 1u;
                    }
                }
            } else if (ev.type == MotionNotify) {
                int ix = ev.xmotion.x;
                int iy = ev.xmotion.y;
                float rx = (float)ix;
                float ry = (float)iy;
                w->mouse_x = rx;
                w->mouse_y = ry;
                if (w->cursor_grabbed) {
                    if (w->warp_pending && ix == w->warp_target_x && iy == w->warp_target_y) {
                        w->warp_pending = 0u;
                        w->last_raw_x = rx;
                        w->last_raw_y = ry;
                        w->has_last_raw = 1u;
                    } else {
                        if (w->has_last_raw) {
                            w->mouse_dx += rx - w->last_raw_x;
                            w->mouse_dy += ry - w->last_raw_y;
                        }
                        w->last_raw_x = rx;
                        w->last_raw_y = ry;
                        w->has_last_raw = 1u;
                        need_recenter = 1;
                    }
                } else {
                    if (w->has_last_raw) {
                        w->mouse_dx += rx - w->last_raw_x;
                        w->mouse_dy += ry - w->last_raw_y;
                    }
                    w->last_raw_x = rx;
                    w->last_raw_y = ry;
                    w->has_last_raw = 1u;
                }
            } else if (ev.type == ButtonPress) {
                bpn_update_pointer_from_button(w, (float)ev.xbutton.x, (float)ev.xbutton.y);
                if (ev.xbutton.button == 1) bpn_record_mouse_down(w, 1u);
                if (ev.xbutton.button == 2) bpn_record_mouse_down(w, 4u);
                if (ev.xbutton.button == 3) bpn_record_mouse_down(w, 2u);
                if (ev.xbutton.button == 4) w->scroll_delta += 1.0f;
                if (ev.xbutton.button == 5) w->scroll_delta -= 1.0f;
                if (ev.xbutton.button == 6) w->scroll_x -= 1.0f;
                if (ev.xbutton.button == 7) w->scroll_x += 1.0f;
                if (ev.xbutton.button == 8) bpn_record_mouse_down(w, 8u);
                if (ev.xbutton.button == 9) bpn_record_mouse_down(w, 16u);
            } else if (ev.type == ButtonRelease) {
                bpn_update_pointer_from_button(w, (float)ev.xbutton.x, (float)ev.xbutton.y);
                if (ev.xbutton.button == 1) bpn_record_mouse_up(w, 1u);
                if (ev.xbutton.button == 2) bpn_record_mouse_up(w, 4u);
                if (ev.xbutton.button == 3) bpn_record_mouse_up(w, 2u);
                if (ev.xbutton.button == 8) bpn_record_mouse_up(w, 8u);
                if (ev.xbutton.button == 9) bpn_record_mouse_up(w, 16u);
            }
        }
        if (w->text_input_enabled && w->focused && !w->xic) {
            bpn_x11_maybe_reopen_xic(w);
        }
        if (w->wants_cursor_grab && !w->cursor_grabbed && w->focused) {
            (void)bpn_x11_try_grab_pointer(w);
        }
        if (w->cursor_grabbed && need_recenter && w->width > 0u && w->height > 0u) {
            int cx = (int)(w->width / 2u);
            int cy = (int)(w->height / 2u);
            if ((int)w->last_raw_x != cx || (int)w->last_raw_y != cy) {
                XWarpPointer(w->dpy, None, w->win, 0, 0, 0, 0, cx, cy);
                w->warp_pending = 1u;
                w->warp_target_x = cx;
                w->warp_target_y = cy;
                XFlush(w->dpy);
            }
        }
    }

#elif defined(_WIN32)
    if (w->hwnd) {
        MSG msg;
        while (PeekMessageW(&msg, w->hwnd, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) {
                w->should_close = 1u;
            } else {
                w->ime_resolved_vk = 0u;
                if ((msg.message == WM_KEYDOWN || msg.message == WM_SYSKEYDOWN ||
                     msg.message == WM_KEYUP || msg.message == WM_SYSKEYUP) &&
                    msg.wParam == VK_PROCESSKEY) {
                    UINT orig_vk = ImmGetVirtualKey(msg.hwnd);
                    if (orig_vk != VK_PROCESSKEY && orig_vk != 0u) {
                        w->ime_resolved_vk = orig_vk;
                    }
                }
                int is_alt_space = (msg.message == WM_SYSKEYDOWN &&
                                    msg.wParam == VK_SPACE &&
                                    (msg.lParam & 0x20000000) != 0);
                if ((w->text_input_enabled && w->focused) || is_alt_space) {
                    TranslateMessage(&msg);
                }
                DispatchMessageW(&msg);
                w->ime_resolved_vk = 0u;
            }
        }
    }
#endif
    for (uint32_t si = 0u; si < w->synth_count; ++si) {
        if (w->synth_events[si].kind == 1u) {
            bpn_record_key_down(w, w->synth_events[si].bit, w->synth_events[si].hid);
        } else if (w->synth_events[si].kind == 2u) {
            bpn_record_key_up(w, w->synth_events[si].bit, w->synth_events[si].hid);
        } else if (w->synth_events[si].kind == 3u) {
            bpn_update_pointer_from_button(w, w->synth_events[si].x, w->synth_events[si].y);
            bpn_record_mouse_down(w, (uint32_t)w->synth_events[si].bit);
        } else if (w->synth_events[si].kind == 4u) {
            bpn_update_pointer_from_button(w, w->synth_events[si].x, w->synth_events[si].y);
            bpn_record_mouse_up(w, (uint32_t)w->synth_events[si].bit);
        }
    }
    w->synth_count = 0u;
    return w->should_close;
}

uint64_t bpn_window_open_headless(uint32_t width, uint32_t height) {
    if (width == 0u || height == 0u) return 0u;
    BpnWindow *w = (BpnWindow *)calloc(1, sizeof(BpnWindow));
    if (!w) return 0u;
    w->window_id = g_bpn_next_window_id++;
    w->backend_kind = BPN_BACKEND_HEADLESS;
    w->width = width;
    w->height = height;
    w->scale_factor = 1.0f;
    w->cursor_visible = 1u;
    return (uint64_t)(uintptr_t)w;
}

void bpn_window_inject_key(uint64_t win_h, uint64_t action_bit, uint32_t hid, uint32_t down) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || w->synth_count >= 32u) return;
    uint32_t idx = w->synth_count++;
    w->synth_events[idx].kind = down ? 1u : 2u;
    w->synth_events[idx].bit = action_bit;
    w->synth_events[idx].hid = (hid <= 255u) ? (uint8_t)hid : 0u;
    w->synth_events[idx].x = 0.0f;
    w->synth_events[idx].y = 0.0f;
}

void bpn_window_inject_mouse_button(uint64_t win_h, uint32_t btn_bit, uint32_t down, float x, float y) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || w->synth_count >= 32u) return;
    uint32_t idx = w->synth_count++;
    w->synth_events[idx].kind = down ? 3u : 4u;
    w->synth_events[idx].bit = (uint64_t)btn_bit;
    w->synth_events[idx].hid = 0u;
    w->synth_events[idx].x = x;
    w->synth_events[idx].y = y;
}

uint64_t bpn_window_id(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->window_id : 0ULL;
}

uint32_t bpn_window_is_focused(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->focused : 0u;
}

uint32_t bpn_window_ime_preedit_len(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->ime_preedit_len : 0u;
}

uint32_t bpn_window_poll_ime_preedit(uint64_t win_h, uint8_t *dst, size_t dst_len) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || !w->ime_preedit_buf || w->ime_preedit_len == 0u) return 0u;
    if (!dst || dst_len == 0u) return 0u;
    size_t n = (size_t)w->ime_preedit_len;
    if (n > dst_len) {
        n = bpn_utf8_trim_len(w->ime_preedit_buf, dst_len);
    }
    if (n > 0u) memcpy(dst, w->ime_preedit_buf, n);
    return (uint32_t)n;
}

uint32_t bpn_window_ime_commit_len(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->ime_commit_len : 0u;
}

uint32_t bpn_window_poll_ime_commit(uint64_t win_h, uint8_t *dst, size_t dst_len) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || !w->ime_commit_buf || w->ime_commit_len == 0u) return 0u;
    if (!dst || dst_len == 0u) return 0u;
    size_t n = (size_t)w->ime_commit_len;
    if (n > dst_len) {
        n = bpn_utf8_trim_len(w->ime_commit_buf, dst_len);
    }
    if (n > 0u) {
        memcpy(dst, w->ime_commit_buf, n);
        size_t rem = (size_t)w->ime_commit_len - n;
        if (rem > 0u) {
            memmove(w->ime_commit_buf, w->ime_commit_buf + n, rem);
        }
        w->ime_commit_len = (uint32_t)rem;
    }
    return (uint32_t)n;
}

uint32_t bpn_window_touch_count(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return 0u;
    uint32_t c = w->touch_event_count;
    for (uint32_t i = 0u; i < BPN_MAX_TOUCHES; ++i) {
        if (w->touches[i].active && !bpn_touch_id_in_events(w, w->touches[i].id)) c++;
    }
    return c;
}

uint64_t bpn_window_touch_get(uint64_t win_h, uint32_t idx, float *out_data, size_t out_len) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return 0ULL;
    if (idx < w->touch_event_count) {
        const BpnTouchEvent *ev = &w->touch_events[idx];
        if (out_data && out_len >= 4u) {
            out_data[0] = ev->x;
            out_data[1] = ev->y;
            out_data[2] = ev->pressure;
            out_data[3] = (float)ev->phase;
        }
        return ev->id;
    }
    uint32_t seen = w->touch_event_count;
    for (uint32_t i = 0u; i < BPN_MAX_TOUCHES; ++i) {
        if (!w->touches[i].active) continue;
        if (bpn_touch_id_in_events(w, w->touches[i].id)) continue;
        if (seen == idx) {
            if (out_data && out_len >= 4u) {
                out_data[0] = w->touches[i].x;
                out_data[1] = w->touches[i].y;
                out_data[2] = w->touches[i].pressure;
                out_data[3] = 1.0f;
            }
            return w->touches[i].id;
        }
        seen++;
    }
    return 0ULL;
}

float bpn_window_gesture_pinch_delta(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->pinch_delta : 0.0f;
}

float bpn_window_gesture_rotate_delta(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->rotate_delta : 0.0f;
}

uint32_t bpn_window_backend_kind(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->backend_kind : BPN_BACKEND_HEADLESS;
}

uint64_t bpn_window_handle_a(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return 0u;
#ifdef __linux__
    if (w->backend_kind == BPN_BACKEND_WAYLAND) return (uint64_t)(uintptr_t)w->wl_display;
    if (w->backend_kind == BPN_BACKEND_X11) return (uint64_t)(uintptr_t)w->dpy;
    return 0u;
#elif defined(_WIN32)
    return (uint64_t)(uintptr_t)w->hinstance;
#else
    return 0u;
#endif
}

uint64_t bpn_window_handle_b(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return 0u;
#ifdef __linux__
    if (w->backend_kind == BPN_BACKEND_WAYLAND) return (uint64_t)(uintptr_t)w->wl_surface;
    if (w->backend_kind == BPN_BACKEND_X11) return (uint64_t)w->win;
    return 0u;
#elif defined(_WIN32)
    return (uint64_t)(uintptr_t)w->hwnd;
#else
    return 0u;
#endif
}

uint64_t bpn_window_metal_layer(uint64_t win_h) {
    (void)win_h;
    return 0u;
}

uint64_t bpn_window_x11_display(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
#ifdef __linux__
    return (w && w->backend_kind == BPN_BACKEND_X11) ? (uint64_t)(uintptr_t)w->dpy : 0u;
#else
    (void)w; return 0u;
#endif
}

uint64_t bpn_window_x11_window(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
#ifdef __linux__
    return (w && w->backend_kind == BPN_BACKEND_X11) ? (uint64_t)w->win : 0u;
#else
    (void)w; return 0u;
#endif
}

uint32_t bpn_window_width(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->width : 0u;
}

uint32_t bpn_window_height(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->height : 0u;
}

uint64_t bpn_window_keys_mask(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->keys_mask : 0u;
}

uint64_t bpn_window_keys_pressed_mask(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->keys_pressed_mask : 0u;
}

uint64_t bpn_window_keys_released_mask(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->keys_released_mask : 0u;
}

uint64_t bpn_window_hid_word(uint64_t win_h, uint32_t word_idx) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || word_idx >= 4u) return 0u;
    return w->hid_words[word_idx];
}

uint64_t bpn_window_hid_pressed_word(uint64_t win_h, uint32_t word_idx) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || word_idx >= 4u) return 0u;
    return w->hid_pressed_words[word_idx];
}

uint64_t bpn_window_hid_released_word(uint64_t win_h, uint32_t word_idx) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || word_idx >= 4u) return 0u;
    return w->hid_released_words[word_idx];
}

float bpn_window_mouse_x(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->mouse_x : 0.0f;
}

float bpn_window_mouse_y(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->mouse_y : 0.0f;
}

uint32_t bpn_window_mouse_buttons(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->mouse_buttons : 0u;
}

uint32_t bpn_window_mouse_pressed(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->mouse_pressed : 0u;
}

uint32_t bpn_window_mouse_released(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->mouse_released : 0u;
}

uint32_t bpn_window_resized(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->resized : 0u;
}

float bpn_window_mouse_dx(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->mouse_dx : 0.0f;
}

float bpn_window_mouse_dy(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->mouse_dy : 0.0f;
}

float bpn_window_scroll_delta(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->scroll_delta : 0.0f;
}

float bpn_window_scroll_x(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->scroll_x : 0.0f;
}

float bpn_window_scale_factor(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return (w && w->scale_factor > 0.0f) ? w->scale_factor : 1.0f;
}

uint32_t bpn_window_text_len(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->text_len : 0u;
}

void bpn_window_set_text_input_enabled(uint64_t win_h, uint32_t enabled) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return;
    uint32_t want = enabled ? 1u : 0u;
    if (want == w->text_input_enabled) {
#ifdef __linux__
        if (want && w->backend_kind == BPN_BACKEND_X11 && w->focused) {
            bpn_x11_maybe_reopen_xic(w);
        }
#endif
        return;
    }
    if (want) {
        w->text_input_enabled = 1u;
#ifdef __linux__
        if (w->backend_kind == BPN_BACKEND_X11 && w->focused) {
            bpn_x11_ensure_xic(w);
            if (w->xic) {
                XSetICFocus(w->xic);
            }
        }
#elif defined(_WIN32)
        if (w->hwnd) {
            if (!w->ime_ctx) {
                w->ime_ctx = ImmCreateContext();
            }
            if (w->ime_ctx) {
                ImmAssociateContext(w->hwnd, w->ime_ctx);
            } else {
                ImmAssociateContextEx(w->hwnd, NULL, IACE_DEFAULT);
            }
        }
#endif
    } else {
        w->text_input_enabled = 0u;
#ifdef __linux__
        if (w->backend_kind == BPN_BACKEND_X11) {
            w->x11_text_session_gen++;
            bpn_x11_close_xim(w);
        }
#elif defined(_WIN32)
        {
            int owns_focus = (w->hwnd && GetFocus() == w->hwnd);
            bpn_win32_cancel_ime(w, owns_focus);
            if (owns_focus) {
                bpn_win32_clear_dead_key(w);
            } else {
                w->win32_dead_key_pending = 0u;
            }
            if (w->hwnd) {
                ImmAssociateContext(w->hwnd, NULL);
            }
        }
#endif
        w->text_len = 0u;
        w->ime_preedit_len = 0u;
        w->ime_commit_len = 0u;
    }
}

uint32_t bpn_window_is_text_input_enabled(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->text_input_enabled : 0u;
}

void bpn_window_inject_text(uint64_t win_h, const uint8_t *src, size_t len) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || !src || len == 0u) return;
    bpn_text_append_filtered(w, src, len);
}

uint32_t bpn_window_poll_text(uint64_t win_h, uint8_t *dst, size_t dst_len) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || !w->text_buf || w->text_len == 0u) return 0u;
    if (!dst || dst_len == 0u) return 0u;
    size_t n = (size_t)w->text_len;
    if (n > dst_len) {
        n = bpn_utf8_trim_len(w->text_buf, dst_len);
    }
    if (n > 0u) {
        memcpy(dst, w->text_buf, n);
        size_t rem = (size_t)w->text_len - n;
        if (rem > 0u) {
            memmove(w->text_buf, w->text_buf + n, rem);
        }
        w->text_len = (uint32_t)rem;
    }
    return (uint32_t)n;
}

void bpn_window_set_title(uint64_t win_h, const uint8_t *title, size_t len) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w || !title) return;
    char buf[256];
    size_t n = len < 255u ? len : 255u;
    if (n > 0u) {
        if (len > 255u) n = bpn_utf8_trim_len(title, n);
        memcpy(buf, title, n);
    }
    buf[n] = '\0';
#ifdef __linux__
    if (w->backend_kind == BPN_BACKEND_WAYLAND && w->xdg_toplevel) {
        w->wl.proxy_marshal(w->xdg_toplevel, 2u, buf);
        w->wl.display_flush(w->wl_display);
    } else if (w->backend_kind == BPN_BACKEND_X11 && w->dpy && w->win) {
        bpn_x11_set_title(w->dpy, w->win, w->atom_utf8, w->atom_net_wm_name, buf, n);
        XFlush(w->dpy);
    }
#elif defined(_WIN32)
    if (w->hwnd) {
        wchar_t wbuf[256];
        if (MultiByteToWideChar(CP_UTF8, 0, buf, -1, wbuf, 256) > 0) {
            SetWindowTextW(w->hwnd, wbuf);
        }
    }
#endif
}

void bpn_window_set_fullscreen(uint64_t win_h, uint32_t fullscreen) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return;
    uint32_t want = fullscreen ? 1u : 0u;
    if (want == w->fullscreen) return;
    w->fullscreen = want;
#ifdef __linux__
    if (w->backend_kind == BPN_BACKEND_WAYLAND && w->xdg_toplevel) {
        if (want) w->wl.proxy_marshal(w->xdg_toplevel, 11u, NULL);
        else w->wl.proxy_marshal(w->xdg_toplevel, 12u);
        w->wl.display_flush(w->wl_display);
    } else if (w->backend_kind == BPN_BACKEND_X11 && w->dpy && w->win) {
        Atom wm_state = XInternAtom(w->dpy, "_NET_WM_STATE", False);
        Atom fs_atom = XInternAtom(w->dpy, "_NET_WM_STATE_FULLSCREEN", False);
        XEvent xev;
        memset(&xev, 0, sizeof(xev));
        xev.type = ClientMessage;
        xev.xclient.window = w->win;
        xev.xclient.message_type = wm_state;
        xev.xclient.format = 32;
        xev.xclient.data.l[0] = want ? 1 : 0;
        xev.xclient.data.l[1] = (long)fs_atom;
        xev.xclient.data.l[2] = 0;
        xev.xclient.data.l[3] = 1;
        XSendEvent(w->dpy, DefaultRootWindow(w->dpy), False,
                   SubstructureRedirectMask | SubstructureNotifyMask, &xev);
        XFlush(w->dpy);
    }
#elif defined(_WIN32)
    if (w->hwnd) {
        if (want) {
            w->saved_style = (DWORD)GetWindowLongPtrW(w->hwnd, GWL_STYLE);
            w->saved_placement.length = sizeof(WINDOWPLACEMENT);
            GetWindowPlacement(w->hwnd, &w->saved_placement);
            MONITORINFO mi;
            memset(&mi, 0, sizeof(mi));
            mi.cbSize = sizeof(mi);
            if (GetMonitorInfoW(MonitorFromWindow(w->hwnd, MONITOR_DEFAULTTOPRIMARY), &mi)) {
                SetWindowLongPtrW(w->hwnd, GWL_STYLE, (LONG_PTR)(w->saved_style & ~WS_OVERLAPPEDWINDOW));
                SetWindowPos(
                    w->hwnd, HWND_TOP,
                    mi.rcMonitor.left, mi.rcMonitor.top,
                    mi.rcMonitor.right - mi.rcMonitor.left,
                    mi.rcMonitor.bottom - mi.rcMonitor.top,
                    SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
            }
        } else {
            SetWindowLongPtrW(w->hwnd, GWL_STYLE, (LONG_PTR)w->saved_style);
            SetWindowPlacement(w->hwnd, &w->saved_placement);
            SetWindowPos(
                w->hwnd, NULL, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
        }
    }
#endif
}

void bpn_window_set_cursor_visible(uint64_t win_h, uint32_t visible) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return;
    w->cursor_visible = visible ? 1u : 0u;
#ifdef __linux__
    if (w->backend_kind == BPN_BACKEND_WAYLAND && w->wl_pointer) {
        bpn_wl_apply_cursor(w);
        if (w->wl_display && w->wl.display_flush) w->wl.display_flush(w->wl_display);
    } else if (w->backend_kind == BPN_BACKEND_X11 && w->dpy && w->win) {
        if (!w->cursor_visible || w->cursor_grabbed) {
            if (!w->blank_cursor) w->blank_cursor = bpn_make_blank_cursor(w->dpy, w->win);
            if (w->blank_cursor) XDefineCursor(w->dpy, w->win, w->blank_cursor);
        } else {
            XUndefineCursor(w->dpy, w->win);
        }
        XFlush(w->dpy);
    }
#elif defined(_WIN32)
    bpn_win32_sync_cursor(w);
#endif
}

void bpn_window_set_cursor_grab(uint64_t win_h, uint32_t grabbed) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    if (!w) return;
#ifdef __linux__
    if (w->backend_kind == BPN_BACKEND_WAYLAND) {
        w->cursor_grabbed = grabbed ? 1u : 0u;
        bpn_wl_apply_grab(w);
        return;
    }
    if (w->backend_kind != BPN_BACKEND_X11 || !w->dpy || !w->win) return;
    if (grabbed) {
        w->wants_cursor_grab = 1u;
        if (!w->cursor_grabbed) {
            (void)bpn_x11_try_grab_pointer(w);
        }
    } else {
        w->wants_cursor_grab = 0u;
        if (w->cursor_grabbed) {
            XUngrabPointer(w->dpy, CurrentTime);
            if (w->cursor_visible) XUndefineCursor(w->dpy, w->win);
            w->cursor_grabbed = 0u;
            w->warp_pending = 0u;
            w->ignore_next_warp = 0u;
            w->has_last_raw = 0u;
            XFlush(w->dpy);
        }
    }
#elif defined(_WIN32)
    if (!w->hwnd) return;
    if (grabbed) {
        w->wants_cursor_grab = 1u;
        if (w->focused) {
            bpn_win32_apply_cursor_grab(w);
        }
    } else {
        w->wants_cursor_grab = 0u;
        bpn_win32_release_cursor_grab(w);
    }
#else
    (void)grabbed;
#endif
}

uint32_t bpn_window_is_cursor_grabbed(uint64_t win_h) {
    BpnWindow *w = (BpnWindow *)(uintptr_t)win_h;
    return w ? w->cursor_grabbed : 0u;
}

static void bpn_clipboard_refresh_read_buf(void) {
    g_clip_read_len = 0u;
#ifdef _WIN32
    if (!OpenClipboard(NULL)) return;
    HANDLE h = GetClipboardData(CF_UNICODETEXT);
    if (h) {
        const wchar_t *ws = (const wchar_t *)GlobalLock(h);
        if (ws) {
            int need = WideCharToMultiByte(CP_UTF8, 0, ws, -1, NULL, 0, NULL, NULL);
            if (need > 1 && (size_t)(need - 1) <= BPN_MAX_CLIPBOARD_BYTES) {
                uint8_t *tmp = (uint8_t *)malloc((size_t)need);
                if (tmp) {
                    int n = WideCharToMultiByte(CP_UTF8, 0, ws, -1, (char *)tmp, need, NULL, NULL);
                    if (n > 1) {
                        (void)bpn_buf_set(&g_clip_read_buf, &g_clip_read_len, &g_clip_read_cap,
                                          tmp, (size_t)(n - 1), BPN_MAX_CLIPBOARD_BYTES);
                    }
                    free(tmp);
                }
            }
            GlobalUnlock(h);
        }
    }
    CloseClipboard();
#elif defined(__linux__)
    BpnWindow *w = g_active_linux_win;
    if (w && w->backend_kind == BPN_BACKEND_X11 && w->dpy && w->win) {
        Window owner = XGetSelectionOwner(w->dpy, w->atom_clipboard);
        if (bpn_x11_is_own_window(owner)) {
            (void)bpn_buf_set(&g_clip_read_buf, &g_clip_read_len, &g_clip_read_cap,
                              g_clip_owned_buf, (size_t)g_clip_owned_len, BPN_MAX_CLIPBOARD_BYTES);
            return;
        }
        if (owner != None) {
            int st = bpn_x11_read_selection(w, w->atom_utf8);
            if (st == 1) return;
            if (st == 0 && bpn_x11_read_selection(w, XA_STRING) == 1) return;
            g_clip_read_len = 0u;
            return;
        }
    } else if (w && w->backend_kind == BPN_BACKEND_WAYLAND && w->wl_display) {
        if (bpn_wl_has_own_data_source(w)) {
            (void)bpn_buf_set(&g_clip_read_buf, &g_clip_read_len, &g_clip_read_cap,
                              g_clip_owned_buf, (size_t)g_clip_owned_len, BPN_MAX_CLIPBOARD_BYTES);
            return;
        }
        if (w->wl_selection_offer != NULL) {
            if (!bpn_wl_read_selection(w)) {
                g_clip_read_len = 0u;
            }
            return;
        }
    }
    (void)bpn_buf_set(&g_clip_read_buf, &g_clip_read_len, &g_clip_read_cap,
                      g_clip_owned_buf, (size_t)g_clip_owned_len, BPN_MAX_CLIPBOARD_BYTES);
#else
    (void)bpn_buf_set(&g_clip_read_buf, &g_clip_read_len, &g_clip_read_cap,
                      g_clip_owned_buf, (size_t)g_clip_owned_len, BPN_MAX_CLIPBOARD_BYTES);
#endif
}

uint32_t bpn_clipboard_len(void) {
    bpn_clipboard_refresh_read_buf();
    g_clip_read_valid = 1;
    return g_clip_read_len;
}

uint32_t bpn_clipboard_get(uint8_t *dst, size_t dst_len) {
    if (!dst || dst_len == 0u) return 0u;
    if (!g_clip_read_valid) {
        bpn_clipboard_refresh_read_buf();
    }
    g_clip_read_valid = 0;
    if (!g_clip_read_buf || g_clip_read_len == 0u) return 0u;
    size_t n = (size_t)g_clip_read_len;
    if (n > dst_len) {
        n = bpn_utf8_trim_len(g_clip_read_buf, dst_len);
    }
    if (n > 0u) memcpy(dst, g_clip_read_buf, n);
    return (uint32_t)n;
}

uint32_t bpn_clipboard_set(const uint8_t *src, size_t src_len) {
    if (!src && src_len > 0u) return 0u;
    g_clip_read_valid = 0;
#ifdef _WIN32
    int wlen = MultiByteToWideChar(CP_UTF8, 0, (const char *)(src ? src : (const uint8_t *)""), (int)src_len, NULL, 0);
    if (wlen < 0) return 0u;
    if (!OpenClipboard(NULL)) return 0u;
    EmptyClipboard();
    HGLOBAL hg = GlobalAlloc(GMEM_MOVEABLE, ((size_t)wlen + 1u) * sizeof(wchar_t));
    if (!hg) { CloseClipboard(); return 0u; }
    wchar_t *ws = (wchar_t *)GlobalLock(hg);
    if (!ws) { GlobalFree(hg); CloseClipboard(); return 0u; }
    if (wlen > 0) MultiByteToWideChar(CP_UTF8, 0, (const char *)src, (int)src_len, ws, wlen);
    ws[wlen] = L'\0';
    GlobalUnlock(hg);
    if (!SetClipboardData(CF_UNICODETEXT, hg)) {
        GlobalFree(hg);
        CloseClipboard();
        return 0u;
    }
    CloseClipboard();
    return 1u;
#else
    if (src_len > BPN_MAX_CLIPBOARD_BYTES) return 0u;
    if (!bpn_buf_set(&g_clip_owned_buf, &g_clip_owned_len, &g_clip_owned_cap,
                     src, src_len, BPN_MAX_CLIPBOARD_BYTES)) {
        return 0u;
    }
#ifdef __linux__
    BpnWindow *w = g_active_linux_win;
    if (w && w->backend_kind == BPN_BACKEND_X11 && w->dpy && w->win) {
        XSetSelectionOwner(w->dpy, w->atom_clipboard, w->win, CurrentTime);
        XFlush(w->dpy);
    } else if (w && w->backend_kind == BPN_BACKEND_WAYLAND &&
               w->wl_data_device_mgr && w->wl_data_device &&
               w->wl.wl_data_source_interface && w->wl.proxy_marshal_constructor) {
        if (w->wl_data_source) {
            w->wl.proxy_marshal(w->wl_data_source, 1u);
            w->wl.proxy_destroy(w->wl_data_source);
            w->wl_data_source = NULL;
        }
        w->wl_data_source = w->wl.proxy_marshal_constructor(
            w->wl_data_device_mgr, 0u, w->wl.wl_data_source_interface, NULL);
        if (w->wl_data_source) {
            if (w->wl_clip_queue && w->wl.proxy_set_queue) {
                w->wl.proxy_set_queue(w->wl_data_source, w->wl_clip_queue);
            }
            w->wl.proxy_add_listener(w->wl_data_source, (void (**)(void))&bpn_wl_data_source_listener, w);
            w->wl.proxy_marshal(w->wl_data_source, 0u, "text/plain;charset=utf-8");
            w->wl.proxy_marshal(w->wl_data_source, 0u, "UTF8_STRING");
            w->wl.proxy_marshal(w->wl_data_source, 0u, "text/plain");
            w->wl.proxy_marshal(w->wl_data_source, 0u, bpn_wl_ensure_own_mime());
            w->wl.proxy_marshal(w->wl_data_device, 1u, w->wl_data_source, w->wl_last_input_serial);
            g_wl_clip_own_seq = ++g_wl_clip_seq;
            if (w->wl.display_flush) w->wl.display_flush(w->wl_display);
        }
    }
#endif
    return 1u;
#endif
}
