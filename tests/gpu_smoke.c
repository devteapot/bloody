/*
 * Standalone C11 GPU smoke harness for Bloody's gpu_native shim and wgpu-native v29.
 * Initializes the compute device via bgn_init / bgn_init_hardware, inspects the selected
 * adapter's backend, type, vendor/device IDs, and name directly from that device, and
 * executes a WGSL compute shader + readback pass.
 */

#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <webgpu/webgpu.h>

/* bgn_* functions from pkg/gpu_native/csrc/gpu_native_shim.c */
uint64_t bgn_init(uint32_t force_fallback);
uint64_t bgn_init_hardware(void);
void bgn_shutdown(uint64_t dev_h);
uint32_t bgn_error_count(uint64_t dev_h);
uint32_t bgn_backend_type(uint64_t dev_h);
uint32_t bgn_adapter_type(uint64_t dev_h);
uint32_t bgn_adapter_vendor_id(uint64_t dev_h);
uint32_t bgn_adapter_device_id(uint64_t dev_h);
uint64_t bgn_adapter_name(uint64_t dev_h, uint8_t *dst, size_t dst_len);
uint64_t bgn_create_buffer(uint64_t dev_h, uint64_t size, uint64_t usage);
void bgn_destroy_buffer(uint64_t dev_h, uint64_t buf_h);
void bgn_write_buffer(uint64_t dev_h, uint64_t buf_h, uint64_t offset, const uint8_t *data, size_t len);
uint64_t bgn_compile_shader(uint64_t dev_h, const uint8_t *wgsl, size_t len);
void bgn_destroy_shader(uint64_t dev_h, uint64_t sh_h);
uint64_t bgn_create_bind_group_layout(uint64_t dev_h, const uint8_t *entries_bytes, size_t entries_len);
void bgn_destroy_bind_group_layout(uint64_t dev_h, uint64_t bgl_id);
uint64_t bgn_create_compute_pipeline(uint64_t dev_h, uint64_t sh_h, const uint8_t *entry_ptr, size_t entry_len, const uint8_t *bgl_ids_bytes, size_t bgl_ids_len);
void bgn_destroy_compute_pipeline(uint64_t dev_h, uint64_t pipe_h);
uint64_t bgn_bg_begin(uint64_t dev_h, uint64_t bgl_id);
void bgn_bg_bind_buffer(uint64_t dev_h, uint64_t bg_h, uint32_t binding, uint64_t buf_h, uint64_t offset, uint64_t size);
uint64_t bgn_bg_build(uint64_t dev_h, uint64_t bg_h);
void bgn_bg_destroy(uint64_t dev_h, uint64_t bg_h);
uint64_t bgn_begin_encoder(uint64_t dev_h);
void bgn_copy_buffer(uint64_t dev_h, uint64_t enc_h, uint64_t src_h, uint64_t src_off, uint64_t dst_h, uint64_t dst_off, uint64_t len);
uint64_t bgn_begin_compute(uint64_t dev_h, uint64_t enc_h);
void bgn_set_compute_pipeline(uint64_t dev_h, uint64_t pass_h, uint64_t pipe_h);
void bgn_set_compute_bind_group(uint64_t dev_h, uint64_t pass_h, uint32_t index, uint64_t bg_h);
void bgn_dispatch(uint64_t dev_h, uint64_t pass_h, uint32_t x, uint32_t y, uint32_t z);
uint64_t bgn_end_compute(uint64_t dev_h, uint64_t pass_h);
uint64_t bgn_finish_encoder(uint64_t dev_h, uint64_t enc_h);
uint64_t bgn_submit(uint64_t dev_h, uint64_t cmd_h);
uint32_t bgn_poll_fence(uint64_t dev_h, uint64_t seq);
uint64_t bgn_request_readback(uint64_t dev_h, uint64_t buf_h, uint64_t offset, uint64_t size);
uint64_t bgn_poll_readback(uint64_t dev_h, uint64_t rb_h, uint8_t *dst, size_t dst_len);

static const char *backend_name(WGPUBackendType bt) {
    switch (bt) {
        case WGPUBackendType_Undefined: return "Undefined";
        case WGPUBackendType_Null: return "Null";
        case WGPUBackendType_WebGPU: return "WebGPU";
        case WGPUBackendType_D3D11: return "D3D11";
        case WGPUBackendType_D3D12: return "D3D12";
        case WGPUBackendType_Metal: return "Metal";
        case WGPUBackendType_Vulkan: return "Vulkan";
        case WGPUBackendType_OpenGL: return "OpenGL";
        case WGPUBackendType_OpenGLES: return "OpenGLES";
        default: return "Unknown";
    }
}

