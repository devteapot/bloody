#define _DEFAULT_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <mmsystem.h>
#include <mmreg.h>
#include <objbase.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <ksmedia.h>
#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000u
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000u
#endif
#ifndef SPEAKER_FRONT_LEFT
#define SPEAKER_FRONT_LEFT 0x1u
#endif
#ifndef SPEAKER_FRONT_RIGHT
#define SPEAKER_FRONT_RIGHT 0x2u
#endif
#else
#include <pthread.h>
#endif

#ifdef __linux__
#include <dlfcn.h>
#include <time.h>
#include <unistd.h>
#include <alsa/asoundlib.h>
#elif defined(__APPLE__)
#include <AudioToolbox/AudioQueue.h>
#endif

#define BAN_MAX_VOICES 64
#define BAN_MAX_CLIPS 256
#define BAN_MAX_BUSES 4
#define BAN_MAX_STREAMS 8
#define BAN_STREAM_CAP_FRAMES 65536u
#define BAN_SAMPLE_RATE 48000u
#define BAN_PERIOD_FRAMES 1024u
#define BAN_SUBBLOCK_FRAMES 256u
#define BAN_MAX_DELAY_MS 5000.0f
#define BAN_MAX_DELAY_BUF_FRAMES 960001u

#define BAN_FX_NONE 0u
#define BAN_FX_LOWPASS 1u
#define BAN_FX_DELAY 2u

#define BAN_BACKEND_HEADLESS  0u
#define BAN_BACKEND_PIPEWIRE  1u
#define BAN_BACKEND_ALSA      2u
#define BAN_BACKEND_COREAUDIO 3u
#define BAN_BACKEND_WINMM     4u
#define BAN_BACKEND_WASAPI    5u

#ifdef _WIN32
typedef CRITICAL_SECTION BanMutex;
static void ban_mutex_init(BanMutex *m) { InitializeCriticalSection(m); }
static void ban_mutex_destroy(BanMutex *m) { DeleteCriticalSection(m); }
static void ban_mutex_lock(BanMutex *m) { EnterCriticalSection(m); }
static void ban_mutex_unlock(BanMutex *m) { LeaveCriticalSection(m); }
#else
typedef pthread_mutex_t BanMutex;
static void ban_mutex_init(BanMutex *m) { pthread_mutex_init(m, NULL); }
static void ban_mutex_destroy(BanMutex *m) { pthread_mutex_destroy(m); }
static void ban_mutex_lock(BanMutex *m) { pthread_mutex_lock(m); }
static void ban_mutex_unlock(BanMutex *m) { pthread_mutex_unlock(m); }
#endif

#ifdef __linux__
typedef struct ban_pa_simple ban_pa_simple;

typedef struct ban_pa_sample_spec {
    int format;
    uint32_t rate;
    uint8_t channels;
} ban_pa_sample_spec;

typedef struct ban_pa_buffer_attr {
    uint32_t maxlength;
    uint32_t tlength;
    uint32_t prebuf;
    uint32_t minreq;
    uint32_t fragsize;
} ban_pa_buffer_attr;

typedef struct BanPulseApi {
    void *lib;
    ban_pa_simple *(*simple_new)(
        const char *server,
        const char *name,
        int dir,
        const char *dev,
        const char *stream_name,
        const ban_pa_sample_spec *ss,
        const void *map,
        const ban_pa_buffer_attr *attr,
        int *error);
    int (*simple_write)(ban_pa_simple *s, const void *data, size_t bytes, int *error);
    void (*simple_free)(ban_pa_simple *s);
} BanPulseApi;
#endif

#define BAN_CLIP_MISSING 0u
#define BAN_CLIP_READY 2u

#define BAN_MAX_ENDED 1024u

#define BAN_MAX_HOST_CLIP_ID (UINT32_MAX - 65536u)

static float ban_sanitize_clamp(float v, float lo, float hi, float fallback) {
    if (!isfinite(v)) return fallback;
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

typedef struct BanClip {
    uint32_t id;
    uint32_t in_use;
    uint32_t sample_rate;
    uint32_t channels;
    size_t num_frames;
    float *samples;
} BanClip;

typedef struct BanHostClip {
    uint32_t id;
    uint32_t readiness;
} BanHostClip;

typedef struct BanVoice {
    uint32_t id;
    uint32_t active;
    uint32_t paused;
    uint32_t is_clip;
    uint32_t sound_id;
    uint32_t clip_id;
    uint32_t bus;
    uint64_t start_seq;
    float freq_hz;
    float gain;
    float pan;
    float pitch;
    float duration_sec;
    uint64_t elapsed_frames;
    double elapsed_sec;
    double osc_phase;
    double playhead_frames;
    double delay_pending_sec;
    uint64_t delay_frames;
    size_t region_start;
    size_t region_end;
    uint32_t looping;
    uint32_t wave_kind;
    uint32_t fade_active;
    float fade_start_gain;
    float fade_target_gain;
    double fade_elapsed_sec;
    double fade_duration_sec;
} BanVoice;

typedef struct BanTrack {
    uint32_t active;
    uint32_t track_id;
    float gain;
    double phase;
    double playhead_frames;
} BanTrack;

typedef struct BanStream {
    uint32_t in_use;
    uint32_t stream_id;
    uint32_t sample_rate;
    float *ring_l;
    float *ring_r;
    uint32_t read_pos;
    uint32_t write_pos;
    uint32_t count;
    double frac_pos;
} BanStream;

typedef struct BanBusFx {
    uint32_t kind;
    float p0;
    float p1;
    float p2;
    float lp_l;
    float lp_r;
    float *delay_l;
    float *delay_r;
    uint32_t delay_cap;
    uint32_t delay_pos;
} BanBusFx;

typedef struct BanDevice {
    BanMutex mu;
#ifndef _WIN32
    pthread_t thread;
#else
    HANDLE thread;
    IMMDevice *wasapi_dev;
    IAudioClient *wasapi_client;
    IAudioRenderClient *wasapi_render;
    HANDLE wasapi_event;
    UINT32 wasapi_buf_frames;
    int wasapi_started;
    int wasapi_com_init;
    HANDLE wave_event;
    HWAVEOUT wave_out;
    WAVEHDR wave_hdrs[3];
    int16_t wave_bufs[3][BAN_PERIOD_FRAMES * 2u];
#endif
    volatile int running;
    int has_hw;
    uint32_t backend_code;
#ifdef __linux__
    BanPulseApi pa;
    ban_pa_simple *pa_stream;
    snd_pcm_t *pcm;
#elif defined(__APPLE__)
    AudioQueueRef queue;
#endif
    uint32_t sample_rate;
    uint32_t next_voice;
    uint32_t next_clip;
    uint64_t voice_seq;
    uint64_t total_played;
    double clock_sec;
    float master_gain;
    float bus_gain[BAN_MAX_BUSES];
    BanBusFx bus_fx[BAN_MAX_BUSES];
    BanTrack tracks[BAN_MAX_BUSES];
    BanStream streams[BAN_MAX_STREAMS];
    BanVoice voices[BAN_MAX_VOICES];
    BanClip clips[BAN_MAX_CLIPS];
    BanHostClip *host_clips;
    size_t host_clip_count;
    size_t host_clip_cap;
    uint32_t ended[BAN_MAX_ENDED];
    uint32_t ended_head;
    uint32_t ended_count;
} BanDevice;

static float ban_osc(uint32_t kind, float phase) {
    float p = phase - floorf(phase);
    switch (kind) {
        case 1: return sinf(p * 6.283185307f);
        case 2: return p * 2.0f - 1.0f;
        case 3: return p < 0.5f ? 0.8f : -0.8f;
        default: return p < 0.5f ? (p * 4.0f - 1.0f) : (3.0f - p * 4.0f);
    }
}

static float ban_sin_cycles(double cycles) {
    double c = cycles - floor(cycles);
    return sinf((float)(c * 6.28318530717958647692));
}

static float ban_sin_rad(double rad) {
    static const double TWO_PI = 6.28318530717958647692;
    double c = rad / TWO_PI;
    c -= floor(c);
    return sinf((float)(c * TWO_PI));
}

static uint32_t ban_delay_frames_for(float delay_ms, uint32_t sr) {
    float clamped_ms = ban_sanitize_clamp(delay_ms, 0.0f, BAN_MAX_DELAY_MS, 0.0f);
    if (sr == 0u) sr = BAN_SAMPLE_RATE;
    double df = (double)clamped_ms * 0.001 * (double)sr + 0.5;
    if (!isfinite(df) || df < 1.0) df = 1.0;
    if (df > (double)(BAN_MAX_DELAY_BUF_FRAMES - 1u)) {
        df = (double)(BAN_MAX_DELAY_BUF_FRAMES - 1u);
    }
    return (uint32_t)df;
}

static BanClip *ban_find_clip(BanDevice *d, uint32_t clip_id) {
    for (int i = 0; i < BAN_MAX_CLIPS; ++i) {
        if (d->clips[i].in_use && d->clips[i].id == clip_id) {
            return &d->clips[i];
        }
    }
    return NULL;
}

static void ban_end_voice_locked(BanDevice *d, BanVoice *v) {
    v->active = 0u;
    d->ended[(d->ended_head + d->ended_count) % BAN_MAX_ENDED] = v->id;
    if (d->ended_count < BAN_MAX_ENDED) {
        d->ended_count += 1u;
    } else {
        d->ended_head = (d->ended_head + 1u) % BAN_MAX_ENDED;
    }
}

static void ban_remove_host_clip_locked(BanDevice *d, uint32_t clip_id) {
    for (size_t i = 0; i < d->host_clip_count; ++i) {
        if (d->host_clips[i].id == clip_id) {
            d->host_clips[i] = d->host_clips[--d->host_clip_count];
            return;
        }
    }
}

static size_t ban_sec_to_frame(float sec, const BanClip *clip) {
    if (!isfinite(sec) || sec <= 0.0f) return 0u;
    double f = (double)sec * (double)clip->sample_rate + 0.5;
    if (!isfinite(f) || f <= 0.0) return 0u;
    return f >= (double)clip->num_frames ? clip->num_frames : (size_t)f;
}

static int ban_voice_steals_before(const BanVoice *a, const BanVoice *b) {
    int a_silent = !(a->gain > 0.0f);
    int b_silent = !(b->gain > 0.0f);
    if (a_silent != b_silent) {
        return a_silent;
    }
    int a_loop = a->looping != 0u;
    int b_loop = b->looping != 0u;
    if (a_loop != b_loop) {
        return !a_loop;
    }
    if (a->gain + 0.001f < b->gain) {
        return 1;
    }
    if (b->gain + 0.001f < a->gain) {
        return 0;
    }
    return a->id < b->id;
}

static int ban_alloc_voice_slot_locked(BanDevice *d, uint32_t in_looping, float in_gain) {
    if (!(in_gain > 0.0f)) {
        return -1;
    }
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (!d->voices[i].active) return i;
    }
    int best = 0;
    for (int i = 1; i < BAN_MAX_VOICES; ++i) {
        if (ban_voice_steals_before(&d->voices[i], &d->voices[best])) {
            best = i;
        }
    }
    const BanVoice *victim = &d->voices[best];
    int victim_silent = !(victim->gain > 0.0f);
    int in_loop = in_looping != 0u;
    int victim_loop = victim->looping != 0u;
    int admit = 0;
    if (victim_silent) {
        admit = 1;
    } else if (in_loop && !victim_loop) {
        admit = 1;
    } else if (in_loop == victim_loop && in_gain >= victim->gain - 0.001f) {
        admit = 1;
    }
    if (!admit) {
        return -1;
    }
    ban_end_voice_locked(d, &d->voices[best]);
    return best;
}

