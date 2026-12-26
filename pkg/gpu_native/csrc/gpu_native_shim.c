#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>
#include <webgpu/webgpu.h>
#include <webgpu/wgpu.h>

#define BGN_MAX_SURFACES 8u

typedef struct BgnTexture {
    WGPUTexture texture;
    WGPUTextureView view;
    WGPUTextureView sample_view;
    WGPUTextureView render_view;
    uint32_t width;
    uint32_t height;
    uint32_t format;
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
    WGPUTexture current_tex;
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
    uint32_t error_count;
    uint32_t reported_error_count;
    uint32_t has_polygon_mode_line;
    uint32_t has_texture_compression_bc;
    uint32_t has_texture_compression_etc2;
    uint32_t has_texture_compression_astc;
    uint32_t has_timestamp_query;
    uint32_t has_timestamp_inside_encoders;
    uint64_t last_cpu_ts_ns;
    uint64_t submit_seq;
    volatile uint64_t completed_seq;
    uint64_t next_pipeline_id;
} BgnDevice;

static uint64_t g_bgn_device_epoch = 0;

typedef struct BgnRenderPipeline {
    WGPURenderPipeline pipe;
    uint64_t id;
} BgnRenderPipeline;

typedef struct BgnComputePipeline {
    WGPUComputePipeline pipe;
    uint64_t id;
} BgnComputePipeline;

typedef struct BgnEncoder {
    BgnDevice *dev;
    WGPUCommandEncoder encoder;
    uint32_t had_error;
} BgnEncoder;

typedef struct BgnQuerySet {
    BgnDevice *dev;
    WGPUQuerySet qs;
    uint32_t count;
    uint32_t is_gpu;
    uint64_t *cpu_timestamps;
} BgnQuerySet;

typedef struct BgnWorkTicket {
    BgnDevice *dev;
    uint64_t seq;
} BgnWorkTicket;

typedef struct BgnBgEntry {
    uint32_t binding;
    uint32_t kind;
    uint64_t handle;
    uint64_t offset;
    uint64_t size;
} BgnBgEntry;

typedef struct BgnBindGroup {
    uint32_t refcount;
    uint32_t count;
    uint32_t cap;
    BgnBgEntry *entries;
    WGPUBindGroup cached_bg;
    uint64_t cached_pipe_key;
    uint32_t cached_index;
} BgnBindGroup;

typedef struct BgnPendingBg {
    uint32_t index;
    BgnBindGroup *bg;
} BgnPendingBg;

typedef struct BgnPendingBgList {
    BgnPendingBg *items;
    uint32_t count;
    uint32_t cap;
} BgnPendingBgList;

typedef struct BgnRenderPass {
    BgnEncoder *enc;
    WGPURenderPassEncoder pass;
    WGPURenderPipeline active_pipe;
    uint64_t active_pipe_id;
    BgnPendingBgList pending_bgs;
} BgnRenderPass;

typedef struct BgnComputePass {
    BgnEncoder *enc;
    WGPUComputePassEncoder pass;
    WGPUComputePipeline active_pipe;
    uint64_t active_pipe_id;
    BgnPendingBgList pending_bgs;
} BgnComputePass;

typedef struct BgnReadback {
    BgnDevice *dev;
    WGPUBuffer buf;
    uint64_t offset;
    uint64_t size;
    volatile uint32_t done;
    volatile uint32_t status;
} BgnReadback;

static WGPUStringView bgn_sv(const uint8_t *ptr, size_t len) {
    WGPUStringView sv;
    sv.data = (const char *)ptr;
    sv.length = len;
    return sv;
}

typedef struct BgnHandleWait {
    volatile uint32_t done;
    volatile uint32_t status;
    uint64_t handle;
} BgnHandleWait;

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
    if (w) {
        w->status = (uint32_t)status;
        w->handle = (uint64_t)(uintptr_t)adapter;
        w->done = 1;
    }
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
    if (w) {
        w->status = (uint32_t)status;
        w->handle = (uint64_t)(uintptr_t)device;
        w->done = 1;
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
    BgnDevice *d = (BgnDevice *)userdata1;
    if (d) {
        d->error_count += 1;
    }
    fprintf(stderr, "[gpu_native wgpu error %u] %.*s\n",
            (unsigned)type, (int)message.length, message.data ? message.data : "");
}

typedef struct BgnErrorScopeWait {
    volatile uint32_t done;
    volatile uint32_t had_error;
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
    if (d && d->device) {
        wgpuDevicePushErrorScope(d->device, WGPUErrorFilter_Validation);
    }
}

static int bgn_pop_validation_scope(BgnDevice *d) {
    if (!d || !d->device) return 0;
    BgnErrorScopeWait w = {0u, 0u};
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
        rb->status = (uint32_t)status;
        rb->done = 1;
    }
}

