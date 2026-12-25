// Bloody WebHost: loads a Bloody Wasm module and connects it to a canvas, input, audio, assets,
// save storage, and a frame loop. Every part except the canvas and the module is optional.

import { attachWebInput, autoFitCanvas, createFrameLoop, createStorageDriver } from "./bloody_webinput.js";

// Browsers accept different events as a user gesture. Touch, for example, counts at touchend.
const GESTURE_EVENTS = ["pointerdown", "pointerup", "touchend", "keydown"];
const MAX_RETRY_MS = 60000;

/**
 * Instantiates a Wasm module from a URL, `Response`, bytes, or `WebAssembly.Module`.
 * Falls back to `WebAssembly.instantiate` when streaming is missing or fails, for example because
 * the server does not send `application/wasm`.
 */
export async function instantiateWasm(source, imports = {}) {
  const input = await source;
  if (input instanceof WebAssembly.Module) return WebAssembly.instantiate(input, imports);
  if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return (await WebAssembly.instantiate(input, imports)).instance;
  }
  const isUrl = typeof input === "string" || input instanceof URL;
  const response = isUrl ? await fetch(input) : input;
  if (!response.ok) throw new Error(`BloodyWebHost: HTTP ${response.status} loading "${response.url || input}"`);
  if (typeof WebAssembly.instantiateStreaming === "function") {
    try {
      return (await WebAssembly.instantiateStreaming(response.clone(), imports)).instance;
    } catch (_) {
      // The buffered path below reports the error if the module itself is invalid.
    }
  }
  return (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
}

/**
 * Options:
 * - `canvas`: required.
 * - `wasm`: required. See `instantiateWasm`. `imports` is its import object.
 * - `init(host)`: runs once after the save is loaded. Defaults to calling the `init` export.
 * - `step(dtSec, host)`: advances the module. Defaults to calling the `step_frame` export with `dtSec`.
 * - `onFrame(host, dtSec, nowMs)`: runs after each step, for example to execute GPU commands.
 * - `input`: `attachWebInput` handlers. `overlaySelector` marks DOM that keeps its own input.
 * - `maxDpr`, `onResize(width, height, dpr)`: canvas fitting.
 * - `maxDtSec`: largest delta passed to `step`, 0.1 by default.
 * - `audio`: a `BloodyWebAudio`. The first user gesture unlocks it. The caller owns it.
 * - `assets`, `preload`, `onPreload(loaded, total, path)`: a `BloodyWebAssets` and the paths to fetch
 *   before `init`. Results are in `host.preloaded`.
 * - `storage`: `{ key, backend, flushIntervalMs, retryMs }`, or true for the defaults. `backend` is
 *   `localStorage` or `createIndexedDbStorage()`.
 * - `pauseOnBlur`: also pause while the window has no focus. A hidden page always pauses.
 * - `onPause(reason)`, `onResume(reason)`: run when the frame loop stops and starts again.
 * - `onError(error, phase)`: receives "storage-load", "storage-flush", "audio", and "frame" errors.
 *   Defaults to `console.error`. A "frame" error pauses the loop with the reason "error".
 *
 * Wasm exports the host uses when present: `init`, `step_frame`, `bloody_wasm_canvas_set`, the
 * `bloody_wasm_*` input setters, `audio_mark_voice_ended(voice_id)`,
 * `audio_set_clip_readiness(clip_id, status)`, `audio_event_ptr`, and `audio_event_len`.
 * `storage` requires the exports listed for `createStorageDriver`.
 */
export class BloodyWebHost {
  constructor(options) {
    if (!options || !options.canvas) throw new Error("BloodyWebHost: options.canvas is required");
    if (!options.wasm) throw new Error("BloodyWebHost: options.wasm is required");
    this.options = options;
    this.canvas = options.canvas;
    this.audio = options.audio || null;
    this.assets = options.assets || null;
    this.preloaded = new Map();
    this.instance = null;
    this.exports = null;
    this.input = null;
    this.storage = null;
    this.dpr = 1;
    this.destroyed = false;

    this._storageOptions = options.storage === true ? {} : options.storage || null;
    this._loop = createFrameLoop({
      maxDtSec: options.maxDtSec,
      onFrame: (dtSec, nowMs) => this._frame(dtSec, nowMs),
    });
    this._ready = false;
    this._pauseReasons = new Set();
    this._cleanups = [];
    this._nextFlushAt = 0;
    this._flushPromise = null;
    this._retryTimer = null;
    this._retryCount = 0;
  }

