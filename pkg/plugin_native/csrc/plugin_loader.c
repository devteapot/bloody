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
    int is_builtin_mock;
    BpnDynLib lib;
    void *user_ctx;
    BpnFnMeta fn_meta;
    BpnFnInit fn_init;
    BpnFnStep fn_step;
    BpnFnEvent fn_event;
    BpnFnShutdown fn_shutdown;
    uint64_t step_count;
    uint64_t event_count;
    char meta_buf[512];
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

static void builtin_mock_shutdown(void *ctx) {
    free(ctx);
}

static uint64_t alloc_slot(void) {
    for (uint32_t i = 0; i < BPN_MAX_DYN_PLUGINS; i++) {
        if (!g_slots[i].active) {
            memset(&g_slots[i], 0, sizeof(BpnDynSlot));
            g_slots[i].active = 1;
            return (uint64_t)(i + 1u);
        }
    }
    return 0u;
}

static BpnDynSlot *get_slot(uint64_t handle) {
    if (handle == 0u || handle > BPN_MAX_DYN_PLUGINS) return NULL;
    BpnDynSlot *s = &g_slots[handle - 1u];
    return s->active ? s : NULL;
}

uint64_t bpn_dyn_load(const uint8_t *path_ptr, uint64_t path_len) {
    if (!path_ptr || path_len == 0u || path_len >= 1024u) return 0u;
    char path[1024];
    memcpy(path, path_ptr, (size_t)path_len);
    path[path_len] = '\0';

    if (strcmp(path, ":builtin_mock:") == 0) {
        uint64_t h = alloc_slot();
        BpnDynSlot *s = get_slot(h);
        if (!s) return 0u;
        s->is_builtin_mock = 1;
        s->fn_meta = builtin_mock_meta;
        s->fn_init = builtin_mock_init;
        s->fn_step = builtin_mock_step;
        s->fn_event = builtin_mock_event;
        s->fn_shutdown = builtin_mock_shutdown;
        const char *m = s->fn_meta();
        if (m) snprintf(s->meta_buf, sizeof(s->meta_buf), "%s", m);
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
    const char *m = fn_meta();
    if (m) snprintf(s->meta_buf, sizeof(s->meta_buf), "%s", m);
    return h;
}

uint32_t bpn_dyn_meta_copy(uint64_t handle, uint8_t *out_ptr, uint64_t out_cap) {
    BpnDynSlot *s = get_slot(handle);
    if (!s || !out_ptr || out_cap == 0u) return 0u;
    size_t len = strlen(s->meta_buf);
    if (len > (size_t)out_cap) len = (size_t)out_cap;
    memcpy(out_ptr, s->meta_buf, len);
    return (uint32_t)len;
}

uint32_t bpn_dyn_init(uint64_t handle) {
    BpnDynSlot *s = get_slot(handle);
    if (!s) return 0u;
    if (s->fn_init && !s->user_ctx) {
        s->user_ctx = s->fn_init();
    }
    return 1u;
}

void bpn_dyn_step(uint64_t handle, uint32_t stage, uint64_t tick, float dt) {
    BpnDynSlot *s = get_slot(handle);
    if (!s || !s->fn_step) return;
    s->fn_step(s->user_ctx, stage, tick, dt);
    s->step_count += 1u;
}

uint32_t bpn_dyn_event(uint64_t handle, const uint8_t *json_ptr, uint64_t json_len) {
    BpnDynSlot *s = get_slot(handle);
    if (!s || !s->fn_event || !json_ptr) return 0u;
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
    if (s->fn_shutdown && s->user_ctx) {
        s->fn_shutdown(s->user_ctx);
        s->user_ctx = NULL;
    }
    if (s->lib) {
        bpn_os_close(s->lib);
        s->lib = NULL;
    }
    s->active = 0;
}
