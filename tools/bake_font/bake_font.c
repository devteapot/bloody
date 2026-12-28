/*
 * bake_font.c - Deterministic offline FreeType SDF font baker for Bloody (BSDF v1).
 *
 * Build:
 *   cc -std=c11 -O2 -Wall -Wextra -Werror tools/bake_font/bake_font.c \
 *       $(pkg-config --cflags --libs freetype2) -lm -o target/bake_font
 *
 * Usage:
 *   bake_font --input <font.ttf|otf> [--size 28] [--spread 3] [--padding 1]
 *             [--width 0] [--height 0] [--charset-file file.txt]
 *             [--out atlas.bsdf] [--blood-out file.blood]
 */

#include <ctype.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_MODULE_H

#define BSDF_MAGIC_0 0x42u /* 'B' */
#define BSDF_MAGIC_1 0x53u /* 'S' */
#define BSDF_MAGIC_2 0x44u /* 'D' */
#define BSDF_MAGIC_3 0x46u /* 'F' */
#define BSDF_VERSION 1u
#define BSDF_MAX_ATLAS_DIM 8192u
#define BSDF_MAX_GLYPHS 65536u
#define BSDF_MAX_KERNINGS 1048576u
#define UNICODE_MAX_CP 0x10FFFFu
#define UNICODE_BITMAP_BYTES ((UNICODE_MAX_CP + 1u + 7u) / 8u)
#define MAX_KERNING_GLYPHS 2048u

#define ASCII_FIRST 32u
#define ASCII_LAST 126u

typedef struct {
    uint32_t codepoint;
    uint32_t glyph_index;
    uint32_t bmp_w;
    uint32_t bmp_h;
    int32_t bearing_x;
    int32_t bearing_y;
    float advance_px;
    uint8_t *pixels;
    uint32_t atlas_x;
    uint32_t atlas_y;
} BakedGlyph;

typedef struct {
    uint32_t left_cp;
    uint32_t right_cp;
    float kern_px;
} BakedKerning;

typedef struct {
    uint8_t *data;
    size_t len;
    size_t cap;
} ByteBuf;

static void cp_bitmap_set(uint8_t *bitmap, uint32_t cp) {
    if (cp <= UNICODE_MAX_CP) {
        bitmap[cp >> 3] |= (uint8_t)(1u << (cp & 7u));
    }
}

static int cp_bitmap_get(const uint8_t *bitmap, uint32_t cp) {
    if (cp > UNICODE_MAX_CP) return 0;
    return (bitmap[cp >> 3] & (uint8_t)(1u << (cp & 7u))) != 0u;
}

static size_t utf8_expected_len(uint8_t b0) {
    if (b0 < 0x80u) return 1u;
    if (b0 >= 0xC2u && b0 <= 0xDFu) return 2u;
    if (b0 >= 0xE0u && b0 <= 0xEFu) return 3u;
    if (b0 >= 0xF0u && b0 <= 0xF4u) return 4u;
    return 0u;
}

static int decode_utf8_char(const uint8_t *buf, size_t len, size_t *pos, uint32_t *out_cp) {
    size_t i = *pos;
    if (i >= len) return 0;
    uint8_t b0 = buf[i];

    if (b0 < 0x80u) {
        *out_cp = (uint32_t)b0;
        *pos = i + 1u;
        return 1;
    }
    if (b0 >= 0xC2u && b0 <= 0xDFu) {
        if (i + 1u >= len) return 0;
        uint8_t b1 = buf[i + 1u];
        if ((b1 & 0xC0u) != 0x80u) return 0;
        *out_cp = ((uint32_t)(b0 & 0x1Fu) << 6) | (uint32_t)(b1 & 0x3Fu);
        *pos = i + 2u;
        return 1;
    }
    if (b0 >= 0xE0u && b0 <= 0xEFu) {
        if (i + 2u >= len) return 0;
        uint8_t b1 = buf[i + 1u];
        uint8_t b2 = buf[i + 2u];
        if ((b1 & 0xC0u) != 0x80u || (b2 & 0xC0u) != 0x80u) return 0;
        if (b0 == 0xE0u && b1 < 0xA0u) return 0;
        if (b0 == 0xEDu && b1 >= 0xA0u) return 0;
        *out_cp = ((uint32_t)(b0 & 0x0Fu) << 12)
                | ((uint32_t)(b1 & 0x3Fu) << 6)
                | (uint32_t)(b2 & 0x3Fu);
        *pos = i + 3u;
        return 1;
    }
    if (b0 >= 0xF0u && b0 <= 0xF4u) {
        if (i + 3u >= len) return 0;
        uint8_t b1 = buf[i + 1u];
        uint8_t b2 = buf[i + 2u];
        uint8_t b3 = buf[i + 3u];
        if ((b1 & 0xC0u) != 0x80u || (b2 & 0xC0u) != 0x80u || (b3 & 0xC0u) != 0x80u) return 0;
        if (b0 == 0xF0u && b1 < 0x90u) return 0;
        if (b0 == 0xF4u && b1 >= 0x90u) return 0;
        *out_cp = ((uint32_t)(b0 & 0x07u) << 18)
                | ((uint32_t)(b1 & 0x3Fu) << 12)
                | ((uint32_t)(b2 & 0x3Fu) << 6)
                | (uint32_t)(b3 & 0x3Fu);
        *pos = i + 4u;
        return 1;
    }
    return 0;
}