  get running() {
    return this._loop.running;
  }

  /** Loads the module and starts the frame loop. Call it once. */
  async start() {
    const { options } = this;
    try {
      if (this.audio) this._unlockAudioOnGesture();
      const preload = options.preload || [];
      const [instance, preloaded] = await Promise.all([
        instantiateWasm(options.wasm, options.imports),
        preload.length > 0 ? this._preload(preload) : this.preloaded,
      ]);
      this._checkAlive();
      this.instance = instance;
      this.exports = instance.exports;
      this.preloaded = preloaded;
      if (typeof this.exports.__wasm_call_ctors === "function") this.exports.__wasm_call_ctors();
      if (this.audio && typeof this.audio.setClipReadinessCallback === "function" && typeof this.exports.audio_set_clip_readiness === "function") {
        this.audio.setClipReadinessCallback((clipId, status) => {
          if (!this.destroyed) this.exports.audio_set_clip_readiness(clipId, status);
        });
        this._cleanups.push(() => this.audio.setClipReadinessCallback(null));
      }

      this._cleanups.push(autoFitCanvas(this.canvas, options.maxDpr, (dpr, width, height) => {
        this.dpr = dpr;
        if (typeof this.exports.bloody_wasm_canvas_set === "function") {
          this.exports.bloody_wasm_canvas_set(width, height, dpr);
        }
        if (options.onResize) options.onResize(width, height, dpr);
      }));

      if (this._storageOptions) await this._loadSave();
      this._checkAlive();
      if (options.init) await options.init(this);
      else if (typeof this.exports.init === "function") this.exports.init();
      this._checkAlive();
      if (!options.step && typeof this.exports.step_frame !== "function") {
        throw new Error('BloodyWebHost: pass options.step or export "step_frame" from the Wasm module');
      }

      this.input = attachWebInput(this.canvas, options.input);
      this._cleanups.push(() => this.input.detach());
      this._attachLifecycle();
      this._ready = true;
      if (this._pauseReasons.size === 0) this._loop.start();
      return this;
    } catch (err) {
      this.destroy();
      throw err;
    }
  }

  /** Stops the frame loop until `resume` is called with the same reason. */
  pause(reason = "manual") {
    if (this.destroyed || this._pauseReasons.has(reason)) return;
    const wasActive = this._pauseReasons.size === 0;
    this._pauseReasons.add(reason);
    if (!wasActive || !this._ready) return;
    this._loop.stop();
    if (this.options.onPause) this.options.onPause(reason);
  }

  /** Removes one pause reason. The frame loop restarts once no reasons remain. */
  resume(reason = "manual") {
    if (this.destroyed || !this._pauseReasons.delete(reason)) return;
    if (this._pauseReasons.size > 0 || !this._ready) return;
    if (this.options.onResume) this.options.onResume(reason);
    this._loop.start();
  }

  /** Stops the loop, starts a last flush, and removes every listener the host added. */
  destroy() {
    if (this.destroyed) return;
    this._loop.stop();
    if (this._ready) this._flushSave(true);
    this.destroyed = true;
    this._ready = false;
    clearTimeout(this._retryTimer);
    for (const cleanup of this._cleanups.splice(0).reverse()) cleanup();
  }

  _checkAlive() {
    if (this.destroyed) throw new Error("BloodyWebHost: destroyed while starting");
  }

  _report(err, phase) {
    if (this.options.onError) this.options.onError(err, phase);
    else console.error(`BloodyWebHost: ${phase} failed`, err);
  }

  _listen(target, type, listener, listenerOptions) {
    target.addEventListener(type, listener, listenerOptions);
    const remove = () => target.removeEventListener(type, listener, listenerOptions);
    this._cleanups.push(remove);
    return remove;
  }

