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
  constructor(tag, attrs = {}, parent = null) {
    super();
    Object.assign(this, { tag, attrs, parent, width: 0, height: 0, captured: [] });
  }
  matches(selector) {
    return selector.split(",").map((s) => s.trim()).some((s) => {
      const attr = /^\[([\w-]+)="(.*)"\]$/.exec(s);
      if (attr) return this.attrs[attr[1]] === attr[2];
      if (s.startsWith(".")) return (this.attrs.class || "").split(" ").includes(s.slice(1));
      return this.tag === s;
    });
  }
  closest(selector) {
    for (let el = this; el; el = el.parent) if (el.matches(selector)) return el;
    return null;
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 180 }; }
  setPointerCapture(id) { this.captured.push(id); }
}

let clock = 1000;
let frames = new Map();
let nextFrameId = 1;
let timers = new Map();
let nextTimerId = 1;

const body = new FakeElement("body");
const win = Object.assign(new FakeTarget(), { devicePixelRatio: 2 });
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

function setHidden(hidden) {
  doc.hidden = hidden;
  doc.fire("visibilitychange");
}

const { attachWebInput, clampFrameDt } = await import("./bloody_webinput.js");
const {
  BloodyWebHost,
  REQUIRED_WASM_EXPORTS,
  createBloodyWebHost,
  createIndexedDbStorage,
  createStorageDriver,
} = await import("./bloody_webhost.js");
const { AUDIO_OP, BloodyWebAudio, CLIP_READINESS } = await import("./bloody_webaudio.js");
const { BloodyWebAssets } = await import("./bloody_webassets.js");

const wasmSmokePath = process.argv[2] ?? path.resolve(import.meta.dirname, "../../../target/wasm/wasm_smoke.wasm");

function fakeWasm({ maxBytes = 1 << 20, ...extra } = {}) {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const st = { ptr: 1024, len: 0, dirty: 0, flushed: 0 };
  const place = (len) => {
    st.ptr = memory.grow(Math.ceil((len + 1) / 65536)) * 65536;
    st.len = len;
  };
  return {
    memory,
    st,
    write(bytes) {
      place(bytes.length);
      new Uint8Array(memory.buffer, st.ptr, st.len).set(bytes);
      st.dirty++;
    },
    read: () => new Uint8Array(memory.buffer, st.ptr, st.len).slice(),
    get isDirty() { return st.dirty !== st.flushed; },
    storage_prepare_load(len) {
      if (len > maxBytes) return 0;
      place(len);
      return st.ptr;
    },
    storage_finish_load(len) {
      if (len !== st.len) return 0;
      st.flushed = st.dirty;
      return 1;
    },
    storage_ptr: () => st.ptr,
    storage_len: () => st.len,
    storage_dirty_gen: () => st.dirty,
    storage_ack_flush(gen) { if (gen <= st.dirty && gen > st.flushed) st.flushed = gen; },
    ...extra,
  };
}

function memoryStorage() {
  const items = new Map();
  return {
    items,
    failures: 0,
    getItem(key) { return items.has(key) ? items.get(key) : null; },
    setItem(key, value) {
      if (this.failures > 0) { this.failures--; throw new Error("QuotaExceededError"); }
      items.set(key, value);
    },
    removeItem(key) { items.delete(key); },
  };
}

function deferredStorage() {
  const writes = [];
  const items = new Map();
  return {
    binary: true,
    writes,
    items,
    getItem: async (key) => items.get(key) ?? null,
    setItem: (key, bytes) => new Promise((resolve, reject) => {
      writes.push({ bytes, resolve: () => { items.set(key, bytes); resolve(); }, reject });
    }),
    removeItem: async (key) => { items.delete(key); },
  };
}

function pattern(n, seed = 7) {
  return Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251);
}

const checks = [];
function check(name, fn) { checks.push([name, fn]); }

check("keys typed into DOM controls never reach the game", () => {
  const canvas = new FakeElement("canvas");
  const overlay = new FakeElement("div", { class: "hud" }, body);
  const input = attachWebInput(canvas, { overlaySelector: ".hud" });
  const owners = [
    new FakeElement("input"), new FakeElement("textarea"), new FakeElement("select"),
    new FakeElement("div", { contenteditable: "" }), new FakeElement("span", {}, new FakeElement("div", { contenteditable: "true" })),
    new FakeElement("span", {}, overlay),
  ];
  for (const target of owners) {
    for (const code of ["Space", "ArrowUp", "KeyW"]) {
      assert.equal(win.fire("keydown", { code, target }).defaultPrevented, false);
      doc.activeElement = target;
      assert.equal(win.fire("keydown", { code, target: body }).defaultPrevented, false, "activeElement is checked too");
      doc.activeElement = body;
    }
  }
  assert.equal(input.keysDown.size, 0);
  assert.ok(input.getHidWords().every((w) => w === 0));

  for (const code of ["Space", "ArrowLeft"]) {
    assert.equal(win.fire("keydown", { code, target: body }).defaultPrevented, true);
  }
  assert.equal(win.fire("keydown", { code: "KeyW", target: body }).defaultPrevented, false);
  assert.equal(input.keysDown.size, 3);
  win.fire("keyup", { code: "KeyW", target: owners[0] });
  assert.ok(!input.keysDown.has("KeyW"));
  input.detach();
});

check("a focused button keeps Space and Enter but not movement keys", () => {
  const input = attachWebInput(new FakeElement("canvas"));
  const target = new FakeElement("span", {}, new FakeElement("button"));
  for (const code of ["Space", "Enter", "ArrowUp", "KeyW"]) {
    assert.equal(win.fire("keydown", { code, target }).defaultPrevented, false);
  }
  assert.deepEqual([...input.keysDown], ["ArrowUp", "KeyW"]);
  input.detach();
});

check("pointer, wheel, and touch events on DOM controls are not captured", () => {
  const canvas = new FakeElement("canvas");
  const input = attachWebInput(canvas, { overlaySelector: ".hud" });
  for (const target of [new FakeElement("button", {}, canvas), new FakeElement("i", {}, new FakeElement("div", { class: "hud" }))]) {
    canvas.fire("pointerdown", { target, button: 0, pointerId: 1, clientX: 5, clientY: 5 });
    canvas.fire("pointermove", { target, clientX: 6, clientY: 6, movementX: 1, movementY: 1 });
    assert.equal(canvas.fire("wheel", { target, deltaY: 3 }).defaultPrevented, false);
    assert.equal(canvas.fire("contextmenu", { target }).defaultPrevented, false);
    const touch = { target, changedTouches: [{ identifier: 0, clientX: 1, clientY: 1 }] };
    assert.equal(canvas.fire("touchstart", touch).defaultPrevented, false);
  }
  assert.deepEqual(canvas.captured, []);
  assert.deepEqual(input.getPointer(), { x: 0, y: 0, dx: 0, dy: 0, buttons: 0, wheel: 0, wheelX: 0, scrollUnit: 0 });
  assert.equal(input.getTouches().length, 0);

  doc.activeElement = new FakeElement("button");
  canvas.fire("pointerdown", { button: 0, pointerId: 2, clientX: 9, clientY: 8 });
  doc.activeElement = body;
  assert.deepEqual(canvas.captured, [2]);
  assert.equal(input.getPointer().buttons, 1);
  canvas.fire("pointerup", { target: new FakeElement("button"), button: 0, clientX: 9, clientY: 8 });
  assert.equal(input.getPointer().buttons, 0);
  input.detach();
  assert.equal(win.listenerCount + doc.listenerCount + canvas.listenerCount, 0);
});

check("a 64 KiB save round-trips through localStorage strings", () => {
  const store = memoryStorage();
  const save = pattern(65536);
  const a = fakeWasm();
  const writer = createStorageDriver(a, "slot", store);
  assert.equal(writer.flush(), false, "nothing to flush before the first write");
  a.write(save);
  assert.equal(writer.flush(), true);
  assert.equal(a.isDirty, false);
  assert.equal(writer.flush(), false);

  const b = fakeWasm();
  const reader = createStorageDriver(b, "slot", store);
  assert.equal(reader.load(), 65536);
  assert.deepEqual(b.read(), save);
  assert.equal(b.isDirty, false);
  assert.equal(reader.flush(), false);
  reader.clear();
  assert.equal(store.items.size, 0);
  assert.equal(b.st.len, 0);
  assert.equal(createStorageDriver(b, "slot", store).load(), 0);
});

check("a rejected load throws and protects the stored save", () => {
  const store = memoryStorage();
  store.setItem("slot", btoa("x".repeat(5000)));
  const wasm = fakeWasm({ maxBytes: 4096 });
  const driver = createStorageDriver(wasm, "slot", store);
  assert.throws(() => driver.load(), /rejected the 5000-byte save "slot"/);
  assert.equal(wasm.st.len, 0, "nothing is truncated into Wasm");
  wasm.write(pattern(10));
  assert.equal(driver.flush(), false);
  assert.equal(atob(store.getItem("slot")).length, 5000);
  driver.clear();
  wasm.write(pattern(10));
  assert.equal(driver.flush(), true);
  assert.throws(() => createStorageDriver({ memory: wasm.memory }), /does not export "storage_prepare_load"/);
});

check("a failed setItem is not acknowledged and the retry succeeds", () => {
  const store = memoryStorage();
  store.failures = 1;
  const wasm = fakeWasm();
  const driver = createStorageDriver(wasm, "slot", store);
  wasm.write(pattern(9000));
  assert.throws(() => driver.flush(), /QuotaExceededError/);
  assert.equal(wasm.isDirty, true);
  assert.equal(driver.flush(), true);
  assert.equal(wasm.isDirty, false);
  assert.equal(atob(store.getItem("slot")).length, 9000);
});

