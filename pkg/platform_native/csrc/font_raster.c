#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#if defined(__has_include)
#if __has_include(<ft2build.h>)
#include <ft2build.h>
#include FT_FREETYPE_H
#define BPN_HAVE_FREETYPE 1
#endif
#endif
#elif defined(__linux__) || defined(__APPLE__)
#include <dlfcn.h>
#include <ft2build.h>
#include FT_FREETYPE_H
#define BPN_HAVE_FREETYPE 1
#endif

enum {
    BPN_FONT_COLS = 16,
    BPN_FONT_ROWS = 6,
    BPN_FONT_SLOTS = 96,
    BPN_FONT_CELL_W = 72,
    BPN_FONT_CELL_H = 72,
    BPN_FONT_ORIGIN_X = 12,
    BPN_FONT_BASELINE_Y = 52
};

typedef struct BpnFont {
    uint8_t *rgba;
    uint32_t width;
    uint32_t height;
    uint32_t cell_w;
    uint32_t cell_h;
    uint32_t cols;
    uint32_t rows;
    uint32_t pixel_size;
    float baseline_ratio;
    float origin_x_ratio;
    float advances[BPN_FONT_SLOTS];
    float bearing_x[BPN_FONT_SLOTS];
    float kerning_px[BPN_FONT_SLOTS][BPN_FONT_SLOTS];
} BpnFont;

static float bpn_sqrtf(float x) {
    if (x <= 0.0f) return 0.0f;
    float r = x;
    if (r < 1.0f) r = 1.0f;
    for (int i = 0; i < 8; ++i) {
        r = 0.5f * (r + x / r);
    }
    return r;
}

static uint8_t bpn_clamp_u8(float v) {
    if (v <= 0.0f) return 0u;
    if (v >= 255.0f) return 255u;
    return (uint8_t)(v + 0.5f);
}

static int bpn_cp_to_slot(uint32_t cp) {
    if (cp >= 32u && cp <= 126u) return (int)(cp - 32u);
    if (cp == 0x00B7u) return 95;
    return -1;
}

#ifdef BPN_HAVE_FREETYPE
typedef FT_Error (*FtInitFn)(FT_Library *);
typedef FT_Error (*FtNewFaceFn)(FT_Library, const char *, FT_Long, FT_Face *);
typedef FT_Error (*FtSetPixelSizesFn)(FT_Face, FT_UInt, FT_UInt);
typedef FT_Error (*FtLoadCharFn)(FT_Face, FT_ULong, FT_Int32);
typedef FT_UInt (*FtGetCharIndexFn)(FT_Face, FT_ULong);
typedef FT_Error (*FtGetKerningFn)(FT_Face, FT_UInt, FT_UInt, FT_UInt, FT_Vector *);
typedef FT_Error (*FtDoneFaceFn)(FT_Face);
typedef FT_Error (*FtDoneFreeTypeFn)(FT_Library);

static FtInitFn g_ft_init = NULL;
static FtNewFaceFn g_ft_new_face = NULL;
static FtSetPixelSizesFn g_ft_set_pixel_sizes = NULL;
static FtLoadCharFn g_ft_load_char = NULL;
static FtGetCharIndexFn g_ft_get_char_index = NULL;
static FtGetKerningFn g_ft_get_kerning = NULL;
static FtDoneFaceFn g_ft_done_face = NULL;
static FtDoneFreeTypeFn g_ft_done_freetype = NULL;
static int g_ft_probed = 0;

