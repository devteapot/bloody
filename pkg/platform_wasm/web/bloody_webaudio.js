// Bloody WebAudio: Pull-ABI event ring consumer for Audio.Wasm.
// Drains binary events from Wasm memory and executes them on WebAudio nodes.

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
});

// Matches audio_api.ClipReadiness.to_u32.
export const CLIP_READINESS = Object.freeze({
  MISSING: 0,
  LOADING: 1,
  READY: 2,
  FAILED: 3,
});

const BUS_SFX = 0;
const BUS_MUSIC = 1;
const BUS_VOICE = 2;
const BUS_AMBIENT = 3;
const BUS_COUNT = 4;

export const MAX_POLYPHONY = 64;
const PAN_CLAMP = 0.8;
// Matches audio_api.MAX_ENDED_VOICES.
const MAX_ENDED_VOICES = 1024;

export class BloodyWebAudio {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.compressor = null;
    this.buses = [];
    this.busInputs = [];   // per-bus input node; all voices and tracks feed through it
    this.busDry = [];      // per-bus dry path gain (input -> dry -> bus)
    this.busFilters = [];
    this.busDelays = [];
    this.busDelayAux = []; // { fb, wet } nodes paired with busDelays[bus]
    this.voices = new Map(); // voice_id -> voice record (insertion order = oldest first)
    this.clips = new Map();  // clip_id -> AudioBuffer
    this.tracks = new Map(); // track_id -> AudioBuffer registered via registerTrack
    this.busTracks = new Map(); // bus -> active track handle
    this.streams = new Map(); // stream_id -> { nextTime, sources: Set<AudioBufferSourceNode> }
    this.endedVoices = []; // voice ids that ended without STOP_VOICE, oldest first
    this.decodes = new Map(); // clip_id -> token of the newest decodeClipFromBytes call
    this.onClipReadiness = null;
    this.muted = false;
    this.unlocked = false;
    this.polyphony = 0;
    this._visibilityHooked = false;