static int buf_reserve(ByteBuf *b, size_t extra) {
    if (b->len + extra <= b->cap) return 1;
    size_t new_cap = b->cap ? b->cap * 2u : 4096u;
    while (new_cap < b->len + extra) {
        if (new_cap > (size_t)1u << 28) return 0;
        new_cap *= 2u;
    }
    uint8_t *next = (uint8_t *)realloc(b->data, new_cap);
    if (!next) return 0;
    b->data = next;
    b->cap = new_cap;
    return 1;
}

static int buf_push_bytes(ByteBuf *b, const uint8_t *src, size_t n) {
    if (!buf_reserve(b, n)) return 0;
    if (n > 0u) memcpy(b->data + b->len, src, n);
    b->len += n;
    return 1;
}

static int buf_push_u32_le(ByteBuf *b, uint32_t v) {
    uint8_t tmp[4];
    tmp[0] = (uint8_t)(v & 0xFFu);
    tmp[1] = (uint8_t)((v >> 8) & 0xFFu);
    tmp[2] = (uint8_t)((v >> 16) & 0xFFu);
    tmp[3] = (uint8_t)((v >> 24) & 0xFFu);
    return buf_push_bytes(b, tmp, 4u);
}

static int buf_push_f32_le(ByteBuf *b, float f) {
    if (f == 0.0f) f = 0.0f; /* canonicalize -0.0f to +0.0f */
    uint32_t bits = 0u;
    memcpy(&bits, &f, sizeof(bits));
    return buf_push_u32_le(b, bits);
}

/* Minimal deterministic SHA-256 (FIPS 180-4) for emitted golden hash comments. */
static const uint32_t SHA256_K[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
};

static uint32_t rotr32(uint32_t x, uint32_t n) {
    return (x >> n) | (x << (32u - n));
}

