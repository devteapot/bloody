#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#if defined(__has_include)
#if __has_include(<png.h>)
#include <png.h>
#define BPN_HAS_LIBPNG 1
#endif
#elif !defined(_WIN32)
#include <png.h>
#define BPN_HAS_LIBPNG 1
#endif

#if defined(__linux__) || defined(__APPLE__)
#include <dlfcn.h>
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif

#define BPN_MAX_IMAGE_PIXELS 67108864ULL /* 64M pixels (256 MiB RGBA8) */
#define BPN_MAX_PNG_DIM 16384u

typedef struct BpnImage {
    uint8_t *rgba;
    uint32_t width;
    uint32_t height;
    int from_webp;
} BpnImage;

#ifdef BPN_HAS_LIBPNG
typedef struct PngMemReader {
    const uint8_t *data;
    size_t len;
    size_t pos;
} PngMemReader;

static void png_mem_read_cb(png_structp png_ptr, png_bytep out, size_t count) {
    PngMemReader *r = (PngMemReader *)png_get_io_ptr(png_ptr);
    if (!r || r->pos > r->len || count > r->len - r->pos) {
        png_error(png_ptr, "unexpected EOF in PNG memory buffer");
        return;
    }
    memcpy(out, r->data + r->pos, count);
    r->pos += count;
}

static uint64_t decode_png(const uint8_t *bytes, size_t len) {
    if (len < 8 || png_sig_cmp(bytes, 0, 8) != 0) return 0;
    png_structp png = png_create_read_struct(PNG_LIBPNG_VER_STRING, NULL, NULL, NULL);
    if (!png) return 0;
    png_infop info = png_create_info_struct(png);
    if (!info) {
        png_destroy_read_struct(&png, NULL, NULL);
        return 0;
    }
    uint8_t * volatile rgba = NULL;
    png_bytep * volatile rows = NULL;
    if (setjmp(png_jmpbuf(png))) {
        free(rows);
        free(rgba);
        png_destroy_read_struct(&png, &info, NULL);
        return 0;
    }

    PngMemReader reader = { bytes, len, 0 };
    png_set_read_fn(png, &reader, png_mem_read_cb);
    png_set_user_limits(png, BPN_MAX_PNG_DIM, BPN_MAX_PNG_DIM);
    png_read_info(png, info);

    png_uint_32 w = png_get_image_width(png, info);
    png_uint_32 h = png_get_image_height(png, info);
    png_byte color_type = png_get_color_type(png, info);
    png_byte bit_depth = png_get_bit_depth(png, info);

    if (w == 0u || h == 0u ||
        (uint64_t)w * (uint64_t)h > BPN_MAX_IMAGE_PIXELS ||
        (size_t)w > (SIZE_MAX / 4u) / (size_t)h) {
        png_destroy_read_struct(&png, &info, NULL);
        return 0;
    }

    if (bit_depth == 16) png_set_strip_16(png);
    if (color_type == PNG_COLOR_TYPE_PALETTE) png_set_palette_to_rgb(png);
    if (color_type == PNG_COLOR_TYPE_GRAY && bit_depth < 8) png_set_expand_gray_1_2_4_to_8(png);
    if (png_get_valid(png, info, PNG_INFO_tRNS)) png_set_tRNS_to_alpha(png);
    if (color_type == PNG_COLOR_TYPE_RGB || color_type == PNG_COLOR_TYPE_GRAY || color_type == PNG_COLOR_TYPE_PALETTE)
        png_set_filler(png, 0xFF, PNG_FILLER_AFTER);
    if (color_type == PNG_COLOR_TYPE_GRAY || color_type == PNG_COLOR_TYPE_GRAY_ALPHA)
        png_set_gray_to_rgb(png);

    png_read_update_info(png, info);

    rgba = (uint8_t *)malloc((size_t)w * (size_t)h * 4u);
    rows = (png_bytep *)malloc((size_t)h * sizeof(png_bytep));
    if (!rgba || !rows) {
        free(rows);
        free(rgba);
        png_destroy_read_struct(&png, &info, NULL);
        return 0;
    }
    for (png_uint_32 y = 0; y < h; ++y) {
        rows[y] = rgba + (size_t)y * (size_t)w * 4u;
    }
    png_read_image(png, rows);
    free(rows);
    rows = NULL;
    png_destroy_read_struct(&png, &info, NULL);

    BpnImage *img = (BpnImage *)calloc(1, sizeof(BpnImage));
    if (!img) {
        free(rgba);
        return 0;
    }
    img->rgba = rgba;
    img->width = (uint32_t)w;
    img->height = (uint32_t)h;
    img->from_webp = 0;
    return (uint64_t)(uintptr_t)img;
}
#else
static uint64_t decode_png(const uint8_t *bytes, size_t len) {
    (void)bytes; (void)len;
    return 0;
}
#endif