static void ban_sample_clip_frame(const BanClip *clip, double ph, size_t start, size_t end, uint32_t looping, float *out_l, float *out_r) {
    if (!isfinite(ph) || ph < (double)start) ph = (double)start;
    if (ph >= (double)end) ph = (double)(end - 1u);
    size_t i0 = (size_t)ph;
    if (i0 >= end) i0 = end - 1u;
    float frac = (float)(ph - (double)i0);
    if (!isfinite(frac) || frac < 0.0f) frac = 0.0f;
    if (frac > 1.0f) frac = 1.0f;
    size_t i1 = (i0 + 1u < end) ? (i0 + 1u) : (looping ? start : i0);
    uint32_t ch = clip->channels > 0u ? clip->channels : 1u;
    if (ch == 1u) {
        float a = clip->samples[i0];
        float b = clip->samples[i1];
        float s = a + (b - a) * frac;
        *out_l = s;
        *out_r = s;
    } else {
        float a0 = clip->samples[i0 * ch];
        float b0 = clip->samples[i1 * ch];
        float a1 = clip->samples[i0 * ch + 1u];
        float b1 = clip->samples[i1 * ch + 1u];
        *out_l = a0 + (b0 - a0) * frac;
        *out_r = a1 + (b1 - a1) * frac;
    }
}

