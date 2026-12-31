import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

class FakeTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  get listenerCount() {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }
  fire(type, init = {}) {
    const e = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...init };
    for (const fn of [...(this.listeners.get(type) || [])]) fn(e);
    return e;
  }
}

class FakeElement extends FakeTarget {
  constructor(tag) {
    super();
    this.tag = tag;
    this.width = 0;
    this.height = 0;
    this.style = { cursor: "default" };
  }
  closest() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 180 }; }
  setPointerCapture() {}
}

let clock = 1000;
let frames = new Map();
let nextFrameId = 1;
let timers = new Map();
let nextTimerId = 1;

const body = new FakeElement("body");
const win = Object.assign(new FakeTarget(), { devicePixelRatio: 1 });
const doc = Object.assign(new FakeTarget(), { hidden: false, activeElement: body, body, pointerLockElement: null });
Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
Object.defineProperty(globalThis, "performance", { value: { now: () => clock }, configurable: true });
Object.assign(globalThis, {
  window: win,
  document: doc,
  requestAnimationFrame(fn) { frames.set(nextFrameId, fn); return nextFrameId++; },
  cancelAnimationFrame(id) { frames.delete(id); },
  setTimeout(fn, ms) { timers.set(nextTimerId, { fn, ms }); return nextTimerId++; },
  clearTimeout(id) { timers.delete(id); },
});

function tick(ms = 16) {
  clock += ms;
  const due = [...frames.values()];
  frames = new Map();
  for (const fn of due) fn(clock);
}

function runTimers() {
  const due = [...timers.values()];
  timers = new Map();
  for (const t of due) t.fn();
  return due.map((t) => t.ms);
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

const {
  BloodyWebHost,
  REQUIRED_WASM_EXPORTS,
  createBloodyWebHost,
  createStorageSlotDriver,
} = await import("./bloody_webhost.js");

const wasmSmokePath = process.argv[2] ?? path.resolve(import.meta.dirname, "../../../target/wasm/wasm_smoke.wasm");

const EMPTY_WASM = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);

function baseWasmExports(extra = {}) {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const requiredStubs = Object.fromEntries(REQUIRED_WASM_EXPORTS.map((name) => [name, () => 0]));
  return {
    memory,
    ...requiredStubs,
    bloody_wasm_pointer_lock_take_request: () => -1,
    init() {},
    step_frame() {},
    ...extra,
  };
}

function singleSlotWasm(extra = {}) {
  const exp = baseWasmExports(extra);
  const st = { ptr: 1024, len: 0, dirty: 0, flushed: 0 };
  const place = (len) => {
    st.ptr = exp.memory.grow(Math.ceil((len + 1) / 65536)) * 65536;
    st.len = len;
  };
  return Object.assign(exp, {
    st,
    write(bytes) {
      place(bytes.length);
      new Uint8Array(exp.memory.buffer, st.ptr, st.len).set(bytes);
      st.dirty++;
    },
    read: () => new Uint8Array(exp.memory.buffer, st.ptr, st.len).slice(),
    storage_prepare_load(len) { place(len); return st.ptr; },
    storage_finish_load(len) { if (len !== st.len) return 0; st.flushed = st.dirty; return 1; },
    storage_write(len) { if (len !== st.len) return 0; st.dirty++; return 1; },
    storage_ptr: () => st.ptr,
    storage_len: () => st.len,
    storage_dirty_gen: () => st.dirty,
    storage_ack_flush(gen) { if (gen <= st.dirty && gen > st.flushed) st.flushed = gen; },
  });
}

function multiSlotWasm(slotCount = 3) {
  const exp = baseWasmExports();
  const slots = Array.from({ length: slotCount }, () => ({ ptr: 1024, len: 0, dirty: 0, flushed: 0 }));
  const place = (idx, len) => {
    slots[idx].ptr = exp.memory.grow(Math.ceil((len + 1) / 65536)) * 65536;
    slots[idx].len = len;
  };
  return Object.assign(exp, {
    slots,
    writeSlot(idx, bytes) {
      place(idx, bytes.length);
      new Uint8Array(exp.memory.buffer, slots[idx].ptr, slots[idx].len).set(bytes);
      slots[idx].dirty++;
    },
    readSlot(idx) {
      return new Uint8Array(exp.memory.buffer, slots[idx].ptr, slots[idx].len).slice();
    },
    storage_slot_count: () => slotCount,
    storage_slot_prepare_load(idx, len) { place(idx, len); return slots[idx].ptr; },
    storage_slot_finish_load(idx, len) {
      if (len !== slots[idx].len) return 0;
      slots[idx].flushed = slots[idx].dirty;
      return 1;
    },
    storage_slot_write(idx, len) {
      if (len !== slots[idx].len) return 0;
      slots[idx].dirty++;
      return 1;
    },
    storage_slot_ptr: (idx) => slots[idx].ptr,
    storage_slot_len: (idx) => slots[idx].len,
    storage_slot_dirty_gen: (idx) => slots[idx].dirty,
    storage_slot_ack_flush(idx, gen) {
      if (gen <= slots[idx].dirty && gen > slots[idx].flushed) slots[idx].flushed = gen;
    },
    storage_slot_mark_dirty(idx) {
      slots[idx].dirty++;
    },
  });
}

function memoryBackend({ binary = false } = {}) {
  const items = new Map();
  const setCalls = [];
  return {
    binary,
    items,
    setCalls,
    getItem(key) { return items.has(key) ? items.get(key) : null; },
    setItem(key, value) {
      setCalls.push({ key, value: binary ? value.slice() : value });
      items.set(key, binary ? value.slice() : value);
    },
    removeItem(key) { items.delete(key); },
  };
}

function deferredBackend() {
  const writes = [];
  const items = new Map();
  return {
    binary: true,
    writes,
    items,
    getItem: async (key) => items.get(key) ?? null,
    setItem: (key, bytes) => new Promise((resolve, reject) => {
      const copy = bytes.slice();
      writes.push({
        key,
        bytes: copy,
        resolve: () => { items.set(key, copy); resolve(); },
        reject,
      });
    }),
    removeItem: async (key) => { items.delete(key); },
  };
}

function pattern(n, seed = 11) {
  return Uint8Array.from({ length: n }, (_, i) => (i * 29 + seed) % 251);
}

async function startHost(exports, options) {
  const original = WebAssembly.instantiate;
  WebAssembly.instantiate = async () => ({ instance: { exports } });
  try {
    return await createBloodyWebHost({ canvas: new FakeElement("canvas"), wasm: EMPTY_WASM, gpu: false, ...options });
  } finally {
    WebAssembly.instantiate = original;
  }
}