check("async flushes keep newer writes dirty and never reorder", async () => {
  const store = deferredStorage();
  const wasm = fakeWasm();
  const driver = createStorageDriver(wasm, "slot", store);
  wasm.write(pattern(10, 1));
  const first = driver.flush();
  assert.equal(driver.flush(), first, "the same generation is written once");
  wasm.write(pattern(20, 2));
  const second = driver.flush();
  wasm.write(pattern(30, 3));
  assert.equal(driver.flush(), second, "one queued flush covers later writes");
  await settle();
  assert.equal(store.writes.length, 1, "the second write waits for the first");

  store.writes[0].resolve();
  assert.equal(await first, true);
  assert.equal(wasm.st.flushed, 1);
  assert.equal(wasm.isDirty, true, "the first ack leaves the newer write dirty");
  await settle();
  store.writes[1].reject(new Error("aborted"));
  await assert.rejects(second, /aborted/);
  assert.equal(wasm.isDirty, true);

  await settle();
  const retry = driver.flush();
  await settle();
  store.writes[2].resolve();
  assert.equal(await retry, true);
  assert.equal(wasm.isDirty, false);
  assert.deepEqual(store.items.get("slot"), pattern(30, 3));
  wasm.storage_ack_flush(1);
  assert.equal(wasm.st.flushed, 3, "a late ack for an old generation is ignored");

  const other = fakeWasm();
  assert.equal(await createStorageDriver(other, "slot", store).load(), 30);
  assert.deepEqual(other.read(), pattern(30, 3));
  const small = fakeWasm({ maxBytes: 8 });
  await assert.rejects(createStorageDriver(small, "slot", store).load(), /rejected the 30-byte save/);
});

check("the IndexedDB backend resolves on transaction completion and reopens after a failed open", async () => {
  const items = new Map();
  let opens = 0;
  let abortNext = false;
  const later = (fn) => queueMicrotask(fn);
  const idb = {
    open() {
      const req = {};
      later(() => {
        if (++opens === 1) { req.error = new Error("open blocked"); req.onerror(); return; }
        req.result = {
          createObjectStore() {},
          close() {},
          transaction() {
            const tx = { error: null };
            const abort = abortNext;
            abortNext = false;
            tx.objectStore = () => ({
              get: (key) => ({ result: items.get(key) }),
              put: (value, key) => { if (!abort) items.set(key, value); return {}; },
              delete: (key) => { items.delete(key); return {}; },
            });
            later(() => {
              if (abort) { tx.error = new Error("quota"); tx.onabort(); } else tx.oncomplete();
            });
            return tx;
          },
        };
        req.onupgradeneeded();
        req.onsuccess();
      });
      return req;
    },
  };
  const wasm = fakeWasm();
  const driver = createStorageDriver(wasm, "slot", createIndexedDbStorage({ idb }));
  wasm.write(pattern(70000));
  await assert.rejects(driver.flush(), /open blocked/);
  await settle();
  abortNext = true;
  await assert.rejects(driver.flush(), /quota/);
  assert.equal(wasm.isDirty, true);
  await settle();
  assert.equal(await driver.flush(), true);
  assert.equal(opens, 2);
  assert.deepEqual(items.get("slot"), pattern(70000));
  await settle();
  await driver.clear();
  assert.equal(items.size, 0);
});

check("frame deltas are clamped", () => {
  assert.deepEqual(
    [
      clampFrameDt(0.016),
      clampFrameDt(5),
      clampFrameDt(-1),
      clampFrameDt(NaN),
      clampFrameDt(1, 0.25),
      clampFrameDt(1, 0),
      clampFrameDt(5, Infinity),
      clampFrameDt(1, NaN),
      clampFrameDt(1, -0.5),
    ],
    [0.016, 0.1, 0, 0, 0.25, 0, 5, 0.1, 0.1],
  );
});

const EMPTY_WASM = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);

async function startHost(exports, options) {
  const original = WebAssembly.instantiate;
  WebAssembly.instantiate = async () => ({ instance: { exports } });
  try {
    return await createBloodyWebHost({ canvas: new FakeElement("canvas"), wasm: EMPTY_WASM, ...options });
  } finally {
    WebAssembly.instantiate = original;
  }
}

function hostWasm(log, extra = {}) {
  const requiredStubs = Object.fromEntries(REQUIRED_WASM_EXPORTS.map((name) => [name, () => 0]));
  return fakeWasm({
    ...requiredStubs,
    bloody_wasm_pointer_lock_take_request: () => -1,
    init() { log.push("init"); },
    step_frame(dt) { log.push(["step", Math.round(dt * 1000)]); },
    bloody_wasm_canvas_set(w, h, dpr) { log.push(["canvas", w, h, dpr]); },
    bloody_wasm_audio_push_ended_voice(id) { log.push(["ended", id]); },
    audio_event_ptr: () => 64,
    audio_event_len: () => 8,
    ...extra,
  });
}

check("the host runs load, init, post-init drain, ended voices, step, audio events, and flush in order", async () => {
  const log = [];
  const store = memoryStorage();
  store.setItem("slot", btoa("saved"));
  const wasm = hostWasm(log, { init() { log.push(["init", wasm.st.len]); } });
  let ended = [11, 12];
  let unlockFailures = 1;
  const audio = {
    async unlock() { log.push("unlock"); if (unlockFailures-- > 0) throw new Error("not allowed"); },
    drainEndedVoices() { const out = ended; ended = []; return out; },
    drainEvents(memory, ptr, len) { assert.equal(memory, wasm.memory); log.push(["events", ptr, len]); },
  };
  const assets = {
    async preloadManifest(paths) { return new Map(paths.map((p) => [p, pattern(3)])); },
  };
  const errors = [];
  const canvas = new FakeElement("canvas");
  const host = await startHost(wasm, {
    canvas, audio, assets, preload: ["a.bin"], input: { overlaySelector: ".hud" },
    storage: { key: "slot", backend: store }, pauseOnBlur: true,
    onFrame: (h, dt) => log.push(["frame", h.dpr]),
    onPause: (reason) => log.push(["pause", reason]),
    onResume: (reason) => log.push(["resume", reason]),
    onError: (err, phase) => errors.push(phase),
  });
  assert.deepEqual(log.splice(0), [["canvas", 640, 360, 2], ["init", 5], ["events", 64, 8]]);
  assert.equal(host.preloaded.get("a.bin").length, 3);

  tick();
  assert.deepEqual(log.splice(0), [["ended", 11], ["ended", 12], ["step", 0], ["events", 64, 8], ["frame", 2]]);
  tick(5000);
  assert.deepEqual(log.splice(0), [["step", 100], ["events", 64, 8], ["frame", 2]]);

  win.fire("pointerdown");
  await settle();
  win.fire("keydown", { code: "KeyA", target: body });
  await settle();
  win.fire("touchend");
  assert.deepEqual(log.splice(0), ["unlock", "unlock"]);
  assert.deepEqual(errors.splice(0), ["audio"]);

  store.failures = 2;
  wasm.write(pattern(6000));
  tick(); tick(); tick();
  assert.deepEqual(errors.splice(0), ["storage-flush"]);
  assert.deepEqual(runTimers(), [1000]);
  assert.deepEqual(errors.splice(0), ["storage-flush"]);
  assert.equal(wasm.isDirty, true);
  assert.deepEqual(runTimers(), [2000]);
  assert.equal(wasm.isDirty, false);
  assert.equal(atob(store.getItem("slot")).length, 6000);

  log.length = 0;
  wasm.write(pattern(7000));
  tick();
  assert.equal(wasm.isDirty, true, "frame flushes wait for flushIntervalMs");
  log.length = 0;
  win.fire("blur");
  setHidden(true);
  assert.equal(wasm.isDirty, false);
  assert.equal(host.running, false);
  tick();
  setHidden(false);
  assert.equal(host.running, false, "the blur reason still holds");
  win.fire("focus");
  assert.equal(host.running, true);
  assert.deepEqual(log.splice(0), [["pause", "blur"], ["resume", "blur"]]);
  tick(9000);
  assert.deepEqual(log[0], ["step", 0], "time spent paused is not simulated");

  wasm.write(pattern(10));
  win.fire("pagehide");
  assert.equal(wasm.isDirty, false);

  wasm.write(pattern(11));
  host.destroy();
  host.destroy();
  assert.equal(atob(store.getItem("slot")).length, 11);
  assert.equal(win.listenerCount + doc.listenerCount + canvas.listenerCount, 0);
  assert.equal(frames.size + timers.size, 0);
  log.length = 0;
  tick();
  assert.deepEqual(log, []);
});

check("the host flushes through an async backend and reports late failures", async () => {
  const store = deferredStorage();
  const wasm = hostWasm([]);
  const errors = [];
  const host = await startHost(wasm, { storage: { key: "slot", backend: store }, onError: (e, phase) => errors.push(phase) });
  wasm.write(pattern(5000, 1));
  tick();
  wasm.write(pattern(5001, 2));
  setHidden(true);
  store.writes[0].resolve();
  await settle();
  assert.equal(wasm.isDirty, true);
  store.writes[1].reject(new Error("aborted"));
  await settle();
  assert.deepEqual(errors, ["storage-flush"]);
  runTimers();
  await settle();
  store.writes[2].resolve();
  await settle();
  assert.equal(wasm.isDirty, false);
  assert.equal(store.items.get("slot").length, 5001);
  setHidden(false);
  host.destroy();
});

check("the host reports a rejected save, keeps running, and does not overwrite it", async () => {
  const store = memoryStorage();
  store.setItem("slot", btoa("x".repeat(5000)));
  const wasm = hostWasm([], { storage_prepare_load: () => 0 });
  const errors = [];
  const host = await startHost(wasm, { storage: { key: "slot", backend: store }, onError: (e, phase) => errors.push(phase) });
  assert.deepEqual(errors, ["storage-load"]);
  wasm.write(pattern(10));
  tick();
  host.destroy();
  assert.equal(atob(store.getItem("slot")).length, 5000);
});

check("a failing step stops the loop until resume('error')", async () => {
  let failing = true;
  const errors = [];
  const host = await startHost(hostWasm([]), {
    step() { if (failing) throw new Error("unreachable"); },
    onError: (err, phase) => errors.push([phase, err.message]),
  });
  tick(); tick();
  assert.deepEqual(errors, [["frame", "unreachable"]]);
  setHidden(true);
  setHidden(false);
  assert.equal(host.running, false);
  failing = false;
  host.resume("error");
  assert.equal(host.running, true);
  host.destroy();
});