static void sha256_block(uint32_t st[8], const uint8_t blk[64]) {
    uint32_t w[64];
    for (int i = 0; i < 16; ++i) {
        w[i] = ((uint32_t)blk[i * 4] << 24)
             | ((uint32_t)blk[i * 4 + 1] << 16)
             | ((uint32_t)blk[i * 4 + 2] << 8)
             | (uint32_t)blk[i * 4 + 3];
    }
    for (int i = 16; i < 64; ++i) {
        uint32_t s0 = rotr32(w[i - 15], 7u) ^ rotr32(w[i - 15], 18u) ^ (w[i - 15] >> 3);
        uint32_t s1 = rotr32(w[i - 2], 17u) ^ rotr32(w[i - 2], 19u) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = st[0], b = st[1], c = st[2], d = st[3];
    uint32_t e = st[4], f = st[5], g = st[6], h = st[7];
    for (int i = 0; i < 64; ++i) {
        uint32_t s1 = rotr32(e, 6u) ^ rotr32(e, 11u) ^ rotr32(e, 25u);
        uint32_t ch = (e & f) ^ ((~e) & g);
        uint32_t t1 = h + s1 + ch + SHA256_K[i] + w[i];
        uint32_t s0 = rotr32(a, 2u) ^ rotr32(a, 13u) ^ rotr32(a, 22u);
        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        uint32_t t2 = s0 + maj;
        h = g; g = f; f = e; e = d + t1;
        d = c; c = b; b = a; a = t1 + t2;
    }
    st[0] += a; st[1] += b; st[2] += c; st[3] += d;
    st[4] += e; st[5] += f; st[6] += g; st[7] += h;
}

static void sha256_hex(const uint8_t *data, size_t len, char out_hex[65]) {
    uint32_t st[8] = {
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
    };
    size_t pos = 0u;
    while (pos + 64u <= len) {
        sha256_block(st, data + pos);
        pos += 64u;
    }
    uint8_t tail[128];
    memset(tail, 0, sizeof(tail));
    size_t rem = len - pos;
    if (rem > 0u) memcpy(tail, data + pos, rem);
    tail[rem] = 0x80u;
    size_t total_tail = (rem < 56u) ? 64u : 128u;
    uint64_t bit_len = (uint64_t)len * 8u;
    for (int i = 0; i < 8; ++i) {
        tail[total_tail - 8u + (size_t)i] = (uint8_t)((bit_len >> (56 - i * 8)) & 0xFFu);
    }
    sha256_block(st, tail);
    if (total_tail == 128u) sha256_block(st, tail + 64);

    static const char HEX[] = "0123456789abcdef";
    for (int i = 0; i < 8; ++i) {
        for (int b = 0; b < 4; ++b) {
            uint8_t byte = (uint8_t)((st[i] >> (24 - b * 8)) & 0xFFu);
            out_hex[(i * 4 + b) * 2] = HEX[byte >> 4];
            out_hex[(i * 4 + b) * 2 + 1] = HEX[byte & 0x0Fu];
        }
    }
    out_hex[64] = '\0';
}

/* Deterministic CPU Euclidean SDF fallback for FreeType builds older than 2.11. */
static uint8_t *build_cpu_sdf_from_gray(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    int pitch,
    uint32_t spread,
    uint32_t *out_w,
    uint32_t *out_h
) {
    uint32_t dst_w = src_w + 2u * spread;
    uint32_t dst_h = src_h + 2u * spread;
    uint8_t *out = (uint8_t *)calloc((size_t)dst_w * (size_t)dst_h, 1u);
    if (!out) return NULL;
    int abs_pitch = pitch >= 0 ? pitch : -pitch;
    int sp = (int)spread;

    for (uint32_t y = 0u; y < dst_h; ++y) {
        for (uint32_t x = 0u; x < dst_w; ++x) {
            int sx = (int)x - sp;
            int sy = (int)y - sp;
            uint8_t center = 0u;
            if (sx >= 0 && sx < (int)src_w && sy >= 0 && sy < (int)src_h) {
                const uint8_t *row = (pitch >= 0)
                    ? (src + (size_t)sy * (size_t)abs_pitch)
                    : (src + (size_t)(src_h - 1u - (uint32_t)sy) * (size_t)abs_pitch);
                center = row[sx];
            }
            int inside = (center >= 128u) ? 1 : 0;
            int best_d2 = sp * sp;
            for (int dy = -sp; dy <= sp; ++dy) {
                int ny = sy + dy;
                int dy2 = dy * dy;
                if (dy2 >= best_d2) continue;
                for (int dx = -sp; dx <= sp; ++dx) {
                    int nx = sx + dx;
                    uint8_t sample = 0u;
                    if (nx >= 0 && nx < (int)src_w && ny >= 0 && ny < (int)src_h) {
                        const uint8_t *nrow = (pitch >= 0)
                            ? (src + (size_t)ny * (size_t)abs_pitch)
                            : (src + (size_t)(src_h - 1u - (uint32_t)ny) * (size_t)abs_pitch);
                        sample = nrow[nx];
                    }
                    if (((sample >= 128u) ? 1 : 0) != inside) {
                        int d2 = dx * dx + dy2;
                        if (d2 < best_d2) best_d2 = d2;
                    }
                }
            }
            float dist = sqrtf((float)best_d2);
            float sd = inside ? dist : -dist;
            if (best_d2 <= 1) {
                sd = ((float)center / 255.0f - 0.5f);
            }
            float val = 128.0f * (sd / (float)spread + 1.0f);
            if (val < 0.0f) val = 0.0f;
            if (val > 255.0f) val = 255.0f;
            out[(size_t)y * (size_t)dst_w + (size_t)x] = (uint8_t)(val + 0.5f);
        }
    }
    *out_w = dst_w;
    *out_h = dst_h;
    return out;
}

typedef struct {
    size_t idx;
    uint32_t w;
    uint32_t h;
    uint32_t cp;
} PackOrder;

static int cmp_pack_order(const void *a, const void *b) {
    const PackOrder *pa = (const PackOrder *)a;
    const PackOrder *pb = (const PackOrder *)b;
    if (pa->h != pb->h) return (pa->h > pb->h) ? -1 : 1;
    if (pa->w != pb->w) return (pa->w > pb->w) ? -1 : 1;
    if (pa->cp != pb->cp) return (pa->cp < pb->cp) ? -1 : 1;
    return 0;
}

static int try_shelf_pack(
    BakedGlyph *glyphs,
    const PackOrder *order,
    size_t count,
    uint32_t atlas_w,
    uint32_t atlas_h,
    uint32_t pad
) {
    uint32_t pen_x = pad;
    uint32_t pen_y = pad;
    uint32_t shelf_h = 0u;

    for (size_t i = 0u; i < count; ++i) {
        BakedGlyph *g = &glyphs[order[i].idx];
        if (g->bmp_w == 0u || g->bmp_h == 0u) {
            g->atlas_x = 0u;
            g->atlas_y = 0u;
            continue;
        }
        if (g->bmp_w + pad * 2u > atlas_w || g->bmp_h + pad * 2u > atlas_h) {
            return 0;
        }
        if (pen_x + g->bmp_w + pad > atlas_w) {
            pen_x = pad;
            pen_y += shelf_h + pad;
            shelf_h = 0u;
        }
        if (pen_y + g->bmp_h + pad > atlas_h) {
            return 0;
        }
        g->atlas_x = pen_x;
        g->atlas_y = pen_y;
        pen_x += g->bmp_w + pad;
        if (g->bmp_h > shelf_h) shelf_h = g->bmp_h;
    }
    return 1;
}

static int read_charset_file_into_bitmap(const char *path, uint8_t *bitmap) {
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "bake_font: failed to open '%s' for reading\n", path);
        return 0;
    }

    uint8_t buf[4096 + 4];
    size_t buffered = 0u;
    size_t file_offset = 0u;

    for (;;) {
        size_t n = fread(buf + buffered, 1u, 4096u, f);
        int read_err = ferror(f);
        int at_eof = feof(f);
        if (read_err) {
            fprintf(stderr, "bake_font: failed while reading '%s'\n", path);
            fclose(f);
            return 0;
        }
        size_t avail = buffered + n;
        size_t pos = 0u;
        while (pos < avail) {
            size_t need = utf8_expected_len(buf[pos]);
            if (need == 0u) {
                fprintf(stderr, "bake_font: invalid UTF-8 sequence in '%s' at byte offset %zu\n", path, file_offset + pos);
                fclose(f);
                return 0;
            }
            if (pos + need > avail) {
                if (at_eof) {
                    fprintf(stderr, "bake_font: invalid UTF-8 sequence in '%s' at byte offset %zu\n", path, file_offset + pos);
                    fclose(f);
                    return 0;
                }
                break;
            }
            size_t start = pos;
            uint32_t cp = 0u;
            if (!decode_utf8_char(buf, avail, &pos, &cp)) {
                fprintf(stderr, "bake_font: invalid UTF-8 sequence in '%s' at byte offset %zu\n", path, file_offset + start);
                fclose(f);
                return 0;
            }
            if (cp < 0x20u || cp == 0x7Fu || cp == 0xFEFFu) {
                continue;
            }
            cp_bitmap_set(bitmap, cp);
        }
        file_offset += pos;
        buffered = avail - pos;
        if (buffered > 0u) {
            memmove(buf, buf + pos, buffered);
        }
        if (at_eof) {
            break;
        }
    }

    if (fclose(f) != 0) {
        fprintf(stderr, "bake_font: failed to close '%s'\n", path);
        return 0;
    }
    return 1;
}