const checks = [];
function check(name, fn) { checks.push([name, fn]); }

check("multi-slot independent dirty tracking, slot-indexed read/write, and clean reload", async () => {
  const store = memoryBackend({ binary: true });
  store.items.set("save_profile", pattern(16, 1));
  store.items.set("save_settings", pattern(8, 2));

  const hookCalls = [];
  const host = await startHost(baseWasmExports(), {
    storage: {
      backend: store,
      flushIntervalMs: 500,
      onBeforeFlush: (slotName, payload) => {
        hookCalls.push([slotName, payload.length]);
      },
    },
    storageSlots: {
      profile: "save_profile",
      settings: { key: "save_settings", flushIntervalMs: 100 },
      world: { key: "save_world" },
    },
  });

  assert.deepEqual(host.listStorageSlots(), ["profile", "settings", "world"]);
  assert.deepEqual(host.readStorageSlot("profile"), pattern(16, 1));
  assert.deepEqual(host.readStorageSlot("settings"), pattern(8, 2));
  assert.equal(host.readStorageSlot("world").length, 0);
  assert.equal(host.isStorageSlotDirty("profile"), false);
  assert.equal(host.isStorageSlotDirty("settings"), false);
  assert.equal(host.isStorageSlotDirty("world"), false);

  // Frame tick with no dirty slots performs zero writes and zero hook invocations.
  tick();
  assert.equal(store.setCalls.length, 0);
  assert.equal(hookCalls.length, 0);

  // Mutating only `settings` marks only `settings` dirty and writes only `save_settings`.
  host.writeStorageSlot("settings", pattern(12, 5));
  assert.equal(host.isStorageSlotDirty("profile"), false);
  assert.equal(host.isStorageSlotDirty("settings"), true);
  assert.equal(host.isStorageSlotDirty("world"), false);

  tick();
  assert.equal(host.isStorageSlotDirty("settings"), false);
  assert.deepEqual(hookCalls.splice(0), [["settings", 12]]);
  assert.deepEqual(store.setCalls.splice(0).map((c) => c.key), ["save_settings"]);
  assert.deepEqual(store.items.get("save_settings"), pattern(12, 5));

  // Mutating `world` within `settings`'s flushIntervalMs still flushes `world` immediately because throttles are per-slot.
  host.writeStorageSlot("settings", pattern(14, 6));
  host.writeStorageSlot("world", pattern(32, 9));
  tick(16);
  assert.equal(host.isStorageSlotDirty("settings"), true, "settings waits for its own 100ms flushIntervalMs");
  assert.equal(host.isStorageSlotDirty("world"), false, "world flushes immediately on its own independent throttle");
  assert.deepEqual(hookCalls.splice(0), [["world", 32]]);
  assert.deepEqual(store.items.get("save_world"), pattern(32, 9));

  // Clearing `world` does not touch `profile` or `settings`.
  host.clearStorageSlot("world");
  assert.equal(store.items.has("save_world"), false);
  assert.equal(host.readStorageSlot("world").length, 0);
  assert.deepEqual(host.readStorageSlot("profile"), pattern(16, 1));

  // Forced flush on destroy writes pending `settings`.
  host.destroy();
  assert.deepEqual(store.items.get("save_settings"), pattern(14, 6));
  assert.equal(timers.size, 0);
});

check("non-interfering async flushes across slots keep independent queues and retry backoff", async () => {
  const worldStore = deferredBackend();
  const settingsStore = deferredBackend();
  const profileStore = memoryBackend({ binary: true });
  const errors = [];

  const host = await startHost(baseWasmExports(), {
    storageSlots: {
      world: { key: "k_world", backend: worldStore, retryMs: 500 },
      settings: { key: "k_settings", backend: settingsStore, retryMs: 500 },
      profile: { key: "k_profile", backend: profileStore },
    },
    onError: (err, phase) => errors.push([phase, err.message]),
  });

  // Start a slow async write on `world`.
  host.writeStorageSlot("world", pattern(40, 1));
  const worldFlush1 = host.flushStorageSlot("world", true);
  assert.equal(worldStore.writes.length, 1);
  assert.equal(host.isStorageSlotDirty("world"), true);

  // While `world` is still pending, `profile` (sync) and `settings` (async) flush independently.
  host.writeStorageSlot("profile", pattern(10, 2));
  assert.equal(host.flushStorageSlot("profile", true), true);
  assert.equal(host.isStorageSlotDirty("profile"), false);
  assert.deepEqual(profileStore.items.get("k_profile"), pattern(10, 2));

  host.writeStorageSlot("settings", pattern(20, 3));
  const settingsFlush = host.flushStorageSlot("settings", true);
  assert.equal(settingsStore.writes.length, 1);
  settingsStore.writes[0].resolve();
  assert.equal(await settingsFlush, true);
  assert.equal(host.isStorageSlotDirty("settings"), false);
  assert.deepEqual(settingsStore.items.get("k_settings"), pattern(20, 3));
  assert.equal(host.isStorageSlotDirty("world"), true, "world is still in flight and unaffected");

  // Reject `world`'s first write and verify retry backoff only retries `world`.
  worldStore.writes[0].reject(new Error("idb-locked"));
  assert.equal(await worldFlush1, false);
  await settle();
  assert.deepEqual(errors, [["storage-flush", "idb-locked"]]);
  assert.equal(host.isStorageSlotDirty("world"), true);

  // While `world` is waiting on its retry timer, `settings` can still write and flush cleanly.
  host.writeStorageSlot("settings", pattern(24, 4));
  const settingsFlush2 = host.flushStorageSlot("settings", true);
  assert.equal(settingsStore.writes.length, 2);
  settingsStore.writes[1].resolve();
  assert.equal(await settingsFlush2, true);
  assert.deepEqual(settingsStore.items.get("k_settings"), pattern(24, 4));

  // Fire `world`'s retry timer and let it succeed.
  assert.deepEqual(runTimers(), [500]);
  await settle();
  assert.equal(worldStore.writes.length, 2);
  worldStore.writes[1].resolve();
  await settle();
  assert.equal(host.isStorageSlotDirty("world"), false);
  assert.deepEqual(worldStore.items.get("k_world"), pattern(40, 1));

  host.destroy();
  assert.equal(timers.size, 0);
});