check("streaming falls back to buffered instantiation, validates exports, and a failed start leaves no listeners", async () => {
  const canvas = new FakeElement("canvas");
  const audio = { async unlock() {} };
  const realWasmBytes = fs.readFileSync(wasmSmokePath);
  const originalStreaming = WebAssembly.instantiateStreaming;
  const originalFetch = globalThis.fetch;
  let streamed = 0;
  WebAssembly.instantiateStreaming = async () => { streamed++; throw new TypeError("Incorrect response MIME type"); };
  globalThis.fetch = async () => new Response(realWasmBytes);
  try {
    const host = await createBloodyWebHost({ canvas, wasm: "game.wasm", gpu: false, step() {} });
    assert.equal(streamed, 1);
    assert.ok(host.instance instanceof WebAssembly.Instance);
    host.destroy();
    await assert.rejects(createBloodyWebHost({ canvas, wasm: "game.wasm", gpu: false, audio }), /export "step_frame"/);
    globalThis.fetch = async () => new Response(EMPTY_WASM);
    await assert.rejects(createBloodyWebHost({ canvas, wasm: "empty.wasm", gpu: false, step() {} }), /missing required platform_wasm exports/);
    globalThis.fetch = async () => new Response("", { status: 404 });
    await assert.rejects(createBloodyWebHost({ canvas, wasm: "game.wasm", gpu: false, audio }), /HTTP 404/);
    globalThis.fetch = async () => new Response(realWasmBytes);
    const early = new BloodyWebHost({ canvas, wasm: "game.wasm", gpu: false, audio, step() {} });
    const starting = early.start();
    early.destroy();
    await assert.rejects(starting, /destroyed while starting/);
  } finally {
    WebAssembly.instantiateStreaming = originalStreaming;
    globalThis.fetch = originalFetch;
  }
  assert.equal(win.listenerCount + doc.listenerCount + canvas.listenerCount, 0);
  assert.equal(frames.size, 0);
});

check("the host integrates end-to-end with BloodyWebAudio drainEvents, ended voices, and readiness", async () => {
  const endedIds = [];
  const readinessEvents = [];
  let eventLen = 0;
  const wasm = hostWasm([], {
    step_frame() { if (eventLen === 0) eventLen = 44; },
    bloody_wasm_audio_push_ended_voice(id) { endedIds.push(id); },
    audio_set_clip_readiness(clipId, status) { readinessEvents.push([clipId, status]); },
    audio_event_ptr() { return 64; },
    audio_event_len() { const n = eventLen; eventLen = 0; return n; },
  });
  const dv = new DataView(wasm.memory.buffer, 64, 44);
  dv.setUint32(0, AUDIO_OP.PLAY_CLIP, true);
  dv.setUint32(4, 36, true);
  dv.setUint32(8, 9, true);
  dv.setFloat32(12, 1.0, true);
  dv.setFloat32(16, 0.0, true);
  dv.setFloat32(20, 1.0, true);
  dv.setUint32(24, 0, true);
  dv.setUint32(28, 0, true);
  dv.setUint32(32, 77, true);
  dv.setFloat32(36, 0.0, true);
  dv.setFloat32(40, 0.0, true);

  const param = () => ({ value: 0, setValueAtTime() {}, setTargetAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
  const node = (extra) => ({ connect() {}, disconnect() {}, gain: param(), ...extra });
  const prevAC = win.AudioContext;
  win.AudioContext = class {
    constructor() { this.state = "suspended"; this.currentTime = 0; this.destination = {}; }
    async resume() { this.state = "running"; }
    async suspend() { this.state = "suspended"; }
    createGain() { return node(); }
    createDynamicsCompressor() { return node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }); }
    createBiquadFilter() { return node({ type: "allpass", frequency: param() }); }
    createDelay() { return node({ delayTime: param() }); }
    async decodeAudioData() { return { sampleRate: 48000, numberOfChannels: 1, duration: 0.5, length: 24000 }; }
  };
  try {
    const audio = new BloodyWebAudio();
    const host = await startHost(wasm, { audio });
    await audio.decodeClipFromBytes(42, new ArrayBuffer(8));
    assert.deepEqual(readinessEvents, [[42, CLIP_READINESS.LOADING], [42, CLIP_READINESS.READY]]);
    tick();
    tick();
    assert.deepEqual(endedIds, [77]);
    host.destroy();
    assert.equal(audio.onClipReadiness, null);
  } finally {
    win.AudioContext = prevAC;
  }
});

// ---- Regressions for S8-79 (host audio isolation), S8-87..S8-95 ----

check("S8-79: host reports audio drain errors without stopping the frame loop", async () => {
  const errors = [];
  let steps = 0;
  const wasm = hostWasm([], {
    step_frame() { steps++; },
    audio_event_ptr: () => 64,
    audio_event_len: () => 8,
  });
  const audio = {
    async unlock() {},
    drainEndedVoices: () => [],
    drainEvents() { throw new TypeError("simulated audio failure"); },
  };
  const host = await startHost(wasm, { audio, onError: (e, phase) => errors.push(phase) });
  tick();
  tick();
  assert.equal(steps, 2, "frame loop must keep running after audio drain error");
  assert.equal(host.running, true);
  assert.deepEqual(errors, ["audio", "audio", "audio"]);
  host.destroy();
});

check("S8-87 & S8-88: chorded mouse buttons via pointermove and pointercancel release", () => {
  const beforeListeners = win.listenerCount + doc.listenerCount;
  const canvas = new FakeElement("canvas");
  const events = [];
  const input = attachWebInput(canvas, {
    onPointerDown: (_x, _y, b) => events.push(`down${b}`),
    onPointerUp: (_x, _y, b) => events.push(`up${b}`),
  });
  // LMB down -> chorded RMB down (pointermove buttons=3) -> LMB up (pointermove buttons=2) -> RMB up (pointerup buttons=0)
  canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 1, clientX: 10, clientY: 10 });
  canvas.fire("pointermove", { button: 2, buttons: 3, pointerId: 1, clientX: 10, clientY: 10 });
  assert.equal(input.getPointer().buttons, 3);
  canvas.fire("pointermove", { button: 0, buttons: 2, pointerId: 1, clientX: 10, clientY: 10 });
  assert.equal(input.getPointer().buttons, 2);
  canvas.fire("pointerup", { button: 2, buttons: 0, pointerId: 1, clientX: 10, clientY: 10 });
  assert.equal(input.getPointer().buttons, 0);
  assert.deepEqual(events, ["down1", "down2", "up1", "up2"]);

  // S8-88: pointercancel releases held buttons
  canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 2, clientX: 5, clientY: 5 });
  assert.equal(input.getPointer().buttons, 1);
  canvas.fire("pointercancel", { pointerId: 2, clientX: 5, clientY: 5 });
  assert.equal(input.getPointer().buttons, 0);
  input.detach();
  assert.equal(win.listenerCount + doc.listenerCount, beforeListeners);
  assert.equal(canvas.listenerCount, 0);
});

check("S8-89: touch phases queue within a frame and emit Moved while stationary", () => {
  const canvas = new FakeElement("canvas");
  const input = attachWebInput(canvas);
  const tl = [];
  const exp = { bloody_wasm_touch_set: (id, x, y, phase) => tl.push([id, phase]) };
  const sync = () => { tl.length = 0; input.syncToWasm(exp); return [...tl]; };

  // Stationary finger: Started once, then Moved on subsequent frames
  canvas.fire("touchstart", { changedTouches: [{ identifier: 0, clientX: 20, clientY: 20 }] });
  assert.deepEqual(sync(), [[1, 0]]);
  assert.deepEqual(sync(), [[1, 1]]);
  assert.deepEqual(sync(), [[1, 1]]);
  canvas.fire("touchend", { changedTouches: [{ identifier: 0, clientX: 20, clientY: 20 }] });
  assert.deepEqual(sync(), [[1, 2]]);
  assert.deepEqual(sync(), []);

  // Fast tap within one frame: frame 1 Started, frame 2 Ended, frame 3 gone
  canvas.fire("touchstart", { changedTouches: [{ identifier: 0, clientX: 30, clientY: 30 }] });
  canvas.fire("touchend", { changedTouches: [{ identifier: 0, clientX: 30, clientY: 30 }] });
  assert.deepEqual(sync(), [[1, 0]]);
  assert.deepEqual(sync(), [[1, 2]]);
  assert.deepEqual(sync(), []);

  // touchstart + touchmove in one frame: Started then Moved
  canvas.fire("touchstart", { changedTouches: [{ identifier: 0, clientX: 10, clientY: 10 }] });
  canvas.fire("touchmove", { changedTouches: [{ identifier: 0, clientX: 40, clientY: 40 }] });
  assert.deepEqual(sync(), [[1, 0]]);
  assert.deepEqual(sync(), [[1, 1]]);
  input.detach();
});

check("S8-90: click and key press between two frames reach syncToWasm", () => {
  const canvas = new FakeElement("canvas");
  const input = attachWebInput(canvas);
  const sent = { buttons: 0, pressed: 0, released: 0, hid: [], hidPressed: new Uint32Array(8), hidReleased: new Uint32Array(8) };
  const reset = () => {
    sent.buttons = 0; sent.pressed = 0; sent.released = 0;
    sent.hid = []; sent.hidPressed.fill(0); sent.hidReleased.fill(0);
  };
  const exp = {
    bloody_wasm_pointer_set: (_x, _y, b) => { sent.buttons = b; },
    bloody_wasm_pointer_set_edges: (p, r) => { sent.pressed = p; sent.released = r; },
    bloody_wasm_hid_set_u32: (i, v) => { sent.hid[i] = v; },
    bloody_wasm_hid_set_edges_u32: (i, p, r) => { sent.hidPressed[i] = p; sent.hidReleased[i] = r; },
  };
  canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 1, clientX: 10, clientY: 10 });
  canvas.fire("pointerup", { button: 0, buttons: 0, pointerId: 1, clientX: 10, clientY: 10 });
  win.fire("keydown", { code: "KeyE", target: body });
  win.fire("keyup", { code: "KeyE", target: body });

  reset();
  input.syncToWasm(exp);
  assert.equal(sent.buttons, 0, "live held buttons must be 0 after up");
  assert.equal(sent.pressed, 1, "between-frame click press edge must reach Wasm on frame 1");
  assert.equal(sent.released, 1, "between-frame click release edge must reach Wasm on frame 1");
  assert.equal(sent.hid[0], 0, "live held KeyE must be 0 after keyup");
  assert.equal(sent.hidPressed[0], 1 << 8, "between-frame KeyE press edge must reach Wasm on frame 1");
  assert.equal(sent.hidReleased[0], 1 << 8, "between-frame KeyE release edge must reach Wasm on frame 1");
  reset();
  input.syncToWasm(exp);
  assert.equal(sent.pressed, 0, "latched click press must clear on frame 2");
  assert.equal(sent.released, 0, "latched click release must clear on frame 2");
  assert.equal(sent.hidPressed[0], 0, "latched key press must clear on frame 2");
  assert.equal(sent.hidReleased[0], 0, "latched key release must clear on frame 2");
  input.detach();
});