    // Cached views over Wasm memory
    this._cachedBuffer = null;
    this._cachedDV = null;
  }

  /**
   * Starts audio output. Call it from the first user gesture. Until then the browser keeps the
   * AudioContext suspended, and drainEvents reports every played voice as ended.
   */
  async unlock() {
    if (!this._ensureContext()) return;
    this.unlocked = true;
    if (this.ctx.state === "suspended") await this.ctx.resume();
  }

  /**
   * Creates the AudioContext and the bus graph once. Decoding clips and setting gains work before
   * unlock() because they do not need a running context.
   * @returns {boolean} false when the environment has no WebAudio
   */
  _ensureContext() {
    if (this.ctx) return true;
    const AC = globalThis.window?.AudioContext || globalThis.window?.webkitAudioContext;
    if (!AC) return false;
    this.ctx = new AC({ latencyHint: "interactive" });

    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = this.muted ? 0.0 : 1.0;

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
      // Voices and tracks connect to the bus input, never directly to the bus
      // gain, so bus FX applies to them and FX changes catch playing voices.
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
        } else if (this.unlocked && !this.muted && this.ctx.state === "suspended") {
          this.ctx.resume();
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
    this.muted = muted;
    if (this.masterGain) {
      this.masterGain.gain.value = muted ? 0.0 : 1.0;
    }
  }

  setBusGain(bus, gain) {
    if (!this.ctx || bus >= BUS_COUNT || !this.buses[bus]) return;
    const clamped = Math.max(0, Math.min(2, gain));
    this.buses[bus].gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.015);
  }

  registerTrack(trackId, audioBuffer) {
    this.tracks.set(trackId, audioBuffer);
  }

  setTrack(bus, trackId, gain) {
    if (!this.ctx || bus >= BUS_COUNT) return;
    const now = this.ctx.currentTime;
    const clampedGain = Math.max(0, Math.min(2, gain));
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
    // Fall back to clips uploaded via Audio.upload_clip if not registered via registerTrack.
    const buffer = this.tracks.get(trackId) || this.clips.get(trackId);
    if (!buffer) return;
    const track = this._startBufferTrack(bus, trackId, buffer, clampedGain, now);
    this.busTracks.set(bus, track);
  }

  /**
   * Creates an HRTF 3D spatial PannerNode configured for game distance attenuation.
   */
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

  /**
   * Updates the WebAudio 3D listener position and orientation.
   */
  setListenerPosition(x, y, z, fwdX = 0, fwdY = 0, fwdZ = -1, upX = 0, upY = 1, upZ = 0) {
    if (!this.ctx || !this.ctx.listener) return;
    const l = this.ctx.listener;
    const now = this.ctx.currentTime;
    if (l.positionX) {
      l.positionX.setValueAtTime(x, now);
      l.positionY.setValueAtTime(y, now);
      l.positionZ.setValueAtTime(z, now);
      l.forwardX.setValueAtTime(fwdX, now);
      l.forwardY.setValueAtTime(fwdY, now);
      l.forwardZ.setValueAtTime(fwdZ, now);
      l.upX.setValueAtTime(upX, now);
      l.upY.setValueAtTime(upY, now);
      l.upZ.setValueAtTime(upZ, now);
    } else if (typeof l.setPosition === "function") {
      l.setPosition(x, y, z);
      if (typeof l.setOrientation === "function") {
        l.setOrientation(fwdX, fwdY, fwdZ, upX, upY, upZ);
      }
    }
  }

  /**
   * Upgrades an active voice's panning stage to a 3D HRTF PannerNode (lazily) and sets its world position.
   */
  setVoicePosition3D(voiceId, x, y, z) {
    const v = this.voices.get(voiceId);
    if (!v || !this.ctx) return;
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
      v.panner3d.positionX.setValueAtTime(x, now);
      v.panner3d.positionY.setValueAtTime(y, now);
      v.panner3d.positionZ.setValueAtTime(z, now);
    } else if (typeof v.panner3d.setPosition === "function") {
      v.panner3d.setPosition(x, y, z);
    }
  }

  _ensureViews(memory) {
    if (memory.buffer !== this._cachedBuffer) {
      this._cachedBuffer = memory.buffer;
      this._cachedDV = new DataView(memory.buffer);
    }
  }

  _normGain(gain) {
    return gain / Math.sqrt(1 + this.polyphony * 0.06);
  }

  _clampPan(pan) {
    return Math.max(-PAN_CLAMP, Math.min(PAN_CLAMP, pan));
  }

  _stealOldestVoiceIfFull() {
    if (this.polyphony < MAX_POLYPHONY) return;
    let victimId = null;
    // Prefer stealing the oldest non-looping voice; fall back to oldest overall.
    for (const [id, v] of this.voices) {
      if (!v.looping) {
        victimId = id;
        break;
      }
    }
    if (victimId === null) {
      victimId = this.voices.keys().next().value ?? null;
    }
    if (victimId !== null) {
      const v = this.voices.get(victimId);
      if (v) v.stop();
      this._endVoice(victimId);
    }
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

  /** Untracks a voice that ended without STOP_VOICE and queues its id for the host. */
  _endVoice(voiceId) {
    if (!this.voices.has(voiceId)) return;
    this._untrackVoice(voiceId);
    this._queueEndedVoice(voiceId);
  }

  _playTone(dv, off) {
    const soundId = dv.getUint32(off, true);
    const freqHz = dv.getFloat32(off + 4, true);
    const gain = dv.getFloat32(off + 8, true);
    const pan = dv.getFloat32(off + 12, true);
    const durationSec = dv.getFloat32(off + 16, true);
    const looping = dv.getUint32(off + 20, true) !== 0;
    const voiceId = dv.getUint32(off + 24, true);
    const bus = dv.getUint32(off + 28, true);

    this._stealOldestVoiceIfFull();

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const normGain = this._normGain(gain);
    const clampedPan = this._clampPan(pan);

    const osc = ctx.createOscillator();
    const gainNode = ctx.createGain();
    const panner = ctx.createStereoPanner();
    panner.pan.value = clampedPan;

    const toneType = soundId % 4;
    osc.type = toneType === 0 ? "triangle" : toneType === 1 ? "sawtooth" : toneType === 2 ? "square" : "sine";

    const baseFreq = Math.max(20, freqHz);
    osc.frequency.setValueAtTime(baseFreq, now);

    const attack = 0.005;
    const decay = Math.min(0.06, durationSec * 0.25);
    const sustain = 0.65;
    const release = Math.min(0.08, durationSec * 0.35);

    gainNode.gain.setValueAtTime(0, now);
    gainNode.gain.linearRampToValueAtTime(normGain, now + attack);
    gainNode.gain.linearRampToValueAtTime(normGain * sustain, now + attack + decay);
    if (!looping) {
      gainNode.gain.setValueAtTime(normGain * sustain, now + Math.max(attack + decay, durationSec - release));
      gainNode.gain.linearRampToValueAtTime(0, now + durationSec);
    }

    osc.connect(gainNode);
    gainNode.connect(panner);
    const busIdx = bus < BUS_COUNT ? bus : BUS_SFX;
    panner.connect(this.busInputs[busIdx]);

    osc.start(now);
    if (!looping) {
      osc.stop(now + durationSec + 0.05);
      osc.onended = () => this._endVoice(voiceId);
    }

    this._trackVoice(voiceId, {
      kind: "tone",
      osc,
      baseFreq,
      gainNode,
      panner,
      panner3d: null,
      busIdx,
      looping,
      gain,
      paused: false,
      stop: () => {
        try { osc.onended = null; osc.stop(); } catch (e) {}
      },
    });
  }

  /**
   * Starts a source at offsetSec of clip time, kept inside the voice's region.
   * rec.durationSec is 0 when the region runs to the end of the clip.
   */
  _startClipSource(rec, offsetSec) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = rec.buffer;
    src.loop = rec.looping;
    src.playbackRate.value = Math.max(0.05, rec.pitch);
    src.connect(rec.gainNode);
    let startOff = Math.max(rec.startSec, offsetSec);
    if (rec.looping) {
      const clipEnd = rec.buffer.duration;
      const end = rec.durationSec > 0 ? Math.min(clipEnd, rec.startSec + rec.durationSec) : clipEnd;
      const len = end - rec.startSec;
      if (len > 0) startOff = rec.startSec + ((startOff - rec.startSec) % len);
      src.loopStart = rec.startSec;
      src.loopEnd = end;
    }
    rec.src = src;
    rec.startTime = ctx.currentTime;
    rec.startOffset = startOff;
    src.onended = () => {
      if (rec.src === src && !rec.paused && !rec.looping) {
        this._endVoice(rec.voiceId);
      }
    };
    if (rec.looping || rec.durationSec === 0) {
      src.start(0, startOff);
    } else {
      src.start(0, startOff, Math.max(0, rec.durationSec - (startOff - rec.startSec)));
    }
  }

  _playClip(dv, off) {
    const clipId = dv.getUint32(off, true);
    const gain = dv.getFloat32(off + 4, true);
    const pan = dv.getFloat32(off + 8, true);
    const pitch = dv.getFloat32(off + 12, true);
    const bus = dv.getUint32(off + 16, true);
    const looping = dv.getUint32(off + 20, true) !== 0;
    const voiceId = dv.getUint32(off + 24, true);
    const startSec = Math.max(0, dv.getFloat32(off + 28, true) || 0);
    const durationSec = Math.max(0, dv.getFloat32(off + 32, true) || 0);

    const buf = this.clips.get(clipId);
    // WebAudio ignores an empty loop region and would loop the whole clip instead.
    if (!buf || (looping && startSec >= buf.duration)) {
      this._queueEndedVoice(voiceId);
      return;
    }

    this._stealOldestVoiceIfFull();

    const ctx = this.ctx;
    const gainNode = ctx.createGain();
    gainNode.gain.value = this._normGain(gain);

    const panner = ctx.createStereoPanner();
    panner.pan.value = this._clampPan(pan);

    const busIdx = bus < BUS_COUNT ? bus : BUS_SFX;
    gainNode.connect(panner);
    panner.connect(this.busInputs[busIdx]);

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
      pitch: Math.max(0.05, pitch),
      startSec,
      durationSec,
      paused: false,
      startTime: ctx.currentTime,
      startOffset: 0,
      pausedOffset: 0,
      stop: () => {
        if (rec.src) {
          const s = rec.src;
          rec.src = null;
          s.onended = null;
          try { s.stop(); } catch (e) {}
        }
      },
    };
    this._startClipSource(rec, startSec);
    this._trackVoice(voiceId, rec);
  }

  _stopVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const v = this.voices.get(voiceId);
    if (v) {
      v.stop();
      this._untrackVoice(voiceId);
    }
  }

  _unloadClip(dv, off) {
    const clipId = dv.getUint32(off, true);
    this.clips.delete(clipId);
    this.decodes.delete(clipId);
    for (const [vid, v] of Array.from(this.voices.entries())) {
      if (v.kind === "clip" && v.clipId === clipId) {
        v.stop();
        this._endVoice(vid);
      }
    }
  }

  _pauseVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const v = this.voices.get(voiceId);
    if (!v || v.paused) return;
    v.paused = true;
    const now = this.ctx.currentTime;
    if (v.kind === "clip") {
      const elapsed = Math.max(0, (now - v.startTime) * v.pitch);
      v.pausedOffset = v.startOffset + elapsed;
      if (v.src) {
        const s = v.src;
        v.src = null;
        s.onended = null;
        try { s.stop(); } catch (e) {}
      }
    } else if (v.gainNode) {
      v.gainNode.gain.cancelScheduledValues(now);
      v.gainNode.gain.setTargetAtTime(0, now, 0.01);
    }
  }

  _resumeVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const v = this.voices.get(voiceId);
    if (!v || !v.paused) return;
    v.paused = false;
    const now = this.ctx.currentTime;
    if (v.kind === "clip") {
      this._startClipSource(v, v.pausedOffset);
    } else if (v.gainNode) {
      v.gainNode.gain.cancelScheduledValues(now);
      v.gainNode.gain.setTargetAtTime(this._normGain(v.gain), now, 0.01);
    }
  }

  _setVoiceParams(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const gain = Math.max(0, Math.min(4, dv.getFloat32(off + 4, true)));
    const pan = dv.getFloat32(off + 8, true);
    const pitch = Math.max(0.05, Math.min(8, dv.getFloat32(off + 12, true)));
    const v = this.voices.get(voiceId);
    if (!v) return;
    const now = this.ctx.currentTime;
    v.gain = gain;
    if (!v.paused && v.gainNode) {
      v.gainNode.gain.cancelScheduledValues(now);
      v.gainNode.gain.setTargetAtTime(this._normGain(gain), now, 0.01);
    }
    if (v.panner && !v.panner3d) {
      v.panner.pan.setTargetAtTime(this._clampPan(pan), now, 0.01);
    }
    if (v.kind === "clip") {
      if (!v.paused) {
        // Pause computes its offset from one pitch, so count the time played at the old pitch now.
        v.startOffset += (now - v.startTime) * v.pitch;
        v.startTime = now;
      }
      v.pitch = pitch;
      if (v.src) v.src.playbackRate.setTargetAtTime(pitch, now, 0.01);
    } else if (v.osc) {
      v.osc.frequency.setTargetAtTime(Math.max(20, v.baseFreq * pitch), now, 0.01);
    }
  }

  _seekVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const lo = dv.getUint32(off + 4, true);
    const hi = dv.getUint32(off + 8, true);
    const framePos = hi * 4294967296 + lo;
    const v = this.voices.get(voiceId);
    if (!v || v.kind !== "clip" || !v.buffer) return;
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
  }

  _fadeVoice(dv, off) {
    const voiceId = dv.getUint32(off, true);
    const targetGain = Math.max(0, Math.min(4, dv.getFloat32(off + 4, true)));
    const durationMs = dv.getUint32(off + 8, true);
    const v = this.voices.get(voiceId);
    if (!v || !v.gainNode) return;
    const now = this.ctx.currentTime;
    v.gain = targetGain;
    const normTarget = this._normGain(targetGain);
    v.gainNode.gain.cancelScheduledValues(now);
    if (durationMs === 0) {
      v.gainNode.gain.setValueAtTime(normTarget, now);
    } else {
      v.gainNode.gain.setValueAtTime(v.gainNode.gain.value, now);
      v.gainNode.gain.linearRampToValueAtTime(normTarget, now + durationMs * 0.001);
    }
  }

  _pushStreamPcm(dv, off, plen) {
    const streamId = dv.getUint32(off, true);
    const sampleRate = dv.getUint32(off + 4, true) || 48000;
    const channels = Math.max(1, dv.getUint32(off + 8, true));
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

    const frameCount = Math.floor(sampleCount / channels);
    if (frameCount <= 0) return;

    if (!st) {
      st = { nextTime: 0, sources: new Set() };
      this.streams.set(streamId, st);
    }

    const buf = this.ctx.createBuffer(channels, frameCount, sampleRate);
    for (let c = 0; c < channels; c++) {
      const data = buf.getChannelData(c);
      for (let i = 0; i < frameCount; i++) {
        data[i] = dv.getFloat32(off + 12 + (i * channels + c) * 4, true);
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
    const gain = dv.getFloat32(off, true);
    if (this.masterGain && !this.muted) {
      this.masterGain.gain.value = Math.max(0, Math.min(2, gain));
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
      filter.frequency.value = Math.max(20, Math.min(p0, this.ctx.sampleRate * 0.45));
      input.connect(filter);
      filter.connect(this.buses[bus]);
      this.busDry[bus].gain.value = 0.0;
      this.busFilters[bus] = filter;
    } else if (kind === 2) {
      const delay = this.ctx.createDelay(1.0);
      delay.delayTime.value = Math.max(0.001, p0 * 0.001);
      const fb = this.ctx.createGain();
      fb.gain.value = Math.max(0, Math.min(0.95, p1));
      const wet = this.ctx.createGain();
      const mix = Math.max(0, Math.min(1, p2));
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

  _startBufferTrack(bus, trackId, buffer, gain, now) {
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
      stop: (t) => {
        out.gain.setTargetAtTime(0, t, 0.2);
        try { src.stop(t + 1.2); } catch (e) {}
        src.onended = () => { out.disconnect(); };
      },
    };
  }

  _defineClip(dv, off, plen) {
    const clipId = dv.getUint32(off, true);
    const sampleRate = dv.getUint32(off + 4, true);
    const channels = dv.getUint32(off + 8, true);
    const sampleCount = (plen - 12) / 4;
    const ch = Math.max(1, channels);
    const frameCount = Math.floor(sampleCount / ch);

    const buf = this.ctx.createBuffer(ch, frameCount, sampleRate);
    for (let c = 0; c < ch; c++) {
      const data = buf.getChannelData(c);
      for (let i = 0; i < frameCount; i++) {
        data[i] = dv.getFloat32(off + 12 + (i * ch + c) * 4, true);
      }
    }
    this.decodes.delete(clipId);
    this.clips.set(clipId, buf);
  }

  /**
   * Drain and execute all pending audio events from Wasm memory. A voice played while the context
   * waits for unlock() is reported as ended, so it does not stay live in Audio.Wasm.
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
    while (off < end) {
      const op = dv.getUint32(off, true);
      const plen = dv.getUint32(off + 4, true);
      off += 8;
      if (!canPlay && (op === AUDIO_OP.PLAY_TONE || op === AUDIO_OP.PLAY_CLIP)) {
        this._queueEndedVoice(dv.getUint32(off + 24, true));
        off += plen;
        continue;
      }
      if (!hasCtx) {
        off += plen;
        continue;
      }
      switch (op) {
        case AUDIO_OP.PLAY_TONE: this._playTone(dv, off); break;
        case AUDIO_OP.PLAY_CLIP: this._playClip(dv, off); break;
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
      }
      off += plen;
    }
  }
}