check("onBeforeFlush supports veto, payload transformation, async hooks, per-slot overrides, and error isolation", async () => {
  const store = memoryBackend({ binary: true });
  const errors = [];
  let allowProfile = false;
  let throwOnWorld = false;
  const seen = [];

  const host = await startHost(baseWasmExports(), {
    storage: {
      backend: store,
      flushIntervalMs: 0,
      retryMs: 250,
      onBeforeFlush(slotName, payload) {
        seen.push([slotName, Array.from(payload)]);
        if (slotName === "profile") {
          // Mutate received copy to confirm host protects slot memory on veto.
          payload[0] = 255;
          return allowProfile;
        }
        if (slotName === "world") {
          if (throwOnWorld) throw new Error("validation-failed");
          // Transform payload by prefixing a 2-byte header [0xB1, 0x0D].
          const out = new Uint8Array(payload.length + 2);
          out[0] = 0xb1;
          out[1] = 0x0d;
          out.set(payload, 2);
          return out;
        }
        return true;
      },
    },
    storageSlots: {
      profile: "k_profile",
      world: "k_world",
      settings: {
        key: "k_settings",
        // Per-slot async hook override.
        async onBeforeFlush(slotName, payload) {
          seen.push([`override:${slotName}`, Array.from(payload)]);
          if (payload.length < 3) return null; // async veto
          return Uint8Array.from(payload, (b) => b ^ 0x55);
        },
      },
    },
    onError: (err, phase) => errors.push([phase, err.message]),
  });

  // 1. Synchronous veto leaves slot dirty, skips backend write, raises no error, schedules no timer.
  host.writeStorageSlot("profile", Uint8Array.of(1, 2, 3));
  assert.equal(host.flushStorageSlot("profile", true), false);
  assert.equal(store.items.has("k_profile"), false);
  assert.equal(host.isStorageSlotDirty("profile"), true);
  assert.deepEqual(host.readStorageSlot("profile"), Uint8Array.of(1, 2, 3), "in-memory slot buffer is unmutated");
  assert.equal(errors.length, 0);
  assert.equal(timers.size, 0);

  // Allowing on the next flush writes the original untouched bytes and clears dirty.
  allowProfile = true;
  assert.equal(host.flushStorageSlot("profile", true), true);
  assert.equal(host.isStorageSlotDirty("profile"), false);
  assert.deepEqual(store.items.get("k_profile"), Uint8Array.of(1, 2, 3));

  // 2. Transform writes the returned bytes to backend while leaving slot clean.
  host.writeStorageSlot("world", Uint8Array.of(7, 8, 9));
  assert.equal(host.flushStorageSlot("world", true), true);
  assert.equal(host.isStorageSlotDirty("world"), false);
  assert.deepEqual(store.items.get("k_world"), Uint8Array.of(0xb1, 0x0d, 7, 8, 9));

  // 3. Throwing hook reports storage-flush, skips write, leaves dirty, and retries.
  throwOnWorld = true;
  host.writeStorageSlot("world", Uint8Array.of(42));
  assert.equal(host.flushStorageSlot("world", true), false);
  assert.equal(host.isStorageSlotDirty("world"), true);
  assert.deepEqual(errors.splice(0), [["storage-flush", "validation-failed"]]);
  assert.deepEqual(store.items.get("k_world"), Uint8Array.of(0xb1, 0x0d, 7, 8, 9), "previous valid save preserved");
  throwOnWorld = false;
  assert.deepEqual(runTimers(), [250]);
  assert.equal(host.isStorageSlotDirty("world"), false);
  assert.deepEqual(store.items.get("k_world"), Uint8Array.of(0xb1, 0x0d, 42));

  // 4. Per-slot async hook override: null vetoes cleanly, valid payload transforms asynchronously.
  host.writeStorageSlot("settings", Uint8Array.of(10, 20));
  assert.equal(await host.flushStorageSlot("settings", true), false);
  assert.equal(host.isStorageSlotDirty("settings"), true);
  assert.equal(store.items.has("k_settings"), false);
  assert.equal(errors.length, 0);

  host.writeStorageSlot("settings", Uint8Array.of(0x10, 0x20, 0x30));
  assert.equal(await host.flushStorageSlot("settings", true), true);
  assert.equal(host.isStorageSlotDirty("settings"), false);
  assert.deepEqual(store.items.get("k_settings"), Uint8Array.of(0x45, 0x75, 0x65));

  assert.ok(seen.some(([name]) => name === "override:settings"));
  host.destroy();
  assert.equal(timers.size, 0);
});

check("Wasm slot-indexed exports bind per-slot dirty generations and ack independently", async () => {
  const store = memoryBackend({ binary: true });
  store.items.set("slot0", pattern(6, 3));
  const wasm = multiSlotWasm(3);
  const flushedSlots = [];

  const host = await startHost(wasm, {
    storage: {
      backend: store,
      flushIntervalMs: 0,
      onBeforeFlush(slotName, payload) {
        flushedSlots.push([slotName, payload.length]);
      },
    },
    storageSlots: {
      alpha: "slot0",
      beta: "slot1",
      gamma: "slot2",
    },
  });

  // Preloaded slot0 copied into Wasm slot 0 memory cleanly.
  assert.deepEqual(wasm.readSlot(0), pattern(6, 3));
  assert.equal(host.isStorageSlotDirty("alpha"), false);

  // Wasm writes directly to slot 2; only gamma flushes and acks.
  wasm.writeSlot(2, pattern(15, 7));
  assert.equal(host.isStorageSlotDirty("alpha"), false);
  assert.equal(host.isStorageSlotDirty("beta"), false);
  assert.equal(host.isStorageSlotDirty("gamma"), true);

  tick();
  assert.equal(host.isStorageSlotDirty("gamma"), false);
  assert.equal(wasm.slots[2].flushed, wasm.slots[2].dirty);
  assert.deepEqual(flushedSlots, [["gamma", 15]]);
  assert.deepEqual(store.items.get("slot2"), pattern(15, 7));

  host.destroy();
});

check("single-slot storage config supports onBeforeFlush cleanly and stays backwards-compatible", async () => {
  const store = memoryBackend({ binary: false });
  const wasm = singleSlotWasm();
  let veto = true;
  const calls = [];

  const host = await startHost(wasm, {
    storage: {
      key: "classic_save",
      backend: store,
      flushIntervalMs: 0,
      onBeforeFlush(slotName, payload) {
        calls.push([slotName, payload.length]);
        if (veto) return false;
        return payload;
      },
    },
  });

  wasm.write(pattern(9, 4));
  tick();
  assert.deepEqual(calls.splice(0), [["default", 9]]);
  assert.equal(store.items.has("classic_save"), false);
  assert.equal(host.storage.isDirty, true);

  veto = false;
  tick();
  assert.deepEqual(calls.splice(0), [["default", 9]]);
  assert.equal(host.storage.isDirty, false);
  assert.equal(atob(store.items.get("classic_save")).length, 9);

  // Direct driver sanity check for unknown slot error.
  assert.throws(() => host.getStorageSlot("missing"), /unknown storage slot "missing"/);
  const standalone = createStorageSlotDriver({ name: "solo", key: "k_solo", backend: store });
  standalone.write("hello");
  assert.equal(standalone.flush(), true);
  assert.equal(atob(store.items.get("k_solo")), "hello");

  host.destroy();
  assert.equal(timers.size, 0);
});

