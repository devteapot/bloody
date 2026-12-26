import assert from "node:assert/strict";
import { AUDIO_OP, AUDIO_UNLOCK_STATE, BloodyWebAudio, CLIP_READINESS, MAX_POLYPHONY, stealsBefore } from "./bloody_webaudio.js";

const checkFinite = (v, name) => {
  if (!Number.isFinite(v)) throw new TypeError(`non-finite ${name}: ${v}`);
};

const param = () => {
  let val = 0;
  return {
    get value() { return val; },
    set value(v) { checkFinite(v, "AudioParam.value"); val = v; },
    ramps: [],
    setValueAtTime(v, t) { checkFinite(v, "value"); checkFinite(t, "time"); val = v; this.ramps.push(["set", v, t]); },
    setTargetAtTime(v, t, tc) { checkFinite(v, "value"); checkFinite(t, "time"); checkFinite(tc, "tc"); val = v; this.ramps.push(["target", v, t, tc]); },
    linearRampToValueAtTime(v, t) { checkFinite(v, "value"); checkFinite(t, "time"); val = v; this.ramps.push(["linear", v, t]); },
    cancelScheduledValues(t) { checkFinite(t, "time"); this.ramps.push(["cancel", t]); },
    cancelAndHoldAtTime(t) { checkFinite(t, "time"); this.ramps.push(["cancelAndHold", t]); },
  };
};

class MockAudioContext {
  constructor() {
    this.state = "suspended";
    this.currentTime = 0;
    this.sampleRate = 48000;
    this.destination = {};
    this.sources = [];
    this.oscillators = [];
  }
  _node(extra) {
    return { connect() {}, disconnect() {}, gain: param(), pan: param(), ...extra };
  }
  _source(extra) {
    return this._node({
      starts: [],
      stops: [],
      stopped: false,
      onended: null,
      start(...args) {
        for (const a of args) checkFinite(a, "start arg");
        this.starts.push(args);
      },
      stop(...args) {
        for (const a of args) checkFinite(a, "stop arg");
        this.stops.push(args);
        this.stopped = true;
      },
      ...extra,
    });
  }
  async resume() { this.state = "running"; }
  async suspend() { this.state = "suspended"; }
  createGain() { return this._node(); }
  createStereoPanner() { return this._node(); }
  createBiquadFilter() { return this._node({ type: "lowpass", frequency: param() }); }
  createDelay(maxDelay = 1.0) {
    const delayTime = param();
    const origSet = Object.getOwnPropertyDescriptor(delayTime, "value").set;
    Object.defineProperty(delayTime, "value", {
      get: Object.getOwnPropertyDescriptor(delayTime, "value").get,
      set(v) {
        checkFinite(v, "delayTime");
        if (v < 0 || v > maxDelay) throw new RangeError(`delayTime ${v} out of range`);
        origSet.call(this, v);
      },
    });
    return this._node({ delayTime });
  }
  createDynamicsCompressor() {
    return this._node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() });
  }
  createBufferSource() {
    const s = this._source({ playbackRate: param(), loop: false, loopStart: 0, loopEnd: 0 });
    this.sources.push(s);
    return s;
  }
  createOscillator() {
    const o = this._source({ frequency: param(), type: "sine" });
    this.oscillators.push(o);
    return o;
  }
  createBuffer(channels, length, sampleRate) {
    if (channels < 1 || channels > 32) throw new Error("NotSupportedError: invalid channels");
    if (length <= 0) throw new Error("NotSupportedError: invalid length");
    if (sampleRate < 3000 || sampleRate > 768000) throw new Error("NotSupportedError: invalid sampleRate");
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { duration: length / sampleRate, sampleRate, getChannelData: (c) => data[c] };
  }
  decodeAudioData(bytes) {
    return new Promise((resolve, reject) => { this.pendingDecode = { bytes, resolve, reject }; });
  }
}
globalThis.window = { AudioContext: MockAudioContext };

const memory = { buffer: new ArrayBuffer(65536) };
const u = (v) => ["u", v];
const f = (v) => ["f", v];

function send(audio, ...events) {
  const dv = new DataView(memory.buffer);
  let off = 64;
  for (const [op, ...fields] of events) {
    dv.setUint32(off, op, true);
    dv.setUint32(off + 4, fields.length * 4, true);
    off += 8;
    for (const [kind, v] of fields) {
      if (kind === "u") dv.setUint32(off, v, true);
      else dv.setFloat32(off, v, true);
      off += 4;
    }
  }
  audio.drainEvents(memory, 64, off - 64);
}
const playClip = (voice, clip, { loop = false, start = 0, dur = 0, pitch = 1, gain = 1, bus = 0, delay = 0 } = {}) =>
  [AUDIO_OP.PLAY_CLIP, u(clip), f(gain), f(0), f(pitch), u(bus), u(loop ? 1 : 0), u(voice), f(start), f(dur), f(delay)];
const playTone = (voice, { loop = false, gain = 0.5, dur = 0.1, freq = 440, bus = 0 } = {}) =>
  [AUDIO_OP.PLAY_TONE, u(1), f(freq), f(gain), f(0), f(dur), u(loop ? 1 : 0), u(voice), u(bus)];
const voiceOp = (op, voice) => [op, u(voice)];

async function newAudio() {
  const audio = new BloodyWebAudio();
  await audio.unlock();
  audio.clips.set(1, audio.ctx.createBuffer(1, 4 * 48000, 48000));
  return audio;
}
const lastSource = (audio) => audio.ctx.sources.at(-1);

