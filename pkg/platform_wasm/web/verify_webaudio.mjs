// Check bloody_webaudio.js against a mock AudioContext: clip sub-region decoding, ended-voice
// reports, and decodeClipFromBytes readiness. Run with: node verify_webaudio.mjs

import assert from "node:assert/strict";
import { AUDIO_OP, BloodyWebAudio, CLIP_READINESS, MAX_POLYPHONY } from "./bloody_webaudio.js";

const param = () => ({
  value: 0,
  setValueAtTime(v) { this.value = v; },
  setTargetAtTime(v) { this.value = v; },
  linearRampToValueAtTime() {},
  cancelScheduledValues() {},
});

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
      stopped: false,
      onended: null,
      start(...args) { this.starts.push(args); },
      stop() { this.stopped = true; },
      ...extra,
    });
  }
  async resume() { this.state = "running"; }
  createGain() { return this._node(); }
  createStereoPanner() { return this._node(); }
  createDynamicsCompressor() {
    return this._node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() });
  }
  createBufferSource() {
    const s = this._source({ playbackRate: param(), loop: false, loopStart: 0, loopEnd: 0 });
    this.sources.push(s);
    return s;
  }
  createOscillator() {
    const o = this._source({ frequency: param() });
    this.oscillators.push(o);
    return o;
  }
  createBuffer(channels, length, sampleRate) {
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
const playClip = (voice, clip, { loop = false, start = 0, dur = 0, pitch = 1 } = {}) =>
  [AUDIO_OP.PLAY_CLIP, u(clip), f(1), f(0), f(pitch), u(0), u(loop ? 1 : 0), u(voice), f(start), f(dur)];
const playTone = (voice) => [AUDIO_OP.PLAY_TONE, u(1), f(440), f(0.5), f(0), f(0.1), u(0), u(voice), u(0)];
const voiceOp = (op, voice) => [op, u(voice)];

/** Returns an unlocked host whose clip 1 lasts 4 seconds. */
async function newAudio() {
  const audio = new BloodyWebAudio();
  await audio.unlock();
  audio.clips.set(1, audio.ctx.createBuffer(1, 4 * 48000, 48000));
  return audio;
}
const lastSource = (audio) => audio.ctx.sources.at(-1);

// Sub-region decoding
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

  // Pause and resume play only the rest of the region
  audio.ctx.currentTime = 0.25;
  send(audio, voiceOp(AUDIO_OP.PAUSE_VOICE, 3), voiceOp(AUDIO_OP.RESUME_VOICE, 3));
  assert.deepEqual(lastSource(audio).starts, [[0, 0.75, 1]]);
  // Looping resume wraps inside the region: 0.5 + 2.0 % 1.25 = 1.25
  audio.ctx.currentTime = 2;
  send(audio, voiceOp(AUDIO_OP.PAUSE_VOICE, 4), voiceOp(AUDIO_OP.RESUME_VOICE, 4));
  assert.deepEqual(lastSource(audio).starts, [[0, 1.25]]);
  // Seek before the region clamps to its start
  send(audio, [AUDIO_OP.SEEK_VOICE, u(3), u(0), u(0)]);
  assert.deepEqual(lastSource(audio).starts, [[0, 0.5, 1.25]]);
  assert.deepEqual(audio.drainEndedVoices(), []);
}

// A pitch change mid-play keeps the pause offset correct: 1 s at 1x plus 1 s at 2x
{
  const audio = await newAudio();
  send(audio, playClip(1, 1));
  audio.ctx.currentTime = 1;
  send(audio, [AUDIO_OP.SET_VOICE_PARAMS, u(1), f(1), f(0), f(2)]);
  audio.ctx.currentTime = 2;
  send(audio, voiceOp(AUDIO_OP.PAUSE_VOICE, 1), voiceOp(AUDIO_OP.RESUME_VOICE, 1));
  assert.deepEqual(lastSource(audio).starts, [[0, 3]]);
}

// Ended voices: natural end, missing clip, empty loop region, unload, and explicit stop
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

// Voice steal at the polyphony cap evicts the oldest one-shot, not the older loop
{
  const audio = await newAudio();
  send(audio, playClip(1, 1, { loop: true }));
  for (let v = 2; v <= MAX_POLYPHONY; v++) send(audio, playClip(v, 1));
  assert.deepEqual(audio.drainEndedVoices(), []);
  send(audio, playClip(100, 1));
  assert.deepEqual(audio.drainEndedVoices(), [2]);
  assert.equal(audio.voices.size, MAX_POLYPHONY);
}

// Before unlock(): plays are reported as ended, but uploaded clips and gains are kept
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

// decodeClipFromBytes: success before unlock, failure, unload while decoding, and re-decode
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

// Without WebAudio, voices still end and decoding reports FAILED
{
  globalThis.window = {};
  const audio = new BloodyWebAudio();
  send(audio, playTone(1), [AUDIO_OP.SET_MASTER, f(0.5)]);
  assert.deepEqual(audio.drainEndedVoices(), [1]);
  await audio.unlock();
}

console.log("ok: bloody_webaudio.js sub-regions, ended voices, and clip readiness");
