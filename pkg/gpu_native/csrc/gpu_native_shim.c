/*
 * Native shim validation boundary:
 *
 * gpu_native_shim.c guards only against:
 * 1. C memory unsafety, null/foreign/dead handles, malformed byte buffers, and
 *    fixed stack-array overflows.
 * 2. Inputs that trigger confirmed wgpu-native process aborts: unknown usage
 *    bits or enum codes, non-depth depth_format on render pipelines, zero
 *    sizes/strides/view counts where wgpu-native panics, and invalid calls
 *    that cause fatal wgpuQueueSubmit aborts outside error scopes.
 * 3. Shim-transformed invariants invisible to wgpu-native (logical_size,
 *    shim-added CopySrc, emulated CPU QueryResolve) and WebGPU descriptor
 *    translation (such as 2D render_view and DepthOnly sample_view).
 *
 * Delegate all other ordinary WebGPU specification validation to wgpu-native
 * validation error scopes.
 */

#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <stdatomic.h>
#include <time.h>
#include <webgpu/webgpu.h>
#include <webgpu/wgpu.h>

#define BGN_MAX_SURFACES 8u
#define BGN_DEFAULT_MAX_TEXTURE_DIM_2D 8192u

#define BGN_BUF_MAP_READ      0x0001u
#define BGN_BUF_MAP_WRITE     0x0002u
#define BGN_BUF_COPY_SRC      0x0004u
#define BGN_BUF_COPY_DST      0x0008u
#define BGN_BUF_INDEX         0x0010u
#define BGN_BUF_VERTEX        0x0020u
#define BGN_BUF_UNIFORM       0x0040u
#define BGN_BUF_STORAGE       0x0080u
#define BGN_BUF_INDIRECT      0x0100u
#define BGN_BUF_QUERY_RESOLVE 0x0200u
#define BGN_BUF_VALID_USAGE ( \
    (uint64_t)BGN_BUF_MAP_READ | (uint64_t)BGN_BUF_MAP_WRITE | \
    (uint64_t)BGN_BUF_COPY_SRC | (uint64_t)BGN_BUF_COPY_DST | \
    (uint64_t)BGN_BUF_INDEX | (uint64_t)BGN_BUF_VERTEX | \
    (uint64_t)BGN_BUF_UNIFORM | (uint64_t)BGN_BUF_STORAGE | \
    (uint64_t)BGN_BUF_INDIRECT | (uint64_t)BGN_BUF_QUERY_RESOLVE)

#define BGN_TEX_COPY_SRC          0x0001ULL
#define BGN_TEX_COPY_DST          0x0002ULL
#define BGN_TEX_SAMPLED           0x0004ULL
#define BGN_TEX_STORAGE           0x0008ULL
#define BGN_TEX_RENDER_ATTACHMENT 0x0010ULL
#define BGN_TEX_SWAPCHAIN_DEFAULT (BGN_TEX_RENDER_ATTACHMENT | BGN_TEX_COPY_SRC | BGN_TEX_COPY_DST)

#define BGN_READBACK_PENDING  (UINT64_MAX - 1u)
#define BGN_READBACK_ERROR    UINT64_MAX

static _Atomic uint64_t g_next_device_gen = 1;
static _Atomic uint64_t g_next_handle_id = 1;

typedef struct BgnCallbackState {
    _Atomic uint32_t refcount;
    _Atomic uint32_t lost_ref_claimed;
    _Atomic uint32_t error_count;
    _Atomic uint32_t reported_error_count;
    _Atomic uint32_t device_lost;
    _Atomic uint32_t shutting_down;
    _Atomic uint64_t completed_seq;
    _Atomic uint32_t msg_lock;
    uint32_t last_error_kind;
    char last_error_msg[1024];
    char uncaptured_error_msg[1024];
} BgnCallbackState;

typedef struct BgnHandleSlot {
    uint64_t id;
    void *ptr;
} BgnHandleSlot;

typedef struct BgnHandleTable {
    BgnHandleSlot *slots;
    uint32_t cap;
    uint32_t count;
    uint32_t tombstones;
    uint64_t next_id;
} BgnHandleTable;

static uint64_t bgn_hash_u64(uint64_t x) {
    x += 0x9e3779b97f4a7c15ULL;
    x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9ULL;
    x = (x ^ (x >> 27)) * 0x94d049bb133111ebULL;
    return x ^ (x >> 31);
}

static int bgn_ht_rehash(BgnHandleTable *ht, uint32_t new_cap) {
    if (!ht || new_cap < 64u || (new_cap & (new_cap - 1u)) != 0u) return 0;
    BgnHandleSlot *ns = (BgnHandleSlot *)calloc((size_t)new_cap, sizeof(BgnHandleSlot));
    if (!ns) return 0;
    uint32_t mask = new_cap - 1u;
    for (uint32_t i = 0u; i < ht->cap; ++i) {
        uint64_t id = ht->slots[i].id;
        if (id != 0u && id != UINT64_MAX) {
            uint32_t idx = (uint32_t)(bgn_hash_u64(id) & (uint64_t)mask);
            while (ns[idx].id != 0u) {
                idx = (idx + 1u) & mask;
            }
            ns[idx].id = id;
            ns[idx].ptr = ht->slots[i].ptr;
        }
    }
    free(ht->slots);
    ht->slots = ns;
    ht->cap = new_cap;
    ht->tombstones = 0u;
    return 1;
}

static uint64_t bgn_ht_insert(BgnHandleTable *ht, void *ptr) {
    if (!ht || !ptr) return 0u;
    if (ht->cap == 0u || (ht->count + ht->tombstones + 1u) * 2u >= ht->cap) {
        uint32_t next_cap = ht->cap == 0u ? 64u : ((ht->count + 1u) * 4u <= ht->cap ? ht->cap : ht->cap * 2u);
        if (next_cap < ht->cap || !bgn_ht_rehash(ht, next_cap)) return 0u;
    }
    uint64_t id = atomic_fetch_add_explicit(&g_next_handle_id, 1u, memory_order_relaxed);
    if (id == 0u || id == UINT64_MAX) return 0u;
    uint32_t mask = ht->cap - 1u;
    uint32_t idx = (uint32_t)(bgn_hash_u64(id) & (uint64_t)mask);
    while (ht->slots[idx].id != 0u && ht->slots[idx].id != UINT64_MAX) {
        idx = (idx + 1u) & mask;
    }
    if (ht->slots[idx].id == UINT64_MAX) {
        ht->tombstones -= 1u;
    }
    ht->slots[idx].id = id;
    ht->slots[idx].ptr = ptr;
    ht->count += 1u;
    return id;
}

static void *bgn_ht_get(const BgnHandleTable *ht, uint64_t id) {
    if (!ht || !ht->slots || ht->cap == 0u || id == 0u || id == UINT64_MAX) return NULL;
    uint32_t mask = ht->cap - 1u;
    uint32_t idx = (uint32_t)(bgn_hash_u64(id) & (uint64_t)mask);
    for (uint32_t probes = 0u; probes < ht->cap; ++probes) {
        uint64_t cur = ht->slots[idx].id;
        if (cur == 0u) return NULL;
        if (cur == id) return ht->slots[idx].ptr;
        idx = (idx + 1u) & mask;
    }
    return NULL;
}

static void *bgn_ht_remove(BgnHandleTable *ht, uint64_t id) {
    if (!ht || !ht->slots || ht->cap == 0u || id == 0u || id == UINT64_MAX) return NULL;
    uint32_t mask = ht->cap - 1u;
    uint32_t idx = (uint32_t)(bgn_hash_u64(id) & (uint64_t)mask);
    for (uint32_t probes = 0u; probes < ht->cap; ++probes) {
        uint64_t cur = ht->slots[idx].id;
        if (cur == 0u) return NULL;
        if (cur == id) {
            void *ptr = ht->slots[idx].ptr;
            ht->slots[idx].id = UINT64_MAX;
            ht->slots[idx].ptr = NULL;
            ht->count -= 1u;
            ht->tombstones += 1u;
            return ptr;
        }
        idx = (idx + 1u) & mask;
    }
    return NULL;
}

typedef struct BgnBuffer {
    WGPUBuffer buf;
    uint64_t logical_size;
    uint64_t alloc_size;
    uint32_t usage;
    uint32_t map_active;
} BgnBuffer;

typedef struct BgnTexture {
    WGPUTexture texture;
    WGPUTextureView view;
    WGPUTextureView sample_view;
    WGPUTextureView render_view;
    uint32_t width;
    uint32_t height;
    uint32_t format;
    uint32_t mip_levels;
    uint32_t array_layers;
    uint32_t sample_count;
    uint32_t is_swapchain;
    uint64_t usage;
} BgnTexture;

static WGPUTextureView bgn_attachment_view(const BgnTexture *t) {
    if (!t) return NULL;
    return t->render_view ? t->render_view : t->view;
}

static WGPUTextureView bgn_binding_view(const BgnTexture *t) {
    if (!t) return NULL;
    return t->sample_view ? t->sample_view : t->view;
}

typedef struct BgnSurfaceSlot {
    WGPUSurface surface;
    uint32_t width;
    uint32_t height;
    uint32_t format;
    uint32_t configured;
    uint64_t configured_usage;
    WGPUTexture current_tex;
    uint64_t current_tex_id;
    BgnTexture bgn_tex;
} BgnSurfaceSlot;

typedef struct BgnDevice {
    WGPUInstance instance;
    WGPUAdapter adapter;
    WGPUDevice device;
    WGPUQueue queue;
    WGPUSampler sampler_linear;
    WGPUSampler sampler_nearest;
    WGPUSampler sampler_linear_clamp;
    WGPUSampler sampler_nearest_clamp;
    WGPUSampler sampler_comparison;
    BgnSurfaceSlot surfaces[BGN_MAX_SURFACES];
    uint32_t active_surface;
    uint32_t backend_type;
    uint32_t adapter_type;
    uint32_t vendor_id;
    uint32_t device_id;
    char adapter_name[128];
    uint32_t last_acquire_status;
    uint64_t device_gen;
    BgnCallbackState *cb;
    uint32_t has_polygon_mode_line;
    uint32_t has_texture_compression_bc;
    uint32_t has_texture_compression_etc2;
    uint32_t has_texture_compression_astc;
    uint32_t has_timestamp_query;
    uint32_t has_timestamp_inside_encoders;
    uint32_t min_uniform_align;
    uint32_t min_storage_align;
    uint64_t last_cpu_ts_ns;
    uint64_t submit_seq;
    BgnHandleTable tex_table;
    BgnHandleTable bgl_table;
    BgnHandleTable bg_table;
    BgnHandleTable enc_table;
    BgnHandleTable cmd_table;
    BgnHandleTable buf_table;
    BgnHandleTable shader_table;
    BgnHandleTable rpipe_table;
    BgnHandleTable cpipe_table;
    BgnHandleTable bgb_table;
    BgnHandleTable rpass_table;
    BgnHandleTable cpass_table;
    BgnHandleTable rb_table;
    BgnHandleTable qs_table;
} BgnDevice;

typedef struct BgnCpuTsOp {
    uint32_t kind;
    uint64_t qs_id;
    uint32_t first_query;
    uint32_t query_count;
    uint64_t dst_buf_id;
    uint64_t dst_offset;
    WGPUBuffer staging_buf;
} BgnCpuTsOp;

typedef struct BgnEncoder {
    BgnDevice *dev;
    WGPUCommandEncoder encoder;
    uint32_t had_error;
    uint32_t err_kind;
    char err_msg[512];
    uint64_t *ref_tex_ids;
    uint32_t ref_tex_count;
    uint32_t ref_tex_cap;
    uint64_t *ref_buf_ids;
    uint32_t ref_buf_count;
    uint32_t ref_buf_cap;
    uint64_t *ref_qs_ids;
    uint32_t ref_qs_count;
    uint32_t ref_qs_cap;
    BgnCpuTsOp *cpu_ts_ops;
    uint32_t cpu_ts_count;
    uint32_t cpu_ts_cap;
} BgnEncoder;

typedef struct BgnCommandBuffer {
    WGPUCommandBuffer cmd;
    uint32_t err_kind;
    char err_msg[512];
    uint64_t *ref_tex_ids;
    uint32_t ref_tex_count;
    uint64_t *ref_buf_ids;
    uint32_t ref_buf_count;
    uint64_t *ref_qs_ids;
    uint32_t ref_qs_count;
    BgnCpuTsOp *cpu_ts_ops;
    uint32_t cpu_ts_count;
} BgnCommandBuffer;

typedef struct BgnQuerySet {
    BgnDevice *dev;
    WGPUQuerySet qs;
    uint32_t count;
    uint32_t is_gpu;
    uint64_t *cpu_timestamps;
} BgnQuerySet;

typedef struct BgnWorkTicket {
    BgnCallbackState *cb;
    uint64_t seq;
} BgnWorkTicket;

typedef struct BgnBglEntry {
    uint32_t binding;
    uint32_t kind;
} BgnBglEntry;

typedef struct BgnBindGroupLayout {
    WGPUBindGroupLayout layout;
    BgnBglEntry *entries;
    uint32_t entry_count;
} BgnBindGroupLayout;

typedef struct BgnBgEntry {
    uint32_t binding;
    uint32_t kind;
    uint64_t handle;
    uint64_t tex_id;
    uint64_t buf_id;
    uint64_t offset;
    uint64_t size;
} BgnBgEntry;

typedef struct BgnBindGroupBuilder {
    BgnDevice *dev;
    uint64_t layout_id;
    uint32_t count;
    uint32_t cap;
    BgnBgEntry *entries;
    uint32_t had_error;
    uint32_t err_kind;
    char err_msg[512];
} BgnBindGroupBuilder;

typedef struct BgnBindGroup {
    WGPUBindGroup bg;
    uint64_t *tex_ids;
    uint32_t tex_count;
    uint64_t *buf_ids;
    uint32_t buf_count;
} BgnBindGroup;

typedef struct BgnRenderPass {
    BgnEncoder *enc;
    WGPURenderPassEncoder pass;
    uint32_t has_active_pipe;
} BgnRenderPass;

typedef struct BgnComputePass {
    BgnEncoder *enc;
    WGPUComputePassEncoder pass;
    uint32_t has_active_pipe;
} BgnComputePass;

typedef struct BgnReadback {
    BgnDevice *dev;
    BgnCallbackState *cb;
    WGPUBuffer buf;
    uint64_t buf_id;
    uint64_t offset;
    uint64_t size;
    uint64_t map_offset;
    uint64_t map_size;
    _Atomic uint32_t refcount;
    _Atomic uint32_t done;
    _Atomic uint32_t status;
    _Atomic uint32_t unmapped;
    uint32_t map_active_held;
} BgnReadback;

static WGPUStringView bgn_sv(const uint8_t *ptr, size_t len) {
    WGPUStringView sv;
    sv.data = (const char *)ptr;
    sv.length = len;
    return sv;
}

static BgnCallbackState *bgn_cb_state_new(void) {
    BgnCallbackState *s = (BgnCallbackState *)calloc(1, sizeof(BgnCallbackState));
    if (!s) return NULL;
    atomic_init(&s->refcount, 1u);
    atomic_init(&s->lost_ref_claimed, 1u);
    atomic_init(&s->error_count, 0u);
    atomic_init(&s->reported_error_count, 0u);
    atomic_init(&s->device_lost, 0u);
    atomic_init(&s->shutting_down, 0u);
    atomic_init(&s->completed_seq, 0u);
    atomic_init(&s->msg_lock, 0u);
    return s;
}

static void bgn_cb_lock(BgnCallbackState *s) {
    while (atomic_exchange_explicit(&s->msg_lock, 1u, memory_order_acquire) != 0u) {
    }
}

static void bgn_cb_unlock(BgnCallbackState *s) {
    atomic_store_explicit(&s->msg_lock, 0u, memory_order_release);
}

static void bgn_cb_set_error_msg(BgnCallbackState *s, uint32_t kind, const char *data, size_t len) {
    if (!s) return;
    bgn_cb_lock(s);
    s->last_error_kind = kind;
    if (data && len > 0u) {
        size_t n = len < sizeof(s->last_error_msg) - 1u ? len : sizeof(s->last_error_msg) - 1u;
        memcpy(s->last_error_msg, data, n);
        s->last_error_msg[n] = '\0';
    } else {
        s->last_error_msg[0] = '\0';
    }
    bgn_cb_unlock(s);
}

static void bgn_cb_set_error_cstr(BgnCallbackState *s, uint32_t kind, const char *msg) {
    bgn_cb_set_error_msg(s, kind, msg, msg ? strlen(msg) : 0u);
}

static void bgn_cb_record_uncaptured_msg(BgnCallbackState *s, const char *data, size_t len) {
    if (!s) return;
    bgn_cb_lock(s);
    if (data && len > 0u) {
        size_t n = len < sizeof(s->uncaptured_error_msg) - 1u ? len : sizeof(s->uncaptured_error_msg) - 1u;
        memcpy(s->uncaptured_error_msg, data, n);
        s->uncaptured_error_msg[n] = '\0';
    } else {
        s->uncaptured_error_msg[0] = '\0';
    }
    atomic_fetch_add_explicit(&s->error_count, 1u, memory_order_acq_rel);
    bgn_cb_unlock(s);
}

static void bgn_cb_record_uncaptured_cstr(BgnCallbackState *s, const char *msg) {
    bgn_cb_record_uncaptured_msg(s, msg, msg ? strlen(msg) : 0u);
}

static void bgn_record_bad_state(BgnDevice *d, const char *msg) {
    if (d && d->cb) {
        bgn_cb_set_error_cstr(d->cb, 3u, msg);
        bgn_cb_record_uncaptured_cstr(d->cb, msg);
    }
}

static void bgn_cb_promote_and_record_error(BgnCallbackState *s, const char *fallback) {
    if (!s) return;
    bgn_cb_lock(s);
    const char *src = s->last_error_msg[0] != '\0' ? s->last_error_msg : fallback;
    if (src && src[0] != '\0') {
        size_t n = strlen(src);
        if (n >= sizeof(s->uncaptured_error_msg)) n = sizeof(s->uncaptured_error_msg) - 1u;
        memcpy(s->uncaptured_error_msg, src, n);
        s->uncaptured_error_msg[n] = '\0';
    } else {
        s->uncaptured_error_msg[0] = '\0';
    }
    atomic_fetch_add_explicit(&s->error_count, 1u, memory_order_acq_rel);
    bgn_cb_unlock(s);
}

static void bgn_cb_clear_error_msg(BgnCallbackState *s) {
    if (!s) return;
    bgn_cb_lock(s);
    s->last_error_kind = 0u;
    s->last_error_msg[0] = '\0';
    bgn_cb_unlock(s);
}

static void bgn_cb_copy_error_msg(BgnCallbackState *s, char *dst, size_t dst_cap) {
    if (!dst || dst_cap == 0u) return;
    dst[0] = '\0';
    if (!s) return;
    bgn_cb_lock(s);
    size_t n = strlen(s->last_error_msg);
    if (n >= dst_cap) n = dst_cap - 1u;
    if (n > 0u) memcpy(dst, s->last_error_msg, n);
    dst[n] = '\0';
    bgn_cb_unlock(s);
}

static void bgn_enc_fail(BgnEncoder *e, uint32_t kind, const char *msg) {
    if (!e) return;
    e->had_error = 1u;
    if (e->err_kind == 0u) {
        e->err_kind = kind ? kind : 1u;
        if (msg && msg[0] != '\0') {
            size_t n = strlen(msg);
            if (n >= sizeof(e->err_msg)) n = sizeof(e->err_msg) - 1u;
            memcpy(e->err_msg, msg, n);
            e->err_msg[n] = '\0';
        } else if (e->dev && e->dev->cb) {
            bgn_cb_copy_error_msg(e->dev->cb, e->err_msg, sizeof(e->err_msg));
        }
    }
}

static void bgn_enc_track_id(
    BgnEncoder *e,
    uint64_t **arr,
    uint32_t *count,
    uint32_t *cap,
    uint64_t id,
    const char *ovf_msg,
    const char *oom_msg)
{
    if (!e || id == 0u) return;
    for (uint32_t i = 0u; i < *count; ++i) {
        if ((*arr)[i] == id) return;
    }
    if (*count == *cap) {
        uint32_t next_cap = *cap == 0u ? 16u : *cap * 2u;
        if (next_cap <= *cap) {
            bgn_enc_fail(e, 1u, ovf_msg);
            return;
        }
        uint64_t *grown = (uint64_t *)realloc(*arr, (size_t)next_cap * sizeof(uint64_t));
        if (!grown) {
            bgn_enc_fail(e, 1u, oom_msg);
            return;
        }
        *arr = grown;
        *cap = next_cap;
    }
    (*arr)[(*count)++] = id;
}

static void bgn_enc_track_tex(BgnEncoder *e, uint64_t tex_id) {
    if (!e) return;
    bgn_enc_track_id(
        e, &e->ref_tex_ids, &e->ref_tex_count, &e->ref_tex_cap, tex_id,
        "encoder texture tracking overflow",
        "encoder texture tracking allocation failed");
}

static void bgn_enc_track_buf(BgnEncoder *e, uint64_t buf_id) {
    if (!e) return;
    bgn_enc_track_id(
        e, &e->ref_buf_ids, &e->ref_buf_count, &e->ref_buf_cap, buf_id,
        "encoder buffer tracking overflow",
        "encoder buffer tracking allocation failed");
}

static void bgn_enc_track_qs(BgnEncoder *e, uint64_t qs_id) {
    if (!e) return;
    bgn_enc_track_id(
        e, &e->ref_qs_ids, &e->ref_qs_count, &e->ref_qs_cap, qs_id,
        "encoder query set tracking overflow",
        "encoder query set tracking allocation failed");
}

static void bgn_free_cpu_ts_ops(BgnCpuTsOp *ops, uint32_t count) {
    if (!ops) return;
    for (uint32_t i = 0u; i < count; ++i) {
        if (ops[i].staging_buf) {
            wgpuBufferRelease(ops[i].staging_buf);
            ops[i].staging_buf = NULL;
        }
    }
    free(ops);
}

static int bgn_enc_push_cpu_ts_op(BgnEncoder *e, const BgnCpuTsOp *op) {
    if (!e || !op) return 0;
    if (e->cpu_ts_count == e->cpu_ts_cap) {
        uint32_t next_cap = e->cpu_ts_cap == 0u ? 8u : e->cpu_ts_cap * 2u;
        if (next_cap <= e->cpu_ts_cap) {
            bgn_enc_fail(e, 1u, "encoder timestamp op tracking overflow");
            return 0;
        }
        BgnCpuTsOp *grown = (BgnCpuTsOp *)realloc(e->cpu_ts_ops, (size_t)next_cap * sizeof(BgnCpuTsOp));
        if (!grown) {
            bgn_enc_fail(e, 1u, "encoder timestamp op allocation failed");
            return 0;
        }
        e->cpu_ts_ops = grown;
        e->cpu_ts_cap = next_cap;
    }
    e->cpu_ts_ops[e->cpu_ts_count++] = *op;
    return 1;
}

static void bgn_bg_free(BgnBindGroup *bg) {
    if (!bg) return;
    if (bg->bg) wgpuBindGroupRelease(bg->bg);
    free(bg->tex_ids);
    free(bg->buf_ids);
    free(bg);
}

static void bgn_enc_free(BgnEncoder *e) {
    if (!e) return;
    if (e->encoder) wgpuCommandEncoderRelease(e->encoder);
    free(e->ref_tex_ids);
    free(e->ref_buf_ids);
    free(e->ref_qs_ids);
    bgn_free_cpu_ts_ops(e->cpu_ts_ops, e->cpu_ts_count);
    free(e);
}

static void bgn_cmd_free(BgnCommandBuffer *cb) {
    if (!cb) return;
    if (cb->cmd) wgpuCommandBufferRelease(cb->cmd);
    free(cb->ref_tex_ids);
    free(cb->ref_buf_ids);
    free(cb->ref_qs_ids);
    bgn_free_cpu_ts_ops(cb->cpu_ts_ops, cb->cpu_ts_count);
    free(cb);
}

static void bgn_cb_state_ref(BgnCallbackState *s) {
    if (s) {
        atomic_fetch_add_explicit(&s->refcount, 1u, memory_order_relaxed);
    }
}

static void bgn_cb_state_unref(BgnCallbackState *s) {
    if (!s) return;
    if (atomic_fetch_sub_explicit(&s->refcount, 1u, memory_order_acq_rel) == 1u) {
        free(s);
    }
}

static void bgn_cb_state_retire_lost_ref(BgnCallbackState *s) {
    if (!s) return;
    if (atomic_exchange_explicit(&s->lost_ref_claimed, 1u, memory_order_acq_rel) == 0u) {
        bgn_cb_state_unref(s);
    }
}

static void bgn_cb_record_completed_seq(BgnCallbackState *s, uint64_t seq) {
    if (!s) return;
    uint64_t cur = atomic_load_explicit(&s->completed_seq, memory_order_acquire);
    while (seq > cur) {
        if (atomic_compare_exchange_weak_explicit(
                &s->completed_seq, &cur, seq, memory_order_release, memory_order_acquire)) {
            break;
        }
    }
}

static int bgn_device_is_lost(const BgnDevice *d) {
    if (!d || !d->cb) return 1;
    return atomic_load_explicit(&d->cb->device_lost, memory_order_acquire) != 0u ? 1 : 0;
}

static void bgn_readback_unref(BgnReadback *rb) {
    if (!rb) return;
    if (atomic_fetch_sub_explicit(&rb->refcount, 1u, memory_order_acq_rel) == 1u) {
        if (rb->buf) {
            uint32_t done = atomic_load_explicit(&rb->done, memory_order_acquire);
            uint32_t status = atomic_load_explicit(&rb->status, memory_order_relaxed);
            if (done && status == (uint32_t)WGPUMapAsyncStatus_Success &&
                atomic_exchange_explicit(&rb->unmapped, 1u, memory_order_acq_rel) == 0u) {
                wgpuBufferUnmap(rb->buf);
            }
            wgpuBufferRelease(rb->buf);
        }
        bgn_cb_state_unref(rb->cb);
        free(rb);
    }
}

/* Single atomic ownership state for adapter/device request callbacks:
 * 0 = PENDING, 1 = READY (handle owned by caller), 2 = CANCELLED (callback releases handle).
 */
typedef struct BgnHandleWait {
    _Atomic uint32_t refcount;
    _Atomic uint32_t state;
    uint32_t status;
    uint64_t handle;
    BgnCallbackState *cb;
} BgnHandleWait;

static BgnHandleWait *bgn_wait_new(BgnCallbackState *cb) {
    BgnHandleWait *w = (BgnHandleWait *)calloc(1, sizeof(BgnHandleWait));
    if (!w) return NULL;
    atomic_init(&w->refcount, 2u);
    atomic_init(&w->state, 0u);
    w->cb = cb;
    if (cb) bgn_cb_state_ref(cb);
    return w;
}

static void bgn_wait_unref(BgnHandleWait *w) {
    if (!w) return;
    if (atomic_fetch_sub_explicit(&w->refcount, 1u, memory_order_acq_rel) == 1u) {
        bgn_cb_state_unref(w->cb);
        free(w);
    }
}

static void on_adapter_cb(
    WGPURequestAdapterStatus status,
    WGPUAdapter adapter,
    WGPUStringView message,
    void *userdata1,
    void *userdata2)
{
    (void)message;
    (void)userdata2;
    BgnHandleWait *w = (BgnHandleWait *)userdata1;
    if (!w) {
        if (adapter) wgpuAdapterRelease(adapter);
        return;
    }
    w->status = (uint32_t)status;
    w->handle = (uint64_t)(uintptr_t)adapter;
    uint32_t expected = 0u;
    if (!atomic_compare_exchange_strong_explicit(
            &w->state, &expected, 1u, memory_order_acq_rel, memory_order_acquire)) {
        if (adapter) wgpuAdapterRelease(adapter);
        w->handle = 0;
    }
    bgn_wait_unref(w);
}