{
  const audio = await newAudio();
  send(audio, playClip(1, 1));
  assert.deepEqual(lastSource(audio).starts, [[0, 0]]);
  send(audio, playClip(2, 1, { start: 0.5 }));
  assert.deepEqual(lastSource(audio).starts, [[0, 0.5]]);
  send(audio, playClip(3, 1, { start: 0.5, dur: 1.25 }));
  assert.deepEqual(lastSource(audio).starts, [[0, 0.5, 1.25]]);
  send(audio, playClip(4, 1, { start: 0.5, dur: 1.25, loop: true }));
  const loop = lastSource(audio);
  assert.deepEqual([loop.starts, loop.loop, loop.loopStart, loop.loopEnd], [[[0, 0.5]], true, 0.5, 1.75]);

  audio.ctx.currentTime = 0.25;
  send(audio, voiceOp(AUDIO_OP.PAUSE_VOICE, 3), voiceOp(AUDIO_OP.RESUME_VOICE, 3));
  assert.deepEqual(lastSource(audio).starts, [[0, 0.75, 1]]);
  audio.ctx.currentTime = 2;
  send(audio, voiceOp(AUDIO_OP.PAUSE_VOICE, 4), voiceOp(AUDIO_OP.RESUME_VOICE, 4));
  assert.deepEqual(lastSource(audio).starts, [[0, 1.25]]);
  send(audio, [AUDIO_OP.SEEK_VOICE, u(3), u(0), u(0)]);
  assert.deepEqual(lastSource(audio).starts, [[0, 0.5, 1.25]]);
  assert.deepEqual(audio.drainEndedVoices(), []);
}

{
  const audio = await newAudio();
  send(audio, playClip(1, 1));
  audio.ctx.currentTime = 1;
  send(audio, [AUDIO_OP.SET_VOICE_PARAMS, u(1), f(1), f(0), f(2)]);
  audio.ctx.currentTime = 2;
  send(audio, voiceOp(AUDIO_OP.PAUSE_VOICE, 1), voiceOp(AUDIO_OP.RESUME_VOICE, 1));
  assert.deepEqual(lastSource(audio).starts, [[0, 3]]);
}

{
  const audio = await newAudio();
  send(audio, playClip(1, 1), playTone(2));
  lastSource(audio).onended();
  audio.ctx.oscillators.at(-1).onended();
  assert.deepEqual(audio.drainEndedVoices(), [1, 2]);
  assert.deepEqual(audio.drainEndedVoices(), []);
  assert.equal(audio.polyphony, 0);

  send(audio, playClip(3, 99), playClip(4, 1, { loop: true, start: 9 }));
  assert.deepEqual(audio.drainEndedVoices(), [3, 4]);

  send(audio, playClip(5, 1), voiceOp(AUDIO_OP.PAUSE_VOICE, 5), playClip(6, 1), playTone(7));
  send(audio, [AUDIO_OP.UNLOAD_CLIP, u(1)], playClip(8, 1));
  assert.deepEqual(audio.drainEndedVoices(), [5, 6, 8]);

  send(audio, voiceOp(AUDIO_OP.STOP_VOICE, 7));
  assert.deepEqual(audio.drainEndedVoices(), []);
  assert.equal(audio.voices.size, 0);
}

{
  const audio = await newAudio();
  send(audio, playClip(1, 1, { loop: true }));
  for (let v = 2; v <= MAX_POLYPHONY; v++) send(audio, playClip(v, 1));
  assert.deepEqual(audio.drainEndedVoices(), []);
  send(audio, playClip(100, 1));
  assert.deepEqual(audio.drainEndedVoices(), [2]);
  assert.equal(audio.voices.size, MAX_POLYPHONY);
}

{
  const audio = new BloodyWebAudio();
  send(audio,
    [AUDIO_OP.DEFINE_CLIP, u(1), u(48000), u(1), f(0.5), f(-0.5)],
    [AUDIO_OP.SET_BUS_GAIN, u(1), f(0.25)],
    playClip(1, 1), playTone(2));
  assert.deepEqual(audio.drainEndedVoices(), [1, 2]);
  assert.equal(audio.buses[1].gain.value, 0.25);
  await audio.unlock();
  assert.equal(audio.ctx.state, "running");
  send(audio, playClip(3, 1));
  assert.deepEqual([...audio.voices.keys()], [3]);
}

{
  const audio = new BloodyWebAudio();
  const { LOADING, READY, FAILED } = CLIP_READINESS;
  const own = [];
  const shared = [];
  const onReadiness = (clip, status) => own.push([clip, status]);
  audio.setClipReadinessCallback((clip, status) => shared.push([clip, status]));

  const bytes = new ArrayBuffer(8);
  const decoded = { duration: 2, sampleRate: 48000 };
  let done = audio.decodeClipFromBytes(5, bytes, onReadiness);
  assert.deepEqual(own, [[5, LOADING]]);
  assert.equal(audio.ctx.pendingDecode.bytes, bytes);
  audio.ctx.pendingDecode.resolve(decoded);
  assert.equal(await done, decoded);
  assert.deepEqual(own, [[5, LOADING], [5, READY]]);
  assert.deepEqual(shared, own);
  await audio.unlock();
  send(audio, playClip(1, 5));
  assert.equal(lastSource(audio).buffer, decoded);

  const warn = console.warn;
  console.warn = () => {};
  own.length = 0;
  done = audio.decodeClipFromBytes(6, bytes, onReadiness);
  audio.ctx.pendingDecode.reject(new Error("bad data"));
  assert.equal(await done, null);
  console.warn = warn;
  assert.deepEqual(own, [[6, LOADING], [6, FAILED]]);
  assert.equal(audio.clips.has(6), false);

  own.length = 0;
  done = audio.decodeClipFromBytes(7, bytes, onReadiness);
  send(audio, [AUDIO_OP.UNLOAD_CLIP, u(7)]);
  audio.ctx.pendingDecode.resolve(decoded);
  assert.equal(await done, null);
  assert.deepEqual(own, [[7, LOADING]]);
  assert.equal(audio.clips.has(7), false);

  own.length = 0;
  const first = audio.decodeClipFromBytes(8, bytes, onReadiness);
  const firstDecode = audio.ctx.pendingDecode;
  const second = audio.decodeClipFromBytes(8, bytes, onReadiness);
  const newest = { duration: 3, sampleRate: 48000 };
  audio.ctx.pendingDecode.resolve(newest);
  await second;
  firstDecode.resolve(decoded);
  assert.equal(await first, null);
  assert.equal(audio.clips.get(8), newest);
  assert.deepEqual(own, [[8, LOADING], [8, LOADING], [8, READY]]);
}