check("P1.6: real compiled wasm_smoke.wasm storage write -> isDirty === true -> flush -> backend writes === 1 on slot 0 and slot 1", async () => {
  const wasmBytes = fs.readFileSync(wasmSmokePath);
  const mod = new WebAssembly.Module(wasmBytes);
  const store = memoryBackend({ binary: true });
  store.items.set("real_slot_0", pattern(8, 1));

  const host = await createBloodyWebHost({
    canvas: new FakeElement("canvas"),
    wasm: mod,
    gpu: false,
    storage: { backend: store, flushIntervalMs: 0 },
    storageSlots: {
      slot0: { key: "real_slot_0", slotIndex: 0 },
      slot1: { key: "real_slot_1", slotIndex: 1 },
    },
    init: (h) => assert.equal(h.exports.host_smoke_init() >>> 0, 1),
    step: (dt, h) => assert.equal(h.exports.host_smoke_step(dt) >>> 0, 1),
  });
  try {
    // Loaded slot 0 must start clean (storage_slot_finish_load does NOT bump dirty gen).
    assert.deepEqual(host.readStorageSlot("slot0"), pattern(8, 1));
    assert.equal(host.isStorageSlotDirty("slot0"), false);
    assert.equal(host.isStorageSlotDirty("slot1"), false);
    assert.equal(store.setCalls.length, 0);

    // Slot 0 write -> isDirty === true -> flush -> backend writes === 1.
    host.writeStorageSlot("slot0", pattern(20, 5));
    assert.equal(host.isStorageSlotDirty("slot0"), true);
    assert.equal(host.isStorageSlotDirty("slot1"), false);
    assert.equal(host.flushStorageSlot("slot0", true), true);
    assert.equal(host.isStorageSlotDirty("slot0"), false);
    assert.equal(store.setCalls.length, 1);
    assert.equal(store.setCalls[0].key, "real_slot_0");
    assert.deepEqual(store.items.get("real_slot_0"), pattern(20, 5));

    // Slot 1 write -> isDirty === true -> flush -> backend writes === 1.
    store.setCalls.length = 0;
    host.writeStorageSlot("slot1", pattern(28, 13));
    assert.equal(host.isStorageSlotDirty("slot1"), true);
    assert.equal(host.isStorageSlotDirty("slot0"), false);
    assert.equal(host.flushStorageSlot("slot1", true), true);
    assert.equal(host.isStorageSlotDirty("slot1"), false);
    assert.equal(store.setCalls.length, 1);
    assert.equal(store.setCalls[0].key, "real_slot_1");
    assert.deepEqual(store.items.get("real_slot_1"), pattern(28, 13));

    // Single-slot adapter refuses to silently fall back to storage_finish_load when write export is absent.
    const noWriteWasm = singleSlotWasm();
    delete noWriteWasm.storage_write;
    const strictDriver = createStorageSlotDriver({
      name: "default",
      key: "strict_key",
      backend: store,
      wasmExports: noWriteWasm,
      requireWasmSingle: true,
    });
    assert.throws(() => strictDriver.write(pattern(4, 2)), /does not export "storage_write"/);
  } finally {
    host.destroy();
  }
});

// Single-actor storage contract checks.

function makeStore(overrides = {}) {
  const items = new Map();
  return {
    binary: true, items,
    getItem(k) { return items.get(k) ?? null; },
    setItem(k, v) { items.set(k, v.slice()); },
    removeItem(k) { items.delete(k); },
    ...overrides,
  };
}

function wasmDriver(key, backend, wasmExports, slotIndex) {
  return createStorageSlotDriver({
    name: slotIndex === undefined ? "default" : "s",
    key, backend, wasmExports,
    ...(slotIndex === undefined ? { requireWasmSingle: true } : { slotIndex }),
  });
}

async function withSlotHost(slotCfg, { wasm = baseWasmExports(), onError = () => {}, ...rest } = {}, fn) {
  const host = await startHost(wasm, { storageSlots: { slot: slotCfg }, onError, ...rest });
  try { return await fn(host); } finally { host.destroy(); }
}

