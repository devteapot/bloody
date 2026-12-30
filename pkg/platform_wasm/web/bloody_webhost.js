import {
  attachWebInput,
  autoFitCanvas,
  createFrameLoop,
  setCursorStyle,
} from "./bloody_webinput.js";
import {
  attachWebGpuDeviceErrorHandlers,
  createBloodyWebGpuExecutor,
  requestBloodyWebGpuDevice,
} from "./bloody_webgpu.js";

// Browsers accept different events as a user gesture. Touch, for example, counts at touchend.
const GESTURE_EVENTS = ["pointerdown", "pointerup", "touchend", "keydown"];
const MAX_RETRY_MS = 60000;

const SINGLE_STORAGE_EXPORTS = [
  "storage_prepare_load",
  "storage_finish_load",
  "storage_ptr",
  "storage_len",
  "storage_dirty_gen",
  "storage_ack_flush",
];

const SLOT_STORAGE_EXPORTS = [
  "storage_slot_prepare_load",
  "storage_slot_finish_load",
  "storage_slot_ptr",
  "storage_slot_len",
  "storage_slot_dirty_gen",
];

function hasSlotStorageExports(exp) {
  if (!hasExports(exp, SLOT_STORAGE_EXPORTS)) return false;
  return typeof exp.storage_slot_ack_flush === "function" || typeof exp.storage_slot_ack_gen === "function";
}

/**
 * IndexedDB backend for `createStorageDriver` / `createStorageSlotDriver`. Stores raw bytes so it
 * avoids base64 overhead and localStorage quotas. A write resolves after its transaction completes.
 */
export function createIndexedDbStorage({ dbName = "bloody_saves_v1", storeName = "saves", idb = null } = {}) {
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    const opening = new Promise((resolve, reject) => {
      const factory = idb || (typeof indexedDB !== "undefined" ? indexedDB : null);
      if (!factory) throw new Error("Bloody storage: IndexedDB is unavailable");
      const req = factory.open(dbName, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(storeName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const forget = () => { if (dbPromise === opening) dbPromise = null; };
        db.onclose = forget;
        db.onversionchange = () => { forget(); db.close(); };
        resolve(db);
      };
    });
    dbPromise = opening;
    opening.catch(() => { if (dbPromise === opening) dbPromise = null; });
    return opening;
  }

  async function transact(mode, run) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const req = run(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error || req.error);
      tx.onabort = () => reject(tx.error || new Error("Bloody storage: IndexedDB transaction aborted"));
    });
  }

  return {
    binary: true,
    async getItem(key) {
      const value = await transact("readonly", (store) => store.get(key));
      return value === undefined ? null : value;
    },
    async setItem(key, bytes) {
      await transact("readwrite", (store) => store.put(bytes, key));
    },
    async removeItem(key) {
      await transact("readwrite", (store) => store.delete(key));
    },
  };
}

function isThenable(v) {
  return !!v && typeof v.then === "function";
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const utf8Encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data.slice();
  if (data instanceof ArrayBuffer) return new Uint8Array(data).slice();
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  if (typeof data === "string") {
    if (utf8Encoder) return utf8Encoder.encode(data);
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = data.charCodeAt(i) & 0xff;
    return out;
  }
  throw new TypeError("Bloody storage: payload must be a Uint8Array, ArrayBuffer, ArrayBufferView, or string");
}

function hasExports(exp, names) {
  if (!exp || typeof exp !== "object") return false;
  return names.every((name) => typeof exp[name] === "function");
}