static void on_queue_work_done(
    WGPUQueueWorkDoneStatus status,
    WGPUStringView message,
    void *userdata1,
    void *userdata2)
{
    (void)status;
    (void)message;
    (void)userdata2;
    BgnWorkTicket *wt = (BgnWorkTicket *)userdata1;
    if (wt) {
        if (wt->dev && wt->seq > wt->dev->completed_seq) {
            wt->dev->completed_seq = wt->seq;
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

static uint32_t bgn_configure_surface_slot(
    BgnDevice *d,
    BgnSurfaceSlot *slot,
    uint32_t width,
    uint32_t height,
    int explicit_format,
    uint32_t requested_fmt,
    uint32_t vsync)
{
    if (!d || !d->adapter || !d->device || !slot || !slot->surface || width == 0u || height == 0u) {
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
    if ((caps.usages & WGPUTextureUsage_CopySrc) != 0) {
        usage |= WGPUTextureUsage_CopySrc;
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
    return 1u;
}

static int bgn_format_is_compressed_4x4(uint32_t fmt) {
    return (fmt >= 11u && fmt <= 17u) ? 1 : 0;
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

static void bgn_release_surface_slot(BgnSurfaceSlot *slot) {
    if (!slot) return;
    if (slot->bgn_tex.view) {
        wgpuTextureViewRelease(slot->bgn_tex.view);
        slot->bgn_tex.view = NULL;
    }
    if (slot->current_tex) {
        wgpuTextureRelease(slot->current_tex);
        slot->current_tex = NULL;
    }
    if (slot->surface) {
        if (slot->configured) {
            wgpuSurfaceUnconfigure(slot->surface);
        }
        wgpuSurfaceRelease(slot->surface);
        slot->surface = NULL;
    }
    memset(slot, 0, sizeof(*slot));
}

void bgn_shutdown(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return;
    if (d->device) {
        (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
    }
    for (uint32_t i = 0; i < BGN_MAX_SURFACES; ++i) {
        bgn_release_surface_slot(&d->surfaces[i]);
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
    free(d);
}

static int bgn_init_adapter_and_device(
    BgnDevice *d,
    WGPUSurface compatible_surface,
    uint32_t force_fallback)
{
    if (!d || !d->instance) return 0;

    BgnHandleWait aw = {0, 0, 0};
    WGPURequestAdapterOptions aopts = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    aopts.backendType = WGPUBackendType_Undefined;
    aopts.powerPreference = WGPUPowerPreference_HighPerformance;
    aopts.forceFallbackAdapter = force_fallback ? WGPU_TRUE : WGPU_FALSE;
    aopts.compatibleSurface = compatible_surface;
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_AllowSpontaneous;
    acb.callback = on_adapter_cb;
    acb.userdata1 = &aw;
    wgpuInstanceRequestAdapter(d->instance, &aopts, acb);

    if ((!aw.done || aw.status != (uint32_t)WGPURequestAdapterStatus_Success || aw.handle == 0) && !force_fallback) {
        if (aw.handle != 0) {
            wgpuAdapterRelease((WGPUAdapter)(uintptr_t)aw.handle);
        }
        aw.done = 0;
        aw.status = 0;
        aw.handle = 0;
        aopts.forceFallbackAdapter = WGPU_TRUE;
        wgpuInstanceRequestAdapter(d->instance, &aopts, acb);
    }
    if (!aw.done || aw.status != (uint32_t)WGPURequestAdapterStatus_Success || aw.handle == 0) {
        if (aw.handle != 0) {
            wgpuAdapterRelease((WGPUAdapter)(uintptr_t)aw.handle);
        }
        return 0;
    }
    d->adapter = (WGPUAdapter)(uintptr_t)aw.handle;

    WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
    if (wgpuAdapterGetInfo(d->adapter, &info) == WGPUStatus_Success) {
        d->backend_type = (uint32_t)info.backendType;
        wgpuAdapterInfoFreeMembers(info);
    }

    BgnHandleWait dw = {0, 0, 0};
    WGPUDeviceDescriptor ddesc = WGPU_DEVICE_DESCRIPTOR_INIT;
    ddesc.label = bgn_sv((const uint8_t *)"bloody_gpu_native", 17);
    ddesc.uncapturedErrorCallbackInfo.callback = on_uncaptured_error;
    ddesc.uncapturedErrorCallbackInfo.userdata1 = d;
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
    dcb.userdata1 = &dw;
    wgpuAdapterRequestDevice(d->adapter, &ddesc, dcb);

    if (!dw.done || dw.status != (uint32_t)WGPURequestDeviceStatus_Success || dw.handle == 0) {
        if (dw.handle != 0) {
            wgpuDeviceRelease((WGPUDevice)(uintptr_t)dw.handle);
        }
        return 0;
    }
    d->device = (WGPUDevice)(uintptr_t)dw.handle;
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
    sd.maxAnisotropy = 1;
    d->sampler_linear = wgpuDeviceCreateSampler(d->device, &sd);

    sd.magFilter = WGPUFilterMode_Nearest;
    sd.minFilter = WGPUFilterMode_Nearest;
    sd.mipmapFilter = WGPUMipmapFilterMode_Nearest;
    d->sampler_nearest = wgpuDeviceCreateSampler(d->device, &sd);

    sd.addressModeU = WGPUAddressMode_ClampToEdge;
    sd.addressModeV = WGPUAddressMode_ClampToEdge;
    sd.addressModeW = WGPUAddressMode_ClampToEdge;
    d->sampler_nearest_clamp = wgpuDeviceCreateSampler(d->device, &sd);

    sd.magFilter = WGPUFilterMode_Linear;
    sd.minFilter = WGPUFilterMode_Linear;
    sd.mipmapFilter = WGPUMipmapFilterMode_Linear;
    d->sampler_linear_clamp = wgpuDeviceCreateSampler(d->device, &sd);

    sd.compare = WGPUCompareFunction_LessEqual;
    d->sampler_comparison = wgpuDeviceCreateSampler(d->device, &sd);

    d->next_pipeline_id = ((uint64_t)(++g_bgn_device_epoch)) << 32;
    return 1;
}

uint64_t bgn_init(uint32_t force_fallback) {
    BgnDevice *d = (BgnDevice *)calloc(1, sizeof(BgnDevice));
    if (!d) return 0;

    WGPUInstanceDescriptor inst_desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    d->instance = wgpuCreateInstance(&inst_desc);
    if (!d->instance) {
        free(d);
        return 0;
    }

    if (!bgn_init_adapter_and_device(d, NULL, force_fallback)) {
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
    if (width == 0u || height == 0u || !bgn_surface_handles_valid(kind, handle_a, handle_b)) {
        return 0;
    }

    BgnDevice *d = (BgnDevice *)calloc(1, sizeof(BgnDevice));
    if (!d) return 0;

    WGPUInstanceDescriptor inst_desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    d->instance = wgpuCreateInstance(&inst_desc);
    if (!d->instance) {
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

    if (!bgn_init_adapter_and_device(d, surface, force_fallback)) {
        bgn_shutdown((uint64_t)(uintptr_t)d);
        return 0;
    }

    if (!bgn_configure_surface_slot(d, &d->surfaces[0], width, height, 0, 0u, 1u)) {
        bgn_shutdown((uint64_t)(uintptr_t)d);
        return 0;
    }

    return (uint64_t)(uintptr_t)d;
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
    if (!d || !d->instance || !d->adapter || !d->device ||
        surface_id >= BGN_MAX_SURFACES || width == 0u || height == 0u) {
        return 0u;
    }

    BgnSurfaceSlot *slot = &d->surfaces[surface_id];
    bgn_release_surface_slot(slot);

    slot->surface = bgn_create_surface_from_handles(d->instance, kind, handle_a, handle_b);
    if (!slot->surface) {
        return 0u;
    }
    slot->configured = 0u;

    if (!bgn_configure_surface_slot(d, slot, width, height, 0, 0u, 1u)) {
        bgn_release_surface_slot(slot);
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
    bgn_release_surface_slot(&d->surfaces[surface_id]);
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

uint32_t bgn_configure_surface(uint64_t dev_h, uint32_t width, uint32_t height, uint32_t fmt, uint32_t vsync) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || d->active_surface >= BGN_MAX_SURFACES || width == 0u || height == 0u) return 0u;
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    if (!slot->surface) return 0u;
    return bgn_configure_surface_slot(d, slot, width, height, 1, fmt, vsync);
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
    if (!d || d->active_surface >= BGN_MAX_SURFACES) return 0;
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    if (!slot->surface) return 0;
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(slot->surface, &st);
    if ((st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal &&
         st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) || !st.texture) {
        if (st.texture) wgpuTextureRelease(st.texture);
        return 0;
    }
    WGPUTextureView view = wgpuTextureCreateView(st.texture, NULL);
    if (!view) {
        wgpuTextureRelease(st.texture);
        return 0;
    }
    slot->current_tex = st.texture;
    slot->bgn_tex.texture = st.texture;
    slot->bgn_tex.view = view;
    slot->bgn_tex.width = slot->width;
    slot->bgn_tex.height = slot->height;
    slot->bgn_tex.format = slot->format;
    return (uint64_t)(uintptr_t)&slot->bgn_tex;
}

uint32_t bgn_present_swapchain(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || d->active_surface >= BGN_MAX_SURFACES) return 0;
    BgnSurfaceSlot *slot = &d->surfaces[d->active_surface];
    if (!slot->surface) return 0;
    WGPUStatus res = wgpuSurfacePresent(slot->surface);
    if (res != WGPUStatus_Success) d->error_count++;
    if (slot->bgn_tex.view) {
        wgpuTextureViewRelease(slot->bgn_tex.view);
        slot->bgn_tex.view = NULL;
    }
    if (slot->current_tex) {
        wgpuTextureRelease(slot->current_tex);
        slot->current_tex = NULL;
    }
    return res == WGPUStatus_Success ? 1u : 0u;
}

uint32_t bgn_error_count(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->error_count : 0;
}

uint32_t bgn_poll_error(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    if (d->device) {
        (void)(wgpuDevicePoll(d->device, WGPU_FALSE, NULL) & 1u);
    }
    if (d->error_count != d->reported_error_count) {
        d->reported_error_count = d->error_count;
        return 1u;
    }
    return 0u;
}

uint32_t bgn_backend_type(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    return d ? d->backend_type : 0;
}

uint64_t bgn_create_buffer(uint64_t dev_h, uint64_t size, uint64_t usage) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
    WGPUBufferUsage wusage = (WGPUBufferUsage)usage;
    if ((wusage & WGPUBufferUsage_QueryResolve) && !d->has_timestamp_inside_encoders) {
        wusage = (wusage & ~WGPUBufferUsage_QueryResolve) | WGPUBufferUsage_CopyDst;
    }
    if ((wusage & WGPUBufferUsage_CopyDst) && !(wusage & (WGPUBufferUsage_MapRead | WGPUBufferUsage_MapWrite))) {
        wusage |= WGPUBufferUsage_CopySrc;
    }
    if (size > 0u && size <= UINT64_MAX - 3u) {
        size = (size + 3u) & ~3ULL;
    }
    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.size = size;
    desc.usage = wusage;
    desc.mappedAtCreation = WGPU_FALSE;
    bgn_push_validation_scope(d);
    WGPUBuffer buf = wgpuDeviceCreateBuffer(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    if (err || !buf) {
        if (buf) wgpuBufferRelease(buf);
        return 0;
    }
    return (uint64_t)(uintptr_t)buf;
}

void bgn_destroy_buffer(uint64_t buf_h) {
    if (buf_h) wgpuBufferRelease((WGPUBuffer)(uintptr_t)buf_h);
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

        BgnReadback rb;
        memset(&rb, 0, sizeof(rb));
        rb.dev = d;
        rb.buf = staging;
        rb.offset = 0u;
        rb.size = 4u;
        WGPUBufferMapCallbackInfo cb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
        cb.mode = WGPUCallbackMode_AllowSpontaneous;
        cb.callback = on_map_cb;
        cb.userdata1 = &rb;
        bgn_push_validation_scope(d);
        wgpuBufferMapAsync(staging, WGPUMapMode_Read, 0u, 4u, cb);
        int map_err = bgn_pop_validation_scope(d);
        if (map_err) {
            wgpuBufferRelease(staging);
            return 0;
        }
        if (!rb.done) {
            (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
        }
        int ok = 0;
        if (rb.done && rb.status == 1u) {
            const uint8_t *mapped = (const uint8_t *)wgpuBufferGetConstMappedRange(staging, 0u, 4u);
            if (mapped) {
                memcpy(out, mapped, 4u);
                ok = 1;
            }
            wgpuBufferUnmap(staging);
        }
        wgpuBufferRelease(staging);
        return ok;
    }
    if (usage & WGPUBufferUsage_MapRead) {
        wgpuQueueSubmit(d->queue, 0u, NULL);
        (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
        uint64_t map_off = word_off & ~7ULL;
        uint64_t delta = word_off - map_off;
        uint64_t map_size = delta + 4ULL;
        BgnReadback rb;
        memset(&rb, 0, sizeof(rb));
        rb.dev = d;
        rb.buf = buf;
        rb.offset = map_off;
        rb.size = map_size;
        WGPUBufferMapCallbackInfo cb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
        cb.mode = WGPUCallbackMode_AllowSpontaneous;
        cb.callback = on_map_cb;
        cb.userdata1 = &rb;
        bgn_push_validation_scope(d);
        wgpuBufferMapAsync(buf, WGPUMapMode_Read, (size_t)map_off, (size_t)map_size, cb);
        int map_err = bgn_pop_validation_scope(d);
        if (map_err) return 0;
        if (!rb.done) {
            (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
        }
        int ok = 0;
        if (rb.done && rb.status == 1u) {
            const uint8_t *mapped = (const uint8_t *)wgpuBufferGetConstMappedRange(buf, (size_t)map_off, (size_t)map_size);
            if (mapped) {
                memcpy(out, mapped + delta, 4u);
                ok = 1;
            }
            wgpuBufferUnmap(buf);
        }
        return ok;
    }
    return 0;
}

void bgn_write_buffer(uint64_t dev_h, uint64_t buf_h, uint64_t offset, const uint8_t *data, size_t len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !buf_h || !data || len == 0) return;
    WGPUBuffer buf = (WGPUBuffer)(uintptr_t)buf_h;
    if ((offset & 3ULL) == 0ULL && (len & 3u) == 0u) {
        wgpuQueueWriteBuffer(d->queue, buf, offset, data, len);
        return;
    }
    uint64_t buf_size = wgpuBufferGetSize(buf);
    if (offset > buf_size || (uint64_t)len > buf_size - offset) return;
    if ((wgpuBufferGetUsage(buf) & WGPUBufferUsage_CopyDst) == 0u) return;

    uint64_t end = offset + (uint64_t)len;
    uint64_t head_word = offset & ~3ULL;
    uint64_t tail_word = (end - 1ULL) & ~3ULL;
    if (tail_word + 4ULL > buf_size) return;

    if (head_word == tail_word) {
        uint8_t word[4];
        if (!bgn_read_buffer_word(d, buf, head_word, word)) return;
        memcpy(word + (size_t)(offset - head_word), data, len);
        wgpuQueueWriteBuffer(d->queue, buf, head_word, word, 4u);
        return;
    }

    size_t pos = 0u;
    uint64_t cur = offset;
    if ((cur & 3ULL) != 0ULL) {
        uint8_t word[4];
        if (!bgn_read_buffer_word(d, buf, head_word, word)) return;
        size_t sub = (size_t)(cur - head_word);
        size_t lead = 4u - sub;
        memcpy(word + sub, data, lead);
        wgpuQueueWriteBuffer(d->queue, buf, head_word, word, 4u);
        pos += lead;
        cur += (uint64_t)lead;
    }
    uint64_t mid_len = (end - cur) & ~3ULL;
    if (mid_len > 0ULL) {
        wgpuQueueWriteBuffer(d->queue, buf, cur, data + pos, (size_t)mid_len);
        pos += (size_t)mid_len;
        cur += mid_len;
    }
    size_t rem = len - pos;
    if (rem > 0u) {
        uint8_t word[4];
        if (!bgn_read_buffer_word(d, buf, cur, word)) return;
        memcpy(word, data + pos, rem);
        wgpuQueueWriteBuffer(d->queue, buf, cur, word, 4u);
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

uint64_t bgn_create_texture(uint64_t dev_h, uint32_t width, uint32_t height, uint32_t fmt, uint64_t usage, uint32_t mip_levels, uint32_t sample_count) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || width == 0 || height == 0) return 0;
    WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    desc.usage = (WGPUTextureUsage)usage;
    desc.dimension = WGPUTextureDimension_2D;
    desc.size.width = width;
    desc.size.height = height;
    desc.size.depthOrArrayLayers = 1;
    desc.format = map_tex_format(fmt);
    desc.mipLevelCount = mip_levels > 0u ? mip_levels : 1u;
    desc.sampleCount = sample_count > 0u ? sample_count : 1u;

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
    return (uint64_t)(uintptr_t)t;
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
    if (!d || width == 0 || height == 0 || array_layers == 0) return 0;
    uint32_t layers = (dimension == 2u) ? 6u : array_layers;
    if (dimension == 2u && array_layers != 6u) return 0;

    WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    desc.usage = (WGPUTextureUsage)usage;
    desc.dimension = WGPUTextureDimension_2D;
    desc.size.width = width;
    desc.size.height = height;
    desc.size.depthOrArrayLayers = layers;
    desc.format = map_tex_format(fmt);
    desc.mipLevelCount = mip_levels > 0u ? mip_levels : 1u;
    desc.sampleCount = sample_count > 0u ? sample_count : 1u;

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
    int need_render_view = ((desc.mipLevelCount > 1u || layers > 1u) && (desc.usage & WGPUTextureUsage_RenderAttachment)) ? 1 : 0;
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
    return (uint64_t)(uintptr_t)t;
}

void bgn_destroy_texture(uint64_t tex_h) {
    BgnTexture *t = (BgnTexture *)(uintptr_t)tex_h;
    if (!t) return;
    if (t->sample_view) wgpuTextureViewRelease(t->sample_view);
    if (t->render_view) wgpuTextureViewRelease(t->render_view);
    if (t->view) wgpuTextureViewRelease(t->view);
    if (t->texture) wgpuTextureRelease(t->texture);
    free(t);
}

void bgn_write_texture_rgba8(uint64_t dev_h, uint64_t tex_h, uint32_t width, uint32_t height, const uint8_t *rgba, size_t len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    BgnTexture *t = (BgnTexture *)(uintptr_t)tex_h;
    if (!d || !t || !rgba || width == 0 || height == 0) return;
    if (width > UINT32_MAX / 4u) return;
    uint32_t bpr = width * 4u;
    if ((size_t)height > len / (size_t)bpr) return;
    if (width > t->width || height > t->height) return;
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
    uint64_t tex_h,
    uint32_t mip_level,
    uint32_t array_layer,
    uint32_t width,
    uint32_t height,
    uint32_t bytes_per_row,
    const uint8_t *data,
    size_t len)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    BgnTexture *t = (BgnTexture *)(uintptr_t)tex_h;
    if (!d || !t || !data || len == 0 || width == 0 || height == 0 || bytes_per_row == 0) return;
    if (width > 0xFFFFFFFCu || height > 0xFFFFFFFCu) return;

    int is_comp = bgn_format_is_compressed_4x4(t->format);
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
    layout.rowsPerImage = is_comp ? ((height + 3u) / 4u) : height;

    WGPUExtent3D ext = WGPU_EXTENT_3D_INIT;
    ext.width = is_comp ? (((width + 3u) / 4u) * 4u) : width;
    ext.height = is_comp ? (((height + 3u) / 4u) * 4u) : height;
    ext.depthOrArrayLayers = 1;
    wgpuQueueWriteTexture(d->queue, &dst, data, len, &layout, &ext);
}

uint64_t bgn_compile_shader(uint64_t dev_h, const uint8_t *wgsl, size_t len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !wgsl || len == 0) return 0;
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
    return (uint64_t)(uintptr_t)sm;
}

void bgn_destroy_shader(uint64_t sh_h) {
    if (sh_h) wgpuShaderModuleRelease((WGPUShaderModule)(uintptr_t)sh_h);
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

static uint64_t bgn_wrap_render_pipeline(BgnDevice *d, WGPURenderPipeline wpipe, int err) {
    if (err || !wpipe) {
        if (wpipe) wgpuRenderPipelineRelease(wpipe);
        return 0;
    }
    BgnRenderPipeline *rp = (BgnRenderPipeline *)calloc(1, sizeof(BgnRenderPipeline));
    if (!rp) {
        wgpuRenderPipelineRelease(wpipe);
        return 0;
    }
    rp->pipe = wpipe;
    rp->id = ++d->next_pipeline_id;
    return (uint64_t)(uintptr_t)rp;
}

uint64_t bgn_create_render_pipeline(
    uint64_t dev_h,
    uint64_t sh_h,
    const uint8_t *vs_ptr, size_t vs_len,
    const uint8_t *fs_ptr, size_t fs_len,
    uint32_t color_fmt,
    uint32_t has_depth,
    uint32_t depth_fmt,
    uint32_t flags,
    uint32_t blend_mode,
    uint32_t vertex_stride,
    const uint8_t *attr_bytes, size_t attr_len)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !sh_h) return 0;

    WGPUBlendState blend;
    int use_blend = bgn_blend_state(blend_mode, &blend);

    WGPUColorTargetState color_target = WGPU_COLOR_TARGET_STATE_INIT;
    color_target.format = map_tex_format(color_fmt);
    color_target.blend = use_blend ? &blend : NULL;
    color_target.writeMask = WGPUColorWriteMask_All;

    WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
    frag.module = (WGPUShaderModule)(uintptr_t)sh_h;
    frag.entryPoint = bgn_sv(fs_ptr, fs_len);
    frag.targetCount = 1;
    frag.targets = &color_target;

    WGPUVertexAttribute attrs[16];
    WGPUVertexBufferLayout vbuf_layout = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
    uint32_t attr_count = (uint32_t)(attr_len / 12);
    if (attr_count > 16) attr_count = 16;
    for (uint32_t i = 0; i < attr_count; ++i) {
        uint32_t loc = 0, off = 0, vfmt = 0;
        memcpy(&loc, attr_bytes + i * 12 + 0, 4);
        memcpy(&off, attr_bytes + i * 12 + 4, 4);
        memcpy(&vfmt, attr_bytes + i * 12 + 8, 4);
        attrs[i].format = map_vert_format(vfmt);
        attrs[i].offset = (uint64_t)off;
        attrs[i].shaderLocation = loc;
    }

    WGPURenderPipelineDescriptor desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    desc.layout = NULL;
    desc.vertex.module = (WGPUShaderModule)(uintptr_t)sh_h;
    desc.vertex.entryPoint = bgn_sv(vs_ptr, vs_len);
    if (vertex_stride > 0 && attr_count > 0) {
        vbuf_layout.arrayStride = (uint64_t)vertex_stride;
        vbuf_layout.stepMode = WGPUVertexStepMode_Vertex;
        vbuf_layout.attributeCount = attr_count;
        vbuf_layout.attributes = attrs;
        desc.vertex.bufferCount = 1;
        desc.vertex.buffers = &vbuf_layout;
    }

    desc.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    desc.primitive.frontFace = WGPUFrontFace_CCW;
    desc.primitive.cullMode = (flags & 1u) ? WGPUCullMode_Back : WGPUCullMode_None;
    desc.multisample.count = 1;
    desc.multisample.mask = 0xFFFFFFFFu;
    uint32_t depth_only = (flags & 8u) != 0u;
    uint32_t depth_write = (flags & 4u) == 0u;
    desc.fragment = depth_only ? NULL : &frag;

    WGPUDepthStencilState ds = WGPU_DEPTH_STENCIL_STATE_INIT;
    if (has_depth || depth_only) {
        ds.format = map_tex_format(depth_fmt);
        ds.depthWriteEnabled = (depth_write || depth_only) ? WGPUOptionalBool_True : WGPUOptionalBool_False;
        ds.depthCompare = depth_only ? WGPUCompareFunction_LessEqual : WGPUCompareFunction_Less;
        if (depth_only) {
            ds.depthBias = 2;
            ds.depthBiasSlopeScale = 2.0f;
            ds.depthBiasClamp = 0.0f;
        }
        desc.depthStencil = &ds;
    }

    bgn_push_validation_scope(d);
    WGPURenderPipeline wpipe = wgpuDeviceCreateRenderPipeline(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    return bgn_wrap_render_pipeline(d, wpipe, err);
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

uint64_t bgn_create_render_pipeline_ex(
    uint64_t dev_h,
    uint64_t sh_h,
    const uint8_t *vs_ptr, size_t vs_len,
    const uint8_t *fs_ptr, size_t fs_len,
    uint32_t color_fmt,
    uint32_t has_depth,
    uint32_t depth_fmt,
    uint32_t blend_mode,
    uint32_t topology,
    uint32_t polygon_mode,
    uint32_t cull_mode,
    uint32_t sample_count,
    uint32_t depth_write,
    uint32_t depth_only,
    uint32_t depth_compare,
    uint32_t vertex_stride,
    const uint8_t *attr_bytes, size_t attr_len)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !sh_h) return 0;

    WGPUBlendState blend;
    int use_blend = bgn_blend_state(blend_mode, &blend);

    WGPUColorTargetState color_target = WGPU_COLOR_TARGET_STATE_INIT;
    color_target.format = map_tex_format(color_fmt);
    color_target.blend = use_blend ? &blend : NULL;
    color_target.writeMask = WGPUColorWriteMask_All;

    WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
    frag.module = (WGPUShaderModule)(uintptr_t)sh_h;
    frag.entryPoint = bgn_sv(fs_ptr, fs_len);
    frag.targetCount = 1;
    frag.targets = &color_target;

    WGPUVertexAttribute attrs[16];
    WGPUVertexBufferLayout vbuf_layout = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
    uint32_t attr_count = (uint32_t)(attr_len / 12);
    if (attr_count > 16) attr_count = 16;
    for (uint32_t i = 0; i < attr_count; ++i) {
        uint32_t loc = 0, off = 0, vfmt = 0;
        memcpy(&loc, attr_bytes + i * 12 + 0, 4);
        memcpy(&off, attr_bytes + i * 12 + 4, 4);
        memcpy(&vfmt, attr_bytes + i * 12 + 8, 4);
        attrs[i].format = map_vert_format(vfmt);
        attrs[i].offset = (uint64_t)off;
        attrs[i].shaderLocation = loc;
    }

    WGPURenderPipelineDescriptor desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    desc.layout = NULL;
    desc.vertex.module = (WGPUShaderModule)(uintptr_t)sh_h;
    desc.vertex.entryPoint = bgn_sv(vs_ptr, vs_len);
    if (vertex_stride > 0 && attr_count > 0) {
        vbuf_layout.arrayStride = (uint64_t)vertex_stride;
        vbuf_layout.stepMode = WGPUVertexStepMode_Vertex;
        vbuf_layout.attributeCount = attr_count;
        vbuf_layout.attributes = attrs;
        desc.vertex.bufferCount = 1;
        desc.vertex.buffers = &vbuf_layout;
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

    desc.multisample.count = sample_count > 0u ? sample_count : 1u;
    desc.multisample.mask = 0xFFFFFFFFu;
    desc.fragment = depth_only ? NULL : &frag;

    WGPUDepthStencilState ds = WGPU_DEPTH_STENCIL_STATE_INIT;
    if (has_depth || depth_only) {
        ds.format = map_tex_format(depth_fmt);
        ds.depthWriteEnabled = (depth_write || depth_only) ? WGPUOptionalBool_True : WGPUOptionalBool_False;
        ds.depthCompare = map_compare_func(depth_compare);
        desc.depthStencil = &ds;
    }

    bgn_push_validation_scope(d);
    WGPURenderPipeline wpipe = wgpuDeviceCreateRenderPipeline(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    return bgn_wrap_render_pipeline(d, wpipe, err);
}

uint64_t bgn_create_render_pipeline_mrt(
    uint64_t dev_h,
    uint64_t sh_h,
    const uint8_t *vs_ptr, size_t vs_len,
    const uint8_t *fs_ptr, size_t fs_len,
    const uint8_t *color_fmts_bytes, size_t color_fmts_len,
    uint32_t has_depth,
    uint32_t depth_fmt,
    uint32_t blend_mode,
    uint32_t topology,
    uint32_t cull_mode,
    uint32_t sample_count,
    uint32_t depth_write,
    uint32_t vertex_stride,
    const uint8_t *attr_bytes, size_t attr_len)
{
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    uint32_t color_count = (uint32_t)(color_fmts_len / 4);
    if (!d || !sh_h || color_count == 0u || color_count > 4u) return 0;

    WGPUBlendState blend;
    int use_blend = bgn_blend_state(blend_mode, &blend);

    WGPUColorTargetState color_targets[4];
    for (uint32_t i = 0; i < color_count; ++i) {
        uint32_t cf = 0;
        memcpy(&cf, color_fmts_bytes + i * 4, 4);
        color_targets[i] = (WGPUColorTargetState)WGPU_COLOR_TARGET_STATE_INIT;
        color_targets[i].format = map_tex_format(cf);
        color_targets[i].blend = use_blend ? &blend : NULL;
        color_targets[i].writeMask = WGPUColorWriteMask_All;
    }

    WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
    frag.module = (WGPUShaderModule)(uintptr_t)sh_h;
    frag.entryPoint = bgn_sv(fs_ptr, fs_len);
    frag.targetCount = color_count;
    frag.targets = color_targets;

    WGPUVertexAttribute attrs[16];
    WGPUVertexBufferLayout vbuf_layout = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
    uint32_t attr_count = (uint32_t)(attr_len / 12);
    if (attr_count > 16) attr_count = 16;
    for (uint32_t i = 0; i < attr_count; ++i) {
        uint32_t loc = 0, off = 0, vfmt = 0;
        memcpy(&loc, attr_bytes + i * 12 + 0, 4);
        memcpy(&off, attr_bytes + i * 12 + 4, 4);
        memcpy(&vfmt, attr_bytes + i * 12 + 8, 4);
        attrs[i].format = map_vert_format(vfmt);
        attrs[i].offset = (uint64_t)off;
        attrs[i].shaderLocation = loc;
    }

    WGPURenderPipelineDescriptor desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    desc.layout = NULL;
    desc.vertex.module = (WGPUShaderModule)(uintptr_t)sh_h;
    desc.vertex.entryPoint = bgn_sv(vs_ptr, vs_len);
    if (vertex_stride > 0 && attr_count > 0) {
        vbuf_layout.arrayStride = (uint64_t)vertex_stride;
        vbuf_layout.stepMode = WGPUVertexStepMode_Vertex;
        vbuf_layout.attributeCount = attr_count;
        vbuf_layout.attributes = attrs;
        desc.vertex.bufferCount = 1;
        desc.vertex.buffers = &vbuf_layout;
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

    desc.multisample.count = sample_count > 0u ? sample_count : 1u;
    desc.multisample.mask = 0xFFFFFFFFu;
    desc.fragment = &frag;

    WGPUDepthStencilState ds = WGPU_DEPTH_STENCIL_STATE_INIT;
    if (has_depth) {
        ds.format = map_tex_format(depth_fmt);
        ds.depthWriteEnabled = depth_write ? WGPUOptionalBool_True : WGPUOptionalBool_False;
        ds.depthCompare = WGPUCompareFunction_Less;
        desc.depthStencil = &ds;
    }

    bgn_push_validation_scope(d);
    WGPURenderPipeline wpipe = wgpuDeviceCreateRenderPipeline(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    return bgn_wrap_render_pipeline(d, wpipe, err);
}

void bgn_destroy_render_pipeline(uint64_t pipe_h) {
    BgnRenderPipeline *rp = (BgnRenderPipeline *)(uintptr_t)pipe_h;
    if (!rp) return;
    if (rp->pipe) wgpuRenderPipelineRelease(rp->pipe);
    free(rp);
}

uint64_t bgn_create_compute_pipeline(uint64_t dev_h, uint64_t sh_h, const uint8_t *entry_ptr, size_t entry_len) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !sh_h) return 0;
    WGPUComputePipelineDescriptor desc = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    desc.layout = NULL;
    desc.compute.module = (WGPUShaderModule)(uintptr_t)sh_h;
    desc.compute.entryPoint = bgn_sv(entry_ptr, entry_len);
    bgn_push_validation_scope(d);
    WGPUComputePipeline wpipe = wgpuDeviceCreateComputePipeline(d->device, &desc);
    int err = bgn_pop_validation_scope(d);
    if (err || !wpipe) {
        if (wpipe) wgpuComputePipelineRelease(wpipe);
        return 0;
    }
    BgnComputePipeline *cp = (BgnComputePipeline *)calloc(1, sizeof(BgnComputePipeline));
    if (!cp) {
        wgpuComputePipelineRelease(wpipe);
        return 0;
    }
    cp->pipe = wpipe;
    cp->id = ++d->next_pipeline_id;
    return (uint64_t)(uintptr_t)cp;
}

void bgn_destroy_compute_pipeline(uint64_t pipe_h) {
    BgnComputePipeline *cp = (BgnComputePipeline *)(uintptr_t)pipe_h;
    if (!cp) return;
    if (cp->pipe) wgpuComputePipelineRelease(cp->pipe);
    free(cp);
}

uint64_t bgn_bg_begin(void) {
    BgnBindGroup *bg = (BgnBindGroup *)calloc(1, sizeof(BgnBindGroup));
    if (bg) bg->refcount = 1u;
    return (uint64_t)(uintptr_t)bg;
}

static void bgn_bg_retain(BgnBindGroup *bg) {
    if (bg) bg->refcount += 1u;
}

static void bgn_bg_release(BgnBindGroup *bg) {
    if (!bg) return;
    if (bg->refcount > 1u) {
        bg->refcount -= 1u;
        return;
    }
    if (bg->cached_bg) wgpuBindGroupRelease(bg->cached_bg);
    for (uint32_t i = 0; i < bg->count; ++i) {
        if (bg->entries[i].kind == 1 && bg->entries[i].handle) {
            wgpuBufferRelease((WGPUBuffer)(uintptr_t)bg->entries[i].handle);
        } else if (bg->entries[i].kind == 2 && bg->entries[i].handle) {
            wgpuTextureViewRelease((WGPUTextureView)(uintptr_t)bg->entries[i].handle);
        }
    }
    free(bg->entries);
    free(bg);
}

static void bgn_pending_bg_push(BgnPendingBgList *list, uint32_t index, BgnBindGroup *bg) {
    if (!list || !bg) return;
    for (uint32_t i = 0; i < list->count; ++i) {
        if (list->items[i].index == index) {
            bgn_bg_retain(bg);
            bgn_bg_release(list->items[i].bg);
            list->items[i].bg = bg;
            return;
        }
    }
    if (list->count == list->cap) {
        uint32_t next_cap = list->cap == 0u ? 4u : list->cap * 2u;
        if (next_cap <= list->cap) return;
        BgnPendingBg *grown = (BgnPendingBg *)realloc(list->items, (size_t)next_cap * sizeof(BgnPendingBg));
        if (!grown) return;
        list->items = grown;
        list->cap = next_cap;
    }
    bgn_bg_retain(bg);
    list->items[list->count].index = index;
    list->items[list->count].bg = bg;
    list->count += 1u;
}

static void bgn_pending_bg_clear(BgnPendingBgList *list) {
    if (!list) return;
    for (uint32_t i = 0; i < list->count; ++i) {
        bgn_bg_release(list->items[i].bg);
    }
    free(list->items);
    list->items = NULL;
    list->count = 0u;
    list->cap = 0u;
}

static BgnBgEntry *bgn_bg_push(BgnBindGroup *bg) {
    if (!bg) return NULL;
    if (bg->count == bg->cap) {
        uint32_t next_cap = bg->cap == 0u ? 16u : bg->cap * 2u;
        if (next_cap <= bg->cap) return NULL;
        BgnBgEntry *grown = (BgnBgEntry *)realloc(bg->entries, (size_t)next_cap * sizeof(BgnBgEntry));
        if (!grown) return NULL;
        bg->entries = grown;
        bg->cap = next_cap;
    }
    return &bg->entries[bg->count++];
}

void bgn_bg_bind_buffer(uint64_t bg_h, uint32_t binding, uint64_t buf_h, uint64_t offset, uint64_t size) {
    BgnBindGroup *bg = (BgnBindGroup *)(uintptr_t)bg_h;
    BgnBgEntry *e = bgn_bg_push(bg);
    if (!e) return;
    WGPUBuffer buf = (WGPUBuffer)(uintptr_t)buf_h;
    if (buf) wgpuBufferAddRef(buf);
    e->binding = binding;
    e->kind = 1;
    e->handle = (uint64_t)(uintptr_t)buf;
    e->offset = offset;
    e->size = size;
}

void bgn_bg_bind_texture(uint64_t bg_h, uint32_t binding, uint64_t tex_h) {
    BgnBindGroup *bg = (BgnBindGroup *)(uintptr_t)bg_h;
    BgnBgEntry *e = bgn_bg_push(bg);
    if (!e) return;
    BgnTexture *t = (BgnTexture *)(uintptr_t)tex_h;
    WGPUTextureView view = bgn_binding_view(t);
    if (view) wgpuTextureViewAddRef(view);
    e->binding = binding;
    e->kind = 2;
    e->handle = (uint64_t)(uintptr_t)view;
    e->offset = 0;
    e->size = 0;
}

void bgn_bg_bind_sampler(uint64_t bg_h, uint32_t binding, uint32_t linear_filter) {
    BgnBindGroup *bg = (BgnBindGroup *)(uintptr_t)bg_h;
    BgnBgEntry *e = bgn_bg_push(bg);
    if (!e) return;
    e->binding = binding;
    e->kind = 3;
    e->handle = (uint64_t)linear_filter;
    e->offset = 0;
    e->size = 0;
}

uint64_t bgn_bg_build(uint64_t bg_h) {
    return bg_h;
}

void bgn_bg_discard(uint64_t bg_h) {
    bgn_bg_release((BgnBindGroup *)(uintptr_t)bg_h);
}

void bgn_bg_destroy(uint64_t bg_h) {
    bgn_bg_discard(bg_h);
}

static WGPUBindGroup ensure_bg(BgnDevice *d, BgnBindGroup *bg, WGPUBindGroupLayout layout, uint64_t pipe_key, uint32_t index) {
    if (!bg->cached_bg || bg->cached_pipe_key != pipe_key || bg->cached_index != index) {
        if (bg->cached_bg) {
            wgpuBindGroupRelease(bg->cached_bg);
            bg->cached_bg = NULL;
        }
        WGPUBindGroupEntry stack_entries[16];
        WGPUBindGroupEntry *wentries = bg->count <= 16u
            ? stack_entries
            : (WGPUBindGroupEntry *)malloc((size_t)bg->count * sizeof(WGPUBindGroupEntry));
        if (!wentries) return NULL;
        for (uint32_t i = 0; i < bg->count; ++i) {
            wentries[i] = (WGPUBindGroupEntry)WGPU_BIND_GROUP_ENTRY_INIT;
            wentries[i].binding = bg->entries[i].binding;
            if (bg->entries[i].kind == 1) {
                wentries[i].buffer = (WGPUBuffer)(uintptr_t)bg->entries[i].handle;
                wentries[i].offset = bg->entries[i].offset;
                wentries[i].size = bg->entries[i].size;
            } else if (bg->entries[i].kind == 2) {
                wentries[i].textureView = (WGPUTextureView)(uintptr_t)bg->entries[i].handle;
            } else if (bg->entries[i].kind == 3) {
                switch (bg->entries[i].handle) {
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
        bgd.layout = layout;
        bgd.entryCount = bg->count;
        bgd.entries = wentries;
        bg->cached_bg = wgpuDeviceCreateBindGroup(d->device, &bgd);
        if (wentries != stack_entries) free(wentries);
        bg->cached_pipe_key = pipe_key;
        bg->cached_index = index;
    }
    return bg->cached_bg;
}

uint64_t bgn_begin_encoder(uint64_t dev_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0;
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
    return (uint64_t)(uintptr_t)e;
}

void bgn_copy_buffer(uint64_t enc_h, uint64_t src_h, uint64_t src_off, uint64_t dst_h, uint64_t dst_off, uint64_t len) {
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    if (!e || !e->encoder || !src_h || !dst_h || len == 0) return;
    wgpuCommandEncoderCopyBufferToBuffer(
        e->encoder,
        (WGPUBuffer)(uintptr_t)src_h, src_off,
        (WGPUBuffer)(uintptr_t)dst_h, dst_off, len);
}

void bgn_copy_buf_to_tex(uint64_t enc_h, uint64_t src_h, uint64_t src_off, uint32_t bpr, uint32_t rpi, uint64_t dst_tex_h) {
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    BgnTexture *t = (BgnTexture *)(uintptr_t)dst_tex_h;
    if (!e || !e->encoder || !src_h || !t) return;
    WGPUTexelCopyBufferInfo src = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    src.buffer = (WGPUBuffer)(uintptr_t)src_h;
    src.layout.offset = src_off;
    src.layout.bytesPerRow = bpr;
    src.layout.rowsPerImage = rpi;

    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = t->texture;
    dst.mipLevel = 0;
    dst.aspect = WGPUTextureAspect_All;

    WGPUExtent3D ext = WGPU_EXTENT_3D_INIT;
    ext.width = t->width;
    ext.height = t->height;
    ext.depthOrArrayLayers = 1;
    wgpuCommandEncoderCopyBufferToTexture(e->encoder, &src, &dst, &ext);
}

void bgn_copy_tex_to_buf(uint64_t enc_h, uint64_t src_tex_h, uint64_t dst_buf_h, uint64_t dst_off, uint32_t bpr, uint32_t rpi) {
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    BgnTexture *t = (BgnTexture *)(uintptr_t)src_tex_h;
    if (!e || !e->encoder || !t || !dst_buf_h) return;
    WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src.texture = t->texture;
    src.mipLevel = 0;
    src.aspect = WGPUTextureAspect_All;

    WGPUTexelCopyBufferInfo dst = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    dst.buffer = (WGPUBuffer)(uintptr_t)dst_buf_h;
    dst.layout.offset = dst_off;
    dst.layout.bytesPerRow = bpr;
    dst.layout.rowsPerImage = rpi;

    WGPUExtent3D ext = WGPU_EXTENT_3D_INIT;
    ext.width = t->width;
    ext.height = t->height;
    ext.depthOrArrayLayers = 1;
    wgpuCommandEncoderCopyTextureToBuffer(e->encoder, &src, &dst, &ext);
}

uint64_t bgn_begin_render(
    uint64_t enc_h,
    uint64_t color_tex_h,
    uint32_t load_op,
    uint32_t store_op,
    double cr, double cg, double cb, double ca,
    uint32_t has_depth,
    uint64_t depth_tex_h,
    uint32_t depth_load_op,
    uint32_t depth_store_op,
    float depth_clear)
{
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    if (!e || !e->encoder) return 0;
    BgnRenderPass *rp = (BgnRenderPass *)calloc(1, sizeof(BgnRenderPass));
    if (!rp) return 0;
    rp->enc = e;
    if (color_tex_h == 0 && !(has_depth && depth_tex_h)) {
        e->had_error = 1u;
        return (uint64_t)(uintptr_t)rp;
    }

    WGPURenderPassColorAttachment color_att = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    WGPURenderPassDepthStencilAttachment depth_att = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
    WGPURenderPassDescriptor pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;

    if (color_tex_h != 0) {
        BgnTexture *ct = (BgnTexture *)(uintptr_t)color_tex_h;
        color_att.view = bgn_attachment_view(ct);
        color_att.depthSlice = WGPU_DEPTH_SLICE_UNDEFINED;
        color_att.loadOp = (load_op == 0) ? WGPULoadOp_Clear : WGPULoadOp_Load;
        color_att.storeOp = (store_op == 0) ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
        color_att.clearValue.r = cr;
        color_att.clearValue.g = cg;
        color_att.clearValue.b = cb;
        color_att.clearValue.a = ca;
        pass_desc.colorAttachmentCount = 1;
        pass_desc.colorAttachments = &color_att;
    } else {
        pass_desc.colorAttachmentCount = 0;
        pass_desc.colorAttachments = NULL;
    }

    if (has_depth && depth_tex_h) {
        BgnTexture *dt = (BgnTexture *)(uintptr_t)depth_tex_h;
        depth_att.view = bgn_attachment_view(dt);
        depth_att.depthLoadOp = (depth_load_op == 0) ? WGPULoadOp_Clear : WGPULoadOp_Load;
        depth_att.depthStoreOp = (depth_store_op == 0) ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
        depth_att.depthClearValue = depth_clear;
        if (dt->format == 10u) {
            depth_att.stencilLoadOp = WGPULoadOp_Clear;
            depth_att.stencilStoreOp = WGPUStoreOp_Discard;
            depth_att.stencilClearValue = 0u;
        }
        pass_desc.depthStencilAttachment = &depth_att;
    }

    rp->pass = wgpuCommandEncoderBeginRenderPass(e->encoder, &pass_desc);
    return (uint64_t)(uintptr_t)rp;
}

uint64_t bgn_begin_render_msaa(
    uint64_t enc_h,
    uint64_t msaa_color_tex_h,
    uint64_t resolve_tex_h,
    uint32_t load_op,
    uint32_t store_op,
    double cr, double cg, double cb, double ca,
    uint32_t has_depth,
    uint64_t depth_tex_h,
    uint32_t depth_load_op,
    uint32_t depth_store_op,
    float depth_clear)
{
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    if (!e || !e->encoder) return 0;
    BgnRenderPass *rp = (BgnRenderPass *)calloc(1, sizeof(BgnRenderPass));
    if (!rp) return 0;
    rp->enc = e;
    if (!msaa_color_tex_h || !resolve_tex_h) {
        e->had_error = 1u;
        return (uint64_t)(uintptr_t)rp;
    }

    BgnTexture *mt = (BgnTexture *)(uintptr_t)msaa_color_tex_h;
    BgnTexture *rt = (BgnTexture *)(uintptr_t)resolve_tex_h;

    WGPURenderPassColorAttachment color_att = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    color_att.view = bgn_attachment_view(mt);
    color_att.resolveTarget = bgn_attachment_view(rt);
    color_att.depthSlice = WGPU_DEPTH_SLICE_UNDEFINED;
    color_att.loadOp = (load_op == 0) ? WGPULoadOp_Clear : WGPULoadOp_Load;
    color_att.storeOp = (store_op == 0) ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
    color_att.clearValue.r = cr;
    color_att.clearValue.g = cg;
    color_att.clearValue.b = cb;
    color_att.clearValue.a = ca;

    WGPURenderPassDepthStencilAttachment depth_att = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
    WGPURenderPassDescriptor pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    pass_desc.colorAttachmentCount = 1;
    pass_desc.colorAttachments = &color_att;

    if (has_depth && depth_tex_h) {
        BgnTexture *dt = (BgnTexture *)(uintptr_t)depth_tex_h;
        depth_att.view = bgn_attachment_view(dt);
        depth_att.depthLoadOp = (depth_load_op == 0) ? WGPULoadOp_Clear : WGPULoadOp_Load;
        depth_att.depthStoreOp = (depth_store_op == 0) ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
        depth_att.depthClearValue = depth_clear;
        if (dt->format == 10u) {
            depth_att.stencilLoadOp = WGPULoadOp_Clear;
            depth_att.stencilStoreOp = WGPUStoreOp_Discard;
            depth_att.stencilClearValue = 0u;
        }
        pass_desc.depthStencilAttachment = &depth_att;
    }

    rp->pass = wgpuCommandEncoderBeginRenderPass(e->encoder, &pass_desc);
    return (uint64_t)(uintptr_t)rp;
}

uint64_t bgn_begin_render_mrt(
    uint64_t enc_h,
    const uint8_t *targets_bytes, size_t targets_len,
    const uint8_t *clears_bytes, size_t clears_len,
    uint32_t load_op,
    uint32_t store_op,
    uint32_t has_depth,
    uint64_t depth_tex_h,
    uint32_t depth_load_op,
    uint32_t depth_store_op,
    float depth_clear)
{
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    uint32_t count = (uint32_t)(targets_len / 8);
    if (!e || !e->encoder) return 0;
    BgnRenderPass *rp = (BgnRenderPass *)calloc(1, sizeof(BgnRenderPass));
    if (!rp) return 0;
    rp->enc = e;
    if (count == 0u || count > 4u) {
        e->had_error = 1u;
        return (uint64_t)(uintptr_t)rp;
    }

    WGPURenderPassColorAttachment color_atts[4];
    for (uint32_t i = 0; i < count; ++i) {
        uint64_t th = 0;
        memcpy(&th, targets_bytes + i * 8, 8);
        BgnTexture *ct = (BgnTexture *)(uintptr_t)th;
        if (!ct) {
            e->had_error = 1u;
            return (uint64_t)(uintptr_t)rp;
        }

        float cr = 0.0f, cg = 0.0f, cb = 0.0f, ca = 1.0f;
        if ((size_t)(i + 1u) * 16u <= clears_len) {
            memcpy(&cr, clears_bytes + i * 16 + 0, 4);
            memcpy(&cg, clears_bytes + i * 16 + 4, 4);
            memcpy(&cb, clears_bytes + i * 16 + 8, 4);
            memcpy(&ca, clears_bytes + i * 16 + 12, 4);
        }

        color_atts[i] = (WGPURenderPassColorAttachment)WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
        color_atts[i].view = bgn_attachment_view(ct);
        color_atts[i].depthSlice = WGPU_DEPTH_SLICE_UNDEFINED;
        color_atts[i].loadOp = (load_op == 0) ? WGPULoadOp_Clear : WGPULoadOp_Load;
        color_atts[i].storeOp = (store_op == 0) ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
        color_atts[i].clearValue.r = (double)cr;
        color_atts[i].clearValue.g = (double)cg;
        color_atts[i].clearValue.b = (double)cb;
        color_atts[i].clearValue.a = (double)ca;
    }

    WGPURenderPassDepthStencilAttachment depth_att = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
    WGPURenderPassDescriptor pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    pass_desc.colorAttachmentCount = count;
    pass_desc.colorAttachments = color_atts;

    if (has_depth && depth_tex_h) {
        BgnTexture *dt = (BgnTexture *)(uintptr_t)depth_tex_h;
        depth_att.view = bgn_attachment_view(dt);
        depth_att.depthLoadOp = (depth_load_op == 0) ? WGPULoadOp_Clear : WGPULoadOp_Load;
        depth_att.depthStoreOp = (depth_store_op == 0) ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
        depth_att.depthClearValue = depth_clear;
        if (dt->format == 10u) {
            depth_att.stencilLoadOp = WGPULoadOp_Clear;
            depth_att.stencilStoreOp = WGPUStoreOp_Discard;
            depth_att.stencilClearValue = 0u;
        }
        pass_desc.depthStencilAttachment = &depth_att;
    }

    rp->pass = wgpuCommandEncoderBeginRenderPass(e->encoder, &pass_desc);
    return (uint64_t)(uintptr_t)rp;
}

static void bgn_apply_render_bind_group(BgnDevice *d, BgnRenderPass *rp, uint32_t index, BgnBindGroup *bg) {
    if (!d || !rp || !rp->pass || !rp->active_pipe || !bg) return;

    bgn_push_validation_scope(d);
    WGPUBindGroupLayout layout = wgpuRenderPipelineGetBindGroupLayout(rp->active_pipe, index);
    int err = bgn_pop_validation_scope(d);
    if (err || !layout) {
        if (layout) wgpuBindGroupLayoutRelease(layout);
        if (rp->enc) rp->enc->had_error = 1u;
        return;
    }
    bgn_push_validation_scope(d);
    WGPUBindGroup wbg = ensure_bg(d, bg, layout, rp->active_pipe_id, index);
    err = bgn_pop_validation_scope(d);
    wgpuBindGroupLayoutRelease(layout);
    if (err || !wbg) {
        if (bg->cached_bg) {
            wgpuBindGroupRelease(bg->cached_bg);
            bg->cached_bg = NULL;
            bg->cached_pipe_key = 0u;
        }
        if (rp->enc) rp->enc->had_error = 1u;
        return;
    }
    wgpuRenderPassEncoderSetBindGroup(rp->pass, index, wbg, 0, NULL);
}

static void bgn_flush_render_bind_groups(BgnRenderPass *rp) {
    if (!rp || !rp->pass || !rp->active_pipe || rp->pending_bgs.count == 0u) return;
    BgnDevice *d = rp->enc ? rp->enc->dev : NULL;
    if (d) {
        for (uint32_t i = 0; i < rp->pending_bgs.count; ++i) {
            bgn_apply_render_bind_group(d, rp, rp->pending_bgs.items[i].index, rp->pending_bgs.items[i].bg);
        }
    }
    bgn_pending_bg_clear(&rp->pending_bgs);
}

void bgn_set_render_pipeline(uint64_t pass_h, uint64_t pipe_h) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    BgnRenderPipeline *pl = (BgnRenderPipeline *)(uintptr_t)pipe_h;
    if (!rp || !rp->pass || !pl || !pl->pipe) return;
    wgpuRenderPipelineAddRef(pl->pipe);
    if (rp->active_pipe) wgpuRenderPipelineRelease(rp->active_pipe);
    rp->active_pipe = pl->pipe;
    rp->active_pipe_id = pl->id;
    wgpuRenderPassEncoderSetPipeline(rp->pass, pl->pipe);
}

void bgn_set_render_bind_group(uint64_t dev_h, uint64_t pass_h, uint32_t index, uint64_t bg_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    BgnBindGroup *bg = (BgnBindGroup *)(uintptr_t)bg_h;
    if (!d || !rp || !rp->pass || !bg) return;
    bgn_pending_bg_push(&rp->pending_bgs, index, bg);
}

void bgn_set_vertex_buffer(uint64_t pass_h, uint32_t slot, uint64_t buf_h, uint64_t offset, uint64_t size) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp || !rp->pass || !buf_h) return;
    wgpuRenderPassEncoderSetVertexBuffer(rp->pass, slot, (WGPUBuffer)(uintptr_t)buf_h, offset, size);
}

void bgn_set_index_buffer(uint64_t pass_h, uint64_t buf_h, uint32_t fmt, uint64_t offset, uint64_t size) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp || !rp->pass || !buf_h) return;
    WGPUIndexFormat ifmt = (fmt == 0) ? WGPUIndexFormat_Uint16 : WGPUIndexFormat_Uint32;
    wgpuRenderPassEncoderSetIndexBuffer(rp->pass, (WGPUBuffer)(uintptr_t)buf_h, ifmt, offset, size);
}

void bgn_set_viewport(uint64_t pass_h, float x, float y, float w, float h, float min_depth, float max_depth) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp || !rp->pass) return;
    wgpuRenderPassEncoderSetViewport(rp->pass, x, y, w, h, min_depth, max_depth);
}

void bgn_set_scissor(uint64_t pass_h, uint32_t x, uint32_t y, uint32_t w, uint32_t h) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp || !rp->pass) return;
    wgpuRenderPassEncoderSetScissorRect(rp->pass, x, y, w, h);
}

void bgn_draw(uint64_t pass_h, uint32_t vertices, uint32_t instances, uint32_t first_v, uint32_t first_i) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp || !rp->pass) return;
    bgn_flush_render_bind_groups(rp);
    wgpuRenderPassEncoderDraw(rp->pass, vertices, instances, first_v, first_i);
}

void bgn_draw_indexed(uint64_t pass_h, uint32_t indices, uint32_t instances, uint32_t first_idx, int32_t base_v, uint32_t first_i) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp || !rp->pass) return;
    bgn_flush_render_bind_groups(rp);
    wgpuRenderPassEncoderDrawIndexed(rp->pass, indices, instances, first_idx, base_v, first_i);
}