check("single-actor concurrency, bounded coalescing, whenIdle, and dirtyGen wrap", async () => {
  // Busy flush() returns false and caps coalesced follow-up at 1 pass (2 writes max).
  const store = deferredBackend();
  const d = createStorageSlotDriver({ name: "slot", key: "sa_coalesce", backend: store });
  d.write(Uint8Array.of(1));
  const active = d.flush();
  assert.equal(d.phase, "flushing"); assert.equal(d.flush(), false);
  d.write(Uint8Array.of(2)); assert.equal(d.flush(), false);
  d.write(Uint8Array.of(3)); assert.equal(d.flush(), false);
  store.writes[0].resolve(); await settle();
  assert.equal(store.writes.length, 2); assert.deepEqual(store.writes[1].bytes, Uint8Array.of(3));
  d.write(Uint8Array.of(4)); assert.equal(d.flush(), false);
  store.writes[1].resolve();
  assert.equal(await active, true); assert.equal(store.writes.length, 2); assert.equal(d.phase, "idle"); assert.equal(d.isDirty, true);
  const next = d.flush(); store.writes[2].resolve();
  assert.equal(await next, true); assert.deepEqual(store.items.get("sa_coalesce"), Uint8Array.of(4));

  const written = [];
  let hookD = null;
  hookD = createStorageSlotDriver({
    name: "slot", key: "sa_hook_cap", backend: makeStore({ setItem: (_k, b) => written.push(b[0]) }),
    onBeforeFlush(_s, p) { hookD.write(Uint8Array.of(p[0] + 1)); assert.equal(hookD.flush(), false); return p; },
  });
  hookD.write(Uint8Array.of(1)); assert.equal(hookD.flush(), true); assert.deepEqual(written, [1, 2]); assert.equal(hookD.isDirty, true);

  // Busy load()/clear() reject immediately (concurrent and reentrant) without corrupting retry timer.
  const busyStore = deferredBackend(), errors = [];
  await withSlotHost({ key: "sa_busy", backend: busyStore, retryMs: 250 }, { onError: (e, p) => errors.push([p, e.message]) }, async (host) => {
    const slot = host.getStorageSlot("slot");
    slot.write(Uint8Array.of(7));
    const p = host.flushStorageSlot("slot", true);
    await assert.rejects(slot.load(), /slot is busy/);
    await assert.rejects(host.clearStorageSlot("slot"), /slot is busy/);
    busyStore.writes[0].reject(new Error("transient-fail"));
    assert.equal(await p, false); await settle();
    assert.deepEqual(errors, [["storage-flush", "transient-fail"]]);
    assert.deepEqual(runTimers(), [250]); await settle();
    busyStore.writes[1].resolve(); await settle();
    assert.deepEqual(busyStore.items.get("sa_busy"), Uint8Array.of(7));
  });
  const caught = [];
  let reD = null;
  const probeBusy = () => { reD.load().catch((e) => caught.push(e.message)); reD.clear().catch((e) => caught.push(e.message)); };
  reD = createStorageSlotDriver({ name: "slot", key: "sa_busy_reenter", backend: makeStore({ setItem(k, v) { probeBusy(); this.items.set(k, v.slice()); } }), onBeforeFlush(_s, p) { probeBusy(); return p; } });
  reD.write(Uint8Array.of(9)); assert.equal(reD.flush(), true); await settle();
  assert.equal(caught.length, 4); assert.ok(caught.every((m) => /slot is busy/.test(m)));

  // whenIdle() waits even when captured synchronously inside getItem, setItem, removeItem, or onBeforeFlush.
  for (const mode of ["removeItem", "getItem", "setItem", "onBeforeFlush"]) {
    let release = null, idleDone = false, idleWait = null, id = null;
    const defer = (val) => { if (mode === "removeItem") id.dispose(); idleWait = id.whenIdle().then(() => { idleDone = true; }); return new Promise((r) => { release = () => r(val); }); };
    const st = makeStore({ getItem: () => (mode === "getItem" ? defer(null) : null), setItem: () => (mode === "setItem" ? defer() : undefined), removeItem: () => (mode === "removeItem" ? defer() : undefined) });
    id = createStorageSlotDriver({ name: "slot", key: `sa_idle_${mode}`, backend: st, onBeforeFlush: mode === "onBeforeFlush" ? (_s, p) => defer(p) : null });
    const op = mode === "removeItem" ? id.clear() : mode === "getItem" ? id.load() : (id.write(Uint8Array.of(3)), id.flush());
    await settle(); assert.equal(idleDone, false);
    release(); await op; await idleWait;
    assert.equal(idleDone, true); assert.equal(id.phase, mode === "removeItem" ? "disposed" : "idle");
  }

  // dirtyGen u32 wrap (0xFFFFFFFF -> 1) clears isDirty cleanly.
  const wrapStore = makeStore(), wasm = singleSlotWasm();
  let acked = 0;
  wasm.write(Uint8Array.of(1, 2, 3, 4)); wasm.st.dirty = 0xffffffff;
  wasm.storage_ack_flush = (g) => { acked = g >>> 0; };
  const wd = wasmDriver("sa_u32", wrapStore, wasm);
  assert.equal(wd.flush(), true); assert.equal(acked, 0xffffffff); assert.equal(wd.isDirty, false);
  wasm.write(Uint8Array.of(5, 6, 7, 8)); wasm.st.dirty = 1;
  assert.equal(wd.isDirty, true); assert.equal(wd.flush(), true); assert.equal(acked, 1); assert.equal(wd.isDirty, false);
  assert.deepEqual(wrapStore.items.get("sa_u32"), Uint8Array.of(5, 6, 7, 8));
});