static void ensure_ft_loaded(void) {
    if (g_ft_probed) return;
    g_ft_probed = 1;
#ifdef _WIN32
    HMODULE h = LoadLibraryA("freetype.dll");
    if (!h) h = LoadLibraryA("libfreetype-6.dll");
    if (!h) return;
    g_ft_init = (FtInitFn)(void *)GetProcAddress(h, "FT_Init_FreeType");
    g_ft_new_face = (FtNewFaceFn)(void *)GetProcAddress(h, "FT_New_Face");
    g_ft_set_pixel_sizes = (FtSetPixelSizesFn)(void *)GetProcAddress(h, "FT_Set_Pixel_Sizes");
    g_ft_load_char = (FtLoadCharFn)(void *)GetProcAddress(h, "FT_Load_Char");
    g_ft_get_char_index = (FtGetCharIndexFn)(void *)GetProcAddress(h, "FT_Get_Char_Index");
    g_ft_get_kerning = (FtGetKerningFn)(void *)GetProcAddress(h, "FT_Get_Kerning");
    g_ft_done_face = (FtDoneFaceFn)(void *)GetProcAddress(h, "FT_Done_Face");
    g_ft_done_freetype = (FtDoneFreeTypeFn)(void *)GetProcAddress(h, "FT_Done_FreeType");
#else
#ifdef __APPLE__
    void *h = dlopen("libfreetype.6.dylib", RTLD_LAZY);
    if (!h) h = dlopen("libfreetype.dylib", RTLD_LAZY);
    if (!h) h = dlopen("/opt/homebrew/opt/freetype/lib/libfreetype.dylib", RTLD_LAZY);
    if (!h) h = dlopen("/usr/local/opt/freetype/lib/libfreetype.dylib", RTLD_LAZY);
#else
    void *h = dlopen("libfreetype.so.6", RTLD_LAZY);
    if (!h) h = dlopen("libfreetype.so", RTLD_LAZY);
#endif
    if (!h) return;
    g_ft_init = (FtInitFn)dlsym(h, "FT_Init_FreeType");
    g_ft_new_face = (FtNewFaceFn)dlsym(h, "FT_New_Face");
    g_ft_set_pixel_sizes = (FtSetPixelSizesFn)dlsym(h, "FT_Set_Pixel_Sizes");
    g_ft_load_char = (FtLoadCharFn)dlsym(h, "FT_Load_Char");
    g_ft_get_char_index = (FtGetCharIndexFn)dlsym(h, "FT_Get_Char_Index");
    g_ft_get_kerning = (FtGetKerningFn)dlsym(h, "FT_Get_Kerning");
    g_ft_done_face = (FtDoneFaceFn)dlsym(h, "FT_Done_Face");
    g_ft_done_freetype = (FtDoneFreeTypeFn)dlsym(h, "FT_Done_FreeType");
#endif
}

static void bpn_fill_kerning(FT_Face face, BpnFont *font) {
    if (!FT_HAS_KERNING(face) || !g_ft_get_char_index || !g_ft_get_kerning) return;
    FT_UInt gidx[BPN_FONT_SLOTS];
    for (uint32_t s = 0u; s < BPN_FONT_SLOTS; ++s) {
        FT_ULong cp = (s < 95u) ? (FT_ULong)(32u + s) : (FT_ULong)0x00B7u;
        gidx[s] = g_ft_get_char_index(face, cp);
    }
    for (uint32_t l = 0u; l < BPN_FONT_SLOTS; ++l) {
        if (gidx[l] == 0u) continue;
        for (uint32_t r = 0u; r < BPN_FONT_SLOTS; ++r) {
            if (gidx[r] == 0u) continue;
            FT_Vector delta;
            delta.x = 0;
            delta.y = 0;
            if (g_ft_get_kerning(face, gidx[l], gidx[r], FT_KERNING_DEFAULT, &delta) == 0) {
                font->kerning_px[l][r] = (float)delta.x / 64.0f;
            }
        }
    }
}