static int write_file_bytes(const char *path, const uint8_t *data, size_t len) {
    FILE *f = fopen(path, "wb");
    if (!f) {
        fprintf(stderr, "bake_font: failed to open '%s' for writing\n", path);
        return 0;
    }
    if (len > 0u && fwrite(data, 1u, len, f) != len) {
        fprintf(stderr, "bake_font: short write to '%s'\n", path);
        fclose(f);
        return 0;
    }
    if (fclose(f) != 0) {
        fprintf(stderr, "bake_font: failed to close '%s'\n", path);
        return 0;
    }
    return 1;
}

static int write_blood_file(
    const char *path,
    const char *fn_name,
    const char *input_path,
    uint32_t pixel_size,
    uint32_t spread_px,
    uint32_t atlas_w,
    uint32_t atlas_h,
    uint32_t glyph_count,
    uint32_t kerning_count,
    const uint8_t *bsdf,
    size_t bsdf_len,
    const char sha_hex[65]
) {
    static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    FILE *f = fopen(path, "wb");
    if (!f) {
        fprintf(stderr, "bake_font: failed to open '%s' for writing\n", path);
        return 0;
    }

    const char *base_name = strrchr(input_path, '/');
    base_name = base_name ? base_name + 1 : input_path;

    fprintf(f, "// @generated by tools/bake_font/bake_font.c - DO NOT EDIT.\n");
    fprintf(f, "// source: %s (size=%u spread=%u atlas=%ux%u glyphs=%u kerning=%u)\n",
        base_name, pixel_size, spread_px, atlas_w, atlas_h, glyph_count, kerning_count);
    fprintf(f, "// bsdf-bytes: %zu\n", bsdf_len);
    fprintf(f, "// bsdf-sha256: %s\n", sha_hex);
    fprintf(f, "namespace render\n\n");
    fprintf(f, "pub const render.DEFAULT_FONT_SDF_SHA256: str = \"%s\"\n\n", sha_hex);

    fprintf(f, "priv const DEFAULT_FONT_BSDF_B64: str = \"");
    size_t i = 0u;
    while (i < bsdf_len) {
        uint32_t b0 = bsdf[i++];
        int has1 = (i < bsdf_len);
        uint32_t b1 = has1 ? bsdf[i++] : 0u;
        int has2 = (i < bsdf_len);
        uint32_t b2 = has2 ? bsdf[i++] : 0u;
        uint32_t triple = (b0 << 16) | (b1 << 8) | b2;
        fputc(B64[(triple >> 18) & 0x3Fu], f);
        fputc(B64[(triple >> 12) & 0x3Fu], f);
        fputc(has1 ? B64[(triple >> 6) & 0x3Fu] : '=', f);
        fputc(has2 ? B64[triple & 0x3Fu] : '=', f);
    }
    fprintf(f, "\"\n\n");

    fprintf(f, "priv fn default_font_b64_val(b: u8) -> u32 {\n");
    fprintf(f, "\tif b >= 65u8 && b <= 90u8 { (b - 65u8).to_u32() }\n");
    fprintf(f, "\telse if b >= 97u8 && b <= 122u8 { (b - 71u8).to_u32() }\n");
    fprintf(f, "\telse if b >= 48u8 && b <= 57u8 { (b + 4u8).to_u32() }\n");
    fprintf(f, "\telse if b == 43u8 { 62u32 }\n");
    fprintf(f, "\telse if b == 47u8 { 63u32 }\n");
    fprintf(f, "\telse { 0u32 }\n");
    fprintf(f, "}\n\n");

    fprintf(f, "pub fn %s() -> Vec<u8> {\n", fn_name);
    fprintf(f, "\tlet src = std.bytes.of_str(DEFAULT_FONT_BSDF_B64)\n");
    fprintf(f, "\tlet n = src.len()\n");
    fprintf(f, "\tlet out: Vec<u8> = Vec.with_capacity<u8>((n / 4u64) * 3u64)\n");
    fprintf(f, "\tlet i: u64 = 0u64\n");
    fprintf(f, "\twhile i + 3u64 < n {\n");
    fprintf(f, "\t\tlet c0 = src[i]\n");
    fprintf(f, "\t\tlet c1 = src[i + 1u64]\n");
    fprintf(f, "\t\tlet c2 = src[i + 2u64]\n");
    fprintf(f, "\t\tlet c3 = src[i + 3u64]\n");
    fprintf(f, "\t\tlet v0 = default_font_b64_val(c0)\n");
    fprintf(f, "\t\tlet v1 = default_font_b64_val(c1)\n");
    fprintf(f, "\t\tlet v2 = default_font_b64_val(c2)\n");
    fprintf(f, "\t\tlet v3 = default_font_b64_val(c3)\n");
    fprintf(f, "\t\tout.push(((v0 << 2u32) | (v1 >> 4u32)).to_u8())\n");
    fprintf(f, "\t\tif c2 != 61u8 {\n");
    fprintf(f, "\t\t\tout.push((((v1 & 15u32) << 4u32) | (v2 >> 2u32)).to_u8())\n");
    fprintf(f, "\t\t}\n");
    fprintf(f, "\t\tif c3 != 61u8 {\n");
    fprintf(f, "\t\t\tout.push((((v2 & 3u32) << 6u32) | v3).to_u8())\n");
    fprintf(f, "\t\t}\n");
    fprintf(f, "\t\ti += 4u64\n");
    fprintf(f, "\t}\n");
    fprintf(f, "\tout\n");
    fprintf(f, "}\n");

    if (fclose(f) != 0) {
        fprintf(stderr, "bake_font: failed to close '%s'\n", path);
        return 0;
    }
    return 1;
}

