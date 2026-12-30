import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const wasmPath = process.argv[2] ?? path.resolve(import.meta.dirname, "../target/starter.wasm");
const webRuntimeDir = process.argv[3] ?? path.resolve(import.meta.dirname, "bloody");

const webhostPath = path.join(webRuntimeDir, "bloody_webhost.js");
const { REQUIRED_WASM_EXPORTS, validateWasmExports } = await import(pathToFileURL(webhostPath).href);

const bytes = fs.readFileSync(wasmPath);
const mod = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(mod);
assert.equal(imports.length, 0, `expected 0 Wasm imports, got ${JSON.stringify(imports)}`);

const exportNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
for (const name of REQUIRED_WASM_EXPORTS) {
  assert.ok(exportNames.has(name), `starter.wasm missing required export: ${name}`);
}

const instance = new WebAssembly.Instance(mod, {});
const exp = instance.exports;
if (typeof exp.__wasm_call_ctors === "function") exp.__wasm_call_ctors();
validateWasmExports(exp);

exp.bloody_wasm_canvas_set(800, 600, 1.0);
assert.equal(exp.init() >>> 0, 1, "init() must return 1");
assert.equal(typeof exp.swapchain_width, "function", "starter.wasm must export swapchain_width");
assert.equal(typeof exp.swapchain_height, "function", "starter.wasm must export swapchain_height");
assert.equal(exp.swapchain_width() >>> 0, 800, "initial swapchain_width must match 800 (not 1280)");
assert.equal(exp.swapchain_height() >>> 0, 600, "initial swapchain_height must match 600 (not 720)");

const startX = exp.player_x_milli() | 0;
// Trigger a latched HID_SPACE (0x2C = 44 -> u32 half 1, bit 12) press on frame 1
// so game_sim plays live voice ID 1, then report voice 1 ended before frame 2.
exp.bloody_wasm_hid_set_edges_u32(1, 1 << (44 - 32), 0);

let sawAudioEvents = false;
let lastCmdLen = 0;
for (let i = 1; i <= 10; i++) {
  const tick = exp.step_frame(1.0 / 60.0) >>> 0;
  assert.equal(tick, i, `expected tick ${i}, got ${tick}`);
  assert.equal(exp.swapchain_width() >>> 0, 800, `frame ${i}: expected swapchain_width 800`);
  assert.equal(exp.swapchain_height() >>> 0, 600, `frame ${i}: expected swapchain_height 600`);
  lastCmdLen = exp.cmd_len() >>> 0;
  assert.ok(lastCmdLen > 0, `expected non-empty WebGPU command buffer on frame ${i}`);
  if ((exp.audio_event_len() >>> 0) > 0) sawAudioEvents = true;
  if (i === 1) {
    exp.bloody_wasm_hid_set_edges_u32(1, 0, 0);
    exp.bloody_wasm_audio_push_ended_voice(1);
    exp.bloody_wasm_gpu_mark_fence_completed(1, 0);
    exp.bloody_wasm_audio_set_clock(0.512);
  }
}

assert.equal(exp.completed_fence_id() >>> 0, 1, "expected synced completed GPU fence ID 1");
assert.equal(exp.audio_clock_milli() >>> 0, 512, "expected synced audio clock 512 ms");

// Resize canvas to 500x500 and assert Gpu.Wasm swapchain updates immediately.
exp.bloody_wasm_canvas_set(500, 500, 1.0);
for (let i = 11; i <= 15; i++) {
  const tick = exp.step_frame(1.0 / 60.0) >>> 0;
  assert.equal(tick, i, `expected tick ${i}, got ${tick}`);
  assert.equal(exp.swapchain_width() >>> 0, 500, `frame ${i}: expected resized swapchain_width 500`);
  assert.equal(exp.swapchain_height() >>> 0, 500, `frame ${i}: expected resized swapchain_height 500`);
  lastCmdLen = exp.cmd_len() >>> 0;
  assert.ok(lastCmdLen > 0, `expected non-empty WebGPU command buffer on resized frame ${i}`);
}

assert.ok(sawAudioEvents, "expected non-empty WebAudio events after latched Space press");
assert.equal(exp.pulse_count() >>> 0, 1, "expected exactly 1 pulse from latched Space press");
assert.equal(exp.ended_voice_count() >>> 0, 1, "expected ended voice drain to record live voice 1");
const endX = exp.player_x_milli() | 0;
assert.notEqual(startX, endX, "expected player motion over 15 frames");

console.log(
  JSON.stringify({
    wasmBytes: bytes.length,
    imports: imports.length,
    requiredExports: REQUIRED_WASM_EXPORTS.length,
    swapchainInitial: "800x600",
    swapchainResized: `${exp.swapchain_width() >>> 0}x${exp.swapchain_height() >>> 0}`,
    lastCmdLen,
    pulses: exp.pulse_count() >>> 0,
    endedVoices: exp.ended_voice_count() >>> 0,
  }),
);