static void on_device_cb(
    WGPURequestDeviceStatus status,
    WGPUDevice device,
    WGPUStringView message,
    void *userdata1,
    void *userdata2)
{
    (void)message;
    (void)userdata2;
    BgnHandleWait *w = (BgnHandleWait *)userdata1;
    if (!w) {
        if (device) wgpuDeviceRelease(device);
        return;
    }
    w->status = (uint32_t)status;
    w->handle = (uint64_t)(uintptr_t)device;
    uint32_t expected = 0u;
    if (!atomic_compare_exchange_strong_explicit(
            &w->state, &expected, 1u, memory_order_acq_rel, memory_order_acquire)) {
        if (device) {
            wgpuDeviceRelease(device);
        }
        bgn_cb_state_retire_lost_ref(w->cb);
        w->handle = 0;
    }
    bgn_wait_unref(w);
}

static void on_device_lost(
    WGPUDevice const *device,
    WGPUDeviceLostReason reason,
    WGPUStringView message,
    void *userdata1,
    void *userdata2)
{
    (void)device;
    (void)userdata2;
    BgnCallbackState *s = (BgnCallbackState *)userdata1;
    if (s) {
        uint32_t shutting = atomic_load_explicit(&s->shutting_down, memory_order_acquire);
        atomic_store_explicit(&s->device_lost, 1u, memory_order_release);
        if (!shutting && reason != WGPUDeviceLostReason_Destroyed) {
            bgn_cb_record_uncaptured_msg(s, message.data, message.length);
            fprintf(stderr, "[gpu_native device lost %u] %.*s\n",
                    (unsigned)reason, (int)message.length, message.data ? message.data : "");
        }
        bgn_cb_state_retire_lost_ref(s);
    }
}

static void on_uncaptured_error(
    WGPUDevice const *device,
    WGPUErrorType type,
    WGPUStringView message,
    void *userdata1,
    void *userdata2)
{
    (void)device;
    (void)userdata2;
    BgnCallbackState *s = (BgnCallbackState *)userdata1;
    if (s) {
        bgn_cb_record_uncaptured_msg(s, message.data, message.length);
    }
    fprintf(stderr, "[gpu_native wgpu error %u] %.*s\n",
            (unsigned)type, (int)message.length, message.data ? message.data : "");
}

typedef struct BgnErrorScopeWait {
    volatile uint32_t done;
    volatile uint32_t had_error;
    BgnCallbackState *cb;
} BgnErrorScopeWait;

static void on_error_scope_pop(
    WGPUPopErrorScopeStatus status,
    WGPUErrorType type,
    WGPUStringView message,
    void *userdata1,
    void *userdata2)
{
    (void)userdata2;
    BgnErrorScopeWait *w = (BgnErrorScopeWait *)userdata1;
    int is_err = (status != WGPUPopErrorScopeStatus_Success || type != WGPUErrorType_NoError) ? 1 : 0;
    if (is_err && w && w->cb) {
        bgn_cb_set_error_msg(w->cb, 1u, message.data, message.length);
    }
    if (w) {
        w->had_error = (uint32_t)is_err;
        w->done = 1u;
    }
    if (is_err) {
        fprintf(stderr, "[gpu_native wgpu error %u] %.*s\n",
                (unsigned)type, (int)message.length, message.data ? message.data : "");
    }
}

static void bgn_push_validation_scope(BgnDevice *d) {
    if (d && d->device && !bgn_device_is_lost(d)) {
        bgn_cb_clear_error_msg(d->cb);
        wgpuDevicePushErrorScope(d->device, WGPUErrorFilter_Validation);
    }
}

static int bgn_pop_validation_scope(BgnDevice *d) {
    if (!d || !d->device || bgn_device_is_lost(d)) {
        if (d && d->cb) bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 1;
    }
    BgnErrorScopeWait w = {0u, 0u, d->cb};
    WGPUPopErrorScopeCallbackInfo cb = WGPU_POP_ERROR_SCOPE_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_AllowSpontaneous;
    cb.callback = on_error_scope_pop;
    cb.userdata1 = &w;
    wgpuDevicePopErrorScope(d->device, cb);
    if (!w.done) {
        (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
    }
    return w.had_error ? 1 : 0;
}

static void on_map_cb(
    WGPUMapAsyncStatus status,
    WGPUStringView message,
    void *userdata1,
    void *userdata2)
{
    (void)message;
    (void)userdata2;
    BgnReadback *rb = (BgnReadback *)userdata1;
    if (rb) {
        atomic_store_explicit(&rb->status, (uint32_t)status, memory_order_relaxed);
        atomic_store_explicit(&rb->done, 1u, memory_order_release);
        bgn_readback_unref(rb);
    }
}

static void on_queue_work_done(
    WGPUQueueWorkDoneStatus status,
    WGPUStringView message,
    void *userdata1,
    void *userdata2)
{
    (void)message;
    (void)userdata2;
    BgnWorkTicket *wt = (BgnWorkTicket *)userdata1;
    if (wt) {
        if (wt->cb) {
            if (status != WGPUQueueWorkDoneStatus_Success) {
                bgn_cb_record_uncaptured_cstr(wt->cb, "wgpu queue work failed");
            }
            bgn_cb_record_completed_seq(wt->cb, wt->seq);
            bgn_cb_state_unref(wt->cb);
        }
        free(wt);
    }
}

static WGPUTextureFormat map_tex_format(uint32_t fmt) {
    switch (fmt) {
        case 0: return WGPUTextureFormat_RGBA8Unorm;
        case 1: return WGPUTextureFormat_BGRA8Unorm;
        case 2: return WGPUTextureFormat_Depth32Float;
        case 3: return WGPUTextureFormat_RGBA16Float;
        case 4: return WGPUTextureFormat_RGBA8UnormSrgb;
        case 5: return WGPUTextureFormat_BGRA8UnormSrgb;
        case 6: return WGPUTextureFormat_R8Unorm;
        case 7: return WGPUTextureFormat_RG8Unorm;
        case 8: return WGPUTextureFormat_R32Float;
        case 9: return WGPUTextureFormat_RGBA32Float;
        case 10: return WGPUTextureFormat_Depth24PlusStencil8;
        case 11: return WGPUTextureFormat_BC1RGBAUnorm;
        case 12: return WGPUTextureFormat_BC3RGBAUnorm;
        case 13: return WGPUTextureFormat_BC4RUnorm;
        case 14: return WGPUTextureFormat_BC5RGUnorm;
        case 15: return WGPUTextureFormat_BC7RGBAUnorm;
        case 16: return WGPUTextureFormat_ETC2RGB8Unorm;
        case 17: return WGPUTextureFormat_ASTC4x4Unorm;
        default: return WGPUTextureFormat_RGBA8Unorm;
    }
}

static int bgn_try_map_tex_format(uint32_t fmt, WGPUTextureFormat *out_wf) {
    if (!out_wf || fmt > 17u) return 0;
    *out_wf = map_tex_format(fmt);
    return 1;
}

static int bgn_unmap_tex_format(WGPUTextureFormat wf, uint32_t *out_fmt) {
    if (!out_fmt) return 0;
    switch (wf) {
        case WGPUTextureFormat_RGBA8Unorm: *out_fmt = 0u; return 1;
        case WGPUTextureFormat_BGRA8Unorm: *out_fmt = 1u; return 1;
        case WGPUTextureFormat_Depth32Float: *out_fmt = 2u; return 1;
        case WGPUTextureFormat_RGBA16Float: *out_fmt = 3u; return 1;
        case WGPUTextureFormat_RGBA8UnormSrgb: *out_fmt = 4u; return 1;
        case WGPUTextureFormat_BGRA8UnormSrgb: *out_fmt = 5u; return 1;
        case WGPUTextureFormat_R8Unorm: *out_fmt = 6u; return 1;
        case WGPUTextureFormat_RG8Unorm: *out_fmt = 7u; return 1;
        case WGPUTextureFormat_R32Float: *out_fmt = 8u; return 1;
        case WGPUTextureFormat_RGBA32Float: *out_fmt = 9u; return 1;
        case WGPUTextureFormat_Depth24PlusStencil8: *out_fmt = 10u; return 1;
        case WGPUTextureFormat_BC1RGBAUnorm: *out_fmt = 11u; return 1;
        case WGPUTextureFormat_BC3RGBAUnorm: *out_fmt = 12u; return 1;
        case WGPUTextureFormat_BC4RUnorm: *out_fmt = 13u; return 1;
        case WGPUTextureFormat_BC5RGUnorm: *out_fmt = 14u; return 1;
        case WGPUTextureFormat_BC7RGBAUnorm: *out_fmt = 15u; return 1;
        case WGPUTextureFormat_ETC2RGB8Unorm: *out_fmt = 16u; return 1;
        case WGPUTextureFormat_ASTC4x4Unorm: *out_fmt = 17u; return 1;
        default: return 0;
    }
}

static int bgn_surface_handles_valid(uint32_t kind, uint64_t handle_a, uint64_t handle_b) {
    if (kind == 1u || kind == 2u || kind == 4u) {
        return (handle_a != 0u && handle_b != 0u) ? 1 : 0;
    }
    if (kind == 3u) {
        return handle_a != 0u ? 1 : 0;
    }
    return 0;
}

static WGPUSurface bgn_create_surface_from_handles(
    WGPUInstance instance,
    uint32_t kind,
    uint64_t handle_a,
    uint64_t handle_b)
{
    if (!instance || !bgn_surface_handles_valid(kind, handle_a, handle_b)) {
        return NULL;
    }

    WGPUSurfaceDescriptor sdesc = WGPU_SURFACE_DESCRIPTOR_INIT;
    WGPUSurfaceSourceWaylandSurface wl_src = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
    WGPUSurfaceSourceXlibWindow xlib_src = WGPU_SURFACE_SOURCE_XLIB_WINDOW_INIT;
    WGPUSurfaceSourceMetalLayer mtl_src = WGPU_SURFACE_SOURCE_METAL_LAYER_INIT;
    WGPUSurfaceSourceWindowsHWND hwnd_src = WGPU_SURFACE_SOURCE_WINDOWS_HWND_INIT;

    if (kind == 1u) {
        wl_src.display = (void *)(uintptr_t)handle_a;
        wl_src.surface = (void *)(uintptr_t)handle_b;
        sdesc.nextInChain = &wl_src.chain;
    } else if (kind == 2u) {
        xlib_src.display = (void *)(uintptr_t)handle_a;
        xlib_src.window = (uint64_t)handle_b;
        sdesc.nextInChain = &xlib_src.chain;
    } else if (kind == 3u) {
        mtl_src.layer = (void *)(uintptr_t)handle_a;
        sdesc.nextInChain = &mtl_src.chain;
    } else if (kind == 4u) {
        hwnd_src.hinstance = (void *)(uintptr_t)handle_a;
        hwnd_src.hwnd = (void *)(uintptr_t)handle_b;
        sdesc.nextInChain = &hwnd_src.chain;
    } else {
        return NULL;
    }

    return wgpuInstanceCreateSurface(instance, &sdesc);
}

static WGPUPresentMode bgn_pick_present_mode(
    const WGPUSurfaceCapabilities *caps,
    WGPUPresentMode preferred)
{
    int has_fifo = 0;
    for (size_t i = 0; i < caps->presentModeCount; ++i) {
        if (caps->presentModes[i] == preferred) {
            return preferred;
        }
        if (caps->presentModes[i] == WGPUPresentMode_Fifo) {
            has_fifo = 1;
        }
    }
    if (has_fifo) {
        return WGPUPresentMode_Fifo;
    }
    return caps->presentModes[0];
}

static uint32_t bgn_device_max_texture_dim_2d(const BgnDevice *d) {
    if (!d || !d->device) {
        return BGN_DEFAULT_MAX_TEXTURE_DIM_2D;
    }
    WGPULimits limits = WGPU_LIMITS_INIT;
    if (wgpuDeviceGetLimits(d->device, &limits) != WGPUStatus_Success ||
        limits.maxTextureDimension2D == 0u ||
        limits.maxTextureDimension2D == WGPU_LIMIT_U32_UNDEFINED) {
        return BGN_DEFAULT_MAX_TEXTURE_DIM_2D;
    }
    return limits.maxTextureDimension2D;
}

static int bgn_surface_dims_valid(const BgnDevice *d, uint32_t width, uint32_t height) {
    uint32_t max_dim = bgn_device_max_texture_dim_2d(d);
    return (width > 0u && height > 0u && width <= max_dim && height <= max_dim) ? 1 : 0;
}

static uint32_t bgn_configure_surface_slot(
    BgnDevice *d,
    BgnSurfaceSlot *slot,
    uint32_t width,
    uint32_t height,
    int explicit_format,
    uint32_t requested_fmt,
    uint32_t vsync,
    uint64_t requested_usage)
{
    if (!d || bgn_device_is_lost(d) || !d->adapter || !d->device || !slot || !slot->surface ||
        !bgn_surface_dims_valid(d, width, height) ||
        (requested_usage & BGN_TEX_RENDER_ATTACHMENT) == 0ULL) {
        return 0u;
    }

    WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
    WGPUStatus cap_status = wgpuSurfaceGetCapabilities(slot->surface, d->adapter, &caps);
    if (cap_status != WGPUStatus_Success) {
        if (caps.formats || caps.presentModes || caps.alphaModes) {
            wgpuSurfaceCapabilitiesFreeMembers(caps);
        }
        return 0u;
    }

    if (caps.formatCount == 0 || !caps.formats ||
        caps.presentModeCount == 0 || !caps.presentModes ||
        (caps.usages & WGPUTextureUsage_RenderAttachment) == 0) {
        wgpuSurfaceCapabilitiesFreeMembers(caps);
        return 0u;
    }

    WGPUTextureFormat chosen = WGPUTextureFormat_Undefined;
    uint32_t chosen_code = 0u;
    if (explicit_format) {
        WGPUTextureFormat req_wf = WGPUTextureFormat_Undefined;
        if (!bgn_try_map_tex_format(requested_fmt, &req_wf)) {
            wgpuSurfaceCapabilitiesFreeMembers(caps);
            return 0u;
        }
        int supported = 0;
        for (size_t i = 0; i < caps.formatCount; ++i) {
            if (caps.formats[i] == req_wf) {
                supported = 1;
                break;
            }
        }
        if (!supported) {
            wgpuSurfaceCapabilitiesFreeMembers(caps);
            return 0u;
        }
        chosen = req_wf;
        chosen_code = requested_fmt;
    } else {
        chosen = caps.formats[0];
        chosen_code = 0u;
        (void)bgn_unmap_tex_format(chosen, &chosen_code);
        int found_bgra = 0;
        for (size_t i = 0; i < caps.formatCount; ++i) {
            if (caps.formats[i] == WGPUTextureFormat_RGBA8Unorm) {
                chosen = WGPUTextureFormat_RGBA8Unorm;
                chosen_code = 0u;
                break;
            }
            if (!found_bgra && caps.formats[i] == WGPUTextureFormat_BGRA8Unorm) {
                chosen = WGPUTextureFormat_BGRA8Unorm;
                chosen_code = 1u;
                found_bgra = 1;
            }
        }
    }

    WGPUTextureUsage usage = WGPUTextureUsage_RenderAttachment;
    if ((caps.usages & WGPUTextureUsage_CopySrc) && (requested_usage & BGN_TEX_COPY_SRC)) {
        usage |= WGPUTextureUsage_CopySrc;
    }
    if ((caps.usages & WGPUTextureUsage_CopyDst) && (requested_usage & BGN_TEX_COPY_DST)) {
        usage |= WGPUTextureUsage_CopyDst;
    }

    WGPUPresentMode preferred_pm = vsync ? WGPUPresentMode_Fifo : WGPUPresentMode_Immediate;
    WGPUPresentMode present_mode = bgn_pick_present_mode(&caps, preferred_pm);

    wgpuSurfaceCapabilitiesFreeMembers(caps);

    WGPUSurfaceConfiguration cfg = WGPU_SURFACE_CONFIGURATION_INIT;
    cfg.device = d->device;
    cfg.format = chosen;
    cfg.usage = usage;
    cfg.width = width;
    cfg.height = height;
    cfg.presentMode = present_mode;
    cfg.alphaMode = WGPUCompositeAlphaMode_Auto;

    if (slot->current_tex_id != 0u) {
        (void)bgn_ht_remove(&d->tex_table, slot->current_tex_id);
        slot->current_tex_id = 0u;
    }
    if (slot->bgn_tex.view) {
        wgpuTextureViewRelease(slot->bgn_tex.view);
        slot->bgn_tex.view = NULL;
    }
    if (slot->current_tex) {
        wgpuTextureRelease(slot->current_tex);
        slot->current_tex = NULL;
    }
    slot->bgn_tex.texture = NULL;

    bgn_push_validation_scope(d);
    wgpuSurfaceConfigure(slot->surface, &cfg);
    int err = bgn_pop_validation_scope(d);
    if (err != 0) {
        return 0u;
    }

    slot->width = width;
    slot->height = height;
    slot->format = chosen_code;
    slot->configured = 1u;
    slot->configured_usage = (uint64_t)usage;
    return 1u;
}

static int bgn_format_is_depth(uint32_t fmt) {
    return (fmt == 2u || fmt == 10u) ? 1 : 0;
}

static int bgn_format_is_compressed_4x4(uint32_t fmt) {
    return (fmt >= 11u && fmt <= 17u) ? 1 : 0;
}

static void bgn_format_block_dim(uint32_t fmt, uint32_t *bw, uint32_t *bh) {
    if (bgn_format_is_compressed_4x4(fmt)) {
        if (bw) *bw = 4u;
        if (bh) *bh = 4u;
        return;
    }
    if (bw) *bw = 1u;
    if (bh) *bh = 1u;
}

static uint32_t bgn_format_block_bytes(uint32_t fmt) {
    switch (fmt) {
        case 6u: return 1u;
        case 7u: return 2u;
        case 3u: return 8u;
        case 9u: return 16u;
        case 11u: case 13u: case 16u: return 8u;
        case 12u: case 14u: case 15u: case 17u: return 16u;
        default: return 4u;
    }
}

static uint32_t bgn_mip_dim(uint32_t base, uint32_t mip) {
    if (mip >= 32u) return 1u;
    uint32_t d = base >> mip;
    return d == 0u ? 1u : d;
}

static uint32_t bgn_phys_dim(uint32_t dim, uint32_t block_dim) {
    if (block_dim <= 1u) return dim;
    if (dim > UINT32_MAX - (block_dim - 1u)) return 0u;
    return ((dim + block_dim - 1u) / block_dim) * block_dim;
}

static uint32_t bgn_texture_max_mip_levels(uint32_t width, uint32_t height) {
    uint32_t dim = width > height ? width : height;
    if (dim == 0u) return 0u;
    uint32_t levels = 1u;
    while (dim > 1u) {
        dim >>= 1u;
        levels += 1u;
    }
    return levels;
}

static int bgn_format_supports_storage(uint32_t fmt) {
    return (fmt == 0u || fmt == 3u || fmt == 8u || fmt == 9u) ? 1 : 0;
}

static uint64_t bgn_monotonic_ns(BgnDevice *d) {
    struct timespec ts;
    uint64_t ns = 0u;
    if (timespec_get(&ts, TIME_UTC) == TIME_UTC) {
        ns = (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
    }
    if (d) {
        if (ns <= d->last_cpu_ts_ns) {
            ns = d->last_cpu_ts_ns + 100ULL;
        }
        d->last_cpu_ts_ns = ns;
    }
    return ns;
}

static WGPUVertexFormat map_vert_format(uint32_t fmt) {
    switch (fmt) {
        case 0: return WGPUVertexFormat_Float32x2;
        case 1: return WGPUVertexFormat_Float32x3;
        case 2: return WGPUVertexFormat_Float32x4;
        case 3: return WGPUVertexFormat_Float32;
        case 4: return WGPUVertexFormat_Uint32x4;
        case 5: return WGPUVertexFormat_Unorm8x4;
        default: return WGPUVertexFormat_Float32x3;
    }
}

static void bgn_bgl_free(BgnBindGroupLayout *bgl) {
    if (!bgl) return;
    if (bgl->layout) wgpuBindGroupLayoutRelease(bgl->layout);
    free(bgl->entries);
    free(bgl);
}

static const BgnBglEntry *bgn_bgl_find_entry(const BgnBindGroupLayout *bgl, uint32_t binding) {
    if (!bgl) return NULL;
    for (uint32_t i = 0u; i < bgl->entry_count; ++i) {
        if (bgl->entries[i].binding == binding) {
            return &bgl->entries[i];
        }
    }
    return NULL;
}

static void bgn_release_surface_slot(BgnDevice *d, BgnSurfaceSlot *slot) {
    if (!slot) return;
    if (d && slot->current_tex_id != 0u) {
        (void)bgn_ht_remove(&d->tex_table, slot->current_tex_id);
        slot->current_tex_id = 0u;
    }
    if (slot->bgn_tex.view) {
        wgpuTextureViewRelease(slot->bgn_tex.view);
        slot->bgn_tex.view = NULL;
    }
    if (slot->current_tex) {
        wgpuTextureRelease(slot->current_tex);
        slot->current_tex = NULL;
    }
    slot->bgn_tex.texture = NULL;
    if (slot->surface) {
        if (slot->configured) {
            wgpuSurfaceUnconfigure(slot->surface);
        }
        wgpuSurfaceRelease(slot->surface);
        slot->surface = NULL;
    }
    memset(slot, 0, sizeof(*slot));
}

static void bgn_bgb_free(BgnBindGroupBuilder *bgb);
static void bgn_qs_free(BgnQuerySet *q);
static void bgn_readback_discard_ptr(BgnReadback *rb);

void bgn_shutdown(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    if (d->cb) {
        atomic_store_explicit(&d->cb->shutting_down, 1u, memory_order_release);
    }
    if (d->device) {
        (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
    }
    for (uint32_t i = 0; i < BGN_MAX_SURFACES; ++i) {
        bgn_release_surface_slot(d, &d->surfaces[i]);
    }
    if (d->rpass_table.slots) {
        for (uint32_t i = 0u; i < d->rpass_table.cap; ++i) {
            uint64_t id = d->rpass_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                BgnRenderPass *rp = (BgnRenderPass *)d->rpass_table.slots[i].ptr;
                if (rp) {
                    if (rp->pass) wgpuRenderPassEncoderRelease(rp->pass);
                    if (rp->enc) bgn_enc_free(rp->enc);
                    free(rp);
                }
            }
        }
        free(d->rpass_table.slots);
        d->rpass_table.slots = NULL;
    }
    if (d->cpass_table.slots) {
        for (uint32_t i = 0u; i < d->cpass_table.cap; ++i) {
            uint64_t id = d->cpass_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                BgnComputePass *cp = (BgnComputePass *)d->cpass_table.slots[i].ptr;
                if (cp) {
                    if (cp->pass) wgpuComputePassEncoderRelease(cp->pass);
                    if (cp->enc) bgn_enc_free(cp->enc);
                    free(cp);
                }
            }
        }
        free(d->cpass_table.slots);
        d->cpass_table.slots = NULL;
    }
    if (d->cmd_table.slots) {
        for (uint32_t i = 0u; i < d->cmd_table.cap; ++i) {
            uint64_t id = d->cmd_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                bgn_cmd_free((BgnCommandBuffer *)d->cmd_table.slots[i].ptr);
            }
        }
        free(d->cmd_table.slots);
        d->cmd_table.slots = NULL;
    }
    if (d->enc_table.slots) {
        for (uint32_t i = 0u; i < d->enc_table.cap; ++i) {
            uint64_t id = d->enc_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                bgn_enc_free((BgnEncoder *)d->enc_table.slots[i].ptr);
            }
        }
        free(d->enc_table.slots);
        d->enc_table.slots = NULL;
    }
    if (d->bgb_table.slots) {
        for (uint32_t i = 0u; i < d->bgb_table.cap; ++i) {
            uint64_t id = d->bgb_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                bgn_bgb_free((BgnBindGroupBuilder *)d->bgb_table.slots[i].ptr);
            }
        }
        free(d->bgb_table.slots);
        d->bgb_table.slots = NULL;
    }
    if (d->bg_table.slots) {
        for (uint32_t i = 0u; i < d->bg_table.cap; ++i) {
            uint64_t id = d->bg_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                bgn_bg_free((BgnBindGroup *)d->bg_table.slots[i].ptr);
            }
        }
        free(d->bg_table.slots);
        d->bg_table.slots = NULL;
    }
    if (d->rpipe_table.slots) {
        for (uint32_t i = 0u; i < d->rpipe_table.cap; ++i) {
            uint64_t id = d->rpipe_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                WGPURenderPipeline p = (WGPURenderPipeline)d->rpipe_table.slots[i].ptr;
                if (p) wgpuRenderPipelineRelease(p);
            }
        }
        free(d->rpipe_table.slots);
        d->rpipe_table.slots = NULL;
    }
    if (d->cpipe_table.slots) {
        for (uint32_t i = 0u; i < d->cpipe_table.cap; ++i) {
            uint64_t id = d->cpipe_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                WGPUComputePipeline p = (WGPUComputePipeline)d->cpipe_table.slots[i].ptr;
                if (p) wgpuComputePipelineRelease(p);
            }
        }
        free(d->cpipe_table.slots);
        d->cpipe_table.slots = NULL;
    }
    if (d->shader_table.slots) {
        for (uint32_t i = 0u; i < d->shader_table.cap; ++i) {
            uint64_t id = d->shader_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                WGPUShaderModule s = (WGPUShaderModule)d->shader_table.slots[i].ptr;
                if (s) wgpuShaderModuleRelease(s);
            }
        }
        free(d->shader_table.slots);
        d->shader_table.slots = NULL;
    }
    if (d->rb_table.slots) {
        for (uint32_t i = 0u; i < d->rb_table.cap; ++i) {
            uint64_t id = d->rb_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                bgn_readback_discard_ptr((BgnReadback *)d->rb_table.slots[i].ptr);
            }
        }
        free(d->rb_table.slots);
        d->rb_table.slots = NULL;
    }
    if (d->qs_table.slots) {
        for (uint32_t i = 0u; i < d->qs_table.cap; ++i) {
            uint64_t id = d->qs_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                bgn_qs_free((BgnQuerySet *)d->qs_table.slots[i].ptr);
            }
        }
        free(d->qs_table.slots);
        d->qs_table.slots = NULL;
    }
    if (d->buf_table.slots) {
        for (uint32_t i = 0u; i < d->buf_table.cap; ++i) {
            uint64_t id = d->buf_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                BgnBuffer *b = (BgnBuffer *)d->buf_table.slots[i].ptr;
                if (b) {
                    if (b->buf) wgpuBufferRelease(b->buf);
                    free(b);
                }
            }
        }
        free(d->buf_table.slots);
        d->buf_table.slots = NULL;
    }
    if (d->tex_table.slots) {
        for (uint32_t i = 0u; i < d->tex_table.cap; ++i) {
            uint64_t id = d->tex_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                BgnTexture *t = (BgnTexture *)d->tex_table.slots[i].ptr;
                if (t && !t->is_swapchain) {
                    if (t->sample_view) wgpuTextureViewRelease(t->sample_view);
                    if (t->render_view) wgpuTextureViewRelease(t->render_view);
                    if (t->view) wgpuTextureViewRelease(t->view);
                    if (t->texture) wgpuTextureRelease(t->texture);
                    free(t);
                }
            }
        }
        free(d->tex_table.slots);
        d->tex_table.slots = NULL;
    }
    if (d->bgl_table.slots) {
        for (uint32_t i = 0u; i < d->bgl_table.cap; ++i) {
            uint64_t id = d->bgl_table.slots[i].id;
            if (id != 0u && id != UINT64_MAX) {
                BgnBindGroupLayout *bgl = (BgnBindGroupLayout *)d->bgl_table.slots[i].ptr;
                bgn_bgl_free(bgl);
            }
        }
        free(d->bgl_table.slots);
        d->bgl_table.slots = NULL;
    }
    if (d->sampler_comparison) wgpuSamplerRelease(d->sampler_comparison);
    if (d->sampler_linear_clamp) wgpuSamplerRelease(d->sampler_linear_clamp);
    if (d->sampler_nearest_clamp) wgpuSamplerRelease(d->sampler_nearest_clamp);
    if (d->sampler_linear) wgpuSamplerRelease(d->sampler_linear);
    if (d->sampler_nearest) wgpuSamplerRelease(d->sampler_nearest);
    if (d->queue) wgpuQueueRelease(d->queue);
    if (d->device) wgpuDeviceRelease(d->device);
    if (d->adapter) wgpuAdapterRelease(d->adapter);
    if (d->instance) wgpuInstanceRelease(d->instance);
    if (d->cb) {
        bgn_cb_state_retire_lost_ref(d->cb);
        bgn_cb_state_unref(d->cb);
        d->cb = NULL;
    }
    free(d);
}