void bgn_draw_indirect(uint64_t pass_h, uint64_t buf_h, uint64_t offset) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp || !rp->pass || !buf_h) return;
    bgn_flush_render_bind_groups(rp);
    wgpuRenderPassEncoderDrawIndirect(rp->pass, (WGPUBuffer)(uintptr_t)buf_h, offset);
}

void bgn_draw_indexed_indirect(uint64_t pass_h, uint64_t buf_h, uint64_t offset) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp || !rp->pass || !buf_h) return;
    bgn_flush_render_bind_groups(rp);
    wgpuRenderPassEncoderDrawIndexedIndirect(rp->pass, (WGPUBuffer)(uintptr_t)buf_h, offset);
}

uint64_t bgn_end_render(uint64_t pass_h) {
    BgnRenderPass *rp = (BgnRenderPass *)(uintptr_t)pass_h;
    if (!rp) return 0;
    BgnEncoder *enc = rp->enc;
    bgn_flush_render_bind_groups(rp);
    bgn_pending_bg_clear(&rp->pending_bgs);
    if (rp->active_pipe) {
        wgpuRenderPipelineRelease(rp->active_pipe);
        rp->active_pipe = NULL;
    }
    if (rp->pass) {
        if (enc && enc->dev) bgn_push_validation_scope(enc->dev);
        wgpuRenderPassEncoderEnd(rp->pass);
        if (enc && enc->dev && bgn_pop_validation_scope(enc->dev)) {
            enc->had_error = 1u;
        }
        wgpuRenderPassEncoderRelease(rp->pass);
    }
    free(rp);
    return (uint64_t)(uintptr_t)enc;
}