static uint64_t ban_mix_internal(BanDevice *d, uint32_t sr, float *out_stereo, uint64_t frames) {
    memset(out_stereo, 0, (size_t)(frames * 2u) * sizeof(float));
    if (sr == 0 || frames == 0) return 0;
    double inv_sr = 1.0 / (double)sr;
    float dt = (float)inv_sr;

    float bus_l[BAN_MAX_BUSES][BAN_SUBBLOCK_FRAMES];
    float bus_r[BAN_MAX_BUSES][BAN_SUBBLOCK_FRAMES];

    static const float track_roots[8] = {
        110.00f, 123.47f, 130.81f, 146.83f, 164.81f, 174.61f, 196.00f, 220.00f
    };

    uint64_t done_frames = 0;
    while (done_frames < frames) {
        uint64_t chunk = frames - done_frames;
        if (chunk > BAN_SUBBLOCK_FRAMES) chunk = BAN_SUBBLOCK_FRAMES;

        for (int b = 0; b < BAN_MAX_BUSES; ++b) {
            memset(bus_l[b], 0, (size_t)chunk * sizeof(float));
            memset(bus_r[b], 0, (size_t)chunk * sizeof(float));
        }

        for (int i = 0; i < BAN_MAX_VOICES; ++i) {
            BanVoice *v = &d->voices[i];
            if (!v->active || v->paused) continue;
            uint32_t bi = v->bus < BAN_MAX_BUSES ? v->bus : 0u;
            float pan = ban_sanitize_clamp(v->pan, -1.0f, 1.0f, 0.0f);
            float pan_l = pan > 0.0f ? (1.0f - pan) : 1.0f;
            float pan_r = pan < 0.0f ? (1.0f + pan) : 1.0f;
            float cur_gain = ban_sanitize_clamp(v->gain, 0.0f, 4.0f, 0.0f);
            uint32_t fade_on = v->fade_active;
            double fade_t = isfinite(v->fade_elapsed_sec) ? v->fade_elapsed_sec : 0.0;

            if (!v->is_clip) {
                uint64_t ef = v->elapsed_frames;
                float pitch = ban_sanitize_clamp(v->pitch, 0.05f, 8.0f, 1.0f);
                double freq = (double)ban_sanitize_clamp(v->freq_hz, 0.0f, 24000.0f, 0.0f) * (double)pitch;
                double dur = isfinite(v->duration_sec) && v->duration_sec > 0.0f ? (double)v->duration_sec : 0.0;
                double phase = isfinite(v->osc_phase) ? v->osc_phase : 0.0;
                phase -= floor(phase);
                double phase_step = freq * inv_sr;
                for (uint64_t f = 0; f < chunk; ++f) {
                    if (fade_on) {
                        fade_t += inv_sr;
                        if (v->fade_duration_sec <= 0.0 || fade_t >= v->fade_duration_sec) {
                            cur_gain = v->fade_target_gain;
                            fade_on = 0u;
                        } else {
                            double frac = fade_t / v->fade_duration_sec;
                            cur_gain = (float)((double)v->fade_start_gain + ((double)v->fade_target_gain - (double)v->fade_start_gain) * frac);
                        }
                    }
                    double t = (double)ef * inv_sr;
                    if (!v->looping && t >= dur) break;
                    float env = 1.0f;
                    if (t < 0.004) env = (float)(t / 0.004);
                    if (!v->looping && dur > 0.01 && t > dur - 0.01) {
                        float rem = (float)((dur - t) / 0.01);
                        if (rem < env) env = rem < 0.0f ? 0.0f : rem;
                    }
                    float s = ban_osc(v->wave_kind, (float)phase) * cur_gain * env;
                    bus_l[bi][f] += s * pan_l;
                    bus_r[bi][f] += s * pan_r;
                    phase += phase_step;
                    if (phase >= 1.0) {
                        phase -= floor(phase);
                    }
                    ef += 1u;
                }
                v->osc_phase = phase;
                v->elapsed_frames = ef;
                v->elapsed_sec = (double)ef * inv_sr;
                v->gain = cur_gain;
                v->fade_active = fade_on;
                v->fade_elapsed_sec = fade_t;
                if (!v->looping && ((double)ef * inv_sr) >= dur) {
                    ban_end_voice_locked(d, v);
                }
            } else {
                BanClip *clip = ban_find_clip(d, v->clip_id);
                if (!clip || !clip->samples || v->region_end <= v->region_start) {
                    ban_end_voice_locked(d, v);
                    continue;
                }
                float pitch = ban_sanitize_clamp(v->pitch, 0.05f, 8.0f, 1.0f);
                double step = ((double)clip->sample_rate / (double)sr) * (double)pitch;
                double start = (double)v->region_start;
                double end = (double)v->region_end;
                double len = (double)(v->region_end - v->region_start);
                double ph = isfinite(v->playhead_frames) ? v->playhead_frames : start;
                if (ph < start) ph = start;
                if (v->delay_pending_sec > 0.0) {
                    double df = v->delay_pending_sec * (double)sr + 0.5;
                    v->delay_frames = (isfinite(df) && df >= 1.0) ? (uint64_t)df : 0u;
                    v->delay_pending_sec = 0.0;
                }
                uint64_t delay_f = v->delay_frames;
                int finished = 0;

                for (uint64_t f = 0; f < chunk; ++f) {
                    if (delay_f > 0u) {
                        delay_f -= 1u;
                        continue;
                    }
                    if (fade_on) {
                        fade_t += inv_sr;
                        if (v->fade_duration_sec <= 0.0 || fade_t >= v->fade_duration_sec) {
                            cur_gain = v->fade_target_gain;
                            fade_on = 0u;
                        } else {
                            double frac = fade_t / v->fade_duration_sec;
                            cur_gain = (float)((double)v->fade_start_gain + ((double)v->fade_target_gain - (double)v->fade_start_gain) * frac);
                        }
                    }
                    if (ph >= end) {
                        if (v->looping) {
                            ph = start + fmod(ph - start, len);
                            if (!isfinite(ph) || ph < start || ph >= end) ph = start;
                        } else {
                            finished = 1;
                            break;
                        }
                    }
                    float sl, sr_s;
                    ban_sample_clip_frame(clip, ph, v->region_start, v->region_end, v->looping, &sl, &sr_s);
                    bus_l[bi][f] += sl * cur_gain * pan_l;
                    bus_r[bi][f] += sr_s * cur_gain * pan_r;
                    ph += step;
                }
                v->playhead_frames = ph;
                v->delay_frames = delay_f;
                v->gain = cur_gain;
                v->fade_active = fade_on;
                v->fade_elapsed_sec = fade_t;
                if (delay_f == 0u && !v->looping && (finished || ph >= end)) {
                    ban_end_voice_locked(d, v);
                }
            }
        }

        for (int b = 0; b < BAN_MAX_BUSES; ++b) {
            BanTrack *tr = &d->tracks[b];
            if (!tr->active || tr->track_id == 0u || !isfinite(tr->gain) || tr->gain <= 0.0f) continue;

            BanClip *clip = ban_find_clip(d, tr->track_id);
            if (clip && clip->num_frames > 0u && clip->samples) {
                double step = (double)clip->sample_rate / (double)sr;
                double cf = (double)clip->num_frames;
                double ph = isfinite(tr->playhead_frames) && tr->playhead_frames >= 0.0 ? tr->playhead_frames : 0.0;
                for (uint64_t f = 0; f < chunk; ++f) {
                    if (ph >= cf) {
                        ph = fmod(ph, cf);
                        if (!isfinite(ph) || ph < 0.0 || ph >= cf) ph = 0.0;
                    }
                    float sl, sr_s;
                    ban_sample_clip_frame(clip, ph, 0u, clip->num_frames, 1u, &sl, &sr_s);
                    bus_l[b][f] += sl * tr->gain;
                    bus_r[b][f] += sr_s * tr->gain;
                    ph += step;
                }
                tr->playhead_frames = ph;
            } else {
                float f0 = track_roots[tr->track_id % 8u];
                float f1 = f0 * 1.5f;
                float f2 = f0 * 2.0f;
                double f0_r = (double)(f0 * 1.002f);
                double f1_r = (double)(f1 * 0.998f);
                double t = tr->phase;
                for (uint64_t f = 0; f < chunk; ++f) {
                    float lfo = 0.75f + 0.25f * ban_sin_rad(t * 2.5);
                    float amp = 0.25f * lfo * tr->gain;
                    float sl = (0.50f * ban_sin_cycles(t * (double)f0)
                              + 0.30f * ban_sin_cycles(t * (double)f1)
                              + 0.20f * ban_sin_cycles(t * (double)f2)) * amp;
                    float sr_s = (0.50f * ban_sin_cycles(t * f0_r)
                                + 0.30f * ban_sin_cycles(t * f1_r)
                                + 0.20f * ban_sin_cycles(t * (double)f2)) * amp;
                    bus_l[b][f] += sl;
                    bus_r[b][f] += sr_s;
                    t += inv_sr;
                }
                tr->phase = t;
            }
        }

        for (int si = 0; si < BAN_MAX_STREAMS; ++si) {
            BanStream *st = &d->streams[si];
            if (!st->in_use || !st->ring_l || !st->ring_r) continue;
            if (st->count == 0u) {
                st->in_use = 0u;
                st->stream_id = 0u;
                st->read_pos = 0u;
                st->write_pos = 0u;
                st->frac_pos = 0.0;
                continue;
            }
            double step = (double)(st->sample_rate > 0u ? st->sample_rate : sr) / (double)sr;
            uint32_t rpos = st->read_pos;
            uint32_t cnt = st->count;
            double fp = isfinite(st->frac_pos) && st->frac_pos >= 0.0 ? st->frac_pos : 0.0;
            for (uint64_t f = 0; f < chunk; ++f) {
                if (cnt == 0u) break;
                uint32_t r1 = (cnt > 1u) ? ((rpos + 1u) % BAN_STREAM_CAP_FRAMES) : rpos;
                float fr = (float)fp;
                float sl = st->ring_l[rpos] + (st->ring_l[r1] - st->ring_l[rpos]) * fr;
                float sr_s = st->ring_r[rpos] + (st->ring_r[r1] - st->ring_r[rpos]) * fr;
                bus_l[1][f] += sl;
                bus_r[1][f] += sr_s;
                fp += step;
                if (fp >= 1.0) {
                    uint64_t adv = (uint64_t)fp;
                    if (adv >= (uint64_t)cnt) {
                        rpos = (rpos + cnt) % BAN_STREAM_CAP_FRAMES;
                        cnt = 0u;
                        fp = 0.0;
                    } else {
                        rpos = (rpos + (uint32_t)adv) % BAN_STREAM_CAP_FRAMES;
                        cnt -= (uint32_t)adv;
                        fp -= (double)adv;
                    }
                }
            }
            st->read_pos = rpos;
            st->count = cnt;
            st->frac_pos = fp;
            if (cnt == 0u) {
                st->in_use = 0u;
                st->stream_id = 0u;
                st->read_pos = 0u;
                st->write_pos = 0u;
                st->frac_pos = 0.0;
            }
        }

        for (int b = 0; b < BAN_MAX_BUSES; ++b) {
            float bg = ban_sanitize_clamp(d->bus_gain[b], 0.0f, 2.0f, 0.0f) *
                       ban_sanitize_clamp(d->master_gain, 0.0f, 2.0f, 0.0f);
            BanBusFx *fx = &d->bus_fx[b];
            if (fx->kind == BAN_FX_LOWPASS) {
                float max_cut = (float)sr * 0.45f;
                if (max_cut < 20.0f) max_cut = 20.0f;
                float cut = ban_sanitize_clamp(fx->p0, 20.0f, max_cut, max_cut);
                float rc = 1.0f / (6.283185307f * cut);
                float alpha = dt / (rc + dt);
                float lp_l = isfinite(fx->lp_l) ? fx->lp_l : 0.0f;
                float lp_r = isfinite(fx->lp_r) ? fx->lp_r : 0.0f;
                for (uint64_t f = 0; f < chunk; ++f) {
                    float il = isfinite(bus_l[b][f]) ? bus_l[b][f] : 0.0f;
                    float ir = isfinite(bus_r[b][f]) ? bus_r[b][f] : 0.0f;
                    lp_l = lp_l + alpha * (il - lp_l);
                    lp_r = lp_r + alpha * (ir - lp_r);
                    if (!isfinite(lp_l)) lp_l = 0.0f;
                    if (!isfinite(lp_r)) lp_r = 0.0f;
                    out_stereo[(done_frames + f) * 2u] += lp_l * bg;
                    out_stereo[(done_frames + f) * 2u + 1u] += lp_r * bg;
                }
                fx->lp_l = lp_l;
                fx->lp_r = lp_r;
            } else if (fx->kind == BAN_FX_DELAY && fx->delay_l && fx->delay_r && fx->delay_cap >= 2u) {
                uint32_t cap = fx->delay_cap;
                uint32_t d_frames = ban_delay_frames_for(fx->p0, sr);
                if (d_frames >= cap) d_frames = cap - 1u;
                float fb = ban_sanitize_clamp(fx->p1, 0.0f, 0.95f, 0.0f);
                float wet = ban_sanitize_clamp(fx->p2, 0.0f, 1.0f, 0.0f);
                float dry = 1.0f - wet;
                uint32_t pos = fx->delay_pos % cap;
                for (uint64_t f = 0; f < chunk; ++f) {
                    uint32_t rp = (pos + cap - d_frames) % cap;
                    float il = isfinite(bus_l[b][f]) ? bus_l[b][f] : 0.0f;
                    float ir = isfinite(bus_r[b][f]) ? bus_r[b][f] : 0.0f;
                    float dl = isfinite(fx->delay_l[rp]) ? fx->delay_l[rp] : 0.0f;
                    float dr = isfinite(fx->delay_r[rp]) ? fx->delay_r[rp] : 0.0f;
                    float nl = il + dl * fb;
                    float nr = ir + dr * fb;
                    fx->delay_l[pos] = isfinite(nl) ? nl : 0.0f;
                    fx->delay_r[pos] = isfinite(nr) ? nr : 0.0f;
                    out_stereo[(done_frames + f) * 2u] += (il * dry + dl * wet) * bg;
                    out_stereo[(done_frames + f) * 2u + 1u] += (ir * dry + dr * wet) * bg;
                    pos = (pos + 1u) % cap;
                }
                fx->delay_pos = pos;
            } else {
                for (uint64_t f = 0; f < chunk; ++f) {
                    float il = isfinite(bus_l[b][f]) ? bus_l[b][f] : 0.0f;
                    float ir = isfinite(bus_r[b][f]) ? bus_r[b][f] : 0.0f;
                    out_stereo[(done_frames + f) * 2u] += il * bg;
                    out_stereo[(done_frames + f) * 2u + 1u] += ir * bg;
                }
            }
        }
        done_frames += chunk;
    }
    uint64_t total_samples = frames * 2u;
    for (uint64_t i = 0; i < total_samples; ++i) {
        if (!isfinite(out_stereo[i])) {
            out_stereo[i] = 0.0f;
        }
    }
    d->clock_sec += (double)frames * inv_sr;
    return frames;
}

static float ban_soft_limit_sample(float x) {
    if (!isfinite(x)) return 0.0f;
    const float thresh = 0.85f;
    const float headroom = 0.15f;
    float ax = fabsf(x);
    if (ax <= thresh) return x;
    float shaped = thresh + headroom * tanhf((ax - thresh) / headroom);
    if (shaped > 1.0f) shaped = 1.0f;
    return x < 0.0f ? -shaped : shaped;
}

float ban_soft_limit(float x) {
    return ban_soft_limit_sample(x);
}

#if defined(__linux__) || defined(_WIN32)
static void ban_float_to_s16(const float *src, int16_t *dst, uint32_t sample_count) {
    for (uint32_t i = 0; i < sample_count; ++i) {
        float x = ban_soft_limit_sample(src[i]);
        dst[i] = (int16_t)(x * 32767.0f);
    }
}
#endif

#ifdef __linux__

static int ban_should_try_pulse(void) {
    const char *pw_dir = getenv("PIPEWIRE_RUNTIME_DIR");
    if (pw_dir && pw_dir[0] != '\0') return 1;
    const char *pa_srv = getenv("PULSE_SERVER");
    if (pa_srv && pa_srv[0] != '\0') return 1;
    const char *xdg = getenv("XDG_RUNTIME_DIR");
    if (xdg && xdg[0] != '\0') {
        char path[512];
        snprintf(path, sizeof(path), "%s/pipewire-0", xdg);
        if (access(path, F_OK) == 0) return 1;
        snprintf(path, sizeof(path), "%s/pulse/native", xdg);
        if (access(path, F_OK) == 0) return 1;
    }
    return 0;
}