static int bgn_is_hardware_adapter(uint32_t adapter_type, uint32_t backend_type) {
    int type_ok = (adapter_type == (uint32_t)WGPUAdapterType_DiscreteGPU ||
                   adapter_type == (uint32_t)WGPUAdapterType_IntegratedGPU);
    int backend_ok = (backend_type == (uint32_t)WGPUBackendType_Vulkan ||
                      backend_type == (uint32_t)WGPUBackendType_Metal ||
                      backend_type == (uint32_t)WGPUBackendType_D3D12);
    return (type_ok && backend_ok) ? 1 : 0;
}

static int bgn_request_adapter_once(
    WGPUInstance instance,
    WGPUSurface compatible_surface,
    uint32_t force_fallback,
    WGPUAdapter *out_adapter)
{
    *out_adapter = NULL;
    BgnHandleWait *aw = bgn_wait_new(NULL);
    if (!aw) return 0;

    WGPURequestAdapterOptions aopts = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    aopts.backendType = WGPUBackendType_Undefined;
    aopts.powerPreference = WGPUPowerPreference_HighPerformance;
    aopts.forceFallbackAdapter = force_fallback ? WGPU_TRUE : WGPU_FALSE;
    aopts.compatibleSurface = compatible_surface;

    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_AllowSpontaneous;
    acb.callback = on_adapter_cb;
    acb.userdata1 = aw;
    wgpuInstanceRequestAdapter(instance, &aopts, acb);

    uint32_t expected = 0u;
    int got_ready = 0;
    if (!atomic_compare_exchange_strong_explicit(
            &aw->state, &expected, 2u, memory_order_acq_rel, memory_order_acquire)) {
        got_ready = (expected == 1u) ? 1 : 0;
    }
    int ok = 0;
    if (got_ready) {
        WGPUAdapter ad = (WGPUAdapter)(uintptr_t)aw->handle;
        if (aw->status == (uint32_t)WGPURequestAdapterStatus_Success && ad != NULL) {
            *out_adapter = ad;
            ok = 1;
        } else if (ad != NULL) {
            wgpuAdapterRelease(ad);
        }
    }
    bgn_wait_unref(aw);
    return ok;
}

static int bgn_init_adapter_and_device(
    BgnDevice *d,
    WGPUSurface compatible_surface,
    uint32_t force_fallback,
    uint32_t require_hardware)
{
    if (!d || !d->instance || !d->cb) return 0;
    if (force_fallback && require_hardware) return 0;

    WGPUAdapter adapter = NULL;
    if (!bgn_request_adapter_once(d->instance, compatible_surface, force_fallback, &adapter)) {
        if (!force_fallback && !require_hardware) {
            (void)bgn_request_adapter_once(d->instance, compatible_surface, 1u, &adapter);
        }
    }
    if (!adapter) {
        return 0;
    }
    d->adapter = adapter;

    WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
    if (wgpuAdapterGetInfo(d->adapter, &info) == WGPUStatus_Success) {
        d->backend_type = (uint32_t)info.backendType;
        d->adapter_type = (uint32_t)info.adapterType;
        d->vendor_id = info.vendorID;
        d->device_id = info.deviceID;
        if (info.device.data && info.device.length > 0) {
            size_t n = info.device.length;
            if (n >= sizeof(d->adapter_name)) {
                n = sizeof(d->adapter_name) - 1u;
            }
            memcpy(d->adapter_name, info.device.data, n);
            d->adapter_name[n] = '\0';
        }
        wgpuAdapterInfoFreeMembers(info);
    }

    if (require_hardware && !bgn_is_hardware_adapter(d->adapter_type, d->backend_type)) {
        return 0;
    }

    BgnHandleWait *dw = bgn_wait_new(d->cb);
    if (!dw) return 0;

    bgn_cb_state_ref(d->cb);
    atomic_store_explicit(&d->cb->lost_ref_claimed, 0u, memory_order_release);
    WGPUDeviceDescriptor ddesc = WGPU_DEVICE_DESCRIPTOR_INIT;
    ddesc.label = bgn_sv((const uint8_t *)"bloody_gpu_native", 17);
    ddesc.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
    ddesc.deviceLostCallbackInfo.callback = on_device_lost;
    ddesc.deviceLostCallbackInfo.userdata1 = d->cb;
    ddesc.uncapturedErrorCallbackInfo.callback = on_uncaptured_error;
    ddesc.uncapturedErrorCallbackInfo.userdata1 = d->cb;
    WGPUFeatureName req_features[8];
    size_t req_count = 0;
    if (wgpuAdapterHasFeature(d->adapter, (WGPUFeatureName)WGPUNativeFeature_PolygonModeLine)) {
        req_features[req_count++] = (WGPUFeatureName)WGPUNativeFeature_PolygonModeLine;
        d->has_polygon_mode_line = 1u;
    }
    if (wgpuAdapterHasFeature(d->adapter, WGPUFeatureName_TextureCompressionBC)) {
        req_features[req_count++] = WGPUFeatureName_TextureCompressionBC;
        d->has_texture_compression_bc = 1u;
    }
    if (wgpuAdapterHasFeature(d->adapter, WGPUFeatureName_TextureCompressionETC2)) {
        req_features[req_count++] = WGPUFeatureName_TextureCompressionETC2;
        d->has_texture_compression_etc2 = 1u;
    }
    if (wgpuAdapterHasFeature(d->adapter, WGPUFeatureName_TextureCompressionASTC)) {
        req_features[req_count++] = WGPUFeatureName_TextureCompressionASTC;
        d->has_texture_compression_astc = 1u;
    }
    if (wgpuAdapterHasFeature(d->adapter, WGPUFeatureName_TimestampQuery)) {
        req_features[req_count++] = WGPUFeatureName_TimestampQuery;
        d->has_timestamp_query = 1u;
        if (wgpuAdapterHasFeature(d->adapter, (WGPUFeatureName)WGPUNativeFeature_TimestampQueryInsideEncoders)) {
            req_features[req_count++] = (WGPUFeatureName)WGPUNativeFeature_TimestampQueryInsideEncoders;
            d->has_timestamp_inside_encoders = 1u;
        }
    }
    if (req_count > 0) {
        ddesc.requiredFeatureCount = req_count;
        ddesc.requiredFeatures = req_features;
    }
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_AllowSpontaneous;
    dcb.callback = on_device_cb;
    dcb.userdata1 = dw;
    wgpuAdapterRequestDevice(d->adapter, &ddesc, dcb);

    uint32_t expected = 0u;
    int got_ready = 0;
    if (!atomic_compare_exchange_strong_explicit(
            &dw->state, &expected, 2u, memory_order_acq_rel, memory_order_acquire)) {
        got_ready = (expected == 1u) ? 1 : 0;
    }
    WGPUDevice dev = NULL;
    if (got_ready) {
        WGPUDevice cand = (WGPUDevice)(uintptr_t)dw->handle;
        if (dw->status == (uint32_t)WGPURequestDeviceStatus_Success && cand != NULL) {
            dev = cand;
        } else {
            if (cand != NULL) {
                wgpuDeviceRelease(cand);
            }
            bgn_cb_state_retire_lost_ref(d->cb);
        }
    }
    bgn_wait_unref(dw);
    if (!dev) {
        return 0;
    }
    d->device = dev;
    d->min_uniform_align = 256u;
    d->min_storage_align = 256u;
    {
        WGPULimits limits = WGPU_LIMITS_INIT;
        if (wgpuDeviceGetLimits(d->device, &limits) == WGPUStatus_Success) {
            if (limits.minUniformBufferOffsetAlignment > 0u &&
                limits.minUniformBufferOffsetAlignment != WGPU_LIMIT_U32_UNDEFINED) {
                d->min_uniform_align = limits.minUniformBufferOffsetAlignment;
            }
            if (limits.minStorageBufferOffsetAlignment > 0u &&
                limits.minStorageBufferOffsetAlignment != WGPU_LIMIT_U32_UNDEFINED) {
                d->min_storage_align = limits.minStorageBufferOffsetAlignment;
            }
        }
    }
    d->queue = wgpuDeviceGetQueue(d->device);
    if (!d->queue) {
        return 0;
    }

    WGPUSamplerDescriptor sd = WGPU_SAMPLER_DESCRIPTOR_INIT;
    sd.addressModeU = WGPUAddressMode_Repeat;
    sd.addressModeV = WGPUAddressMode_Repeat;
    sd.addressModeW = WGPUAddressMode_Repeat;
    sd.magFilter = WGPUFilterMode_Linear;
    sd.minFilter = WGPUFilterMode_Linear;
    sd.mipmapFilter = WGPUMipmapFilterMode_Linear;
    sd.maxAnisotropy = 8;
    d->sampler_linear = wgpuDeviceCreateSampler(d->device, &sd);

    sd.magFilter = WGPUFilterMode_Nearest;
    sd.minFilter = WGPUFilterMode_Nearest;
    sd.mipmapFilter = WGPUMipmapFilterMode_Nearest;
    sd.maxAnisotropy = 1;
    d->sampler_nearest = wgpuDeviceCreateSampler(d->device, &sd);

    sd.addressModeU = WGPUAddressMode_ClampToEdge;
    sd.addressModeV = WGPUAddressMode_ClampToEdge;
    sd.addressModeW = WGPUAddressMode_ClampToEdge;
    sd.maxAnisotropy = 1;
    d->sampler_nearest_clamp = wgpuDeviceCreateSampler(d->device, &sd);

    sd.magFilter = WGPUFilterMode_Linear;
    sd.minFilter = WGPUFilterMode_Linear;
    sd.mipmapFilter = WGPUMipmapFilterMode_Linear;
    sd.maxAnisotropy = 8;
    d->sampler_linear_clamp = wgpuDeviceCreateSampler(d->device, &sd);

    sd.compare = WGPUCompareFunction_LessEqual;
    sd.maxAnisotropy = 1;
    d->sampler_comparison = wgpuDeviceCreateSampler(d->device, &sd);

    return 1;
}

static uint64_t bgn_init_internal(uint32_t force_fallback, uint32_t require_hardware) {
    BgnDevice *d = (BgnDevice *)calloc(1, sizeof(BgnDevice));
    if (!d) return 0;
    d->cb = bgn_cb_state_new();
    if (!d->cb) {
        free(d);
        return 0;
    }
    d->device_gen = atomic_fetch_add_explicit(&g_next_device_gen, 1u, memory_order_relaxed);

    WGPUInstanceDescriptor inst_desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    d->instance = wgpuCreateInstance(&inst_desc);
    if (!d->instance) {
        bgn_cb_state_unref(d->cb);
        free(d);
        return 0;
    }

    if (!bgn_init_adapter_and_device(d, NULL, force_fallback, require_hardware)) {
        bgn_shutdown((uint64_t)(uintptr_t)d);
        return 0;
    }

    return (uint64_t)(uintptr_t)d;
}

uint64_t bgn_init(uint32_t force_fallback) {
    return bgn_init_internal(force_fallback, 0u);
}

uint64_t bgn_init_hardware(void) {
    return bgn_init_internal(0u, 1u);
}

static uint64_t bgn_device_init_for_surface_internal(
    uint32_t kind,
    uint64_t handle_a,
    uint64_t handle_b,
    uint32_t width,
    uint32_t height,
    uint32_t force_fallback,
    uint32_t require_hardware)
{
    if (width == 0u || height == 0u ||
        width > BGN_DEFAULT_MAX_TEXTURE_DIM_2D || height > BGN_DEFAULT_MAX_TEXTURE_DIM_2D ||
        !bgn_surface_handles_valid(kind, handle_a, handle_b)) {
        return 0;
    }

    BgnDevice *d = (BgnDevice *)calloc(1, sizeof(BgnDevice));
    if (!d) return 0;
    d->cb = bgn_cb_state_new();
    if (!d->cb) {
        free(d);
        return 0;
    }
    d->device_gen = atomic_fetch_add_explicit(&g_next_device_gen, 1u, memory_order_relaxed);

    WGPUInstanceDescriptor inst_desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    d->instance = wgpuCreateInstance(&inst_desc);
    if (!d->instance) {
        bgn_cb_state_unref(d->cb);
        free(d);
        return 0;
    }

    WGPUSurface surface = bgn_create_surface_from_handles(d->instance, kind, handle_a, handle_b);
    if (!surface) {
        bgn_shutdown((uint64_t)(uintptr_t)d);
        return 0;
    }

    d->surfaces[0].surface = surface;
    d->surfaces[0].configured = 0u;
    d->active_surface = 0u;

    if (!bgn_init_adapter_and_device(d, surface, force_fallback, require_hardware)) {
        bgn_shutdown((uint64_t)(uintptr_t)d);
        return 0;
    }

    if (!bgn_surface_dims_valid(d, width, height) ||
        !bgn_configure_surface_slot(d, &d->surfaces[0], width, height, 0, 0u, 1u, BGN_TEX_SWAPCHAIN_DEFAULT)) {
        bgn_shutdown((uint64_t)(uintptr_t)d);
        return 0;
    }

    return (uint64_t)(uintptr_t)d;
}

uint64_t bgn_device_init_for_surface(
    uint32_t kind,
    uint64_t handle_a,
    uint64_t handle_b,
    uint32_t width,
    uint32_t height,
    uint32_t force_fallback)
{
    return bgn_device_init_for_surface_internal(kind, handle_a, handle_b, width, height, force_fallback, 0u);
}

uint64_t bgn_device_init_for_surface_hardware(
    uint32_t kind,
    uint64_t handle_a,
    uint64_t handle_b,
    uint32_t width,
    uint32_t height)
{
    return bgn_device_init_for_surface_internal(kind, handle_a, handle_b, width, height, 0u, 1u);
}

uint64_t bgn_device_gen(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->device_gen : 0u;
}

uint32_t bgn_device_lost(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return bgn_device_is_lost(d) ? 1u : 0u;
}

uint32_t bgn_adapter_type(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->adapter_type : 0u;
}

uint32_t bgn_adapter_vendor_id(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->vendor_id : 0u;
}

uint32_t bgn_adapter_device_id(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->device_id : 0u;
}

uint64_t bgn_adapter_name(uint64_t dev_h, uint8_t *dst, size_t dst_len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    size_t len = strlen(d->adapter_name);
    if (!dst || dst_len == 0u) return (uint64_t)len;
    size_t copy_n = len < dst_len ? len : dst_len;
    if (copy_n > 0u) {
        memcpy(dst, d->adapter_name, copy_n);
    }
    return (uint64_t)copy_n;
}

uint32_t bgn_last_acquire_status(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->last_acquire_status : 6u;
}

static uint32_t bgn_attach_surface_slot(
    BgnDevice *d,
    uint32_t surface_id,
    uint32_t kind,
    uint64_t handle_a,
    uint64_t handle_b,
    uint32_t width,
    uint32_t height)
{
    if (!d || bgn_device_is_lost(d) || !d->instance || !d->adapter || !d->device ||
        surface_id >= BGN_MAX_SURFACES || !bgn_surface_dims_valid(d, width, height)) {
        return 0u;
    }

    BgnSurfaceSlot *slot = &d->surfaces[surface_id];
    bgn_release_surface_slot(d, slot);

    slot->surface = bgn_create_surface_from_handles(d->instance, kind, handle_a, handle_b);
    if (!slot->surface) {
        return 0u;
    }
    slot->configured = 0u;

    if (!bgn_configure_surface_slot(d, slot, width, height, 0, 0u, 1u, BGN_TEX_SWAPCHAIN_DEFAULT)) {
        bgn_release_surface_slot(d, slot);
        return 0u;
    }
    return 1u;
}

uint32_t bgn_attach_surface(uint64_t dev_h, uint32_t kind, uint64_t handle_a, uint64_t handle_b, uint32_t width, uint32_t height) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
    uint32_t ok = bgn_attach_surface_slot(d, 0u, kind, handle_a, handle_b, width, height);
    if (ok) {
        d->active_surface = 0u;
    }
    return ok;
}

uint32_t bgn_attach_surface_ex(uint64_t dev_h, uint32_t surface_id, uint32_t kind, uint64_t p0, uint64_t p1) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || surface_id >= BGN_MAX_SURFACES) return 0;
    return bgn_attach_surface_slot(d, surface_id, kind, p0, p1, 1280u, 720u);
}

uint32_t bgn_detach_surface(uint64_t dev_h, uint32_t surface_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || surface_id >= BGN_MAX_SURFACES) return 0;
    bgn_release_surface_slot(d, &d->surfaces[surface_id]);
    return 1u;
}

uint32_t bgn_set_active_surface(uint64_t dev_h, uint32_t surface_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || surface_id >= BGN_MAX_SURFACES) return 0;
    d->active_surface = surface_id;
    return 1u;
}

uint32_t bgn_active_surface(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->active_surface : 0u;
}

uint32_t bgn_configure_surface(uint64_t dev_h, uint32_t width, uint32_t height, uint32_t fmt, uint32_t vsync, uint64_t usage) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || d->active_surface >= BGN_MAX_SURFACES || !bgn_surface_dims_valid(d, width, height) ||
        (usage & BGN_TEX_RENDER_ATTACHMENT) == 0ULL) return 0u;
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    if (!slot->surface) return 0u;
    return bgn_configure_surface_slot(d, slot, width, height, 1, fmt, vsync, usage);
}

uint32_t bgn_surface_format(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || d->active_surface >= BGN_MAX_SURFACES) return 0u;
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    return slot->surface ? slot->format : 0u;
}

uint32_t bgn_surface_width(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || d->active_surface >= BGN_MAX_SURFACES) return 1280u;
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    return (slot->surface && slot->width > 0u) ? slot->width : 1280u;
}

uint32_t bgn_surface_height(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || d->active_surface >= BGN_MAX_SURFACES) return 720u;
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    return (slot->surface && slot->height > 0u) ? slot->height : 720u;
}

uint64_t bgn_acquire_swapchain(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || bgn_device_is_lost(d) || d->active_surface >= BGN_MAX_SURFACES) {
        if (d) d->last_acquire_status = 6u;
        return 0;
    }
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    if (!slot->surface) {
        d->last_acquire_status = 6u;
        return 0;
    }
    if (slot->current_tex_id != 0u) {
        (void)bgn_ht_remove(&d->tex_table, slot->current_tex_id);
        slot->current_tex_id = 0u;
    }
    if (slot->bgn_tex.view) {
        wgpuTextureViewRelease(slot->bgn_tex.view);
        slot->bgn_tex.view = NULL;
    }
    if (slot->current_tex) {
        wgpuTextureRelease(slot->current_tex);
        slot->current_tex = NULL;
    }
    slot->bgn_tex.texture = NULL;
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(slot->surface, &st);
    switch ((uint32_t)st.status) {
        case WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal:
            d->last_acquire_status = 0u;
            break;
        case WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal:
            d->last_acquire_status = 1u;
            break;
        case WGPUSurfaceGetCurrentTextureStatus_Timeout:
            d->last_acquire_status = 2u;
            if (st.texture) wgpuTextureRelease(st.texture);
            return 0;
        case WGPUSurfaceGetCurrentTextureStatus_Occluded:
            d->last_acquire_status = 3u;
            if (st.texture) wgpuTextureRelease(st.texture);
            return 0;
        case WGPUSurfaceGetCurrentTextureStatus_Outdated:
            d->last_acquire_status = 4u;
            if (st.texture) wgpuTextureRelease(st.texture);
            return 0;
        case WGPUSurfaceGetCurrentTextureStatus_Lost:
            d->last_acquire_status = 5u;
            if (st.texture) wgpuTextureRelease(st.texture);
            return 0;
        default:
            d->last_acquire_status = 6u;
            if (st.texture) wgpuTextureRelease(st.texture);
            return 0;
    }
    if (!st.texture) {
        d->last_acquire_status = 6u;
        return 0;
    }
    WGPUTextureView view = wgpuTextureCreateView(st.texture, NULL);
    if (!view) {
        wgpuTextureRelease(st.texture);
        d->last_acquire_status = 6u;
        return 0;
    }
    slot->current_tex = st.texture;
    slot->bgn_tex.texture = st.texture;
    slot->bgn_tex.view = view;
    slot->bgn_tex.sample_view = NULL;
    slot->bgn_tex.render_view = NULL;
    slot->bgn_tex.width = slot->width;
    slot->bgn_tex.height = slot->height;
    slot->bgn_tex.format = slot->format;
    slot->bgn_tex.mip_levels = 1u;
    slot->bgn_tex.array_layers = 1u;
    slot->bgn_tex.sample_count = 1u;
    slot->bgn_tex.is_swapchain = 1u;
    slot->bgn_tex.usage = slot->configured_usage;
    uint64_t tid = bgn_ht_insert(&d->tex_table, &slot->bgn_tex);
    if (tid == 0u) {
        wgpuTextureViewRelease(view);
        slot->bgn_tex.view = NULL;
        wgpuTextureRelease(st.texture);
        slot->current_tex = NULL;
        d->last_acquire_status = 6u;
        return 0;
    }
    slot->current_tex_id = tid;
    return tid;
}

uint32_t bgn_present_swapchain(uint64_t dev_h, uint64_t tex_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || d->active_surface >= BGN_MAX_SURFACES) {
        if (d && d->cb) {
            bgn_cb_set_error_cstr(d->cb, 2u, "present_swapchain: invalid active surface");
            bgn_cb_record_uncaptured_cstr(d->cb, "present_swapchain: invalid active surface");
        }
        return 0u;
    }
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    if (!slot->surface || tex_id == 0u || slot->current_tex_id == 0u || slot->current_tex_id != tex_id) {
        bgn_cb_set_error_cstr(d->cb, 2u, "present_swapchain: texture does not match active swapchain texture");
        bgn_cb_record_uncaptured_cstr(d->cb, "present_swapchain: texture does not match active swapchain texture");
        return 0u;
    }
    (void)bgn_ht_remove(&d->tex_table, slot->current_tex_id);
    slot->current_tex_id = 0u;
    WGPUStatus res = WGPUStatus_Error;
    if (!bgn_device_is_lost(d)) {
        res = wgpuSurfacePresent(slot->surface);
    } else {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
    }
    if (res != WGPUStatus_Success) {
        if (bgn_device_is_lost(d)) {
            bgn_cb_record_uncaptured_cstr(d->cb, "wgpu device lost");
        } else {
            bgn_cb_set_error_cstr(d->cb, 1u, "wgpuSurfacePresent failed");
            bgn_cb_record_uncaptured_cstr(d->cb, "wgpuSurfacePresent failed");
        }
    }
    if (slot->bgn_tex.view) {
        wgpuTextureViewRelease(slot->bgn_tex.view);
        slot->bgn_tex.view = NULL;
    }
    if (slot->current_tex) {
        wgpuTextureRelease(slot->current_tex);
        slot->current_tex = NULL;
    }
    slot->bgn_tex.texture = NULL;
    return res == WGPUStatus_Success ? 1u : 0u;
}

uint32_t bgn_error_count(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return (d && d->cb) ? atomic_load_explicit(&d->cb->error_count, memory_order_acquire) : 0u;
}

void bgn_record_error(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (d && d->cb) {
        bgn_cb_record_uncaptured_cstr(d->cb, "invalid or foreign GPU handle");
    }
}

void bgn_record_invalid_handle(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (d && d->cb) {
        bgn_cb_set_error_cstr(d->cb, 2u, "invalid or destroyed GPU handle");
        bgn_cb_record_uncaptured_cstr(d->cb, "invalid or destroyed GPU handle");
    }
}

uint64_t bgn_last_error_message(uint64_t dev_h, uint8_t *dst, size_t dst_len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !d->cb) return 0u;
    bgn_cb_lock(d->cb);
    size_t len = strlen(d->cb->last_error_msg);
    if (!dst || dst_len == 0u) {
        bgn_cb_unlock(d->cb);
        return (uint64_t)len;
    }
    size_t copy_n = len < dst_len ? len : dst_len;
    if (copy_n > 0u) {
        memcpy(dst, d->cb->last_error_msg, copy_n);
    }
    bgn_cb_unlock(d->cb);
    return (uint64_t)copy_n;
}

uint64_t bgn_poll_error_message(uint64_t dev_h, uint8_t *dst, size_t dst_len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !d->cb) return 0u;
    bgn_cb_lock(d->cb);
    const char *src = d->cb->uncaptured_error_msg[0] != '\0'
        ? d->cb->uncaptured_error_msg
        : d->cb->last_error_msg;
    size_t len = strlen(src);
    if (!dst || dst_len == 0u) {
        bgn_cb_unlock(d->cb);
        return (uint64_t)len;
    }
    size_t copy_n = len < dst_len ? len : dst_len;
    if (copy_n > 0u) {
        memcpy(dst, src, copy_n);
    }
    d->cb->uncaptured_error_msg[0] = '\0';
    bgn_cb_unlock(d->cb);
    return (uint64_t)copy_n;
}

uint32_t bgn_last_error_kind(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !d->cb) return 0u;
    bgn_cb_lock(d->cb);
    uint32_t k = d->cb->last_error_kind;
    bgn_cb_unlock(d->cb);
    return k;
}

uint32_t bgn_texture_is_live(uint64_t dev_h, uint64_t tex_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    return bgn_ht_get(&d->tex_table, tex_id) != NULL ? 1u : 0u;
}

uint32_t bgn_bind_group_layout_is_live(uint64_t dev_h, uint64_t bgl_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    return bgn_ht_get(&d->bgl_table, bgl_id) != NULL ? 1u : 0u;
}

uint32_t bgn_bg_is_live(uint64_t dev_h, uint64_t bg_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    return bgn_ht_get(&d->bg_table, bg_id) != NULL ? 1u : 0u;
}

uint32_t bgn_enc_is_live(uint64_t dev_h, uint64_t enc_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    return bgn_ht_get(&d->enc_table, enc_id) != NULL ? 1u : 0u;
}

uint32_t bgn_cmd_is_live(uint64_t dev_h, uint64_t cmd_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    return bgn_ht_get(&d->cmd_table, cmd_id) != NULL ? 1u : 0u;
}

uint32_t bgn_poll_error(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !d->cb) return 0u;
    if (d->device && !bgn_device_is_lost(d)) {
        (void)(wgpuDevicePoll(d->device, WGPU_FALSE, NULL) & 1u);
    }
    bgn_cb_lock(d->cb);
    uint32_t cur = atomic_load_explicit(&d->cb->error_count, memory_order_acquire);
    uint32_t rep = atomic_load_explicit(&d->cb->reported_error_count, memory_order_relaxed);
    uint32_t has_new = 0u;
    if (cur != rep) {
        atomic_store_explicit(&d->cb->reported_error_count, cur, memory_order_release);
        has_new = 1u;
    }
    bgn_cb_unlock(d->cb);
    return has_new;
}