static void print_usage(void) {
    fprintf(stderr,
        "Usage: bake_font --input <font.ttf|otf> [options]\n"
        "  --input <path>        TrueType or OpenType font file (required)\n"
        "  --size <px>           Pixel em size (default: 28, range: 8..128)\n"
        "  --spread <px>         SDF spread radius in pixels (default: 3, range: 2..32)\n"
        "  --padding <px>        Atlas gutter between glyphs in pixels (default: 1)\n"
        "  --width <px>          Fixed atlas width (default: auto, max: 8192)\n"
        "  --height <px>         Fixed atlas height (default: auto, max: 8192)\n"
        "  --charset-file <path> UTF-8 file of extra codepoints to bake with ASCII 32..126\n"
        "  --out <file.bsdf>     Output BSDF binary file\n"
        "  --blood-out <file>    Output // @generated Blood file\n"
        "  --fn-name <name>      Blood function name (default: render.default_font_sdf_bytes)\n");
}

int main(int argc, char **argv) {
    const char *input_path = NULL;
    const char *charset_file = NULL;
    const char *out_path = NULL;
    const char *blood_out_path = NULL;
    const char *fn_name = "render.default_font_sdf_bytes";
    uint32_t pixel_size = 28u;
    uint32_t spread_px = 3u;
    uint32_t padding = 1u;
    unsigned long fixed_w_ul = 0ul;
    unsigned long fixed_h_ul = 0ul;

    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--input") == 0 && i + 1 < argc) {
            input_path = argv[++i];
        } else if (strcmp(argv[i], "--size") == 0 && i + 1 < argc) {
            pixel_size = (uint32_t)strtoul(argv[++i], NULL, 10);
        } else if (strcmp(argv[i], "--spread") == 0 && i + 1 < argc) {
            spread_px = (uint32_t)strtoul(argv[++i], NULL, 10);
        } else if (strcmp(argv[i], "--padding") == 0 && i + 1 < argc) {
            padding = (uint32_t)strtoul(argv[++i], NULL, 10);
        } else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc) {
            fixed_w_ul = strtoul(argv[++i], NULL, 10);
        } else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc) {
            fixed_h_ul = strtoul(argv[++i], NULL, 10);
        } else if (strcmp(argv[i], "--charset-file") == 0 && i + 1 < argc) {
            charset_file = argv[++i];
        } else if (strcmp(argv[i], "--out") == 0 && i + 1 < argc) {
            out_path = argv[++i];
        } else if (strcmp(argv[i], "--blood-out") == 0 && i + 1 < argc) {
            blood_out_path = argv[++i];
        } else if (strcmp(argv[i], "--fn-name") == 0 && i + 1 < argc) {
            fn_name = argv[++i];
        } else if (strcmp(argv[i], "--help") == 0 || strcmp(argv[i], "-h") == 0) {
            print_usage();
            return 0;
        } else {
            fprintf(stderr, "bake_font: unknown or incomplete option '%s'\n", argv[i]);
            print_usage();
            return 1;
        }
    }

    if (!input_path || (!out_path && !blood_out_path)) {
        fprintf(stderr, "bake_font: --input and at least one of --out / --blood-out are required\n");
        print_usage();
        return 1;
    }
    if (pixel_size < 8u || pixel_size > 128u) {
        fprintf(stderr, "bake_font: --size must be in 8..128\n");
        return 1;
    }
    if (spread_px < 2u || spread_px > 32u) {
        fprintf(stderr, "bake_font: --spread must be in 2..32\n");
        return 1;
    }
    if (padding > 16u) {
        fprintf(stderr, "bake_font: --padding must be in 0..16\n");
        return 1;
    }
    if (fixed_w_ul > (unsigned long)BSDF_MAX_ATLAS_DIM) {
        fprintf(stderr, "bake_font: --width must be in 0..%u\n", BSDF_MAX_ATLAS_DIM);
        return 1;
    }
    if (fixed_h_ul > (unsigned long)BSDF_MAX_ATLAS_DIM) {
        fprintf(stderr, "bake_font: --height must be in 0..%u\n", BSDF_MAX_ATLAS_DIM);
        return 1;
    }
    uint32_t fixed_w = (uint32_t)fixed_w_ul;
    uint32_t fixed_h = (uint32_t)fixed_h_ul;

    uint8_t *cp_bitmap = (uint8_t *)calloc(UNICODE_BITMAP_BYTES, 1u);
    if (!cp_bitmap) {
        fprintf(stderr, "bake_font: out of memory allocating codepoint bitmap\n");
        return 1;
    }
    for (uint32_t cp = ASCII_FIRST; cp <= ASCII_LAST; ++cp) {
        cp_bitmap_set(cp_bitmap, cp);
    }
    if (charset_file && !read_charset_file_into_bitmap(charset_file, cp_bitmap)) {
        free(cp_bitmap);
        return 1;
    }
    size_t unique_count = 0u;
    for (uint32_t cp = 0u; cp <= UNICODE_MAX_CP; ++cp) {
        if (cp_bitmap_get(cp_bitmap, cp)) {
            unique_count++;
        }
    }
    if (unique_count > (size_t)BSDF_MAX_GLYPHS) {
        fprintf(stderr, "bake_font: glyph count %zu exceeds maximum %u\n", unique_count, BSDF_MAX_GLYPHS);
        free(cp_bitmap);
        return 1;
    }
    uint32_t *cp_data = (uint32_t *)malloc(unique_count * sizeof(uint32_t));
    if (!cp_data) {
        fprintf(stderr, "bake_font: out of memory allocating codepoints\n");
        free(cp_bitmap);
        return 1;
    }
    size_t cp_idx = 0u;
    for (uint32_t cp = 0u; cp <= UNICODE_MAX_CP; ++cp) {
        if (cp_bitmap_get(cp_bitmap, cp)) {
            cp_data[cp_idx++] = cp;
        }
    }
    free(cp_bitmap);

    FT_Library lib = NULL;
    if (FT_Init_FreeType(&lib) != 0 || !lib) {
        fprintf(stderr, "bake_font: FT_Init_FreeType failed\n");
        free(cp_data);
        return 1;
    }

