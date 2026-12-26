#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
typedef HMODULE BpnDynLib;
static BpnDynLib bpn_os_open(const char *path) { return LoadLibraryA(path); }
static void *bpn_os_sym(BpnDynLib h, const char *name) { return (void *)GetProcAddress(h, name); }
static void bpn_os_close(BpnDynLib h) { if (h) FreeLibrary(h); }
#else
#include <dlfcn.h>
typedef void *BpnDynLib;
static BpnDynLib bpn_os_open(const char *path) { return dlopen(path, RTLD_NOW | RTLD_LOCAL); }
static void *bpn_os_sym(BpnDynLib h, const char *name) { return dlsym(h, name); }
static void bpn_os_close(BpnDynLib h) { if (h) dlclose(h); }
#endif

typedef const char *(*BpnFnMeta)(void);
typedef void *(*BpnFnInit)(void);
typedef void (*BpnFnStep)(void *ctx, uint32_t stage, uint64_t tick, float dt);
typedef uint32_t (*BpnFnEvent)(void *ctx, const char *event_json, uint32_t len);
typedef void (*BpnFnShutdown)(void *ctx);

typedef struct {
    int active;
    uint32_t generation;
    int is_builtin_mock;
    int init_state;
    BpnDynLib lib;
    void *user_ctx;
    BpnFnMeta fn_meta;
    BpnFnInit fn_init;
    BpnFnStep fn_step;
    BpnFnEvent fn_event;
    BpnFnShutdown fn_shutdown;
    uint64_t step_count;
    uint64_t event_count;
    char *meta_buf;
    size_t meta_len;
} BpnDynSlot;

#define BPN_MAX_DYN_PLUGINS 32
static BpnDynSlot g_slots[BPN_MAX_DYN_PLUGINS];

static const char *builtin_mock_meta(void) {
    return "{\"id\":\"native.sdk_mock\",\"name\":\"Native SDK Mock\",\"version\":\"0.1\"}";
}

static void *builtin_mock_init(void) {
    uint64_t *state = (uint64_t *)calloc(2, sizeof(uint64_t));
    return (void *)state;
}

static void builtin_mock_step(void *ctx, uint32_t stage, uint64_t tick, float dt) {
    (void)stage;
    (void)tick;
    (void)dt;
    if (ctx) {
        uint64_t *state = (uint64_t *)ctx;
        state[0] += 1u;
    }
}

static uint32_t builtin_mock_event(void *ctx, const char *event_json, uint32_t len) {
    (void)event_json;
    if (ctx && len > 0u) {
        uint64_t *state = (uint64_t *)ctx;
        state[1] += 1u;
        return 1u;
    }
    return 0u;
}

static const char *builtin_mock_long_meta(void) {
    return "{\"id\":\"native.long_meta_sdk\","
           "\"name\":\"Native SDK Long Metadata Regression Plugin\","
           "\"version\":\"2.3.4\","
           "\"description\":\""
           "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
           "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
           "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
           "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
           "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
           "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
           "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
           "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\"}";
}

static void *builtin_mock_fail_init(void) {
    return NULL;
}

static void builtin_mock_shutdown(void *ctx) {
    free(ctx);
}

static void store_meta(BpnDynSlot *s, const char *m) {
    free(s->meta_buf);
    s->meta_buf = NULL;
    s->meta_len = 0;
    if (!m) return;
    size_t len = strlen(m);
    if (len > 0x7FFFFFFFu) len = 0x7FFFFFFFu;
    char *copy = (char *)malloc(len + 1u);
    if (!copy) return;
    memcpy(copy, m, len);
    copy[len] = '\0';
    s->meta_buf = copy;
    s->meta_len = len;
}

static uint64_t alloc_slot(void) {
    for (uint32_t i = 0; i < BPN_MAX_DYN_PLUGINS; i++) {
        if (!g_slots[i].active) {
            uint32_t gen = g_slots[i].generation + 1u;
            if (gen == 0u) gen = 1u;
            memset(&g_slots[i], 0, sizeof(BpnDynSlot));
            g_slots[i].active = 1;
            g_slots[i].generation = gen;
            return ((uint64_t)gen << 32) | (uint64_t)(i + 1u);
        }
    }
    return 0u;
}

static BpnDynSlot *get_slot(uint64_t handle) {
    uint32_t idx = (uint32_t)(handle & 0xFFFFFFFFu);
    uint32_t gen = (uint32_t)(handle >> 32);
    if (idx == 0u || idx > BPN_MAX_DYN_PLUGINS || gen == 0u) return NULL;
    BpnDynSlot *s = &g_slots[idx - 1u];
    return (s->active && s->generation == gen) ? s : NULL;
}