static int ban_load_pulse_api(BanPulseApi *api) {
    memset(api, 0, sizeof(*api));
    api->lib = dlopen("libpulse-simple.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!api->lib) return 0;

    void *s_new = dlsym(api->lib, "pa_simple_new");
    void *s_write = dlsym(api->lib, "pa_simple_write");
    void *s_free = dlsym(api->lib, "pa_simple_free");
    if (!s_new || !s_write || !s_free) {
        dlclose(api->lib);
        memset(api, 0, sizeof(*api));
        return 0;
    }
    memcpy(&api->simple_new, &s_new, sizeof(api->simple_new));
    memcpy(&api->simple_write, &s_write, sizeof(api->simple_write));
    memcpy(&api->simple_free, &s_free, sizeof(api->simple_free));
    return 1;
}

static ban_pa_simple *ban_pulse_open_stream(BanDevice *d) {
    ban_pa_sample_spec ss;
    ss.format = 3;
    ss.rate = d->sample_rate;
    ss.channels = 2u;
    ban_pa_buffer_attr attr;
    attr.maxlength = (uint32_t)-1;
    attr.tlength = BAN_PERIOD_FRAMES * 2u * (uint32_t)sizeof(int16_t) * 2u;
    attr.prebuf = (uint32_t)-1;
    attr.minreq = (uint32_t)-1;
    attr.fragsize = (uint32_t)-1;
    int err = 0;
    return d->pa.simple_new(
        NULL, "Bloody", 1, NULL, "Audio",
        &ss, NULL, &attr, &err);
}

static void *ban_pulse_thread(void *arg) {
    BanDevice *d = (BanDevice *)arg;
    float fbuf[BAN_PERIOD_FRAMES * 2u];
    int16_t sbuf[BAN_PERIOD_FRAMES * 2u];
    int err = 0;

    while (d->running) {
        if (!d->pa_stream) {
            ban_pa_simple *reopened = ban_pulse_open_stream(d);
            if (reopened) {
                d->pa_stream = reopened;
                ban_mutex_lock(&d->mu);
                d->has_hw = 1;
                d->backend_code = BAN_BACKEND_PIPEWIRE;
                ban_mutex_unlock(&d->mu);
            } else {
                struct timespec ts = { 0, 20000000L };
                nanosleep(&ts, NULL);
                continue;
            }
        }

        ban_mutex_lock(&d->mu);
        ban_mix_internal(d, d->sample_rate, fbuf, BAN_PERIOD_FRAMES);
        ban_mutex_unlock(&d->mu);

        ban_float_to_s16(fbuf, sbuf, BAN_PERIOD_FRAMES * 2u);
        if (d->pa.simple_write(d->pa_stream, sbuf, sizeof(sbuf), &err) < 0) {
            ban_mutex_lock(&d->mu);
            d->has_hw = 0;
            d->backend_code = BAN_BACKEND_HEADLESS;
            ban_mutex_unlock(&d->mu);
            d->pa.simple_free(d->pa_stream);
            d->pa_stream = NULL;
            if (d->running) {
                struct timespec ts = { 0, 20000000L };
                nanosleep(&ts, NULL);
            }
        }
    }
    return NULL;
}

static snd_pcm_t *ban_alsa_open_pcm(BanDevice *d) {
    snd_pcm_t *pcm = NULL;
    if (snd_pcm_open(&pcm, "default", SND_PCM_STREAM_PLAYBACK, 0) != 0) {
        return NULL;
    }
    if (snd_pcm_set_params(pcm, SND_PCM_FORMAT_S16_LE, SND_PCM_ACCESS_RW_INTERLEAVED,
                           2, d->sample_rate, 1, 50000) != 0) {
        snd_pcm_close(pcm);
        return NULL;
    }
    return pcm;
}

static void *ban_alsa_thread(void *arg) {
    BanDevice *d = (BanDevice *)arg;
    float fbuf[BAN_PERIOD_FRAMES * 2u];
    int16_t sbuf[BAN_PERIOD_FRAMES * 2u];

    while (d->running) {
        if (!d->pcm) {
            snd_pcm_t *reopened = ban_alsa_open_pcm(d);
            if (reopened) {
                d->pcm = reopened;
                ban_mutex_lock(&d->mu);
                d->has_hw = 1;
                d->backend_code = BAN_BACKEND_ALSA;
                ban_mutex_unlock(&d->mu);
            } else {
                struct timespec ts = { 0, 20000000L };
                nanosleep(&ts, NULL);
                continue;
            }
        }

        ban_mutex_lock(&d->mu);
        ban_mix_internal(d, d->sample_rate, fbuf, BAN_PERIOD_FRAMES);
        ban_mutex_unlock(&d->mu);

        ban_float_to_s16(fbuf, sbuf, BAN_PERIOD_FRAMES * 2u);
        uint32_t offset = 0u;
        while (offset < BAN_PERIOD_FRAMES && d->running && d->pcm) {
            snd_pcm_sframes_t written = snd_pcm_writei(
                d->pcm,
                sbuf + (size_t)offset * 2u,
                (snd_pcm_uframes_t)(BAN_PERIOD_FRAMES - offset));
            if (written > 0) {
                offset += (uint32_t)written;
                continue;
            }
            if (written == 0) {
                struct timespec ts = { 0, 5000000L };
                nanosleep(&ts, NULL);
                break;
            }
            if (snd_pcm_recover(d->pcm, (int)written, 1) < 0) {
                ban_mutex_lock(&d->mu);
                d->has_hw = 0;
                d->backend_code = BAN_BACKEND_HEADLESS;
                ban_mutex_unlock(&d->mu);
                snd_pcm_close(d->pcm);
                d->pcm = NULL;
                if (d->running) {
                    struct timespec ts = { 0, 20000000L };
                    nanosleep(&ts, NULL);
                }
                break;
            }
        }
    }
    return NULL;
}
#elif defined(__APPLE__)

static void ban_output(void *context, AudioQueueRef queue, AudioQueueBufferRef buffer) {
    BanDevice *d = (BanDevice *)context;
    float *samples = (float *)buffer->mAudioData;
    /* Avoid blocking the real-time audio callback on lock contention. */
    if (pthread_mutex_trylock(&d->mu) == 0) {
        ban_mix_internal(d, BAN_SAMPLE_RATE, samples, BAN_PERIOD_FRAMES);
        pthread_mutex_unlock(&d->mu);
        for (unsigned i = 0; i < BAN_PERIOD_FRAMES * 2u; i++) {
            samples[i] = ban_soft_limit_sample(samples[i]);
        }
    } else {
        memset(samples, 0, buffer->mAudioDataBytesCapacity);
    }
    buffer->mAudioDataByteSize = BAN_PERIOD_FRAMES * 2u * (UInt32)sizeof(float);
    AudioQueueEnqueueBuffer(queue, buffer, 0, NULL);
}

static int ban_start_queue(BanDevice *d) {
    AudioStreamBasicDescription format = {
        .mSampleRate = BAN_SAMPLE_RATE,
        .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kAudioFormatFlagsNativeFloatPacked,
        .mBytesPerPacket = sizeof(float) * 2u,
        .mFramesPerPacket = 1u,
        .mBytesPerFrame = sizeof(float) * 2u,
        .mChannelsPerFrame = 2u,
        .mBitsPerChannel = 32u,
    };
    if (AudioQueueNewOutput(&format, ban_output, d, NULL, NULL, 0, &d->queue)) return 0;
    for (int i = 0; i < 3; i++) {
        AudioQueueBufferRef buffer;
        UInt32 size = BAN_PERIOD_FRAMES * format.mBytesPerFrame;
        if (AudioQueueAllocateBuffer(d->queue, size, &buffer)) goto failed;
        memset(buffer->mAudioData, 0, size);
        buffer->mAudioDataByteSize = size;
        if (AudioQueueEnqueueBuffer(d->queue, buffer, 0, NULL)) goto failed;
    }
    if (AudioQueueStart(d->queue, NULL) == noErr) return 1;
failed:
    AudioQueueDispose(d->queue, true);
    d->queue = NULL;
    return 0;
}

#elif defined(_WIN32)

/* Static COM GUIDs so pure C11 builds do not depend on external uuid.lib/ksguid.lib. */
static const GUID BAN_CLSID_MMDeviceEnumerator = {
    0xBCDE0395u, 0xE52Fu, 0x467Cu, { 0x8Eu, 0x3Du, 0xC4u, 0x57u, 0x92u, 0x91u, 0x69u, 0x2Eu }
};
static const GUID BAN_IID_IMMDeviceEnumerator = {
    0xA95664D2u, 0x9614u, 0x4F35u, { 0xA7u, 0x46u, 0xDEu, 0x8Du, 0xB6u, 0x36u, 0x17u, 0xE6u }
};
static const GUID BAN_IID_IAudioClient = {
    0x1CB9AD4Cu, 0xDBFAu, 0x4C32u, { 0xB1u, 0x78u, 0xC2u, 0xF5u, 0x68u, 0xA7u, 0x03u, 0xB2u }
};
static const GUID BAN_IID_IAudioRenderClient = {
    0xF294ACFCu, 0x3146u, 0x4483u, { 0xA7u, 0xBFu, 0xADu, 0xDCu, 0xA7u, 0xC2u, 0x60u, 0xE2u }
};
static const GUID BAN_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = {
    0x00000003u, 0x0000u, 0x0010u, { 0x80u, 0x00u, 0x00u, 0xAAu, 0x00u, 0x38u, 0x9Bu, 0x71u }
};

static void ban_wasapi_release_stream(BanDevice *d) {
    if (d->wasapi_client) {
        if (d->wasapi_started) {
            IAudioClient_Stop(d->wasapi_client);
            d->wasapi_started = 0;
        }
    }
    if (d->wasapi_render) {
        IAudioRenderClient_Release(d->wasapi_render);
        d->wasapi_render = NULL;
    }
    if (d->wasapi_client) {
        IAudioClient_Release(d->wasapi_client);
        d->wasapi_client = NULL;
    }
    if (d->wasapi_dev) {
        IMMDevice_Release(d->wasapi_dev);
        d->wasapi_dev = NULL;
    }
    d->wasapi_buf_frames = 0u;
}

static void ban_wasapi_cleanup(BanDevice *d) {
    ban_wasapi_release_stream(d);
    if (d->wasapi_event) {
        CloseHandle(d->wasapi_event);
        d->wasapi_event = NULL;
    }
    if (d->wasapi_com_init) {
        CoUninitialize();
        d->wasapi_com_init = 0;
    }
}

static int ban_wasapi_open_stream(BanDevice *d) {
    if (!d->wasapi_event) return 0;

    IMMDeviceEnumerator *enumerator = NULL;
    HRESULT hr = CoCreateInstance(
        &BAN_CLSID_MMDeviceEnumerator,
        NULL,
        CLSCTX_ALL,
        &BAN_IID_IMMDeviceEnumerator,
        (void **)&enumerator);
    if (FAILED(hr) || !enumerator) {
        return 0;
    }

    hr = IMMDeviceEnumerator_GetDefaultAudioEndpoint(
        enumerator, eRender, eConsole, &d->wasapi_dev);
    IMMDeviceEnumerator_Release(enumerator);
    if (FAILED(hr) || !d->wasapi_dev) {
        ban_wasapi_release_stream(d);
        return 0;
    }

    hr = IMMDevice_Activate(
        d->wasapi_dev, &BAN_IID_IAudioClient, CLSCTX_ALL, NULL, (void **)&d->wasapi_client);
    if (FAILED(hr) || !d->wasapi_client) {
        ban_wasapi_release_stream(d);
        return 0;
    }

    WAVEFORMATEXTENSIBLE wfxe;
    memset(&wfxe, 0, sizeof(wfxe));
    wfxe.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
    wfxe.Format.nChannels = 2;
    wfxe.Format.nSamplesPerSec = d->sample_rate;
    wfxe.Format.wBitsPerSample = 32;
    wfxe.Format.nBlockAlign = (WORD)(wfxe.Format.nChannels * (wfxe.Format.wBitsPerSample / 8));
    wfxe.Format.nAvgBytesPerSec = wfxe.Format.nSamplesPerSec * wfxe.Format.nBlockAlign;
    wfxe.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
    wfxe.Samples.wValidBitsPerSample = 32;
    wfxe.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
    wfxe.SubFormat = BAN_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;

    REFERENCE_TIME hns_duration = 200000;
    DWORD stream_flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                       | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                       | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    hr = IAudioClient_Initialize(
        d->wasapi_client,
        AUDCLNT_SHAREMODE_SHARED,
        stream_flags,
        hns_duration,
        0,
        &wfxe.Format,
        NULL);
    if (FAILED(hr)) {
        ban_wasapi_release_stream(d);
        return 0;
    }

    hr = IAudioClient_GetBufferSize(d->wasapi_client, &d->wasapi_buf_frames);
    if (FAILED(hr) || d->wasapi_buf_frames == 0u) {
        ban_wasapi_release_stream(d);
        return 0;
    }

    ResetEvent(d->wasapi_event);
    hr = IAudioClient_SetEventHandle(d->wasapi_client, d->wasapi_event);
    if (FAILED(hr)) {
        ban_wasapi_release_stream(d);
        return 0;
    }

    hr = IAudioClient_GetService(
        d->wasapi_client, &BAN_IID_IAudioRenderClient, (void **)&d->wasapi_render);
    if (FAILED(hr) || !d->wasapi_render) {
        ban_wasapi_release_stream(d);
        return 0;
    }

    BYTE *init_data = NULL;
    hr = IAudioRenderClient_GetBuffer(d->wasapi_render, d->wasapi_buf_frames, &init_data);
    if (SUCCEEDED(hr) && init_data) {
        memset(init_data, 0, (size_t)d->wasapi_buf_frames * 2u * sizeof(float));
        IAudioRenderClient_ReleaseBuffer(d->wasapi_render, d->wasapi_buf_frames, AUDCLNT_BUFFERFLAGS_SILENT);
    }

    hr = IAudioClient_Start(d->wasapi_client);
    if (FAILED(hr)) {
        ban_wasapi_release_stream(d);
        return 0;
    }
    d->wasapi_started = 1;
    return 1;
}

static void ban_wasapi_drop_stream(BanDevice *d) {
    ban_mutex_lock(&d->mu);
    d->has_hw = 0;
    d->backend_code = BAN_BACKEND_HEADLESS;
    ban_mutex_unlock(&d->mu);
    ban_wasapi_release_stream(d);
    if (d->running) {
        WaitForSingleObject(d->wasapi_event, 50);
    }
}

static DWORD WINAPI ban_wasapi_thread(LPVOID arg) {
    BanDevice *d = (BanDevice *)arg;
    HRESULT com_hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    int com_ok = (com_hr == S_OK || com_hr == S_FALSE) ? 1 : 0;

    while (d->running) {
        if (!d->wasapi_client || !d->wasapi_render) {
            if (ban_wasapi_open_stream(d)) {
                ban_mutex_lock(&d->mu);
                d->has_hw = 1;
                d->backend_code = BAN_BACKEND_WASAPI;
                ban_mutex_unlock(&d->mu);
            } else {
                WaitForSingleObject(d->wasapi_event, 50);
                continue;
            }
        }

        DWORD wr = WaitForSingleObject(d->wasapi_event, 50);
        if (!d->running) break;
        if (wr != WAIT_OBJECT_0 && wr != WAIT_TIMEOUT) {
            ban_wasapi_drop_stream(d);
            continue;
        }

        UINT32 padding = 0u;
        HRESULT hr = IAudioClient_GetCurrentPadding(d->wasapi_client, &padding);
        if (FAILED(hr)) {
            ban_wasapi_drop_stream(d);
            continue;
        }
        UINT32 avail = (padding < d->wasapi_buf_frames) ? (d->wasapi_buf_frames - padding) : 0u;
        if (avail == 0u) continue;

        BYTE *data = NULL;
        hr = IAudioRenderClient_GetBuffer(d->wasapi_render, avail, &data);
        if (FAILED(hr)) {
            ban_wasapi_drop_stream(d);
            continue;
        }
        if (data) {
            float *out = (float *)data;
            ban_mutex_lock(&d->mu);
            ban_mix_internal(d, d->sample_rate, out, (uint64_t)avail);
            ban_mutex_unlock(&d->mu);
            UINT32 total_samples = avail * 2u;
            for (UINT32 i = 0u; i < total_samples; ++i) {
                out[i] = ban_soft_limit_sample(out[i]);
            }
            hr = IAudioRenderClient_ReleaseBuffer(d->wasapi_render, avail, 0);
            if (FAILED(hr)) {
                ban_wasapi_drop_stream(d);
            }
        }
    }

    ban_wasapi_release_stream(d);
    if (com_ok) CoUninitialize();
    return 0;
}

static int ban_wasapi_init(BanDevice *d) {
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    if (hr == S_OK || hr == S_FALSE) {
        d->wasapi_com_init = 1;
    } else if (hr != RPC_E_CHANGED_MODE) {
        return 0;
    }

    d->wasapi_event = CreateEventA(NULL, FALSE, FALSE, NULL);
    if (!d->wasapi_event) {
        ban_wasapi_cleanup(d);
        return 0;
    }

    if (!ban_wasapi_open_stream(d)) {
        ban_wasapi_cleanup(d);
        return 0;
    }

    d->running = 1;
    d->thread = CreateThread(NULL, 0, ban_wasapi_thread, d, 0, NULL);
    if (!d->thread) {
        d->running = 0;
        ban_wasapi_cleanup(d);
        return 0;
    }

    d->has_hw = 1;
    d->backend_code = BAN_BACKEND_WASAPI;
    return 1;
}

static DWORD WINAPI ban_win32_thread(LPVOID arg) {
    BanDevice *d = (BanDevice *)arg;
    float fbuf[BAN_PERIOD_FRAMES * 2u];

    while (d->running) {
        int submitted = 0;
        for (int i = 0; i < 3; ++i) {
            if (!(d->wave_hdrs[i].dwFlags & WHDR_INQUEUE)) {
                ban_mutex_lock(&d->mu);
                ban_mix_internal(d, d->sample_rate, fbuf, BAN_PERIOD_FRAMES);
                ban_mutex_unlock(&d->mu);
                ban_float_to_s16(fbuf, d->wave_bufs[i], BAN_PERIOD_FRAMES * 2u);
                waveOutWrite(d->wave_out, &d->wave_hdrs[i], sizeof(WAVEHDR));
                submitted = 1;
            }
        }
        if (!submitted) {
            WaitForSingleObject(d->wave_event, 20);
        }
    }
    return 0;
}

#endif

uint64_t ban_init(uint32_t open_hw) {
    BanDevice *d = (BanDevice *)calloc(1, sizeof(BanDevice));
    if (!d) return 0;
    ban_mutex_init(&d->mu);
    d->sample_rate = BAN_SAMPLE_RATE;
    d->next_voice = 1u;
    d->next_clip = 1u;
    d->voice_seq = 1u;
    d->master_gain = 1.0f;
    d->bus_gain[0] = 1.0f;
    d->bus_gain[1] = 0.7f;
    d->bus_gain[2] = 1.0f;
    d->bus_gain[3] = 1.0f;
    d->backend_code = BAN_BACKEND_HEADLESS;

    if (open_hw) {
#ifdef __linux__
        if (ban_should_try_pulse() && ban_load_pulse_api(&d->pa)) {
            d->pa_stream = ban_pulse_open_stream(d);
            if (d->pa_stream) {
                d->has_hw = 1;
                d->backend_code = BAN_BACKEND_PIPEWIRE;
                d->running = 1;
                if (pthread_create(&d->thread, NULL, ban_pulse_thread, d) != 0) {
                    d->running = 0;
                    d->has_hw = 0;
                    d->backend_code = BAN_BACKEND_HEADLESS;
                    d->pa.simple_free(d->pa_stream);
                    d->pa_stream = NULL;
                }
            }
            if (!d->has_hw && d->pa.lib) {
                dlclose(d->pa.lib);
                memset(&d->pa, 0, sizeof(d->pa));
            }
        }
        if (!d->has_hw) {
            snd_pcm_t *pcm = ban_alsa_open_pcm(d);
            if (pcm) {
                d->pcm = pcm;
                d->has_hw = 1;
                d->backend_code = BAN_BACKEND_ALSA;
                d->running = 1;
                if (pthread_create(&d->thread, NULL, ban_alsa_thread, d) != 0) {
                    d->running = 0;
                    d->has_hw = 0;
                    d->backend_code = BAN_BACKEND_HEADLESS;
                    snd_pcm_close(pcm);
                    d->pcm = NULL;
                }
            }
        }

#elif defined(__APPLE__)
        if (ban_start_queue(d)) {
            d->has_hw = 1;
            d->backend_code = BAN_BACKEND_COREAUDIO;
        }

#elif defined(_WIN32)
        if (!ban_wasapi_init(d)) {
            WAVEFORMATEX wfx;
            memset(&wfx, 0, sizeof(wfx));
            wfx.wFormatTag = WAVE_FORMAT_PCM;
            wfx.nChannels = 2;
            wfx.nSamplesPerSec = BAN_SAMPLE_RATE;
            wfx.wBitsPerSample = 16;
            wfx.nBlockAlign = 4;
            wfx.nAvgBytesPerSec = BAN_SAMPLE_RATE * 4;

            d->wave_event = CreateEventA(NULL, FALSE, FALSE, NULL);
            if (d->wave_event &&
                waveOutOpen(&d->wave_out, WAVE_MAPPER, &wfx, (DWORD_PTR)d->wave_event, 0, CALLBACK_EVENT) == MMSYSERR_NOERROR) {
                for (int i = 0; i < 3; ++i) {
                    memset(&d->wave_hdrs[i], 0, sizeof(WAVEHDR));
                    d->wave_hdrs[i].lpData = (LPSTR)d->wave_bufs[i];
                    d->wave_hdrs[i].dwBufferLength = sizeof(d->wave_bufs[i]);
                    waveOutPrepareHeader(d->wave_out, &d->wave_hdrs[i], sizeof(WAVEHDR));
                }
                d->running = 1;
                d->thread = CreateThread(NULL, 0, ban_win32_thread, d, 0, NULL);
                if (d->thread) {
                    d->has_hw = 1;
                    d->backend_code = BAN_BACKEND_WINMM;
                } else {
                    d->running = 0;
                    for (int i = 0; i < 3; ++i) {
                        waveOutUnprepareHeader(d->wave_out, &d->wave_hdrs[i], sizeof(WAVEHDR));
                    }
                    waveOutClose(d->wave_out);
                    d->wave_out = NULL;
                    CloseHandle(d->wave_event);
                    d->wave_event = NULL;
                }
            } else if (d->wave_event) {
                CloseHandle(d->wave_event);
                d->wave_event = NULL;
            }
        }
#endif
    }
    return (uint64_t)(uintptr_t)d;
}

void ban_shutdown(uint64_t dev_h) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return;
#ifdef __linux__
    if (d->running) {
        d->running = 0;
        pthread_join(d->thread, NULL);
    }
    if (d->pa_stream) {
        d->pa.simple_free(d->pa_stream);
        d->pa_stream = NULL;
    }
    if (d->pa.lib) {
        dlclose(d->pa.lib);
        memset(&d->pa, 0, sizeof(d->pa));
    }
    if (d->pcm) {
        snd_pcm_drop(d->pcm);
        snd_pcm_close(d->pcm);
        d->pcm = NULL;
    }
#elif defined(__APPLE__)
    if (d->queue) {
        AudioQueueStop(d->queue, true);
        AudioQueueDispose(d->queue, true);
        d->queue = NULL;
    }
#elif defined(_WIN32)
    if (d->running) {
        d->running = 0;
        if (d->wasapi_event) SetEvent(d->wasapi_event);
        if (d->wave_event) SetEvent(d->wave_event);
        if (d->thread) {
            WaitForSingleObject(d->thread, 2000);
            CloseHandle(d->thread);
            d->thread = NULL;
        }
    }
    ban_wasapi_cleanup(d);
    if (d->wave_out) {
        waveOutReset(d->wave_out);
        for (int i = 0; i < 3; ++i) {
            waveOutUnprepareHeader(d->wave_out, &d->wave_hdrs[i], sizeof(WAVEHDR));
        }
        waveOutClose(d->wave_out);
        d->wave_out = NULL;
    }
    if (d->wave_event) {
        CloseHandle(d->wave_event);
        d->wave_event = NULL;
    }
#endif
    for (int i = 0; i < BAN_MAX_CLIPS; ++i) {
        free(d->clips[i].samples);
        d->clips[i].samples = NULL;
    }
    for (int si = 0; si < BAN_MAX_STREAMS; ++si) {
        free(d->streams[si].ring_l);
        free(d->streams[si].ring_r);
        d->streams[si].ring_l = NULL;
        d->streams[si].ring_r = NULL;
    }
    for (int b = 0; b < BAN_MAX_BUSES; ++b) {
        free(d->bus_fx[b].delay_l);
        free(d->bus_fx[b].delay_r);
        d->bus_fx[b].delay_l = NULL;
        d->bus_fx[b].delay_r = NULL;
    }
    free(d->host_clips);
    ban_mutex_destroy(&d->mu);
    free(d);
}

