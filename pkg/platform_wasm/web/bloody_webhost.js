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

// Cumulative counter fields exposed by `createBloodyWebGpuExecutor().stats` in bloody_webgpu.js.
const GPU_COUNTER_KEYS = Object.freeze([
  "frames",
  "submits",
  "renderPasses",
  "computePasses",
  "draws",
  "dispatches",
  "bufferCopies",
  "textureCopies",
]);

function snapshotGpuStats(gpu) {
  const raw = gpu ? gpu.stats : null;
  const s = raw && typeof raw === "object" ? raw : null;
  if (!s) return null;
  const out = {};
  for (const key of GPU_COUNTER_KEYS) {
    out[key] = typeof s[key] === "number" && Number.isFinite(s[key]) ? s[key] : 0;
  }
  if (typeof s.lastSubmittedFenceId === "number" && Number.isFinite(s.lastSubmittedFenceId)) {
    out.lastSubmittedFenceId = s.lastSubmittedFenceId;
  }
  if (typeof s.lastCompletedFenceId === "number" && Number.isFinite(s.lastCompletedFenceId)) {
    out.lastCompletedFenceId = s.lastCompletedFenceId;
  }
  return out;
}

function diffGpuStats(prev, cur) {
  if (!cur) return null;
  const delta = {};
  for (const key of GPU_COUNTER_KEYS) {
    const before = prev && typeof prev[key] === "number" ? prev[key] : 0;
    delta[key] = Math.max(0, cur[key] - before);
  }
  return delta;
}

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