uint64_t bgn_begin_compute(uint64_t enc_h) {
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    if (!e || !e->encoder) return 0;
    WGPUComputePassDescriptor desc = WGPU_COMPUTE_PASS_DESCRIPTOR_INIT;
    WGPUComputePassEncoder pass = wgpuCommandEncoderBeginComputePass(e->encoder, &desc);
    BgnComputePass *cp = (BgnComputePass *)calloc(1, sizeof(BgnComputePass));
    if (!cp) {
        if (pass) wgpuComputePassEncoderRelease(pass);
        return 0;
    }
    cp->enc = e;
    cp->pass = pass;
    return (uint64_t)(uintptr_t)cp;
}

static void bgn_apply_compute_bind_group(BgnDevice *d, BgnComputePass *cp, uint32_t index, BgnBindGroup *bg) {
    if (!d || !cp || !cp->pass || !cp->active_pipe || !bg) return;

    bgn_push_validation_scope(d);
    WGPUBindGroupLayout layout = wgpuComputePipelineGetBindGroupLayout(cp->active_pipe, index);
    int err = bgn_pop_validation_scope(d);
    if (err || !layout) {
        if (layout) wgpuBindGroupLayoutRelease(layout);
        if (cp->enc) cp->enc->had_error = 1u;
        return;
    }
    bgn_push_validation_scope(d);
    WGPUBindGroup wbg = ensure_bg(d, bg, layout, cp->active_pipe_id, index);
    err = bgn_pop_validation_scope(d);
    wgpuBindGroupLayoutRelease(layout);
    if (err || !wbg) {
        if (bg->cached_bg) {
            wgpuBindGroupRelease(bg->cached_bg);
            bg->cached_bg = NULL;
            bg->cached_pipe_key = 0u;
        }
        if (cp->enc) cp->enc->had_error = 1u;
        return;
    }
    wgpuComputePassEncoderSetBindGroup(cp->pass, index, wbg, 0, NULL);
}