check("synchronous pagehide fast path and retry isolation", async () => {
  // Zero-microtask synchronous pagehide write, ack, and idle return.
  const phStore = memoryBackend({ binary: false }), phWasm = singleSlotWasm();
  const phHost = await startHost(phWasm, { storage: { key: "sa_pagehide", backend: phStore, flushIntervalMs: 60000 } });
  try {
    phWasm.write(Uint8Array.of(10, 20, 30)); win.fire("pagehide");
    assert.equal(phHost.storage.phase, "idle"); assert.equal(phHost.storage.isDirty, false);
    assert.equal(phWasm.st.flushed, phWasm.st.dirty); assert.equal(phStore.setCalls.length, 1);
    assert.equal(atob(phStore.items.get("sa_pagehide")).length, 3);
  } finally { phHost.destroy(); }

  // Retry backoff escalates; direct clear() bumps resetGen to drop stale timer and reset backoff.
  let failWrites = true;
  const retryStore = makeStore({ setItem(k, b) { if (failWrites) throw new Error("quota"); this.items.set(k, b.slice()); } }), retryErrs = [];
  await withSlotHost({ key: "sa_retry", backend: retryStore, retryMs: 200 }, { onError: (e) => retryErrs.push(e.message) }, async (host) => {
    const slot = host.getStorageSlot("slot");
    slot.write(Uint8Array.of(1)); assert.equal(host.flushStorageSlot("slot", true), false);
    assert.deepEqual(runTimers(), [200]); retryErrs.length = 0;
    const genBefore = slot.resetGen; slot.clear();
    assert.ok(slot.resetGen > genBefore); assert.deepEqual(runTimers(), [400]); assert.equal(retryErrs.length, 0);
    slot.write(Uint8Array.of(2)); assert.equal(host.flushStorageSlot("slot", true), false);
    failWrites = false; assert.deepEqual(runTimers(), [200]);
    assert.deepEqual(retryStore.items.get("sa_retry"), Uint8Array.of(2));
  });

  // flushSeq & resetGen isolation across stale async success/failure callbacks and reentrant onError.
  let resolveFirst = null, calls = 0, onErrorAction = null;
  const seqStore = makeStore({
    setItem(k, b) {
      calls++;
      if (calls === 1) return new Promise((r) => { resolveFirst = () => { this.items.set(k, b.slice()); r(); }; });
      if (calls === 2 || calls === 6 || calls === 7) throw new Error(`sync-fail-${calls}`);
      if (calls === 4) return Promise.reject(new Error("async-fail-4"));
      this.items.set(k, b.slice());
    },
  });
  await withSlotHost(
    { key: "sa_seq", backend: seqStore, retryMs: 300, flushIntervalMs: 1000 },
    { onError() { if (onErrorAction) { const fn = onErrorAction; onErrorAction = null; fn(); } } },
    async (host) => {
      host.writeStorageSlot("slot", Uint8Array.of(1));
      const p1 = host.flushStorageSlot("slot", true);
      resolveFirst(); await Promise.resolve();
      host.writeStorageSlot("slot", Uint8Array.of(2)); assert.equal(host.flushStorageSlot("slot", true), false);
      assert.equal(await p1, true); await settle();
      assert.equal(timers.size, 1); assert.deepEqual(runTimers(), [300]);
      assert.deepEqual(seqStore.items.get("sa_seq"), Uint8Array.of(2));

      host.writeStorageSlot("slot", Uint8Array.of(4));
      onErrorAction = () => { assert.equal(host.flushStorageSlot("slot", true), true); host.writeStorageSlot("slot", Uint8Array.of(9)); };
      assert.equal(await host.flushStorageSlot("slot", true), false);
      assert.equal(timers.size, 0); assert.deepEqual(seqStore.items.get("sa_seq"), Uint8Array.of(4));

      onErrorAction = () => { host.clearStorageSlot("slot"); host.writeStorageSlot("slot", Uint8Array.of(9, 8)); host.flushStorageSlot("slot", true); };
      assert.equal(host.flushStorageSlot("slot", true), false);
      assert.equal(timers.size, 1); assert.deepEqual(runTimers(), [300]);
      assert.deepEqual(seqStore.items.get("sa_seq"), Uint8Array.of(9, 8));
    },
  );

  // Vetoed forced flush & throwing onError clear dead retry timer; transient isDirty throw still schedules retry.
  let failCount = 1, veto = false, throwOnError = false, throwDirty = false, triggerDirtyThrow = false;
  const exp = multiSlotWasm(1), origDirty = exp.storage_slot_dirty_gen;
  exp.storage_slot_dirty_gen = (idx) => { if (throwDirty) { throwDirty = false; throw new Error("transient-dirty"); } return origDirty(idx); };
  const vetoStore = makeStore({ setItem(k, b) { if (failCount > 0) { failCount--; throw new Error("fail"); } this.items.set(k, b.slice()); } });
  await withSlotHost(
    { key: "sa_veto", backend: vetoStore, retryMs: 60000, flushIntervalMs: 0, slotIndex: 0, onBeforeFlush: (_s, b) => (veto ? Promise.resolve(null) : b) },
    { wasm: exp, onError() { if (triggerDirtyThrow) { triggerDirtyThrow = false; throwDirty = true; } if (throwOnError) throw new Error("onError-boom"); } },
    async (host) => {
      host.writeStorageSlot("slot", Uint8Array.of(7)); assert.equal(host.flushStorageSlot("slot", true), false);
      veto = true; const vetoed = host.flushStorageSlot("slot", true);
      assert.equal(timers.size, 0); assert.equal(await vetoed, false);

      veto = false; failCount = 2; assert.equal(host.flushStorageSlot("slot", true), false);
      throwOnError = true; assert.throws(() => host.flushStorageSlot("slot", true), /onError-boom/);
      assert.equal(timers.size, 0); throwOnError = false;
      assert.equal(host.flushStorageSlot("slot", false), true);
      assert.deepEqual(vetoStore.items.get("sa_veto"), Uint8Array.of(7));

      host.writeStorageSlot("slot", Uint8Array.of(19)); failCount = 1; triggerDirtyThrow = true;
      assert.equal(host.flushStorageSlot("slot", true), false);
      assert.deepEqual(runTimers(), [60000]);
      assert.deepEqual(vetoStore.items.get("sa_veto"), Uint8Array.of(19));
    },
  );
});