function createWasmSingleAdapter(exp, storageKey) {
  for (const name of SINGLE_STORAGE_EXPORTS) {
    if (typeof exp[name] !== "function") {
      throw new Error(`Bloody storage: the Wasm module does not export "${name}"`);
    }
  }
  return {
    put(bytes) {
      const ptr = exp.storage_prepare_load(bytes.length) >>> 0;
      if (ptr === 0) {
        throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte save "${storageKey}"`);
      }
      new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
      if ((exp.storage_finish_load(bytes.length) >>> 0) !== 1) {
        throw new Error(`Bloody storage: the Wasm module did not finish loading "${storageKey}"`);
      }
    },
    read() {
      const ptr = exp.storage_ptr() >>> 0;
      const len = exp.storage_len() >>> 0;
      return new Uint8Array(exp.memory.buffer, ptr, len).slice();
    },
    write(bytes) {
      if (typeof exp.storage_write === "function") {
        const ptr = exp.storage_prepare_load(bytes.length) >>> 0;
        if (ptr === 0) {
          throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte write "${storageKey}"`);
        }
        new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
        if ((exp.storage_write(bytes.length) >>> 0) !== 1) {
          throw new Error(`Bloody storage: the Wasm module did not finish writing "${storageKey}"`);
        }
        return;
      }
      if (typeof exp.storage_mark_dirty === "function") {
        const ptr = exp.storage_prepare_load(bytes.length) >>> 0;
        if (ptr === 0) {
          throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte write "${storageKey}"`);
        }
        new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
        if ((exp.storage_finish_load(bytes.length) >>> 0) !== 1) {
          throw new Error(`Bloody storage: the Wasm module did not finish writing "${storageKey}"`);
        }
        exp.storage_mark_dirty();
        return;
      }
      throw new Error(
        `Bloody storage: the Wasm module does not export "storage_write" or "storage_mark_dirty" for "${storageKey}"`,
      );
    },
    dirtyGen: () => exp.storage_dirty_gen() >>> 0,
    ackFlush: (gen) => exp.storage_ack_flush(gen),
  };
}

function createWasmSlotAdapter(exp, slotIndex, storageKey) {
  if (typeof exp.storage_slot_count === "function") {
    const maxSlots = exp.storage_slot_count() >>> 0;
    if (slotIndex < 0 || slotIndex >= maxSlots) {
      throw new RangeError(`Bloody storage: slotIndex ${slotIndex} out of range (max ${maxSlots}) for "${storageKey}"`);
    }
  }
  const ackFn = typeof exp.storage_slot_ack_flush === "function"
    ? exp.storage_slot_ack_flush
    : exp.storage_slot_ack_gen;
  return {
    put(bytes) {
      const ptr = exp.storage_slot_prepare_load(slotIndex, bytes.length) >>> 0;
      if (ptr === 0) {
        throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte save "${storageKey}"`);
      }
      new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
      if ((exp.storage_slot_finish_load(slotIndex, bytes.length) >>> 0) !== 1) {
        throw new Error(`Bloody storage: the Wasm module did not finish loading "${storageKey}"`);
      }
    },
    read() {
      const ptr = exp.storage_slot_ptr(slotIndex) >>> 0;
      const len = exp.storage_slot_len(slotIndex) >>> 0;
      return new Uint8Array(exp.memory.buffer, ptr, len).slice();
    },
    write(bytes) {
      if (typeof exp.storage_slot_write === "function") {
        const ptr = exp.storage_slot_prepare_load(slotIndex, bytes.length) >>> 0;
        if (ptr === 0) {
          throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte write "${storageKey}"`);
        }
        new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
        if ((exp.storage_slot_write(slotIndex, bytes.length) >>> 0) !== 1) {
          throw new Error(`Bloody storage: the Wasm module did not finish writing "${storageKey}"`);
        }
        return;
      }
      if (typeof exp.storage_slot_mark_dirty === "function") {
        const ptr = exp.storage_slot_prepare_load(slotIndex, bytes.length) >>> 0;
        if (ptr === 0) {
          throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte write "${storageKey}"`);
        }
        new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
        if ((exp.storage_slot_finish_load(slotIndex, bytes.length) >>> 0) !== 1) {
          throw new Error(`Bloody storage: the Wasm module did not finish writing "${storageKey}"`);
        }
        exp.storage_slot_mark_dirty(slotIndex);
        return;
      }
      throw new Error(
        `Bloody storage: the Wasm module does not export "storage_slot_write" or "storage_slot_mark_dirty" for "${storageKey}"`,
      );
    },
    dirtyGen: () => exp.storage_slot_dirty_gen(slotIndex) >>> 0,
    ackFlush: (gen) => {
      ackFn(slotIndex, gen);
    },
  };
}

function createBufferSlotAdapter() {
  let buf = new Uint8Array(0);
  let dirty = 0;
  return {
    put(bytes) {
      buf = bytes.slice();
    },
    read() {
      return buf.slice();
    },
    write(bytes) {
      buf = bytes.slice();
      dirty++;
    },
    dirtyGen: () => dirty,
    ackFlush: () => {},
  };
}

/**
 * Creates a self-contained storage driver for a single logical slot with independent dirty
 * generation tracking, single-flight serialized async flushing, load-failure protection, and an
 * optional `onBeforeFlush(slotName, payload)` lifecycle hook.
 *
 * `onBeforeFlush(slotName, payload)` receives a copy of the dirty `Uint8Array` before writing:
 * - Return `false` or `null` to veto the write cleanly (the slot stays dirty and no error is raised).
 * - Return a `Uint8Array`, `ArrayBuffer`, or `ArrayBufferView` to write the transformed payload.
 * - Return `true` or `undefined` to write the original payload unchanged.
 * - May return a Promise resolving to any of the above.
 */