uint64_t bpn_dyn_load(const uint8_t *path_ptr, uint64_t path_len) {
    if (!path_ptr || path_len == 0u || path_len >= 1024u) return 0u;
    if (memchr(path_ptr, 0, (size_t)path_len)) return 0u;
    char path[1024];
    memcpy(path, path_ptr, (size_t)path_len);
    path[path_len] = '\0';

    if (strcmp(path, ":builtin_mock:") == 0 ||
        strcmp(path, ":builtin_mock_long_meta:") == 0 ||
        strcmp(path, ":builtin_mock_fail_init:") == 0) {
        uint64_t h = alloc_slot();
        BpnDynSlot *s = get_slot(h);
        if (!s) return 0u;
        s->is_builtin_mock = 1;
        s->fn_meta = (strcmp(path, ":builtin_mock_long_meta:") == 0)
            ? builtin_mock_long_meta : builtin_mock_meta;
        s->fn_init = (strcmp(path, ":builtin_mock_fail_init:") == 0)
            ? builtin_mock_fail_init : builtin_mock_init;
        s->fn_step = builtin_mock_step;
        s->fn_event = builtin_mock_event;
        s->fn_shutdown = builtin_mock_shutdown;
        store_meta(s, s->fn_meta());
        return h;
    }

    BpnDynLib lib = bpn_os_open(path);
    if (!lib) return 0u;

    BpnFnMeta fn_meta = (BpnFnMeta)bpn_os_sym(lib, "bloody_plugin_meta");
    BpnFnInit fn_init = (BpnFnInit)bpn_os_sym(lib, "bloody_plugin_init");
    BpnFnStep fn_step = (BpnFnStep)bpn_os_sym(lib, "bloody_plugin_step");
    BpnFnEvent fn_event = (BpnFnEvent)bpn_os_sym(lib, "bloody_plugin_event");
    BpnFnShutdown fn_shutdown = (BpnFnShutdown)bpn_os_sym(lib, "bloody_plugin_shutdown");
    if (!fn_meta || !fn_step) {
        bpn_os_close(lib);
        return 0u;
    }

    uint64_t h = alloc_slot();
    BpnDynSlot *s = get_slot(h);
    if (!s) {
        bpn_os_close(lib);
        return 0u;
    }
    s->lib = lib;
    s->fn_meta = fn_meta;
    s->fn_init = fn_init;
    s->fn_step = fn_step;
    s->fn_event = fn_event;
    s->fn_shutdown = fn_shutdown;
    store_meta(s, fn_meta());
    return h;
}

uint32_t bpn_dyn_meta_copy(uint64_t handle, uint8_t *out_ptr, uint64_t out_cap) {
    BpnDynSlot *s = get_slot(handle);
    if (!s || !s->meta_buf) return 0u;
    if (out_ptr && out_cap > 0u) {
        size_t n = s->meta_len;
        if (n > (size_t)out_cap) n = (size_t)out_cap;
        memcpy(out_ptr, s->meta_buf, n);
    }
    return (uint32_t)s->meta_len;
}

uint32_t bpn_dyn_init(uint64_t handle) {
    BpnDynSlot *s = get_slot(handle);
    if (!s) return 0u;
    if (s->init_state == 1) return 1u;
    if (s->init_state == -1) return 0u;
    if (!s->fn_init) {
        s->init_state = 1;
        return 1u;
    }
    s->user_ctx = s->fn_init();
    if (!s->user_ctx) {
        s->init_state = -1;
        return 0u;
    }
    s->init_state = 1;
    return 1u;
}

void bpn_dyn_step(uint64_t handle, uint32_t stage, uint64_t tick, float dt) {
    BpnDynSlot *s = get_slot(handle);
    if (!s || !s->fn_step) return;
    if (s->fn_init && s->init_state != 1) return;
    s->fn_step(s->user_ctx, stage, tick, dt);
    s->step_count += 1u;
}

uint32_t bpn_dyn_event(uint64_t handle, const uint8_t *json_ptr, uint64_t json_len) {
    BpnDynSlot *s = get_slot(handle);
    if (!s || !s->fn_event || !json_ptr || json_len > UINT32_MAX) return 0u;
    if (s->fn_init && s->init_state != 1) return 0u;
    uint32_t ok = s->fn_event(s->user_ctx, (const char *)json_ptr, (uint32_t)json_len);
    if (ok) s->event_count += 1u;
    return ok;
}

uint64_t bpn_dyn_step_count(uint64_t handle) {
    BpnDynSlot *s = get_slot(handle);
    return s ? s->step_count : 0u;
}

uint64_t bpn_dyn_event_count(uint64_t handle) {
    BpnDynSlot *s = get_slot(handle);
    return s ? s->event_count : 0u;
}

void bpn_dyn_unload(uint64_t handle) {
    BpnDynSlot *s = get_slot(handle);
    if (!s) return;
    BpnDynSlot dead = *s;
    uint32_t next_gen = s->generation + 1u;
    if (next_gen == 0u) next_gen = 1u;
    memset(s, 0, sizeof(BpnDynSlot));
    s->active = 0;
    s->generation = next_gen;
    if (dead.fn_shutdown && dead.init_state == 1) {
        dead.fn_shutdown(dead.user_ctx);
    }
    free(dead.meta_buf);
    if (dead.lib) {
        bpn_os_close(dead.lib);
    }
}