// Regression tests for S8-79..S8-86
// S8-79: non-finite values in tones, clips, master, bus gain, and bus FX never throw or drop subsequent events
{
  const audio = await newAudio();
  send(audio,
    [AUDIO_OP.PLAY_TONE, u(0), f(NaN), f(NaN), f(NaN), f(NaN), u(0), u(10), u(0)],
    [AUDIO_OP.PLAY_TONE, u(0), f(Infinity), f(Infinity), f(0), f(-1), u(0), u(11), u(0)],
    playClip(12, 1, { pitch: NaN }),
    [AUDIO_OP.SET_MASTER, f(NaN)],
    [AUDIO_OP.SET_BUS_GAIN, u(0), f(NaN)],
    [AUDIO_OP.SET_BUS_FX, u(0), u(1), f(NaN), f(NaN), f(NaN)],
    [AUDIO_OP.SET_BUS_FX, u(0), u(2), f(1e9), f(NaN), f(Infinity)],
    playTone(13),
  );
  assert.equal(audio.voices.has(13), true, "S8-79: valid event after NaN/Inf events must execute");
}

// S8-80: invalid DEFINE_CLIP marks clip FAILED and continues; invalid PUSH_STREAM_PCM continues
{
  const audio = await newAudio();
  const reports = [];
  audio.setClipReadinessCallback((id, st) => reports.push([id, st]));
  send(audio,
    [AUDIO_OP.DEFINE_CLIP, u(10), u(48000), u(1)], // 0 samples
    [AUDIO_OP.DEFINE_CLIP, u(11), u(0), u(1), f(0.5)], // rate 0
    [AUDIO_OP.DEFINE_CLIP, u(12), u(1000), u(1), f(0.5)], // rate 1000
    [AUDIO_OP.DEFINE_CLIP, u(13), u(48000), u(33), ...Array.from({ length: 33 }, () => f(0.5))], // 33 channels
    [AUDIO_OP.PUSH_STREAM_PCM, u(1), u(1000), u(1), f(0.1), f(0.2)], // invalid stream rate
    playTone(20),
  );
  assert.deepEqual(reports, [
    [10, CLIP_READINESS.FAILED],
    [11, CLIP_READINESS.FAILED],
    [12, CLIP_READINESS.FAILED],
    [13, CLIP_READINESS.FAILED],
  ], "S8-80: invalid clips must report FAILED");
  assert.equal(audio.voices.has(20), true, "S8-80: event ring must continue after invalid clip/stream");
}

// S8-81: mute/unmute preserves requested master gain (both before and during mute)
{
  const audio = await newAudio();
  send(audio, [AUDIO_OP.SET_MASTER, f(0.2)]);
  assert.ok(Math.abs(audio.masterGain.gain.value - 0.2) < 1e-5);
  audio.setMuted(true);
  assert.equal(audio.masterGain.gain.value, 0);
  audio.setMuted(false);
  assert.ok(Math.abs(audio.masterGain.gain.value - 0.2) < 1e-5, "S8-81: unmute must restore master gain");

  audio.setMuted(true);
  send(audio, [AUDIO_OP.SET_MASTER, f(0.35)]);
  assert.equal(audio.masterGain.gain.value, 0);
  audio.setMuted(false);
  assert.ok(Math.abs(audio.masterGain.gain.value - 0.35) < 1e-5, "S8-81: SET_MASTER while muted must apply on unmute");
}

// S8-82 & R2-S8-19: tab hidden while muted then shown resumes context while staying silent
{
  const prevDoc = globalThis.document;
  const listeners = new Map();
  globalThis.document = {
    hidden: false,
    addEventListener(type, fn) { listeners.set(type, fn); },
  };
  try {
    const audio = await newAudio();
    audio.setMuted(true);
    globalThis.document.hidden = true;
    listeners.get("visibilitychange")();
    assert.equal(audio.ctx.state, "suspended");
    globalThis.document.hidden = false;
    listeners.get("visibilitychange")();
    await Promise.resolve();
    assert.equal(audio.ctx.state, "running", "R2-S8-19: showing tab while muted must resume context");
    assert.equal(audio.masterGain.gain.value, 0, "R2-S8-19: output stays silent while muted");
    send(audio, playTone(50));
    audio.ctx.oscillators.at(-1).onended();
    assert.deepEqual(audio.drainEndedVoices(), [50], "R2-S8-19: tones played while muted must end normally");
    audio.setMuted(false);
    await Promise.resolve();
    assert.equal(audio.ctx.state, "running");
    assert.equal(audio.masterGain.gain.value, 1);
  } finally {
    globalThis.document = prevDoc;
  }
}

// S8-83: tone pause stops oscillator, blocks fade while paused, and reschedules remaining duration + release ramp on resume
{
  const audio = await newAudio();
  send(audio, [AUDIO_OP.PLAY_TONE, u(0), f(440), f(0.5), f(0), f(0.3), u(0), u(30), u(0)]);
  const osc1 = audio.ctx.oscillators.at(-1);
  audio.ctx.currentTime = 0.05;
  send(audio, voiceOp(AUDIO_OP.PAUSE_VOICE, 30));
  assert.equal(osc1.stopped, true, "S8-83: pause must stop tone oscillator");
  assert.equal(osc1.onended, null, "S8-83: paused tone must not fire ended while paused");
  const voice = audio.voices.get(30);
  const gainNode = voice.gainNode;
  const envNode = voice.envNode;
  const rampCountBeforeFade = gainNode.gain.ramps.length;
  send(audio, [AUDIO_OP.FADE_VOICE, u(30), f(1.0), u(20)]);
  assert.equal(gainNode.gain.ramps.length, rampCountBeforeFade, "S8-83: fade while paused must not ramp live gain");
  assert.deepEqual(audio.drainEndedVoices(), []);
  assert.equal(audio.voices.has(30), true);

  audio.ctx.currentTime = 0.6;
  send(audio, voiceOp(AUDIO_OP.RESUME_VOICE, 30));
  const osc2 = audio.ctx.oscillators.at(-1);
  assert.notEqual(osc2, osc1, "S8-83: resume must create a new oscillator");
  // Remaining duration is 0.3 - 0.05 = 0.25s, so stop is scheduled at 0.6 + 0.25 + 0.05 = 0.90s
  assert.ok(Math.abs(osc2.stops[0][0] - 0.9) < 1e-4, `S8-83: expected stop at 0.90, got ${osc2.stops[0][0]}`);
  const lastEnvRamp = envNode.gain.ramps.at(-1);
  assert.equal(lastEnvRamp[0], "linear");
  assert.equal(lastEnvRamp[1], 0);
  assert.ok(Math.abs(lastEnvRamp[2] - 0.85) < 1e-4, `S8-83: release ramp must end at 0.85, got ${lastEnvRamp[2]}`);
  assert.ok(Math.abs(gainNode.gain.value - audio._normGain(1.0)) < 1e-4, "R2-S8-18: resumed tone must apply queued fade gain");
}