check("S8-91: SecurityError from navigator.getGamepads does not stop input or host", async () => {
  const prevNav = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    value: { getGamepads() { throw new DOMException("Gamepad API disabled by Permissions-Policy", "SecurityError"); } },
    configurable: true,
  });
  try {
    const canvas = new FakeElement("canvas");
    const input = attachWebInput(canvas);
    assert.equal(input.pollGamepads(), null);
    input.syncToWasm({});
    input.detach();

    let steps = 0;
    const host = await startHost(hostWasm([], { step_frame() { steps++; } }), {});
    tick();
    tick();
    assert.equal(steps, 2);
    assert.equal(host.running, true);
    host.destroy();
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
  }
});

check("S8-92: IME preedit truncates on UTF-8 character boundary in syncToWasm", () => {
  const canvas = new FakeElement("canvas");
  const input = attachWebInput(canvas);
  const cap = 10;
  const buf = new Uint8Array(cap);
  let setLen = 0;
  const exp = {
    bloody_wasm_ime_set_active() {},
    bloody_wasm_ime_preedit_cap: () => cap,
    bloody_wasm_ime_preedit_write_byte: (i, b) => { buf[i] = b; },
    bloody_wasm_ime_set_preedit_len: (n) => { setLen = n; },
  };
  // 4 CJK chars = 12 bytes; cap=10 would split the 4th char unless floored to 9 bytes.
  win.fire("compositionstart", { data: "漢字仮名" });
  input.syncToWasm(exp);
  assert.equal(setLen, 9, "must floor 10-byte cap to 9 bytes (3 CJK chars)");
  assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, setLen)), "漢字仮");
  input.detach();
});

check("S8-93, S8-94, S8-95: BloodyWebAssets isolates cache copies, keys by resolved URL, and resolves on IDB abort", async () => {
  const prevIdb = globalThis.indexedDB;
  try {
    // Fake IndexedDB shared by dbName, with optional transaction abort on put.
    const dbs = new Map();
    let abortPut = false;
    globalThis.indexedDB = {
      open(name) {
        const req = {};
        if (!dbs.has(name)) dbs.set(name, new Map());
        const store = dbs.get(name);
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: () => true },
            createObjectStore() {},
            close() {},
            transaction() {
              const tx = {};
              const shouldAbort = abortPut;
              tx.objectStore = () => ({
                get(k) {
                  const r = {};
                  queueMicrotask(() => { r.result = store.get(k); r.onsuccess?.(); });
                  return r;
                },
                put(v, k) {
                  queueMicrotask(() => {
                    if (shouldAbort) { tx.onabort?.(); } else { store.set(k, v); tx.oncomplete?.(); }
                  });
                  return {};
                },
                clear() {
                  queueMicrotask(() => { store.clear(); tx.oncomplete?.(); });
                  return {};
                },
              });
              return tx;
            },
          };
          req.onsuccess?.();
        });
        return req;
      },
    };

    // S8-93: mutating or detaching returned bytes does not corrupt cache
    const as1 = new BloodyWebAssets({ dbName: "s93", fetchImpl: async () => new Response(new Uint8Array([1, 2, 3, 4])) });
    const a = await as1.loadBytes("a.bin");
    a[0] = 99;
    const b = await as1.loadBytes("a.bin");
    assert.deepEqual([...b], [1, 2, 3, 4], "S8-93: caller mutation must not affect cached bytes");
    // Detach b.buffer via structuredClone transfer
    structuredClone(b.buffer, { transfer: [b.buffer] });
    assert.equal(b.byteLength, 0);
    const c = await as1.loadBytes("a.bin");
    assert.deepEqual([...c], [1, 2, 3, 4], "S8-93: detaching caller buffer must not detach cached bytes");

    // S8-94: cache key includes baseUrl
    const v1 = new BloodyWebAssets({ baseUrl: "/v1", dbName: "s94", fetchImpl: async () => new Response(new Uint8Array([1])) });
    const v2 = new BloodyWebAssets({ baseUrl: "/v2", dbName: "s94", fetchImpl: async () => new Response(new Uint8Array([2])) });
    assert.deepEqual([...(await v1.loadBytes("level.bin"))], [1]);
    assert.deepEqual([...(await v2.loadBytes("level.bin"))], [2], "S8-94: /v2 must not return /v1 cached bytes");

    // S8-95: aborted IndexedDB transaction during putCached still resolves loadBytes
    abortPut = true;
    const asAbort = new BloodyWebAssets({ dbName: "s95", fetchImpl: async () => new Response(new Uint8Array([7, 8])) });
    const res = await asAbort.loadBytes("x.bin");
    assert.deepEqual([...res], [7, 8], "S8-95: loadBytes must resolve even when IDB put aborts");
  } finally {
    globalThis.indexedDB = prevIdb;
  }
});

check("R2-S8-38: attachWebInput blur with held pointer button invokes onPointerUp once", () => {
  const canvas = new FakeElement("canvas");
  const events = [];
  const input = attachWebInput(canvas, {
    onPointerDown: (_x, _y, b) => events.push(`down${b}`),
    onPointerUp: (_x, _y, b) => events.push(`up${b}`),
  });
  canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 1, clientX: 12, clientY: 14 });
  win.fire("blur");
  canvas.fire("pointerup", { button: 0, buttons: 0, pointerId: 1, clientX: 12, clientY: 14 });
  assert.deepEqual(events, ["down1", "up1"]);
  assert.equal(input.getPointer().buttons, 0);
  input.detach();
});

check("keyboard repeat after blur does not resurrect keys or fire hid_pressed", () => {
  const canvas = new FakeElement("canvas");
  const keyEvents = [];
  const input = attachWebInput(canvas, {
    onKeyDown: (code) => keyEvents.push(["down", code]),
    onKeyUp: (code) => keyEvents.push(["up", code]),
  });
  const sent = { hid: new Uint32Array(8), pressed: new Uint32Array(8), released: new Uint32Array(8) };
  const exp = {
    bloody_wasm_hid_set_u32: (i, v) => { sent.hid[i] = v; },
    bloody_wasm_hid_set_edges_u32: (i, p, r) => { sent.pressed[i] = p; sent.released[i] = r; },
  };
  const sync = () => {
    sent.hid.fill(0); sent.pressed.fill(0); sent.released.fill(0);
    input.syncToWasm(exp);
  };

  win.fire("keydown", { code: "KeyW", target: body });
  sync();
  assert.equal(sent.hid[0], 1 << 26);
  assert.equal(sent.pressed[0], 1 << 26);
  assert.equal(sent.released[0], 0);

  win.fire("blur");
  sync();
  assert.equal(input.keysDown.size, 0);
  assert.equal(sent.hid[0], 0);
  assert.equal(sent.pressed[0], 0);
  assert.equal(sent.released[0], 1 << 26);

  win.fire("keydown", { code: "KeyW", repeat: true, target: body });
  sync();
  assert.equal(input.keysDown.size, 0, "repeat after blur must not re-add key to keysDown");
  assert.ok(input.getHidWords().every((w) => w === 0), "repeat after blur must not set HID state");
  assert.equal(sent.hid[0], 0);
  assert.equal(sent.pressed[0], 0, "repeat after blur must not fire hid_pressed");
  assert.equal(sent.released[0], 0);
  assert.deepEqual(keyEvents, [["down", "KeyW"], ["up", "KeyW"]]);

  win.fire("keyup", { code: "KeyW", target: body });
  sync();
  assert.equal(sent.released[0], 0, "physical keyup after blur must not emit a duplicate release");
  assert.deepEqual(keyEvents, [["down", "KeyW"], ["up", "KeyW"]]);

  win.fire("keydown", { code: "KeyW", repeat: false, target: body });
  sync();
  assert.equal(sent.hid[0], 1 << 26);
  assert.equal(sent.pressed[0], 1 << 26);
  input.detach();
});