export function createStorageSlotDriver({
  name = "default",
  key = "bloody_save_v1",
  backend: storageBackend = null,
  wasmExports = null,
  slotIndex = 0,
  requireWasmSingle = false,
  onBeforeFlush = null,
} = {}) {
  let adapter;
  if (requireWasmSingle) {
    adapter = createWasmSingleAdapter(wasmExports, key);
  } else if (hasSlotStorageExports(wasmExports)) {
    adapter = createWasmSlotAdapter(wasmExports, slotIndex, key);
  } else if (hasExports(wasmExports, SINGLE_STORAGE_EXPORTS) && slotIndex === 0 && name === "default") {
    adapter = createWasmSingleAdapter(wasmExports, key);
  } else {
    adapter = createBufferSlotAdapter();
  }

  let flushedGen = 0;
  let clearSeq = 0;
  let loadFailed = false;
  let pending = null;
  let activeFlush = null;
  let queuedFlush = null;

  function resolveBackend() {
    if (storageBackend) return storageBackend;
    if (typeof localStorage === "undefined") throw new Error("Bloody storage: localStorage is unavailable");
    return localStorage;
  }

  function serialize(op) {
    const run = pending ? pending.then(op) : op();
    if (!isThenable(run)) return run;
    const settled = run.then(() => {}, () => {}).then(() => { if (pending === settled) pending = null; });
    pending = settled;
    return run;
  }

  function putInAdapter(bytes) {
    adapter.put(bytes);
    flushedGen = adapter.dirtyGen();
    loadFailed = false;
    return bytes.length;
  }

  function finishLoad(raw) {
    if (raw === null || raw === undefined) {
      loadFailed = false;
      return 0;
    }
    return putInAdapter(typeof raw === "string" ? base64ToBytes(raw) : new Uint8Array(raw));
  }

  function failLoad(err) {
    loadFailed = true;
    throw err;
  }

  function loadNow() {
    try {
      const raw = resolveBackend().getItem(key);
      return isThenable(raw) ? raw.then(finishLoad).catch(failLoad) : finishLoad(raw);
    } catch (err) {
      return failLoad(err);
    }
  }

  function resolveHookPayload(hookResult, originalBytes) {
    if (hookResult === false || hookResult === null) return null;
    if (hookResult === undefined || hookResult === true) return originalBytes;
    if (hookResult instanceof Uint8Array) return hookResult.slice();
    if (hookResult instanceof ArrayBuffer) return new Uint8Array(hookResult).slice();
    if (ArrayBuffer.isView(hookResult)) {
      return new Uint8Array(hookResult.buffer, hookResult.byteOffset, hookResult.byteLength).slice();
    }
    return originalBytes;
  }

  function flushNow(scheduledClearSeq) {
    const gen = adapter.dirtyGen();
    if (loadFailed || gen === 0 || gen === flushedGen) return false;
    const rawBytes = adapter.read();
    const store = resolveBackend();

    const ack = () => {
      if (scheduledClearSeq === clearSeq) {
        adapter.ackFlush(gen);
        flushedGen = gen;
      }
      return true;
    };

    const writePayload = (finalBytes) => {
      if (finalBytes === null) return false;
      const encoded = store.binary ? finalBytes : bytesToBase64(finalBytes);
      const written = store.setItem(key, encoded);
      if (!isThenable(written)) return ack();
      return written.then(ack);
    };

    if (typeof onBeforeFlush === "function") {
      const hookOut = onBeforeFlush(name, rawBytes.slice());
      if (isThenable(hookOut)) {
        const flight = { gen, clearSeq: scheduledClearSeq, promise: null };
        flight.promise = hookOut
          .then((resolved) => writePayload(resolveHookPayload(resolved, rawBytes)))
          .finally(() => { if (activeFlush === flight) activeFlush = null; });
        activeFlush = flight;
        return flight.promise;
      }
      const resolvedBytes = resolveHookPayload(hookOut, rawBytes);
      if (resolvedBytes === null) return false;
      const res = writePayload(resolvedBytes);
      if (!isThenable(res)) return res;
      const flight = { gen, clearSeq: scheduledClearSeq, promise: null };
      flight.promise = res.finally(() => { if (activeFlush === flight) activeFlush = null; });
      activeFlush = flight;
      return flight.promise;
    }

    const res = writePayload(rawBytes);
    if (!isThenable(res)) return res;
    const flight = { gen, clearSeq: scheduledClearSeq, promise: null };
    flight.promise = res.finally(() => { if (activeFlush === flight) activeFlush = null; });
    activeFlush = flight;
    return flight.promise;
  }

  return {
    name,
    key,
    slotIndex,
    get dirtyGen() {
      return adapter.dirtyGen();
    },
    get flushedGen() {
      return flushedGen;
    },
    get isDirty() {
      const g = adapter.dirtyGen();
      return !loadFailed && g !== 0 && g !== flushedGen;
    },
    read() {
      return adapter.read();
    },
    write(data) {
      adapter.write(toUint8Array(data));
      return adapter.dirtyGen();
    },
    load() {
      queuedFlush = null;
      return serialize(loadNow);
    },
    flush() {
      const scheduledClearSeq = clearSeq;
      if (!pending) return serialize(() => flushNow(scheduledClearSeq));
      if (queuedFlush) return queuedFlush;
      if (activeFlush && activeFlush.clearSeq === scheduledClearSeq && activeFlush.gen === adapter.dirtyGen()) {
        return activeFlush.promise;
      }
      queuedFlush = serialize(() => {
        queuedFlush = null;
        return flushNow(scheduledClearSeq);
      });
      return queuedFlush;
    },
    clear() {
      const startGen = adapter.dirtyGen();
      clearSeq++;
      queuedFlush = null;
      return serialize(() => {
        const finishClear = () => {
          loadFailed = false;
          if (adapter.dirtyGen() === startGen) {
            putInAdapter(new Uint8Array(0));
          } else {
            flushedGen = 0;
          }
        };
        const removed = resolveBackend().removeItem(key);
        return isThenable(removed) ? removed.then(finishClear) : finishClear();
      });
    },
  };
}