// R2-S8-17: changing a tone's params or fading keeps its ADSR sustain and release envelope intact
{
  const audio = await newAudio();
  send(audio,
    [AUDIO_OP.PLAY_TONE, u(0), f(440), f(0.5), f(0), f(0.6), u(0), u(60), u(0)],
    [AUDIO_OP.PLAY_TONE, u(0), f(330), f(0.5), f(0), f(0), u(1), u(61), u(0)],
  );
  const oneshot = audio.voices.get(60);
  const looping = audio.voices.get(61);
  assert.notEqual(oneshot.envNode, oneshot.gainNode, "R2-S8-17: envelope and voice gain must use separate nodes");
  const envRampsBefore = [...oneshot.envNode.gain.ramps];
  const loopEnvRampsBefore = [...looping.envNode.gain.ramps];

  audio.ctx.currentTime = 0.2;
  send(audio,
    [AUDIO_OP.SET_VOICE_PARAMS, u(60), f(0.5), f(0), f(1.2)],
    [AUDIO_OP.FADE_VOICE, u(60), f(0.25), u(100)],
    [AUDIO_OP.SET_VOICE_PARAMS, u(61), f(0.5), f(0), f(1)],
  );
  assert.deepEqual(oneshot.envNode.gain.ramps, envRampsBefore, "R2-S8-17: param/fade must not cancel tone release envelope");
  assert.deepEqual(looping.envNode.gain.ramps, loopEnvRampsBefore, "R2-S8-17: param change must keep 0.65 sustain on envNode");
  assert.ok(Math.abs(looping.envNode.gain.value - 0.65) < 1e-5, "R2-S8-17: looping tone sustain must remain 0.65");
  const relRamp = oneshot.envNode.gain.ramps.at(-1);
  assert.equal(relRamp[0], "linear");
  assert.equal(relRamp[1], 0);
  assert.ok(Math.abs(relRamp[2] - 0.6) < 1e-5, `R2-S8-17: release ramp to 0 at 0.6s must remain intact, got ${relRamp[2]}`);
}

// R2-S8-18: gain changes and fades while a clip is paused apply on resume
{
  const audio = await newAudio();
  send(audio, playClip(70, 1));
  const v1 = audio.voices.get(70);
  send(audio,
    voiceOp(AUDIO_OP.PAUSE_VOICE, 70),
    [AUDIO_OP.SET_VOICE_PARAMS, u(70), f(0.1), f(0), f(1)],
    voiceOp(AUDIO_OP.RESUME_VOICE, 70),
  );
  assert.ok(Math.abs(v1.gainNode.gain.value - audio._normGain(0.1)) < 1e-4,
    `R2-S8-18: resumed clip must use gain 0.1, got ${v1.gainNode.gain.value}`);

  send(audio,
    voiceOp(AUDIO_OP.PAUSE_VOICE, 70),
    [AUDIO_OP.FADE_VOICE, u(70), f(0.0), u(50)],
    voiceOp(AUDIO_OP.RESUME_VOICE, 70),
  );
  assert.equal(v1.gainNode.gain.value, 0, "R2-S8-18: paused clip faded to 0 must resume at gain 0");
}

// S8-84: streams pushed while suspended do not accumulate AudioBufferSourceNodes
{
  const audio = await newAudio();
  await audio.ctx.suspend();
  for (let k = 0; k < 50; k++) {
    send(audio, [AUDIO_OP.PUSH_STREAM_PCM, u(1), u(48000), u(1), f(0.1), f(0.2), f(0.3), f(0.4)]);
  }
  assert.equal(audio.streams.get(1).sources.size, 0, "S8-84: suspended context must not accumulate stream sources");
}

// S8-85: waveform table order matches native ban_osc (triangle, sine, sawtooth, square)
{
  const audio = await newAudio();
  for (let i = 0; i < 4; i++) {
    send(audio, [AUDIO_OP.PLAY_TONE, u(i), f(440), f(0.5), f(0), f(0.5), u(0), u(40 + i), u(0)]);
  }
  assert.deepEqual(
    [0, 1, 2, 3].map((i) => audio.voices.get(40 + i).osc.type),
    ["triangle", "sine", "sawtooth", "square"],
    "S8-85: tone waveform order must match native",
  );
}

// S8-86: UNLOAD_CLIP stops any bus track backed by that clip
{
  const audio = await newAudio();
  send(audio,
    [AUDIO_OP.DEFINE_CLIP, u(7), u(48000), u(1), f(0.5), f(0.5)],
    [AUDIO_OP.SET_TRACK, u(0), u(7), f(1.0)],
  );
  assert.equal(audio.busTracks.has(0), true);
  const trackSrc = audio.ctx.sources.at(-1);
  send(audio, [AUDIO_OP.UNLOAD_CLIP, u(7)]);
  assert.equal(audio.busTracks.has(0), false, "S8-86: UNLOAD_CLIP must clear bus track using unloaded clip");
  assert.equal(trackSrc.stopped, true, "S8-86: UNLOAD_CLIP must stop bus track source");
}

// R3-S8-11: bus delay supports up to 5000 ms (5.0 s) matching audio_api.blood
{
  const audio = await newAudio();
  send(audio, [AUDIO_OP.SET_BUS_FX, u(0), u(2), f(2000), f(0.25), f(1.0)]);
  assert.ok(Math.abs(audio.busDelays[0].delayTime.value - 2.0) < 1e-5,
    `R3-S8-11: expected 2.0s delay, got ${audio.busDelays[0].delayTime.value}`);
  send(audio, [AUDIO_OP.SET_BUS_FX, u(0), u(2), f(5000), f(0.25), f(1.0)]);
  assert.ok(Math.abs(audio.busDelays[0].delayTime.value - 5.0) < 1e-5,
    `R3-S8-11: expected 5.0s delay, got ${audio.busDelays[0].delayTime.value}`);
  send(audio, [AUDIO_OP.SET_BUS_FX, u(0), u(2), f(9000), f(0.25), f(1.0)]);
  assert.ok(Math.abs(audio.busDelays[0].delayTime.value - 5.0) < 1e-5,
    `R3-S8-11: delay above 5000ms must clamp to 5.0s, got ${audio.busDelays[0].delayTime.value}`);
}