uint32_t bgn_poll_error_with_message(uint64_t dev_h, char *out_buf, size_t out_cap, size_t *out_len) {
    if (out_len) *out_len = 0u;
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !d->cb) return 0u;
    if (d->device && !bgn_device_is_lost(d)) {
        (void)(wgpuDevicePoll(d->device, WGPU_FALSE, NULL) & 1u);
    }
    bgn_cb_lock(d->cb);
    uint32_t cur = atomic_load_explicit(&d->cb->error_count, memory_order_acquire);
    uint32_t rep = atomic_load_explicit(&d->cb->reported_error_count, memory_order_relaxed);
    if (cur == rep) {
        bgn_cb_unlock(d->cb);
        return 0u;
    }
    atomic_store_explicit(&d->cb->reported_error_count, cur, memory_order_release);
    const char *src = d->cb->uncaptured_error_msg[0] != '\0'
        ? d->cb->uncaptured_error_msg
        : d->cb->last_error_msg;
    size_t len = strlen(src);
    size_t copy_n = 0u;
    if (out_buf && out_cap > 0u) {
        copy_n = len < out_cap ? len : out_cap;
        if (copy_n > 0u) {
            memcpy(out_buf, src, copy_n);
        }
    }
    if (out_len) *out_len = copy_n;
    d->cb->uncaptured_error_msg[0] = '\0';
    bgn_cb_unlock(d->cb);
    return 1u;
}

uint32_t bgn_backend_type(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->backend_type : 0;
}

uint64_t bgn_create_buffer(uint64_t dev_h, uint64_t size, uint64_t usage) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0;
    }
    if (usage == 0ULL || (usage & ~BGN_BUF_VALID_USAGE) != 0ULL) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_buffer: invalid buffer usage flags");
        return 0;
    }
    uint64_t logical_size = size;
    WGPUBufferUsage wusage = (WGPUBufferUsage)usage;
    if ((wusage & WGPUBufferUsage_QueryResolve) && !d->has_timestamp_inside_encoders) {
        wusage = (wusage & ~WGPUBufferUsage_QueryResolve) | WGPUBufferUsage_CopyDst;
    }
    if ((wusage & WGPUBufferUsage_CopyDst) && !(wusage & (WGPUBufferUsage_MapRead | WGPUBufferUsage_MapWrite))) {
        wusage |= WGPUBufferUsage_CopySrc;
    }
    uint64_t alloc_size = size;
    if (alloc_size > 0u && alloc_size <= UINT64_MAX - 3u) {
        alloc_size = (alloc_size + 3u) & ~3ULL;
    }
    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.size = alloc_size;
    desc.usage = wusage;
    desc.mappedAtCreation = WGPU_FALSE;
    bgn_push_validation_scope(d);
    WGPUBuffer buf = wgpuDeviceCreateBuffer(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    if (err || !buf) {
        if (buf) wgpuBufferRelease(buf);
        return 0;
    }
    BgnBuffer *b = (BgnBuffer *)calloc(1, sizeof(BgnBuffer));
    if (!b) {
        wgpuBufferRelease(buf);
        bgn_cb_set_error_cstr(d->cb, 1u, "create_buffer: allocation failed");
        return 0u;
    }
    b->buf = buf;
    b->logical_size = logical_size;
    b->alloc_size = alloc_size;
    b->usage = (uint32_t)usage;
    b->map_active = 0u;
    uint64_t buf_id = bgn_ht_insert(&d->buf_table, b);
    if (buf_id == 0u) {
        wgpuBufferRelease(buf);
        free(b);
        bgn_cb_set_error_cstr(d->cb, 1u, "create_buffer: handle table allocation failed");
        return 0u;
    }
    return buf_id;
}

void bgn_destroy_buffer(uint64_t dev_h, uint64_t buf_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnBuffer *b = (BgnBuffer *)bgn_ht_remove(&d->buf_table, buf_id);
    if (b) {
        if (b->buf) wgpuBufferRelease(b->buf);
        free(b);
    } else if (buf_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

static int bgn_read_buffer_word(BgnDevice *d, WGPUBuffer buf, uint64_t word_off, uint8_t out[4]) {
    memset(out, 0, 4);
    WGPUBufferUsage usage = wgpuBufferGetUsage(buf);
    if (usage & WGPUBufferUsage_CopySrc) {
        WGPUBufferDescriptor sdesc = WGPU_BUFFER_DESCRIPTOR_INIT;
        sdesc.size = 4u;
        sdesc.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
        sdesc.mappedAtCreation = WGPU_FALSE;
        WGPUBuffer staging = wgpuDeviceCreateBuffer(d->device, &sdesc);
        if (!staging) return 0;

        WGPUCommandEncoderDescriptor edesc = WGPU_COMMAND_ENCODER_DESCRIPTOR_INIT;
        WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(d->device, &edesc);
        if (!enc) {
            wgpuBufferRelease(staging);
            return 0;
        }
        wgpuCommandEncoderCopyBufferToBuffer(enc, buf, word_off, staging, 0u, 4u);
        WGPUCommandBufferDescriptor cdesc = WGPU_COMMAND_BUFFER_DESCRIPTOR_INIT;
        bgn_push_validation_scope(d);
        WGPUCommandBuffer cmd = wgpuCommandEncoderFinish(enc, &cdesc);
        int finish_err = bgn_pop_validation_scope(d);
        wgpuCommandEncoderRelease(enc);
        if (finish_err || !cmd) {
            if (cmd) wgpuCommandBufferRelease(cmd);
            wgpuBufferRelease(staging);
            return 0;
        }
        bgn_push_validation_scope(d);
        wgpuQueueSubmit(d->queue, 1u, &cmd);
        int submit_err = bgn_pop_validation_scope(d);
        wgpuCommandBufferRelease(cmd);
        if (submit_err) {
            wgpuBufferRelease(staging);
            return 0;
        }

        BgnReadback *rb = (BgnReadback *)calloc(1, sizeof(BgnReadback));
        if (!rb) {
            wgpuBufferRelease(staging);
            return 0;
        }
        rb->dev = d;
        rb->cb = d->cb;
        bgn_cb_state_ref(rb->cb);
        rb->buf = staging;
        wgpuBufferAddRef(staging);
        rb->offset = 0u;
        rb->size = 4u;
        atomic_init(&rb->refcount, 2u);
        atomic_init(&rb->done, 0u);
        atomic_init(&rb->status, 0u);
        atomic_init(&rb->unmapped, 0u);
        WGPUBufferMapCallbackInfo cb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
        cb.mode = WGPUCallbackMode_AllowSpontaneous;
        cb.callback = on_map_cb;
        cb.userdata1 = rb;
        bgn_push_validation_scope(d);
        wgpuBufferMapAsync(staging, WGPUMapMode_Read, 0u, 4u, cb);
        int map_err = bgn_pop_validation_scope(d);
        if (map_err) {
            bgn_readback_unref(rb);
            wgpuBufferRelease(staging);
            return 0;
        }
        if (atomic_load_explicit(&rb->done, memory_order_acquire) == 0u) {
            (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
        }
        int ok = 0;
        if (atomic_load_explicit(&rb->done, memory_order_acquire) != 0u &&
            atomic_load_explicit(&rb->status, memory_order_relaxed) == (uint32_t)WGPUMapAsyncStatus_Success) {
            const uint8_t *mapped = (const uint8_t *)wgpuBufferGetConstMappedRange(staging, 0u, 4u);
            if (mapped) {
                memcpy(out, mapped, 4u);
                ok = 1;
            }
            if (atomic_exchange_explicit(&rb->unmapped, 1u, memory_order_acq_rel) == 0u) {
                wgpuBufferUnmap(staging);
            }
        }
        bgn_readback_unref(rb);
        wgpuBufferRelease(staging);
        return ok;
    }
    if (usage & WGPUBufferUsage_MapRead) {
        wgpuQueueSubmit(d->queue, 0u, NULL);
        (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
        uint64_t map_off = word_off & ~7ULL;
        uint64_t delta = word_off - map_off;
        uint64_t map_size = delta + 4ULL;
        BgnReadback *rb = (BgnReadback *)calloc(1, sizeof(BgnReadback));
        if (!rb) return 0;
        rb->dev = d;
        rb->cb = d->cb;
        bgn_cb_state_ref(rb->cb);
        rb->buf = buf;
        wgpuBufferAddRef(buf);
        rb->offset = map_off;
        rb->size = map_size;
        atomic_init(&rb->refcount, 2u);
        atomic_init(&rb->done, 0u);
        atomic_init(&rb->status, 0u);
        atomic_init(&rb->unmapped, 0u);
        WGPUBufferMapCallbackInfo cb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
        cb.mode = WGPUCallbackMode_AllowSpontaneous;
        cb.callback = on_map_cb;
        cb.userdata1 = rb;
        bgn_push_validation_scope(d);
        wgpuBufferMapAsync(buf, WGPUMapMode_Read, (size_t)map_off, (size_t)map_size, cb);
        int map_err = bgn_pop_validation_scope(d);
        if (map_err) {
            bgn_readback_unref(rb);
            return 0;
        }
        if (atomic_load_explicit(&rb->done, memory_order_acquire) == 0u) {
            (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
        }
        int ok = 0;
        if (atomic_load_explicit(&rb->done, memory_order_acquire) != 0u &&
            atomic_load_explicit(&rb->status, memory_order_relaxed) == (uint32_t)WGPUMapAsyncStatus_Success) {
            const uint8_t *mapped = (const uint8_t *)wgpuBufferGetConstMappedRange(buf, (size_t)map_off, (size_t)map_size);
            if (mapped) {
                memcpy(out, mapped + delta, 4u);
                ok = 1;
            }
            if (atomic_exchange_explicit(&rb->unmapped, 1u, memory_order_acq_rel) == 0u) {
                wgpuBufferUnmap(buf);
            }
        }
        bgn_readback_unref(rb);
        return ok;
    }
    return 0;
}

void bgn_write_buffer(uint64_t dev_h, uint64_t buf_id, uint64_t offset, const uint8_t *data, size_t len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, buf_id);
    if (!b || !b->buf) {
        if (buf_id != 0u) bgn_record_invalid_handle(dev_h);
        return;
    }
    if ((b->usage & BGN_BUF_COPY_DST) == 0u) {
        bgn_record_bad_state(d, "write_buffer: buffer lacks COPY_DST usage");
        return;
    }
    if (b->map_active > 0u) {
        bgn_record_bad_state(d, "write_buffer: buffer is currently mapped for readback");
        return;
    }
    if (offset > b->logical_size || (uint64_t)len > b->logical_size - offset) {
        bgn_record_bad_state(d, "write_buffer: offset/length out of buffer bounds");
        return;
    }
    if (len == 0u) return;
    if (!data) {
        bgn_record_bad_state(d, "write_buffer: null data pointer");
        return;
    }
    if (bgn_device_is_lost(d)) return;
    if ((offset & 3ULL) == 0ULL && (len & 3u) == 0u) {
        wgpuQueueWriteBuffer(d->queue, b->buf, offset, data, len);
        return;
    }

    uint64_t end = offset + (uint64_t)len;
    uint64_t head_word = offset & ~3ULL;
    uint64_t tail_word = (end - 1ULL) & ~3ULL;
    if (tail_word + 4ULL > b->alloc_size) {
        bgn_record_bad_state(d, "write_buffer: unaligned write exceeds allocated buffer size");
        return;
    }

    if (head_word == tail_word) {
        uint8_t word[4];
        if (!bgn_read_buffer_word(d, b->buf, head_word, word)) {
            bgn_record_bad_state(d, "write_buffer: unaligned read-modify-write failed");
            return;
        }
        memcpy(word + (size_t)(offset - head_word), data, len);
        wgpuQueueWriteBuffer(d->queue, b->buf, head_word, word, 4u);
        return;
    }

    size_t pos = 0u;
    uint64_t cur = offset;
    if ((cur & 3ULL) != 0ULL) {
        uint8_t word[4];
        if (!bgn_read_buffer_word(d, b->buf, head_word, word)) {
            bgn_record_bad_state(d, "write_buffer: unaligned read-modify-write failed");
            return;
        }
        size_t sub = (size_t)(cur - head_word);
        size_t lead = 4u - sub;
        memcpy(word + sub, data, lead);
        wgpuQueueWriteBuffer(d->queue, b->buf, head_word, word, 4u);
        pos += lead;
        cur += (uint64_t)lead;
    }
    uint64_t mid_len = (end - cur) & ~3ULL;
    if (mid_len > 0ULL) {
        wgpuQueueWriteBuffer(d->queue, b->buf, cur, data + pos, (size_t)mid_len);
        pos += (size_t)mid_len;
        cur += mid_len;
    }
    size_t rem = len - pos;
    if (rem > 0u) {
        uint8_t word[4];
        if (!bgn_read_buffer_word(d, b->buf, cur, word)) {
            bgn_record_bad_state(d, "write_buffer: unaligned read-modify-write failed");
            return;
        }
        memcpy(word, data + pos, rem);
        wgpuQueueWriteBuffer(d->queue, b->buf, cur, word, 4u);
    }
}

static WGPUTextureView bgn_create_render_view(WGPUTexture tex, WGPUTextureFormat format) {
    WGPUTextureViewDescriptor rdesc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
    rdesc.format = format;
    rdesc.dimension = WGPUTextureViewDimension_2D;
    rdesc.baseMipLevel = 0u;
    rdesc.mipLevelCount = 1u;
    rdesc.baseArrayLayer = 0u;
    rdesc.arrayLayerCount = 1u;
    rdesc.aspect = WGPUTextureAspect_All;
    return wgpuTextureCreateView(tex, &rdesc);
}

static WGPUTextureView bgn_create_depth_sample_view(
    WGPUTexture tex,
    WGPUTextureViewDimension dimension,
    uint32_t mip_levels,
    uint32_t array_layers)
{
    WGPUTextureViewDescriptor sdesc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
    sdesc.format = WGPUTextureFormat_Undefined;
    sdesc.dimension = dimension;
    sdesc.baseMipLevel = 0u;
    sdesc.mipLevelCount = mip_levels;
    sdesc.baseArrayLayer = 0u;
    sdesc.arrayLayerCount = array_layers;
    sdesc.aspect = WGPUTextureAspect_DepthOnly;
    return wgpuTextureCreateView(tex, &sdesc);
}

static int bgn_validate_texture_desc(
    BgnDevice *d,
    uint32_t width,
    uint32_t height,
    uint32_t array_layers,
    uint32_t dimension,
    uint32_t fmt,
    uint64_t usage,
    uint32_t mip_levels,
    uint32_t sample_count)
{
    uint32_t max_dim = bgn_device_max_texture_dim_2d(d);
    if (width == 0u || height == 0u || width > max_dim || height > max_dim ||
        array_layers == 0u || dimension > 2u || fmt > 17u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: invalid dimensions, layers, dimension, or format");
        return 0;
    }
    if (dimension == 0u && array_layers != 1u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: 2D texture requires array_layers == 1");
        return 0;
    }
    if (dimension == 2u && (width != height || array_layers != 6u)) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: cube texture requires square dimensions and array_layers == 6");
        return 0;
    }
    uint64_t valid_usage = BGN_TEX_COPY_SRC | BGN_TEX_COPY_DST | BGN_TEX_SAMPLED |
        BGN_TEX_STORAGE | BGN_TEX_RENDER_ATTACHMENT;
    if (usage == 0ULL || (usage & ~valid_usage) != 0ULL) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: invalid texture usage flags");
        return 0;
    }
    if (mip_levels == 0u || mip_levels > bgn_texture_max_mip_levels(width, height)) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: mip_levels must be in 1..max_mips(width, height)");
        return 0;
    }
    if (sample_count == 0u || (sample_count != 1u && sample_count != 4u)) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: sample_count must be 1 or 4");
        return 0;
    }
    uint32_t bw = 1u;
    uint32_t bh = 1u;
    bgn_format_block_dim(fmt, &bw, &bh);
    int is_compressed = (bw > 1u || bh > 1u) ? 1 : 0;
    if (sample_count > 1u) {
        if (mip_levels != 1u || array_layers != 1u || dimension != 0u ||
            (usage & BGN_TEX_RENDER_ATTACHMENT) == 0ULL ||
            (usage & BGN_TEX_STORAGE) != 0ULL ||
            is_compressed) {
            bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: invalid multisampled texture descriptor");
            return 0;
        }
    }
    if (is_compressed) {
        if ((width % bw) != 0u || (height % bh) != 0u ||
            sample_count != 1u ||
            (usage & BGN_TEX_RENDER_ATTACHMENT) != 0ULL ||
            (usage & BGN_TEX_STORAGE) != 0ULL) {
            bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: invalid compressed texture descriptor");
            return 0;
        }
    }
    if ((usage & BGN_TEX_STORAGE) != 0ULL && !bgn_format_supports_storage(fmt)) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_texture: format does not support TEX_STORAGE usage");
        return 0;
    }
    return 1;
}

uint64_t bgn_create_texture(uint64_t dev_h, uint32_t width, uint32_t height, uint32_t fmt, uint64_t usage, uint32_t mip_levels, uint32_t sample_count) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0;
    }
    if (!bgn_validate_texture_desc(d, width, height, 1u, 0u, fmt, usage, mip_levels, sample_count)) {
        return 0;
    }
    WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    desc.usage = (WGPUTextureUsage)usage;
    desc.dimension = WGPUTextureDimension_2D;
    desc.size.width = width;
    desc.size.height = height;
    desc.size.depthOrArrayLayers = 1;
    desc.format = map_tex_format(fmt);
    desc.mipLevelCount = mip_levels;
    desc.sampleCount = sample_count;

    bgn_push_validation_scope(d);
    WGPUTexture tex = wgpuDeviceCreateTexture(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    if (err || !tex) {
        if (tex) wgpuTextureRelease(tex);
        return 0;
    }

    int need_sample_view = (fmt == 10u && (desc.usage & WGPUTextureUsage_TextureBinding)) ? 1 : 0;
    int need_render_view = (desc.mipLevelCount > 1u && (desc.usage & WGPUTextureUsage_RenderAttachment)) ? 1 : 0;
    bgn_push_validation_scope(d);
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);
    WGPUTextureView sample_view = NULL;
    WGPUTextureView render_view = NULL;
    if (view && need_sample_view) {
        sample_view = bgn_create_depth_sample_view(tex, WGPUTextureViewDimension_2D, desc.mipLevelCount, 1u);
    }
    if (view && need_render_view) {
        render_view = bgn_create_render_view(tex, desc.format);
    }
    err = bgn_pop_validation_scope(d);
    if (err || !view || (need_sample_view && !sample_view) || (need_render_view && !render_view)) {
        if (render_view) wgpuTextureViewRelease(render_view);
        if (sample_view) wgpuTextureViewRelease(sample_view);
        if (view) wgpuTextureViewRelease(view);
        wgpuTextureRelease(tex);
        return 0;
    }

    BgnTexture *t = (BgnTexture *)calloc(1, sizeof(BgnTexture));
    if (!t) {
        if (render_view) wgpuTextureViewRelease(render_view);
        if (sample_view) wgpuTextureViewRelease(sample_view);
        wgpuTextureViewRelease(view);
        wgpuTextureRelease(tex);
        return 0;
    }
    t->texture = tex;
    t->view = view;
    t->sample_view = sample_view;
    t->render_view = render_view;
    t->width = width;
    t->height = height;
    t->format = fmt;
    t->mip_levels = desc.mipLevelCount;
    t->array_layers = 1u;
    t->sample_count = desc.sampleCount;
    t->is_swapchain = 0u;
    t->usage = usage;
    uint64_t tid = bgn_ht_insert(&d->tex_table, t);
    if (tid == 0u) {
        if (render_view) wgpuTextureViewRelease(render_view);
        if (sample_view) wgpuTextureViewRelease(sample_view);
        wgpuTextureViewRelease(view);
        wgpuTextureRelease(tex);
        free(t);
        bgn_cb_set_error_cstr(d->cb, 1u, "create_texture: handle table allocation failed");
        return 0;
    }
    return tid;
}

uint64_t bgn_create_texture_array(
    uint64_t dev_h,
    uint32_t width,
    uint32_t height,
    uint32_t array_layers,
    uint32_t dimension,
    uint32_t fmt,
    uint64_t usage,
    uint32_t mip_levels,
    uint32_t sample_count)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0;
    }
    if (!bgn_validate_texture_desc(d, width, height, array_layers, dimension, fmt, usage, mip_levels, sample_count)) {
        return 0;
    }
    uint32_t layers = array_layers;

    WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    desc.usage = (WGPUTextureUsage)usage;
    desc.dimension = WGPUTextureDimension_2D;
    desc.size.width = width;
    desc.size.height = height;
    desc.size.depthOrArrayLayers = layers;
    desc.format = map_tex_format(fmt);
    desc.mipLevelCount = mip_levels;
    desc.sampleCount = sample_count;

    bgn_push_validation_scope(d);
    WGPUTexture tex = wgpuDeviceCreateTexture(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    if (err || !tex) {
        if (tex) wgpuTextureRelease(tex);
        return 0;
    }

    WGPUTextureViewDescriptor vdesc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
    vdesc.format = desc.format;
    if (dimension == 2u) {
        vdesc.dimension = WGPUTextureViewDimension_Cube;
    } else if (dimension == 1u) {
        vdesc.dimension = WGPUTextureViewDimension_2DArray;
    } else {
        vdesc.dimension = WGPUTextureViewDimension_2D;
    }
    vdesc.baseMipLevel = 0;
    vdesc.mipLevelCount = desc.mipLevelCount;
    vdesc.baseArrayLayer = 0;
    vdesc.arrayLayerCount = layers;
    vdesc.aspect = WGPUTextureAspect_All;

    int need_sample_view = (fmt == 10u && (desc.usage & WGPUTextureUsage_TextureBinding)) ? 1 : 0;
    int need_render_view = ((desc.mipLevelCount > 1u || layers > 1u || dimension != 0u) && (desc.usage & WGPUTextureUsage_RenderAttachment)) ? 1 : 0;
    bgn_push_validation_scope(d);
    WGPUTextureView view = wgpuTextureCreateView(tex, &vdesc);
    WGPUTextureView sample_view = NULL;
    WGPUTextureView render_view = NULL;
    if (view && need_sample_view) {
        sample_view = bgn_create_depth_sample_view(tex, vdesc.dimension, desc.mipLevelCount, layers);
    }
    if (view && need_render_view) {
        render_view = bgn_create_render_view(tex, desc.format);
    }
    err = bgn_pop_validation_scope(d);
    if (err || !view || (need_sample_view && !sample_view) || (need_render_view && !render_view)) {
        if (render_view) wgpuTextureViewRelease(render_view);
        if (sample_view) wgpuTextureViewRelease(sample_view);
        if (view) wgpuTextureViewRelease(view);
        wgpuTextureRelease(tex);
        return 0;
    }

    BgnTexture *t = (BgnTexture *)calloc(1, sizeof(BgnTexture));
    if (!t) {
        if (render_view) wgpuTextureViewRelease(render_view);
        if (sample_view) wgpuTextureViewRelease(sample_view);
        wgpuTextureViewRelease(view);
        wgpuTextureRelease(tex);
        return 0;
    }
    t->texture = tex;
    t->view = view;
    t->sample_view = sample_view;
    t->render_view = render_view;
    t->width = width;
    t->height = height;
    t->format = fmt;
    t->mip_levels = desc.mipLevelCount;
    t->array_layers = layers;
    t->sample_count = desc.sampleCount;
    t->is_swapchain = 0u;
    t->usage = usage;
    uint64_t tid = bgn_ht_insert(&d->tex_table, t);
    if (tid == 0u) {
        if (render_view) wgpuTextureViewRelease(render_view);
        if (sample_view) wgpuTextureViewRelease(sample_view);
        wgpuTextureViewRelease(view);
        wgpuTextureRelease(tex);
        free(t);
        bgn_cb_set_error_cstr(d->cb, 1u, "create_texture_array: handle table allocation failed");
        return 0;
    }
    return tid;
}

void bgn_destroy_texture(uint64_t dev_h, uint64_t tex_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || tex_id == 0u) return;
    BgnTexture *t = (BgnTexture *)bgn_ht_get(&d->tex_table, tex_id);
    if (!t || t->is_swapchain) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    (void)bgn_ht_remove(&d->tex_table, tex_id);
    if (t->sample_view) wgpuTextureViewRelease(t->sample_view);
    if (t->render_view) wgpuTextureViewRelease(t->render_view);
    if (t->view) wgpuTextureViewRelease(t->view);
    if (t->texture) wgpuTextureRelease(t->texture);
    free(t);
}

void bgn_write_texture_rgba8(uint64_t dev_h, uint64_t tex_id, uint32_t width, uint32_t height, const uint8_t *rgba, size_t len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnTexture *t = (BgnTexture *)bgn_ht_get(&d->tex_table, tex_id);
    if (!t) {
        if (tex_id != 0u) bgn_record_invalid_handle(dev_h);
        return;
    }
    if ((t->usage & (uint64_t)WGPUTextureUsage_CopyDst) == 0u) {
        bgn_record_bad_state(d, "write_texture_rgba8: texture lacks COPY_DST usage");
        return;
    }
    if (t->sample_count != 1u) {
        bgn_record_bad_state(d, "write_texture_rgba8: texture must have sample_count == 1");
        return;
    }
    if (bgn_format_is_depth(t->format)) {
        bgn_record_bad_state(d, "write_texture_rgba8: depth/stencil texture upload is not supported");
        return;
    }
    uint32_t bw = 1u;
    uint32_t bh = 1u;
    bgn_format_block_dim(t->format, &bw, &bh);
    if (bw > 1u || bh > 1u) {
        bgn_record_bad_state(d, "write_texture_rgba8: compressed texture upload requires write_texture_mip");
        return;
    }
    if (bgn_format_block_bytes(t->format) > 4u) {
        bgn_record_bad_state(d, "write_texture_rgba8: format texel size exceeds 4 bytes");
        return;
    }
    if (!rgba || width == 0u || height == 0u || width > UINT32_MAX / 4u ||
        width > t->width || height > t->height) {
        bgn_record_bad_state(d, "write_texture_rgba8: invalid or out-of-bounds dimensions or empty data");
        return;
    }
    uint32_t bpr = width * 4u;
    if ((size_t)height > len / (size_t)bpr) {
        bgn_record_bad_state(d, "write_texture_rgba8: data buffer too small for upload extent");
        return;
    }
    if (bgn_device_is_lost(d)) return;

    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = t->texture;
    dst.mipLevel = 0;
    dst.aspect = WGPUTextureAspect_All;

    WGPUTexelCopyBufferLayout layout = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    layout.offset = 0;
    layout.bytesPerRow = bpr;
    layout.rowsPerImage = height;

    WGPUExtent3D ext = WGPU_EXTENT_3D_INIT;
    ext.width = width;
    ext.height = height;
    ext.depthOrArrayLayers = 1;
    wgpuQueueWriteTexture(d->queue, &dst, rgba, len, &layout, &ext);
}