/** Single-slot convenience wrapper over `createStorageSlotDriver`. */
export function createStorageDriver(wasmExports, storageKey = "bloody_save_v1", storageBackend = null) {
  return createStorageSlotDriver({
    name: "default",
    key: storageKey,
    backend: storageBackend,
    wasmExports,
    slotIndex: 0,
    requireWasmSingle: true,
  });
}

/**
 * Required C-bridge exports from `pkg/platform_wasm/c/bridge.c`.
 * Validated at startup so missing exports fail loudly instead of silently dropping input or audio events.
 */
export const REQUIRED_WASM_EXPORTS = Object.freeze([
  "bloody_wasm_canvas_set",
  "bloody_wasm_storage_slot_count",
  "bloody_wasm_storage_slot_get_at",
  "bloody_wasm_storage_slot_set_at",
  "bloody_wasm_gpu_mark_fence_completed",
  "bloody_wasm_hid_set_u32",
  "bloody_wasm_hid_set_edges_u32",
  "bloody_wasm_pointer_set",
  "bloody_wasm_pointer_set_edges",
  "bloody_wasm_pointer_add_wheel",
  "bloody_wasm_pointer_add_delta",
  "bloody_wasm_pointer_lock_request",
  "bloody_wasm_pointer_lock_take_request",
  "bloody_wasm_pointer_lock_set_state",
  "bloody_wasm_pointer_lock_is_locked",
  "bloody_wasm_pad_set",
  "bloody_wasm_rumble_pop_ms",
  "bloody_wasm_rumble_low",
  "bloody_wasm_rumble_high",
  "bloody_wasm_touch_set",
  "bloody_wasm_touch_clear_ended",
  "bloody_wasm_gesture_add",
  "bloody_wasm_ime_set_active",
  "bloody_wasm_ime_preedit_ptr",
  "bloody_wasm_ime_preedit_cap",
  "bloody_wasm_ime_set_preedit_len",
  "bloody_wasm_ime_commit_push_byte",
  "bloody_wasm_audio_set_clock",
  "bloody_wasm_audio_push_ended_voice",
  "bloody_wasm_audio_ended_voice_len",
  "bloody_wasm_audio_ended_voice_cap",
]);

/** Validates that a Wasm instance exports every required `platform_wasm` bridge function. */
export function validateWasmExports(exports) {
  if (!exports || typeof exports !== "object") {
    throw new Error("BloodyWebHost: Wasm instance has no exports");
  }
  const missing = REQUIRED_WASM_EXPORTS.filter((name) => typeof exports[name] !== "function");
  if (missing.length > 0) {
    throw new Error(
      `BloodyWebHost: Wasm module is missing required platform_wasm exports: ${missing.join(", ")}`,
    );
  }
}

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
    }
  }
  return (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
}