static void bgn_flush_compute_bind_groups(BgnComputePass *cp) {
    if (!cp || !cp->pass || !cp->active_pipe || cp->pending_bgs.count == 0u) return;
    BgnDevice *d = cp->enc ? cp->enc->dev : NULL;
    if (d) {
        for (uint32_t i = 0; i < cp->pending_bgs.count; ++i) {
            bgn_apply_compute_bind_group(d, cp, cp->pending_bgs.items[i].index, cp->pending_bgs.items[i].bg);
        }
    }
    bgn_pending_bg_clear(&cp->pending_bgs);
}

void bgn_set_compute_pipeline(uint64_t pass_h, uint64_t pipe_h) {
    BgnComputePass *cp = (BgnComputePass *)(uintptr_t)pass_h;
    BgnComputePipeline *pl = (BgnComputePipeline *)(uintptr_t)pipe_h;
    if (!cp || !cp->pass || !pl || !pl->pipe) return;
    wgpuComputePipelineAddRef(pl->pipe);
    if (cp->active_pipe) wgpuComputePipelineRelease(cp->active_pipe);
    cp->active_pipe = pl->pipe;
    cp->active_pipe_id = pl->id;
    wgpuComputePassEncoderSetPipeline(cp->pass, pl->pipe);
}

void bgn_set_compute_bind_group(uint64_t dev_h, uint64_t pass_h, uint32_t index, uint64_t bg_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    BgnComputePass *cp = (BgnComputePass *)(uintptr_t)pass_h;
    BgnBindGroup *bg = (BgnBindGroup *)(uintptr_t)bg_h;
    if (!d || !cp || !cp->pass || !bg) return;
    bgn_pending_bg_push(&cp->pending_bgs, index, bg);
}

