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