function normalizeSlotConfigs(options) {
  const storageOpt = options.storage === true ? {} : options.storage || null;
  const topSlots = options.storageSlots || null;
  const nestedSlots = storageOpt && typeof storageOpt === "object" ? storageOpt.slots || null : null;
  const keyMap =
    (options.storageKey && typeof options.storageKey === "object" ? options.storageKey : null)
    || (storageOpt && storageOpt.storageKey && typeof storageOpt.storageKey === "object" ? storageOpt.storageKey : null)
    || (storageOpt && storageOpt.key && typeof storageOpt.key === "object" ? storageOpt.key : null);

  const rawSlots = topSlots || nestedSlots || keyMap;
  const defaultBackend = storageOpt ? storageOpt.backend ?? null : null;
  const defaultFlushIntervalMs = storageOpt ? storageOpt.flushIntervalMs ?? 1000 : 1000;
  const defaultRetryMs = storageOpt ? storageOpt.retryMs ?? 1000 : 1000;
  const defaultOnBeforeFlush =
    (storageOpt && typeof storageOpt.onBeforeFlush === "function" ? storageOpt.onBeforeFlush : null)
    || (typeof options.onBeforeFlush === "function" ? options.onBeforeFlush : null);

  if (rawSlots && typeof rawSlots === "object") {
    const entries = rawSlots instanceof Map ? [...rawSlots.entries()] : Object.entries(rawSlots);
    return entries.map(([name, entry], idx) => {
      const cfg = typeof entry === "string" ? { key: entry } : (entry || {});
      return {
        name,
        slotIndex: cfg.slotIndex ?? idx,
        key: cfg.key ?? cfg.storageKey ?? `bloody_save_v1_${name}`,
        backend: cfg.backend ?? defaultBackend,
        flushIntervalMs: cfg.flushIntervalMs ?? defaultFlushIntervalMs,
        retryMs: cfg.retryMs ?? defaultRetryMs,
        onBeforeFlush: typeof cfg.onBeforeFlush === "function" ? cfg.onBeforeFlush : defaultOnBeforeFlush,
        exports: cfg.exports ?? null,
        requireWasmSingle: false,
      };
    });
  }

  if (!storageOpt) return [];
  return [
    {
      name: "default",
      slotIndex: 0,
      key: typeof storageOpt.key === "string" ? storageOpt.key : (typeof storageOpt.storageKey === "string" ? storageOpt.storageKey : "bloody_save_v1"),
      backend: defaultBackend,
      flushIntervalMs: defaultFlushIntervalMs,
      retryMs: defaultRetryMs,
      onBeforeFlush: defaultOnBeforeFlush,
      exports: storageOpt.exports ?? null,
      requireWasmSingle: true,
    },
  ];
}