check("Meta keydown releases held non-modifier keys without dropping pointer buttons and ignores Cmd chords", () => {
  const canvas = new FakeElement("canvas");
  const keyEvents = [];
  const pointerUps = [];
  const input = attachWebInput(canvas, {
    onKeyDown: (code) => keyEvents.push(["down", code]),
    onKeyUp: (code) => keyEvents.push(["up", code]),
    onPointerUp: (_x, _y, b) => pointerUps.push(b),
  });
  const sent = { hid: new Uint32Array(8), pressed: new Uint32Array(8), released: new Uint32Array(8) };
  const exp = {
    bloody_wasm_hid_set_u32: (i, v) => { sent.hid[i] = v; },
    bloody_wasm_hid_set_edges_u32: (i, p, r) => { sent.pressed[i] = p; sent.released[i] = r; },
  };
  const sync = () => {
    sent.hid.fill(0); sent.pressed.fill(0); sent.released.fill(0);
    input.syncToWasm(exp);
  };

  canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 1, clientX: 10, clientY: 12 });
  win.fire("keydown", { code: "KeyW", target: body });
  win.fire("keydown", { code: "ShiftLeft", target: body });
  sync();
  keyEvents.length = 0;

  win.fire("keydown", { code: "MetaLeft", metaKey: true, target: body });
  sync();
  assert.equal(input.keysDown.has("KeyW"), false, "MetaLeft must release held non-modifier keys");
  assert.equal(input.keysDown.has("ShiftLeft"), true, "MetaLeft must preserve held modifier keys");
  assert.equal(input.keysDown.has("MetaLeft"), true);
  assert.equal(sent.hid[0] & (1 << 26), 0);
  assert.equal(sent.released[0], 1 << 26, "released non-modifier key must latch hid_released");
  assert.equal(input.getPointer().buttons, 1, "MetaLeft must not drop held pointer buttons");
  assert.deepEqual(pointerUps, []);
  assert.deepEqual(keyEvents, [["up", "KeyW"], ["down", "MetaLeft"]]);

  keyEvents.length = 0;
  assert.equal(win.fire("keydown", { code: "KeyC", metaKey: true, target: body }).defaultPrevented, false);
  assert.equal(win.fire("keydown", { code: "ArrowLeft", metaKey: true, target: body }).defaultPrevented, false);
  sync();
  assert.equal(input.keysDown.has("KeyC"), false, "Cmd+C must not enter keysDown");
  assert.equal(input.keysDown.has("ArrowLeft"), false, "Cmd+ArrowLeft must not enter keysDown");
  assert.equal(sent.hid[0] & (1 << 6), 0, "Cmd+C must not set HID bit");
  assert.equal(sent.pressed[0] & (1 << 6), 0, "Cmd+C must not fire hid_pressed");
  assert.deepEqual(keyEvents, []);

  // Release MetaLeft with no KeyC keyup (macOS swallows chord keyups).
  win.fire("keyup", { code: "MetaLeft", metaKey: false, target: body });
  sync();
  assert.equal(input.keysDown.has("KeyC"), false);
  assert.equal(input.keysDown.has("MetaLeft"), false);
  assert.equal(input.keysDown.has("ShiftLeft"), true);
  assert.equal(input.getPointer().buttons, 1);

  // MetaRight also releases held non-modifier keys without dropping pointer buttons.
  win.fire("keydown", { code: "KeyD", target: body });
  sync();
  win.fire("keydown", { code: "MetaRight", metaKey: true, target: body });
  sync();
  assert.equal(input.keysDown.has("KeyD"), false);
  assert.equal(sent.released[0], 1 << 7);
  assert.equal(input.getPointer().buttons, 1);

  // onKeyUp still clears a previously accepted key even if modifier state changed.
  win.fire("keyup", { code: "MetaRight", metaKey: false, target: body });
  win.fire("keydown", { code: "KeyE", target: body });
  sync();
  win.fire("keyup", { code: "KeyE", metaKey: true, target: body });
  sync();
  assert.equal(input.keysDown.has("KeyE"), false);
  assert.equal(sent.hid[0] & (1 << 8), 0);
  assert.equal(sent.released[0], 1 << 8);

  // Focusing a DOM text input and pressing Meta releases already-held non-modifier keys
  // without accepting the DOM-owned Meta key.
  win.fire("keydown", { code: "KeyW", target: body });
  sync();
  assert.equal(input.keysDown.has("KeyW"), true);
  const textInput = new FakeElement("input");
  doc.activeElement = textInput;
  keyEvents.length = 0;
  win.fire("keydown", { code: "MetaLeft", metaKey: true, target: textInput });
  win.fire("keyup", { code: "MetaLeft", metaKey: false, target: textInput });
  doc.activeElement = body;
  sync();
  assert.equal(input.keysDown.has("KeyW"), false, "Meta while DOM input focused must release previously held KeyW");
  assert.equal(input.keysDown.has("MetaLeft"), false, "DOM-owned MetaLeft must not be accepted into game keysDown");
  assert.equal(sent.hid[0] & (1 << 26), 0);
  assert.equal(sent.released[0] & (1 << 26), 1 << 26);
  assert.deepEqual(keyEvents, [["up", "KeyW"]]);
  input.detach();
});

check("Ctrl+W and Alt+A still register normally without filtering Ctrl or Alt", () => {
  const canvas = new FakeElement("canvas");
  const input = attachWebInput(canvas);
  const sent = { hid: new Uint32Array(8), pressed: new Uint32Array(8), released: new Uint32Array(8) };
  const exp = {
    bloody_wasm_hid_set_u32: (i, v) => { sent.hid[i] = v; },
    bloody_wasm_hid_set_edges_u32: (i, p, r) => { sent.pressed[i] = p; sent.released[i] = r; },
  };
  const sync = () => {
    sent.hid.fill(0); sent.pressed.fill(0); sent.released.fill(0);
    input.syncToWasm(exp);
  };

  win.fire("keydown", { code: "ControlLeft", ctrlKey: true, target: body });
  win.fire("keydown", { code: "KeyW", ctrlKey: true, target: body });
  win.fire("keydown", { code: "AltLeft", altKey: true, target: body });
  win.fire("keydown", { code: "KeyA", altKey: true, target: body });
  sync();
  assert.equal(input.keysDown.has("KeyW"), true, "Ctrl+W must register");
  assert.equal(input.keysDown.has("KeyA"), true, "Alt+A must register");
  assert.equal(sent.hid[0], (1 << 26) | (1 << 4));
  assert.equal(sent.pressed[0], (1 << 26) | (1 << 4));

  win.fire("keyup", { code: "KeyW", ctrlKey: true, target: body });
  win.fire("keyup", { code: "KeyA", altKey: true, target: body });
  sync();
  assert.equal(input.keysDown.has("KeyW"), false);
  assert.equal(input.keysDown.has("KeyA"), false);
  assert.equal(sent.hid[0], 0);
  assert.equal(sent.released[0], (1 << 26) | (1 << 4));
  input.detach();
});

check("held Space and ArrowDown repeats still call preventDefault without re-firing press state", () => {
  const canvas = new FakeElement("canvas");
  const downs = [];
  const input = attachWebInput(canvas, { onKeyDown: (code) => downs.push(code) });
  const sent = { hid: new Uint32Array(8), pressed: new Uint32Array(8), released: new Uint32Array(8) };
  const exp = {
    bloody_wasm_hid_set_u32: (i, v) => { sent.hid[i] = v; },
    bloody_wasm_hid_set_edges_u32: (i, p, r) => { sent.pressed[i] = p; sent.released[i] = r; },
  };
  const sync = () => {
    sent.hid.fill(0); sent.pressed.fill(0); sent.released.fill(0);
    input.syncToWasm(exp);
  };

  assert.equal(win.fire("keydown", { code: "Space", target: body }).defaultPrevented, true);
  assert.equal(win.fire("keydown", { code: "ArrowDown", target: body }).defaultPrevented, true);
  sync();
  assert.deepEqual(downs, ["Space", "ArrowDown"]);

  assert.equal(win.fire("keydown", { code: "Space", repeat: true, target: body }).defaultPrevented, true);
  assert.equal(win.fire("keydown", { code: "ArrowDown", repeat: true, target: body }).defaultPrevented, true);
  sync();
  assert.deepEqual(downs, ["Space", "ArrowDown"], "repeat events must not re-fire onKeyDown");
  assert.equal(sent.pressed[1], 0);
  assert.equal(sent.pressed[2], 0);

  // Even after blur clears held keys, Space/ArrowDown repeats still stop page scroll without resurrecting keys.
  win.fire("blur");
  sync();
  assert.equal(win.fire("keydown", { code: "Space", repeat: true, target: body }).defaultPrevented, true);
  assert.equal(win.fire("keydown", { code: "ArrowDown", repeat: true, target: body }).defaultPrevented, true);
  sync();
  assert.equal(input.keysDown.size, 0);
  assert.ok(input.getHidWords().every((w) => w === 0));
  assert.equal(sent.pressed[1], 0);
  assert.equal(sent.pressed[2], 0);

  // Inside a control selector, repeat does not call preventDefault.
  const button = new FakeElement("button");
  assert.equal(win.fire("keydown", { code: "ArrowDown", repeat: true, target: button }).defaultPrevented, false);
  input.detach();
});

check("F1+F5+F6: real compiled wasm_smoke.wasm exports all bloody_wasm_* bridges and runs end-to-end under BloodyWebHost", async () => {
  const wasmBytes = fs.readFileSync(wasmSmokePath);
  const mod = new WebAssembly.Module(wasmBytes);
  const exportedNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
  for (const name of REQUIRED_WASM_EXPORTS) {
    assert.ok(exportedNames.has(name), `compiled ${wasmSmokePath} must export ${name} without JS monkey-patching`);
  }

  let gpuDrainCount = 0;
  const gpuExec = {
    execute(memory, ptr, len) {
      assert.ok(memory instanceof WebAssembly.Memory);
      assert.ok(ptr > 0 && len > 0, `expected non-empty unified GPU command buffer, got ptr=${ptr} len=${len}`);
      gpuDrainCount++;
    },
    destroy() {},
  };

  let endedQueue = [41, 42];
  const audio = {
    async unlock() { return true; },
    drainEndedVoices() { const out = endedQueue; endedQueue = []; return out; },
    drainEvents() {},
  };

  const canvas = new FakeElement("canvas");
  const host = await createBloodyWebHost({
    canvas,
    wasm: mod,
    gpu: gpuExec,
    audio,
    init: (h) => assert.equal(h.exports.host_smoke_init() >>> 0, 1),
    step: (dt, h) => assert.equal(h.exports.host_smoke_step(dt) >>> 0, 1),
  });

  // Post-init drain must have executed the real unified GPU stream emitted during init()
  assert.equal(gpuDrainCount, 1, "BloodyWebHost must drain GPU commands immediately after init()");
  assert.equal(host.exports.host_smoke_canvas_w() >>> 0, 640, "bloody_wasm_canvas_set must reach real Wasm");
  assert.equal(host.exports.host_smoke_canvas_h() >>> 0, 360, "bloody_wasm_canvas_set must reach real Wasm");

  // Deliver real keyboard + pointer + wheel + ended audio voices across a frame tick
  win.fire("keydown", { code: "KeyW", target: body });
  canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 1, clientX: 50, clientY: 60 });
  canvas.fire("wheel", { deltaX: 12.5, deltaY: -120, deltaMode: 0 });
  tick();

  assert.equal(gpuDrainCount, 2, "BloodyWebHost must drain GPU commands after every step()");
  assert.equal(host.exports.host_smoke_hid_key_down(26) >>> 0, 1, "HID KeyW (26) must reach real Wasm");
  assert.equal(host.exports.host_smoke_hid_key_pressed(26) >>> 0, 1, "HID KeyW pressed edge must reach real Wasm");
  assert.equal(host.exports.host_smoke_hid_key_released(26) >>> 0, 0);
  assert.equal(host.exports.host_smoke_axis_y(), 1, "KeyW must drive InputFrame.axis_y = +1");
  assert.equal(host.exports.host_smoke_pointer_x(), 100, "pointer_x must be in framebuffer pixels (50 * dpr=2)");
  assert.equal(host.exports.host_smoke_pointer_y(), 120, "pointer_y must be in framebuffer pixels (60 * dpr=2)");
  assert.equal(host.exports.host_smoke_pointer_buttons() >>> 0, 1, "pointer buttons must reach real Wasm");
  assert.equal(host.exports.host_smoke_pointer_pressed() >>> 0, 1, "pointer pressed edge must reach real Wasm");
  assert.equal(host.exports.host_smoke_pointer_released() >>> 0, 0);
  assert.equal(host.exports.host_smoke_scroll_x(), 12.5, "scroll_x must forward DOM deltaX");
  assert.equal(host.exports.host_smoke_scroll_y(), 120, "scroll_delta must negate DOM deltaY so up is positive");
  assert.equal(host.exports.host_smoke_scroll_unit() >>> 0, 0, "scroll_unit must forward DOM deltaMode 0 (pixel)");
  assert.equal(host.exports.host_smoke_ended_voice_len() >>> 0, 2, "ended audio voices must reach real Wasm queue");
  assert.equal(host.exports.host_smoke_pop_ended_voice() >>> 0, 41);
  assert.equal(host.exports.host_smoke_pop_ended_voice() >>> 0, 42);
  assert.equal(host.exports.host_smoke_ended_voice_len() >>> 0, 0);

  // Clean up held inputs before destroy
  win.fire("keyup", { code: "KeyW", target: body });
  canvas.fire("pointerup", { button: 0, buttons: 0, pointerId: 1, clientX: 50, clientY: 60 });
  tick();
  assert.equal(host.exports.host_smoke_hid_key_down(26) >>> 0, 0);
  assert.equal(host.exports.host_smoke_hid_key_released(26) >>> 0, 1);
  assert.equal(host.exports.host_smoke_pointer_buttons() >>> 0, 0);
  assert.equal(host.exports.host_smoke_pointer_released() >>> 0, 1);

  host.destroy();
});