void bgn_write_texture_mip(
    uint64_t dev_h,
    uint64_t tex_id,
    uint32_t mip_level,
    uint32_t array_layer,
    uint32_t width,
    uint32_t height,
    uint32_t bytes_per_row,
    const uint8_t *data,
    size_t len)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnTexture *t = (BgnTexture *)bgn_ht_get(&d->tex_table, tex_id);
    if (!t) {
        if (tex_id != 0u) bgn_record_invalid_handle(dev_h);
        return;
    }
    if ((t->usage & (uint64_t)WGPUTextureUsage_CopyDst) == 0u) {
        bgn_record_bad_state(d, "write_texture_mip: texture lacks COPY_DST usage");
        return;
    }
    if (t->sample_count != 1u) {
        bgn_record_bad_state(d, "write_texture_mip: texture must have sample_count == 1");
        return;
    }
    if (bgn_format_is_depth(t->format)) {
        bgn_record_bad_state(d, "write_texture_mip: depth/stencil texture upload is not supported");
        return;
    }
    uint32_t mips = t->mip_levels > 0u ? t->mip_levels : 1u;
    uint32_t layers = t->array_layers > 0u ? t->array_layers : 1u;
    if (!data || len == 0 || width == 0u || height == 0u || bytes_per_row == 0u ||
        mip_level >= mips || array_layer >= layers) {
        bgn_record_bad_state(d, "write_texture_mip: invalid mip, array layer, extent, or empty data");
        return;
    }
    uint32_t bw = 1u;
    uint32_t bh = 1u;
    bgn_format_block_dim(t->format, &bw, &bh);
    uint32_t mip_w = bgn_mip_dim(t->width, mip_level);
    uint32_t mip_h = bgn_mip_dim(t->height, mip_level);
    uint32_t phys_w = bgn_phys_dim(mip_w, bw);
    uint32_t phys_h = bgn_phys_dim(mip_h, bh);
    if (phys_w == 0u || phys_h == 0u || width > phys_w || height > phys_h) {
        bgn_record_bad_state(d, "write_texture_mip: upload extent exceeds mip bounds");
        return;
    }
    int is_comp = (bw > 1u || bh > 1u) ? 1 : 0;
    if (is_comp &&
        (((width % bw) != 0u && width != mip_w) ||
         ((height % bh) != 0u && height != mip_h))) {
        bgn_record_bad_state(d, "write_texture_mip: compressed upload extent must be block-aligned or full mip extent");
        return;
    }
    uint32_t bpb = bgn_format_block_bytes(t->format);
    uint64_t blocks_x = ((uint64_t)width + (uint64_t)(bw - 1u)) / (uint64_t)bw;
    uint64_t blocks_y = ((uint64_t)height + (uint64_t)(bh - 1u)) / (uint64_t)bh;
    uint64_t min_row_bytes = blocks_x * (uint64_t)bpb;
    uint64_t stride = (uint64_t)bytes_per_row;
    if (stride < min_row_bytes) {
        bgn_record_bad_state(d, "write_texture_mip: bytes_per_row smaller than row size");
        return;
    }
    uint64_t req_bytes = min_row_bytes;
    if (blocks_y > 1u) {
        uint64_t stride_rows = blocks_y - 1u;
        if (stride_rows > (UINT64_MAX - min_row_bytes) / stride) {
            bgn_record_bad_state(d, "write_texture_mip: upload byte size overflow");
            return;
        }
        req_bytes = stride_rows * stride + min_row_bytes;
    }
    if ((uint64_t)len < req_bytes) {
        bgn_record_bad_state(d, "write_texture_mip: data buffer too small for upload extent");
        return;
    }
    if (bgn_device_is_lost(d)) return;

    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = t->texture;
    dst.mipLevel = mip_level;
    dst.origin.x = 0;
    dst.origin.y = 0;
    dst.origin.z = array_layer;
    dst.aspect = WGPUTextureAspect_All;

    WGPUTexelCopyBufferLayout layout = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    layout.offset = 0;
    layout.bytesPerRow = bytes_per_row;
    layout.rowsPerImage = (uint32_t)blocks_y;

    WGPUExtent3D ext = WGPU_EXTENT_3D_INIT;
    ext.width = is_comp ? (uint32_t)(blocks_x * (uint64_t)bw) : width;
    ext.height = is_comp ? (uint32_t)(blocks_y * (uint64_t)bh) : height;
    ext.depthOrArrayLayers = 1;
    wgpuQueueWriteTexture(d->queue, &dst, data, len, &layout, &ext);
}

uint64_t bgn_compile_shader(uint64_t dev_h, const uint8_t *wgsl, size_t len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0;
    }
    if (!wgsl || len == 0) {
        bgn_cb_set_error_cstr(d->cb, 1u, "compile_shader: empty WGSL source");
        return 0;
    }
    WGPUShaderSourceWGSL src = WGPU_SHADER_SOURCE_WGSL_INIT;
    src.code = bgn_sv(wgsl, len);
    WGPUShaderModuleDescriptor desc = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    desc.nextInChain = &src.chain;
    bgn_push_validation_scope(d);
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    if (err || !sm) {
        if (sm) wgpuShaderModuleRelease(sm);
        return 0;
    }
    uint64_t sh_id = bgn_ht_insert(&d->shader_table, sm);
    if (sh_id == 0u) {
        wgpuShaderModuleRelease(sm);
        bgn_cb_set_error_cstr(d->cb, 1u, "compile_shader: handle table allocation failed");
        return 0u;
    }
    return sh_id;
}

void bgn_destroy_shader(uint64_t dev_h, uint64_t sh_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    WGPUShaderModule sm = (WGPUShaderModule)bgn_ht_remove(&d->shader_table, sh_id);
    if (sm) {
        wgpuShaderModuleRelease(sm);
    } else if (sh_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

static int bgn_blend_state(uint32_t blend_mode, WGPUBlendState *out) {
    *out = (WGPUBlendState)WGPU_BLEND_STATE_INIT;
    out->color.operation = WGPUBlendOperation_Add;
    out->color.srcFactor = WGPUBlendFactor_SrcAlpha;
    out->color.dstFactor = WGPUBlendFactor_OneMinusSrcAlpha;
    out->alpha.operation = WGPUBlendOperation_Add;
    out->alpha.srcFactor = WGPUBlendFactor_One;
    out->alpha.dstFactor = WGPUBlendFactor_OneMinusSrcAlpha;
    switch (blend_mode) {
        case 0u:
            return 0;
        case 2u:
            out->color.dstFactor = WGPUBlendFactor_One;
            out->alpha.dstFactor = WGPUBlendFactor_One;
            return 1;
        case 3u:
            out->color.srcFactor = WGPUBlendFactor_One;
            return 1;
        case 4u:
            out->color.srcFactor = WGPUBlendFactor_Dst;
            return 1;
        default:
            return 1;
    }
}

static WGPUShaderStage map_shader_visibility(uint32_t vis_bits) {
    WGPUShaderStage s = WGPUShaderStage_None;
    if (vis_bits & 1u) s |= WGPUShaderStage_Vertex;
    if (vis_bits & 2u) s |= WGPUShaderStage_Fragment;
    if (vis_bits & 4u) s |= WGPUShaderStage_Compute;
    return s;
}

static WGPUTextureSampleType map_tex_sample_type(uint32_t code) {
    switch (code) {
        case 1u: return WGPUTextureSampleType_UnfilterableFloat;
        case 2u: return WGPUTextureSampleType_Depth;
        case 3u: return WGPUTextureSampleType_Sint;
        case 4u: return WGPUTextureSampleType_Uint;
        default: return WGPUTextureSampleType_Float;
    }
}

static WGPUTextureViewDimension map_tex_view_dim(uint32_t code) {
    switch (code) {
        case 1u: return WGPUTextureViewDimension_2DArray;
        case 2u: return WGPUTextureViewDimension_Cube;
        default: return WGPUTextureViewDimension_2D;
    }
}

static WGPUSamplerBindingType map_sampler_binding_type(uint32_t code) {
    switch (code) {
        case 1u: return WGPUSamplerBindingType_NonFiltering;
        case 2u: return WGPUSamplerBindingType_Comparison;
        default: return WGPUSamplerBindingType_Filtering;
    }
}

uint64_t bgn_create_bind_group_layout(uint64_t dev_h, const uint8_t *entries_bytes, size_t entries_len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0u;
    }
    if ((entries_len % 24u) != 0u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "malformed bind group layout entry buffer");
        return 0u;
    }
    uint32_t count = (uint32_t)(entries_len / 24u);
    WGPUBindGroupLayoutEntry stack_entries[32];
    WGPUBindGroupLayoutEntry *wentries = NULL;
    if (count > 0u) {
        wentries = count <= 32u
            ? stack_entries
            : (WGPUBindGroupLayoutEntry *)malloc((size_t)count * sizeof(WGPUBindGroupLayoutEntry));
        if (!wentries) return 0u;
    }
    BgnBglEntry *meta_entries = NULL;
    if (count > 0u) {
        meta_entries = (BgnBglEntry *)malloc((size_t)count * sizeof(BgnBglEntry));
        if (!meta_entries) {
            if (wentries && wentries != stack_entries) free(wentries);
            bgn_cb_set_error_cstr(d->cb, 1u, "create_bind_group_layout: allocation failed");
            return 0u;
        }
    }
    for (uint32_t i = 0u; i < count; ++i) {
        const uint8_t *rec = entries_bytes + (size_t)i * 24u;
        uint32_t binding = 0u, vis = 0u, kind = 0u, p0 = 0u, p1 = 0u, p2 = 0u;
        memcpy(&binding, rec + 0u, 4u);
        memcpy(&vis, rec + 4u, 4u);
        memcpy(&kind, rec + 8u, 4u);
        memcpy(&p0, rec + 12u, 4u);
        memcpy(&p1, rec + 16u, 4u);
        memcpy(&p2, rec + 20u, 4u);
        meta_entries[i].binding = binding;
        meta_entries[i].kind = kind;
        wentries[i] = (WGPUBindGroupLayoutEntry)WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        wentries[i].binding = binding;
        wentries[i].visibility = map_shader_visibility(vis);
        if (kind == 0u) {
            wentries[i].buffer.type = WGPUBufferBindingType_Uniform;
            wentries[i].buffer.hasDynamicOffset = WGPU_FALSE;
            wentries[i].buffer.minBindingSize = 0u;
        } else if (kind == 1u) {
            wentries[i].buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
            wentries[i].buffer.hasDynamicOffset = WGPU_FALSE;
            wentries[i].buffer.minBindingSize = 0u;
        } else if (kind == 2u) {
            wentries[i].buffer.type = WGPUBufferBindingType_Storage;
            wentries[i].buffer.hasDynamicOffset = WGPU_FALSE;
            wentries[i].buffer.minBindingSize = 0u;
        } else if (kind == 3u) {
            wentries[i].texture.sampleType = map_tex_sample_type(p0);
            wentries[i].texture.viewDimension = map_tex_view_dim(p1);
            wentries[i].texture.multisampled = p2 != 0u ? WGPU_TRUE : WGPU_FALSE;
        } else if (kind == 4u) {
            wentries[i].sampler.type = map_sampler_binding_type(p0);
        } else {
            free(meta_entries);
            if (wentries && wentries != stack_entries) free(wentries);
            bgn_cb_set_error_cstr(d->cb, 3u, "unknown bind group layout entry kind");
            return 0u;
        }
    }
    WGPUBindGroupLayoutDescriptor desc = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    desc.entryCount = count;
    desc.entries = wentries;
    bgn_push_validation_scope(d);
    WGPUBindGroupLayout layout = wgpuDeviceCreateBindGroupLayout(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    if (wentries && wentries != stack_entries) free(wentries);
    if (err || !layout) {
        free(meta_entries);
        if (layout) wgpuBindGroupLayoutRelease(layout);
        return 0u;
    }
    BgnBindGroupLayout *bgl = (BgnBindGroupLayout *)calloc(1, sizeof(BgnBindGroupLayout));
    if (!bgl) {
        free(meta_entries);
        wgpuBindGroupLayoutRelease(layout);
        bgn_cb_set_error_cstr(d->cb, 1u, "create_bind_group_layout: allocation failed");
        return 0u;
    }
    bgl->layout = layout;
    bgl->entries = meta_entries;
    bgl->entry_count = count;
    uint64_t bgl_id = bgn_ht_insert(&d->bgl_table, bgl);
    if (bgl_id == 0u) {
        bgn_bgl_free(bgl);
        return 0u;
    }
    return bgl_id;
}

void bgn_destroy_bind_group_layout(uint64_t dev_h, uint64_t bgl_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || bgl_id == 0u) return;
    BgnBindGroupLayout *bgl = (BgnBindGroupLayout *)bgn_ht_remove(&d->bgl_table, bgl_id);
    if (bgl) {
        bgn_bgl_free(bgl);
    } else {
        bgn_record_invalid_handle(dev_h);
    }
}

static WGPUPipelineLayout bgn_create_pipeline_layout(
    BgnDevice *d,
    const uint8_t *bgl_ids_bytes,
    size_t bgl_ids_len)
{
    if (!d) return NULL;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return NULL;
    }
    if ((bgl_ids_len % 8u) != 0u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "malformed pipeline bind group layout list");
        return NULL;
    }
    uint32_t count = (uint32_t)(bgl_ids_len / 8u);
    if (count > 8u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "pipeline exceeds maximum bind group layout count (8)");
        return NULL;
    }
    WGPUBindGroupLayout layouts[8];
    for (uint32_t i = 0u; i < count; ++i) {
        uint64_t lid = 0u;
        memcpy(&lid, bgl_ids_bytes + (size_t)i * 8u, 8u);
        BgnBindGroupLayout *bgl = (BgnBindGroupLayout *)bgn_ht_get(&d->bgl_table, lid);
        if (!bgl || !bgl->layout) {
            bgn_cb_set_error_cstr(d->cb, 2u, "pipeline references destroyed or invalid bind group layout");
            return NULL;
        }
        layouts[i] = bgl->layout;
    }
    WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
    pld.bindGroupLayoutCount = count;
    pld.bindGroupLayouts = count > 0u ? layouts : NULL;
    bgn_push_validation_scope(d);
    WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(d->device, &pld);
    int err = bgn_pop_validation_scope(d);
    if (err || !pl) {
        if (pl) wgpuPipelineLayoutRelease(pl);
        return NULL;
    }
    return pl;
}

static WGPUCompareFunction map_compare_func(uint32_t code) {
    switch (code) {
        case 1u: return WGPUCompareFunction_LessEqual;
        case 2u: return WGPUCompareFunction_Equal;
        case 3u: return WGPUCompareFunction_Greater;
        case 4u: return WGPUCompareFunction_GreaterEqual;
        case 5u: return WGPUCompareFunction_NotEqual;
        case 6u: return WGPUCompareFunction_Never;
        case 7u: return WGPUCompareFunction_Always;
        default: return WGPUCompareFunction_Less;
    }
}

uint64_t bgn_create_render_pipeline(
    uint64_t dev_h,
    uint64_t sh_h,
    const uint8_t *vs_ptr, size_t vs_len,
    const uint8_t *fs_ptr, size_t fs_len,
    const uint8_t *color_targets_bytes, size_t color_targets_len,
    uint32_t has_depth,
    uint32_t depth_fmt,
    uint32_t depth_write,
    uint32_t depth_compare,
    int32_t depth_bias_constant,
    float depth_bias_slope_scale,
    float depth_bias_clamp,
    uint32_t topology,
    uint32_t polygon_mode,
    uint32_t cull_mode,
    uint32_t sample_count,
    const uint8_t *vbufs_bytes, size_t vbufs_len,
    const uint8_t *bgl_ids_bytes, size_t bgl_ids_len)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    uint32_t color_count = (uint32_t)(color_targets_len / 8u);
    if (!d) return 0;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0;
    }
    if (sample_count == 0u || color_count > 8u || (color_count == 0u && !has_depth)) {
        bgn_cb_set_error_cstr(d->cb, 3u, "invalid render pipeline descriptor");
        return 0;
    }
    if (has_depth && !bgn_format_is_depth(depth_fmt)) {
        bgn_cb_set_error_cstr(d->cb, 3u, "render pipeline depth_format must be a depth format");
        return 0;
    }
    if (vs_len == 0u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "render pipeline requires non-empty vertex entry point");
        return 0;
    }
    if (color_count > 0u && fs_len == 0u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "render pipeline with color targets requires non-empty fragment entry point");
        return 0;
    }
    WGPUShaderModule shader_mod = (WGPUShaderModule)bgn_ht_get(&d->shader_table, sh_h);
    if (!shader_mod) {
        bgn_cb_set_error_cstr(d->cb, 2u, "create_render_pipeline references destroyed or invalid shader handle");
        return 0;
    }

    WGPUPipelineLayout pl = bgn_create_pipeline_layout(d, bgl_ids_bytes, bgl_ids_len);
    if (!pl) return 0;

    WGPUBlendState blends[8];
    WGPUColorTargetState color_targets[8];
    for (uint32_t i = 0u; i < color_count; ++i) {
        uint32_t cf = 0u, bm = 0u;
        memcpy(&cf, color_targets_bytes + (size_t)i * 8u + 0u, 4u);
        memcpy(&bm, color_targets_bytes + (size_t)i * 8u + 4u, 4u);
        int use_blend = bgn_blend_state(bm, &blends[i]);
        color_targets[i] = (WGPUColorTargetState)WGPU_COLOR_TARGET_STATE_INIT;
        color_targets[i].format = map_tex_format(cf);
        color_targets[i].blend = use_blend ? &blends[i] : NULL;
        color_targets[i].writeMask = WGPUColorWriteMask_All;
    }

    WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
    frag.module = shader_mod;
    frag.entryPoint = bgn_sv(fs_ptr, fs_len);
    frag.targetCount = color_count;
    frag.targets = (color_count > 0u) ? color_targets : NULL;

    WGPUVertexBufferLayout vbuf_layouts[8];
    WGPUVertexAttribute attrs[32];
    uint32_t vbuf_count = 0u;
    uint32_t attr_total = 0u;
    if (vbufs_bytes && vbufs_len >= 4u) {
        memcpy(&vbuf_count, vbufs_bytes, 4u);
        if (vbuf_count > 8u) {
            bgn_cb_set_error_cstr(d->cb, 3u, "render pipeline exceeds maximum vertex buffer count (8)");
            wgpuPipelineLayoutRelease(pl);
            return 0;
        }
        size_t cur = 4u;
        for (uint32_t vi = 0u; vi < vbuf_count; ++vi) {
            if (cur + 12u > vbufs_len) {
                bgn_cb_set_error_cstr(d->cb, 3u, "malformed render pipeline vertex buffer layout");
                wgpuPipelineLayoutRelease(pl);
                return 0;
            }
            uint32_t stride = 0u, step_mode = 0u, attr_count = 0u;
            memcpy(&stride, vbufs_bytes + cur + 0u, 4u);
            memcpy(&step_mode, vbufs_bytes + cur + 4u, 4u);
            memcpy(&attr_count, vbufs_bytes + cur + 8u, 4u);
            cur += 12u;
            if ((size_t)attr_count > (vbufs_len - cur) / 12u) {
                bgn_cb_set_error_cstr(d->cb, 3u, "malformed render pipeline vertex attributes");
                wgpuPipelineLayoutRelease(pl);
                return 0;
            }
            if (attr_count > 32u - attr_total) {
                bgn_cb_set_error_cstr(d->cb, 3u, "render pipeline exceeds maximum vertex attributes (32)");
                wgpuPipelineLayoutRelease(pl);
                return 0;
            }
            uint32_t attr_start = attr_total;
            for (uint32_t ai = 0u; ai < attr_count; ++ai) {
                uint32_t loc = 0u, off = 0u, vfmt = 0u;
                memcpy(&loc, vbufs_bytes + cur + 0u, 4u);
                memcpy(&off, vbufs_bytes + cur + 4u, 4u);
                memcpy(&vfmt, vbufs_bytes + cur + 8u, 4u);
                cur += 12u;
                attrs[attr_total] = (WGPUVertexAttribute)WGPU_VERTEX_ATTRIBUTE_INIT;
                attrs[attr_total].format = map_vert_format(vfmt);
                attrs[attr_total].offset = (uint64_t)off;
                attrs[attr_total].shaderLocation = loc;
                attr_total += 1u;
            }
            vbuf_layouts[vi] = (WGPUVertexBufferLayout)WGPU_VERTEX_BUFFER_LAYOUT_INIT;
            vbuf_layouts[vi].arrayStride = (uint64_t)stride;
            vbuf_layouts[vi].stepMode = (step_mode == 1u) ? WGPUVertexStepMode_Instance : WGPUVertexStepMode_Vertex;
            vbuf_layouts[vi].attributeCount = attr_count;
            vbuf_layouts[vi].attributes = attr_count > 0u ? &attrs[attr_start] : NULL;
        }
    }

    WGPURenderPipelineDescriptor desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    desc.layout = pl;
    desc.vertex.module = shader_mod;
    desc.vertex.entryPoint = bgn_sv(vs_ptr, vs_len);
    if (vbuf_count > 0u) {
        desc.vertex.bufferCount = vbuf_count;
        desc.vertex.buffers = vbuf_layouts;
    }

    desc.primitive.topology = (topology == 1u) ? WGPUPrimitiveTopology_LineList : WGPUPrimitiveTopology_TriangleList;
    desc.primitive.frontFace = WGPUFrontFace_CCW;
    if (cull_mode == 1u) {
        desc.primitive.cullMode = WGPUCullMode_Back;
    } else if (cull_mode == 2u) {
        desc.primitive.cullMode = WGPUCullMode_Front;
    } else {
        desc.primitive.cullMode = WGPUCullMode_None;
    }

    WGPUPrimitiveStateExtras prim_extras;
    memset(&prim_extras, 0, sizeof(prim_extras));
    if (polygon_mode == 1u && d->has_polygon_mode_line) {
        prim_extras.chain.sType = (WGPUSType)WGPUSType_PrimitiveStateExtras;
        prim_extras.polygonMode = WGPUPolygonMode_Line;
        prim_extras.conservative = WGPU_FALSE;
        desc.primitive.nextInChain = &prim_extras.chain;
    }

    desc.multisample.count = sample_count;
    desc.multisample.mask = 0xFFFFFFFFu;
    desc.fragment = (fs_len > 0u) ? &frag : NULL;

    WGPUDepthStencilState ds = WGPU_DEPTH_STENCIL_STATE_INIT;
    if (has_depth) {
        ds.format = map_tex_format(depth_fmt);
        ds.depthWriteEnabled = depth_write ? WGPUOptionalBool_True : WGPUOptionalBool_False;
        ds.depthCompare = map_compare_func(depth_compare);
        ds.depthBias = depth_bias_constant;
        ds.depthBiasSlopeScale = depth_bias_slope_scale;
        ds.depthBiasClamp = depth_bias_clamp;
        desc.depthStencil = &ds;
    }

    bgn_push_validation_scope(d);
    WGPURenderPipeline wpipe = wgpuDeviceCreateRenderPipeline(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    wgpuPipelineLayoutRelease(pl);
    if (err || !wpipe) {
        if (wpipe) wgpuRenderPipelineRelease(wpipe);
        return 0;
    }
    uint64_t pipe_id = bgn_ht_insert(&d->rpipe_table, wpipe);
    if (pipe_id == 0u) {
        wgpuRenderPipelineRelease(wpipe);
        bgn_cb_set_error_cstr(d->cb, 1u, "create_render_pipeline: handle table allocation failed");
        return 0u;
    }
    return pipe_id;
}

void bgn_destroy_render_pipeline(uint64_t dev_h, uint64_t pipe_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    WGPURenderPipeline wpipe = (WGPURenderPipeline)bgn_ht_remove(&d->rpipe_table, pipe_id);
    if (wpipe) {
        wgpuRenderPipelineRelease(wpipe);
    } else if (pipe_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

uint64_t bgn_create_compute_pipeline(
    uint64_t dev_h,
    uint64_t sh_h,
    const uint8_t *entry_ptr, size_t entry_len,
    const uint8_t *bgl_ids_bytes, size_t bgl_ids_len)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0;
    }
    if (entry_len == 0u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "invalid compute pipeline descriptor");
        return 0;
    }
    WGPUShaderModule shader_mod = (WGPUShaderModule)bgn_ht_get(&d->shader_table, sh_h);
    if (!shader_mod) {
        bgn_cb_set_error_cstr(d->cb, 2u, "create_compute_pipeline references destroyed or invalid shader handle");
        return 0;
    }
    WGPUPipelineLayout pl = bgn_create_pipeline_layout(d, bgl_ids_bytes, bgl_ids_len);
    if (!pl) return 0;
    WGPUComputePipelineDescriptor desc = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    desc.layout = pl;
    desc.compute.module = shader_mod;
    desc.compute.entryPoint = bgn_sv(entry_ptr, entry_len);
    bgn_push_validation_scope(d);
    WGPUComputePipeline wpipe = wgpuDeviceCreateComputePipeline(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    wgpuPipelineLayoutRelease(pl);
    if (err || !wpipe) {
        if (wpipe) wgpuComputePipelineRelease(wpipe);
        return 0;
    }
    uint64_t pipe_id = bgn_ht_insert(&d->cpipe_table, wpipe);
    if (pipe_id == 0u) {
        wgpuComputePipelineRelease(wpipe);
        bgn_cb_set_error_cstr(d->cb, 1u, "create_compute_pipeline: handle table allocation failed");
        return 0u;
    }
    return pipe_id;
}

void bgn_destroy_compute_pipeline(uint64_t dev_h, uint64_t pipe_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    WGPUComputePipeline wpipe = (WGPUComputePipeline)bgn_ht_remove(&d->cpipe_table, pipe_id);
    if (wpipe) {
        wgpuComputePipelineRelease(wpipe);
    } else if (pipe_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

static void bgn_bgb_fail(BgnBindGroupBuilder *bgb, uint32_t kind, const char *msg) {
    if (!bgb || bgb->had_error) return;
    bgb->had_error = 1u;
    bgb->err_kind = kind ? kind : 2u;
    if (msg && msg[0]) {
        size_t n = strlen(msg);
        if (n >= sizeof(bgb->err_msg)) n = sizeof(bgb->err_msg) - 1u;
        memcpy(bgb->err_msg, msg, n);
        bgb->err_msg[n] = '\0';
    }
}

static void bgn_bgb_free(BgnBindGroupBuilder *bgb) {
    if (!bgb) return;
    for (uint32_t i = 0; i < bgb->count; ++i) {
        if (bgb->entries[i].kind == 1 && bgb->entries[i].handle) {
            wgpuBufferRelease((WGPUBuffer)(uintptr_t)bgb->entries[i].handle);
        } else if (bgb->entries[i].kind == 2 && bgb->entries[i].handle) {
            wgpuTextureViewRelease((WGPUTextureView)(uintptr_t)bgb->entries[i].handle);
        }
    }
    free(bgb->entries);
    free(bgb);
}

uint64_t bgn_bg_begin(uint64_t dev_h, uint64_t bgl_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0u;
    }
    if (!bgn_ht_get(&d->bgl_table, bgl_id)) {
        bgn_cb_set_error_cstr(d->cb, 2u, "begin_bind_group references destroyed or invalid bind group layout");
        return 0u;
    }
    BgnBindGroupBuilder *bgb = (BgnBindGroupBuilder *)calloc(1, sizeof(BgnBindGroupBuilder));
    if (!bgb) {
        bgn_cb_set_error_cstr(d->cb, 1u, "begin_bind_group: allocation failed");
        return 0u;
    }
    bgb->dev = d;
    bgb->layout_id = bgl_id;
    uint64_t bgb_id = bgn_ht_insert(&d->bgb_table, bgb);
    if (bgb_id == 0u) {
        bgn_bgb_free(bgb);
        bgn_cb_set_error_cstr(d->cb, 1u, "begin_bind_group: handle table allocation failed");
        return 0u;
    }
    return bgb_id;
}

void bgn_bg_builder_fail(uint64_t dev_h, uint64_t bgb_id, uint32_t kind) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnBindGroupBuilder *bgb = (BgnBindGroupBuilder *)bgn_ht_get(&d->bgb_table, bgb_id);
    if (bgb) {
        bgn_bgb_fail(bgb, kind ? kind : 2u, "bind group builder received invalid or foreign handle");
    } else {
        bgn_record_invalid_handle(dev_h);
    }
}

static BgnBgEntry *bgn_bg_push(BgnBindGroupBuilder *bgb) {
    if (!bgb) return NULL;
    if (bgb->count == bgb->cap) {
        uint32_t next_cap = bgb->cap == 0u ? 16u : bgb->cap * 2u;
        if (next_cap <= bgb->cap) return NULL;
        BgnBgEntry *grown = (BgnBgEntry *)realloc(bgb->entries, (size_t)next_cap * sizeof(BgnBgEntry));
        if (!grown) return NULL;
        bgb->entries = grown;
        bgb->cap = next_cap;
    }
    return &bgb->entries[bgb->count++];
}