/**
 * Single web runtime entry point owning input, canvas sizing, storage, WebGPU execution,
 * and WebAudio event/voice-end draining after both `init()` and every frame.
 *
 * Options:
 * - `canvas`: required.
 * - `wasm`: required. See `instantiateWasm`. `imports` is its import object.
 * - `gpu`: optional WebGPU executor (an object with `.execute`), `true` to require WebGPU,
 *   `false` to disable automatic WebGPU setup, or omitted to auto-attach WebGPU whenever the
 *   Wasm module exports `cmd_ptr` and `cmd_len`.
 * - `alphaMode`: WebGPU canvas alphaMode, `"opaque"` by default.
 * - `init(host)`: runs once after the save is loaded. Defaults to calling the `init` export.
 * - `step(dtSec, host)`: advances the module. Defaults to calling the `step_frame` export with `dtSec`.
 * - `onFrame(host, dtSec, nowMs)`: runs after each step and GPU/audio drain.
 * - `input`: `attachWebInput` handlers. `overlaySelector` marks DOM that keeps its own input.
 * - `maxDpr`, `onResize(width, height, dpr)`: canvas fitting.
 * - `maxDtSec`: largest delta passed to `step`, 0.1 by default.
 * - `audio`: a `BloodyWebAudio`. The first user gesture unlocks it. The caller owns it.
 * - `assets`, `preload`, `onPreload(loaded, total, path)`: a `BloodyWebAssets` and the paths to fetch
 *   before `init`. Results are in `host.preloaded`.
 * - `storage`: `{ key, backend, flushIntervalMs, retryMs, onBeforeFlush, slots }`, or `true` for the
 *   defaults. `backend` is `localStorage` or `createIndexedDbStorage()`.
 * - `storageSlots`: optional map of `{ [slotName]: key | { key, backend, flushIntervalMs, retryMs, onBeforeFlush, slotIndex } }`
 *   for independent multi-slot storage with per-slot dirty tracking and non-interfering flush queues.
 * - `onBeforeFlush(slotName, payload)`: lifecycle hook invoked before writing a dirty slot to its
 *   backend. Return `false`/`null` to veto, a `Uint8Array`/buffer view to transform, or `true`/`undefined`
 *   to write as-is.
 * - `pauseOnBlur`: also pause while the window has no focus. A hidden page always pauses.
 * - `onPause(reason)`, `onResume(reason)`: run when the frame loop stops and starts again.
 * - `onError(error, phase)`: receives "storage-load", "storage-flush", "audio", "gpu", and "frame" errors.
 *   Defaults to `console.error`. A "frame" error pauses the loop with the reason "error", and a
 *   WebGPU device loss pauses the loop with the reason "gpu-lost".
 *
 * Required Wasm exports: all entries in `REQUIRED_WASM_EXPORTS`.
 * Optional Wasm exports: `init`, `step_frame`, `cmd_ptr`, `cmd_len`, `bloody_wasm_cursor_get`,
 * `audio_set_clip_readiness(clip_id, status)`, `audio_event_ptr`, and `audio_event_len`.
 * Single-slot `storage` requires the `storage_*` exports; multi-slot `storageSlots` binds
 * `storage_slot_*` exports when present or manages independent JS slot buffers automatically.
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
    this.storageSlots = new Map();
    this.gpu = null;
    this.device = null;
    this.gpuContext = null;
    this.gpuFormat = null;
    this.dpr = 1;
    this.destroyed = false;

    this._slotConfigs = normalizeSlotConfigs(options);
    this._slotStates = new Map();
    this._loop = createFrameLoop({
      maxDtSec: options.maxDtSec,
      onFrame: (dtSec, nowMs) => this._frame(dtSec, nowMs),
    });
    this._ready = false;
    this._pauseReasons = new Set();
    this._cleanups = [];
    this._pendingEndedVoices = [];
  }

  get running() {
    return this._loop.running;
  }

  /** Returns the slot driver for `slotName`, or throws if no such slot is configured. */
  getStorageSlot(slotName) {
    const slot = this.storageSlots.get(slotName);
    if (!slot) throw new Error(`BloodyWebHost: unknown storage slot "${slotName}"`);
    return slot;
  }

  /** Lists all configured storage slot names in registration order. */
  listStorageSlots() {
    return [...this.storageSlots.keys()];
  }

  /** Reads a fresh `Uint8Array` copy of the current data in `slotName`. */
  readStorageSlot(slotName) {
    return this.getStorageSlot(slotName).read();
  }

  /** Writes bytes or a UTF-8 string into `slotName`, marking only that slot dirty. */
  writeStorageSlot(slotName, data) {
    return this.getStorageSlot(slotName).write(data);
  }

  /** Returns true when `slotName` has unacknowledged writes pending flush. */
  isStorageSlotDirty(slotName) {
    return this.getStorageSlot(slotName).isDirty;
  }

  /** Flushes a single named storage slot without interfering with other slots' queues or timers. */
  flushStorageSlot(slotName, force = true) {
    const state = this._slotStates.get(slotName);
    if (!state) throw new Error(`BloodyWebHost: unknown storage slot "${slotName}"`);
    return this._flushSlotState(state, force);
  }

  /** Flushes every configured storage slot independently. */
  flushAllStorage(force = true) {
    const results = new Map();
    for (const [name, state] of this._slotStates) {
      results.set(name, this._flushSlotState(state, force));
    }
    return results;
  }

  /** Clears a single named storage slot from its backend and resets its buffer. */
  clearStorageSlot(slotName) {
    const state = this._slotStates.get(slotName);
    if (!state) throw new Error(`BloodyWebHost: unknown storage slot "${slotName}"`);
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    state.retryCount = 0;
    return state.driver.clear();
  }

  /** Loads the module, validates exports, initializes WebGPU, runs init + drain, and starts the loop. */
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
      validateWasmExports(this.exports);

      if (this.audio && typeof this.audio.setClipReadinessCallback === "function" && typeof this.exports.audio_set_clip_readiness === "function") {
        this.audio.setClipReadinessCallback((clipId, status) => {
          if (!this.destroyed) this.exports.audio_set_clip_readiness(clipId, status);
        });
        this._cleanups.push(() => this.audio.setClipReadinessCallback(null));
      }

      this._cleanups.push(autoFitCanvas(this.canvas, options.maxDpr, (dpr, width, height) => {
        this.dpr = dpr;
        this.exports.bloody_wasm_canvas_set(width, height, dpr);
        if (options.onResize) options.onResize(width, height, dpr);
      }));

      await this._initGpu();
      this._checkAlive();

      if (this._slotConfigs.length > 0) await this._loadSave();
      this._checkAlive();
      if (options.init) await options.init(this);
      else if (typeof this.exports.init === "function") this.exports.init();
      this._checkAlive();

      // Drain GPU commands and audio events emitted during init() before the first step_frame() clears them.
      this._drainGpu();
      this._drainAudioEvents();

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

  /** Stops the loop, starts a last flush, and removes every listener and GPU resource the host created. */
  destroy() {
    if (this.destroyed) return;
    this._loop.stop();
    if (this._ready) this._flushSave(true);
    this.destroyed = true;
    this._ready = false;
    for (const state of this._slotStates.values()) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    for (const cleanup of this._cleanups.splice(0).reverse()) cleanup();
  }

  async _initGpu() {
    const { gpu } = this.options;
    if (gpu === false) return;
    if (gpu && typeof gpu.execute === "function") {
      this.gpu = gpu;
      return;
    }
    const hasGpuExports =
      typeof this.exports.cmd_ptr === "function" && typeof this.exports.cmd_len === "function";
    if (!gpu && !hasGpuExports) return;
    const nav = globalThis.navigator;
    if (!nav || !nav.gpu) {
      throw new Error("BloodyWebHost: WebGPU is not supported in this browser");
    }
    const adapter = await nav.gpu.requestAdapter();
    this._checkAlive();
    if (!adapter) {
      throw new Error("BloodyWebHost: no WebGPU adapter available");
    }
    const device = await requestBloodyWebGpuDevice(adapter);
    this._checkAlive();
    const ctx = this.canvas.getContext("webgpu");
    if (!ctx) {
      throw new Error('BloodyWebHost: canvas.getContext("webgpu") returned null');
    }
    const format = nav.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: this.options.alphaMode ?? "opaque" });
    this.device = device;
    this.gpuContext = ctx;
    this.gpuFormat = format;
    this._cleanups.push(attachWebGpuDeviceErrorHandlers(device, {
      onUncapturedError: (err) => {
        if (this.destroyed) return;
        this._report(err, "gpu");
      },
      onDeviceLost: (err) => {
        if (this.destroyed) return;
        this.pause("gpu-lost");
        if (this.destroyed) return;
        this._report(err, "gpu");
      },
    }));
    this.gpu = createBloodyWebGpuExecutor(device, ctx, format, {
      onFenceCompleted: (fenceId) => {
        if (this.destroyed || !this.exports) return;
        const id = typeof fenceId === "bigint"
          ? fenceId
          : BigInt(Math.max(0, Math.trunc(Number(fenceId) || 0)));
        const lo = Number(id & 0xffffffffn) >>> 0;
        const hi = Number((id >> 32n) & 0xffffffffn) >>> 0;
        this.exports.bloody_wasm_gpu_mark_fence_completed(lo, hi);
      },
    });
    this._cleanups.push(() => {
      if (this.gpu) {
        this.gpu.destroy();
        this.gpu = null;
      }
    });
  }

  _drainGpu() {
    const { exports, gpu } = this;
    if (!gpu || this._pauseReasons.has("gpu-lost") || typeof exports.cmd_ptr !== "function" || typeof exports.cmd_len !== "function") return;
    const ptr = exports.cmd_ptr() >>> 0;
    const len = exports.cmd_len() >>> 0;
    if (len > 0) gpu.execute(exports.memory, ptr, len);
  }

  _syncAudioClock() {
    const { exports, audio } = this;
    if (!audio || !exports || typeof exports.bloody_wasm_audio_set_clock !== "function") return;
    const sec = audio.clockSec;
    if (typeof sec === "number" && Number.isFinite(sec) && sec >= 0) {
      exports.bloody_wasm_audio_set_clock(sec);
    }
  }

  _pushEndedAudioVoices() {
    const { exports, audio } = this;
    if (!audio || !exports) return;
    const newlyEnded = audio.drainEndedVoices();
    if (newlyEnded && newlyEnded.length > 0) {
      for (let i = 0; i < newlyEnded.length; i++) {
        this._pendingEndedVoices.push(newlyEnded[i] >>> 0);
      }
    }
    if (this._pendingEndedVoices.length === 0) return;
    const cap = typeof exports.bloody_wasm_audio_ended_voice_cap === "function"
      ? (exports.bloody_wasm_audio_ended_voice_cap() >>> 0)
      : 0;
    let budget = this._pendingEndedVoices.length;
    if (cap > 0) {
      const curLen = typeof exports.bloody_wasm_audio_ended_voice_len === "function"
        ? (exports.bloody_wasm_audio_ended_voice_len() >>> 0)
        : 0;
      budget = Math.max(0, Math.min(budget, cap - curLen));
    }
    if (budget === 0) return;
    const batch = this._pendingEndedVoices.splice(0, budget);
    for (let i = 0; i < batch.length; i++) {
      exports.bloody_wasm_audio_push_ended_voice(batch[i]);
    }
  }

  _drainAudioEvents() {
    const { exports, audio } = this;
    if (!audio || typeof exports.audio_event_ptr !== "function" || typeof exports.audio_event_len !== "function") return;
    try {
      const ptr = exports.audio_event_ptr() >>> 0;
      const len = exports.audio_event_len() >>> 0;
      if (len > 0) audio.drainEvents(exports.memory, ptr, len);
      this._syncAudioClock();
    } catch (err) {
      this._report(err, "audio");
    }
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
        const unlocked = await this.audio.unlock();
        if (unlocked !== false) {
          for (const remove of removers.splice(0)) remove();
        }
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
        try {
          this._syncAudioClock();
          this._pushEndedAudioVoices();
        } catch (err) {
          this._report(err, "audio");
        }
      }
      if (options.step) options.step(dtSec, this);
      else exports.step_frame(dtSec);
      if (this.destroyed) return;
      this.input.syncPointerLock(exports);
      if (typeof exports.bloody_wasm_cursor_get === "function" && this.canvas?.style) {
        setCursorStyle(this.canvas, exports.bloody_wasm_cursor_get() >>> 0);
      }
      this._drainGpu();
      this._drainAudioEvents();
      if (options.onFrame) options.onFrame(this, dtSec, nowMs);
    } catch (err) {
      this._pauseReasons.add("error");
      this._loop.stop();
      this._report(err, "frame");
      return;
    }
    this._flushSave(false);
  }

  async _loadSave() {
    this.storageSlots.clear();
    this._slotStates.clear();
    const loads = [];
    for (const cfg of this._slotConfigs) {
      const driver = createStorageSlotDriver({
        name: cfg.name,
        key: cfg.key,
        backend: cfg.backend,
        wasmExports: cfg.exports || this.exports,
        slotIndex: cfg.slotIndex,
        requireWasmSingle: cfg.requireWasmSingle,
        onBeforeFlush: cfg.onBeforeFlush,
      });
      const state = {
        config: cfg,
        driver,
        nextFlushAt: 0,
        flushPromise: null,
        retryTimer: null,
        retryCount: 0,
      };
      this.storageSlots.set(cfg.name, driver);
      this._slotStates.set(cfg.name, state);
      loads.push(
        Promise.resolve()
          .then(() => driver.load())
          .catch((err) => {
            this._report(err, "storage-load");
          }),
      );
    }
    this.storage = this.storageSlots.get("default") || this.storageSlots.values().next().value || null;
    await Promise.all(loads);
  }

  _flushSave(force) {
    for (const state of this._slotStates.values()) {
      this._flushSlotState(state, force);
    }
  }

  _flushSlotState(state, force) {
    if (!force && (state.flushPromise || state.retryTimer !== null || performance.now() < state.nextFlushAt)) {
      return false;
    }
    let result;
    try {
      result = state.driver.flush();
    } catch (err) {
      this._slotFlushFailed(state, err);
      return false;
    }
    if (!isThenable(result)) {
      this._slotFlushSucceeded(state, result);
      return result;
    }
    if (result === state.flushPromise) return result;
    state.flushPromise = result;
    const settle = () => { if (state.flushPromise === result) state.flushPromise = null; };
    return result.then(
      (wrote) => { settle(); this._slotFlushSucceeded(state, wrote); return wrote; },
      (err) => { settle(); this._slotFlushFailed(state, err); return false; },
    );
  }

  _slotFlushSucceeded(state, wrote) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    state.retryCount = 0;
    if (wrote) state.nextFlushAt = performance.now() + (state.config.flushIntervalMs ?? 1000);
  }

  _slotFlushFailed(state, err) {
    this._report(err, "storage-flush");
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    if (this.destroyed) return;
    const delay = Math.min((state.config.retryMs ?? 1000) * 2 ** state.retryCount, MAX_RETRY_MS);
    state.retryCount++;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      this._flushSlotState(state, true);
    }, delay);
  }
}

/** Creates a `BloodyWebHost`, starts it, and resolves to it. A hidden page starts paused. */
export function createBloodyWebHost(options) {
  return new BloodyWebHost(options).start();
}
