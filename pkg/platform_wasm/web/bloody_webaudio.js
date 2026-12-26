export const AUDIO_OP = Object.freeze({
  PLAY_TONE: 1,
  PLAY_CLIP: 2,
  STOP_VOICE: 3,
  SET_MASTER: 4,
  SET_BUS_FX: 5,
  DEFINE_CLIP: 6,
  SET_BUS_GAIN: 7,
  SET_TRACK: 8,
  UNLOAD_CLIP: 9,
  PAUSE_VOICE: 10,
  RESUME_VOICE: 11,
  SET_VOICE_PARAMS: 12,
  SEEK_VOICE: 13,
  FADE_VOICE: 14,
  PUSH_STREAM_PCM: 15,
  STOP_BUS: 16,
});

const AUDIO_OP_MIN_PAYLOAD = Object.freeze({
  [AUDIO_OP.PLAY_TONE]: 32,
  [AUDIO_OP.PLAY_CLIP]: 36,
  [AUDIO_OP.STOP_VOICE]: 4,
  [AUDIO_OP.SET_MASTER]: 4,
  [AUDIO_OP.SET_BUS_FX]: 20,
  [AUDIO_OP.DEFINE_CLIP]: 12,
  [AUDIO_OP.SET_BUS_GAIN]: 8,
  [AUDIO_OP.SET_TRACK]: 12,
  [AUDIO_OP.UNLOAD_CLIP]: 4,
  [AUDIO_OP.PAUSE_VOICE]: 4,
  [AUDIO_OP.RESUME_VOICE]: 4,
  [AUDIO_OP.SET_VOICE_PARAMS]: 16,
  [AUDIO_OP.SEEK_VOICE]: 12,
  [AUDIO_OP.FADE_VOICE]: 12,
  [AUDIO_OP.PUSH_STREAM_PCM]: 12,
  [AUDIO_OP.STOP_BUS]: 4,
});

export const CLIP_READINESS = Object.freeze({
  MISSING: 0,
  LOADING: 1,
  READY: 2,
  FAILED: 3,
});

export const AUDIO_UNLOCK_STATE = Object.freeze({
  UNAVAILABLE: "unavailable",
  LOCKED: "locked",
  RUNNING: "running",
  SUSPENDED: "suspended",
});

const BUS_SFX = 0;
const BUS_MUSIC = 1;
const BUS_VOICE = 2;
const BUS_AMBIENT = 3;
const BUS_COUNT = 4;

export const MAX_POLYPHONY = 64;
const PAN_CLAMP = 0.8;
const MAX_ENDED_VOICES = 1024;
const MAX_STREAM_SOURCES = 16;
const MIN_SAMPLE_RATE = 3000;
const MAX_SAMPLE_RATE = 768000;
const MAX_CHANNELS = 32;
const MAX_DELAY_SEC = 5.0;
// Matches native ban_osc in pkg/audio_native/csrc/audio_native_shim.c.
const TONE_WAVEFORMS = Object.freeze(["triangle", "sine", "sawtooth", "square"]);