// R5-S8-4, R6-S8-1, & A6-PL-1: FADE_VOICE and SET_VOICE_PARAMS anchor the logical tracked gain at now
// so steady-gain fades, mid-fade updates, and same-quantum 0ms fades + ramps never jump or lose immediate changes
{
  const audio = await newAudio();
  send(audio, [AUDIO_OP.PLAY_TONE, u(1), f(440), f(1.0), f(0), f(0), u(1), u(80), u(0)]);
  const v = audio.voices.get(80);
  const initialGain = v.gainNode.gain.value;
  const fullGain = audio._normGain(1.0);

  // R6-S8-1: steady-gain fade after 2s must anchor current gain at t=2.0 before linearRamp to t=3.0
  audio.ctx.currentTime = 2.0;
  v.gainNode.gain.ramps.length = 0;
  send(audio, [AUDIO_OP.FADE_VOICE, u(80), f(0.0), u(1000)]);
  assert.deepEqual(
    v.gainNode.gain.ramps,
    [["cancel", 2.0], ["set", initialGain, 2.0], ["linear", 0, 3.0]],
    "R6-S8-1: steady-gain FADE_VOICE must anchor current gain at now before linearRampToValueAtTime",
  );

  // R6-S8-1: mid-fade re-fade must anchor analytical faded gain at now (ignoring stale gain.value)
  v.gainNode.gain.value = 0.999; // simulate stale Chromium audio-thread value
  audio.ctx.currentTime = 2.8;
  v.gainNode.gain.ramps.length = 0;
  send(audio, [AUDIO_OP.FADE_VOICE, u(80), f(1.0), u(500)]);
  const expectedAt28 = initialGain * (1 - 0.8);
  assert.equal(v.gainNode.gain.ramps.length, 3);
  assert.deepEqual(v.gainNode.gain.ramps[0], ["cancel", 2.8]);
  assert.equal(v.gainNode.gain.ramps[1][0], "set");
  assert.ok(Math.abs(v.gainNode.gain.ramps[1][1] - expectedAt28) < 1e-6,
    `R6-S8-1: expected anchor ${expectedAt28}, got ${v.gainNode.gain.ramps[1][1]}`);
  assert.equal(v.gainNode.gain.ramps[1][2], 2.8);
  assert.deepEqual(v.gainNode.gain.ramps[2], ["linear", fullGain, 3.3]);

  // R5-S8-4: SET_VOICE_PARAMS during a fade holds the analytical gain at now before starting setTargetAtTime
  v.gainNode.gain.value = 0.999;
  audio.ctx.currentTime = 3.0;
  v.gainNode.gain.ramps.length = 0;
  send(audio, [AUDIO_OP.SET_VOICE_PARAMS, u(80), f(0.0), f(0), f(1)]);
  const expectedAt30 = expectedAt28 + (fullGain - expectedAt28) * ((3.0 - 2.8) / 0.5);
  assert.equal(v.gainNode.gain.ramps.length, 3);
  assert.deepEqual(v.gainNode.gain.ramps[0], ["cancel", 3.0]);
  assert.equal(v.gainNode.gain.ramps[1][0], "set");
  assert.ok(Math.abs(v.gainNode.gain.ramps[1][1] - expectedAt30) < 1e-6,
    `R5-S8-4: expected anchor ${expectedAt30}, got ${v.gainNode.gain.ramps[1][1]}`);
  assert.equal(v.gainNode.gain.ramps[1][2], 3.0);
  assert.deepEqual(v.gainNode.gain.ramps[2], ["target", 0, 3.0, 0.01]);

  // A6-PL-1: same-quantum 0ms fade to 0 followed by 128ms fade to 1 (and SET_VOICE_PARAMS) preserves immediate 0
  // even when AudioParam.value stays stale at 1.0 before the audio thread renders
  send(audio, playClip(81, 1, { loop: true }));
  const vc = audio.voices.get(81);
  const clipNorm1 = audio._normGain(1.0);
  const origSetValue = vc.gainNode.gain.setValueAtTime.bind(vc.gainNode.gain);
  const origLinear = vc.gainNode.gain.linearRampToValueAtTime.bind(vc.gainNode.gain);
  const origTarget = vc.gainNode.gain.setTargetAtTime.bind(vc.gainNode.gain);
  // Pin .value to stale 1.0 as Chromium does within the same render quantum
  vc.gainNode.gain.setValueAtTime = (val, t) => { origSetValue(val, t); vc.gainNode.gain.value = 1.0; };
  vc.gainNode.gain.linearRampToValueAtTime = (val, t) => { origLinear(val, t); vc.gainNode.gain.value = 1.0; };
  vc.gainNode.gain.setTargetAtTime = (val, t, tc) => { origTarget(val, t, tc); vc.gainNode.gain.value = 1.0; };

  audio.ctx.currentTime = 4.0;
  vc.gainNode.gain.ramps.length = 0;
  send(audio,
    [AUDIO_OP.FADE_VOICE, u(81), f(0.0), u(0)],
    [AUDIO_OP.FADE_VOICE, u(81), f(1.0), u(128)],
  );
  assert.deepEqual(
    vc.gainNode.gain.ramps,
    [
      ["cancel", 4.0], ["set", 0, 4.0],
      ["cancel", 4.0], ["set", 0, 4.0], ["linear", clipNorm1, 4.128],
    ],
    "A6-PL-1: same-quantum 0ms fade then linear ramp must anchor at 0, not stale AudioParam.value",
  );

  // Same-quantum 0ms fade to 0 followed by SET_VOICE_PARAMS to 1 must also anchor at 0
  vc.gainNode.gain.ramps.length = 0;
  send(audio,
    [AUDIO_OP.FADE_VOICE, u(81), f(0.0), u(0)],
    [AUDIO_OP.SET_VOICE_PARAMS, u(81), f(1.0), f(0), f(1)],
  );
  assert.deepEqual(
    vc.gainNode.gain.ramps,
    [
      ["cancel", 4.0], ["set", 0, 4.0],
      ["cancel", 4.0], ["set", 0, 4.0], ["target", clipNorm1, 4.0, 0.01],
    ],
    "A6-PL-1: same-quantum 0ms fade then SET_VOICE_PARAMS must anchor at 0",
  );

  // Subsequent fade after setTargetAtTime advances evaluates exponential curve at now
  audio.ctx.currentTime = 4.01;
  vc.gainNode.gain.ramps.length = 0;
  send(audio, [AUDIO_OP.FADE_VOICE, u(81), f(0.0), u(100)]);
  const expectedExp = clipNorm1 * (1 - Math.exp(-1));
  assert.equal(vc.gainNode.gain.ramps[1][0], "set");
  assert.ok(Math.abs(vc.gainNode.gain.ramps[1][1] - expectedExp) < 1e-6,
    `A6-PL-1: post-target fade must anchor at exponential value ${expectedExp}, got ${vc.gainNode.gain.ramps[1][1]}`);
}