static int bgn_validate_bg_buffer_binding(
    const BgnDevice *d,
    const BgnBindGroupLayout *bgl,
    uint32_t binding,
    const BgnBuffer *b,
    uint64_t offset,
    uint64_t size,
    uint64_t *out_eff_size,
    const char **out_err_msg)
{
    if ((b->usage & (BGN_BUF_UNIFORM | BGN_BUF_STORAGE)) == 0u) {
        *out_err_msg = "bind_buffer: buffer lacks UNIFORM or STORAGE usage";
        return 0;
    }
    if (offset > b->logical_size || (size != 0ULL && size > b->logical_size - offset)) {
        *out_err_msg = "bind_buffer offset/size out of buffer bounds";
        return 0;
    }
    uint64_t eff_size = (size == 0ULL) ? (b->logical_size - offset) : size;
    if (eff_size == 0ULL) {
        *out_err_msg = "bind_buffer: buffer binding size must be greater than zero";
        return 0;
    }
    const BgnBglEntry *le = bgn_bgl_find_entry(bgl, binding);
    if (le) {
        if (le->kind == 0u) {
            if ((b->usage & BGN_BUF_UNIFORM) == 0u) {
                *out_err_msg = "bind_buffer: uniform binding requires UNIFORM buffer usage";
                return 0;
            }
            uint64_t u_align = (d && d->min_uniform_align > 0u) ? (uint64_t)d->min_uniform_align : 256ULL;
            if ((offset % u_align) != 0ULL) {
                *out_err_msg = "bind_buffer: uniform buffer offset misaligned";
                return 0;
            }
        } else if (le->kind == 1u || le->kind == 2u) {
            if ((b->usage & BGN_BUF_STORAGE) == 0u) {
                *out_err_msg = "bind_buffer: storage binding requires STORAGE buffer usage";
                return 0;
            }
            uint64_t s_align = (d && d->min_storage_align > 0u) ? (uint64_t)d->min_storage_align : 256ULL;
            if ((offset % s_align) != 0ULL) {
                *out_err_msg = "bind_buffer: storage buffer offset misaligned";
                return 0;
            }
            if ((eff_size & 3ULL) != 0ULL) {
                *out_err_msg = "bind_buffer: storage buffer binding size must be 4-byte aligned";
                return 0;
            }
        }
    }
    *out_eff_size = eff_size;
    return 1;
}

void bgn_bg_bind_buffer(uint64_t dev_h, uint64_t bgb_id, uint32_t binding, uint64_t buf_id, uint64_t offset, uint64_t size) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnBindGroupBuilder *bgb = (BgnBindGroupBuilder *)bgn_ht_get(&d->bgb_table, bgb_id);
    if (!bgb) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBindGroupLayout *bgl = (BgnBindGroupLayout *)bgn_ht_get(&d->bgl_table, bgb->layout_id);
    if (!bgl || !bgl->layout) {
        bgn_bgb_fail(bgb, 2u, "bind_buffer references destroyed or invalid bind group layout");
        return;
    }
    BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, buf_id);
    if (!b || !b->buf) {
        bgn_bgb_fail(bgb, 2u, "bind_buffer references destroyed or invalid buffer handle");
        return;
    }
    uint64_t eff_size = 0ULL;
    const char *err_msg = NULL;
    if (!bgn_validate_bg_buffer_binding(d, bgl, binding, b, offset, size, &eff_size, &err_msg)) {
        bgn_bgb_fail(bgb, 3u, err_msg);
        return;
    }
    BgnBgEntry *e = bgn_bg_push(bgb);
    if (!e) {
        bgn_bgb_fail(bgb, 1u, "bind_buffer: allocation failed");
        return;
    }
    wgpuBufferAddRef(b->buf);
    e->binding = binding;
    e->kind = 1;
    e->handle = (uint64_t)(uintptr_t)b->buf;
    e->tex_id = 0u;
    e->buf_id = buf_id;
    e->offset = offset;
    e->size = eff_size;
}

uint32_t bgn_bg_bind_texture(uint64_t dev_h, uint64_t bgb_id, uint32_t binding, uint64_t tex_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnBindGroupBuilder *bgb = (BgnBindGroupBuilder *)bgn_ht_get(&d->bgb_table, bgb_id);
    if (!bgb) {
        bgn_cb_set_error_cstr(d->cb, 2u, "bind_texture: invalid or consumed bind group builder");
        return 0u;
    }
    BgnTexture *t = (BgnTexture *)bgn_ht_get(&d->tex_table, tex_id);
    if (!t) {
        bgn_bgb_fail(bgb, 2u, "bind_texture references destroyed or invalid texture handle");
        bgn_cb_set_error_cstr(d->cb, 2u, "bind_texture references destroyed or invalid texture handle");
        return 0u;
    }
    WGPUTextureView view = bgn_binding_view(t);
    if (!view) {
        bgn_bgb_fail(bgb, 2u, "texture has no valid binding view");
        bgn_cb_set_error_cstr(d->cb, 2u, "texture has no valid binding view");
        return 0u;
    }
    BgnBgEntry *e = bgn_bg_push(bgb);
    if (!e) {
        bgn_bgb_fail(bgb, 1u, "bind_texture: allocation failed");
        bgn_cb_set_error_cstr(d->cb, 1u, "bind_texture: allocation failed");
        return 0u;
    }
    wgpuTextureViewAddRef(view);
    e->binding = binding;
    e->kind = 2;
    e->handle = (uint64_t)(uintptr_t)view;
    e->tex_id = tex_id;
    e->buf_id = 0u;
    e->offset = 0;
    e->size = 0;
    return 1u;
}

void bgn_bg_bind_sampler(uint64_t dev_h, uint64_t bgb_id, uint32_t binding, uint32_t linear_filter) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnBindGroupBuilder *bgb = (BgnBindGroupBuilder *)bgn_ht_get(&d->bgb_table, bgb_id);
    if (!bgb) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBgEntry *e = bgn_bg_push(bgb);
    if (!e) {
        bgn_bgb_fail(bgb, 1u, "bind_sampler: allocation failed");
        return;
    }
    e->binding = binding;
    e->kind = 3;
    e->handle = (uint64_t)linear_filter;
    e->tex_id = 0u;
    e->buf_id = 0u;
    e->offset = 0;
    e->size = 0;
}

uint64_t bgn_bg_build(uint64_t dev_h, uint64_t bgb_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnBindGroupBuilder *bgb = (BgnBindGroupBuilder *)bgn_ht_remove(&d->bgb_table, bgb_id);
    if (!bgb) {
        bgn_cb_set_error_cstr(d->cb, 2u, "build_bind_group: invalid or consumed bind group builder");
        return 0u;
    }
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        bgn_bgb_free(bgb);
        return 0u;
    }
    if (bgb->had_error) {
        bgn_cb_set_error_cstr(d->cb, bgb->err_kind ? bgb->err_kind : 2u,
            bgb->err_msg[0] ? bgb->err_msg : "build_bind_group: invalid binding");
        bgn_bgb_free(bgb);
        return 0u;
    }
    BgnBindGroupLayout *bgl = (BgnBindGroupLayout *)bgn_ht_get(&d->bgl_table, bgb->layout_id);
    if (!bgl || !bgl->layout) {
        bgn_cb_set_error_cstr(d->cb, 2u, "build_bind_group references destroyed or invalid bind group layout");
        bgn_bgb_free(bgb);
        return 0u;
    }
    uint32_t tex_count = 0u;
    uint32_t buf_count = 0u;
    for (uint32_t i = 0; i < bgb->count; ++i) {
        if (bgb->entries[i].kind == 1) {
            BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, bgb->entries[i].buf_id);
            if (!b || !b->buf) {
                bgn_cb_set_error_cstr(d->cb, 2u, "build_bind_group references destroyed or invalid buffer handle");
                bgn_bgb_free(bgb);
                return 0u;
            }
            uint64_t eff_size = 0ULL;
            const char *err_msg = NULL;
            if (!bgn_validate_bg_buffer_binding(
                    d,
                    bgl,
                    bgb->entries[i].binding,
                    b,
                    bgb->entries[i].offset,
                    bgb->entries[i].size,
                    &eff_size,
                    &err_msg)) {
                bgn_cb_set_error_cstr(d->cb, 3u, err_msg);
                bgn_bgb_free(bgb);
                return 0u;
            }
            bgb->entries[i].size = eff_size;
            buf_count += 1u;
        } else if (bgb->entries[i].kind == 2) {
            if (!bgn_ht_get(&d->tex_table, bgb->entries[i].tex_id)) {
                bgn_cb_set_error_cstr(d->cb, 2u, "build_bind_group references destroyed or invalid texture handle");
                bgn_bgb_free(bgb);
                return 0u;
            }
            tex_count += 1u;
        }
    }
    WGPUBindGroupEntry stack_entries[32];
    WGPUBindGroupEntry *wentries = NULL;
    if (bgb->count > 0u) {
        wentries = bgb->count <= 32u
            ? stack_entries
            : (WGPUBindGroupEntry *)malloc((size_t)bgb->count * sizeof(WGPUBindGroupEntry));
        if (!wentries) {
            bgn_cb_set_error_cstr(d->cb, 1u, "build_bind_group: allocation failed");
            bgn_bgb_free(bgb);
            return 0u;
        }
    }
    for (uint32_t i = 0; i < bgb->count; ++i) {
        wentries[i] = (WGPUBindGroupEntry)WGPU_BIND_GROUP_ENTRY_INIT;
        wentries[i].binding = bgb->entries[i].binding;
        if (bgb->entries[i].kind == 1) {
            wentries[i].buffer = (WGPUBuffer)(uintptr_t)bgb->entries[i].handle;
            wentries[i].offset = bgb->entries[i].offset;
            wentries[i].size = bgb->entries[i].size;
        } else if (bgb->entries[i].kind == 2) {
            wentries[i].textureView = (WGPUTextureView)(uintptr_t)bgb->entries[i].handle;
        } else if (bgb->entries[i].kind == 3) {
            switch (bgb->entries[i].handle) {
                case 0: wentries[i].sampler = d->sampler_nearest; break;
                case 1: wentries[i].sampler = d->sampler_linear; break;
                case 2: wentries[i].sampler = d->sampler_linear_clamp; break;
                case 3: wentries[i].sampler = d->sampler_nearest_clamp; break;
                case 4: wentries[i].sampler = d->sampler_comparison; break;
                default: wentries[i].sampler = d->sampler_linear; break;
            }
        }
    }
    WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bgd.layout = bgl->layout;
    bgd.entryCount = bgb->count;
    bgd.entries = wentries;
    bgn_push_validation_scope(d);
    WGPUBindGroup wbg = wgpuDeviceCreateBindGroup(d->device, &bgd);
    int err = bgn_pop_validation_scope(d);
    if (wentries && wentries != stack_entries) free(wentries);
    if (err || !wbg) {
        if (wbg) wgpuBindGroupRelease(wbg);
        bgn_bgb_free(bgb);
        return 0u;
    }
    BgnBindGroup *bg = (BgnBindGroup *)calloc(1, sizeof(BgnBindGroup));
    if (!bg) {
        wgpuBindGroupRelease(wbg);
        bgn_bgb_free(bgb);
        bgn_cb_set_error_cstr(d->cb, 1u, "build_bind_group: allocation failed");
        return 0u;
    }
    bg->bg = wbg;
    if (tex_count > 0u) {
        bg->tex_ids = (uint64_t *)malloc((size_t)tex_count * sizeof(uint64_t));
        if (!bg->tex_ids) {
            bgn_bg_free(bg);
            bgn_bgb_free(bgb);
            bgn_cb_set_error_cstr(d->cb, 1u, "build_bind_group: allocation failed");
            return 0u;
        }
        uint32_t out_i = 0u;
        for (uint32_t i = 0; i < bgb->count; ++i) {
            if (bgb->entries[i].kind == 2) {
                bg->tex_ids[out_i++] = bgb->entries[i].tex_id;
            }
        }
        bg->tex_count = tex_count;
    }
    if (buf_count > 0u) {
        bg->buf_ids = (uint64_t *)malloc((size_t)buf_count * sizeof(uint64_t));
        if (!bg->buf_ids) {
            bgn_bg_free(bg);
            bgn_bgb_free(bgb);
            bgn_cb_set_error_cstr(d->cb, 1u, "build_bind_group: allocation failed");
            return 0u;
        }
        uint32_t out_i = 0u;
        for (uint32_t i = 0; i < bgb->count; ++i) {
            if (bgb->entries[i].kind == 1) {
                bg->buf_ids[out_i++] = bgb->entries[i].buf_id;
            }
        }
        bg->buf_count = buf_count;
    }
    bgn_bgb_free(bgb);
    uint64_t bg_id = bgn_ht_insert(&d->bg_table, bg);
    if (bg_id == 0u) {
        bgn_bg_free(bg);
        bgn_cb_set_error_cstr(d->cb, 1u, "build_bind_group: handle table allocation failed");
        return 0u;
    }
    return bg_id;
}

void bgn_bg_discard(uint64_t dev_h, uint64_t bgb_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnBindGroupBuilder *bgb = (BgnBindGroupBuilder *)bgn_ht_remove(&d->bgb_table, bgb_id);
    if (bgb) {
        bgn_bgb_free(bgb);
    } else if (bgb_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

void bgn_bg_destroy(uint64_t dev_h, uint64_t bg_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnBindGroup *bg = (BgnBindGroup *)bgn_ht_remove(&d->bg_table, bg_id);
    if (bg) {
        bgn_bg_free(bg);
    } else if (bg_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

uint64_t bgn_begin_encoder(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || bgn_device_is_lost(d)) return 0;
    WGPUCommandEncoderDescriptor desc = WGPU_COMMAND_ENCODER_DESCRIPTOR_INIT;
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(d->device, &desc);
    if (!enc) return 0;
    BgnEncoder *e = (BgnEncoder *)calloc(1, sizeof(BgnEncoder));
    if (!e) {
        wgpuCommandEncoderRelease(enc);
        return 0;
    }
    e->dev = d;
    e->encoder = enc;
    uint64_t enc_id = bgn_ht_insert(&d->enc_table, e);
    if (enc_id == 0u) {
        bgn_enc_free(e);
        bgn_cb_set_error_cstr(d->cb, 1u, "begin_encoder: handle table allocation failed");
        return 0u;
    }
    return enc_id;
}

void bgn_enc_fail_by_id(uint64_t dev_h, uint64_t enc_id, uint32_t kind) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_get(&d->enc_table, enc_id);
    if (e) {
        bgn_enc_fail(e, kind ? kind : 2u, "encoder received invalid or foreign handle");
    } else {
        bgn_record_invalid_handle(dev_h);
    }
}

void bgn_render_pass_fail(uint64_t dev_h, uint64_t pass_id, uint32_t kind) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (rp && rp->enc) {
        bgn_enc_fail(rp->enc, kind ? kind : 2u, "render pass received invalid or foreign handle");
    } else {
        bgn_record_invalid_handle(dev_h);
    }
}

void bgn_compute_pass_fail(uint64_t dev_h, uint64_t pass_id, uint32_t kind) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnComputePass *cp = (BgnComputePass *)bgn_ht_get(&d->cpass_table, pass_id);
    if (cp && cp->enc) {
        bgn_enc_fail(cp->enc, kind ? kind : 2u, "compute pass received invalid or foreign handle");
    } else {
        bgn_record_invalid_handle(dev_h);
    }
}

static int bgn_tex_copy_required_bytes(
    const BgnTexture *t,
    uint64_t buf_off,
    uint32_t copy_w,
    uint32_t copy_h,
    uint32_t bpr,
    uint32_t rpi,
    uint64_t *out_bytes)
{
    if (!t || !out_bytes || copy_w == 0u || copy_h == 0u) return 0;
    uint32_t bw = 1u;
    uint32_t bh = 1u;
    bgn_format_block_dim(t->format, &bw, &bh);
    uint32_t bpb = bgn_format_block_bytes(t->format);
    if ((buf_off % (uint64_t)bpb) != 0ULL) return 0;
    if (bpr != 0u && (bpr & 255u) != 0u) return 0;
    uint64_t blocks_x = ((uint64_t)copy_w + (uint64_t)(bw - 1u)) / (uint64_t)bw;
    uint64_t blocks_y = ((uint64_t)copy_h + (uint64_t)(bh - 1u)) / (uint64_t)bh;
    if (rpi != 0u && (uint64_t)rpi < blocks_y) return 0;
    uint64_t row_bytes = blocks_x * (uint64_t)bpb;
    if (blocks_y == 1u) {
        if (bpr != 0u && (uint64_t)bpr < row_bytes) return 0;
        *out_bytes = row_bytes;
        return 1;
    }
    if (bpr == 0u || (uint64_t)bpr < row_bytes) return 0;
    uint64_t stride_rows = blocks_y - 1u;
    if (stride_rows > (UINT64_MAX - row_bytes) / (uint64_t)bpr) return 0;
    *out_bytes = stride_rows * (uint64_t)bpr + row_bytes;
    return 1;
}

void bgn_copy_buffer(uint64_t dev_h, uint64_t enc_id, uint64_t src_id, uint64_t src_off, uint64_t dst_id, uint64_t dst_off, uint64_t len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_get(&d->enc_table, enc_id);
    if (!e || !e->encoder) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBuffer *src = (BgnBuffer *)bgn_ht_get(&d->buf_table, src_id);
    BgnBuffer *dst = (BgnBuffer *)bgn_ht_get(&d->buf_table, dst_id);
    if (!src || !src->buf || !dst || !dst->buf) {
        bgn_enc_fail(e, 2u, "copy_buffer references destroyed or invalid buffer handle");
        return;
    }
    if (src_id == dst_id || src == dst || src->buf == dst->buf) {
        bgn_enc_fail(e, 3u, "copy_buffer: source and destination buffers must be distinct");
        return;
    }
    if ((src->usage & BGN_BUF_COPY_SRC) == 0u) {
        bgn_enc_fail(e, 3u, "copy_buffer: source buffer lacks COPY_SRC usage");
        return;
    }
    if ((dst->usage & BGN_BUF_COPY_DST) == 0u) {
        bgn_enc_fail(e, 3u, "copy_buffer: destination buffer lacks COPY_DST usage");
        return;
    }
    if ((src_off & 3ULL) != 0ULL || (dst_off & 3ULL) != 0ULL || (len & 3ULL) != 0ULL) {
        bgn_enc_fail(e, 3u, "copy_buffer: offsets and length must be 4-byte aligned");
        return;
    }
    if (src_off > src->logical_size || len > src->logical_size - src_off) {
        bgn_enc_fail(e, 3u, "copy_buffer: source range out of buffer bounds");
        return;
    }
    if (dst_off > dst->logical_size || len > dst->logical_size - dst_off) {
        bgn_enc_fail(e, 3u, "copy_buffer: destination range out of buffer bounds");
        return;
    }
    bgn_enc_track_buf(e, src_id);
    bgn_enc_track_buf(e, dst_id);
    if (len == 0u) return;
    wgpuCommandEncoderCopyBufferToBuffer(e->encoder, src->buf, src_off, dst->buf, dst_off, len);
}

void bgn_copy_buf_to_tex_region(
    uint64_t dev_h,
    uint64_t enc_id,
    uint64_t src_id,
    uint64_t src_off,
    uint32_t bpr,
    uint32_t rpi,
    uint64_t dst_tex_id,
    uint32_t mip_level,
    uint32_t x,
    uint32_t y,
    uint32_t width,
    uint32_t height)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_get(&d->enc_table, enc_id);
    if (!e || !e->encoder) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBuffer *src_b = (BgnBuffer *)bgn_ht_get(&d->buf_table, src_id);
    if (!src_b || !src_b->buf) {
        bgn_enc_fail(e, 2u, "copy_buf_to_tex references destroyed or invalid buffer handle");
        return;
    }
    BgnTexture *t = (BgnTexture *)bgn_ht_get(&d->tex_table, dst_tex_id);
    if (!t) {
        bgn_enc_fail(e, 2u, "copy_buf_to_tex references destroyed or invalid texture handle");
        return;
    }
    if ((src_b->usage & BGN_BUF_COPY_SRC) == 0u) {
        bgn_enc_fail(e, 3u, "copy_buf_to_tex: source buffer lacks COPY_SRC usage");
        return;
    }
    if ((t->usage & (uint64_t)WGPUTextureUsage_CopyDst) == 0u) {
        bgn_enc_fail(e, 3u, "copy_buf_to_tex: destination texture lacks COPY_DST usage");
        return;
    }
    if (t->sample_count != 1u) {
        bgn_enc_fail(e, 3u, "copy_buf_to_tex: destination texture must have sample_count == 1");
        return;
    }
    if (bgn_format_is_depth(t->format)) {
        bgn_enc_fail(e, 3u, "copy_buf_to_tex: buffer-to-depth/stencil texture copy is not supported");
        return;
    }
    uint32_t mips = t->mip_levels > 0u ? t->mip_levels : 1u;
    if (width == 0u || height == 0u || mip_level >= mips) {
        bgn_enc_fail(e, 3u, "copy_buf_to_tex: invalid mip level or zero copy extent");
        return;
    }
    uint32_t bw = 1u;
    uint32_t bh = 1u;
    bgn_format_block_dim(t->format, &bw, &bh);
    if ((bw > 1u || bh > 1u) &&
        ((x % bw) != 0u || (y % bh) != 0u || (width % bw) != 0u || (height % bh) != 0u)) {
        bgn_enc_fail(e, 3u, "copy_buf_to_tex: compressed texture origin and extent must be block-aligned");
        return;
    }
    uint32_t mip_w = bgn_mip_dim(t->width, mip_level);
    uint32_t mip_h = bgn_mip_dim(t->height, mip_level);
    uint32_t phys_w = bgn_phys_dim(mip_w, bw);
    uint32_t phys_h = bgn_phys_dim(mip_h, bh);
    if (phys_w == 0u || phys_h == 0u ||
        x > phys_w || width > phys_w - x ||
        y > phys_h || height > phys_h - y) {
        bgn_enc_fail(e, 3u, "copy_buf_to_tex: copy region out of texture bounds");
        return;
    }
    uint64_t req_bytes = 0u;
    if (!bgn_tex_copy_required_bytes(t, src_off, width, height, bpr, rpi, &req_bytes) ||
        src_off > src_b->logical_size || req_bytes > src_b->logical_size - src_off) {
        bgn_enc_fail(e, 3u, "copy_buf_to_tex: source buffer layout invalid or out of bounds");
        return;
    }
    bgn_enc_track_buf(e, src_id);
    bgn_enc_track_tex(e, dst_tex_id);
    WGPUTexelCopyBufferInfo src = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    src.buffer = src_b->buf;
    src.layout.offset = src_off;
    src.layout.bytesPerRow = bpr != 0u ? bpr : WGPU_COPY_STRIDE_UNDEFINED;
    src.layout.rowsPerImage = rpi != 0u ? rpi : WGPU_COPY_STRIDE_UNDEFINED;

    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = t->texture;
    dst.mipLevel = mip_level;
    dst.origin.x = x;
    dst.origin.y = y;
    dst.origin.z = 0u;
    dst.aspect = WGPUTextureAspect_All;

    WGPUExtent3D ext = WGPU_EXTENT_3D_INIT;
    ext.width = width;
    ext.height = height;
    ext.depthOrArrayLayers = 1;
    wgpuCommandEncoderCopyBufferToTexture(e->encoder, &src, &dst, &ext);
}

void bgn_copy_buf_to_tex(uint64_t dev_h, uint64_t enc_id, uint64_t src_id, uint64_t src_off, uint32_t bpr, uint32_t rpi, uint64_t dst_tex_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnTexture *t = (BgnTexture *)bgn_ht_get(&d->tex_table, dst_tex_id);
    uint32_t copy_w = 0u;
    uint32_t copy_h = 0u;
    if (t) {
        uint32_t bw = 1u;
        uint32_t bh = 1u;
        bgn_format_block_dim(t->format, &bw, &bh);
        copy_w = bgn_phys_dim(t->width, bw);
        copy_h = bgn_phys_dim(t->height, bh);
    }
    bgn_copy_buf_to_tex_region(dev_h, enc_id, src_id, src_off, bpr, rpi, dst_tex_id, 0u, 0u, 0u, copy_w, copy_h);
}

void bgn_copy_tex_to_buf_region(
    uint64_t dev_h,
    uint64_t enc_id,
    uint64_t src_tex_id,
    uint32_t mip_level,
    uint32_t x,
    uint32_t y,
    uint32_t width,
    uint32_t height,
    uint64_t dst_buf_id,
    uint64_t dst_off,
    uint32_t bpr,
    uint32_t rpi)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_get(&d->enc_table, enc_id);
    if (!e || !e->encoder) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnTexture *t = (BgnTexture *)bgn_ht_get(&d->tex_table, src_tex_id);
    if (!t) {
        bgn_enc_fail(e, 2u, "copy_tex_to_buf references destroyed or invalid texture handle");
        return;
    }
    BgnBuffer *dst_b = (BgnBuffer *)bgn_ht_get(&d->buf_table, dst_buf_id);
    if (!dst_b || !dst_b->buf) {
        bgn_enc_fail(e, 2u, "copy_tex_to_buf references destroyed or invalid buffer handle");
        return;
    }
    if ((t->usage & (uint64_t)WGPUTextureUsage_CopySrc) == 0u) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: source texture lacks COPY_SRC usage");
        return;
    }
    if ((dst_b->usage & BGN_BUF_COPY_DST) == 0u) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: destination buffer lacks COPY_DST usage");
        return;
    }
    if (t->sample_count != 1u) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: source texture must have sample_count == 1");
        return;
    }
    if (t->format == 10u) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: Depth24PlusStencil8 cannot be copied with aspect All");
        return;
    }
    uint32_t mips = t->mip_levels > 0u ? t->mip_levels : 1u;
    if (width == 0u || height == 0u || mip_level >= mips) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: invalid mip level or zero copy extent");
        return;
    }
    uint32_t bw = 1u;
    uint32_t bh = 1u;
    bgn_format_block_dim(t->format, &bw, &bh);
    if ((bw > 1u || bh > 1u) &&
        ((x % bw) != 0u || (y % bh) != 0u || (width % bw) != 0u || (height % bh) != 0u)) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: compressed texture origin and extent must be block-aligned");
        return;
    }
    uint32_t mip_w = bgn_mip_dim(t->width, mip_level);
    uint32_t mip_h = bgn_mip_dim(t->height, mip_level);
    if (t->format == 2u && (x != 0u || y != 0u || width != mip_w || height != mip_h)) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: Depth32Float copy must cover full subresource");
        return;
    }
    uint32_t phys_w = bgn_phys_dim(mip_w, bw);
    uint32_t phys_h = bgn_phys_dim(mip_h, bh);
    if (phys_w == 0u || phys_h == 0u ||
        x > phys_w || width > phys_w - x ||
        y > phys_h || height > phys_h - y) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: copy region out of texture bounds");
        return;
    }
    uint64_t req_bytes = 0u;
    if (!bgn_tex_copy_required_bytes(t, dst_off, width, height, bpr, rpi, &req_bytes) ||
        dst_off > dst_b->logical_size || req_bytes > dst_b->logical_size - dst_off) {
        bgn_enc_fail(e, 3u, "copy_tex_to_buf: destination buffer layout invalid or out of bounds");
        return;
    }
    bgn_enc_track_tex(e, src_tex_id);
    bgn_enc_track_buf(e, dst_buf_id);
    WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src.texture = t->texture;
    src.mipLevel = mip_level;
    src.origin.x = x;
    src.origin.y = y;
    src.origin.z = 0u;
    src.aspect = WGPUTextureAspect_All;

    WGPUTexelCopyBufferInfo dst = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    dst.buffer = dst_b->buf;
    dst.layout.offset = dst_off;
    dst.layout.bytesPerRow = bpr != 0u ? bpr : WGPU_COPY_STRIDE_UNDEFINED;
    dst.layout.rowsPerImage = rpi != 0u ? rpi : WGPU_COPY_STRIDE_UNDEFINED;

    WGPUExtent3D ext = WGPU_EXTENT_3D_INIT;
    ext.width = width;
    ext.height = height;
    ext.depthOrArrayLayers = 1;
    wgpuCommandEncoderCopyTextureToBuffer(e->encoder, &src, &dst, &ext);
}