check("load, clear, and write ordering, loadFailed recovery, and fresh Wasm follow-up read", async () => {
  // Intervening writes during async load() and async clear() are preserved and remain dirty.
  let resolveGet = null, resolveRemove = null;
  const raceStore = makeStore({ getItem: () => new Promise((r) => { resolveGet = r; }), removeItem: (k) => new Promise((r) => { resolveRemove = () => { raceStore.items.delete(k); r(); }; }) });
  raceStore.items.set("sa_race", Uint8Array.of(99));
  const raceD = createStorageSlotDriver({ name: "slot", key: "sa_race", backend: raceStore });
  const loading = raceD.load(); raceD.write(Uint8Array.of(42)); resolveGet(Uint8Array.of(99));
  assert.equal(await loading, 0); assert.equal(raceD.flush(), true); assert.deepEqual(raceStore.items.get("sa_race"), Uint8Array.of(42));
  const clearing = raceD.clear(); raceD.write(Uint8Array.of(77)); resolveRemove();
  await clearing; assert.equal(raceD.flush(), true); assert.deepEqual(raceStore.items.get("sa_race"), Uint8Array.of(77));

  // Reentrant writes inside storage_prepare_load() and storage_finish_load() during load()/clear() stay dirty.
  for (const hook of ["prepare", "finish"]) {
    const mem = new WebAssembly.Memory({ initial: 1 });
    let len = 0, dirty = 0, finishCalls = 0, d = null, mode = "load", failGet = false;
    const exp = {
      memory: mem, storage_ptr: () => 256, storage_len: () => len, storage_dirty_gen: () => dirty, storage_ack_flush() {},
      storage_prepare_load(n) { if (hook === "prepare" && (mode === "load" || (mode === "clear" && n === 0))) { const m = mode; mode = "none"; d.write(Uint8Array.of(m === "load" ? 42 : 55)); } return 256; },
      storage_finish_load(n) { finishCalls++; len = n; if (hook === "finish" && mode !== "none") { const m = mode; mode = "none"; d.write(Uint8Array.of(m === "load" ? 42 : 55)); } return 1; },
      storage_write(n) { len = n; dirty++; return 1; },
    };
    const st = makeStore({ getItem(k) { if (failGet) { failGet = false; throw new Error("get-boom"); } return this.items.get(k) ?? null; } });
    st.items.set(`sa_r_${hook}`, Uint8Array.of(17));
    d = wasmDriver(`sa_r_${hook}`, st, exp);
    assert.equal(d.load(), hook === "prepare" ? 0 : 1);
    if (hook === "prepare") assert.equal(finishCalls, 0);
    assert.equal(d.flush(), true); assert.deepEqual(st.items.get(`sa_r_${hook}`), Uint8Array.of(42));
    failGet = true; assert.throws(() => d.load(), /get-boom/);
    const genBefore = d.resetGen; mode = "clear"; d.clear();
    assert.equal(d.resetGen, genBefore + 1); assert.equal(d.flush(), true);
    assert.deepEqual(st.items.get(`sa_r_${hook}`), Uint8Array.of(55));
  }

  // loadFailed blocks flushing (getItem reject or initial dirtyGen throw); finishClear defers reset until put() succeeds.
  let failGet = true, throwDirty = false, failFinish = false;
  const lfStore = makeStore({ getItem(k) { return failGet ? Promise.reject(new Error("idb-corrupt")) : (this.items.get(k) ?? null); } });
  lfStore.items.set("sa_lf", Uint8Array.of(5, 6));
  const lfWasm = singleSlotWasm(), origDirty = lfWasm.storage_dirty_gen, origFinish = lfWasm.storage_finish_load;
  lfWasm.storage_dirty_gen = () => { if (throwDirty) { throwDirty = false; throw new Error("dirty-boom"); } return origDirty(); };
  lfWasm.storage_finish_load = (n) => (failFinish ? 0 : origFinish(n));
  const lfD = wasmDriver("sa_lf", lfStore, lfWasm);
  await assert.rejects(lfD.load(), /idb-corrupt/);
  lfD.write(Uint8Array.of(1)); assert.equal(lfD.isDirty, false); assert.equal(lfD.flush(), false);
  failFinish = true; const resetBefore = lfD.resetGen;
  assert.throws(() => lfD.clear(), /did not finish loading/);
  assert.equal(lfD.resetGen, resetBefore); assert.equal(lfD.flush(), false);
  failFinish = false; lfD.clear(); assert.equal(lfD.resetGen, resetBefore + 1);
  lfD.write(Uint8Array.of(2)); assert.equal(lfD.flush(), true);
  failGet = false; throwDirty = true; assert.throws(() => lfD.load(), /dirty-boom/);
  lfD.write(Uint8Array.of(3)); assert.equal(lfD.flush(), false);
  assert.equal(lfD.load(), 1); lfD.write(Uint8Array.of(4)); assert.equal(lfD.flush(), true);
  assert.deepEqual(lfStore.items.get("sa_lf"), Uint8Array.of(4));

  // Direct Wasm write (gen 3) after busy flush observed gen 2 reads fresh gen 3 and acknowledges without extra writes.
  const dwExp = multiSlotWasm(1);
  let resolveW1 = null, writes = 0;
  const dwStore = makeStore({ setItem(k, v) { if (++writes === 1) return new Promise((r) => { resolveW1 = () => { this.items.set(k, v.slice()); r(); }; }); this.items.set(k, v.slice()); } });
  const dwD = wasmDriver("sa_dw", dwStore, dwExp, 0);
  dwExp.writeSlot(0, Uint8Array.of(1)); const dwP = dwD.flush();
  dwExp.writeSlot(0, Uint8Array.of(2)); assert.equal(dwD.flush(), false);
  dwExp.writeSlot(0, Uint8Array.of(3)); resolveW1();
  assert.equal(await dwP, true); assert.deepEqual(dwStore.items.get("sa_dw"), Uint8Array.of(3));
  assert.equal(dwD.isDirty, false); assert.equal(writes, 2);
});