function finiteOr(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

function clampFinite(v, min, max, fallback) {
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
}

/**
 * Canonical Bloody voice-stealing victim comparator.
 * Silent before audible -> non-looping before looping -> lower gain before higher gain -> older before newer.
 */
export function stealsBefore(a, b) {
  const aSilent = !(a.gain > 0);
  const bSilent = !(b.gain > 0);
  if (aSilent !== bSilent) return aSilent;
  if (a.looping !== b.looping) return !a.looping;
  if (a.gain + 0.001 < b.gain) return true;
  if (b.gain + 0.001 < a.gain) return false;
  return a.voiceId < b.voiceId;
}

export class BloodyWebAudio {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.compressor = null;
    this.buses = [];
    this.busInputs = [];
    this.busDry = [];
    this.busFilters = [];
    this.busDelays = [];
    this.busDelayAux = [];
    this.voices = new Map();
    this.pendingLoops = new Map();
    this.clips = new Map();
    this.tracks = new Map();
    this.busTracks = new Map();
    this.streams = new Map();
    this.endedVoices = [];
    this.decodes = new Map();
    this.onClipReadiness = null;
    this.muted = false;
    this.masterVolume = 1.0;
    this.unlocked = false;
    this.polyphony = 0;
    this._visibilityHooked = false;

    this._cachedBuffer = null;
    this._cachedDV = null;
  }

  /** True when the AudioContext has been unlocked by a user gesture and is currently running. */
  get ready() {
    return Boolean(this.ctx && this.unlocked && this.ctx.state === "running");
  }

  /** Explicit unlock/readiness state: "unavailable", "locked", "running", or "suspended". */
  get unlockState() {
    if (!this.ctx) {
      const AC = globalThis.window?.AudioContext || globalThis.window?.webkitAudioContext;
      return AC ? AUDIO_UNLOCK_STATE.LOCKED : AUDIO_UNLOCK_STATE.UNAVAILABLE;
    }
    if (this.ctx.state === "running") return AUDIO_UNLOCK_STATE.RUNNING;
    if (!this.unlocked) return AUDIO_UNLOCK_STATE.LOCKED;
    return AUDIO_UNLOCK_STATE.SUSPENDED;
  }

  /** Number of looping voices queued while locked and awaiting unlock(). */
  get pendingLoopCount() {
    return this.pendingLoops.size;
  }

  /** Monotonic AudioContext clock in seconds, or 0 before the context is created. */
  get clockSec() {
    return this.ctx ? finiteOr(this.ctx.currentTime, 0) : 0;
  }

  /**
   * Playback position in seconds for an active or pending voice, or -1 when inactive.
   * @param {number} voiceId
   * @returns {number}
   */
  getVoicePosition(voiceId) {
    const pending = this.pendingLoops.get(voiceId);
    if (pending) {
      return pending.kind === "clip" ? finiteOr(pending.startSec, 0) : 0;
    }
    const v = this.voices.get(voiceId);
    if (!v || !this.ctx) return -1;
    const now = this.ctx.currentTime;
    if (v.kind === "clip") {
      if (v.paused) return finiteOr(v.pausedOffset, 0);
      if (now <= v.startTime) return finiteOr(v.startOffset, 0);
      let pos = v.startOffset + (now - v.startTime) * v.pitch;
      if (v.looping && v.buffer) {
        const clipEnd = v.buffer.duration;
        const end = v.durationSec > 0 ? Math.min(clipEnd, v.startSec + v.durationSec) : clipEnd;
        const len = end - v.startSec;
        if (len > 0) pos = v.startSec + (((pos - v.startSec) % len) + len) % len;
      }
      return finiteOr(pos, 0);
    }
    if (v.paused) return finiteOr(v.elapsedSec, 0);
    return finiteOr(v.elapsedSec + Math.max(0, now - v.startTime), 0);
  }

  /**
   * Starts audio output and replays any looping ambient voices preserved before unlock.
   * Call it from the first user gesture. Returns true once the AudioContext is running.
   */
  async unlock() {
    if (!this._ensureContext()) return false;
    if (this.ctx.state === "suspended") await this.ctx.resume();
    if (this.ctx.state !== "running") return false;
    this.unlocked = true;
    this._replayPendingLoops();
    return true;
  }

  _ensureContext() {
    if (this.ctx) return true;
    const AC = globalThis.window?.AudioContext || globalThis.window?.webkitAudioContext;
    if (!AC) return false;
    this.ctx = new AC({ latencyHint: "interactive" });

    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = this.muted ? 0.0 : this.masterVolume;

    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -18;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = 4;
    this.compressor.attack.value = 0.003;
    this.compressor.release.value = 0.18;

    this.masterGain.connect(this.compressor);
    this.compressor.connect(this.ctx.destination);

    for (let i = 0; i < BUS_COUNT; i++) {
      const g = this.ctx.createGain();
      g.gain.value = 1.0;
      g.connect(this.masterGain);
      this.buses.push(g);
      const input = this.ctx.createGain();
      input.gain.value = 1.0;
      const dry = this.ctx.createGain();
      dry.gain.value = 1.0;
      input.connect(dry);
      dry.connect(g);
      this.busInputs.push(input);
      this.busDry.push(dry);
      this.busFilters.push(null);
      this.busDelays.push(null);
      this.busDelayAux.push(null);
    }

    if (typeof document !== "undefined" && !this._visibilityHooked) {
      this._visibilityHooked = true;
      document.addEventListener("visibilitychange", () => {
        if (!this.ctx) return;
        if (document.hidden) {
          if (this.ctx.state === "running") this.ctx.suspend();
        } else if (this.unlocked && this.ctx.state === "suspended") {
          Promise.resolve(this.ctx.resume()).catch(() => {});
        }
      });
    }

    return true;
  }

  /**
   * Returns and clears the ids of voices that ended on their own, were stolen, failed to play, or
   * lost their clip. The host passes each id to audio_api.wasm_audio_mark_voice_ended.
   * @returns {number[]}
   */
  drainEndedVoices() {
    const ended = this.endedVoices;
    this.endedVoices = [];
    return ended;
  }

  /**
   * Sets a callback `(clipId, status)` for every decodeClipFromBytes transition. The host passes
   * both values to audio_api.wasm_audio_set_clip_readiness.
   */
  setClipReadinessCallback(callback) {
    this.onClipReadiness = callback;
  }

  /**
   * Decodes compressed audio (MP3, OGG, AAC, WAV) and registers it under clipId.
   * Reports LOADING, then READY or FAILED, to onReadiness and to the shared callback. When the clip
   * is unloaded or decoded again before this call finishes, the result is discarded unreported.
   * @param {number} clipId
   * @param {ArrayBuffer} arrayBuffer - decodeAudioData detaches this buffer
   * @param {(clipId: number, status: number) => void} [onReadiness]
   * @returns {Promise<AudioBuffer|null>} null when decoding failed or was discarded
   */
  async decodeClipFromBytes(clipId, arrayBuffer, onReadiness) {
    const report = (status) => {
      onReadiness?.(clipId, status);
      this.onClipReadiness?.(clipId, status);
    };
    const token = {};
    this.decodes.set(clipId, token);
    this.clips.delete(clipId);
    report(CLIP_READINESS.LOADING);

    let buffer = null;
    try {
      if (!this._ensureContext()) throw new Error("WebAudio is not available");
      buffer = await this.ctx.decodeAudioData(arrayBuffer);
    } catch (e) {
      console.warn(`bloody_webaudio: clip ${clipId} failed to decode`, e);
    }
    if (this.decodes.get(clipId) !== token) return null;
    this.decodes.delete(clipId);
    if (buffer) this.clips.set(clipId, buffer);
    report(buffer ? CLIP_READINESS.READY : CLIP_READINESS.FAILED);
    return buffer;
  }

  setMuted(muted) {
    this.muted = !!muted;
    if (this.masterGain) {
      this.masterGain.gain.value = this.muted ? 0.0 : this.masterVolume;
    }
    if (!this.muted && this.unlocked && this.ctx && this.ctx.state === "suspended") {
      if (typeof document === "undefined" || !document.hidden) {
        Promise.resolve(this.ctx.resume()).catch(() => {});
      }
    }
  }

  setBusGain(bus, gain) {
    if (!this.ctx || bus >= BUS_COUNT || !this.buses[bus]) return;
    const clamped = clampFinite(gain, 0, 2, this.buses[bus].gain.value);
    this.buses[bus].gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.015);
  }

  registerTrack(trackId, audioBuffer) {
    this.tracks.set(trackId, audioBuffer);
  }

  setTrack(bus, trackId, gain) {
    if (!this.ctx || bus >= BUS_COUNT) return;
    const now = this.ctx.currentTime;
    const clampedGain = clampFinite(gain, 0, 2, 0);
    const prev = this.busTracks.get(bus);
    if (prev) {
      if (prev.trackId === trackId && trackId !== 0) {
        prev.out.gain.setTargetAtTime(clampedGain, now, 0.015);
        return;
      }
      this.busTracks.delete(bus);
      prev.stop(now);
    }
    if (trackId === 0 || clampedGain <= 0) return;
    const fromTrack = this.tracks.has(trackId);
    const buffer = fromTrack ? this.tracks.get(trackId) : this.clips.get(trackId);
    if (!buffer) return;
    const track = this._startBufferTrack(bus, trackId, buffer, clampedGain, now, !fromTrack);
    this.busTracks.set(bus, track);
  }

  createSpatialPanner({ refDistance = 1, maxDistance = 50, rolloffFactor = 1, distanceModel = "inverse" } = {}) {
    if (!this.ctx || typeof this.ctx.createPanner !== "function") return null;
    const p = this.ctx.createPanner();
    p.panningModel = "HRTF";
    p.distanceModel = distanceModel;
    p.refDistance = refDistance;
    p.maxDistance = maxDistance;
    p.rolloffFactor = rolloffFactor;
    return p;
  }

  setListenerPosition(x, y, z, fwdX = 0, fwdY = 0, fwdZ = -1, upX = 0, upY = 1, upZ = 0) {
    if (!this.ctx || !this.ctx.listener) return;
    const l = this.ctx.listener;
    const now = this.ctx.currentTime;
    const px = finiteOr(x, 0), py = finiteOr(y, 0), pz = finiteOr(z, 0);
    const fx = finiteOr(fwdX, 0), fy = finiteOr(fwdY, 0), fz = finiteOr(fwdZ, -1);
    const ux = finiteOr(upX, 0), uy = finiteOr(upY, 1), uz = finiteOr(upZ, 0);
    if (l.positionX) {
      l.positionX.setValueAtTime(px, now);
      l.positionY.setValueAtTime(py, now);
      l.positionZ.setValueAtTime(pz, now);
      l.forwardX.setValueAtTime(fx, now);
      l.forwardY.setValueAtTime(fy, now);
      l.forwardZ.setValueAtTime(fz, now);
      l.upX.setValueAtTime(ux, now);
      l.upY.setValueAtTime(uy, now);
      l.upZ.setValueAtTime(uz, now);
    } else if (typeof l.setPosition === "function") {
      l.setPosition(px, py, pz);
      if (typeof l.setOrientation === "function") {
        l.setOrientation(fx, fy, fz, ux, uy, uz);
      }
    }
  }

  /**
   * Upgrades an active voice's panning stage to a 3D HRTF PannerNode (lazily) and sets its world position.
   */
  setVoicePosition3D(voiceId, x, y, z) {
    const pending = this.pendingLoops.get(voiceId);
    if (pending) {
      pending.pos3d = [finiteOr(x, 0), finiteOr(y, 0), finiteOr(z, 0)];
      return;
    }
    const v = this.voices.get(voiceId);
    if (!v || !this.ctx) return;
    const px = finiteOr(x, 0), py = finiteOr(y, 0), pz = finiteOr(z, 0);
    if (!v.panner3d) {
      const p3 = this.createSpatialPanner();
      if (!p3) return;
      try {
        v.gainNode.disconnect(v.panner);
        v.panner.disconnect();
      } catch (e) {}
      v.gainNode.connect(p3);
      p3.connect(this.busInputs[v.busIdx]);
      v.panner3d = p3;
    }
    const now = this.ctx.currentTime;
    if (v.panner3d.positionX) {
      v.panner3d.positionX.setValueAtTime(px, now);
      v.panner3d.positionY.setValueAtTime(py, now);
      v.panner3d.positionZ.setValueAtTime(pz, now);
    } else if (typeof v.panner3d.setPosition === "function") {
      v.panner3d.setPosition(px, py, pz);
    }
  }

  _ensureViews(memory) {
    if (memory.buffer !== this._cachedBuffer) {
      this._cachedBuffer = memory.buffer;
      this._cachedDV = new DataView(memory.buffer);
    }
  }

  _normGain(gain) {
    return clampFinite(gain, 0, 4, 0) / Math.sqrt(1 + this.polyphony * 0.06);
  }

  _evalVoiceGain(v, now) {
    const tr = v.gainTrack;
    if (!tr) return finiteOr(v.gainNode?.gain.value, 0);
    if (tr.mode === "linear") {
      if (now <= tr.startTime) return finiteOr(tr.startValue, 0);
      if (now >= tr.endTime || tr.endTime <= tr.startTime) return finiteOr(tr.endValue, 0);
      const t = (now - tr.startTime) / (tr.endTime - tr.startTime);
      return finiteOr(tr.startValue + (tr.endValue - tr.startValue) * t, 0);
    }
    if (tr.mode === "target") {
      if (now <= tr.startTime || !(tr.timeConstant > 0)) return finiteOr(tr.startValue, 0);
      return finiteOr(
        tr.targetValue + (tr.startValue - tr.targetValue) * Math.exp(-(now - tr.startTime) / tr.timeConstant),
        0,
      );
    }
    return finiteOr(tr.startValue, 0);
  }

  _clampPan(pan) {
    return clampFinite(pan, -PAN_CLAMP, PAN_CLAMP, 0);
  }

  _stealVoiceIfFull(voiceId, inLoop, inGain) {
    if (!(inGain > 0)) return false;
    if (this.voices.has(voiceId)) {
      const existing = this.voices.get(voiceId);
      existing.stop();
      this._untrackVoice(voiceId);
      return true;
    }
    if (this.polyphony < MAX_POLYPHONY) return true;

    let victimId = null;
    let victim = null;
    for (const [id, v] of this.voices) {
      if (victim === null || stealsBefore(v, victim)) {
        victimId = id;
        victim = v;
      }
    }
    if (victim === null) return false;

    const victimSilent = !(victim.gain > 0);
    const canEvict =
      victimSilent ||
      (inLoop && !victim.looping) ||
      (inLoop === victim.looping && inGain >= victim.gain - 0.001);
    if (!canEvict) return false;

    victim.stop();
    this._endVoice(victimId);
    return true;
  }

  _trackVoice(voiceId, rec) {
    if (this.voices.has(voiceId)) {
      this.voices.set(voiceId, rec);
      return;
    }
    this.polyphony++;
    this.voices.set(voiceId, rec);
  }

  _untrackVoice(voiceId) {
    const v = this.voices.get(voiceId);
    if (v) {
      this.polyphony = Math.max(0, this.polyphony - 1);
      this.voices.delete(voiceId);
    }
  }

  _queueEndedVoice(voiceId) {
    if (this.endedVoices.length >= MAX_ENDED_VOICES) this.endedVoices.shift();
    this.endedVoices.push(voiceId);
  }

  _endVoice(voiceId) {
    if (!this.voices.has(voiceId)) return;
    this._untrackVoice(voiceId);
    this._queueEndedVoice(voiceId);
  }

  _startToneOscillator(rec, fromElapsedSec) {
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const remaining = rec.looping ? Infinity : Math.max(0, rec.durationSec - fromElapsedSec);
    if (!rec.looping && remaining <= 0) {
      this._endVoice(rec.voiceId);
      return;
    }

    const osc = ctx.createOscillator();
    osc.type = rec.oscType;
    const maxFreq = Math.max(20, (ctx.sampleRate || 48000) * 0.49);
    osc.frequency.setValueAtTime(clampFinite(rec.baseFreq * rec.pitch, 20, maxFreq, 440), now);

    const attack = rec.looping ? 0.005 : Math.min(0.005, rec.durationSec * 0.25);
    const decay = Math.min(0.06, rec.durationSec * 0.25);
    const sustain = 0.65;
    const release = Math.min(0.08, rec.durationSec * 0.35);
    const relStart = rec.looping ? Infinity : Math.max(attack + decay, rec.durationSec - release);

    const g = rec.envNode.gain;
    g.cancelScheduledValues(now);
    if (fromElapsedSec <= 0) {
      g.setValueAtTime(0, now);
      g.linearRampToValueAtTime(1, now + attack);
      g.linearRampToValueAtTime(sustain, now + attack + decay);
    } else if (fromElapsedSec < attack && attack > 0) {
      g.setValueAtTime(fromElapsedSec / attack, now);
      g.linearRampToValueAtTime(1, now + (attack - fromElapsedSec));
      g.linearRampToValueAtTime(sustain, now + (attack + decay - fromElapsedSec));
    } else if (fromElapsedSec < attack + decay && decay > 0) {
      const frac = (fromElapsedSec - attack) / decay;
      g.setValueAtTime(1 - frac * (1 - sustain), now);
      g.linearRampToValueAtTime(sustain, now + (attack + decay - fromElapsedSec));
    } else if (!rec.looping && fromElapsedSec > relStart) {
      const relDur = Math.max(0.0001, rec.durationSec - relStart);
      const frac = Math.min(1, (fromElapsedSec - relStart) / relDur);
      g.setValueAtTime(sustain * (1 - frac), now);
    } else {
      g.setValueAtTime(sustain, now);
    }

    if (!rec.looping) {
      if (fromElapsedSec < relStart) {
        g.setValueAtTime(sustain, now + (relStart - fromElapsedSec));
      }
      g.linearRampToValueAtTime(0, now + remaining);
    }

    osc.connect(rec.envNode);
    rec.osc = osc;
    rec.startTime = now;
    rec.elapsedSec = fromElapsedSec;

    osc.start(now);
    if (!rec.looping) {
      osc.stop(now + remaining + 0.05);
      osc.onended = () => {
        if (rec.osc === osc && !rec.paused && !rec.looping) {
          this._endVoice(rec.voiceId);
        }
      };
    }
  }

  _parseTone(dv, off) {
    const maxFreq = Math.max(20, (this.ctx?.sampleRate || 48000) * 0.49);
    return {
      kind: "tone",
      soundId: dv.getUint32(off, true),
      baseFreq: clampFinite(dv.getFloat32(off + 4, true), 20, maxFreq, 440),
      gain: clampFinite(dv.getFloat32(off + 8, true), 0, 4, 0),
      pan: this._clampPan(dv.getFloat32(off + 12, true)),
      durationSec: clampFinite(dv.getFloat32(off + 16, true), 0, 3600, 0),
      looping: dv.getUint32(off + 20, true) !== 0,
      voiceId: dv.getUint32(off + 24, true),
      bus: dv.getUint32(off + 28, true),
      pitch: 1,
      paused: false,
      seekFramePos: null,
      pos3d: null,
    };
  }

  _playTone(dv, off) {
    this._startToneParams(this._parseTone(dv, off));
  }

  _startToneParams(p) {
    const { soundId, baseFreq, gain, pan: clampedPan, durationSec, looping, voiceId, bus } = p;
    if (!looping && durationSec <= 0) {
      this._queueEndedVoice(voiceId);
      return;
    }

    if (!this._stealVoiceIfFull(voiceId, looping, gain)) {
      this._queueEndedVoice(voiceId);
      return;
    }

    const ctx = this.ctx;
    const envNode = ctx.createGain();
    const gainNode = ctx.createGain();
    const initGain = this._normGain(gain);
    gainNode.gain.value = initGain;
    const panner = ctx.createStereoPanner();
    panner.pan.value = clampedPan;

    const busIdx = bus < BUS_COUNT ? bus : BUS_SFX;
    envNode.connect(gainNode);
    gainNode.connect(panner);
    panner.connect(this.busInputs[busIdx]);

    const pitch = clampFinite(p.pitch ?? 1, 0.05, 8, 1);
    const startElapsed = p.seekFramePos != null
      ? Math.max(0, finiteOr(p.seekFramePos / (ctx.sampleRate || 48000), 0))
      : 0;
    const rec = {
      kind: "tone",
      voiceId,
      osc: null,
      oscType: TONE_WAVEFORMS[soundId % 4],
      baseFreq,
      pitch,
      durationSec,
      envNode,
      gainNode,
      panner,
      panner3d: null,
      busIdx,
      looping,
      gain,
      gainTrack: { mode: "set", startTime: ctx.currentTime, startValue: initGain, endTime: ctx.currentTime, endValue: initGain },
      paused: Boolean(p.paused),
      startTime: ctx.currentTime,
      elapsedSec: startElapsed,
      stop: () => {
        if (rec.osc) {
          const o = rec.osc;
          rec.osc = null;
          o.onended = null;
          try { o.stop(); } catch (e) {}
          try { o.disconnect(); } catch (e) {}
        }
      },
    };
    this._trackVoice(voiceId, rec);
    if (!rec.paused) {
      this._startToneOscillator(rec, startElapsed);
    } else {
      envNode.gain.setValueAtTime(0, ctx.currentTime);
    }
    if (p.pos3d) {
      this.setVoicePosition3D(voiceId, p.pos3d[0], p.pos3d[1], p.pos3d[2]);
    }
  }

  _startClipSource(rec, offsetSec, delaySec = 0) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = rec.buffer;
    src.loop = rec.looping;
    src.playbackRate.value = clampFinite(rec.pitch, 0.05, 8, 1);
    src.connect(rec.gainNode);
    let startOff = Math.max(rec.startSec, finiteOr(offsetSec, rec.startSec));
    if (rec.looping) {
      const clipEnd = rec.buffer.duration;
      const end = rec.durationSec > 0 ? Math.min(clipEnd, rec.startSec + rec.durationSec) : clipEnd;
      const len = end - rec.startSec;
      if (len > 0) startOff = rec.startSec + ((startOff - rec.startSec) % len);
      src.loopStart = rec.startSec;
      src.loopEnd = end;
    }
    const clampedDelay = clampFinite(delaySec, 0, 3600, 0);
    const when = clampedDelay > 0 ? ctx.currentTime + clampedDelay : 0;
    rec.src = src;
    rec.startTime = clampedDelay > 0 ? when : ctx.currentTime;
    rec.startOffset = startOff;
    src.onended = () => {
      if (rec.src === src && !rec.paused && !rec.looping) {
        this._endVoice(rec.voiceId);
      }
    };
    if (rec.looping || rec.durationSec === 0) {
      src.start(when, startOff);
    } else {
      src.start(when, startOff, Math.max(0, rec.durationSec - (startOff - rec.startSec)));
    }
  }

  _parseClip(dv, off, plen = 36) {
    return {
      kind: "clip",
      clipId: dv.getUint32(off, true),
      gain: clampFinite(dv.getFloat32(off + 4, true), 0, 4, 0),
      pan: this._clampPan(dv.getFloat32(off + 8, true)),
      pitch: clampFinite(dv.getFloat32(off + 12, true), 0.05, 8, 1),
      bus: dv.getUint32(off + 16, true),
      looping: dv.getUint32(off + 20, true) !== 0,
      voiceId: dv.getUint32(off + 24, true),
      startSec: clampFinite(dv.getFloat32(off + 28, true), 0, 1e9, 0),
      durationSec: clampFinite(dv.getFloat32(off + 32, true), 0, 1e9, 0),
      delaySec: plen >= 40 ? clampFinite(dv.getFloat32(off + 36, true), 0, 3600, 0) : 0,
      paused: false,
      seekFramePos: null,
      pos3d: null,
    };
  }

  _playClip(dv, off, plen) {
    this._startClipParams(this._parseClip(dv, off, plen));
  }

  _startClipParams(p) {
    const { clipId, gain, pan, pitch, bus, looping, voiceId, startSec, durationSec } = p;
    const delaySec = clampFinite(p.delaySec ?? 0, 0, 3600, 0);
    const buf = this.clips.get(clipId);
    // WebAudio ignores an empty loop region and would loop the whole clip instead.
    if (!buf || (looping && startSec >= buf.duration)) {
      this._queueEndedVoice(voiceId);
      return;
    }

    if (!this._stealVoiceIfFull(voiceId, looping, gain)) {
      this._queueEndedVoice(voiceId);
      return;
    }

    const ctx = this.ctx;
    const gainNode = ctx.createGain();
    const initGain = this._normGain(gain);
    gainNode.gain.value = initGain;

    const panner = ctx.createStereoPanner();
    panner.pan.value = pan;

    const busIdx = bus < BUS_COUNT ? bus : BUS_SFX;
    gainNode.connect(panner);
    panner.connect(this.busInputs[busIdx]);

    const seekOffset = p.seekFramePos != null
      ? Math.max(startSec, finiteOr(p.seekFramePos / (buf.sampleRate || 48000), startSec))
      : startSec;
    const rec = {
      kind: "clip",
      voiceId,
      clipId,
      buffer: buf,
      src: null,
      gainNode,
      panner,
      panner3d: null,
      busIdx,
      looping,
      gain,
      gainTrack: { mode: "set", startTime: ctx.currentTime, startValue: initGain, endTime: ctx.currentTime, endValue: initGain },
      pitch,
      startSec,
      durationSec,
      paused: Boolean(p.paused),
      startTime: ctx.currentTime + delaySec,
      startOffset: seekOffset,
      pausedOffset: seekOffset,
      remainingDelay: delaySec,
      stop: () => {
        if (rec.src) {
          const s = rec.src;
          rec.src = null;
          s.onended = null;
          try { s.stop(); } catch (e) {}
        }
      },
    };
    this._trackVoice(voiceId, rec);
    if (!rec.paused) {
      this._startClipSource(rec, seekOffset, delaySec);
    }
    if (p.pos3d) {
      this.setVoicePosition3D(voiceId, p.pos3d[0], p.pos3d[1], p.pos3d[2]);
    }
  }

  _replayPendingLoops() {
    if (this.pendingLoops.size === 0) return;
    const pending = Array.from(this.pendingLoops.values());
    this.pendingLoops.clear();
    for (const p of pending) {
      if (p.kind === "tone") this._startToneParams(p);
      else if (p.kind === "clip") this._startClipParams(p);
    }
  }

  _stopVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    this.pendingLoops.delete(voiceId);
    const v = this.voices.get(voiceId);
    if (v) {
      v.stop();
      this._untrackVoice(voiceId);
    }
  }

  _stopBus(dv, off) {
    const bus = dv.getUint32(off, true);
    if (bus >= BUS_COUNT) return;
    for (const [vid, p] of Array.from(this.pendingLoops.entries())) {
      const pBus = p.bus < BUS_COUNT ? p.bus : BUS_SFX;
      if (pBus === bus) {
        this.pendingLoops.delete(vid);
      }
    }
    for (const [vid, v] of Array.from(this.voices.entries())) {
      if (v.busIdx === bus) {
        v.stop();
        this._untrackVoice(vid);
      }
    }
  }

  _unloadClip(dv, off) {
    const clipId = dv.getUint32(off, true);
    this.clips.delete(clipId);
    this.decodes.delete(clipId);
    for (const [vid, p] of Array.from(this.pendingLoops.entries())) {
      if (p.kind === "clip" && p.clipId === clipId) {
        this.pendingLoops.delete(vid);
        this._queueEndedVoice(vid);
      }
    }
    for (const [vid, v] of Array.from(this.voices.entries())) {
      if (v.kind === "clip" && v.clipId === clipId) {
        v.stop();
        this._endVoice(vid);
      }
    }
    const now = this.ctx ? this.ctx.currentTime : 0;
    for (const [bus, track] of Array.from(this.busTracks.entries())) {
      if (track.trackId === clipId && track.fromClip) {
        this.busTracks.delete(bus);
        track.stopImmediate(now);
      }
    }
  }

  _pauseVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const pending = this.pendingLoops.get(voiceId);
    if (pending) {
      pending.paused = true;
      return;
    }
    const v = this.voices.get(voiceId);
    if (!v || v.paused) return;
    v.paused = true;
    const now = this.ctx.currentTime;
    if (v.kind === "clip") {
      const elapsed = Math.max(0, (now - v.startTime) * v.pitch);
      v.pausedOffset = v.startOffset + elapsed;
      v.remainingDelay = Math.max(0, v.startTime - now);
      if (v.src) {
        const s = v.src;
        v.src = null;
        s.onended = null;
        try { s.stop(); } catch (e) {}
      }
    } else if (v.kind === "tone") {
      v.elapsedSec += Math.max(0, now - v.startTime);
      if (v.osc) {
        const o = v.osc;
        v.osc = null;
        o.onended = null;
        try { o.stop(); } catch (e) {}
        try { o.disconnect(); } catch (e) {}
      }
      if (v.envNode) {
        v.envNode.gain.cancelScheduledValues(now);
        v.envNode.gain.setValueAtTime(0, now);
      }
    }
  }

  _resumeVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const pending = this.pendingLoops.get(voiceId);
    if (pending) {
      pending.paused = false;
      return;
    }
    const v = this.voices.get(voiceId);
    if (!v || !v.paused) return;
    v.paused = false;
    const now = this.ctx.currentTime;
    if (v.gainNode) {
      const normGain = this._normGain(v.gain);
      v.gainNode.gain.cancelScheduledValues(now);
      v.gainNode.gain.setValueAtTime(normGain, now);
      v.gainTrack = { mode: "set", startTime: now, startValue: normGain, endTime: now, endValue: normGain };
    }
    if (v.kind === "clip") {
      const remDelay = v.remainingDelay ?? 0;
      v.remainingDelay = 0;
      this._startClipSource(v, v.pausedOffset, remDelay);
    } else if (v.kind === "tone") {
      this._startToneOscillator(v, v.elapsedSec);
    }
  }

  _setVoiceParams(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const pending = this.pendingLoops.get(voiceId);
    if (pending) {
      pending.gain = clampFinite(dv.getFloat32(off + 4, true), 0, 4, pending.gain);
      pending.pan = this._clampPan(dv.getFloat32(off + 8, true));
      pending.pitch = clampFinite(dv.getFloat32(off + 12, true), 0.05, 8, pending.pitch ?? 1);
      return;
    }
    const v = this.voices.get(voiceId);
    if (!v) return;
    const gain = clampFinite(dv.getFloat32(off + 4, true), 0, 4, v.gain);
    const pan = this._clampPan(dv.getFloat32(off + 8, true));
    const pitch = clampFinite(dv.getFloat32(off + 12, true), 0.05, 8, v.pitch ?? 1);
    const now = this.ctx.currentTime;
    v.gain = gain;
    if (!v.paused && v.gainNode) {
      const cur = this._evalVoiceGain(v, now);
      const normTarget = this._normGain(gain);
      v.gainNode.gain.cancelScheduledValues(now);
      v.gainNode.gain.setValueAtTime(cur, now);
      v.gainNode.gain.setTargetAtTime(normTarget, now, 0.01);
      v.gainTrack = { mode: "target", startTime: now, startValue: cur, targetValue: normTarget, timeConstant: 0.01 };
    }
    if (v.panner && !v.panner3d) {
      v.panner.pan.setTargetAtTime(pan, now, 0.01);
    }
    if (v.kind === "clip") {
      if (!v.paused && now > v.startTime) {
        v.startOffset += (now - v.startTime) * v.pitch;
        v.startTime = now;
      }
      v.pitch = pitch;
      if (v.src) v.src.playbackRate.setTargetAtTime(pitch, now, 0.01);
    } else if (v.kind === "tone") {
      v.pitch = pitch;
      if (v.osc) {
        const maxFreq = Math.max(20, (this.ctx.sampleRate || 48000) * 0.49);
        v.osc.frequency.setTargetAtTime(clampFinite(v.baseFreq * pitch, 20, maxFreq, 440), now, 0.01);
      }
    }
  }

  _seekVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const lo = dv.getUint32(off + 4, true);
    const hi = dv.getUint32(off + 8, true);
    const framePos = hi * 4294967296 + lo;
    const pending = this.pendingLoops.get(voiceId);
    if (pending) {
      pending.seekFramePos = framePos;
      return;
    }
    const v = this.voices.get(voiceId);
    if (!v) return;
    if (v.kind === "clip") {
      if (!v.buffer) return;
      const sec = framePos / (v.buffer.sampleRate || 48000);
      if (v.paused) {
        v.pausedOffset = sec;
      } else {
        if (v.src) {
          const s = v.src;
          v.src = null;
          s.onended = null;
          try { s.stop(); } catch (e) {}
        }
        this._startClipSource(v, sec);
      }
    } else if (v.kind === "tone") {
      const sec = Math.max(0, finiteOr(framePos / (this.ctx.sampleRate || 48000), 0));
      if (v.paused) {
        v.elapsedSec = sec;
      } else {
        if (v.osc) {
          const o = v.osc;
          v.osc = null;
          o.onended = null;
          try { o.stop(); } catch (e) {}
          try { o.disconnect(); } catch (e) {}
        }
        this._startToneOscillator(v, sec);
      }
    }
  }

  _fadeVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const pending = this.pendingLoops.get(voiceId);
    if (pending) {
      pending.gain = clampFinite(dv.getFloat32(off + 4, true), 0, 4, pending.gain);
      return;
    }
    const v = this.voices.get(voiceId);
    if (!v || !v.gainNode) return;
    const targetGain = clampFinite(dv.getFloat32(off + 4, true), 0, 4, v.gain);
    const durationMs = dv.getUint32(off + 8, true);
    v.gain = targetGain;
    if (v.paused) return;
    const now = this.ctx.currentTime;
    const normTarget = this._normGain(targetGain);
    if (durationMs === 0) {
      v.gainNode.gain.cancelScheduledValues(now);
      v.gainNode.gain.setValueAtTime(normTarget, now);
      v.gainTrack = { mode: "set", startTime: now, startValue: normTarget, endTime: now, endValue: normTarget };
    } else {
      const cur = this._evalVoiceGain(v, now);
      const endTime = now + durationMs * 0.001;
      v.gainNode.gain.cancelScheduledValues(now);
      v.gainNode.gain.setValueAtTime(cur, now);
      v.gainNode.gain.linearRampToValueAtTime(normTarget, endTime);
      v.gainTrack = { mode: "linear", startTime: now, startValue: cur, endTime, endValue: normTarget };
    }
  }

  _pushStreamPcm(dv, off, plen) {
    if (plen < 12) return;
    const streamId = dv.getUint32(off, true);
    const sampleRate = dv.getUint32(off + 4, true);
    const channels = dv.getUint32(off + 8, true);
    const sampleCount = Math.floor((plen - 12) / 4);
    if (streamId === 0) return;

    let st = this.streams.get(streamId);
    if (sampleCount === 0) {
      if (st) {
        for (const s of st.sources) {
          try { s.stop(); } catch (e) {}
        }
        st.sources.clear();
        st.nextTime = 0;
      }
      return;
    }

    if (!st) {
      st = { nextTime: 0, sources: new Set() };
      this.streams.set(streamId, st);
    }

    // Do not accumulate stream AudioBufferSourceNodes while the AudioContext is suspended.
    if (!this.ctx || this.ctx.state !== "running") return;
    if (st.sources.size >= MAX_STREAM_SOURCES) return;

    const rate = sampleRate || 48000;
    const ch = Math.max(1, channels);
    const frameCount = Math.floor(sampleCount / ch);
    if (frameCount <= 0 || ch > MAX_CHANNELS || rate < MIN_SAMPLE_RATE || rate > MAX_SAMPLE_RATE) {
      return;
    }

    let buf;
    try {
      buf = this.ctx.createBuffer(ch, frameCount, rate);
    } catch (_) {
      return;
    }
    for (let c = 0; c < ch; c++) {
      const data = buf.getChannelData(c);
      for (let i = 0; i < frameCount; i++) {
        const s = dv.getFloat32(off + 12 + (i * ch + c) * 4, true);
        data[i] = Number.isFinite(s) ? s : 0;
      }
    }

    const now = this.ctx.currentTime;
    const startAt = Math.max(now + 0.015, st.nextTime);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.busInputs[BUS_MUSIC]);
    st.sources.add(src);
    src.onended = () => st.sources.delete(src);
    src.start(startAt);
    st.nextTime = startAt + buf.duration;
  }

  _setMaster(dv, off) {
    const gain = clampFinite(dv.getFloat32(off, true), 0, 2, this.masterVolume);
    this.masterVolume = gain;
    if (this.masterGain && !this.muted) {
      this.masterGain.gain.value = gain;
    }
  }

  _setBusFx(dv, off) {
    const bus = dv.getUint32(off, true);
    const kind = dv.getUint32(off + 4, true);
    const p0 = dv.getFloat32(off + 8, true);
    const p1 = dv.getFloat32(off + 12, true);
    const p2 = dv.getFloat32(off + 16, true);

    if (bus >= BUS_COUNT || !this.ctx) return;
    const input = this.busInputs[bus];

    input.disconnect();
    input.connect(this.busDry[bus]);
    this.busDry[bus].gain.value = 1.0;
    if (this.busFilters[bus]) {
      this.busFilters[bus].disconnect();
      this.busFilters[bus] = null;
    }
    if (this.busDelays[bus]) {
      this.busDelays[bus].disconnect();
      this.busDelays[bus] = null;
    }
    if (this.busDelayAux[bus]) {
      this.busDelayAux[bus].fb.disconnect();
      this.busDelayAux[bus].wet.disconnect();
      this.busDelayAux[bus] = null;
    }

    if (kind === 1) {
      const filter = this.ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = clampFinite(p0, 20, this.ctx.sampleRate * 0.45, 1000);
      input.connect(filter);
      filter.connect(this.buses[bus]);
      this.busDry[bus].gain.value = 0.0;
      this.busFilters[bus] = filter;
    } else if (kind === 2) {
      const delay = this.ctx.createDelay(MAX_DELAY_SEC);
      delay.delayTime.value = clampFinite(p0 * 0.001, 0.001, MAX_DELAY_SEC, 0.1);
      const fb = this.ctx.createGain();
      fb.gain.value = clampFinite(p1, 0, 0.95, 0);
      const wet = this.ctx.createGain();
      const mix = clampFinite(p2, 0, 1, 0);
      wet.gain.value = mix;
      input.connect(delay);
      delay.connect(fb);
      fb.connect(delay);
      delay.connect(wet);
      wet.connect(this.buses[bus]);
      this.busDry[bus].gain.value = 1.0 - mix;
      this.busDelays[bus] = delay;
      this.busDelayAux[bus] = { fb, wet };
    }
  }

  _setBusGain(dv, off) {
    const bus = dv.getUint32(off, true);
    const gain = dv.getFloat32(off + 4, true);
    this.setBusGain(bus, gain);
  }

  _setTrack(dv, off) {
    const bus = dv.getUint32(off, true);
    const trackId = dv.getUint32(off + 4, true);
    const gain = dv.getFloat32(off + 8, true);
    this.setTrack(bus, trackId, gain);
  }

  _startBufferTrack(bus, trackId, buffer, gain, now, fromClip = false) {
    const ctx = this.ctx;
    const out = ctx.createGain();
    out.gain.setValueAtTime(0, now);
    out.gain.setTargetAtTime(gain, now, 0.25);
    out.connect(this.busInputs[bus]);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.connect(out);
    src.start(now);
    return {
      trackId,
      bus,
      out,
      fromClip,
      stop: (t) => {
        out.gain.setTargetAtTime(0, t, 0.2);
        try { src.stop(t + 1.2); } catch (e) {}
        src.onended = () => { out.disconnect(); };
      },
      stopImmediate: (t) => {
        out.gain.cancelScheduledValues(t);
        out.gain.setValueAtTime(0, t);
        src.onended = null;
        try { src.stop(t); } catch (e) {}
        try { out.disconnect(); } catch (e) {}
      },
    };
  }

  _defineClip(dv, off, plen) {
    if (plen < 12) return;
    const clipId = dv.getUint32(off, true);
    const sampleRate = dv.getUint32(off + 4, true);
    const channels = dv.getUint32(off + 8, true);
    const sampleCount = Math.floor((plen - 12) / 4);
    const frameCount = channels > 0 ? Math.floor(sampleCount / channels) : 0;

    if (
      channels < 1 ||
      channels > MAX_CHANNELS ||
      frameCount <= 0 ||
      sampleRate < MIN_SAMPLE_RATE ||
      sampleRate > MAX_SAMPLE_RATE
    ) {
      this.decodes.delete(clipId);
      this.clips.delete(clipId);
      this.onClipReadiness?.(clipId, CLIP_READINESS.FAILED);
      return;
    }

    let buf;
    try {
      buf = this.ctx.createBuffer(channels, frameCount, sampleRate);
    } catch (_) {
      this.decodes.delete(clipId);
      this.clips.delete(clipId);
      this.onClipReadiness?.(clipId, CLIP_READINESS.FAILED);
      return;
    }
    for (let c = 0; c < channels; c++) {
      const data = buf.getChannelData(c);
      for (let i = 0; i < frameCount; i++) {
        const s = dv.getFloat32(off + 12 + (i * channels + c) * 4, true);
        data[i] = Number.isFinite(s) ? s : 0;
      }
    }
    this.decodes.delete(clipId);
    this.clips.set(clipId, buf);
  }

  /**
   * Drain and execute all pending audio events from Wasm memory.
   * While the AudioContext waits for unlock():
   * - looping voices are preserved and replayed when unlock() succeeds,
   * - non-looping one-shots are discarded and reported as ended immediately.
   * @param {WebAssembly.Memory} memory
   * @param {number} ptr - Byte offset of event ring
   * @param {number} len - Byte length of event ring
   */
  drainEvents(memory, ptr, len) {
    if (len === 0) return;
    const hasCtx = this._ensureContext();
    const canPlay = hasCtx && (this.unlocked || this.ctx.state !== "suspended");
    this._ensureViews(memory);
    const dv = this._cachedDV;

    let off = ptr;
    const end = ptr + len;
    while (off + 8 <= end) {
      const op = dv.getUint32(off, true);
      const plen = dv.getUint32(off + 4, true);
      off += 8;
      if (off + plen > end) break;
      const minPlen = AUDIO_OP_MIN_PAYLOAD[op];
      if (minPlen === undefined || plen < minPlen) {
        off += plen;
        continue;
      }
      if (!hasCtx) {
        if (op === AUDIO_OP.PLAY_TONE || op === AUDIO_OP.PLAY_CLIP) {
          this._queueEndedVoice(dv.getUint32(off + 24, true));
        }
        off += plen;
        continue;
      }
      if (!canPlay && op === AUDIO_OP.PLAY_TONE) {
        const parsed = this._parseTone(dv, off);
        if (parsed.looping && parsed.gain > 0) {
          this.pendingLoops.set(parsed.voiceId, parsed);
        } else {
          this._queueEndedVoice(parsed.voiceId);
        }
        off += plen;
        continue;
      }
      if (!canPlay && op === AUDIO_OP.PLAY_CLIP) {
        const parsed = this._parseClip(dv, off, plen);
        if (parsed.looping && parsed.gain > 0) {
          const buf = this.clips.get(parsed.clipId);
          if (buf && parsed.startSec >= buf.duration) {
            this._queueEndedVoice(parsed.voiceId);
          } else {
            this.pendingLoops.set(parsed.voiceId, parsed);
          }
        } else {
          this._queueEndedVoice(parsed.voiceId);
        }
        off += plen;
        continue;
      }
      try {
        switch (op) {
          case AUDIO_OP.PLAY_TONE: this._playTone(dv, off); break;
          case AUDIO_OP.PLAY_CLIP: this._playClip(dv, off, plen); break;
          case AUDIO_OP.STOP_VOICE: this._stopVoice(dv, off); break;
          case AUDIO_OP.SET_MASTER: this._setMaster(dv, off); break;
          case AUDIO_OP.SET_BUS_FX: this._setBusFx(dv, off); break;
          case AUDIO_OP.DEFINE_CLIP: this._defineClip(dv, off, plen); break;
          case AUDIO_OP.SET_BUS_GAIN: this._setBusGain(dv, off); break;
          case AUDIO_OP.SET_TRACK: this._setTrack(dv, off); break;
          case AUDIO_OP.UNLOAD_CLIP: this._unloadClip(dv, off); break;
          case AUDIO_OP.PAUSE_VOICE: this._pauseVoice(dv, off); break;
          case AUDIO_OP.RESUME_VOICE: this._resumeVoice(dv, off); break;
          case AUDIO_OP.SET_VOICE_PARAMS: this._setVoiceParams(dv, off); break;
          case AUDIO_OP.SEEK_VOICE: this._seekVoice(dv, off); break;
          case AUDIO_OP.FADE_VOICE: this._fadeVoice(dv, off); break;
          case AUDIO_OP.PUSH_STREAM_PCM: this._pushStreamPcm(dv, off, plen); break;
          case AUDIO_OP.STOP_BUS: this._stopBus(dv, off); break;
        }
      } catch (_) {
        if ((op === AUDIO_OP.PLAY_TONE || op === AUDIO_OP.PLAY_CLIP) && plen >= 28) {
          const vid = dv.getUint32(off + 24, true);
          if (!this.voices.has(vid) && !this.pendingLoops.has(vid)) this._queueEndedVoice(vid);
        }
      }
      off += plen;
    }
  }
}