void bgn_copy_tex_to_buf(uint64_t dev_h, uint64_t enc_id, uint64_t src_tex_id, uint64_t dst_buf_id, uint64_t dst_off, uint32_t bpr, uint32_t rpi) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnTexture *t = (BgnTexture *)bgn_ht_get(&d->tex_table, src_tex_id);
    uint32_t copy_w = 0u;
    uint32_t copy_h = 0u;
    if (t) {
        uint32_t bw = 1u;
        uint32_t bh = 1u;
        bgn_format_block_dim(t->format, &bw, &bh);
        copy_w = bgn_phys_dim(t->width, bw);
        copy_h = bgn_phys_dim(t->height, bh);
    }
    bgn_copy_tex_to_buf_region(dev_h, enc_id, src_tex_id, 0u, 0u, 0u, copy_w, copy_h, dst_buf_id, dst_off, bpr, rpi);
}

uint32_t bgn_copy_tex_to_tex_region(
    uint64_t dev_h,
    uint64_t enc_id,
    uint64_t src_tex_id,
    uint32_t src_mip,
    uint32_t src_x,
    uint32_t src_y,
    uint64_t dst_tex_id,
    uint32_t dst_mip,
    uint32_t dst_x,
    uint32_t dst_y,
    uint32_t width,
    uint32_t height)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_get(&d->enc_table, enc_id);
    if (!e || !e->encoder) {
        bgn_cb_set_error_cstr(d->cb, 2u, "copy_tex_to_tex: invalid encoder handle");
        return 0u;
    }
    BgnTexture *src_t = (BgnTexture *)bgn_ht_get(&d->tex_table, src_tex_id);
    BgnTexture *dst_t = (BgnTexture *)bgn_ht_get(&d->tex_table, dst_tex_id);
    if (!src_t || !dst_t) {
        bgn_enc_fail(e, 2u, "copy_tex_to_tex references destroyed or invalid texture handle");
        bgn_cb_set_error_cstr(d->cb, 2u, "copy_tex_to_tex references destroyed or invalid texture handle");
        return 0u;
    }
    if ((src_tex_id == dst_tex_id || src_t == dst_t || (src_t->texture && src_t->texture == dst_t->texture)) &&
        src_mip == dst_mip) {
        bgn_enc_fail(e, 3u, "copy_tex_to_tex: source and destination textures must not overlap");
        bgn_cb_set_error_cstr(d->cb, 3u, "copy_tex_to_tex: source and destination textures must not overlap");
        return 2u;
    }
    uint32_t src_mips = src_t->mip_levels > 0u ? src_t->mip_levels : 1u;
    uint32_t dst_mips = dst_t->mip_levels > 0u ? dst_t->mip_levels : 1u;
    if (width == 0u || height == 0u || src_mip >= src_mips || dst_mip >= dst_mips) {
        bgn_enc_fail(e, 3u, "copy_tex_to_tex extent out of bounds or zero");
        bgn_cb_set_error_cstr(d->cb, 3u, "copy_tex_to_tex extent out of bounds or zero");
        return 2u;
    }
    if (src_t->format != dst_t->format) {
        bgn_enc_fail(e, 3u, "copy_tex_to_tex: source and destination texture formats must match");
        bgn_cb_set_error_cstr(d->cb, 3u, "copy_tex_to_tex: source and destination texture formats must match");
        return 2u;
    }
    if (src_t->sample_count != dst_t->sample_count) {
        bgn_enc_fail(e, 3u, "copy_tex_to_tex: source and destination sample counts must match");
        bgn_cb_set_error_cstr(d->cb, 3u, "copy_tex_to_tex: source and destination sample counts must match");
        return 2u;
    }
    uint32_t bw = 1u;
    uint32_t bh = 1u;
    bgn_format_block_dim(src_t->format, &bw, &bh);
    uint32_t src_mip_w = bgn_mip_dim(src_t->width, src_mip);
    uint32_t src_mip_h = bgn_mip_dim(src_t->height, src_mip);
    uint32_t dst_mip_w = bgn_mip_dim(dst_t->width, dst_mip);
    uint32_t dst_mip_h = bgn_mip_dim(dst_t->height, dst_mip);
    uint32_t src_phys_w = bgn_phys_dim(src_mip_w, bw);
    uint32_t src_phys_h = bgn_phys_dim(src_mip_h, bh);
    uint32_t dst_phys_w = bgn_phys_dim(dst_mip_w, bw);
    uint32_t dst_phys_h = bgn_phys_dim(dst_mip_h, bh);
    if (src_phys_w == 0u || src_phys_h == 0u || dst_phys_w == 0u || dst_phys_h == 0u ||
        src_x > src_phys_w || width > src_phys_w - src_x ||
        src_y > src_phys_h || height > src_phys_h - src_y ||
        dst_x > dst_phys_w || width > dst_phys_w - dst_x ||
        dst_y > dst_phys_h || height > dst_phys_h - dst_y) {
        bgn_enc_fail(e, 3u, "copy_tex_to_tex extent out of bounds or zero");
        bgn_cb_set_error_cstr(d->cb, 3u, "copy_tex_to_tex extent out of bounds or zero");
        return 2u;
    }
    if (src_t->sample_count > 1u &&
        (src_x != 0u || src_y != 0u || dst_x != 0u || dst_y != 0u ||
         width != src_mip_w || height != src_mip_h || width != dst_mip_w || height != dst_mip_h)) {
        bgn_enc_fail(e, 3u, "copy_tex_to_tex: multisampled texture copy must cover full subresource");
        bgn_cb_set_error_cstr(d->cb, 3u, "copy_tex_to_tex: multisampled texture copy must cover full subresource");
        return 2u;
    }
    if (bgn_format_is_depth(src_t->format) &&
        (src_x != 0u || src_y != 0u || dst_x != 0u || dst_y != 0u ||
         width != src_mip_w || height != src_mip_h || width != dst_mip_w || height != dst_mip_h)) {
        bgn_enc_fail(e, 3u, "copy_tex_to_tex: depth texture copy must cover full subresource");
        bgn_cb_set_error_cstr(d->cb, 3u, "copy_tex_to_tex: depth texture copy must cover full subresource");
        return 2u;
    }
    if ((bw > 1u || bh > 1u) &&
        ((src_x % bw) != 0u || (src_y % bh) != 0u ||
         (dst_x % bw) != 0u || (dst_y % bh) != 0u ||
         (width % bw) != 0u || (height % bh) != 0u)) {
        bgn_enc_fail(e, 3u, "copy_tex_to_tex: compressed texture origins and extents must be block-aligned");
        bgn_cb_set_error_cstr(d->cb, 3u, "copy_tex_to_tex: compressed texture origins and extents must be block-aligned");
        return 2u;
    }
    if ((src_t->usage & (uint64_t)WGPUTextureUsage_CopySrc) == 0u) {
        const char *msg = src_t->is_swapchain
            ? "copy_tex_to_tex: swapchain surface does not support COPY_SRC"
            : "copy_tex_to_tex: source texture lacks COPY_SRC usage";
        bgn_enc_fail(e, 3u, msg);
        bgn_cb_set_error_cstr(d->cb, 3u, msg);
        return 2u;
    }
    if ((dst_t->usage & (uint64_t)WGPUTextureUsage_CopyDst) == 0u) {
        const char *msg = dst_t->is_swapchain
            ? "copy_tex_to_tex: swapchain surface does not support COPY_DST"
            : "copy_tex_to_tex: destination texture lacks COPY_DST usage";
        bgn_enc_fail(e, 3u, msg);
        bgn_cb_set_error_cstr(d->cb, 3u, msg);
        return 2u;
    }
    bgn_enc_track_tex(e, src_tex_id);
    bgn_enc_track_tex(e, dst_tex_id);
    WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src.texture = src_t->texture;
    src.mipLevel = src_mip;
    src.origin.x = src_x;
    src.origin.y = src_y;
    src.aspect = WGPUTextureAspect_All;

    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = dst_t->texture;
    dst.mipLevel = dst_mip;
    dst.origin.x = dst_x;
    dst.origin.y = dst_y;
    dst.aspect = WGPUTextureAspect_All;

    WGPUExtent3D ext = WGPU_EXTENT_3D_INIT;
    ext.width = width;
    ext.height = height;
    ext.depthOrArrayLayers = 1;
    wgpuCommandEncoderCopyTextureToTexture(e->encoder, &src, &dst, &ext);
    return 1u;
}

uint32_t bgn_copy_tex_to_tex(uint64_t dev_h, uint64_t enc_id, uint64_t src_tex_id, uint64_t dst_tex_id, uint32_t width, uint32_t height) {
    return bgn_copy_tex_to_tex_region(dev_h, enc_id, src_tex_id, 0u, 0u, 0u, dst_tex_id, 0u, 0u, 0u, width, height);
}

static uint64_t bgn_register_rpass(BgnDevice *d, BgnRenderPass *rp) {
    uint64_t pid = bgn_ht_insert(&d->rpass_table, rp);
    if (pid == 0u) {
        if (rp->pass) wgpuRenderPassEncoderRelease(rp->pass);
        if (rp->enc) bgn_enc_free(rp->enc);
        free(rp);
        bgn_cb_set_error_cstr(d->cb, 1u, "begin_render: handle table allocation failed");
        return 0u;
    }
    return pid;
}

uint64_t bgn_begin_render(
    uint64_t dev_h,
    uint64_t enc_id,
    const uint8_t *atts_bytes, size_t atts_len,
    uint32_t has_depth,
    uint64_t depth_tex_id,
    uint32_t depth_load_op,
    uint32_t depth_store_op,
    float depth_clear,
    uint32_t depth_read_only)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_remove(&d->enc_table, enc_id);
    if (!e || !e->encoder) {
        if (e) bgn_enc_free(e);
        bgn_record_invalid_handle(dev_h);
        return 0u;
    }
    BgnRenderPass *rp = (BgnRenderPass *)calloc(1, sizeof(BgnRenderPass));
    if (!rp) {
        bgn_enc_free(e);
        return 0u;
    }
    rp->enc = e;

    uint32_t count = (atts_bytes != NULL) ? (uint32_t)(atts_len / 44u) : 0u;
    if (count > 8u || (count == 0u && !(has_depth && depth_tex_id))) {
        bgn_enc_fail(e, 3u, "render pass requires at least one color or depth attachment");
        return bgn_register_rpass(d, rp);
    }

    WGPURenderPassColorAttachment color_atts[8];
    for (uint32_t i = 0u; i < count; ++i) {
        const uint8_t *rec = atts_bytes + (size_t)i * 44u;
        uint64_t target_id = 0u, resolve_id = 0u;
        uint32_t has_resolve = 0u, load_op = 0u, store_op = 0u;
        float cr = 0.0f, cg = 0.0f, cb = 0.0f, ca = 1.0f;
        memcpy(&target_id, rec + 0u, 8u);
        memcpy(&resolve_id, rec + 8u, 8u);
        memcpy(&has_resolve, rec + 16u, 4u);
        memcpy(&load_op, rec + 20u, 4u);
        memcpy(&store_op, rec + 24u, 4u);
        memcpy(&cr, rec + 28u, 4u);
        memcpy(&cg, rec + 32u, 4u);
        memcpy(&cb, rec + 36u, 4u);
        memcpy(&ca, rec + 40u, 4u);

        BgnTexture *ct = (BgnTexture *)bgn_ht_get(&d->tex_table, target_id);
        if (!ct) {
            bgn_enc_fail(e, 2u, "render pass references destroyed or invalid color texture handle");
            return bgn_register_rpass(d, rp);
        }
        bgn_enc_track_tex(e, target_id);
        color_atts[i] = (WGPURenderPassColorAttachment)WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
        color_atts[i].view = bgn_attachment_view(ct);
        if (has_resolve != 0u) {
            BgnTexture *rt = (BgnTexture *)bgn_ht_get(&d->tex_table, resolve_id);
            if (!rt) {
                bgn_enc_fail(e, 2u, "render pass references destroyed or invalid resolve texture handle");
                return bgn_register_rpass(d, rp);
            }
            bgn_enc_track_tex(e, resolve_id);
            color_atts[i].resolveTarget = bgn_attachment_view(rt);
        }
        color_atts[i].depthSlice = WGPU_DEPTH_SLICE_UNDEFINED;
        color_atts[i].loadOp = (load_op == 0u) ? WGPULoadOp_Clear : WGPULoadOp_Load;
        color_atts[i].storeOp = (store_op == 0u) ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
        color_atts[i].clearValue.r = (double)cr;
        color_atts[i].clearValue.g = (double)cg;
        color_atts[i].clearValue.b = (double)cb;
        color_atts[i].clearValue.a = (double)ca;
    }

    WGPURenderPassDepthStencilAttachment depth_att = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
    WGPURenderPassDescriptor pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    pass_desc.colorAttachmentCount = count;
    pass_desc.colorAttachments = count > 0u ? color_atts : NULL;

    if (has_depth) {
        BgnTexture *dt = (BgnTexture *)bgn_ht_get(&d->tex_table, depth_tex_id);
        if (!dt) {
            bgn_enc_fail(e, 2u, "render pass references destroyed or invalid depth texture handle");
            return bgn_register_rpass(d, rp);
        }
        bgn_enc_track_tex(e, depth_tex_id);
        depth_att.view = bgn_attachment_view(dt);
        if (depth_read_only != 0u) {
            depth_att.depthReadOnly = WGPU_TRUE;
            depth_att.depthLoadOp = WGPULoadOp_Undefined;
            depth_att.depthStoreOp = WGPUStoreOp_Undefined;
            if (dt->format == 10u) {
                depth_att.stencilReadOnly = WGPU_TRUE;
                depth_att.stencilLoadOp = WGPULoadOp_Undefined;
                depth_att.stencilStoreOp = WGPUStoreOp_Undefined;
            }
        } else {
            depth_att.depthReadOnly = WGPU_FALSE;
            depth_att.depthLoadOp = (depth_load_op == 0u) ? WGPULoadOp_Clear : WGPULoadOp_Load;
            depth_att.depthStoreOp = (depth_store_op == 0u) ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
            depth_att.depthClearValue = depth_clear;
            if (dt->format == 10u) {
                depth_att.stencilReadOnly = WGPU_FALSE;
                depth_att.stencilLoadOp = WGPULoadOp_Clear;
                depth_att.stencilStoreOp = WGPUStoreOp_Discard;
                depth_att.stencilClearValue = 0u;
            }
        }
        pass_desc.depthStencilAttachment = &depth_att;
    }

    rp->pass = wgpuCommandEncoderBeginRenderPass(e->encoder, &pass_desc);
    return bgn_register_rpass(d, rp);
}

void bgn_set_render_pipeline(uint64_t dev_h, uint64_t pass_id, uint64_t pipe_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    WGPURenderPipeline wpipe = (WGPURenderPipeline)bgn_ht_get(&d->rpipe_table, pipe_id);
    if (!wpipe) {
        if (rp->enc) bgn_enc_fail(rp->enc, 2u, "set_render_pipeline references destroyed or invalid pipeline handle");
        return;
    }
    if (!rp->pass) return;
    rp->has_active_pipe = 1u;
    wgpuRenderPassEncoderSetPipeline(rp->pass, wpipe);
}

void bgn_set_render_bind_group(uint64_t dev_h, uint64_t pass_id, uint32_t index, uint64_t bg_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBindGroup *bg = (BgnBindGroup *)bgn_ht_get(&d->bg_table, bg_id);
    if (!bg || !bg->bg) {
        if (rp->enc) bgn_enc_fail(rp->enc, 2u, "set_render_bind_group references destroyed or invalid bind group handle");
        return;
    }
    if (!rp->pass || !rp->enc) return;
    for (uint32_t i = 0u; i < bg->tex_count; ++i) {
        bgn_enc_track_tex(rp->enc, bg->tex_ids[i]);
    }
    for (uint32_t i = 0u; i < bg->buf_count; ++i) {
        bgn_enc_track_buf(rp->enc, bg->buf_ids[i]);
    }
    wgpuRenderPassEncoderSetBindGroup(rp->pass, index, bg->bg, 0, NULL);
}

void bgn_set_vertex_buffer(uint64_t dev_h, uint64_t pass_id, uint32_t slot, uint64_t buf_id, uint64_t offset, uint64_t size) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, buf_id);
    if (!b || !b->buf) {
        if (rp->enc) bgn_enc_fail(rp->enc, 2u, "set_vertex_buffer references destroyed or invalid buffer handle");
        return;
    }
    if ((b->usage & BGN_BUF_VERTEX) == 0u) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "set_vertex_buffer: buffer lacks VERTEX usage");
        return;
    }
    if ((offset & 3ULL) != 0ULL) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "set_vertex_buffer offset must be 4-byte aligned");
        return;
    }
    if (offset > b->logical_size || (size != 0ULL && size > b->logical_size - offset)) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "set_vertex_buffer offset/size out of buffer bounds");
        return;
    }
    uint64_t eff_size = (size == 0ULL) ? (b->logical_size - offset) : size;
    if (eff_size == 0ULL) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "set_vertex_buffer: buffer slice size must be greater than zero");
        return;
    }
    if (!rp->pass || !rp->enc) return;
    bgn_enc_track_buf(rp->enc, buf_id);
    wgpuRenderPassEncoderSetVertexBuffer(rp->pass, slot, b->buf, offset, eff_size);
}

void bgn_set_index_buffer(uint64_t dev_h, uint64_t pass_id, uint64_t buf_id, uint32_t fmt, uint64_t offset, uint64_t size) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, buf_id);
    if (!b || !b->buf) {
        if (rp->enc) bgn_enc_fail(rp->enc, 2u, "set_index_buffer references destroyed or invalid buffer handle");
        return;
    }
    if ((b->usage & BGN_BUF_INDEX) == 0u) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "set_index_buffer: buffer lacks INDEX usage");
        return;
    }
    uint64_t align = (fmt == 0u) ? 2ULL : 4ULL;
    if ((offset % align) != 0ULL) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "set_index_buffer offset alignment invalid");
        return;
    }
    if (offset > b->logical_size || (size != 0ULL && size > b->logical_size - offset)) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "set_index_buffer offset/size out of buffer bounds");
        return;
    }
    uint64_t eff_size = (size == 0ULL) ? (b->logical_size - offset) : size;
    if (eff_size == 0ULL) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "set_index_buffer: buffer slice size must be greater than zero");
        return;
    }
    if (!rp->pass || !rp->enc) return;
    bgn_enc_track_buf(rp->enc, buf_id);
    WGPUIndexFormat ifmt = (fmt == 0) ? WGPUIndexFormat_Uint16 : WGPUIndexFormat_Uint32;
    wgpuRenderPassEncoderSetIndexBuffer(rp->pass, b->buf, ifmt, offset, eff_size);
}

void bgn_set_viewport(uint64_t dev_h, uint64_t pass_id, float x, float y, float w, float h, float min_depth, float max_depth) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    if (!rp->pass) return;
    wgpuRenderPassEncoderSetViewport(rp->pass, x, y, w, h, min_depth, max_depth);
}

void bgn_set_scissor(uint64_t dev_h, uint64_t pass_id, uint32_t x, uint32_t y, uint32_t w, uint32_t h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    if (!rp->pass) return;
    wgpuRenderPassEncoderSetScissorRect(rp->pass, x, y, w, h);
}

void bgn_draw(uint64_t dev_h, uint64_t pass_id, uint32_t vertices, uint32_t instances, uint32_t first_v, uint32_t first_i) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    if (!rp->pass) return;
    if (!rp->has_active_pipe) {
        if (rp->enc) {
            bgn_enc_fail(rp->enc, 1u, "draw called without active render pipeline");
            bgn_cb_record_uncaptured_cstr(d->cb, "draw called without active render pipeline");
        }
        return;
    }
    wgpuRenderPassEncoderDraw(rp->pass, vertices, instances, first_v, first_i);
}

void bgn_draw_indexed(uint64_t dev_h, uint64_t pass_id, uint32_t indices, uint32_t instances, uint32_t first_idx, int32_t base_v, uint32_t first_i) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    if (!rp->pass) return;
    if (!rp->has_active_pipe) {
        if (rp->enc) {
            bgn_enc_fail(rp->enc, 1u, "draw_indexed called without active render pipeline");
            bgn_cb_record_uncaptured_cstr(d->cb, "draw_indexed called without active render pipeline");
        }
        return;
    }
    wgpuRenderPassEncoderDrawIndexed(rp->pass, indices, instances, first_idx, base_v, first_i);
}

void bgn_draw_indirect(uint64_t dev_h, uint64_t pass_id, uint64_t buf_id, uint64_t offset) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, buf_id);
    if (!b || !b->buf) {
        if (rp->enc) bgn_enc_fail(rp->enc, 2u, "draw_indirect references destroyed or invalid buffer handle");
        return;
    }
    if ((b->usage & BGN_BUF_INDIRECT) == 0u) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "draw_indirect: buffer lacks INDIRECT usage");
        return;
    }
    if ((offset & 3ULL) != 0ULL || offset > b->logical_size || 16ULL > b->logical_size - offset) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "draw_indirect: offset/range out of buffer bounds");
        return;
    }
    if (!rp->pass || !rp->enc) return;
    if (!rp->has_active_pipe) {
        bgn_enc_fail(rp->enc, 1u, "draw_indirect called without active render pipeline");
        bgn_cb_record_uncaptured_cstr(d->cb, "draw_indirect called without active render pipeline");
        return;
    }
    bgn_enc_track_buf(rp->enc, buf_id);
    wgpuRenderPassEncoderDrawIndirect(rp->pass, b->buf, offset);
}

void bgn_draw_indexed_indirect(uint64_t dev_h, uint64_t pass_id, uint64_t buf_id, uint64_t offset) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_get(&d->rpass_table, pass_id);
    if (!rp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, buf_id);
    if (!b || !b->buf) {
        if (rp->enc) bgn_enc_fail(rp->enc, 2u, "draw_indexed_indirect references destroyed or invalid buffer handle");
        return;
    }
    if ((b->usage & BGN_BUF_INDIRECT) == 0u) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "draw_indexed_indirect: buffer lacks INDIRECT usage");
        return;
    }
    if ((offset & 3ULL) != 0ULL || offset > b->logical_size || 20ULL > b->logical_size - offset) {
        if (rp->enc) bgn_enc_fail(rp->enc, 3u, "draw_indexed_indirect: offset/range out of buffer bounds");
        return;
    }
    if (!rp->pass || !rp->enc) return;
    if (!rp->has_active_pipe) {
        bgn_enc_fail(rp->enc, 1u, "draw_indexed_indirect called without active render pipeline");
        bgn_cb_record_uncaptured_cstr(d->cb, "draw_indexed_indirect called without active render pipeline");
        return;
    }
    bgn_enc_track_buf(rp->enc, buf_id);
    wgpuRenderPassEncoderDrawIndexedIndirect(rp->pass, b->buf, offset);
}

uint64_t bgn_end_render(uint64_t dev_h, uint64_t pass_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnRenderPass *rp = (BgnRenderPass *)bgn_ht_remove(&d->rpass_table, pass_id);
    if (!rp) {
        if (pass_id != 0u) bgn_record_invalid_handle(dev_h);
        return 0u;
    }
    BgnEncoder *enc = rp->enc;
    if (rp->pass) {
        bgn_push_validation_scope(d);
        wgpuRenderPassEncoderEnd(rp->pass);
        if (bgn_pop_validation_scope(d) && enc) {
            bgn_enc_fail(enc, 1u, NULL);
        }
        wgpuRenderPassEncoderRelease(rp->pass);
    }
    free(rp);
    if (!enc) return 0u;
    uint64_t enc_id = bgn_ht_insert(&d->enc_table, enc);
    if (enc_id == 0u) {
        bgn_cb_set_error_cstr(d->cb, 1u, "end_render: handle table allocation failed");
        bgn_enc_free(enc);
        return 0u;
    }
    return enc_id;
}

uint64_t bgn_begin_compute(uint64_t dev_h, uint64_t enc_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_remove(&d->enc_table, enc_id);
    if (!e || !e->encoder) {
        if (e) bgn_enc_free(e);
        bgn_record_invalid_handle(dev_h);
        return 0u;
    }
    WGPUComputePassDescriptor desc = WGPU_COMPUTE_PASS_DESCRIPTOR_INIT;
    WGPUComputePassEncoder pass = wgpuCommandEncoderBeginComputePass(e->encoder, &desc);
    BgnComputePass *cp = (BgnComputePass *)calloc(1, sizeof(BgnComputePass));
    if (!cp) {
        if (pass) wgpuComputePassEncoderRelease(pass);
        bgn_enc_free(e);
        return 0u;
    }
    cp->enc = e;
    cp->pass = pass;
    uint64_t pid = bgn_ht_insert(&d->cpass_table, cp);
    if (pid == 0u) {
        if (cp->pass) wgpuComputePassEncoderRelease(cp->pass);
        bgn_enc_free(cp->enc);
        free(cp);
        bgn_cb_set_error_cstr(d->cb, 1u, "begin_compute: handle table allocation failed");
        return 0u;
    }
    return pid;
}