check("F4: InputFrame parity on real wasm_smoke.wasm (pixel coords, wheel modes, latched taps, gesture pointer-lock & rejection)", async () => {
  const wasmBytes = fs.readFileSync(wasmSmokePath);
  const mod = new WebAssembly.Module(wasmBytes);
  const canvas = new FakeElement("canvas");
  let lockRequests = 0;
  let exitRequests = 0;
  let lockMode = "grant"; // "grant" | "reject-promise" | "error-event"
  const lockErrors = [];

  canvas.requestPointerLock = () => {
    lockRequests++;
    if (lockMode === "grant") {
      doc.pointerLockElement = canvas;
      doc.fire("pointerlockchange");
      return Promise.resolve();
    }
    if (lockMode === "reject-promise") {
      return Promise.reject(new Error("User denied pointer lock"));
    }
    doc.pointerLockElement = null;
    doc.fire("pointerlockerror");
    return undefined;
  };
  const prevExit = doc.exitPointerLock;
  doc.exitPointerLock = () => {
    exitRequests++;
    doc.pointerLockElement = null;
    doc.fire("pointerlockchange");
  };

  const host = await createBloodyWebHost({
    canvas,
    wasm: mod,
    gpu: false,
    input: { onPointerLockError: (err) => lockErrors.push(err) },
    init: (h) => assert.equal(h.exports.host_smoke_init() >>> 0, 1),
    step: (dt, h) => assert.equal(h.exports.host_smoke_step(dt) >>> 0, 1),
  });
  try {
    // 1. Sub-frame latched key tap + mouse click at framebuffer pixel coordinates (dpr=2 -> 640x360).
    // Held state reflects end-of-frame state (false), separate from pressed/released edges (both true).
    canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 1, clientX: 320, clientY: 180 });
    canvas.fire("pointerup", { button: 0, buttons: 0, pointerId: 1, clientX: 320, clientY: 180 });
    win.fire("keydown", { code: "KeyE", target: body });
    win.fire("keyup", { code: "KeyE", target: body });
    tick();
    assert.equal(host.exports.host_smoke_pointer_x(), 640);
    assert.equal(host.exports.host_smoke_pointer_y(), 360);
    assert.equal(host.exports.host_smoke_pointer_buttons() >>> 0, 0);
    assert.equal(host.exports.host_smoke_pointer_pressed() >>> 0, 1);
    assert.equal(host.exports.host_smoke_pointer_released() >>> 0, 1);
    assert.equal(host.exports.host_smoke_hid_key_down(8) >>> 0, 0);
    assert.equal(host.exports.host_smoke_hid_key_pressed(8) >>> 0, 1);
    assert.equal(host.exports.host_smoke_hid_key_released(8) >>> 0, 1);

    // Frame 2 clears latched tap completely.
    tick();
    assert.equal(host.exports.host_smoke_pointer_buttons() >>> 0, 0);
    assert.equal(host.exports.host_smoke_pointer_pressed() >>> 0, 0);
    assert.equal(host.exports.host_smoke_pointer_released() >>> 0, 0);
    assert.equal(host.exports.host_smoke_hid_key_down(8) >>> 0, 0);
    assert.equal(host.exports.host_smoke_hid_key_pressed(8) >>> 0, 0);
    assert.equal(host.exports.host_smoke_hid_key_released(8) >>> 0, 0);

    // 2. Normalized wheel direction + deltaMode 1 (line) and 2 (page).
    canvas.fire("wheel", { deltaX: -2, deltaY: 3, deltaMode: 1 });
    tick();
    assert.equal(host.exports.host_smoke_scroll_x(), -2);
    assert.equal(host.exports.host_smoke_scroll_y(), -3, "DOM positive deltaY (down) must map to negative scroll_delta");
    assert.equal(host.exports.host_smoke_scroll_unit() >>> 0, 1, "deltaMode 1 must map to SCROLL_UNIT_LINE");

    canvas.fire("wheel", { deltaX: 0, deltaY: -1, deltaMode: 2 });
    tick();
    assert.equal(host.exports.host_smoke_scroll_y(), 1);
    assert.equal(host.exports.host_smoke_scroll_unit() >>> 0, 2, "deltaMode 2 must map to SCROLL_UNIT_PAGE");

    tick();
    assert.equal(host.exports.host_smoke_scroll_y(), 0);
    assert.equal(host.exports.host_smoke_scroll_unit() >>> 0, 0);

    // 3. Gesture-aware pointer lock from Blood: wait for user gesture, lock on click, unlock immediately.
    host.exports.host_smoke_request_pointer_lock(1);
    tick();
    assert.equal(lockRequests, 0, "pointer lock must not be called outside a user gesture");
    assert.equal(host.exports.host_smoke_pointer_locked() >>> 0, 0);

    canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 2, clientX: 20, clientY: 20 });
    canvas.fire("pointerup", { button: 0, buttons: 0, pointerId: 2, clientX: 20, clientY: 20 });
    assert.equal(lockRequests, 1, "pending pointer lock must execute inside the user gesture");
    tick();
    assert.equal(host.exports.host_smoke_pointer_locked() >>> 0, 1);

    host.exports.host_smoke_request_pointer_lock(0);
    tick();
    assert.equal(exitRequests, 1, "unlock must run immediately without waiting for a gesture");
    tick();
    assert.equal(host.exports.host_smoke_pointer_locked() >>> 0, 0);

    // 4. Promise rejection handling on pointer lock request.
    lockMode = "reject-promise";
    host.exports.host_smoke_request_pointer_lock(1);
    tick();
    canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 3, clientX: 20, clientY: 20 });
    canvas.fire("pointerup", { button: 0, buttons: 0, pointerId: 3, clientX: 20, clientY: 20 });
    await settle();
    tick();
    assert.equal(lockRequests, 2);
    assert.equal(lockErrors.length, 1);
    assert.equal(host.exports.host_smoke_pointer_locked() >>> 0, 0);

    // 5. DOM pointerlockerror event handling.
    lockMode = "error-event";
    host.exports.host_smoke_request_pointer_lock(1);
    tick();
    win.fire("keydown", { code: "Space", target: body });
    win.fire("keyup", { code: "Space", target: body });
    tick();
    assert.equal(lockRequests, 3);
    assert.equal(lockErrors.length, 2);
    assert.equal(host.exports.host_smoke_pointer_locked() >>> 0, 0);
  } finally {
    doc.pointerLockElement = null;
    doc.exitPointerLock = prevExit;
    host.destroy();
  }
});