// R5-S8-5: SEEK_VOICE seeks playing and paused tones, and ends tones sought past duration
{
  const audio = await newAudio();
  send(audio, [AUDIO_OP.PLAY_TONE, u(1), f(440), f(0.5), f(0), f(2.0), u(0), u(90), u(0)]);
  const v = audio.voices.get(90);
  const firstOsc = v.osc;
  // Seek to 1.9 s (91200 frames at 48 kHz)
  send(audio, [AUDIO_OP.SEEK_VOICE, u(90), u(91200), u(0)]);
  assert.equal(firstOsc.stopped, true, "R5-S8-5: seeking a tone must stop the previous oscillator");
  assert.ok(v.osc && v.osc !== firstOsc, "R5-S8-5: seeking within duration must start a new oscillator");
  assert.ok(Math.abs(v.elapsedSec - 1.9) < 1e-5);
  assert.ok(Math.abs(v.osc.stops[0][0] - (audio.ctx.currentTime + 0.1 + 0.05)) < 1e-5,
    "R5-S8-5: sought tone must stop after remaining duration");
  // Seek past duration ends the voice immediately
  send(audio, [AUDIO_OP.SEEK_VOICE, u(90), u(96000), u(0)]);
  assert.equal(audio.voices.has(90), false, "R5-S8-5: seeking a tone past duration must end it");
  assert.ok(audio.drainEndedVoices().includes(90));

  // Seeking a paused tone updates elapsedSec for resume
  send(audio,
    [AUDIO_OP.PLAY_TONE, u(1), f(440), f(0.5), f(0), f(2.0), u(0), u(91), u(0)],
    voiceOp(AUDIO_OP.PAUSE_VOICE, 91),
    [AUDIO_OP.SEEK_VOICE, u(91), u(91200), u(0)],
    voiceOp(AUDIO_OP.RESUME_VOICE, 91),
  );
  const v2 = audio.voices.get(91);
  assert.ok(Math.abs(v2.elapsedSec - 1.9) < 1e-5, "R5-S8-5: paused tone seek must apply on resume");
}

// S4-1 & S4-3: short/truncated payloads skip cleanly both when locked and unlocked, and trailing partial PCM bytes stay in bounds
{
  const locked = new BloodyWebAudio();
  // Short PLAY_TONE (28 < 32) and short PLAY_CLIP (28 < 36) while locked must skip without queueing bogus voice ids
  send(locked,
    [AUDIO_OP.PLAY_TONE, u(1), f(440), f(0.5), f(0), f(0.1), u(0), u(777)],
    [AUDIO_OP.PLAY_CLIP, u(1), f(1), f(0), f(1), u(0), u(0), u(888)],
    playTone(999),
  );
  assert.deepEqual(locked.drainEndedVoices(), [999],
    "S4-1: locked context must skip short PLAY_TONE/PLAY_CLIP before queueing ended voice ids");

  const audio = await newAudio();
  const reports = [];
  audio.setClipReadinessCallback((id, st) => reports.push([id, st]));
  send(audio,
    [AUDIO_OP.PLAY_TONE, u(1), f(440)], // short (8 < 32)
    [AUDIO_OP.PLAY_CLIP, u(1), f(1), f(0)], // short (12 < 36)
    [AUDIO_OP.SET_MASTER], // short (0 < 4)
    [AUDIO_OP.SET_BUS_FX, u(0), u(1)], // short (8 < 20)
    [AUDIO_OP.DEFINE_CLIP, u(55), u(48000)], // short (8 < 12)
    [AUDIO_OP.SET_BUS_GAIN, u(0)], // short (4 < 8)
    [AUDIO_OP.SET_TRACK, u(0), u(1)], // short (8 < 12)
    [AUDIO_OP.SET_VOICE_PARAMS, u(1), f(0.5)], // short (8 < 16)
    [AUDIO_OP.SEEK_VOICE, u(1), u(0)], // short (8 < 12)
    [AUDIO_OP.FADE_VOICE, u(1), f(0.5)], // short (8 < 12)
    [AUDIO_OP.PUSH_STREAM_PCM, u(1), u(48000)], // short (8 < 12)
    playTone(95),
  );
  assert.equal(audio.voices.has(95), true, "S4-1: valid event after short commands must still execute");
  assert.deepEqual(reports, [], "S4-1: short DEFINE_CLIP must skip cleanly without mutating clip readiness");

  // Unaligned trailing bytes in DEFINE_CLIP (12 header + 6 bytes = 1 sample + 2 stray bytes) must stay within off + plen
  const rawBuf = new ArrayBuffer(64);
  const dv = new DataView(rawBuf);
  dv.setUint32(0, AUDIO_OP.DEFINE_CLIP, true);
  dv.setUint32(4, 18, true); // 12 header + 6 bytes (not a multiple of 4)
  dv.setUint32(8, 56, true); // clipId
  dv.setUint32(12, 48000, true); // sampleRate
  dv.setUint32(16, 1, true); // channels
  dv.setFloat32(20, 0.25, true); // 1 valid sample
  dv.setUint16(24, 0xFFFF, true); // 2 stray trailing bytes
  audio.drainEvents({ buffer: rawBuf }, 0, 26);
  assert.equal(audio.clips.has(56), true, "S4-3: DEFINE_CLIP with stray trailing bytes must decode complete frames within plen");
  assert.equal(audio.clips.get(56).getChannelData(0).length, 1);
}