void bgn_set_compute_pipeline(uint64_t dev_h, uint64_t pass_id, uint64_t pipe_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnComputePass *cp = (BgnComputePass *)bgn_ht_get(&d->cpass_table, pass_id);
    if (!cp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    WGPUComputePipeline wpipe = (WGPUComputePipeline)bgn_ht_get(&d->cpipe_table, pipe_id);
    if (!wpipe) {
        if (cp->enc) bgn_enc_fail(cp->enc, 2u, "set_compute_pipeline references destroyed or invalid pipeline handle");
        return;
    }
    if (!cp->pass) return;
    cp->has_active_pipe = 1u;
    wgpuComputePassEncoderSetPipeline(cp->pass, wpipe);
}

void bgn_set_compute_bind_group(uint64_t dev_h, uint64_t pass_id, uint32_t index, uint64_t bg_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnComputePass *cp = (BgnComputePass *)bgn_ht_get(&d->cpass_table, pass_id);
    if (!cp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnBindGroup *bg = (BgnBindGroup *)bgn_ht_get(&d->bg_table, bg_id);
    if (!bg || !bg->bg) {
        if (cp->enc) bgn_enc_fail(cp->enc, 2u, "set_compute_bind_group references destroyed or invalid bind group handle");
        return;
    }
    if (!cp->pass || !cp->enc) return;
    for (uint32_t i = 0u; i < bg->tex_count; ++i) {
        bgn_enc_track_tex(cp->enc, bg->tex_ids[i]);
    }
    for (uint32_t i = 0u; i < bg->buf_count; ++i) {
        bgn_enc_track_buf(cp->enc, bg->buf_ids[i]);
    }
    wgpuComputePassEncoderSetBindGroup(cp->pass, index, bg->bg, 0, NULL);
}

void bgn_dispatch(uint64_t dev_h, uint64_t pass_id, uint32_t x, uint32_t y, uint32_t z) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnComputePass *cp = (BgnComputePass *)bgn_ht_get(&d->cpass_table, pass_id);
    if (!cp) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    if (!cp->pass) return;
    if (!cp->has_active_pipe) {
        if (cp->enc) {
            bgn_enc_fail(cp->enc, 1u, "dispatch called without active compute pipeline");
            bgn_cb_record_uncaptured_cstr(d->cb, "dispatch called without active compute pipeline");
        }
        return;
    }
    wgpuComputePassEncoderDispatchWorkgroups(cp->pass, x, y, z);
}

uint64_t bgn_end_compute(uint64_t dev_h, uint64_t pass_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnComputePass *cp = (BgnComputePass *)bgn_ht_remove(&d->cpass_table, pass_id);
    if (!cp) {
        if (pass_id != 0u) bgn_record_invalid_handle(dev_h);
        return 0u;
    }
    BgnEncoder *enc = cp->enc;
    if (cp->pass) {
        bgn_push_validation_scope(d);
        wgpuComputePassEncoderEnd(cp->pass);
        if (bgn_pop_validation_scope(d) && enc) {
            bgn_enc_fail(enc, 1u, NULL);
        }
        wgpuComputePassEncoderRelease(cp->pass);
    }
    free(cp);
    if (!enc) return 0u;
    uint64_t enc_id = bgn_ht_insert(&d->enc_table, enc);
    if (enc_id == 0u) {
        bgn_cb_set_error_cstr(d->cb, 1u, "end_compute: handle table allocation failed");
        bgn_enc_free(enc);
        return 0u;
    }
    return enc_id;
}

uint64_t bgn_finish_encoder(uint64_t dev_h, uint64_t enc_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_remove(&d->enc_table, enc_id);
    if (!e) {
        bgn_record_invalid_handle(dev_h);
        return 0u;
    }
    WGPUCommandBufferDescriptor desc = WGPU_COMMAND_BUFFER_DESCRIPTOR_INIT;
    bgn_push_validation_scope(d);
    WGPUCommandBuffer cmd = e->encoder ? wgpuCommandEncoderFinish(e->encoder, &desc) : NULL;
    int err = bgn_pop_validation_scope(d);
    if (e->encoder) {
        wgpuCommandEncoderRelease(e->encoder);
        e->encoder = NULL;
    }
    if (err || cmd == NULL) {
        bgn_enc_fail(e, 1u, NULL);
    }
    BgnCommandBuffer *cb = (BgnCommandBuffer *)calloc(1, sizeof(BgnCommandBuffer));
    if (!cb) {
        if (cmd) wgpuCommandBufferRelease(cmd);
        bgn_enc_free(e);
        return 0u;
    }
    if (e->had_error) {
        if (cmd) wgpuCommandBufferRelease(cmd);
        cb->cmd = NULL;
        cb->err_kind = e->err_kind ? e->err_kind : 1u;
        memcpy(cb->err_msg, e->err_msg, sizeof(cb->err_msg));
    } else {
        cb->cmd = cmd;
        cb->err_kind = 0u;
        cb->ref_tex_ids = e->ref_tex_ids;
        cb->ref_tex_count = e->ref_tex_count;
        e->ref_tex_ids = NULL;
        e->ref_tex_count = 0u;
        e->ref_tex_cap = 0u;
        cb->ref_buf_ids = e->ref_buf_ids;
        cb->ref_buf_count = e->ref_buf_count;
        e->ref_buf_ids = NULL;
        e->ref_buf_count = 0u;
        e->ref_buf_cap = 0u;
        cb->ref_qs_ids = e->ref_qs_ids;
        cb->ref_qs_count = e->ref_qs_count;
        e->ref_qs_ids = NULL;
        e->ref_qs_count = 0u;
        e->ref_qs_cap = 0u;
        cb->cpu_ts_ops = e->cpu_ts_ops;
        cb->cpu_ts_count = e->cpu_ts_count;
        e->cpu_ts_ops = NULL;
        e->cpu_ts_count = 0u;
        e->cpu_ts_cap = 0u;
    }
    bgn_enc_free(e);
    uint64_t cmd_id = bgn_ht_insert(&d->cmd_table, cb);
    if (cmd_id == 0u) {
        bgn_cmd_free(cb);
        bgn_cb_set_error_cstr(d->cb, 1u, "finish_encoder: handle table allocation failed");
        return 0u;
    }
    return cmd_id;
}

void bgn_discard_encoder(uint64_t dev_h, uint64_t enc_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_remove(&d->enc_table, enc_id);
    if (e) {
        bgn_enc_free(e);
    } else if (enc_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

void bgn_discard_commands(uint64_t dev_h, uint64_t cmd_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnCommandBuffer *cb = (BgnCommandBuffer *)bgn_ht_remove(&d->cmd_table, cmd_id);
    if (cb) {
        bgn_cmd_free(cb);
    } else if (cmd_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

uint64_t bgn_submit(uint64_t dev_h, uint64_t cmd_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    BgnCommandBuffer *cb = (BgnCommandBuffer *)bgn_ht_remove(&d->cmd_table, cmd_id);
    if (bgn_device_is_lost(d) || !cb) {
        if (bgn_device_is_lost(d)) {
            bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        } else {
            bgn_cb_set_error_cstr(d->cb, 2u, "submit: invalid or destroyed command buffer handle");
        }
        bgn_cmd_free(cb);
        return 0u;
    }
    if (cb->err_kind != 0u || !cb->cmd) {
        bgn_cb_set_error_cstr(d->cb, cb->err_kind ? cb->err_kind : 1u,
            cb->err_msg[0] ? cb->err_msg : "wgpu command buffer invalid or had recording error");
        bgn_cmd_free(cb);
        return 0;
    }
    for (uint32_t i = 0u; i < cb->ref_tex_count; ++i) {
        if (!bgn_ht_get(&d->tex_table, cb->ref_tex_ids[i])) {
            bgn_cb_set_error_cstr(d->cb, 2u, "submit references destroyed or invalid texture handle");
            bgn_cmd_free(cb);
            return 0u;
        }
    }
    for (uint32_t i = 0u; i < cb->ref_buf_count; ++i) {
        BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, cb->ref_buf_ids[i]);
        if (!b || !b->buf) {
            bgn_cb_set_error_cstr(d->cb, 2u, "submit references destroyed or invalid buffer handle");
            bgn_cmd_free(cb);
            return 0u;
        }
        if (b->map_active > 0u) {
            bgn_cb_set_error_cstr(d->cb, 3u, "submit references a buffer currently mapped for readback");
            bgn_cmd_free(cb);
            return 0u;
        }
    }
    for (uint32_t i = 0u; i < cb->ref_qs_count; ++i) {
        if (!bgn_ht_get(&d->qs_table, cb->ref_qs_ids[i])) {
            bgn_cb_set_error_cstr(d->cb, 2u, "submit references destroyed or invalid timestamp query set handle");
            bgn_cmd_free(cb);
            return 0u;
        }
    }
    BgnWorkTicket *wt = (BgnWorkTicket *)calloc(1, sizeof(BgnWorkTicket));
    if (!wt) {
        bgn_cb_set_error_cstr(d->cb, 1u, "out of memory allocating submission fence ticket");
        bgn_cmd_free(cb);
        return 0u;
    }
    typedef struct BgnTsUndo {
        BgnQuerySet *q;
        uint32_t idx;
        uint64_t prev_val;
    } BgnTsUndo;
    BgnTsUndo undo_stack[32];
    BgnTsUndo *ts_undos = NULL;
    uint32_t ts_undo_count = 0u;
    uint64_t saved_last_cpu_ts_ns = d->last_cpu_ts_ns;
    if (cb->cpu_ts_count > 0u) {
        ts_undos = cb->cpu_ts_count <= 32u
            ? undo_stack
            : (BgnTsUndo *)malloc((size_t)cb->cpu_ts_count * sizeof(BgnTsUndo));
        if (!ts_undos) {
            free(wt);
            bgn_cb_set_error_cstr(d->cb, 1u, "submit: timestamp rollback allocation failed");
            bgn_cmd_free(cb);
            return 0u;
        }
        for (uint32_t i = 0u; i < cb->cpu_ts_count; ++i) {
            const BgnCpuTsOp *op = &cb->cpu_ts_ops[i];
            BgnQuerySet *q = (BgnQuerySet *)bgn_ht_get(&d->qs_table, op->qs_id);
            if (!q || !q->cpu_timestamps) continue;
            if (op->kind == 1u) {
                if (op->first_query < q->count) {
                    ts_undos[ts_undo_count].q = q;
                    ts_undos[ts_undo_count].idx = op->first_query;
                    ts_undos[ts_undo_count].prev_val = q->cpu_timestamps[op->first_query];
                    ts_undo_count += 1u;
                    q->cpu_timestamps[op->first_query] = bgn_monotonic_ns(q->dev);
                }
            } else if (op->kind == 2u) {
                BgnBuffer *dst_b = (BgnBuffer *)bgn_ht_get(&d->buf_table, op->dst_buf_id);
                if (dst_b && dst_b->buf && op->staging_buf && d->queue && op->query_count > 0u &&
                    op->first_query < q->count && op->query_count <= q->count - op->first_query) {
                    wgpuQueueWriteBuffer(
                        d->queue,
                        op->staging_buf,
                        0u,
                        &q->cpu_timestamps[op->first_query],
                        (size_t)op->query_count * sizeof(uint64_t));
                }
            }
        }
    }
    WGPUCommandBuffer cmd = cb->cmd;
    cb->cmd = NULL;
    bgn_push_validation_scope(d);
    wgpuQueueSubmit(d->queue, 1, &cmd);
    int err = bgn_pop_validation_scope(d);
    if (err) {
        for (uint32_t i = ts_undo_count; i > 0u; --i) {
            BgnTsUndo *u = &ts_undos[i - 1u];
            u->q->cpu_timestamps[u->idx] = u->prev_val;
        }
        d->last_cpu_ts_ns = saved_last_cpu_ts_ns;
    }
    if (ts_undos && ts_undos != undo_stack) free(ts_undos);
    bgn_cmd_free(cb);
    wgpuCommandBufferRelease(cmd);
    if (err) {
        free(wt);
        bgn_cb_promote_and_record_error(d->cb, "wgpuQueueSubmit failed");
        return 0u;
    }
    uint64_t seq = ++d->submit_seq;
    wt->cb = d->cb;
    bgn_cb_state_ref(wt->cb);
    wt->seq = seq;
    WGPUQueueWorkDoneCallbackInfo done_cb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    done_cb.mode = WGPUCallbackMode_AllowSpontaneous;
    done_cb.callback = on_queue_work_done;
    done_cb.userdata1 = wt;
    wgpuQueueOnSubmittedWorkDone(d->queue, done_cb);
    (void)(wgpuDevicePoll(d->device, WGPU_FALSE, NULL) & 1u);
    return seq;
}

uint32_t bgn_poll_fence(uint64_t dev_h, uint64_t seq) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !d->cb) return 0u;
    if (d->device && !bgn_device_is_lost(d)) {
        (void)(wgpuDevicePoll(d->device, WGPU_FALSE, NULL) & 1u);
    }
    uint64_t done = atomic_load_explicit(&d->cb->completed_seq, memory_order_acquire);
    return (done >= seq) ? 1u : 0u;
}

void bgn_wait_idle(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !d->device || !d->cb || bgn_device_is_lost(d)) return;
    for (uint32_t tries = 0u; tries < 64u; ++tries) {
        WGPUBool empty = wgpuDevicePoll(d->device, WGPU_TRUE, NULL);
        uint64_t done = atomic_load_explicit(&d->cb->completed_seq, memory_order_acquire);
        if (done >= d->submit_seq || empty) break;
    }
}

uint32_t bgn_wait_fence(uint64_t dev_h, uint64_t seq) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !d->device || !d->cb) return 0u;
    if (seq == 0u || atomic_load_explicit(&d->cb->completed_seq, memory_order_acquire) >= seq) return 1u;
    if (seq > d->submit_seq || bgn_device_is_lost(d)) return 0u;
    for (uint32_t tries = 0u; tries < 64u &&
         atomic_load_explicit(&d->cb->completed_seq, memory_order_acquire) < seq; ++tries) {
        WGPUBool empty = wgpuDevicePoll(d->device, WGPU_TRUE, NULL);
        if (atomic_load_explicit(&d->cb->completed_seq, memory_order_acquire) >= seq || empty) break;
    }
    return (atomic_load_explicit(&d->cb->completed_seq, memory_order_acquire) >= seq) ? 1u : 0u;
}

static void bgn_readback_release_map_active(BgnReadback *rb) {
    if (!rb || !rb->map_active_held) return;
    rb->map_active_held = 0u;
    if (rb->dev && rb->buf_id != 0u) {
        BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&rb->dev->buf_table, rb->buf_id);
        if (b && b->map_active > 0u) {
            b->map_active -= 1u;
        }
    }
}

static void bgn_readback_discard_ptr(BgnReadback *rb) {
    if (!rb) return;
    if (rb->buf && atomic_exchange_explicit(&rb->unmapped, 1u, memory_order_acq_rel) == 0u) {
        uint32_t done = atomic_load_explicit(&rb->done, memory_order_acquire);
        uint32_t status = atomic_load_explicit(&rb->status, memory_order_relaxed);
        if (!done || status == (uint32_t)WGPUMapAsyncStatus_Success) {
            wgpuBufferUnmap(rb->buf);
        }
    }
    bgn_readback_release_map_active(rb);
    bgn_readback_unref(rb);
}

uint64_t bgn_request_readback(uint64_t dev_h, uint64_t buf_id, uint64_t offset, uint64_t size) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0u;
    }
    if (size == 0u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "request_readback: size must be non-zero");
        return 0u;
    }
    BgnBuffer *b = (BgnBuffer *)bgn_ht_get(&d->buf_table, buf_id);
    if (!b || !b->buf) {
        bgn_cb_set_error_cstr(d->cb, 2u, "request_readback references destroyed or invalid buffer handle");
        return 0u;
    }
    if ((b->usage & BGN_BUF_MAP_READ) == 0u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "request_readback: buffer lacks MAP_READ usage");
        return 0u;
    }
    if (b->map_active > 0u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "request_readback: buffer already has an active readback mapping");
        return 0u;
    }
    if (offset > b->logical_size || size > b->logical_size - offset ||
        offset >= (uint64_t)SIZE_MAX || size >= (uint64_t)SIZE_MAX) {
        bgn_cb_set_error_cstr(d->cb, 3u, "request_readback: offset/size out of buffer bounds");
        return 0u;
    }
    uint64_t map_offset = offset & ~7ULL;
    uint64_t end = offset + size;
    uint64_t map_end = (end <= UINT64_MAX - 3ULL) ? ((end + 3ULL) & ~3ULL) : end;
    if (map_end > b->alloc_size) {
        bgn_cb_set_error_cstr(d->cb, 3u, "request_readback: aligned map range exceeds allocated buffer size");
        return 0u;
    }
    uint64_t map_size = map_end - map_offset;
    if (map_offset >= (uint64_t)SIZE_MAX || map_size >= (uint64_t)SIZE_MAX) {
        bgn_cb_set_error_cstr(d->cb, 3u, "request_readback: map range exceeds SIZE_MAX");
        return 0u;
    }
    BgnReadback *rb = (BgnReadback *)calloc(1, sizeof(BgnReadback));
    if (!rb) return 0u;
    wgpuBufferAddRef(b->buf);
    rb->dev = d;
    rb->cb = d->cb;
    bgn_cb_state_ref(rb->cb);
    rb->buf = b->buf;
    rb->buf_id = buf_id;
    rb->offset = offset;
    rb->size = size;
    rb->map_offset = map_offset;
    rb->map_size = map_size;
    rb->map_active_held = 0u;
    atomic_init(&rb->refcount, 2u);
    atomic_init(&rb->done, 0u);
    atomic_init(&rb->status, 0u);
    atomic_init(&rb->unmapped, 0u);
    WGPUBufferMapCallbackInfo cb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_AllowSpontaneous;
    cb.callback = on_map_cb;
    cb.userdata1 = rb;
    if (d->queue) {
        wgpuQueueSubmit(d->queue, 0u, NULL);
    }
    bgn_push_validation_scope(d);
    wgpuBufferMapAsync(rb->buf, WGPUMapMode_Read, (size_t)map_offset, (size_t)map_size, cb);
    int err = bgn_pop_validation_scope(d);
    if (err) {
        bgn_cb_promote_and_record_error(d->cb, "wgpuBufferMapAsync failed");
        bgn_readback_unref(rb);
        return 0u;
    }
    b->map_active += 1u;
    rb->map_active_held = 1u;
    (void)(wgpuDevicePoll(d->device, WGPU_FALSE, NULL) & 1u);
    if (atomic_load_explicit(&rb->done, memory_order_acquire) != 0u &&
        atomic_load_explicit(&rb->status, memory_order_relaxed) != (uint32_t)WGPUMapAsyncStatus_Success) {
        bgn_readback_release_map_active(rb);
        bgn_cb_set_error_cstr(d->cb, 1u, "request_readback: buffer map failed");
        bgn_cb_record_uncaptured_cstr(d->cb, "request_readback: buffer map failed");
        bgn_readback_unref(rb);
        return 0u;
    }
    uint64_t rb_id = bgn_ht_insert(&d->rb_table, rb);
    if (rb_id == 0u) {
        bgn_readback_discard_ptr(rb);
        bgn_cb_set_error_cstr(d->cb, 1u, "request_readback: handle table allocation failed");
        return 0u;
    }
    return rb_id;
}

uint64_t bgn_poll_readback(uint64_t dev_h, uint64_t rb_id, uint8_t *dst, size_t dst_len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return BGN_READBACK_ERROR;
    BgnReadback *rb = (BgnReadback *)bgn_ht_get(&d->rb_table, rb_id);
    if (!rb) {
        bgn_record_invalid_handle(dev_h);
        return BGN_READBACK_ERROR;
    }
    if (atomic_load_explicit(&rb->done, memory_order_acquire) == 0u &&
        rb->dev && rb->dev->device && !bgn_device_is_lost(rb->dev)) {
        (void)(wgpuDevicePoll(rb->dev->device, WGPU_FALSE, NULL) & 1u);
    }
    uint32_t done = atomic_load_explicit(&rb->done, memory_order_acquire);
    if (!done) {
        if (bgn_device_is_lost(d)) {
            (void)bgn_ht_remove(&d->rb_table, rb_id);
            bgn_cb_set_error_cstr(rb->cb, 1u, "readback aborted: wgpu device lost");
            bgn_cb_record_uncaptured_cstr(rb->cb, "readback aborted: wgpu device lost");
            bgn_readback_discard_ptr(rb);
            return BGN_READBACK_ERROR;
        }
        return BGN_READBACK_PENDING;
    }
    (void)bgn_ht_remove(&d->rb_table, rb_id);
    uint32_t status = atomic_load_explicit(&rb->status, memory_order_relaxed);
    if (status != (uint32_t)WGPUMapAsyncStatus_Success) {
        bgn_cb_set_error_cstr(rb->cb, 1u, "readback buffer map failed");
        bgn_cb_record_uncaptured_cstr(rb->cb, "readback buffer map failed");
        bgn_readback_release_map_active(rb);
        bgn_readback_unref(rb);
        return BGN_READBACK_ERROR;
    }
    const uint8_t *mapped = (const uint8_t *)wgpuBufferGetConstMappedRange(rb->buf, (size_t)rb->map_offset, (size_t)rb->map_size);
    size_t copy_n = rb->size < dst_len ? (size_t)rb->size : dst_len;
    uint64_t ret = (uint64_t)copy_n;
    if (mapped && dst && copy_n > 0) {
        size_t delta = (size_t)(rb->offset - rb->map_offset);
        memcpy(dst, mapped + delta, copy_n);
    } else if (!mapped) {
        bgn_cb_set_error_cstr(rb->cb, 1u, "readback mapped range unavailable");
        bgn_cb_record_uncaptured_cstr(rb->cb, "readback mapped range unavailable");
        ret = BGN_READBACK_ERROR;
    } else {
        ret = 0u;
    }
    if (atomic_exchange_explicit(&rb->unmapped, 1u, memory_order_acq_rel) == 0u) {
        wgpuBufferUnmap(rb->buf);
    }
    bgn_readback_release_map_active(rb);
    bgn_readback_unref(rb);
    return ret;
}

void bgn_discard_readback(uint64_t dev_h, uint64_t rb_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnReadback *rb = (BgnReadback *)bgn_ht_remove(&d->rb_table, rb_id);
    if (rb) {
        bgn_readback_discard_ptr(rb);
    } else if (rb_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

static void bgn_qs_free(BgnQuerySet *q) {
    if (!q) return;
    if (q->qs) {
        wgpuQuerySetRelease(q->qs);
    }
    if (q->cpu_timestamps) {
        free(q->cpu_timestamps);
    }
    free(q);
}

uint64_t bgn_create_timestamp_query_set(uint64_t dev_h, uint32_t count) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
    if (bgn_device_is_lost(d)) {
        bgn_cb_set_error_cstr(d->cb, 1u, "wgpu device lost");
        return 0;
    }
    if (count == 0u || count > 4096u) {
        bgn_cb_set_error_cstr(d->cb, 3u, "create_timestamp_query_set: count must be in 1..=4096");
        return 0;
    }
    BgnQuerySet *q = (BgnQuerySet *)calloc(1, sizeof(BgnQuerySet));
    if (!q) {
        bgn_cb_set_error_cstr(d->cb, 1u, "create_timestamp_query_set: allocation failed");
        return 0;
    }
    q->dev = d;
    q->count = count;
    if (d->has_timestamp_query && d->has_timestamp_inside_encoders) {
        WGPUQuerySetDescriptor desc = WGPU_QUERY_SET_DESCRIPTOR_INIT;
        desc.type = WGPUQueryType_Timestamp;
        desc.count = count;
        bgn_push_validation_scope(d);
        WGPUQuerySet qs = wgpuDeviceCreateQuerySet(d->device, &desc);
        int err = bgn_pop_validation_scope(d);
        if (err || !qs) {
            if (qs) wgpuQuerySetRelease(qs);
            free(q);
            return 0;
        }
        q->qs = qs;
        q->is_gpu = 1u;
    } else {
        q->is_gpu = 0u;
        q->cpu_timestamps = (uint64_t *)calloc(count, sizeof(uint64_t));
        if (!q->cpu_timestamps) {
            bgn_cb_set_error_cstr(d->cb, 1u, "create_timestamp_query_set: allocation failed");
            free(q);
            return 0;
        }
    }
    uint64_t qs_id = bgn_ht_insert(&d->qs_table, q);
    if (qs_id == 0u) {
        bgn_qs_free(q);
        bgn_cb_set_error_cstr(d->cb, 1u, "create_timestamp_query_set: handle table allocation failed");
        return 0u;
    }
    return qs_id;
}

void bgn_destroy_timestamp_query_set(uint64_t dev_h, uint64_t qs_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnQuerySet *q = (BgnQuerySet *)bgn_ht_remove(&d->qs_table, qs_id);
    if (q) {
        bgn_qs_free(q);
    } else if (qs_id != 0u) {
        bgn_record_invalid_handle(dev_h);
    }
}

void bgn_write_timestamp(uint64_t dev_h, uint64_t enc_id, uint64_t qs_id, uint32_t query_index) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_get(&d->enc_table, enc_id);
    if (!e || !e->encoder) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnQuerySet *q = (BgnQuerySet *)bgn_ht_get(&d->qs_table, qs_id);
    if (!q) {
        bgn_enc_fail(e, 2u, "write_timestamp references destroyed or invalid query set handle");
        return;
    }
    if (query_index >= q->count) {
        bgn_enc_fail(e, 3u, "write_timestamp query index out of bounds");
        return;
    }
    bgn_enc_track_qs(e, qs_id);
    if (q->is_gpu && q->qs) {
        wgpuCommandEncoderWriteTimestamp(e->encoder, q->qs, query_index);
    } else if (q->cpu_timestamps) {
        BgnCpuTsOp op;
        memset(&op, 0, sizeof(op));
        op.kind = 1u;
        op.qs_id = qs_id;
        op.first_query = query_index;
        (void)bgn_enc_push_cpu_ts_op(e, &op);
    }
}

void bgn_resolve_timestamps(
    uint64_t dev_h,
    uint64_t enc_id,
    uint64_t qs_id,
    uint32_t first_query,
    uint32_t query_count,
    uint64_t dst_buf_id,
    uint64_t dst_offset)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    BgnEncoder *e = (BgnEncoder *)bgn_ht_get(&d->enc_table, enc_id);
    if (!e || !e->encoder) {
        bgn_record_invalid_handle(dev_h);
        return;
    }
    BgnQuerySet *q = (BgnQuerySet *)bgn_ht_get(&d->qs_table, qs_id);
    BgnBuffer *dst_b = (BgnBuffer *)bgn_ht_get(&d->buf_table, dst_buf_id);
    if (!q || !dst_b || !dst_b->buf) {
        bgn_enc_fail(e, 2u, "resolve_timestamps references destroyed or invalid handle");
        return;
    }
    if (first_query > q->count || query_count > q->count - first_query) {
        bgn_enc_fail(e, 3u, "resolve_timestamps query range out of bounds");
        return;
    }
    uint64_t byte_len = (uint64_t)query_count * (uint64_t)sizeof(uint64_t);
    if (dst_offset > dst_b->logical_size || byte_len > dst_b->logical_size - dst_offset) {
        bgn_enc_fail(e, 3u, "resolve_timestamps destination buffer range out of bounds");
        return;
    }
    if ((dst_b->usage & BGN_BUF_QUERY_RESOLVE) == 0u) {
        bgn_enc_fail(e, 3u, "resolve_timestamps destination buffer lacks QUERY_RESOLVE usage");
        return;
    }
    if ((dst_offset & 255ULL) != 0ULL) {
        bgn_enc_fail(e, 3u, "resolve_timestamps destination offset must be 256-byte aligned");
        return;
    }
    bgn_enc_track_qs(e, qs_id);
    bgn_enc_track_buf(e, dst_buf_id);
    if (query_count == 0u) {
        return;
    }
    if (q->is_gpu && q->qs) {
        wgpuCommandEncoderResolveQuerySet(
            e->encoder,
            q->qs,
            first_query,
            query_count,
            dst_b->buf,
            dst_offset);
    } else if (q->cpu_timestamps) {
        if (bgn_device_is_lost(d) || !d->device) {
            bgn_enc_fail(e, 1u, "wgpu device lost");
            return;
        }
        WGPUBufferDescriptor sdesc = WGPU_BUFFER_DESCRIPTOR_INIT;
        sdesc.size = byte_len;
        sdesc.usage = WGPUBufferUsage_CopySrc | WGPUBufferUsage_CopyDst;
        sdesc.mappedAtCreation = WGPU_FALSE;
        bgn_push_validation_scope(d);
        WGPUBuffer staging_buf = wgpuDeviceCreateBuffer(d->device, &sdesc);
        int err = bgn_pop_validation_scope(d);
        if (err || !staging_buf) {
            if (staging_buf) wgpuBufferRelease(staging_buf);
            bgn_enc_fail(e, 1u, "resolve_timestamps: failed to create CPU timestamp staging buffer");
            return;
        }
        BgnCpuTsOp op;
        memset(&op, 0, sizeof(op));
        op.kind = 2u;
        op.qs_id = qs_id;
        op.first_query = first_query;
        op.query_count = query_count;
        op.dst_buf_id = dst_buf_id;
        op.dst_offset = dst_offset;
        op.staging_buf = staging_buf;
        if (!bgn_enc_push_cpu_ts_op(e, &op)) {
            wgpuBufferRelease(staging_buf);
            return;
        }
        wgpuCommandEncoderCopyBufferToBuffer(
            e->encoder,
            staging_buf,
            0u,
            dst_b->buf,
            dst_offset,
            byte_len);
    }
}

uint32_t bgn_has_feature(uint64_t dev_h, uint32_t feat_id) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    switch (feat_id) {
        case 1u: return d->has_texture_compression_bc;
        case 2u: return d->has_texture_compression_etc2;
        case 3u: return d->has_texture_compression_astc;
        case 4u: return d->has_timestamp_inside_encoders;
        default: return 0u;
    }
}