function createWasmSingleAdapter(exp, storageKey, isDisposed = () => false, runDirtyGen = (fn) => fn()) {
  for (const name of SINGLE_STORAGE_EXPORTS) {
    if (typeof exp[name] !== "function") {
      throw new Error(`Bloody storage: the Wasm module does not export "${name}"`);
    }
  }
  return {
    put(bytes, expectedGen) {
      if (isDisposed()) return false;
      const ptr = exp.storage_prepare_load(bytes.length) >>> 0;
      if (isDisposed()) return false;
      if (expectedGen !== undefined) {
        const curGen = runDirtyGen(() => exp.storage_dirty_gen() >>> 0);
        if (isDisposed() || curGen !== expectedGen) return false;
      }
      if (ptr === 0) {
        throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte save "${storageKey}"`);
      }
      new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
      if (isDisposed()) return false;
      const ok = exp.storage_finish_load(bytes.length) >>> 0;
      if (isDisposed()) return false;
      if (ok !== 1) {
        throw new Error(`Bloody storage: the Wasm module did not finish loading "${storageKey}"`);
      }
      return true;
    },
    read() {
      if (isDisposed()) return new Uint8Array(0);
      const ptr = exp.storage_ptr() >>> 0;
      if (isDisposed()) return new Uint8Array(0);
      const len = exp.storage_len() >>> 0;
      if (isDisposed()) return new Uint8Array(0);
      return new Uint8Array(exp.memory.buffer, ptr, len).slice();
    },
    write(bytes) {
      if (isDisposed()) return false;
      if (typeof exp.storage_write === "function") {
        const ptr = exp.storage_prepare_load(bytes.length) >>> 0;
        if (isDisposed()) return false;
        if (ptr === 0) {
          throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte write "${storageKey}"`);
        }
        new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
        if (isDisposed()) return false;
        const ok = exp.storage_write(bytes.length) >>> 0;
        if (isDisposed()) return false;
        if (ok !== 1) {
          throw new Error(`Bloody storage: the Wasm module did not finish writing "${storageKey}"`);
        }
        return true;
      }
      if (typeof exp.storage_mark_dirty === "function") {
        const ptr = exp.storage_prepare_load(bytes.length) >>> 0;
        if (isDisposed()) return false;
        if (ptr === 0) {
          throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte write "${storageKey}"`);
        }
        new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
        if (isDisposed()) return false;
        const ok = exp.storage_finish_load(bytes.length) >>> 0;
        if (isDisposed()) return false;
        if (ok !== 1) {
          throw new Error(`Bloody storage: the Wasm module did not finish writing "${storageKey}"`);
        }
        exp.storage_mark_dirty();
        return !isDisposed();
      }
      throw new Error(
        `Bloody storage: the Wasm module does not export "storage_write" or "storage_mark_dirty" for "${storageKey}"`,
      );
    },
    dirtyGen() {
      if (isDisposed()) return 0;
      const gen = exp.storage_dirty_gen() >>> 0;
      return isDisposed() ? 0 : gen;
    },
    ackFlush(gen) {
      if (isDisposed()) return;
      exp.storage_ack_flush(gen);
    },
  };
}

function createWasmSlotAdapter(exp, slotIndex, storageKey, isDisposed = () => false, runDirtyGen = (fn) => fn()) {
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
    put(bytes, expectedGen) {
      if (isDisposed()) return false;
      const ptr = exp.storage_slot_prepare_load(slotIndex, bytes.length) >>> 0;
      if (isDisposed()) return false;
      if (expectedGen !== undefined) {
        const curGen = runDirtyGen(() => exp.storage_slot_dirty_gen(slotIndex) >>> 0);
        if (isDisposed() || curGen !== expectedGen) return false;
      }
      if (ptr === 0) {
        throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte save "${storageKey}"`);
      }
      new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
      if (isDisposed()) return false;
      const ok = exp.storage_slot_finish_load(slotIndex, bytes.length) >>> 0;
      if (isDisposed()) return false;
      if (ok !== 1) {
        throw new Error(`Bloody storage: the Wasm module did not finish loading "${storageKey}"`);
      }
      return true;
    },
    read() {
      if (isDisposed()) return new Uint8Array(0);
      const ptr = exp.storage_slot_ptr(slotIndex) >>> 0;
      if (isDisposed()) return new Uint8Array(0);
      const len = exp.storage_slot_len(slotIndex) >>> 0;
      if (isDisposed()) return new Uint8Array(0);
      return new Uint8Array(exp.memory.buffer, ptr, len).slice();
    },
    write(bytes) {
      if (isDisposed()) return false;
      if (typeof exp.storage_slot_write === "function") {
        const ptr = exp.storage_slot_prepare_load(slotIndex, bytes.length) >>> 0;
        if (isDisposed()) return false;
        if (ptr === 0) {
          throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte write "${storageKey}"`);
        }
        new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
        if (isDisposed()) return false;
        const ok = exp.storage_slot_write(slotIndex, bytes.length) >>> 0;
        if (isDisposed()) return false;
        if (ok !== 1) {
          throw new Error(`Bloody storage: the Wasm module did not finish writing "${storageKey}"`);
        }
        return true;
      }
      if (typeof exp.storage_slot_mark_dirty === "function") {
        const ptr = exp.storage_slot_prepare_load(slotIndex, bytes.length) >>> 0;
        if (isDisposed()) return false;
        if (ptr === 0) {
          throw new RangeError(`Bloody storage: the Wasm module rejected the ${bytes.length}-byte write "${storageKey}"`);
        }
        new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes);
        if (isDisposed()) return false;
        const ok = exp.storage_slot_finish_load(slotIndex, bytes.length) >>> 0;
        if (isDisposed()) return false;
        if (ok !== 1) {
          throw new Error(`Bloody storage: the Wasm module did not finish writing "${storageKey}"`);
        }
        exp.storage_slot_mark_dirty(slotIndex);
        return !isDisposed();
      }
      throw new Error(
        `Bloody storage: the Wasm module does not export "storage_slot_write" or "storage_slot_mark_dirty" for "${storageKey}"`,
      );
    },
    dirtyGen() {
      if (isDisposed()) return 0;
      const gen = exp.storage_slot_dirty_gen(slotIndex) >>> 0;
      return isDisposed() ? 0 : gen;
    },
    ackFlush(gen) {
      if (isDisposed()) return;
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
      return true;
    },
    read() {
      return buf.slice();
    },
    write(bytes) {
      buf = bytes.slice();
      dirty = ((dirty + 1) >>> 0) || 1;
      return true;
    },
    dirtyGen: () => dirty,
    ackFlush: () => {},
  };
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

/**
 * Creates a single-actor storage driver for one logical slot.
 *
 * Only one backend operation (`load`, `flush`, or `clear`) runs at a time:
 * - `flush()` while busy sets a pending-dirty flag for newer writes and returns `false` synchronously.
 *   An active flush runs at most one coalesced follow-up pass for newer writes before returning to idle.
 * - `flush()` stays non-async so synchronous backends (such as `localStorage` on `pagehide`) finish
 *   without microtasks.
 * - `load()` and `clear()` reject immediately when the slot is busy.
 * - Generation reads (`dirtyGen`) must be pure; reentrant `write()`, `flush()`, `load()`, or
 *   `clear()` calls from inside `dirtyGen` fail with a reentrancy error.
 * - `onBeforeFlush(slotName, payload)` receives a copy of the dirty `Uint8Array` before writing:
 *   return `false` or `null` to veto cleanly, a `Uint8Array`/`ArrayBuffer`/`ArrayBufferView` to
 *   transform, or `true`/`undefined` to write unchanged (may also return a Promise).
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
  let phase = "idle";
  let dirtyPending = false;
  let closing = false;
  let activeOp = null;
  let activeGen = 0;
  let flushedGen = 0;
  let loadFailed = false;
  let resetGen = 0;
  let readingGen = false;

  const isDisposed = () => phase === "disposed";

  function runDirtyGen(fn) {
    if (readingGen) {
      throw new Error("Bloody storage: reentrant call inside dirtyGen");
    }
    readingGen = true;
    try {
      return fn();
    } finally {
      readingGen = false;
    }
  }

  function readDirtyGen() {
    return runDirtyGen(() => adapter.dirtyGen());
  }

  let adapter;
  if (requireWasmSingle) {
    adapter = createWasmSingleAdapter(wasmExports, key, isDisposed, runDirtyGen);
  } else if (hasSlotStorageExports(wasmExports)) {
    adapter = createWasmSlotAdapter(wasmExports, slotIndex, key, isDisposed, runDirtyGen);
  } else if (hasExports(wasmExports, SINGLE_STORAGE_EXPORTS) && slotIndex === 0 && name === "default") {
    adapter = createWasmSingleAdapter(wasmExports, key, isDisposed, runDirtyGen);
  } else {
    adapter = createBufferSlotAdapter();
  }

  function resolveBackend() {
    if (storageBackend) return storageBackend;
    if (typeof localStorage === "undefined") throw new Error("Bloody storage: localStorage is unavailable");
    return localStorage;
  }

  function beginOperation(nextPhase) {
    const op = { idlePromise: null, resolveIdle: null, fallbackGen: 0 };
    activeOp = op;
    phase = nextPhase;
    dirtyPending = false;
    return op;
  }

  function finishOperation(op) {
    if (!op || op !== activeOp) return;
    activeOp = null;
    activeGen = 0;
    dirtyPending = false;
    if (closing) {
      if (phase !== "disposed") {
        phase = "disposed";
        resetGen++;
      }
    } else if (phase !== "disposed") {
      phase = "idle";
    }
    if (op.resolveIdle) {
      const resolve = op.resolveIdle;
      op.resolveIdle = null;
      resolve();
    }
  }

  function executeFlushPass(gen, passIndex, wroteAny, op) {
    activeGen = gen;
    dirtyPending = false;
    op.fallbackGen = 0;

    const failPass = (err) => {
      finishOperation(op);
      throw err;
    };

    const succeedPass = () => {
      if (phase !== "disposed") {
        adapter.ackFlush(gen);
        if (phase !== "disposed") {
          flushedGen = gen;
        }
      }
      if (passIndex === 0 && dirtyPending && !loadFailed && phase === "flushing") {
        const fallback = op.fallbackGen;
        op.fallbackGen = 0;
        dirtyPending = false;
        let nextGen;
        try {
          nextGen = readDirtyGen();
        } catch (err) {
          if (closing && fallback !== 0) {
            nextGen = fallback;
          } else {
            throw err;
          }
        }
        if (phase !== "disposed" && nextGen !== 0 && nextGen !== flushedGen) {
          return executeFlushPass(nextGen, 1, true, op);
        }
      }
      finishOperation(op);
      return true;
    };

    const commitBytes = (finalBytes) => {
      if (finalBytes === null) {
        finishOperation(op);
        return wroteAny;
      }
      let written;
      try {
        const store = resolveBackend();
        const encoded = store.binary ? finalBytes : bytesToBase64(finalBytes);
        written = store.setItem(key, encoded);
      } catch (err) {
        return failPass(err);
      }
      if (isThenable(written)) {
        return written.then(succeedPass).catch(failPass);
      }
      try {
        return succeedPass();
      } catch (err) {
        return failPass(err);
      }
    };

    let rawBytes;
    try {
      rawBytes = adapter.read();
    } catch (err) {
      return failPass(err);
    }
    if (phase === "disposed") {
      finishOperation(op);
      return wroteAny;
    }

    if (typeof onBeforeFlush !== "function") {
      return commitBytes(rawBytes);
    }

    let hookOut;
    try {
      hookOut = onBeforeFlush(name, rawBytes.slice());
    } catch (err) {
      return failPass(err);
    }

    if (isThenable(hookOut)) {
      return hookOut
        .then((resolved) => commitBytes(resolveHookPayload(resolved, rawBytes)))
        .catch(failPass);
    }

    try {
      return commitBytes(resolveHookPayload(hookOut, rawBytes));
    } catch (err) {
      return failPass(err);
    }
  }

  return {
    name,
    key,
    slotIndex,
    get phase() {
      return phase;
    },
    get resetGen() {
      return resetGen;
    },
    get dirtyGen() {
      if (readingGen) throw new Error("Bloody storage: reentrant call inside dirtyGen");
      if (phase === "disposed") return 0;
      return readDirtyGen();
    },
    get flushedGen() {
      return flushedGen;
    },
    get isDirty() {
      if (readingGen) throw new Error("Bloody storage: reentrant call inside dirtyGen");
      if (phase === "disposed" || loadFailed) return false;
      const g = readDirtyGen();
      if (phase === "disposed") return false;
      return g !== 0 && g !== flushedGen;
    },
    whenIdle() {
      if (activeOp === null) return Promise.resolve();
      if (activeOp.idlePromise === null) {
        const op = activeOp;
        op.idlePromise = new Promise((resolve) => {
          op.resolveIdle = resolve;
        });
      }
      return activeOp.idlePromise;
    },
    read() {
      if (phase === "disposed") return new Uint8Array(0);
      return adapter.read();
    },
    write(data) {
      if (readingGen) throw new Error("Bloody storage: reentrant call inside dirtyGen");
      if (phase === "disposed") return 0;
      const written = adapter.write(toUint8Array(data));
      if (!written || phase === "disposed") return 0;
      return readDirtyGen();
    },
    load() {
      if (readingGen) return Promise.reject(new Error("Bloody storage: reentrant call inside dirtyGen"));
      if (phase === "disposed") return 0;
      if (phase !== "idle") {
        return Promise.reject(new Error("Bloody storage: slot is busy"));
      }
      const op = beginOperation("loading");
      let startGen;
      try {
        startGen = readDirtyGen();
        activeGen = startGen;
      } catch (err) {
        if (phase !== "disposed") loadFailed = true;
        finishOperation(op);
        throw err;
      }
      if (phase === "disposed") {
        finishOperation(op);
        return 0;
      }

      const finishLoad = (raw) => {
        if (phase === "disposed") {
          finishOperation(op);
          return 0;
        }
        const curGen = readDirtyGen();
        if (phase === "disposed") {
          finishOperation(op);
          return 0;
        }
        if (curGen !== startGen) {
          finishOperation(op);
          return 0;
        }
        if (raw === null || raw === undefined) {
          loadFailed = false;
          resetGen++;
          finishOperation(op);
          return 0;
        }
        const bytes = typeof raw === "string" ? base64ToBytes(raw) : new Uint8Array(raw);
        const applied = adapter.put(bytes, curGen);
        if (!applied || phase === "disposed") {
          finishOperation(op);
          return 0;
        }
        flushedGen = curGen;
        loadFailed = false;
        resetGen++;
        finishOperation(op);
        return bytes.length;
      };

      const failLoad = (err) => {
        if (phase === "disposed") {
          finishOperation(op);
          return 0;
        }
        loadFailed = true;
        finishOperation(op);
        throw err;
      };

      let raw;
      try {
        raw = resolveBackend().getItem(key);
      } catch (err) {
        return failLoad(err);
      }
      if (isThenable(raw)) {
        return raw.then(finishLoad).catch(failLoad);
      }
      try {
        return finishLoad(raw);
      } catch (err) {
        return failLoad(err);
      }
    },
    flush() {
      if (readingGen) throw new Error("Bloody storage: reentrant call inside dirtyGen");
      if (phase === "disposed") return false;
      if (phase !== "idle") {
        if (!loadFailed) {
          let curGen;
          try {
            curGen = readDirtyGen();
          } catch (err) {
            if (phase === "flushing") dirtyPending = true;
            throw err;
          }
          if (phase !== "disposed" && curGen !== 0 && curGen !== flushedGen && curGen !== activeGen) {
            dirtyPending = true;
            if (phase === "flushing" && activeOp) activeOp.fallbackGen = curGen;
          }
        }
        return false;
      }
      if (loadFailed) return false;
      const op = beginOperation("flushing");
      let gen;
      try {
        gen = readDirtyGen();
      } catch (err) {
        finishOperation(op);
        throw err;
      }
      if (phase === "disposed" || gen === 0 || gen === flushedGen) {
        finishOperation(op);
        return false;
      }
      return executeFlushPass(gen, 0, false, op);
    },
    clear() {
      if (readingGen) return Promise.reject(new Error("Bloody storage: reentrant call inside dirtyGen"));
      if (phase === "disposed") return;
      if (phase !== "idle") {
        return Promise.reject(new Error("Bloody storage: slot is busy"));
      }
      const op = beginOperation("clearing");
      let startGen;
      try {
        startGen = readDirtyGen();
        activeGen = startGen;
      } catch (err) {
        finishOperation(op);
        throw err;
      }
      if (phase === "disposed") {
        finishOperation(op);
        return;
      }

      const finishClear = () => {
        if (phase === "disposed") {
          finishOperation(op);
          return;
        }
        const curGen = readDirtyGen();
        if (phase === "disposed") {
          finishOperation(op);
          return;
        }
        if (curGen === startGen) {
          const applied = adapter.put(new Uint8Array(0), curGen);
          if (phase === "disposed") {
            finishOperation(op);
            return;
          }
          flushedGen = applied ? curGen : 0;
        } else {
          flushedGen = 0;
        }
        loadFailed = false;
        resetGen++;
        finishOperation(op);
      };

      const failClear = (err) => {
        finishOperation(op);
        throw err;
      };

      let removed;
      try {
        removed = resolveBackend().removeItem(key);
      } catch (err) {
        return failClear(err);
      }
      if (isThenable(removed)) {
        return removed.then(finishClear).catch(failClear);
      }
      try {
        return finishClear();
      } catch (err) {
        return failClear(err);
      }
    },
    dispose() {
      if (phase === "disposed") return;
      closing = true;
      if (phase !== "flushing") {
        phase = "disposed";
        dirtyPending = false;
        resetGen++;
      }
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
 * - `onFrame(host, dtSec, nowMs, stats)`: runs after each step and GPU/audio drain. `stats`
 *   (also exposed as `host.lastFrameStats`) is `{ cpuMs, frameMs, gpu, gpuTotal }`, where `cpuMs`
 *   measures host + Wasm CPU step and command encoding duration (not GPU execution time, which
 *   requires WebGPU timestamp queries), `frameMs` is the inter-frame interval in milliseconds,
 *   `gpu` holds per-frame counter deltas from `host.gpu.stats` (or `null`), and `gpuTotal` holds
 *   the cumulative `host.gpu.stats` snapshot (or `null`).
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
    this.gpuSwapchainUsage = null;
    this.dpr = 1;
    this.destroyed = false;
    this.lastFrameStats = null;

    this._slotConfigs = normalizeSlotConfigs(options);
    this._slotStates = new Map();
    this._loop = createFrameLoop({
      maxDtSec: options.maxDtSec,
      onFrame: (dtSec, nowMs) => this._frame(dtSec, nowMs),
    });
    this._ready = false;
    this._startPromise = null;
    this._pauseReasons = new Set();
    this._pauseGen = 0;
    this._cleanups = [];
    this._pendingEndedVoices = [];
    this._ownedGpuDevice = null;
    this._configuredGpuContext = null;
    this._prevGpuStats = null;
    this._lastFrameNowMs = null;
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
    let firstErr;
    let hasErr = false;
    for (const [name, state] of this._slotStates) {
      try {
        results.set(name, this._flushSlotState(state, force));
      } catch (err) {
        if (!hasErr) {
          firstErr = err;
          hasErr = true;
        }
      }
    }
    if (hasErr) throw firstErr;
    return results;
  }

  /** Clears a single named storage slot from its backend and resets its buffer. */
  clearStorageSlot(slotName) {
    const state = this._slotStates.get(slotName);
    if (!state) throw new Error(`BloodyWebHost: unknown storage slot "${slotName}"`);
    const res = state.driver.clear();
    this._syncSlotReset(state);
    if (isThenable(res)) {
      return res.then((val) => {
        this._syncSlotReset(state);
        return val;
      });
    }
    return res;
  }

  /** Loads the module, validates exports, initializes WebGPU, runs init + drain, and starts the loop. */
  start() {
    if (this.destroyed) {
      return Promise.reject(new Error("BloodyWebHost: destroyed while starting"));
    }
    if (this._ready) {
      return Promise.resolve(this);
    }
    if (this._startPromise) {
      return this._startPromise;
    }
    let p;
    p = Promise.resolve()
      .then(() => this._startImpl())
      .finally(() => {
        if (this._startPromise === p) this._startPromise = null;
      });
    this._startPromise = p;
    return p;
  }

  async _startImpl() {
    const { options } = this;
    try {
      this._checkAlive();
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
      if (typeof this.exports.__wasm_call_ctors === "function") {
        this.exports.__wasm_call_ctors();
        this._checkAlive();
      }
      validateWasmExports(this.exports);

      if (this.audio && typeof this.audio.setClipReadinessCallback === "function" && typeof this.exports.audio_set_clip_readiness === "function") {
        this._cleanups.push(() => this.audio.setClipReadinessCallback(null));
        this.audio.setClipReadinessCallback((clipId, status) => {
          if (!this.destroyed) this.exports.audio_set_clip_readiness(clipId, status);
        });
        this._checkAlive();
      }

      const stopFit = autoFitCanvas(this.canvas, options.maxDpr, (dpr, width, height) => {
        if (this.destroyed) return;
        this.dpr = dpr;
        this.exports.bloody_wasm_canvas_set(width, height, dpr);
        if (this.destroyed) return;
        if (options.onResize) options.onResize(width, height, dpr);
      });
      if (this.destroyed) {
        stopFit();
        this._checkAlive();
      }
      this._cleanups.push(stopFit);

      await this._initGpu();
      this._checkAlive();

      if (this._slotConfigs.length > 0) await this._loadSave();
      this._checkAlive();
      if (options.init) await options.init(this);
      else if (typeof this.exports.init === "function") this.exports.init();
      this._checkAlive();

      // Drain GPU commands and audio events emitted during init() before the first step_frame() clears them.
      this._drainGpu();
      this._checkAlive();
      this._drainAudioEvents();
      this._checkAlive();
      this._prevGpuStats = snapshotGpuStats(this.gpu);
      this._checkAlive();
      this._lastFrameNowMs = null;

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
    this._pauseGen++;
    if (!wasActive || !this._ready) return;
    this._loop.stop();
    this._lastFrameNowMs = null;
    if (this.options.onPause) this.options.onPause(reason);
  }

  /** Removes one pause reason. The frame loop restarts once no reasons remain. */
  resume(reason = "manual") {
    if (this.destroyed || !this._pauseReasons.delete(reason)) return;
    this._pauseGen++;
    if (this._pauseReasons.size > 0 || !this._ready) return;
    this._lastFrameNowMs = null;
    if (this.options.onResume) this.options.onResume(reason);
    if (this.destroyed || !this._ready || this._pauseReasons.size > 0) return;
    this._loop.start();
  }

  /** Stops the loop, starts a last flush, and removes every listener and GPU resource the host created. */
  destroy() {
    if (this.destroyed) return;
    const wasReady = this._ready;
    this.destroyed = true;
    this._ready = false;
    this._startPromise = null;
    this._loop.stop();
    this._lastFrameNowMs = null;
    this._prevGpuStats = null;
    let firstErr;
    let hasErr = false;
    const recordErr = (err) => {
      if (!hasErr) {
        firstErr = err;
        hasErr = true;
      }
    };
    for (const state of this._slotStates.values()) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    try {
      if (wasReady) this._flushSave(true, { allowDestroyedFinal: true });
    } catch (err) {
      recordErr(err);
    }
    for (const state of this._slotStates.values()) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
      try {
        state.driver.dispose();
      } catch (err) {
        recordErr(err);
      }
    }
    for (const cleanup of this._cleanups.splice(0).reverse()) {
      try {
        cleanup();
      } catch (err) {
        recordErr(err);
      }
    }
    const ctx = this._configuredGpuContext;
    this._configuredGpuContext = null;
    this.gpuContext = null;
    if (ctx && typeof ctx.unconfigure === "function") {
      try {
        ctx.unconfigure();
      } catch (err) {
        recordErr(err);
      }
    }
    const device = this._ownedGpuDevice;
    this._ownedGpuDevice = null;
    this.device = null;
    if (device && typeof device.destroy === "function") {
      try {
        device.destroy();
      } catch (err) {
        recordErr(err);
      }
    }
    if (hasErr) throw firstErr;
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
    if (this.destroyed) {
      if (typeof device.destroy === "function") device.destroy();
      this._checkAlive();
    }
    this._ownedGpuDevice = device;
    const ctx = this.canvas.getContext("webgpu");
    if (!ctx) {
      throw new Error('BloodyWebHost: canvas.getContext("webgpu") returned null');
    }
    const format = nav.gpu.getPreferredCanvasFormat();
    const usageRenderAttachment = globalThis.GPUTextureUsage?.RENDER_ATTACHMENT ?? 0x0010;
    const usageCopySrc = globalThis.GPUTextureUsage?.COPY_SRC ?? 0x0001;
    const usageCopyDst = globalThis.GPUTextureUsage?.COPY_DST ?? 0x0002;
    const desiredUsage = usageRenderAttachment | usageCopySrc | usageCopyDst;
    const alphaMode = this.options.alphaMode ?? "opaque";
    let configuredUsage = desiredUsage;
    try {
      ctx.configure({ device, format, usage: desiredUsage, alphaMode });
    } catch (_) {
      configuredUsage = usageRenderAttachment;
      ctx.configure({ device, format, usage: configuredUsage, alphaMode });
    }
    this._configuredGpuContext = ctx;
    this.device = device;
    this.gpuContext = ctx;
    this.gpuFormat = format;
    this.gpuSwapchainUsage =
      0x0010
      | ((configuredUsage & usageCopySrc) ? 0x0001 : 0)
      | ((configuredUsage & usageCopyDst) ? 0x0002 : 0);
    this.exports.bloody_wasm_gpu_set_swapchain_usage?.(this.gpuSwapchainUsage);
    this._checkAlive();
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
      canvasUsage: configuredUsage,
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
    if (this.destroyed || !gpu || this._pauseReasons.has("gpu-lost") || typeof exports.cmd_ptr !== "function" || typeof exports.cmd_len !== "function") return;
    const ptr = exports.cmd_ptr() >>> 0;
    if (this.destroyed) return;
    const len = exports.cmd_len() >>> 0;
    if (this.destroyed || !this.gpu) return;
    if (len > 0) this.gpu.execute(exports.memory, ptr, len);
  }

  _syncAudioClock() {
    const { exports, audio } = this;
    if (this.destroyed || !audio || !exports || typeof exports.bloody_wasm_audio_set_clock !== "function") return;
    const sec = audio.clockSec;
    if (this.destroyed) return;
    if (typeof sec === "number" && Number.isFinite(sec) && sec >= 0) {
      exports.bloody_wasm_audio_set_clock(sec);
    }
  }

  _pushEndedAudioVoices() {
    const { exports, audio } = this;
    if (this.destroyed || !audio || !exports) return;
    const newlyEnded = audio.drainEndedVoices();
    if (this.destroyed) return;
    if (newlyEnded && newlyEnded.length > 0) {
      for (let i = 0; i < newlyEnded.length; i++) {
        this._pendingEndedVoices.push(newlyEnded[i] >>> 0);
      }
    }
    if (this._pendingEndedVoices.length === 0) return;
    const cap = typeof exports.bloody_wasm_audio_ended_voice_cap === "function"
      ? (exports.bloody_wasm_audio_ended_voice_cap() >>> 0)
      : 0;
    if (this.destroyed) return;
    let budget = this._pendingEndedVoices.length;
    if (cap > 0) {
      const curLen = typeof exports.bloody_wasm_audio_ended_voice_len === "function"
        ? (exports.bloody_wasm_audio_ended_voice_len() >>> 0)
        : 0;
      if (this.destroyed) return;
      budget = Math.max(0, Math.min(budget, cap - curLen));
    }
    if (budget === 0) return;
    const batch = this._pendingEndedVoices.splice(0, budget);
    for (let i = 0; i < batch.length; i++) {
      if (this.destroyed) return;
      exports.bloody_wasm_audio_push_ended_voice(batch[i]);
    }
  }

  _drainAudioEvents() {
    const { exports, audio } = this;
    if (this.destroyed || !audio || !exports || typeof exports.audio_event_ptr !== "function" || typeof exports.audio_event_len !== "function") return;
    try {
      const ptr = exports.audio_event_ptr() >>> 0;
      if (this.destroyed) return;
      const len = exports.audio_event_len() >>> 0;
      if (this.destroyed) return;
      if (len > 0) audio.drainEvents(exports.memory, ptr, len);
      if (this.destroyed) return;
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
      if (this.destroyed) return;
      try {
        const unlocked = await this.audio.unlock();
        if (this.destroyed) return;
        if (unlocked !== false) {
          for (const remove of removers.splice(0)) remove();
        }
      } catch (err) {
        if (!this.destroyed) this._report(err, "audio");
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
        if (this.destroyed) return;
        this._flushSave(true);
      } else {
        this.resume("hidden");
      }
    };
    this._listen(document, "visibilitychange", onVisibility);
    this._listen(window, "pagehide", () => {
      if (this.destroyed) return;
      this._flushSave(true);
    });
    if (document.hidden) this._pauseReasons.add("hidden");
    if (this.options.pauseOnBlur) {
      this._listen(window, "blur", () => this.pause("blur"));
      this._listen(window, "focus", () => this.resume("blur"));
    }
  }

  _frame(dtSec, nowMs) {
    const { exports, audio, options } = this;
    const cpuStartMs = performance.now();
    const prevFrameNowMs = this._lastFrameNowMs;
    const pauseGenBefore = this._pauseGen;
    try {
      this.input.syncToWasm(exports);
      if (this.destroyed) return;
      if (audio) {
        try {
          this._syncAudioClock();
          if (this.destroyed) return;
          this._pushEndedAudioVoices();
        } catch (err) {
          this._report(err, "audio");
        }
      }
      if (this.destroyed) return;
      if (options.step) options.step(dtSec, this);
      else exports.step_frame(dtSec);
      if (this.destroyed) return;
      this.input.syncPointerLock(exports);
      if (this.destroyed) return;
      if (typeof exports.bloody_wasm_cursor_get === "function" && this.canvas?.style) {
        const cursorId = exports.bloody_wasm_cursor_get() >>> 0;
        if (this.destroyed) return;
        setCursorStyle(this.canvas, cursorId);
      }
      this._drainGpu();
      if (this.destroyed) return;
      this._drainAudioEvents();
      if (this.destroyed) return;
      // Host + Wasm CPU step and command encoding time; true GPU execution time requires WebGPU timestamp queries.
      const cpuMs = Math.max(0, performance.now() - cpuStartMs);
      const frameMs = prevFrameNowMs !== null && Number.isFinite(nowMs)
        ? Math.max(0, nowMs - prevFrameNowMs)
        : 0;
      if (this._pauseGen === pauseGenBefore && this._pauseReasons.size === 0 && Number.isFinite(nowMs)) {
        this._lastFrameNowMs = nowMs;
      }
      const gpuTotal = snapshotGpuStats(this.gpu);
      if (this.destroyed) return;
      const gpu = diffGpuStats(this._prevGpuStats, gpuTotal);
      this._prevGpuStats = gpuTotal;
      const stats = { cpuMs, frameMs, gpu, gpuTotal };
      this.lastFrameStats = stats;
      if (options.onFrame) options.onFrame(this, dtSec, nowMs, stats);
    } catch (err) {
      this._pauseReasons.add("error");
      this._loop.stop();
      this._lastFrameNowMs = null;
      this._report(err, "frame");
      return;
    }
    if (this.destroyed) return;
    this._flushSave(false);
  }

  _syncSlotReset(state) {
    if (state.driver.resetGen !== state.retryResetGen) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
      state.retryCount = 0;
      state.nextFlushAt = 0;
      state.retryResetGen = state.driver.resetGen;
    }
  }

  async _loadSave() {
    this.storageSlots.clear();
    this._slotStates.clear();
    const loads = [];
    for (const cfg of this._slotConfigs) {
      if (this.destroyed) return;
      const exp = cfg.exports || this.exports;
      if (!cfg.requireWasmSingle && hasSlotStorageExports(exp) && typeof exp.storage_slot_count === "function") {
        const maxSlots = exp.storage_slot_count() >>> 0;
        if (this.destroyed) return;
        if (cfg.slotIndex < 0 || cfg.slotIndex >= maxSlots) {
          throw new RangeError(`Bloody storage: slotIndex ${cfg.slotIndex} out of range (max ${maxSlots}) for "${cfg.key}"`);
        }
      }
      const driver = createStorageSlotDriver({
        name: cfg.name,
        key: cfg.key,
        backend: cfg.backend,
        wasmExports: exp,
        slotIndex: cfg.slotIndex,
        requireWasmSingle: cfg.requireWasmSingle,
        onBeforeFlush: cfg.onBeforeFlush,
      });
      if (this.destroyed) {
        driver.dispose();
        return;
      }
      const state = {
        config: cfg,
        driver,
        nextFlushAt: 0,
        retryTimer: null,
        retryCount: 0,
        retryResetGen: driver.resetGen,
        flushSeq: 0,
      };
      this.storageSlots.set(cfg.name, driver);
      this._slotStates.set(cfg.name, state);
      loads.push(
        Promise.resolve()
          .then(() => {
            if (this.destroyed) return 0;
            return driver.load();
          })
          .then(() => {
            this._syncSlotReset(state);
          })
          .catch((err) => {
            if (!this.destroyed) this._report(err, "storage-load");
          }),
      );
    }
    if (this.destroyed) return;
    this.storage = this.storageSlots.get("default") || this.storageSlots.values().next().value || null;
    await Promise.all(loads);
    if (this.destroyed) return;
  }

  _flushSave(force, opts) {
    if (this.destroyed && !opts?.allowDestroyedFinal) return;
    let firstErr;
    let hasErr = false;
    for (const state of this._slotStates.values()) {
      try {
        this._flushSlotState(state, force, opts);
      } catch (err) {
        if (!hasErr) {
          firstErr = err;
          hasErr = true;
        }
      }
    }
    if (hasErr) throw firstErr;
  }

  _flushSlotState(state, force, opts) {
    if (this.destroyed && !opts?.allowDestroyedFinal) return false;
    this._syncSlotReset(state);
    const { driver } = state;
    if (driver.phase === "disposed") return false;
    if (!force && (driver.phase !== "idle" || state.retryTimer !== null || performance.now() < state.nextFlushAt)) {
      return false;
    }
    const startResetGen = driver.resetGen;
    const wasIdle = driver.phase === "idle";
    let result;
    try {
      result = driver.flush();
    } catch (err) {
      if (!wasIdle) {
        this._report(err, "storage-flush");
        return false;
      }
      const myFlushSeq = ++state.flushSeq;
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
      this._slotFlushFailed(state, err, startResetGen, myFlushSeq);
      return false;
    }
    if (!isThenable(result)) {
      if (result === true) {
        state.flushSeq++;
        this._slotFlushSucceeded(state, startResetGen);
      }
      return result;
    }
    const myFlushSeq = ++state.flushSeq;
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    return result.then(
      (wrote) => {
        if (this.destroyed || state.driver.resetGen !== startResetGen || state.flushSeq !== myFlushSeq) {
          if (!this.destroyed && state.driver.resetGen !== startResetGen) this._syncSlotReset(state);
          return wrote;
        }
        if (wrote === true) this._slotFlushSucceeded(state, startResetGen);
        return wrote;
      },
      (err) => {
        if (this.destroyed || state.driver.resetGen !== startResetGen || state.flushSeq !== myFlushSeq) {
          if (!this.destroyed && state.driver.resetGen !== startResetGen) this._syncSlotReset(state);
          return false;
        }
        this._slotFlushFailed(state, err, startResetGen, myFlushSeq);
        return false;
      },
    );
  }

  _slotFlushSucceeded(state, startResetGen) {
    this._syncSlotReset(state);
    if (state.driver.resetGen !== startResetGen) return;
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    state.retryCount = 0;
    state.nextFlushAt = performance.now() + (state.config.flushIntervalMs ?? 1000);
  }

  _slotFlushFailed(state, err, startResetGen, myFlushSeq) {
    this._syncSlotReset(state);
    if (state.driver.resetGen !== startResetGen || state.flushSeq !== myFlushSeq) return;
    this._report(err, "storage-flush");
    if (this.destroyed || state.flushSeq !== myFlushSeq) return;
    if (state.driver.resetGen !== startResetGen) {
      this._syncSlotReset(state);
      return;
    }
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    let dirty = true;
    try {
      dirty = state.driver.isDirty;
    } catch (_) {
      dirty = true;
    }
    if (this.destroyed || state.flushSeq !== myFlushSeq) return;
    if (state.driver.resetGen !== startResetGen) {
      this._syncSlotReset(state);
      return;
    }
    if (!dirty || state.driver.phase !== "idle") {
      return;
    }
    const delay = Math.min((state.config.retryMs ?? 1000) * 2 ** state.retryCount, MAX_RETRY_MS);
    state.retryCount++;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (this.destroyed || state.flushSeq !== myFlushSeq) return;
      this._syncSlotReset(state);
      if (state.driver.resetGen !== startResetGen) return;
      this._flushSlotState(state, true);
    }, delay);
  }
}

/** Creates a `BloodyWebHost`, starts it, and resolves to it. A hidden page starts paused. */
export function createBloodyWebHost(options) {
  return new BloodyWebHost(options).start();
}