static const char *adapter_type_name(WGPUAdapterType at) {
    switch (at) {
        case WGPUAdapterType_DiscreteGPU: return "DiscreteGPU";
        case WGPUAdapterType_IntegratedGPU: return "IntegratedGPU";
        case WGPUAdapterType_CPU: return "CPU";
        case WGPUAdapterType_Unknown: return "Unknown";
        default: return "Other";
    }
}

static int run_compute_smoke(uint64_t dev) {
    enum { N = 16 };
    const uint64_t buf_bytes = (uint64_t)(N * sizeof(uint32_t));
    uint32_t input[N];
    for (uint32_t i = 0; i < N; ++i) {
        input[i] = i + 1u;
    }

    uint64_t storage_buf = bgn_create_buffer(
        dev, buf_bytes,
        (uint64_t)(WGPUBufferUsage_Storage | WGPUBufferUsage_CopySrc | WGPUBufferUsage_CopyDst));
    uint64_t readback_buf = bgn_create_buffer(
        dev, buf_bytes,
        (uint64_t)(WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst));
    if (!storage_buf || !readback_buf) {
        fprintf(stderr, "FAIL: failed to allocate compute buffers\n");
        if (storage_buf) bgn_destroy_buffer(dev, storage_buf);
        if (readback_buf) bgn_destroy_buffer(dev, readback_buf);
        return 1;
    }

    bgn_write_buffer(dev, storage_buf, 0, (const uint8_t *)input, (size_t)buf_bytes);

    static const char wgsl[] =
        "@group(0) @binding(0) var<storage, read_write> data: array<u32>;\n"
        "@compute @workgroup_size(16)\n"
        "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {\n"
        "    let i = gid.x;\n"
        "    if (i < 16u) {\n"
        "        data[i] = data[i] * 3u + 1u;\n"
        "    }\n"
        "}\n";

    uint32_t bgl_entry[6] = { 0u, 4u, 2u, 0u, 0u, 0u }; /* binding=0, vis=Compute(4), StorageRW(2) */
    uint64_t bgl = bgn_create_bind_group_layout(dev, (const uint8_t *)bgl_entry, sizeof(bgl_entry));
    uint64_t shader = bgn_compile_shader(dev, (const uint8_t *)wgsl, sizeof(wgsl) - 1);
    uint64_t pipe = (shader && bgl) ? bgn_create_compute_pipeline(dev, shader, (const uint8_t *)"main", 4, (const uint8_t *)&bgl, sizeof(bgl)) : 0;
    if (!bgl || !shader || !pipe) {
        fprintf(stderr, "FAIL: compute shader or pipeline creation failed\n");
        if (pipe) bgn_destroy_compute_pipeline(dev, pipe);
        if (shader) bgn_destroy_shader(dev, shader);
        if (bgl) bgn_destroy_bind_group_layout(dev, bgl);
        bgn_destroy_buffer(dev, readback_buf);
        bgn_destroy_buffer(dev, storage_buf);
        return 1;
    }

    uint64_t bgb = bgn_bg_begin(dev, bgl);
    bgn_bg_bind_buffer(dev, bgb, 0, storage_buf, 0, buf_bytes);
    uint64_t bg = bgn_bg_build(dev, bgb);

    uint64_t enc = bgn_begin_encoder(dev);
    uint64_t pass = bgn_begin_compute(dev, enc);
    bgn_set_compute_pipeline(dev, pass, pipe);
    bgn_set_compute_bind_group(dev, pass, 0, bg);
    bgn_dispatch(dev, pass, 1, 1, 1);
    enc = bgn_end_compute(dev, pass);
    bgn_copy_buffer(dev, enc, storage_buf, 0, readback_buf, 0, buf_bytes);
    uint64_t cmd = bgn_finish_encoder(dev, enc);

    uint64_t fence = bgn_submit(dev, cmd);
    int fence_signaled = 0;
    if (fence) {
        struct timespec start_ts, now_ts;
        clock_gettime(CLOCK_MONOTONIC, &start_ts);
        struct timespec sleep_ts = { 0, 1000000L }; /* 1 ms */
        for (;;) {
            if (bgn_poll_fence(dev, fence)) {
                fence_signaled = 1;
                break;
            }
            clock_gettime(CLOCK_MONOTONIC, &now_ts);
            int64_t elapsed_ms = (int64_t)(now_ts.tv_sec - start_ts.tv_sec) * 1000 +
                                 (int64_t)(now_ts.tv_nsec - start_ts.tv_nsec) / 1000000;
            if (elapsed_ms >= 5000) break;
            nanosleep(&sleep_ts, NULL);
        }
    }
    uint32_t output[N];
    memset(output, 0, sizeof(output));
    uint64_t rb = bgn_request_readback(dev, readback_buf, 0, buf_bytes);
    uint64_t copied = rb ? bgn_poll_readback(dev, rb, (uint8_t *)output, sizeof(output)) : 0;
    uint32_t errors = bgn_error_count(dev);

    int rc = 0;
    if (!fence || !fence_signaled || copied != buf_bytes || errors != 0) {
        fprintf(stderr, "FAIL: submit=%llu signaled=%d copied=%llu/%llu error_count=%u\n",
                (unsigned long long)fence, fence_signaled, (unsigned long long)copied, (unsigned long long)buf_bytes, errors);
        rc = 1;
    } else {
        for (uint32_t i = 0; i < N; ++i) {
            uint32_t expected = (i + 1u) * 3u + 1u;
            if (output[i] != expected) {
                fprintf(stderr, "FAIL: compute output[%u]=%u expected=%u\n", i, output[i], expected);
                rc = 1;
                break;
            }
        }
    }

    bgn_bg_destroy(dev, bg);
    bgn_destroy_compute_pipeline(dev, pipe);
    bgn_destroy_bind_group_layout(dev, bgl);
    bgn_destroy_shader(dev, shader);
    bgn_destroy_buffer(dev, readback_buf);
    bgn_destroy_buffer(dev, storage_buf);
    return rc;
}