  _preload(paths) {
    if (!this.assets) throw new Error("BloodyWebHost: options.preload needs options.assets");
    return this.assets.preloadManifest(paths, this.options.onPreload);
  }

  _unlockAudioOnGesture() {
    const removers = [];
    // Every gesture tries again until one succeeds, because the browser may refuse an early one.
    const onGesture = async () => {
      try {
        await this.audio.unlock();
        for (const remove of removers.splice(0)) remove();
      } catch (err) {
        this._report(err, "audio");
      }
    };
    for (const type of GESTURE_EVENTS) {
      removers.push(this._listen(window, type, onGesture, { capture: true, passive: true }));
    }
  }

  _attachLifecycle() {
    const onVisibility = () => {
      if (document.hidden) {
        this.pause("hidden");
        this._flushSave(true);
      } else {
        this.resume("hidden");
      }
    };
    this._listen(document, "visibilitychange", onVisibility);
    this._listen(window, "pagehide", () => this._flushSave(true));
    if (document.hidden) this._pauseReasons.add("hidden");
    if (this.options.pauseOnBlur) {
      this._listen(window, "blur", () => this.pause("blur"));
      this._listen(window, "focus", () => this.resume("blur"));
    }
  }

  _frame(dtSec, nowMs) {
    const { exports, audio, options } = this;
    try {
      this.input.syncToWasm(exports);
      if (audio) {
        for (const voiceId of audio.drainEndedVoices()) {
          if (typeof exports.audio_mark_voice_ended === "function") exports.audio_mark_voice_ended(voiceId);
        }
      }
      if (options.step) options.step(dtSec, this);
      else exports.step_frame(dtSec);
      if (this.destroyed) return;
      if (audio && typeof exports.audio_event_ptr === "function") {
        audio.drainEvents(exports.memory, exports.audio_event_ptr() >>> 0, exports.audio_event_len() >>> 0);
      }
      if (options.onFrame) options.onFrame(this, dtSec, nowMs);
    } catch (err) {
      // The "error" reason keeps a trapped module stopped when the page is hidden and shown again.
      this._pauseReasons.add("error");
      this._loop.stop();
      this._report(err, "frame");
      return;
    }
    this._flushSave(false);
  }

  async _loadSave() {
    const { key, backend } = this._storageOptions;
    this.storage = createStorageDriver(this.exports, key, backend);
    try {
      await this.storage.load();
    } catch (err) {
      // The game still runs. The driver refuses to overwrite the unreadable save until it is cleared.
      this._report(err, "storage-load");
    }
  }

  /** Frame flushes wait for the interval, an active flush, and the retry delay. `force` skips them. */
  _flushSave(force) {
    if (!this.storage) return;
    if (!force && (this._flushPromise || this._retryTimer !== null || performance.now() < this._nextFlushAt)) return;
    let result;
    try {
      result = this.storage.flush();
    } catch (err) {
      this._flushFailed(err);
      return;
    }
    if (!result || typeof result.then !== "function") {
      this._flushSucceeded(result);
      return;
    }
    if (result === this._flushPromise) return;
    this._flushPromise = result;
    const settle = () => { if (this._flushPromise === result) this._flushPromise = null; };
    result.then(
      (wrote) => { settle(); this._flushSucceeded(wrote); },
      (err) => { settle(); this._flushFailed(err); },
    );
  }

  _flushSucceeded(wrote) {
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    this._retryCount = 0;
    if (wrote) this._nextFlushAt = performance.now() + (this._storageOptions.flushIntervalMs ?? 1000);
  }

  _flushFailed(err) {
    this._report(err, "storage-flush");
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    if (this.destroyed) return;
    const delay = Math.min((this._storageOptions.retryMs ?? 1000) * 2 ** this._retryCount, MAX_RETRY_MS);
    this._retryCount++;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this._flushSave(true);
    }, delay);
  }
}

/** Creates a `BloodyWebHost`, starts it, and resolves to it. A hidden page starts paused. */
export function createBloodyWebHost(options) {
  return new BloodyWebHost(options).start();
}