check("R3-S8-10: async storage clear() preserves a save written while removeItem is pending", async () => {
  const removes = [];
  const items = new Map();
  const store = {
    binary: true,
    items,
    getItem: async (key) => items.get(key) ?? null,
    setItem: async (key, bytes) => { items.set(key, bytes); },
    removeItem: (key) => new Promise((resolve) => {
      removes.push(() => { items.delete(key); resolve(); });
    }),
  };

  // Case 1: write a new save while clear() removeItem is in flight, then flush
  const wasm = fakeWasm();
  const driver = createStorageDriver(wasm, "slot", store);
  wasm.write(pattern(12, 1));
  await driver.flush();
  await settle();
  const clearing = driver.clear();
  assert.equal(removes.length, 1, "R3-S8-10: removeItem must be in flight");
  const newer = pattern(24, 9);
  wasm.write(newer);
  removes.shift()();
  await clearing;
  assert.deepEqual(wasm.read(), newer, "R3-S8-10: clear() must not erase a newer save in Wasm");
  assert.equal(await driver.flush(), true, "R3-S8-10: flush() must persist the newer save");
  assert.deepEqual(store.items.get("slot"), newer, "R3-S8-10: backend must hold the newer save");

  // Case 2: rejected load followed by clear() + write before removeItem resolves
  store.items.set("slot", pattern(5000, 3));
  const smallWasm = fakeWasm({ maxBytes: 64 });
  const smallDriver = createStorageDriver(smallWasm, "slot", store);
  await assert.rejects(smallDriver.load(), /rejected the 5000-byte save/);
  const clearing2 = smallDriver.clear();
  const fresh = pattern(16, 5);
  smallWasm.write(fresh);
  await settle();
  removes.shift()();
  await clearing2;
  assert.deepEqual(smallWasm.read(), fresh);
  assert.equal(await smallDriver.flush(), true, "R3-S8-10: clear() must clear loadFailed even when skipping empty load");
  assert.deepEqual(store.items.get("slot"), fresh);

  // Case 3: normal async clear() with no new write still empties Wasm
  await settle();
  const clearing3 = smallDriver.clear();
  await settle();
  removes.shift()();
  await clearing3;
  assert.equal(smallWasm.st.len, 0);
  assert.equal(await smallDriver.flush(), false);

  // Case 4 (R4-S8-1): write, flush, write, flush, clear, write("new-game") with queued async flush
  const deferred = deferredStorage();
  const removeQueue = [];
  deferred.removeItem = (key) => new Promise((resolve) => {
    removeQueue.push(() => { deferred.items.delete(key); resolve(); });
  });
  const w4 = fakeWasm();
  const d4 = createStorageDriver(w4, "slot", deferred);
  w4.write(pattern(8, 1));
  const f1 = d4.flush();
  w4.write(pattern(12, 2));
  const f2 = d4.flush();
  const c4 = d4.clear();
  const newGame = pattern(20, 7);
  w4.write(newGame);
  await settle();
  deferred.writes[0].resolve();
  await settle();
  deferred.writes[1].resolve();
  await settle();
  removeQueue.shift()();
  await Promise.all([f1, f2, c4]);
  assert.deepEqual(w4.read(), newGame, "R4-S8-1: new save must stay in Wasm after clear");
  assert.equal(w4.isDirty, true, "R4-S8-1: new save must remain dirty after queued flush + clear");
  const f3 = d4.flush();
  await settle();
  assert.equal(deferred.writes.length, 3, "R4-S8-1: later flush must write the new save");
  deferred.writes[2].resolve();
  assert.equal(await f3, true);
  assert.deepEqual(deferred.items.get("slot"), newGame);
  assert.equal(w4.isDirty, false);

  // Also when a flush is called immediately after clear() + write() while f1 is still in flight
  const w5 = fakeWasm();
  const d5 = createStorageDriver(w5, "slot2", deferred);
  const baseWrites = deferred.writes.length;
  w5.write(pattern(6, 1));
  const g1 = d5.flush();
  w5.write(pattern(10, 2));
  const g2 = d5.flush();
  const c5 = d5.clear();
  const afterClear = pattern(18, 9);
  w5.write(afterClear);
  const g3 = d5.flush();
  assert.notEqual(g3, g2, "R4-S8-1: flush after clear must not coalesce into pre-clear queued flush");
  await settle();
  deferred.writes[baseWrites].resolve();
  await settle();
  deferred.writes[baseWrites + 1].resolve();
  await settle();
  removeQueue.shift()();
  await settle();
  deferred.writes[baseWrites + 2].resolve();
  await Promise.all([g1, g2, c5, g3]);
  assert.deepEqual(deferred.items.get("slot2"), afterClear);
  assert.equal(w5.isDirty, false);
});

check("R4-S8-4: secondary touch pointer does not release or re-press the primary pointer", () => {
  const canvas = new FakeElement("canvas");
  const events = [];
  const input = attachWebInput(canvas, {
    onPointerDown: (x, y, b) => events.push(["down", x, y, b]),
    onPointerUp: (x, y, b) => events.push(["up", x, y, b]),
  });

  canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 10, isPrimary: true, clientX: 50, clientY: 50 });
  canvas.fire("pointerdown", { button: 0, buttons: 1, pointerId: 11, isPrimary: false, clientX: 200, clientY: 200 });
  canvas.fire("pointermove", { buttons: 1, pointerId: 11, isPrimary: false, clientX: 210, clientY: 205 });
  canvas.fire("pointerup", { button: 0, buttons: 0, pointerId: 11, isPrimary: false, clientX: 210, clientY: 205 });
  canvas.fire("pointercancel", { pointerId: 11, isPrimary: false, clientX: 210, clientY: 205 });
  assert.equal(input.getPointer().buttons, 1, "R4-S8-4: secondary pointer lift must keep primary button held");

  canvas.fire("pointermove", { buttons: 1, pointerId: 10, isPrimary: true, clientX: 60, clientY: 50 });
  const mid = input.getPointer();
  assert.equal(mid.x, 120);
  assert.equal(mid.y, 100);
  assert.equal(mid.buttons, 1);

  canvas.fire("pointerup", { button: 0, buttons: 0, pointerId: 10, isPrimary: true, clientX: 60, clientY: 50 });
  assert.deepEqual(events, [["down", 100, 100, 1], ["up", 120, 100, 1]],
    "R4-S8-4: primary pointer must report exactly one press and one release");
  assert.equal(input.getPointer().buttons, 0);
  input.detach();
});

check("R3-S8-14: lifting one of three fingers resets two-finger gesture baseline without false pinch or rotation", () => {
  const canvas = new FakeElement("canvas");
  const input = attachWebInput(canvas);

  canvas.fire("touchstart", { changedTouches: [{ identifier: 0, clientX: 100, clientY: 100 }] });
  canvas.fire("touchstart", { changedTouches: [{ identifier: 1, clientX: 200, clientY: 100 }] });
  canvas.fire("touchstart", { changedTouches: [{ identifier: 2, clientX: 200, clientY: 500 }] });
  assert.deepEqual(input.getGestures(), { pinchDelta: 0, rotateDelta: 0 });

  // Lift the first finger without moving the other two: pair shifts from (1,2) to (2,3)
  canvas.fire("touchend", { changedTouches: [{ identifier: 0, clientX: 100, clientY: 100 }] });
  assert.deepEqual(input.getGestures(), { pinchDelta: 0, rotateDelta: 0 },
    "R3-S8-14: lifting one of three fingers must produce zero pinch and rotation");

  // Moving the remaining pair now tracks normally from the new (2,3) baseline
  canvas.fire("touchmove", { changedTouches: [{ identifier: 2, clientX: 200, clientY: 900 }] });
  const after = input.getGestures();
  assert.ok(Math.abs(after.pinchDelta - 1.0) < 1e-6, `expected pinchDelta 1.0, got ${after.pinchDelta}`);
  assert.ok(Math.abs(after.rotateDelta) < 1e-6, `expected rotateDelta 0, got ${after.rotateDelta}`);

  // Touch a new finger and lift the middle one: pair shifts from (2,3) to (2,4) with zero spike
  canvas.fire("touchstart", { changedTouches: [{ identifier: 3, clientX: 600, clientY: 100 }] });
  canvas.fire("touchend", { changedTouches: [{ identifier: 2, clientX: 200, clientY: 900 }] });
  assert.deepEqual(input.getGestures(), { pinchDelta: 0, rotateDelta: 0 },
    "R3-S8-14: lifting second tracked finger must also produce zero pinch and rotation");

  input.detach();
});

check("P1.1: BloodyWebHost wires WebGPU onFenceCompleted to real wasm_smoke.wasm Pending -> Signaled transition", async () => {
  const wasmBytes = fs.readFileSync(wasmSmokePath);
  const mod = new WebAssembly.Module(wasmBytes);
  const canvas = new FakeElement("canvas");
  const pendingDone = [];
  const mockDevice = {
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone() {
        return new Promise((resolve) => pendingDone.push(resolve));
      },
    },
    createCommandEncoder: () => ({ finish: () => ({}) }),
  };
  canvas.getContext = (kind) => kind === "webgpu" ? { configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) } : null;
  const prevNav = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    value: {
      gpu: {
        requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => mockDevice }),
        getPreferredCanvasFormat: () => "bgra8unorm",
      },
    },
    configurable: true,
  });
  let host = null;
  try {
    host = await createBloodyWebHost({
      canvas,
      wasm: mod,
      gpu: true,
      init: (h) => assert.equal(h.exports.host_smoke_submit_tracked_fence() >>> 0, 1),
      step: (dt, h) => assert.equal(h.exports.host_smoke_step(dt) >>> 0, 1),
    });
    // Before WebGPU queue work completes, fence is Pending (0).
    assert.equal(pendingDone.length, 1, "init submit must register onSubmittedWorkDone");
    assert.equal(host.exports.host_smoke_poll_tracked_fence() >>> 0, 0, "fence must be Pending before GPU completion");
    // Complete WebGPU work -> onFenceCompleted -> bloody_wasm_gpu_mark_fence_completed -> Signaled (1).
    pendingDone.shift()();
    await settle();
    assert.equal(host.exports.host_smoke_poll_tracked_fence() >>> 0, 1, "fence must transition Pending -> Signaled");
  } finally {
    if (host) host.destroy();
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
  }
});

check("P1.2: BloodyWebHost syncs BloodyWebAudio clockSec to real wasm_smoke.wasm Audio.Wasm clock and voice_position", async () => {
  const wasmBytes = fs.readFileSync(wasmSmokePath);
  const mod = new WebAssembly.Module(wasmBytes);
  const canvas = new FakeElement("canvas");
  let fakeCtx = null;
  const param = () => ({ value: 0, setValueAtTime() {}, setTargetAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
  const node = (extra) => ({ connect() {}, disconnect() {}, gain: param(), ...extra });
  const prevAC = win.AudioContext;
  win.AudioContext = class {
    constructor() {
      this.state = "running";
      this.currentTime = 1.0;
      this.sampleRate = 48000;
      this.destination = {};
      fakeCtx = this;
    }
    async resume() { this.state = "running"; }
    async suspend() { this.state = "suspended"; }
    createGain() { return node(); }
    createStereoPanner() { return node({ pan: param() }); }
    createOscillator() { return node({ type: "sine", frequency: param(), start() {}, stop() {} }); }
    createDynamicsCompressor() { return node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }); }
    createBiquadFilter() { return node({ type: "allpass", frequency: param() }); }
    createDelay() { return node({ delayTime: param() }); }
  };
  const audio = new BloodyWebAudio();
  let host = null;
  try {
    let voiceId = 0;
    host = await createBloodyWebHost({
      canvas,
      wasm: mod,
      gpu: false,
      audio,
      init: (h) => {
        assert.equal(h.exports.host_smoke_audio_init() >>> 0, 1);
      },
      step: (dt, h) => {
        assert.equal(h.exports.host_smoke_step(dt) >>> 0, 1);
      },
    });
    await audio.unlock();
    // Tick once at t=1.0 so Audio.Wasm observes clock_sec = 1.0 before starting a looping tone.
    tick();
    assert.ok(Math.abs(host.exports.host_smoke_audio_clock_sec() - 1.0) < 1e-6);
    voiceId = host.exports.host_smoke_audio_play_tone(440, 0.5, 5.0, 1) >>> 0;
    assert.ok(voiceId > 0);
    // Advance AudioContext clock to 2.75s and tick -> Audio.Wasm clock_sec == 2.75 and voice_position == 1.75.
    fakeCtx.currentTime = 2.75;
    tick();
    assert.ok(Math.abs(host.exports.host_smoke_audio_clock_sec() - 2.75) < 1e-6, "clock_sec must sync from AudioContext.currentTime");
    assert.ok(Math.abs(host.exports.host_smoke_audio_voice_position(voiceId) - 1.75) < 1e-6, "voice_position must track synced audio clock");
  } finally {
    if (host) host.destroy();
    win.AudioContext = prevAC;
  }
});