uint32_t ban_has_hardware(uint64_t dev_h) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    ban_mutex_lock(&d->mu);
    uint32_t hw = (uint32_t)d->has_hw;
    ban_mutex_unlock(&d->mu);
    return hw;
}

uint32_t ban_backend_code(uint64_t dev_h) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return BAN_BACKEND_HEADLESS;
    ban_mutex_lock(&d->mu);
    uint32_t code = d->backend_code;
    ban_mutex_unlock(&d->mu);
    return code;
}

uint32_t ban_play_bus(uint64_t dev_h, uint32_t sound_id, float freq_hz, float gain, float pan, float duration_sec, uint32_t looping, uint32_t bus) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    freq_hz = ban_sanitize_clamp(freq_hz, 0.0f, 24000.0f, 0.0f);
    gain = ban_sanitize_clamp(gain, 0.0f, 4.0f, 0.0f);
    pan = ban_sanitize_clamp(pan, -1.0f, 1.0f, 0.0f);
    if (!isfinite(duration_sec) || duration_sec < 0.0f) duration_sec = 0.0f;
    ban_mutex_lock(&d->mu);
    int slot = ban_alloc_voice_slot_locked(d, looping, gain);
    if (slot < 0) {
        ban_mutex_unlock(&d->mu);
        return 0u;
    }
    uint32_t id = d->next_voice++;
    if (d->next_voice == 0u) d->next_voice = 1u;
    d->total_played += 1u;
    BanVoice *v = &d->voices[slot];
    memset(v, 0, sizeof(*v));
    v->id = id;
    v->active = 1u;
    v->paused = 0u;
    v->is_clip = 0u;
    v->sound_id = sound_id;
    v->bus = bus < BAN_MAX_BUSES ? bus : 0u;
    v->start_seq = d->voice_seq++;
    v->freq_hz = freq_hz;
    v->gain = gain;
    v->pan = pan;
    v->pitch = 1.0f;
    v->duration_sec = duration_sec;
    v->elapsed_frames = 0u;
    v->looping = looping;
    v->wave_kind = sound_id % 4u;
    ban_mutex_unlock(&d->mu);
    return id;
}