void bgn_dispatch(uint64_t pass_h, uint32_t x, uint32_t y, uint32_t z) {
    BgnComputePass *cp = (BgnComputePass *)(uintptr_t)pass_h;
    if (!cp || !cp->pass) return;
    bgn_flush_compute_bind_groups(cp);
    wgpuComputePassEncoderDispatchWorkgroups(cp->pass, x, y, z);
}

uint64_t bgn_end_compute(uint64_t pass_h) {
    BgnComputePass *cp = (BgnComputePass *)(uintptr_t)pass_h;
    if (!cp) return 0;
    BgnEncoder *enc = cp->enc;
    bgn_flush_compute_bind_groups(cp);
    bgn_pending_bg_clear(&cp->pending_bgs);
    if (cp->active_pipe) {
        wgpuComputePipelineRelease(cp->active_pipe);
        cp->active_pipe = NULL;
    }
    if (cp->pass) {
        if (enc && enc->dev) bgn_push_validation_scope(enc->dev);
        wgpuComputePassEncoderEnd(cp->pass);
        if (enc && enc->dev && bgn_pop_validation_scope(enc->dev)) {
            enc->had_error = 1u;
        }
        wgpuComputePassEncoderRelease(cp->pass);
    }
    free(cp);
    return (uint64_t)(uintptr_t)enc;
}