check("disposal guards, flush drain fallback, error isolation, and pure dirtyGen contract", async () => {
  // destroy() during startup load (prepare_load or storage_slot_count) skips late Wasm exports and slot registration.
  for (const mode of ["single", "indexed", "count"]) {
    const after = [];
    let destroyed = false, host = null;
    const st = makeStore(); st.items.set("sa_prep", Uint8Array.of(1, 2, 3, 4));
    const wasm = mode === "single" ? singleSlotWasm() : multiSlotWasm(2);
    const pfx = mode === "single" ? "storage_" : "storage_slot_";
    if (mode === "count") {
      wasm.storage_slot_count = () => { host.destroy(); destroyed = true; return 2; };
    } else {
      const orig = wasm[`${pfx}prepare_load`];
      wasm[`${pfx}prepare_load`] = (...a) => { const p = orig(...a); host.destroy(); destroyed = true; return p; };
    }
    wasm[`${pfx}finish_load`] = () => { if (destroyed) after.push("finish"); return 1; };
    wasm[`${pfx}dirty_gen`] = () => { if (destroyed) after.push("dirty"); return 0; };
    const origInst = WebAssembly.instantiate;
    WebAssembly.instantiate = async () => ({ instance: { exports: wasm } });
    try {
      host = new BloodyWebHost({
        canvas: new FakeElement("canvas"), wasm: EMPTY_WASM, gpu: false,
        ...(mode === "single" ? { storage: { key: "sa_prep", backend: st } } : { storageSlots: { s0: { key: "sa_prep", backend: st } } }),
      });
      await assert.rejects(host.start(), /destroyed while starting/);
      assert.deepEqual(after, []);
      if (mode === "count") assert.equal(host.storageSlots.size, 0);
    } finally { WebAssembly.instantiate = origInst; }
  }

  // dispose() during async clear() transitions immediately, keeps whenIdle() waiting, and skips late Wasm calls.
  let resolveRm = null, disposed = false, idleDone = false;
  const afterRm = [];
  const rmWasm = singleSlotWasm();
  rmWasm.storage_prepare_load = () => { if (disposed) afterRm.push("prep"); return 1024; };
  rmWasm.storage_finish_load = () => { if (disposed) afterRm.push("finish"); return 1; };
  const rmD = wasmDriver("sa_rm", makeStore({ removeItem: () => new Promise((r) => { resolveRm = r; }) }), rmWasm);
  const clearing = rmD.clear();
  const idleWait = rmD.whenIdle().then(() => { idleDone = true; });
  rmD.dispose(); disposed = true;
  assert.equal(rmD.phase, "disposed");
  await settle();
  assert.equal(idleDone, false);
  resolveRm();
  await clearing; await idleWait;
  assert.equal(idleDone, true);
  assert.deepEqual(afterRm, []);

  // Adapter isDisposed guards skip memory copy and remaining exports on reentrant write()/read() disposal.
  for (const indexed of [false, true]) {
    const pfx = indexed ? "storage_slot_" : "storage_";
    const slotIdx = indexed ? 0 : undefined;
    let d = null, ptr = 0, called = false;
    const wasm = indexed ? multiSlotWasm(2) : singleSlotWasm();
    const orig = wasm[`${pfx}prepare_load`];
    wasm[`${pfx}prepare_load`] = (...a) => { ptr = orig(...a); new Uint8Array(wasm.memory.buffer, ptr, 4).fill(0xaa); d.dispose(); return ptr; };
    wasm[`${pfx}write`] = () => { called = true; return 1; };
    d = wasmDriver(`sa_w_${indexed}`, makeStore(), wasm, slotIdx);
    assert.equal(d.write(Uint8Array.of(1, 2, 3, 4)), 0);
    assert.deepEqual(new Uint8Array(wasm.memory.buffer, ptr, 4), Uint8Array.of(0xaa, 0xaa, 0xaa, 0xaa));
    assert.equal(called, false);

    const wasmR = indexed ? multiSlotWasm(2) : singleSlotWasm();
    let lenCalled = false, dR = null;
    wasmR[`${pfx}ptr`] = () => { dR.dispose(); return 1024; };
    wasmR[`${pfx}len`] = () => { lenCalled = true; return 4; };
    dR = wasmDriver(`sa_r_${indexed}`, makeStore(), wasmR, slotIdx);
    assert.equal(dR.read().length, 0);
    assert.equal(lenCalled, false);
  }

  // destroy() during active flush drains active + 1 follow-up, including fallbackGen when dirtyGen throws on disposal.
  for (const throwMode of ["none", "destroy-busy", "followup-dispose"]) {
    const exp = multiSlotWasm(1);
    const orig = exp.storage_slot_dirty_gen;
    let throwOnce = false, throwAlways = false, resolveFirst = null, wCalls = 0;
    exp.storage_slot_dirty_gen = (idx) => {
      if (throwOnce) { throwOnce = false; throw new Error("destroy-dirty-boom"); }
      if (throwAlways) throw new Error("followup-dirty-boom");
      return orig(idx);
    };
    const st = makeStore({
      setItem(k, v) {
        if (++wCalls === 1) return new Promise((r) => { resolveFirst = () => { this.items.set(k, v.slice()); r(); }; });
        this.items.set(k, v.slice());
      },
    });
    const errors = [];
    const host = await startHost(exp, { storageSlots: { save: { key: `sa_dr_${throwMode}`, backend: st, slotIndex: 0 } }, onError: (e) => errors.push(e.message) });
    const slot = host.getStorageSlot("save");
    host.writeStorageSlot("save", Uint8Array.of(1));
    const p1 = host.flushStorageSlot("save", true);
    host.writeStorageSlot("save", Uint8Array.of(2));
    if (throwMode === "followup-dispose") assert.equal(slot.flush(), false);
    if (throwMode === "destroy-busy") throwOnce = true;
    host.destroy();
    if (throwMode === "followup-dispose") throwAlways = true;
    assert.equal(slot.phase, "flushing");
    resolveFirst();
    assert.equal(await p1, true);
    await slot.whenIdle();
    assert.equal(slot.phase, "disposed");
    assert.deepEqual(st.items.get(`sa_dr_${throwMode}`), Uint8Array.of(2));
    if (throwMode === "destroy-busy") assert.deepEqual(errors, ["destroy-dirty-boom"]);
  }

  // Multi-slot error isolation in flushAllStorage()/destroy() and late audio unlock rejection after destroy().
  const storeB = makeStore();
  const storeA = makeStore({ setItem() { throw new Error("slot-a-boom"); } });
  let rejectUnlock = null;
  const isoHost = await startHost(baseWasmExports(), {
    storageSlots: { a: { key: "k_a", backend: storeA }, b: { key: "k_b", backend: storeB } },
    audio: { unlock: () => new Promise((_, rej) => { rejectUnlock = rej; }), drainEndedVoices: () => [], drainEvents() {} },
    onError(err) { throw err; },
  });
  win.fire("pointerdown");
  isoHost.writeStorageSlot("a", Uint8Array.of(1));
  isoHost.writeStorageSlot("b", Uint8Array.of(2));
  assert.throws(() => isoHost.flushAllStorage(true), /slot-a-boom/);
  assert.deepEqual(storeB.items.get("k_b"), Uint8Array.of(2));
  isoHost.writeStorageSlot("b", Uint8Array.of(3));
  assert.throws(() => isoHost.destroy(), /slot-a-boom/);
  assert.deepEqual(storeB.items.get("k_b"), Uint8Array.of(3));
  rejectUnlock(new Error("late-audio-reject"));
  await settle();

  // Pure dirtyGen contract: reentrant calls inside dirtyGen (including inside put() and post-dispose) throw; dispose() works.
  const pureExp = multiSlotWasm(1);
  const origDirty = pureExp.storage_slot_dirty_gen, origPrep = pureExp.storage_slot_prepare_load;
  let pureD = null, probe = null, checkPut = false, putErr = null;
  pureExp.storage_slot_prepare_load = (i, l) => { checkPut = true; return origPrep(i, l); };
  pureExp.storage_slot_dirty_gen = (idx) => {
    if (checkPut) { checkPut = false; try { pureD.write(Uint8Array.of(99)); } catch (e) { putErr = e; } }
    if (probe) { const fn = probe; probe = null; fn(); }
    return origDirty(idx);
  };
  pureD = wasmDriver("sa_pure", makeStore(), pureExp, 0);
  pureD.write(Uint8Array.of(5));
  const asyncErrs = [];
  const probeAsync = () => { pureD.load().catch((e) => asyncErrs.push(e.message)); pureD.clear().catch((e) => asyncErrs.push(e.message)); };
  probe = () => {
    for (const fn of [() => pureD.write(Uint8Array.of(6)), () => pureD.flush(), () => pureD.dirtyGen, () => pureD.isDirty]) {
      assert.throws(fn, /reentrant call inside dirtyGen/);
    }
    probeAsync();
  };
  assert.equal(pureD.flush(), true);
  await settle();
  assert.equal(asyncErrs.length, 2);
  assert.ok(asyncErrs.every((m) => /reentrant call inside dirtyGen/.test(m)));
  assert.equal(await pureD.load(), 1);
  assert.match(putErr?.message || "", /reentrant call inside dirtyGen/);

  asyncErrs.length = 0;
  probe = () => {
    pureD.dispose();
    assert.throws(() => pureD.dirtyGen, /reentrant call inside dirtyGen/);
    assert.throws(() => pureD.isDirty, /reentrant call inside dirtyGen/);
    probeAsync();
  };
  assert.equal(pureD.isDirty, false);
  await settle();
  assert.equal(asyncErrs.length, 2);
  assert.ok(asyncErrs.every((m) => /reentrant call inside dirtyGen/.test(m)));
  assert.equal(pureD.phase, "disposed");
});

let failed = 0;
for (const [name, fn] of checks) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${checks.length} web storage checks failed.`);
  process.exit(1);
}
console.log(`\nALL ${checks.length} WEB STORAGE CHECKS PASSED.`);