uint32_t ban_upload_clip(uint64_t dev_h, const float *samples, size_t sample_len, uint32_t sample_rate, uint32_t channels) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || !samples || sample_len == 0) return 0u;
    if (channels == 0u) channels = 1u;
    if (sample_rate == 0u) sample_rate = BAN_SAMPLE_RATE;
    size_t num_frames = sample_len / (size_t)channels;
    if (num_frames == 0) return 0u;

    /* Allocate and copy PCM outside the audio mutex so uploads never stall the callback. */
    float *copy = (float *)malloc(sample_len * sizeof(float));
    if (!copy) return 0u;
    for (size_t i = 0; i < sample_len; ++i) {
        copy[i] = isfinite(samples[i]) ? samples[i] : 0.0f;
    }

    ban_mutex_lock(&d->mu);
    int slot = -1;
    for (int i = 0; i < BAN_MAX_CLIPS; ++i) {
        if (!d->clips[i].in_use) { slot = i; break; }
    }
    if (slot < 0 || d->next_clip == 0u || d->next_clip >= UINT32_MAX) {
        ban_mutex_unlock(&d->mu);
        free(copy);
        return 0u;
    }
    uint32_t cid = d->next_clip++;
    d->clips[slot].id = cid;
    d->clips[slot].in_use = 1u;
    d->clips[slot].sample_rate = sample_rate;
    d->clips[slot].channels = channels;
    d->clips[slot].num_frames = num_frames;
    d->clips[slot].samples = copy;
    ban_mutex_unlock(&d->mu);
    return cid;
}

void ban_unload_clip(uint64_t dev_h, uint32_t clip_id) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || clip_id == 0u) return;
    float *old_samples = NULL;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (d->voices[i].active && d->voices[i].is_clip && d->voices[i].clip_id == clip_id) {
            ban_end_voice_locked(d, &d->voices[i]);
        }
    }
    ban_remove_host_clip_locked(d, clip_id);
    for (int b = 0; b < BAN_MAX_BUSES; ++b) {
        if (d->tracks[b].active && d->tracks[b].track_id == clip_id) {
            memset(&d->tracks[b], 0, sizeof(d->tracks[b]));
        }
    }
    for (int i = 0; i < BAN_MAX_CLIPS; ++i) {
        if (d->clips[i].in_use && d->clips[i].id == clip_id) {
            old_samples = d->clips[i].samples;
            memset(&d->clips[i], 0, sizeof(d->clips[i]));
            break;
        }
    }
    ban_mutex_unlock(&d->mu);
    free(old_samples);
}

uint64_t ban_drain_ended_voices(uint64_t dev_h, uint32_t *out, size_t out_len) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || !out) return 0u;
    ban_mutex_lock(&d->mu);
    uint64_t n = 0u;
    while (n < out_len && d->ended_count > 0u) {
        out[n++] = d->ended[d->ended_head];
        d->ended_head = (d->ended_head + 1u) % BAN_MAX_ENDED;
        d->ended_count -= 1u;
    }
    ban_mutex_unlock(&d->mu);
    return n;
}

uint32_t ban_clip_readiness(uint64_t dev_h, uint32_t clip_id) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return BAN_CLIP_MISSING;
    ban_mutex_lock(&d->mu);
    uint32_t readiness = ban_find_clip(d, clip_id) ? BAN_CLIP_READY : BAN_CLIP_MISSING;
    for (size_t i = 0; i < d->host_clip_count; ++i) {
        if (d->host_clips[i].id == clip_id) {
            readiness = d->host_clips[i].readiness;
            break;
        }
    }
    ban_mutex_unlock(&d->mu);
    return readiness;
}