uint64_t bgn_finish_encoder(uint64_t enc_h) {
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    if (!e) return 0;
    WGPUCommandBufferDescriptor desc = WGPU_COMMAND_BUFFER_DESCRIPTOR_INIT;
    if (e->dev) bgn_push_validation_scope(e->dev);
    WGPUCommandBuffer cmd = e->encoder ? wgpuCommandEncoderFinish(e->encoder, &desc) : NULL;
    int err = e->dev ? bgn_pop_validation_scope(e->dev) : 0;
    if (e->encoder) wgpuCommandEncoderRelease(e->encoder);
    uint32_t failed = e->had_error || (uint32_t)err || (cmd == NULL);
    free(e);
    if (failed) {
        if (cmd) wgpuCommandBufferRelease(cmd);
        return 0;
    }
    return (uint64_t)(uintptr_t)cmd;
}

void bgn_discard_encoder(uint64_t enc_h) {
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    if (!e) return;
    if (e->encoder) wgpuCommandEncoderRelease(e->encoder);
    free(e);
}

void bgn_discard_commands(uint64_t cmd_h) {
    if (cmd_h) wgpuCommandBufferRelease((WGPUCommandBuffer)(uintptr_t)cmd_h);
}

uint64_t bgn_submit(uint64_t dev_h, uint64_t cmd_h) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !cmd_h) return 0;
    WGPUCommandBuffer cmd = (WGPUCommandBuffer)(uintptr_t)cmd_h;
    bgn_push_validation_scope(d);
    wgpuQueueSubmit(d->queue, 1, &cmd);
    int err = bgn_pop_validation_scope(d);
    wgpuCommandBufferRelease(cmd);
    if (err) return 0u;
    uint64_t seq = ++d->submit_seq;
    BgnWorkTicket *wt = (BgnWorkTicket *)calloc(1, sizeof(BgnWorkTicket));
    if (wt) {
        wt->dev = d;
        wt->seq = seq;
        WGPUQueueWorkDoneCallbackInfo cb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
        cb.mode = WGPUCallbackMode_AllowSpontaneous;
        cb.callback = on_queue_work_done;
        cb.userdata1 = wt;
        wgpuQueueOnSubmittedWorkDone(d->queue, cb);
    }
    (void)(wgpuDevicePoll(d->device, WGPU_FALSE, NULL) & 1u);
    return seq;
}