static uint64_t bpn_font_load_internal(const uint8_t *path_bytes, size_t path_len, uint32_t pixel_size, uint32_t param, int sdf_mode) {
    if (!path_bytes || path_len == 0u || path_len > 4095u) return 0u;
    ensure_ft_loaded();
    if (!g_ft_init || !g_ft_new_face || !g_ft_set_pixel_sizes || !g_ft_load_char || !g_ft_done_face || !g_ft_done_freetype) {
        return 0u;
    }

    char path_buf[4096];
    memcpy(path_buf, path_bytes, path_len);
    path_buf[path_len] = '\0';

    if (pixel_size < 12u) pixel_size = 12u;
    if (pixel_size > 54u) pixel_size = 54u;

    uint32_t outline_px = param;
    uint32_t spread_px = param;
    if (!sdf_mode) {
        if (outline_px > 7u) outline_px = 7u;
    } else {
        if (spread_px < 2u) spread_px = 8u;
        if (spread_px > 16u) spread_px = 16u;
    }

    FT_Library lib = NULL;
    if (g_ft_init(&lib) != 0 || !lib) return 0u;

    FT_Face face = NULL;
    if (g_ft_new_face(lib, path_buf, 0, &face) != 0 || !face) {
        g_ft_done_freetype(lib);
        return 0u;
    }

    if (g_ft_set_pixel_sizes(face, 0u, (FT_UInt)pixel_size) != 0) {
        g_ft_done_face(face);
        g_ft_done_freetype(lib);
        return 0u;
    }

    uint32_t atlas_w = (uint32_t)(BPN_FONT_COLS * BPN_FONT_CELL_W);
    uint32_t atlas_h = (uint32_t)(BPN_FONT_ROWS * BPN_FONT_CELL_H);
    size_t total_bytes = (size_t)atlas_w * (size_t)atlas_h * 4u;
    uint8_t *rgba = (uint8_t *)calloc(1u, total_bytes);
    if (!rgba) {
        g_ft_done_face(face);
        g_ft_done_freetype(lib);
        return 0u;
    }

    BpnFont *font = (BpnFont *)calloc(1u, sizeof(BpnFont));
    if (!font) {
        free(rgba);
        g_ft_done_face(face);
        g_ft_done_freetype(lib);
        return 0u;
    }

    font->rgba = rgba;
    font->width = atlas_w;
    font->height = atlas_h;
    font->cell_w = BPN_FONT_CELL_W;
    font->cell_h = BPN_FONT_CELL_H;
    font->cols = BPN_FONT_COLS;
    font->rows = BPN_FONT_ROWS;
    font->pixel_size = pixel_size;
    font->baseline_ratio = (float)BPN_FONT_BASELINE_Y / (float)BPN_FONT_CELL_H;
    font->origin_x_ratio = (float)BPN_FONT_ORIGIN_X / (float)BPN_FONT_CELL_W;

    bpn_fill_kerning(face, font);

    float fg[BPN_FONT_CELL_H][BPN_FONT_CELL_W];
    float inv_px = 1.0f / (float)pixel_size;
    int rad_i = (int)outline_px + 1;
    float rad_f = (float)outline_px;

    for (uint32_t slot = 0u; slot < BPN_FONT_SLOTS; ++slot) {
        FT_ULong cp = (slot < 95u) ? (FT_ULong)(32u + slot) : (FT_ULong)0x00B7u;
        memset(fg, 0, sizeof(fg));
        font->advances[slot] = 0.50f;
        font->bearing_x[slot] = 0.0f;

        if (g_ft_load_char(face, cp, FT_LOAD_RENDER) == 0) {
            FT_GlyphSlot g = face->glyph;
            font->advances[slot] = ((float)g->advance.x / 64.0f) * inv_px;

            int desired_gx = BPN_FONT_ORIGIN_X + g->bitmap_left;
            int gx = desired_gx;
            int gy = BPN_FONT_BASELINE_Y - g->bitmap_top;
            int bw = (int)g->bitmap.width;
            int bh = (int)g->bitmap.rows;
            int pitch = g->bitmap.pitch;
            int abs_pitch = pitch >= 0 ? pitch : -pitch;
            unsigned char pmode = g->bitmap.pixel_mode;

            /* Bake bitmap_left into the cell position so bearing_x stays 0.0 for normal glyphs;
             * only export a residual bearing_x if clamping was needed to avoid clipping overhangs. */
            if (bw > 0) {
                int max_gx = BPN_FONT_CELL_W - 2 - bw;
                if (max_gx < 2) max_gx = 2;
                if (gx > max_gx) gx = max_gx;
                if (gx < 2) gx = 2;
                font->bearing_x[slot] = (float)(desired_gx - gx) * inv_px;
            } else {
                font->bearing_x[slot] = 0.0f;
            }

            if (g->bitmap.buffer && bw > 0 && bh > 0 && abs_pitch > 0) {
                for (int by = 0; by < bh; ++by) {
                    int dy = gy + by;
                    if (dy < 2 || dy >= BPN_FONT_CELL_H - 2) continue;
                    const uint8_t *row_ptr = (pitch >= 0)
                        ? (g->bitmap.buffer + (size_t)by * (size_t)abs_pitch)
                        : (g->bitmap.buffer + (size_t)(bh - 1 - by) * (size_t)abs_pitch);
                    for (int bx = 0; bx < bw; ++bx) {
                        int dx = gx + bx;
                        if (dx < 2 || dx >= BPN_FONT_CELL_W - 2) continue;
                        float cov = 0.0f;
                        if (pmode == FT_PIXEL_MODE_GRAY) {
                            if (bx < abs_pitch) {
                                float denom = (g->bitmap.num_grays > 1) ? (float)(g->bitmap.num_grays - 1) : 255.0f;
                                cov = (float)row_ptr[bx] / denom;
                            }
                        } else if (pmode == FT_PIXEL_MODE_MONO) {
                            int byte_idx = bx >> 3;
                            if (byte_idx < abs_pitch) {
                                cov = (row_ptr[byte_idx] & (uint8_t)(0x80u >> (bx & 7))) ? 1.0f : 0.0f;
                            }
                        } else if (pmode == FT_PIXEL_MODE_GRAY2) {
                            int byte_idx = bx >> 2;
                            if (byte_idx < abs_pitch) {
                                uint8_t shift = (uint8_t)(6 - 2 * (bx & 3));
                                cov = (float)((row_ptr[byte_idx] >> shift) & 3u) / 3.0f;
                            }
                        } else if (pmode == FT_PIXEL_MODE_GRAY4) {
                            int byte_idx = bx >> 1;
                            if (byte_idx < abs_pitch) {
                                uint8_t shift = (uint8_t)(4 - 4 * (bx & 1));
                                cov = (float)((row_ptr[byte_idx] >> shift) & 0xFu) / 15.0f;
                            }
                        } else if (pmode == FT_PIXEL_MODE_BGRA) {
                            int byte_idx = bx * 4 + 3;
                            if (byte_idx < abs_pitch) {
                                cov = (float)row_ptr[byte_idx] / 255.0f;
                            }
                        }
                        fg[dy][dx] = cov;
                    }
                }
            }
        }

        uint32_t cell_x0 = (slot % BPN_FONT_COLS) * BPN_FONT_CELL_W;
        uint32_t cell_y0 = (slot / BPN_FONT_COLS) * BPN_FONT_CELL_H;

        if (sdf_mode) {
            int sp = (int)spread_px;
            float inv_2sp = 1.0f / (2.0f * (float)spread_px);
            for (int y = 0; y < BPN_FONT_CELL_H; ++y) {
                uint8_t *dst_row = rgba + ((size_t)(cell_y0 + (uint32_t)y) * (size_t)atlas_w + (size_t)cell_x0) * 4u;
                for (int x = 0; x < BPN_FONT_CELL_W; ++x) {
                    float fa = fg[y][x];
                    int inside = fa >= 0.5f ? 1 : 0;
                    int min_d2 = sp * sp;
                    int y_min = y - sp; if (y_min < 0) y_min = 0;
                    int y_max = y + sp; if (y_max >= BPN_FONT_CELL_H) y_max = BPN_FONT_CELL_H - 1;
                    int x_min = x - sp; if (x_min < 0) x_min = 0;
                    int x_max = x + sp; if (x_max >= BPN_FONT_CELL_W) x_max = BPN_FONT_CELL_W - 1;
                    for (int sy = y_min; sy <= y_max; ++sy) {
                        int ddy = y - sy;
                        int ddy2 = ddy * ddy;
                        if (ddy2 >= min_d2) continue;
                        for (int sx = x_min; sx <= x_max; ++sx) {
                            int s_in = fg[sy][sx] >= 0.5f ? 1 : 0;
                            if (s_in != inside) {
                                int ddx = x - sx;
                                int d2 = ddx * ddx + ddy2;
                                if (d2 < min_d2) min_d2 = d2;
                            }
                        }
                    }
                    float dist = bpn_sqrtf((float)min_d2);
                    float signed_d = inside ? dist : -dist;
                    if (min_d2 <= 1) {
                        signed_d = (fa - 0.5f);
                    }
                    float norm = 0.5f + signed_d * inv_2sp;
                    dst_row[x * 4 + 0] = 255u;
                    dst_row[x * 4 + 1] = 255u;
                    dst_row[x * 4 + 2] = 255u;
                    dst_row[x * 4 + 3] = bpn_clamp_u8(norm * 255.0f);
                }
            }
            continue;
        }

        for (int y = 0; y < BPN_FONT_CELL_H; ++y) {
            uint8_t *dst_row = rgba + ((size_t)(cell_y0 + (uint32_t)y) * (size_t)atlas_w + (size_t)cell_x0) * 4u;
            for (int x = 0; x < BPN_FONT_CELL_W; ++x) {
                float fa = fg[y][x];
                if (outline_px == 0u) {
                    dst_row[x * 4 + 0] = 255u;
                    dst_row[x * 4 + 1] = 255u;
                    dst_row[x * 4 + 2] = 255u;
                    dst_row[x * 4 + 3] = bpn_clamp_u8(fa * 255.0f);
                } else {
                    float bg_a = 0.0f;
                    int y_min = y - rad_i - 2;
                    int y_max = y + rad_i;
                    if (y_min < 1) y_min = 1;
                    if (y_max >= BPN_FONT_CELL_H - 1) y_max = BPN_FONT_CELL_H - 2;
                    int x_min = x - rad_i;
                    int x_max = x + rad_i;
                    if (x_min < 1) x_min = 1;
                    if (x_max >= BPN_FONT_CELL_W - 1) x_max = BPN_FONT_CELL_W - 2;

                    for (int sy = y_min; sy <= y_max; ++sy) {
                        int ddy = y - sy;
                        int sdy = ddy - 2;
                        for (int sx = x_min; sx <= x_max; ++sx) {
                            float s = fg[sy][sx];
                            if (s <= 0.001f) continue;
                            int ddx = x - sx;
                            float dist = bpn_sqrtf((float)(ddx * ddx + ddy * ddy));
                            if (dist < rad_f + 0.75f) {
                                float w = (dist <= rad_f - 0.45f) ? 1.0f : (rad_f + 0.75f - dist) / 1.20f;
                                float cov = s * w;
                                if (cov > bg_a) bg_a = cov;
                            }
                            float sdist = bpn_sqrtf((float)(ddx * ddx + sdy * sdy));
                            if (sdist < rad_f + 0.75f) {
                                float sw = (sdist <= rad_f - 0.45f) ? 1.0f : (rad_f + 0.75f - sdist) / 1.20f;
                                float scov = s * sw * 0.76f;
                                if (scov > bg_a) bg_a = scov;
                            }
                        }
                    }

                    float inv_fa = 1.0f - fa;
                    float final_a = fa + bg_a * inv_fa;
                    float r = 9.0f, g = 10.0f, b = 21.0f;
                    if (final_a > 0.0005f) {
                        float bg_term = bg_a * inv_fa;
                        r = (255.0f * fa + 9.0f * bg_term) / final_a;
                        g = (255.0f * fa + 10.0f * bg_term) / final_a;
                        b = (255.0f * fa + 21.0f * bg_term) / final_a;
                    }
                    dst_row[x * 4 + 0] = bpn_clamp_u8(r);
                    dst_row[x * 4 + 1] = bpn_clamp_u8(g);
                    dst_row[x * 4 + 2] = bpn_clamp_u8(b);
                    dst_row[x * 4 + 3] = bpn_clamp_u8(final_a * 255.0f);
                }
            }
        }
    }

    g_ft_done_face(face);
    g_ft_done_freetype(lib);
    return (uint64_t)(uintptr_t)font;
}
#endif