uint32_t ban_register_host_clip(uint64_t dev_h, uint32_t clip_id, uint32_t readiness) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || clip_id == 0u || clip_id > BAN_MAX_HOST_CLIP_ID) return 0u;
    uint32_t ok = 1u;
    ban_mutex_lock(&d->mu);
    if (clip_id >= d->next_clip) d->next_clip = clip_id + 1u;
    ban_remove_host_clip_locked(d, clip_id);
    if (readiness != BAN_CLIP_MISSING || ban_find_clip(d, clip_id)) {
        if (d->host_clip_count == d->host_clip_cap) {
            size_t cap = d->host_clip_cap ? d->host_clip_cap * 2u : 16u;
            BanHostClip *grown = (BanHostClip *)realloc(d->host_clips, cap * sizeof(*grown));
            if (grown) {
                d->host_clips = grown;
                d->host_clip_cap = cap;
            } else {
                ok = 0u;
            }
        }
        if (ok) {
            d->host_clips[d->host_clip_count].id = clip_id;
            d->host_clips[d->host_clip_count].readiness = readiness;
            d->host_clip_count += 1u;
        }
    }
    ban_mutex_unlock(&d->mu);
    return ok;
}

uint32_t ban_play_clip(uint64_t dev_h, uint32_t clip_id, float gain, float pan, float pitch, uint32_t bus, uint32_t looping, float start_sec, float duration_sec, float delay_sec) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    if (!isfinite(delay_sec) || delay_sec < 0.0f) return 0u;
    if (delay_sec > 3600.0f) delay_sec = 3600.0f;
    gain = ban_sanitize_clamp(gain, 0.0f, 4.0f, 0.0f);
    pan = ban_sanitize_clamp(pan, -1.0f, 1.0f, 0.0f);
    pitch = ban_sanitize_clamp(pitch, 0.05f, 8.0f, 1.0f);
    if (!isfinite(start_sec) || start_sec < 0.0f) start_sec = 0.0f;
    if (!isfinite(duration_sec) || duration_sec < 0.0f) duration_sec = 0.0f;
    ban_mutex_lock(&d->mu);
    const BanClip *clip = ban_find_clip(d, clip_id);
    if (!clip) {
        ban_mutex_unlock(&d->mu);
        return 0u;
    }
    int slot = ban_alloc_voice_slot_locked(d, looping, gain);
    if (slot < 0) {
        ban_mutex_unlock(&d->mu);
        return 0u;
    }
    uint32_t id = d->next_voice++;
    if (d->next_voice == 0u) d->next_voice = 1u;
    d->total_played += 1u;
    BanVoice *v = &d->voices[slot];
    memset(v, 0, sizeof(*v));
    v->id = id;
    v->active = 1u;
    v->paused = 0u;
    v->is_clip = 1u;
    v->clip_id = clip_id;
    v->bus = bus < BAN_MAX_BUSES ? bus : 0u;
    v->start_seq = d->voice_seq++;
    v->gain = gain;
    v->pan = pan;
    v->pitch = pitch;
    v->region_start = ban_sec_to_frame(start_sec, clip);
    v->region_end = clip->num_frames;
    if (duration_sec > 0.0f) {
        size_t len = ban_sec_to_frame(duration_sec, clip);
        if (len == 0u) len = 1u;
        if (len < clip->num_frames - v->region_start) v->region_end = v->region_start + len;
    }
    v->playhead_frames = (double)v->region_start;
    v->delay_pending_sec = (double)delay_sec;
    v->delay_frames = 0u;
    v->looping = looping;
    ban_mutex_unlock(&d->mu);
    return id;
}

void ban_pause_voice(uint64_t dev_h, uint32_t voice_id) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || voice_id == 0u) return;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (d->voices[i].active && d->voices[i].id == voice_id) {
            d->voices[i].paused = 1u;
        }
    }
    ban_mutex_unlock(&d->mu);
}

void ban_resume_voice(uint64_t dev_h, uint32_t voice_id) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || voice_id == 0u) return;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (d->voices[i].active && d->voices[i].id == voice_id) {
            d->voices[i].paused = 0u;
        }
    }
    ban_mutex_unlock(&d->mu);
}

void ban_set_voice_params(uint64_t dev_h, uint32_t voice_id, float gain, float pan, float pitch) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || voice_id == 0u) return;
    if (!isfinite(gain) || !isfinite(pan) || !isfinite(pitch)) return;
    if (gain < 0.0f) gain = 0.0f;
    if (gain > 4.0f) gain = 4.0f;
    if (pan < -1.0f) pan = -1.0f;
    if (pan > 1.0f) pan = 1.0f;
    if (pitch < 0.05f) pitch = 0.05f;
    if (pitch > 8.0f) pitch = 8.0f;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (d->voices[i].active && d->voices[i].id == voice_id) {
            d->voices[i].gain = gain;
            d->voices[i].pan = pan;
            d->voices[i].pitch = pitch;
            d->voices[i].fade_active = 0u;
        }
    }
    ban_mutex_unlock(&d->mu);
}

void ban_seek_voice(uint64_t dev_h, uint32_t voice_id, uint64_t frame_pos) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || voice_id == 0u) return;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        BanVoice *v = &d->voices[i];
        if (!v->active || v->id != voice_id) continue;
        if (!v->is_clip) {
            v->elapsed_frames = frame_pos;
            double freq = (double)ban_sanitize_clamp(v->freq_hz, 0.0f, 24000.0f, 0.0f) *
                          (double)ban_sanitize_clamp(v->pitch, 0.05f, 8.0f, 1.0f);
            uint32_t sr = d->sample_rate > 0u ? d->sample_rate : BAN_SAMPLE_RATE;
            v->elapsed_sec = (double)frame_pos / (double)sr;
            double p = v->elapsed_sec * freq;
            v->osc_phase = isfinite(p) ? (p - floor(p)) : 0.0;
        } else {
            uint64_t start = (uint64_t)v->region_start;
            uint64_t end = (uint64_t)v->region_end;
            if (end > start) {
                uint64_t pos = frame_pos;
                if (pos < start) {
                    pos = start;
                } else if (v->looping) {
                    pos = start + (pos - start) % (end - start);
                } else if (pos > end) {
                    pos = end;
                }
                v->playhead_frames = (double)pos;
            }
        }
    }
    ban_mutex_unlock(&d->mu);
}

void ban_fade_voice(uint64_t dev_h, uint32_t voice_id, float target_gain, uint32_t duration_ms) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || voice_id == 0u || !isfinite(target_gain)) return;
    if (target_gain < 0.0f) target_gain = 0.0f;
    if (target_gain > 4.0f) target_gain = 4.0f;
    double dur_sec = (double)duration_ms * 0.001;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        BanVoice *v = &d->voices[i];
        if (!v->active || v->id != voice_id) continue;
        if (duration_ms == 0u) {
            v->gain = target_gain;
            v->fade_active = 0u;
        } else {
            v->fade_start_gain = v->gain;
            v->fade_target_gain = target_gain;
            v->fade_elapsed_sec = 0.0;
            v->fade_duration_sec = dur_sec;
            v->fade_active = 1u;
        }
    }
    ban_mutex_unlock(&d->mu);
}

uint32_t ban_voice_state(uint64_t dev_h, uint32_t voice_id) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || voice_id == 0u) return 0u;
    uint32_t state = 0u;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (d->voices[i].active && d->voices[i].id == voice_id) {
            state = d->voices[i].paused ? 2u : 1u;
            break;
        }
    }
    ban_mutex_unlock(&d->mu);
    return state;
}

double ban_clock_sec(uint64_t dev_h) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return 0.0;
    ban_mutex_lock(&d->mu);
    double c = d->clock_sec;
    ban_mutex_unlock(&d->mu);
    return c;
}

double ban_voice_position(uint64_t dev_h, uint32_t voice_id) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || voice_id == 0u) return -1.0;
    double pos = -1.0;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        BanVoice *v = &d->voices[i];
        if (!v->active || v->id != voice_id) continue;
        if (!v->is_clip) {
            pos = v->elapsed_sec;
        } else {
            const BanClip *clip = ban_find_clip(d, v->clip_id);
            if (clip && clip->sample_rate > 0u) {
                pos = v->playhead_frames / (double)clip->sample_rate;
            } else {
                pos = 0.0;
            }
        }
        break;
    }
    ban_mutex_unlock(&d->mu);
    return pos;
}

void ban_stop_bus(uint64_t dev_h, uint32_t bus) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || bus >= BAN_MAX_BUSES) return;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (d->voices[i].active && d->voices[i].bus == bus) {
            d->voices[i].active = 0u;
        }
    }
    ban_mutex_unlock(&d->mu);
}