check("P1.5: 1,100 one-shot burst on real wasm_smoke.wasm with unavailable WebAudio drains to active_voices === 0", async () => {
  const wasmBytes = fs.readFileSync(wasmSmokePath);
  const mod = new WebAssembly.Module(wasmBytes);
  const canvas = new FakeElement("canvas");
  const prevAC = win.AudioContext;
  const prevWebkitAC = win.webkitAudioContext;
  delete win.AudioContext;
  delete win.webkitAudioContext;
  const audio = new BloodyWebAudio();
  let host = null;
  try {
    let didBurst = false;
    host = await createBloodyWebHost({
      canvas,
      wasm: mod,
      gpu: false,
      audio,
      init: (h) => {
        assert.equal(h.exports.host_smoke_audio_init() >>> 0, 1);
      },
      step: (dt, h) => {
        if (!didBurst) {
          didBurst = true;
          const admitted = h.exports.host_smoke_audio_play_burst(1100) >>> 0;
          assert.equal(admitted, 1100);
          assert.equal(h.exports.host_smoke_audio_active_voices() >>> 0, 64, "Audio.Wasm must cap live voices at MAX_VOICES (64)");
        } else {
          assert.equal(h.exports.host_smoke_step(dt) >>> 0, 1);
        }
      },
    });
    // Frame 1: submits 1,100 one-shots -> Blood caps at 64, BloodyWebAudio (unavailable) queues all ended IDs without 1,024 truncation.
    tick();
    // Frame 2: BloodyWebHost delivers ended IDs to Wasm -> sync_host_state drains them -> active_voices === 0.
    tick();
    assert.equal(host.exports.host_smoke_audio_active_voices() >>> 0, 0, "active_voices must be 0 after draining unavailable-WebAudio burst");
  } finally {
    if (host) host.destroy();
    if (prevAC !== undefined) win.AudioContext = prevAC;
    if (prevWebkitAC !== undefined) win.webkitAudioContext = prevWebkitAC;
  }
});

check("P1.6: real compiled wasm_smoke.wasm indexed multi-slot storage marks dirty on write and flushes slot 0 and slot 1", async () => {
  const wasmBytes = fs.readFileSync(wasmSmokePath);
  const mod = new WebAssembly.Module(wasmBytes);
  const canvas = new FakeElement("canvas");
  const store = memoryStorage();
  const writes = [];
  const trackedStore = {
    binary: true,
    getItem: (k) => store.getItem(k),
    setItem: (k, v) => { writes.push({ key: k, bytes: v.slice() }); store.setItem(k, v.slice()); },
    removeItem: (k) => store.removeItem(k),
  };

  const host = await createBloodyWebHost({
    canvas,
    wasm: mod,
    gpu: false,
    storage: { backend: trackedStore, flushIntervalMs: 0 },
    storageSlots: {
      profile: { key: "wasm_slot_0", slotIndex: 0 },
      world: { key: "wasm_slot_1", slotIndex: 1 },
    },
    init: (h) => assert.equal(h.exports.host_smoke_init() >>> 0, 1),
    step: (dt, h) => assert.equal(h.exports.host_smoke_step(dt) >>> 0, 1),
  });
  try {
    assert.equal(host.isStorageSlotDirty("profile"), false);
    assert.equal(host.isStorageSlotDirty("world"), false);

    // Slot 0: write -> isDirty === true -> flush -> backend writes === 1
    host.writeStorageSlot("profile", pattern(32, 3));
    assert.equal(host.isStorageSlotDirty("profile"), true);
    assert.equal(host.isStorageSlotDirty("world"), false);
    assert.equal(host.flushStorageSlot("profile", true), true);
    assert.equal(host.isStorageSlotDirty("profile"), false);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].key, "wasm_slot_0");
    assert.deepEqual(writes[0].bytes, pattern(32, 3));

    // Slot 1: write -> isDirty === true -> flush -> backend writes === 1 (total 2)
    writes.length = 0;
    host.writeStorageSlot("world", pattern(48, 9));
    assert.equal(host.isStorageSlotDirty("world"), true);
    assert.equal(host.isStorageSlotDirty("profile"), false);
    assert.equal(host.flushStorageSlot("world", true), true);
    assert.equal(host.isStorageSlotDirty("world"), false);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].key, "wasm_slot_1");
    assert.deepEqual(writes[0].bytes, pattern(48, 9));
    assert.deepEqual(host.readStorageSlot("profile"), pattern(32, 3));
    assert.deepEqual(host.readStorageSlot("world"), pattern(48, 9));
  } finally {
    host.destroy();
  }
});

check("WebGPU uncapturederror and device.lost report phase 'gpu', pause on loss, and ignore callbacks after destroy()", async () => {
  function createMockGpuEnv({ includeRemoveListener = true } = {}) {
    const target = new FakeTarget();
    let resolveLost;
    const lost = new Promise((resolve) => { resolveLost = resolve; });
    const device = {
      queue: {
        writeBuffer() {},
        writeTexture() {},
        submit() {},
      },
      createCommandEncoder: () => ({ finish: () => ({}) }),
      addEventListener: target.addEventListener.bind(target),
      lost,
    };
    if (includeRemoveListener) {
      device.removeEventListener = target.removeEventListener.bind(target);
    }
    const canvas = new FakeElement("canvas");
    canvas.getContext = (kind) => (
      kind === "webgpu"
        ? { configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }
        : null
    );
    return { target, device, canvas, resolveLost };
  }

  const prevNav = globalThis.navigator;
  try {
    // 1. Live host: uncapturederror reports phase "gpu" without pausing; device.lost pauses loop and reports phase "gpu".
    const env1 = createMockGpuEnv();
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => env1.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const errors1 = [];
    const pauses1 = [];
    let steps1 = 0;
    const host1 = await startHost(hostWasm([], { step_frame() { steps1++; } }), {
      canvas: env1.canvas,
      gpu: true,
      onError: (err, phase) => errors1.push([phase, err]),
      onPause: (reason) => pauses1.push(reason),
    });

    const gpuValidationErr = { name: "GPUValidationError", message: "Invalid bind group layout" };
    env1.target.fire("uncapturederror", { error: gpuValidationErr });
    assert.equal(errors1.length, 1);
    assert.equal(errors1[0][0], "gpu");
    assert.equal(errors1[0][1], gpuValidationErr);
    assert.equal(host1.running, true, "uncapturederror must not stop the frame loop");
    tick();
    assert.equal(steps1, 1);

    // Fallback when event.error is absent still yields a descriptive Error.
    env1.target.fire("uncapturederror", {});
    assert.equal(errors1.length, 2);
    assert.equal(errors1[1][0], "gpu");
    assert.ok(errors1[1][1] instanceof Error);
    assert.match(errors1[1][1].message, /uncaptured error/i);

    // device.lost pauses the frame loop and reports an Error with reason/message under phase "gpu".
    env1.resolveLost({ reason: "destroyed", message: "GPU process crashed" });
    await settle();
    assert.equal(host1.running, false, "device.lost must pause the frame loop");
    assert.deepEqual(pauses1, ["gpu-lost"]);
    assert.equal(errors1.length, 3);
    assert.equal(errors1[2][0], "gpu");
    assert.ok(errors1[2][1] instanceof Error);
    assert.match(errors1[2][1].message, /destroyed/);
    assert.match(errors1[2][1].message, /GPU process crashed/);

    // Subsequent frames and visibility transitions must not resume or execute step_frame.
    tick();
    setHidden(true);
    setHidden(false);
    tick();
    assert.equal(host1.running, false);
    assert.equal(steps1, 1);
    host1.destroy();
    assert.equal(env1.target.listenerCount, 0, "destroy() must detach uncapturederror listener");

    // 2. Destroyed host ignores both uncapturederror (even without removeEventListener) and late device.lost.
    const env2 = createMockGpuEnv({ includeRemoveListener: false });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => env2.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const errors2 = [];
    const pauses2 = [];
    const host2 = await startHost(hostWasm([]), {
      canvas: env2.canvas,
      gpu: true,
      onError: (err, phase) => errors2.push([phase, err]),
      onPause: (reason) => pauses2.push(reason),
    });
    host2.destroy();
    env2.target.fire("uncapturederror", { error: new Error("late gpu error") });
    env2.resolveLost({ reason: "unknown", message: "late device loss" });
    await settle();
    assert.deepEqual(errors2, [], "callbacks after destroy() must be ignored");
    assert.deepEqual(pauses2, [], "device.lost after destroy() must not invoke onPause");

    // 3. Reentrant destroy() inside onPause("gpu-lost") must suppress subsequent onError("gpu").
    const env3 = createMockGpuEnv();
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => env3.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const errors3 = [];
    const pauses3 = [];
    let host3 = null;
    host3 = await startHost(hostWasm([]), {
      canvas: env3.canvas,
      gpu: true,
      onError: (err, phase) => errors3.push([phase, err, host3.destroyed]),
      onPause: (reason) => {
        pauses3.push(reason);
        if (reason === "gpu-lost") host3.destroy();
      },
    });
    env3.resolveLost({ reason: "destroyed", message: "reentrant teardown" });
    await settle();
    assert.deepEqual(pauses3, ["gpu-lost"]);
    assert.equal(host3.destroyed, true);
    assert.deepEqual(errors3, [], "onError must not fire after onPause destroys the host");
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
  }
});

for (const [name, fn] of checks) {
  try {
    await fn();
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
  console.log(`ok   ${name}`);
}
console.log(`${checks.length} checks passed`);