// Canonical Bloody voice stealing policy (F6)
{
  // Comparator unit checks: silent -> non-looping -> lower gain -> older id
  assert.equal(stealsBefore({ voiceId: 10, looping: true, gain: 0 }, { voiceId: 1, looping: false, gain: 0.1 }), true);
  assert.equal(stealsBefore({ voiceId: 10, looping: false, gain: 1.0 }, { voiceId: 1, looping: true, gain: 0.1 }), true);
  assert.equal(stealsBefore({ voiceId: 10, looping: false, gain: 0.4 }, { voiceId: 1, looping: false, gain: 0.8 }), true);
  assert.equal(stealsBefore({ voiceId: 1, looping: false, gain: 0.5 }, { voiceId: 2, looping: false, gain: 0.5005 }), true);

  // Silent incoming voice (gain <= 0) is rejected even when slots are free, and when full
  const audioFree = await newAudio();
  send(audioFree, playClip(199, 1, { gain: 0 }), playTone(198, { gain: 0, dur: 0.5 }));
  assert.deepEqual(audioFree.drainEndedVoices(), [199, 198], "silent incoming voices must be rejected even with free slots");
  assert.equal(audioFree.voices.size, 0);

  const audio = await newAudio();
  for (let v = 1; v <= MAX_POLYPHONY; v++) send(audio, playClip(v, 1, { gain: 0.5 }));
  send(audio, playClip(200, 1, { gain: 0 }), playTone(201, { gain: 0, dur: 0.5 }));
  assert.deepEqual(audio.drainEndedVoices(), [200, 201], "silent incoming voices must be rejected when full");
  assert.equal(audio.voices.size, MAX_POLYPHONY);

  // Quieter non-looping incoming cannot steal louder non-looping victim
  send(audio, playClip(202, 1, { gain: 0.2 }));
  assert.deepEqual(audio.drainEndedVoices(), [202], "quieter non-looping voice must be dropped");

  // Louder or equal non-looping incoming steals lowest-gain / oldest non-looping victim
  send(audio, [AUDIO_OP.SET_VOICE_PARAMS, u(10), f(0.25), f(0), f(1)]);
  send(audio, playClip(203, 1, { gain: 0.3 }));
  assert.deepEqual(audio.drainEndedVoices(), [10], "incoming 0.3 must steal quietest victim (id 10, gain 0.25)");
  assert.equal(audio.voices.has(203), true);

  // Silent (muted) looping voice is stolen before audible one-shots
  send(audio, [AUDIO_OP.STOP_VOICE, u(203)]);
  send(audio, playClip(204, 1, { loop: true, gain: 0.5 }));
  send(audio, [AUDIO_OP.SET_VOICE_PARAMS, u(204), f(0.0), f(0), f(1)]);
  assert.equal(audio.voices.size, MAX_POLYPHONY);
  send(audio, playClip(205, 1, { gain: 0.1 }));
  assert.deepEqual(audio.drainEndedVoices(), [204], "silent loop must be stolen before audible one-shot");
  assert.equal(audio.voices.has(205), true);

  // Looping incoming evicts audible non-looping even when non-looping is louder
  const audio2 = await newAudio();
  for (let v = 1; v <= MAX_POLYPHONY; v++) send(audio2, playClip(v, 1, { gain: 1.0 }));
  send(audio2, playClip(300, 1, { loop: true, gain: 0.1 }));
  assert.deepEqual(audio2.drainEndedVoices(), [1], "looping incoming must evict audible non-looping victim");
  assert.equal(audio2.voices.has(300), true);

  // Non-looping incoming CANNOT evict audible looping victim when pool is all loops
  const audio3 = await newAudio();
  for (let v = 1; v <= MAX_POLYPHONY; v++) send(audio3, playClip(v, 1, { loop: true, gain: 0.6 }));
  send(audio3, playClip(400, 1, { loop: false, gain: 2.0 }));
  assert.deepEqual(audio3.drainEndedVoices(), [400], "non-looping incoming must not evict audible looping victim");
  // Quieter loop cannot evict louder loop
  send(audio3, playClip(401, 1, { loop: true, gain: 0.4 }));
  assert.deepEqual(audio3.drainEndedVoices(), [401], "quieter looping incoming must not evict louder looping victim");
  // Equal-or-louder loop evicts oldest loop
  send(audio3, playClip(402, 1, { loop: true, gain: 0.6 }));
  assert.deepEqual(audio3.drainEndedVoices(), [1], "equal-gain looping incoming must evict oldest loop");
  assert.equal(audio3.voices.has(402), true);
}

