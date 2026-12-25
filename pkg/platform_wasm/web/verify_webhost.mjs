// Checks bloody_webinput.js and bloody_webhost.js in Node.js against a fake DOM and a fake Wasm module.
// Usage: node pkg/platform_wasm/web/verify_webhost.mjs

import assert from "node:assert/strict";

// ---- Fake DOM ----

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
const doc = Object.assign(new FakeTarget(), { hidden: false, activeElement: body, pointerLockElement: null });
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

const { attachWebInput, clampFrameDt, createIndexedDbStorage, createStorageDriver } = await import("./bloody_webinput.js");
const { BloodyWebHost, createBloodyWebHost } = await import("./bloody_webhost.js");
const { AUDIO_OP, BloodyWebAudio, CLIP_READINESS } = await import("./bloody_webaudio.js");

// ---- Fake Wasm module and storage backends ----

/** Follows the storage rules in platform_wasm.blood. `storage_prepare_load` always grows memory. */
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

/** Async backend whose writes finish only when the test settles them. */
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

// ---- Input guards ----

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
  // A key held in the game is released even when focus has moved to a text field.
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
  assert.deepEqual(input.getPointer(), { x: 0, y: 0, dx: 0, dy: 0, buttons: 0, wheel: 0, wheelX: 0 });
  assert.equal(input.getTouches().length, 0);

  // The first canvas click counts even though the browser has not yet moved focus off a control.
  doc.activeElement = new FakeElement("button");
  canvas.fire("pointerdown", { button: 0, pointerId: 2, clientX: 9, clientY: 8 });
  doc.activeElement = body;
  assert.deepEqual(canvas.captured, [2]);
  assert.equal(input.getPointer().buttons, 1);
  // Releasing over an overlay still clears the held button.
  canvas.fire("pointerup", { target: new FakeElement("button"), button: 0, clientX: 9, clientY: 8 });
  assert.equal(input.getPointer().buttons, 0);
  input.detach();
  assert.equal(win.listenerCount + doc.listenerCount + canvas.listenerCount, 0);
});

// ---- Storage driver ----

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
  assert.deepEqual([clampFrameDt(0.016), clampFrameDt(5), clampFrameDt(-1), clampFrameDt(NaN), clampFrameDt(1, 0.25)],
    [0.016, 0.1, 0, 0, 0.25]);
});

// ---- Web host ----

const EMPTY_WASM = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);

/** Starts a host whose module is `exports` instead of a compiled binary. */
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
  return fakeWasm({
    init() { log.push("init"); },
    step_frame(dt) { log.push(["step", Math.round(dt * 1000)]); },
    bloody_wasm_canvas_set(w, h, dpr) { log.push(["canvas", w, h, dpr]); },
    audio_mark_voice_ended(id) { log.push(["ended", id]); },
    audio_event_ptr: () => 64,
    audio_event_len: () => 8,
    ...extra,
  });
}

check("the host runs load, init, ended voices, step, audio events, and flush in order", async () => {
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
  assert.deepEqual(log.splice(0), [["canvas", 640, 360, 2], ["init", 5]]);
  assert.equal(host.preloaded.get("a.bin").length, 3);

  tick();
  assert.deepEqual(log.splice(0), [["ended", 11], ["ended", 12], ["step", 0], ["events", 64, 8], ["frame", 2]]);
  tick(5000);
  assert.deepEqual(log.splice(0), [["step", 100], ["events", 64, 8], ["frame", 2]]);

  // Audio unlock retries on the next gesture, then stops listening.
  win.fire("pointerdown");
  await settle();
  win.fire("keydown", { code: "KeyA", target: body });
  await settle();
  win.fire("touchend");
  assert.deepEqual(log.splice(0), ["unlock", "unlock"]);
  assert.deepEqual(errors.splice(0), ["audio"]);

  // A failed frame flush retries from a timer without retrying every frame.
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

  // Hiding the page pauses the loop and flushes a write made inside the flush interval.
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

  // destroy flushes once more and leaves no listeners, frames, or timers.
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

check("streaming falls back to buffered instantiation, and a failed start leaves no listeners", async () => {
  const canvas = new FakeElement("canvas");
  const audio = { async unlock() {} };
  const originalStreaming = WebAssembly.instantiateStreaming;
  const originalFetch = globalThis.fetch;
  let streamed = 0;
  WebAssembly.instantiateStreaming = async () => { streamed++; throw new TypeError("Incorrect response MIME type"); };
  globalThis.fetch = async () => new Response(EMPTY_WASM);
  try {
    const host = await createBloodyWebHost({ canvas, wasm: "game.wasm", step() {} });
    assert.equal(streamed, 1);
    assert.ok(host.instance instanceof WebAssembly.Instance);
    host.destroy();
    await assert.rejects(createBloodyWebHost({ canvas, wasm: "game.wasm", audio }), /export "step_frame"/);
    globalThis.fetch = async () => new Response("", { status: 404 });
    await assert.rejects(createBloodyWebHost({ canvas, wasm: "game.wasm", audio }), /HTTP 404/);
    globalThis.fetch = async () => new Response(EMPTY_WASM);
    const early = new BloodyWebHost({ canvas, wasm: "game.wasm", audio, step() {} });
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
  let eventLen = 44; // 8-byte header + 36-byte PLAY_CLIP payload
  const wasm = hostWasm([], {
    audio_mark_voice_ended(id) { endedIds.push(id); },
    audio_set_clip_readiness(clipId, status) { readinessEvents.push([clipId, status]); },
    audio_event_ptr() { return 64; },
    audio_event_len() { const n = eventLen; eventLen = 0; return n; },
  });
  // Write one PLAY_CLIP event (op=AUDIO_OP.PLAY_CLIP, plen=36) for missing clip 9, voice 77.
  const dv = new DataView(wasm.memory.buffer, 64, 44);
  dv.setUint32(0, AUDIO_OP.PLAY_CLIP, true);
  dv.setUint32(4, 36, true);
  dv.setUint32(8, 9, true); // clip_id
  dv.setFloat32(12, 1.0, true); // gain
  dv.setFloat32(16, 0.0, true); // pan
  dv.setFloat32(20, 1.0, true); // pitch
  dv.setUint32(24, 0, true); // bus
  dv.setUint32(28, 0, true); // looping
  dv.setUint32(32, 77, true); // voice_id (off + 24)
  dv.setFloat32(36, 0.0, true); // start_sec
  dv.setFloat32(40, 0.0, true); // duration_sec

  const param = () => ({ value: 0, setValueAtTime() {}, setTargetAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
  const node = (extra) => ({ connect() {}, disconnect() {}, gain: param(), ...extra });
  const prevAC = win.AudioContext;
  win.AudioContext = class {
    constructor() { this.state = "suspended"; this.currentTime = 0; this.destination = {}; }
    async resume() { this.state = "running"; }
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
    // Frame 1 drains PLAY_CLIP (before unlock, or missing clip) -> queues voice 77 as ended.
    tick();
    // Frame 2 forwards voice 77 to audio_mark_voice_ended before step_frame.
    tick();
    assert.deepEqual(endedIds, [77]);
    host.destroy();
    assert.equal(audio.onClipReadiness, null);
  } finally {
    win.AudioContext = prevAC;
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