uint32_t bgn_poll_fence(uint64_t dev_h, uint64_t seq) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    (void)(wgpuDevicePoll(d->device, WGPU_FALSE, NULL) & 1u);
    return (d->completed_seq >= seq) ? 1u : 0u;
}

uint64_t bgn_request_readback(uint64_t dev_h, uint64_t buf_h, uint64_t offset, uint64_t size) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || !buf_h || size == 0) return 0;
    BgnReadback *rb = (BgnReadback *)calloc(1, sizeof(BgnReadback));
    if (!rb) return 0;
    WGPUBuffer buf = (WGPUBuffer)(uintptr_t)buf_h;
    wgpuBufferAddRef(buf);
    rb->dev = d;
    rb->buf = buf;
    rb->offset = offset;
    rb->size = size;
    WGPUBufferMapCallbackInfo cb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_AllowSpontaneous;
    cb.callback = on_map_cb;
    cb.userdata1 = rb;
    bgn_push_validation_scope(d);
    wgpuBufferMapAsync(rb->buf, WGPUMapMode_Read, (size_t)offset, (size_t)size, cb);
    int err = bgn_pop_validation_scope(d);
    if (err) {
        wgpuBufferRelease(rb->buf);
        free(rb);
        return 0;
    }
    (void)(wgpuDevicePoll(d->device, WGPU_TRUE, NULL) & 1u);
    return (uint64_t)(uintptr_t)rb;
}

uint64_t bgn_poll_readback(uint64_t rb_h, uint8_t *dst, size_t dst_len) {
    BgnReadback *rb = (BgnReadback *)(uintptr_t)rb_h;
    if (!rb) return 0;
    if (!rb->done) {
        (void)(wgpuDevicePoll(rb->dev->device, WGPU_TRUE, NULL) & 1u);
    }
    if (!rb->done || rb->status != 1u) {
        wgpuBufferRelease(rb->buf);
        free(rb);
        return 0;
    }
    const uint8_t *mapped = (const uint8_t *)wgpuBufferGetConstMappedRange(rb->buf, (size_t)rb->offset, (size_t)rb->size);
    size_t copy_n = rb->size < dst_len ? (size_t)rb->size : dst_len;
    if (mapped && dst && copy_n > 0) {
        memcpy(dst, mapped, copy_n);
    } else {
        copy_n = 0;
    }
    wgpuBufferUnmap(rb->buf);
    wgpuBufferRelease(rb->buf);
    free(rb);
    return (uint64_t)copy_n;
}

void bgn_discard_readback(uint64_t rb_h) {
    BgnReadback *rb = (BgnReadback *)(uintptr_t)rb_h;
    if (!rb) return;
    if (rb->done && rb->status == 1u) {
        wgpuBufferUnmap(rb->buf);
    }
    wgpuBufferRelease(rb->buf);
    free(rb);
}

uint64_t bgn_create_timestamp_query_set(uint64_t dev_h, uint32_t count) {
    BgnDevice *d = (BgnDevice *)(uintptr_t)dev_h;
    if (!d || count == 0u) return 0;
    BgnQuerySet *q = (BgnQuerySet *)calloc(1, sizeof(BgnQuerySet));
    if (!q) return 0;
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
        return (uint64_t)(uintptr_t)q;
    }
    if (count > 4096u) {
        free(q);
        return 0;
    }
    q->is_gpu = 0u;
    q->cpu_timestamps = (uint64_t *)calloc(count, sizeof(uint64_t));
    if (!q->cpu_timestamps) {
        free(q);
        return 0;
    }
    return (uint64_t)(uintptr_t)q;
}

void bgn_destroy_timestamp_query_set(uint64_t qs_h) {
    BgnQuerySet *q = (BgnQuerySet *)(uintptr_t)qs_h;
    if (!q) return;
    if (q->qs) {
        wgpuQuerySetRelease(q->qs);
    }
    if (q->cpu_timestamps) {
        free(q->cpu_timestamps);
    }
    free(q);
}

void bgn_write_timestamp(uint64_t enc_h, uint64_t qs_h, uint32_t query_index) {
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    BgnQuerySet *q = (BgnQuerySet *)(uintptr_t)qs_h;
    if (!e || !e->encoder || !q || query_index >= q->count) return;
    if (q->is_gpu && q->qs) {
        wgpuCommandEncoderWriteTimestamp(e->encoder, q->qs, query_index);
    } else if (q->cpu_timestamps) {
        q->cpu_timestamps[query_index] = bgn_monotonic_ns(q->dev);
    }
}

void bgn_resolve_timestamps(
    uint64_t enc_h,
    uint64_t qs_h,
    uint32_t first_query,
    uint32_t query_count,
    uint64_t dst_buf_h,
    uint64_t dst_offset)
{
    BgnEncoder *e = (BgnEncoder *)(uintptr_t)enc_h;
    BgnQuerySet *q = (BgnQuerySet *)(uintptr_t)qs_h;
    if (!e || !e->encoder || !q || !dst_buf_h || query_count == 0u) return;
    if (first_query >= q->count || query_count > q->count - first_query) return;
    if (q->is_gpu && q->qs) {
        wgpuCommandEncoderResolveQuerySet(
            e->encoder,
            q->qs,
            first_query,
            query_count,
            (WGPUBuffer)(uintptr_t)dst_buf_h,
            dst_offset);
    } else if (q->cpu_timestamps && q->dev && q->dev->queue) {
        wgpuQueueWriteBuffer(
            q->dev->queue,
            (WGPUBuffer)(uintptr_t)dst_buf_h,
            dst_offset,
            &q->cpu_timestamps[first_query],
            (size_t)query_count * sizeof(uint64_t));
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