uint64_t bpn_font_load(const uint8_t *path_bytes, size_t path_len, uint32_t pixel_size, uint32_t outline_px) {
#ifdef BPN_HAVE_FREETYPE
    return bpn_font_load_internal(path_bytes, path_len, pixel_size, outline_px, 0);
#else
    (void)path_bytes; (void)path_len; (void)pixel_size; (void)outline_px;
    return 0u;
#endif
}

uint64_t bpn_font_raster_sdf(const uint8_t *path_bytes, size_t path_len, uint32_t pixel_size, uint32_t spread_px) {
#ifdef BPN_HAVE_FREETYPE
    return bpn_font_load_internal(path_bytes, path_len, pixel_size, spread_px, 1);
#else
    (void)path_bytes; (void)path_len; (void)pixel_size; (void)spread_px;
    return 0u;
#endif
}

float bpn_font_kerning_px(uint64_t h, uint32_t left_cp, uint32_t right_cp) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    if (!f) return 0.0f;
    int sl = bpn_cp_to_slot(left_cp);
    int sr = bpn_cp_to_slot(right_cp);
    if (sl < 0 || sr < 0) return 0.0f;
    return f->kerning_px[sl][sr];
}

uint32_t bpn_font_width(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->width : 0u;
}

uint32_t bpn_font_height(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->height : 0u;
}