typedef int (*WebPGetInfoFn)(const uint8_t *, size_t, int *, int *);
typedef uint8_t *(*WebPDecodeRGBAFn)(const uint8_t *, size_t, int *, int *);
typedef void (*WebPFreeFn)(void *);

static WebPGetInfoFn g_webp_get_info = NULL;
static WebPDecodeRGBAFn g_webp_decode = NULL;
static WebPFreeFn g_webp_free = NULL;
static int g_webp_probed = 0;

static void ensure_webp_loaded(void) {
    if (g_webp_probed) return;
    g_webp_probed = 1;
#if defined(__linux__) || defined(__APPLE__)
#ifdef __APPLE__
    void *h = dlopen("libwebp.7.dylib", RTLD_LAZY);
    if (!h) h = dlopen("libwebp.dylib", RTLD_LAZY);
    if (!h) h = dlopen("/opt/homebrew/opt/webp/lib/libwebp.dylib", RTLD_LAZY);
    if (!h) h = dlopen("/usr/local/opt/webp/lib/libwebp.dylib", RTLD_LAZY);
#else
    void *h = dlopen("libwebp.so.7", RTLD_LAZY);
    if (!h) h = dlopen("libwebp.so", RTLD_LAZY);
#endif
    if (h) {
        g_webp_get_info = (WebPGetInfoFn)dlsym(h, "WebPGetInfo");
        g_webp_decode = (WebPDecodeRGBAFn)dlsym(h, "WebPDecodeRGBA");
        g_webp_free = (WebPFreeFn)dlsym(h, "WebPFree");
    }
#elif defined(_WIN32)
    HMODULE h = LoadLibraryA("libwebp.dll");
    if (!h) h = LoadLibraryA("webp.dll");
    if (h) {
        g_webp_get_info = (WebPGetInfoFn)(void *)GetProcAddress(h, "WebPGetInfo");
        g_webp_decode = (WebPDecodeRGBAFn)(void *)GetProcAddress(h, "WebPDecodeRGBA");
        g_webp_free = (WebPFreeFn)(void *)GetProcAddress(h, "WebPFree");
    }
#endif
}

static uint64_t decode_webp(const uint8_t *bytes, size_t len) {
    if (len < 12) return 0;
    if (memcmp(bytes, "RIFF", 4) != 0 || memcmp(bytes + 8, "WEBP", 4) != 0) return 0;
    ensure_webp_loaded();
    if (!g_webp_decode || !g_webp_get_info) return 0;
    int info_w = 0, info_h = 0;
    if (!g_webp_get_info(bytes, len, &info_w, &info_h) ||
        info_w <= 0 || info_h <= 0 ||
        (uint64_t)info_w * (uint64_t)info_h > BPN_MAX_IMAGE_PIXELS) {
        return 0;
    }
    int w = 0, h = 0;
    uint8_t *rgba = g_webp_decode(bytes, len, &w, &h);
    if (!rgba || w <= 0 || h <= 0 || (uint64_t)w * (uint64_t)h > BPN_MAX_IMAGE_PIXELS) {
        if (rgba) {
            if (g_webp_free) g_webp_free(rgba);
            else free(rgba);
        }
        return 0;
    }
    BpnImage *img = (BpnImage *)calloc(1, sizeof(BpnImage));
    if (!img) {
        if (g_webp_free) g_webp_free(rgba);
        else free(rgba);
        return 0;
    }
    img->rgba = rgba;
    img->width = (uint32_t)w;
    img->height = (uint32_t)h;
    img->from_webp = 1;
    return (uint64_t)(uintptr_t)img;
}

uint64_t bpn_img_decode(const uint8_t *bytes, size_t len) {
    if (!bytes || len < 8) return 0;
    if (bytes[0] == 137 && bytes[1] == 'P' && bytes[2] == 'N' && bytes[3] == 'G') {
        return decode_png(bytes, len);
    }
    if (len >= 12 && bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F') {
        return decode_webp(bytes, len);
    }
    return 0;
}

uint32_t bpn_img_width(uint64_t img_h) {
    BpnImage *img = (BpnImage *)(uintptr_t)img_h;
    return img ? img->width : 0u;
}

uint32_t bpn_img_height(uint64_t img_h) {
    BpnImage *img = (BpnImage *)(uintptr_t)img_h;
    return img ? img->height : 0u;
}

uint64_t bpn_img_copy_and_free(uint64_t img_h, uint8_t *dst, size_t dst_len) {
    BpnImage *img = (BpnImage *)(uintptr_t)img_h;
    if (!img) return 0;
    size_t total = (size_t)img->width * (size_t)img->height * 4u;
    size_t n = total < dst_len ? total : dst_len;
    if (dst && img->rgba && n > 0) {
        memcpy(dst, img->rgba, n);
    } else {
        n = 0;
    }
    if (img->rgba) {
        if (img->from_webp && g_webp_free) g_webp_free(img->rgba);
        else free(img->rgba);
    }
    free(img);
    return (uint64_t)n;
}