// Browser audio unlock loop retention, stale one-shot discard, and explicit unlockState (F6)
{
  const audio = new BloodyWebAudio();
  assert.equal(audio.unlocked, false);
  assert.equal(audio.ready, false);
  assert.equal(audio.unlockState, AUDIO_UNLOCK_STATE.LOCKED);

  send(audio,
    [AUDIO_OP.DEFINE_CLIP, u(1), u(48000), u(1), f(0.5), f(-0.5)],
    [AUDIO_OP.DEFINE_CLIP, u(2), u(48000), u(1), f(0.25), f(-0.25)],
    [AUDIO_OP.SET_BUS_GAIN, u(3), f(0.5)],
    playClip(10, 1, { loop: true, gain: 0.4 }),
    playTone(11, { loop: true, gain: 0.3, freq: 220 }),
    playClip(12, 1, { loop: false, gain: 1.0 }),
    playTone(13, { loop: false, gain: 0.8 }),
    playClip(14, 1, { loop: true, gain: 0.5 }),
    playClip(15, 2, { loop: true, gain: 0.5 }),
    // Mutate pending loops before unlock: update params, stop 14, unload clip 2 (kills 15)
    [AUDIO_OP.SET_VOICE_PARAMS, u(10), f(0.75), f(-0.25), f(1.2)],
    [AUDIO_OP.FADE_VOICE, u(11), f(0.6), u(100)],
    voiceOp(AUDIO_OP.STOP_VOICE, 14),
    [AUDIO_OP.UNLOAD_CLIP, u(2)],
  );
  // Stale one-shots (12, 13) and unloaded-clip loop (15) ended immediately; stopped loop (14) dropped cleanly; loops 10 & 11 preserved!
  assert.deepEqual(audio.drainEndedVoices(), [12, 13, 15]);
  assert.equal(audio.pendingLoopCount, 2);
  assert.equal(audio.voices.size, 0);
  assert.equal(audio.ready, false);

  // If browser refuses early resume (stays suspended), loops remain preserved
  const origResume = audio.ctx.resume.bind(audio.ctx);
  audio.ctx.resume = async () => {};
  assert.equal(await audio.unlock(), false);
  assert.equal(audio.unlocked, false);
  assert.equal(audio.unlockState, AUDIO_UNLOCK_STATE.LOCKED);
  assert.equal(audio.pendingLoopCount, 2);

  // Once real gesture succeeds, context runs and preserved ambient loops replay with updated params
  audio.ctx.resume = origResume;
  assert.equal(await audio.unlock(), true);
  assert.equal(audio.unlocked, true);
  assert.equal(audio.ready, true);
  assert.equal(audio.unlockState, AUDIO_UNLOCK_STATE.RUNNING);
  assert.equal(audio.pendingLoopCount, 0);
  assert.deepEqual([...audio.voices.keys()], [10, 11]);
  assert.ok(Math.abs(audio.voices.get(10).gain - 0.75) < 1e-5);
  assert.ok(Math.abs(audio.voices.get(10).pitch - 1.2) < 1e-5);
  assert.ok(Math.abs(audio.voices.get(11).gain - 0.6) < 1e-5);
  assert.deepEqual(audio.drainEndedVoices(), []);
}

// Rank 8: scheduled clip playback (delay_sec), clockSec / getVoicePosition, and STOP_BUS (unlocked & locked)
{
  const audio = await newAudio();
  audio.ctx.currentTime = 1.5;
  assert.equal(audio.clockSec, 1.5);
  assert.equal(audio.getVoicePosition(999), -1);

  send(audio, playClip(501, 1, { start: 0.25, dur: 1.0, delay: 0.4, bus: 0 }));
  const delStart = lastSource(audio).starts[0];
  assert.equal(delStart.length, 3);
  assert.ok(Math.abs(delStart[0] - 1.9) < 1e-5, `delay_sec must schedule src.start at ctx.currentTime + delaySec, got ${delStart[0]}`);
  assert.equal(delStart[1], 0.25);
  assert.equal(delStart[2], 1.0);
  assert.ok(Math.abs(audio.getVoicePosition(501) - 0.25) < 1e-5, "delayed voice stays at startSec until scheduled start");
  audio.ctx.currentTime = 2.4;
  assert.ok(Math.abs(audio.getVoicePosition(501) - 0.75) < 1e-5, "voice position advances after scheduled start");

  // Pausing before scheduled start preserves remaining delay on resume
  audio.ctx.currentTime = 3.0;
  send(audio, playClip(502, 1, { start: 0.0, delay: 0.5, bus: 1 }));
  assert.deepEqual(lastSource(audio).starts, [[3.5, 0]]);
  audio.ctx.currentTime = 3.2;
  send(audio, voiceOp(AUDIO_OP.PAUSE_VOICE, 502));
  assert.equal(audio.getVoicePosition(502), 0);
  audio.ctx.currentTime = 4.0;
  send(audio, voiceOp(AUDIO_OP.RESUME_VOICE, 502));
  assert.ok(Math.abs(lastSource(audio).starts[0][0] - 4.3) < 1e-5, "resume must reschedule remaining 0.3s delay");

  // STOP_BUS stops only voices on the targeted bus without reporting ended voices
  send(audio,
    playClip(510, 1, { loop: true, bus: 0 }),
    playTone(511, { loop: true, bus: 0 }),
    playClip(512, 1, { loop: true, bus: 2 }),
  );
  send(audio, [AUDIO_OP.STOP_BUS, u(0)]);
  assert.equal(audio.voices.has(501), false);
  assert.equal(audio.voices.has(510), false);
  assert.equal(audio.voices.has(511), false);
  assert.equal(audio.voices.has(502), true);
  assert.equal(audio.voices.has(512), true);
  assert.deepEqual(audio.drainEndedVoices(), [], "STOP_BUS is an explicit stop and must not queue ended voices");
  assert.equal(audio.getVoicePosition(510), -1);

  // STOP_BUS while locked cancels pre-unlock pending loops on that bus while preserving other buses
  const locked = new BloodyWebAudio();
  send(locked,
    [AUDIO_OP.DEFINE_CLIP, u(1), u(48000), u(1), f(0.5), f(-0.5)],
    playClip(601, 1, { loop: true, bus: 3, delay: 0.25 }),
    playTone(602, { loop: true, bus: 3 }),
    playClip(603, 1, { loop: true, bus: 1, delay: 0.5 }),
    [AUDIO_OP.STOP_BUS, u(3)],
  );
  assert.equal(locked.pendingLoopCount, 1);
  assert.deepEqual(locked.drainEndedVoices(), []);
  await locked.unlock();
  assert.deepEqual([...locked.voices.keys()], [603]);
  assert.deepEqual(lastSource(locked).starts, [[0.5, 0]], "pending loop delay_sec must apply on unlock replay");
}

{
  globalThis.window = {};
  const audio = new BloodyWebAudio();
  assert.equal(audio.unlockState, AUDIO_UNLOCK_STATE.UNAVAILABLE);
  send(audio, playTone(1), [AUDIO_OP.SET_MASTER, f(0.5)]);
  assert.deepEqual(audio.drainEndedVoices(), [1]);
  assert.equal(await audio.unlock(), false);
}

console.log("ok: bloody_webaudio.js sub-regions, ended voices, clip readiness, voice stealing, unlock loop retention, scheduling, stop_bus, and regressions");