void ban_push_stream_pcm(uint64_t dev_h, uint32_t stream_id, const float *samples, size_t sample_len, uint32_t channels, uint32_t sample_rate) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || stream_id == 0u) return;
    if (!samples || sample_len == 0u) {
        ban_mutex_lock(&d->mu);
        for (int i = 0; i < BAN_MAX_STREAMS; ++i) {
            if (d->streams[i].in_use && d->streams[i].stream_id == stream_id) {
                d->streams[i].in_use = 0u;
                d->streams[i].stream_id = 0u;
                d->streams[i].read_pos = 0u;
                d->streams[i].write_pos = 0u;
                d->streams[i].count = 0u;
                d->streams[i].frac_pos = 0.0;
                break;
            }
        }
        ban_mutex_unlock(&d->mu);
        return;
    }

    if (channels == 0u) channels = 1u;
    if (sample_rate == 0u) sample_rate = BAN_SAMPLE_RATE;
    size_t in_frames = sample_len / (size_t)channels;
    if (in_frames == 0u) return;

    float *new_l = NULL;
    float *new_r = NULL;
    int need_alloc = 1;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_STREAMS; ++i) {
        if (d->streams[i].in_use && d->streams[i].stream_id == stream_id && d->streams[i].ring_l && d->streams[i].ring_r) {
            need_alloc = 0;
            break;
        }
    }
    ban_mutex_unlock(&d->mu);

    if (need_alloc) {
        new_l = (float *)calloc(BAN_STREAM_CAP_FRAMES, sizeof(float));
        new_r = (float *)calloc(BAN_STREAM_CAP_FRAMES, sizeof(float));
        if (!new_l || !new_r) {
            free(new_l);
            free(new_r);
            return;
        }
    }

    ban_mutex_lock(&d->mu);
    BanStream *st = NULL;
    for (int i = 0; i < BAN_MAX_STREAMS; ++i) {
        if (d->streams[i].in_use && d->streams[i].stream_id == stream_id) {
            st = &d->streams[i];
            break;
        }
    }
    if (!st) {
        for (int i = 0; i < BAN_MAX_STREAMS; ++i) {
            if (!d->streams[i].in_use) {
                st = &d->streams[i];
                st->in_use = 1u;
                st->stream_id = stream_id;
                st->read_pos = 0u;
                st->write_pos = 0u;
                st->count = 0u;
                st->frac_pos = 0.0;
                break;
            }
        }
    }
    if (st) {
        if (!st->ring_l && new_l && new_r) {
            st->ring_l = new_l;
            st->ring_r = new_r;
            new_l = NULL;
            new_r = NULL;
        }
        if (st->ring_l && st->ring_r) {
            st->sample_rate = sample_rate;
            for (size_t f = 0; f < in_frames; ++f) {
                float sl = samples[f * channels];
                float sr_s = (channels == 1u) ? sl : samples[f * channels + 1u];
                if (!isfinite(sl)) sl = 0.0f;
                if (!isfinite(sr_s)) sr_s = 0.0f;
                if (st->count >= BAN_STREAM_CAP_FRAMES) {
                    st->read_pos = (st->read_pos + 1u) % BAN_STREAM_CAP_FRAMES;
                    st->count -= 1u;
                }
                st->ring_l[st->write_pos] = sl;
                st->ring_r[st->write_pos] = sr_s;
                st->write_pos = (st->write_pos + 1u) % BAN_STREAM_CAP_FRAMES;
                st->count += 1u;
            }
        }
    }
    ban_mutex_unlock(&d->mu);
    free(new_l);
    free(new_r);
}

void ban_set_track(uint64_t dev_h, uint32_t bus, uint32_t track_id, float gain) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || bus >= BAN_MAX_BUSES || !isfinite(gain)) return;
    ban_mutex_lock(&d->mu);
    BanTrack *tr = &d->tracks[bus];
    if (track_id == 0u || gain <= 0.0f) {
        memset(tr, 0, sizeof(*tr));
    } else {
        if (gain > 2.0f) gain = 2.0f;
        if (tr->active && tr->track_id == track_id) {
            tr->gain = gain;
        } else {
            tr->active = 1u;
            tr->track_id = track_id;
            tr->gain = gain;
            tr->phase = 0.0;
            tr->playhead_frames = 0.0;
        }
    }
    ban_mutex_unlock(&d->mu);
}

void ban_set_bus_effect(uint64_t dev_h, uint32_t bus, uint32_t kind, float p0, float p1, float p2) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || bus >= BAN_MAX_BUSES) return;
    if (kind == BAN_FX_LOWPASS && !isfinite(p0)) return;
    if (kind == BAN_FX_DELAY && (!isfinite(p0) || !isfinite(p1) || !isfinite(p2))) return;
    float *new_dl = NULL;
    float *new_dr = NULL;
    float *old_dl = NULL;
    float *old_dr = NULL;
    uint32_t need_cap = 0u;
    if (kind == BAN_FX_DELAY) {
        ban_mutex_lock(&d->mu);
        uint32_t sr = d->sample_rate > 0u ? d->sample_rate : BAN_SAMPLE_RATE;
        need_cap = ban_delay_frames_for(p0, sr) + 1u;
        int need_alloc = (d->bus_fx[bus].delay_l == NULL || d->bus_fx[bus].delay_r == NULL || d->bus_fx[bus].delay_cap < need_cap);
        ban_mutex_unlock(&d->mu);
        if (need_alloc) {
            new_dl = (float *)calloc(need_cap, sizeof(float));
            new_dr = (float *)calloc(need_cap, sizeof(float));
            if (!new_dl || !new_dr) {
                free(new_dl);
                free(new_dr);
                new_dl = NULL;
                new_dr = NULL;
            }
        }
    }
    ban_mutex_lock(&d->mu);
    BanBusFx *fx = &d->bus_fx[bus];
    fx->kind = kind;
    fx->p0 = p0;
    fx->p1 = p1;
    fx->p2 = p2;
    fx->lp_l = 0.0f;
    fx->lp_r = 0.0f;
    fx->delay_pos = 0u;
    if (kind == BAN_FX_DELAY) {
        if (new_dl && new_dr) {
            old_dl = fx->delay_l;
            old_dr = fx->delay_r;
            fx->delay_l = new_dl;
            fx->delay_r = new_dr;
            fx->delay_cap = need_cap;
            new_dl = NULL;
            new_dr = NULL;
        } else if (fx->delay_l && fx->delay_r && fx->delay_cap > 0u) {
            memset(fx->delay_l, 0, (size_t)fx->delay_cap * sizeof(float));
            memset(fx->delay_r, 0, (size_t)fx->delay_cap * sizeof(float));
        }
    } else {
        old_dl = fx->delay_l;
        old_dr = fx->delay_r;
        fx->delay_l = NULL;
        fx->delay_r = NULL;
        fx->delay_cap = 0u;
    }
    ban_mutex_unlock(&d->mu);
    free(old_dl);
    free(old_dr);
    free(new_dl);
    free(new_dr);
}

void ban_stop(uint64_t dev_h, uint32_t voice_id) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return;
    ban_mutex_lock(&d->mu);
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (d->voices[i].active && d->voices[i].id == voice_id) {
            d->voices[i].active = 0u;
        }
    }
    ban_mutex_unlock(&d->mu);
}

void ban_set_master_gain(uint64_t dev_h, float gain) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || !isfinite(gain)) return;
    if (gain < 0.0f) gain = 0.0f;
    if (gain > 2.0f) gain = 2.0f;
    ban_mutex_lock(&d->mu);
    d->master_gain = gain;
    ban_mutex_unlock(&d->mu);
}

void ban_set_bus_gain(uint64_t dev_h, uint32_t bus, float gain) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || bus >= BAN_MAX_BUSES || !isfinite(gain)) return;
    if (gain < 0.0f) gain = 0.0f;
    if (gain > 2.0f) gain = 2.0f;
    ban_mutex_lock(&d->mu);
    d->bus_gain[bus] = gain;
    ban_mutex_unlock(&d->mu);
}

uint64_t ban_active_voices(uint64_t dev_h) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    ban_mutex_lock(&d->mu);
    uint64_t c = 0u;
    for (int i = 0; i < BAN_MAX_VOICES; ++i) {
        if (d->voices[i].active) c += 1u;
    }
    ban_mutex_unlock(&d->mu);
    return c;
}

uint64_t ban_total_played(uint64_t dev_h) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d) return 0u;
    ban_mutex_lock(&d->mu);
    uint64_t t = d->total_played;
    ban_mutex_unlock(&d->mu);
    return t;
}

uint64_t ban_mix_block(uint64_t dev_h, uint32_t sample_rate, float *out_stereo, size_t out_len) {
    BanDevice *d = (BanDevice *)(uintptr_t)dev_h;
    if (!d || !out_stereo || out_len < 2) return 0u;
    uint32_t need[BAN_MAX_BUSES] = {0u, 0u, 0u, 0u};
    int any_need = 0;
    ban_mutex_lock(&d->mu);
    for (int b = 0; b < BAN_MAX_BUSES; ++b) {
        BanBusFx *fx = &d->bus_fx[b];
        if (fx->kind == BAN_FX_DELAY) {
            uint32_t req = ban_delay_frames_for(fx->p0, sample_rate) + 1u;
            if (!fx->delay_l || !fx->delay_r || fx->delay_cap < req) {
                need[b] = req;
                any_need = 1;
            }
        }
    }
    ban_mutex_unlock(&d->mu);

    float *new_dl[BAN_MAX_BUSES] = {NULL, NULL, NULL, NULL};
    float *new_dr[BAN_MAX_BUSES] = {NULL, NULL, NULL, NULL};
    float *old_dl[BAN_MAX_BUSES] = {NULL, NULL, NULL, NULL};
    float *old_dr[BAN_MAX_BUSES] = {NULL, NULL, NULL, NULL};
    if (any_need) {
        for (int b = 0; b < BAN_MAX_BUSES; ++b) {
            if (need[b] > 0u) {
                new_dl[b] = (float *)calloc(need[b], sizeof(float));
                new_dr[b] = (float *)calloc(need[b], sizeof(float));
                if (!new_dl[b] || !new_dr[b]) {
                    free(new_dl[b]);
                    free(new_dr[b]);
                    new_dl[b] = NULL;
                    new_dr[b] = NULL;
                }
            }
        }
    }

    ban_mutex_lock(&d->mu);
    if (any_need) {
        for (int b = 0; b < BAN_MAX_BUSES; ++b) {
            BanBusFx *fx = &d->bus_fx[b];
            if (fx->kind == BAN_FX_DELAY && new_dl[b] && new_dr[b] &&
                (!fx->delay_l || !fx->delay_r || fx->delay_cap < need[b])) {
                old_dl[b] = fx->delay_l;
                old_dr[b] = fx->delay_r;
                fx->delay_l = new_dl[b];
                fx->delay_r = new_dr[b];
                fx->delay_cap = need[b];
                fx->delay_pos = 0u;
                new_dl[b] = NULL;
                new_dr[b] = NULL;
            }
        }
    }
    uint64_t frames = ban_mix_internal(d, sample_rate, out_stereo, (uint64_t)(out_len / 2u));
    ban_mutex_unlock(&d->mu);

    for (int b = 0; b < BAN_MAX_BUSES; ++b) {
        free(old_dl[b]);
        free(old_dr[b]);
        free(new_dl[b]);
        free(new_dr[b]);
    }
    return frames;
}