static void usage(const char *argv0) {
    fprintf(stderr, "Usage: %s [--lavapipe | --hardware]\n", argv0);
}

int main(int argc, char **argv) {
    int want_lavapipe = 0;
    int want_hardware = 0;

    if (argc != 2) {
        usage(argv[0]);
        return 2;
    }
    if (strcmp(argv[1], "--lavapipe") == 0) {
        want_lavapipe = 1;
    } else if (strcmp(argv[1], "--hardware") == 0) {
        want_hardware = 1;
    } else {
        usage(argv[0]);
        return 2;
    }

    const char *mode_label = want_lavapipe ? "lavapipe" : "hardware";
    uint64_t dev = want_hardware ? bgn_init_hardware() : bgn_init(1u);
    if (!dev) {
        fprintf(stderr, "FAIL: device init for mode=%s returned 0\n", mode_label);
        return 1;
    }

    WGPUBackendType bt = (WGPUBackendType)bgn_backend_type(dev);
    WGPUAdapterType at = (WGPUAdapterType)bgn_adapter_type(dev);
    uint32_t vendor_id = bgn_adapter_vendor_id(dev);
    uint32_t device_id = bgn_adapter_device_id(dev);

    char device_str[128];
    memset(device_str, 0, sizeof(device_str));
    uint64_t name_len = bgn_adapter_name(dev, (uint8_t *)device_str, sizeof(device_str) - 1);
    if (name_len == 0) {
        snprintf(device_str, sizeof(device_str), "(none)");
    }

    printf("mode=%s backend=%s adapter_type=%s vendor_id=0x%04x device_id=0x%04x device=%s\n",
           mode_label,
           backend_name(bt),
           adapter_type_name(at),
           vendor_id,
           device_id,
           device_str);

    if (want_lavapipe && at != WGPUAdapterType_CPU) {
        fprintf(stderr, "FAIL: --lavapipe expected CPU adapter, got %s (%s)\n",
                adapter_type_name(at), device_str);
        bgn_shutdown(dev);
        return 1;
    }

    if (want_hardware) {
        if (at != WGPUAdapterType_DiscreteGPU && at != WGPUAdapterType_IntegratedGPU) {
            fprintf(stderr, "FAIL: --hardware expected DiscreteGPU or IntegratedGPU, got %s (%s)\n",
                    adapter_type_name(at), device_str);
            bgn_shutdown(dev);
            return 1;
        }
        if (bt != WGPUBackendType_Vulkan && bt != WGPUBackendType_Metal && bt != WGPUBackendType_D3D12) {
            fprintf(stderr, "FAIL: --hardware expected Vulkan, Metal, or D3D12 backend, got %s (%s)\n",
                    backend_name(bt), device_str);
            bgn_shutdown(dev);
            return 1;
        }
    }

    int rc = run_compute_smoke(dev);
    bgn_shutdown(dev);
    if (rc != 0) {
        return 1;
    }

    printf("PASS: mode=%s compute=ok errors=0\n", mode_label);
    return 0;
}