#if (FREETYPE_MAJOR > 2) || (FREETYPE_MAJOR == 2 && FREETYPE_MINOR >= 11)
    {
        FT_Int ft_spread = (FT_Int)spread_px;
        (void)FT_Property_Set(lib, "sdf", "spread", &ft_spread);
        (void)FT_Property_Set(lib, "bsdf", "spread", &ft_spread);
    }
#endif

    FT_Face face = NULL;
    if (FT_New_Face(lib, input_path, 0, &face) != 0 || !face) {
        fprintf(stderr, "bake_font: failed to load font '%s'\n", input_path);
        FT_Done_FreeType(lib);
        free(cp_data);
        return 1;
    }
    if (FT_Set_Pixel_Sizes(face, 0u, (FT_UInt)pixel_size) != 0) {
        fprintf(stderr, "bake_font: FT_Set_Pixel_Sizes(%u) failed\n", pixel_size);
        FT_Done_Face(face);
        FT_Done_FreeType(lib);
        free(cp_data);
        return 1;
    }

    float ascent = (float)face->size->metrics.ascender / 64.0f;
    float descent = (float)face->size->metrics.descender / 64.0f;
    float line_height = (float)face->size->metrics.height / 64.0f;
    if (!(line_height > 0.0f)) {
        line_height = ascent - descent;
        if (!(line_height > 0.0f)) line_height = (float)pixel_size * 1.2f;
    }

    size_t glyph_count = unique_count;
    int exit_code = 1;
    BakedGlyph *glyphs = (BakedGlyph *)calloc(glyph_count, sizeof(BakedGlyph));
    BakedKerning *kerns = NULL;
    PackOrder *order = NULL;
    uint8_t *atlas_r8 = NULL;
    ByteBuf bsdf = { NULL, 0u, 0u };
    if (!glyphs) goto cleanup;

    for (size_t i = 0u; i < glyph_count; ++i) {
        uint32_t cp = cp_data[i];
        glyphs[i].codepoint = cp;
        FT_UInt gidx = FT_Get_Char_Index(face, (FT_ULong)cp);
        if (gidx == 0u && (cp < ASCII_FIRST || cp > ASCII_LAST)) {
            fprintf(stderr, "bake_font: font '%s' is missing glyph for U+%04X\n", input_path, cp);
            goto cleanup;
        }
        glyphs[i].glyph_index = (uint32_t)gidx;

        if (FT_Load_Glyph(face, gidx, FT_LOAD_NO_HINTING | FT_LOAD_NO_BITMAP) != 0) {
            fprintf(stderr, "bake_font: FT_Load_Glyph failed for U+%04X\n", cp);
            goto cleanup;
        }
        FT_GlyphSlot slot = face->glyph;
        glyphs[i].advance_px = (float)slot->advance.x / 64.0f;

        if (cp == 32u) {
            continue;
        }

#if (FREETYPE_MAJOR > 2) || (FREETYPE_MAJOR == 2 && FREETYPE_MINOR >= 11)
        if (FT_Render_Glyph(slot, FT_RENDER_MODE_SDF) == 0) {
            uint32_t bw = (uint32_t)slot->bitmap.width;
            uint32_t bh = (uint32_t)slot->bitmap.rows;
            int pitch = slot->bitmap.pitch;
            int abs_pitch = pitch >= 0 ? pitch : -pitch;
            glyphs[i].bearing_x = (int32_t)slot->bitmap_left;
            glyphs[i].bearing_y = (int32_t)slot->bitmap_top;
            if (bw > 0u && bh > 0u && slot->bitmap.buffer && abs_pitch > 0) {
                uint8_t *px = (uint8_t *)malloc((size_t)bw * (size_t)bh);
                if (!px) goto cleanup;
                for (uint32_t y = 0u; y < bh; ++y) {
                    const uint8_t *row = (pitch >= 0)
                        ? (slot->bitmap.buffer + (size_t)y * (size_t)abs_pitch)
                        : (slot->bitmap.buffer + (size_t)(bh - 1u - y) * (size_t)abs_pitch);
                    memcpy(px + (size_t)y * (size_t)bw, row, bw);
                }
                glyphs[i].bmp_w = bw;
                glyphs[i].bmp_h = bh;
                glyphs[i].pixels = px;
            }
            continue;
        }
#endif
        if (FT_Render_Glyph(slot, FT_RENDER_MODE_NORMAL) != 0) {
            fprintf(stderr, "bake_font: FT_Render_Glyph failed for U+%04X\n", cp);
            goto cleanup;
        }
        if (slot->bitmap.width > 0u && slot->bitmap.rows > 0u && slot->bitmap.buffer) {
            uint32_t sw = 0u, sh = 0u;
            uint8_t *sdf = build_cpu_sdf_from_gray(
                slot->bitmap.buffer,
                (uint32_t)slot->bitmap.width,
                (uint32_t)slot->bitmap.rows,
                slot->bitmap.pitch,
                spread_px,
                &sw,
                &sh
            );
            if (!sdf) goto cleanup;
            glyphs[i].bmp_w = sw;
            glyphs[i].bmp_h = sh;
            glyphs[i].bearing_x = (int32_t)slot->bitmap_left - (int32_t)spread_px;
            glyphs[i].bearing_y = (int32_t)slot->bitmap_top + (int32_t)spread_px;
            glyphs[i].pixels = sdf;
        }
    }

    /* Deterministic shelf pack before kerning extraction so unpackable charsets fail immediately. */
    order = (PackOrder *)malloc(glyph_count * sizeof(PackOrder));
    if (!order) goto cleanup;
    for (size_t i = 0u; i < glyph_count; ++i) {
        order[i].idx = i;
        order[i].w = glyphs[i].bmp_w;
        order[i].h = glyphs[i].bmp_h;
        order[i].cp = glyphs[i].codepoint;
    }
    qsort(order, glyph_count, sizeof(PackOrder), cmp_pack_order);

    uint32_t atlas_w = fixed_w;
    uint32_t atlas_h = fixed_h;
    int packed = 0;

    if (atlas_w > 0u && atlas_h > 0u) {
        packed = try_shelf_pack(glyphs, order, glyph_count, atlas_w, atlas_h, padding);
    } else {
        static const uint32_t CANDIDATES[][2] = {
            { 128u, 128u },
            { 256u, 128u },
            { 256u, 256u },
            { 512u, 256u },
            { 512u, 512u },
            { 1024u, 512u },
            { 1024u, 1024u },
            { 2048u, 1024u },
            { 2048u, 2048u },
            { 4096u, 2048u },
            { 4096u, 4096u },
            { 8192u, 4096u },
            { 8192u, 8192u }
        };
        size_t nc = sizeof(CANDIDATES) / sizeof(CANDIDATES[0]);
        for (size_t ci = 0u; ci < nc; ++ci) {
            uint32_t cw = fixed_w > 0u ? fixed_w : CANDIDATES[ci][0];
            uint32_t ch = fixed_h > 0u ? fixed_h : CANDIDATES[ci][1];
            if (try_shelf_pack(glyphs, order, glyph_count, cw, ch, padding)) {
                atlas_w = cw;
                atlas_h = ch;
                packed = 1;
                break;
            }
        }
    }

    if (!packed) {
        fprintf(stderr, "bake_font: failed to pack glyphs into atlas\n");
        goto cleanup;
    }
    if (atlas_w == 0u || atlas_h == 0u || atlas_w > BSDF_MAX_ATLAS_DIM || atlas_h > BSDF_MAX_ATLAS_DIM) {
        fprintf(stderr, "bake_font: atlas dimensions %ux%u exceed maximum %u\n", atlas_w, atlas_h, BSDF_MAX_ATLAS_DIM);
        goto cleanup;
    }

    /* Extract deterministic kerning pairs in ascending (left_cp, right_cp) order.
       Skip O(N^2) kerning queries above MAX_KERNING_GLYPHS to keep large charsets bounded. */
    size_t kern_count = 0u;
    size_t kern_cap = 256u;
    kerns = (BakedKerning *)malloc(kern_cap * sizeof(BakedKerning));
    if (!kerns) goto cleanup;

    if (FT_HAS_KERNING(face) && glyph_count <= (size_t)MAX_KERNING_GLYPHS) {
        for (size_t l = 0u; l < glyph_count; ++l) {
            if (glyphs[l].glyph_index == 0u) continue;
            for (size_t r = 0u; r < glyph_count; ++r) {
                if (glyphs[r].glyph_index == 0u) continue;
                FT_Vector delta = { 0, 0 };
                if (FT_Get_Kerning(face, glyphs[l].glyph_index, glyphs[r].glyph_index, FT_KERNING_UNFITTED, &delta) == 0) {
                    if (delta.x != 0) {
                        if (kern_count >= (size_t)BSDF_MAX_KERNINGS) {
                            fprintf(stderr, "bake_font: kerning pair count exceeds maximum %u\n", BSDF_MAX_KERNINGS);
                            goto cleanup;
                        }
                        if (kern_count == kern_cap) {
                            kern_cap *= 2u;
                            BakedKerning *next = (BakedKerning *)realloc(kerns, kern_cap * sizeof(BakedKerning));
                            if (!next) goto cleanup;
                            kerns = next;
                        }
                        kerns[kern_count].left_cp = glyphs[l].codepoint;
                        kerns[kern_count].right_cp = glyphs[r].codepoint;
                        kerns[kern_count].kern_px = (float)delta.x / 64.0f;
                        kern_count++;
                    }
                }
            }
        }
    } else if (FT_HAS_KERNING(face)) {
        fprintf(stderr, "bake_font: note: skipping O(N^2) kerning extraction for %zu glyphs (limit %u)\n",
            glyph_count, MAX_KERNING_GLYPHS);
    }

    size_t atlas_bytes = (size_t)atlas_w * (size_t)atlas_h;
    atlas_r8 = (uint8_t *)calloc(atlas_bytes, 1u);
    if (!atlas_r8) goto cleanup;

    for (size_t i = 0u; i < glyph_count; ++i) {
        const BakedGlyph *g = &glyphs[i];
        if (!g->pixels || g->bmp_w == 0u || g->bmp_h == 0u) continue;
        for (uint32_t y = 0u; y < g->bmp_h; ++y) {
            memcpy(
                atlas_r8 + (size_t)(g->atlas_y + y) * (size_t)atlas_w + (size_t)g->atlas_x,
                g->pixels + (size_t)y * (size_t)g->bmp_w,
                g->bmp_w
            );
        }
    }

    /* Serialize BSDF v1 binary payload. */
    uint8_t magic[4] = { BSDF_MAGIC_0, BSDF_MAGIC_1, BSDF_MAGIC_2, BSDF_MAGIC_3 };
    if (!buf_push_bytes(&bsdf, magic, 4u)) goto cleanup;
    if (!buf_push_u32_le(&bsdf, BSDF_VERSION)) goto cleanup;
    if (!buf_push_u32_le(&bsdf, atlas_w)) goto cleanup;
    if (!buf_push_u32_le(&bsdf, atlas_h)) goto cleanup;
    if (!buf_push_f32_le(&bsdf, (float)spread_px)) goto cleanup;
    if (!buf_push_f32_le(&bsdf, (float)pixel_size)) goto cleanup;
    if (!buf_push_f32_le(&bsdf, line_height)) goto cleanup;
    if (!buf_push_f32_le(&bsdf, ascent)) goto cleanup;
    if (!buf_push_f32_le(&bsdf, descent)) goto cleanup;
    if (!buf_push_u32_le(&bsdf, (uint32_t)glyph_count)) goto cleanup;
    if (!buf_push_u32_le(&bsdf, (uint32_t)kern_count)) goto cleanup;

    float inv_w = 1.0f / (float)atlas_w;
    float inv_h = 1.0f / (float)atlas_h;
    for (size_t i = 0u; i < glyph_count; ++i) {
        const BakedGlyph *g = &glyphs[i];
        float uv_x = (g->bmp_w > 0u) ? ((float)g->atlas_x * inv_w) : 0.0f;
        float uv_y = (g->bmp_h > 0u) ? ((float)g->atlas_y * inv_h) : 0.0f;
        float uv_w = (float)g->bmp_w * inv_w;
        float uv_h = (float)g->bmp_h * inv_h;
        if (!buf_push_u32_le(&bsdf, g->codepoint)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, uv_x)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, uv_y)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, uv_w)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, uv_h)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, (float)g->bmp_w)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, (float)g->bmp_h)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, (float)g->bearing_x)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, (float)g->bearing_y)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, g->advance_px)) goto cleanup;
    }

    for (size_t i = 0u; i < kern_count; ++i) {
        if (!buf_push_u32_le(&bsdf, kerns[i].left_cp)) goto cleanup;
        if (!buf_push_u32_le(&bsdf, kerns[i].right_cp)) goto cleanup;
        if (!buf_push_f32_le(&bsdf, kerns[i].kern_px)) goto cleanup;
    }

    if (!buf_push_bytes(&bsdf, atlas_r8, atlas_bytes)) goto cleanup;

    char sha_hex[65];
    sha256_hex(bsdf.data, bsdf.len, sha_hex);

    if (out_path && !write_file_bytes(out_path, bsdf.data, bsdf.len)) {
        goto cleanup;
    }
    if (blood_out_path && !write_blood_file(
        blood_out_path, fn_name, input_path, pixel_size, spread_px,
        atlas_w, atlas_h, (uint32_t)glyph_count, (uint32_t)kern_count,
        bsdf.data, bsdf.len, sha_hex
    )) {
        goto cleanup;
    }

    printf("baked %s -> %ux%u R8 SDF (%zu glyphs, %zu kerning pairs, %zu bytes, sha256=%s)\n",
        input_path, atlas_w, atlas_h, glyph_count, kern_count, bsdf.len, sha_hex);
    exit_code = 0;

cleanup:
    free(bsdf.data);
    free(atlas_r8);
    free(order);
    free(kerns);
    if (glyphs) {
        for (size_t i = 0u; i < glyph_count; ++i) {
            free(glyphs[i].pixels);
        }
        free(glyphs);
    }
    free(cp_data);
    FT_Done_Face(face);
    FT_Done_FreeType(lib);
    return exit_code;
}