uint32_t bpn_font_cell_w(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->cell_w : 0u;
}

uint32_t bpn_font_cell_h(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->cell_h : 0u;
}

uint32_t bpn_font_cols(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->cols : 0u;
}

uint32_t bpn_font_rows(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->rows : 0u;
}

uint32_t bpn_font_pixel_size(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->pixel_size : 0u;
}

float bpn_font_baseline_ratio(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->baseline_ratio : 0.75f;
}

float bpn_font_origin_x_ratio(uint64_t h) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    return f ? f->origin_x_ratio : 0.0f;
}

float bpn_font_advance(uint64_t h, uint32_t slot) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    if (!f || slot >= BPN_FONT_SLOTS) return 0.55f;
    return f->advances[slot];
}

float bpn_font_bearing_x(uint64_t h, uint32_t slot) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    if (!f || slot >= BPN_FONT_SLOTS) return 0.0f;
    return f->bearing_x[slot];
}

uint64_t bpn_font_copy_and_free(uint64_t h, uint8_t *dst, size_t dst_len) {
    BpnFont *f = (BpnFont *)(uintptr_t)h;
    if (!f) return 0u;
    size_t total = (size_t)f->width * (size_t)f->height * 4u;
    size_t n = total < dst_len ? total : dst_len;
    if (dst && f->rgba && n > 0u) {
        memcpy(dst, f->rgba, n);
    } else {
        n = 0u;
    }
    free(f->rgba);
    free(f);
    return (uint64_t)n;
}
