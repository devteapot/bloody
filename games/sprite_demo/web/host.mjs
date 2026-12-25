import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createBloodyWebGpuExecutor } from "../../../pkg/platform_wasm/web/bloody_webgpu.js";

const wasmPath = process.argv[2] ?? "/tmp/sprite_demo.wasm";
const assetsDir = process.argv[3] ?? path.resolve(import.meta.dirname, "../assets");
const wasmBytes = fs.readFileSync(wasmPath);
const wasmMod = new WebAssembly.Module(wasmBytes);
const imports = WebAssembly.Module.imports(wasmMod);
assert.equal(imports.length, 0, `expected 0 Wasm imports, got ${JSON.stringify(imports)}`);

const instance = new WebAssembly.Instance(wasmMod, {});
const exp = instance.exports;
if (typeof exp.__wasm_call_ctors === "function") exp.__wasm_call_ctors();

assert.equal(exp.init() >>> 0, 1, "init() must return 1");

function uploadToStage(bytes) {
  const ptr = exp.stage_alloc(bytes.byteLength) >>> 0;
  assert.ok(ptr > 0, "stage_alloc must return non-zero pointer");
  new Uint8Array(exp.memory.buffer, ptr, bytes.byteLength).set(bytes);
}

uploadToStage(fs.readFileSync(path.join(assetsDir, "pixel_knight.spritesheet.json")));
assert.equal(exp.load_pixel_manifest() >>> 0, 1, "load_pixel_manifest must succeed");
uploadToStage(fs.readFileSync(path.join(assetsDir, "pixel_knight.png")));
assert.equal(exp.load_pixel_png() >>> 0, 1, "load_pixel_png must succeed");

uploadToStage(fs.readFileSync(path.join(assetsDir, "vector_knight.spritesheet.json")));
assert.equal(exp.load_vector_manifest() >>> 0, 1, "load_vector_manifest must succeed");
uploadToStage(fs.readFileSync(path.join(assetsDir, "vector_knight.png")));
assert.equal(exp.load_vector_png() >>> 0, 1, "load_vector_png must succeed");

// Mock WebGPU device verifying both NearestClamp (pixel_knight) and LinearClamp (vector_knight)
let nextId = 1;
const samplers = [];
const textures = [];
const pipelines = [];
const draws = [];
const mockDevice = {
  queue: {
    writeBuffer() {},
    writeTexture() {},
    submit() {},
  },
  createBuffer(desc) {
    return { __kind: "buffer", id: nextId++, size: desc.size, destroy() {} };
  },
  createTexture(desc) {
    const t = { __kind: "texture", id: nextId++, size: desc.size, createView: () => ({ __kind: "view", id: nextId++ }), destroy() {} };
    textures.push(t);
    return t;
  },
  createSampler(desc) {
    const s = { __kind: "sampler", id: nextId++, desc };
    samplers.push(s);
    return s;
  },
  createShaderModule(desc) { return { __kind: "shader", id: nextId++, code: desc.code }; },
  createBindGroupLayout() { return { __kind: "bgl", id: nextId++ }; },
  createPipelineLayout() { return { __kind: "pl", id: nextId++ }; },
  createRenderPipeline() {
    const p = { __kind: "pipe", id: nextId++, getBindGroupLayout: () => ({ __kind: "bgl" }) };
    pipelines.push(p);
    return p;
  },
  createBindGroup(desc) { return { __kind: "bg", id: nextId++, desc }; },
  createCommandEncoder() {
    return {
      beginRenderPass() {
        return {
          setPipeline() {},
          setBindGroup() {},
          setVertexBuffer() {},
          setScissorRect() {},
          draw(v) { draws.push(v); },
          end() {},
        };
      },
      finish() { return { __kind: "cb" }; },
    };
  },
};
const mockCtx = { getCurrentTexture: () => ({ createView: () => ({ __kind: "swapchain" }) }) };
const exec = createBloodyWebGpuExecutor(mockDevice, mockCtx, "bgra8unorm");

let walkedRightPx = 0;
let walkedRightVec = 0;
for (let f = 1; f <= 95; f++) {
  assert.equal(exp.step_frame(960, 480) >>> 0, f, `step_frame ${f} failed`);
  const ptr = exp.cmd_ptr() >>> 0;
  const len = exp.cmd_len() >>> 0;
  assert.ok(len > 0, `frame ${f} emitted empty command buffer`);
  exec.execute(exp.memory, ptr, len);
  if (f === 45) {
    walkedRightPx = (exp.pixel_x_milli() | 0) / 1000;
    walkedRightVec = (exp.vector_x_milli() | 0) / 1000;
  }
}

const finalPx = (exp.pixel_x_milli() | 0) / 1000;
const finalVec = (exp.vector_x_milli() | 0) / 1000;
const hitFrames = exp.active_hit_frames() >>> 0;

assert.ok(walkedRightPx > 20, `pixel knight should walk right matching travel_px, got ${walkedRightPx}`);
assert.ok(walkedRightVec > 40, `vector knight should walk right matching travel_px, got ${walkedRightVec}`);
assert.ok(finalPx < walkedRightPx, `pixel knight should walk left after flip-X (${finalPx} vs ${walkedRightPx})`);
assert.ok(finalVec < walkedRightVec, `vector knight should walk left after flip-X (${finalVec} vs ${walkedRightVec})`);
assert.ok(hitFrames >= 2, `both knights should trigger active attack hit frames, got ${hitFrames}`);
assert.ok(samplers.some((s) => s.desc.magFilter === "nearest" && s.desc.addressModeU === "clamp-to-edge"), "must use NearestClamp for pixel_knight");
assert.ok(samplers.some((s) => s.desc.magFilter === "linear" && s.desc.addressModeU === "clamp-to-edge"), "must use LinearClamp for vector_knight");
assert.ok(textures.length <= 4, `textures must persist across frames, got ${textures.length} uploads`);
assert.ok(pipelines.length <= 16, `pipelines must persist across frames, got ${pipelines.length} creations`);

exec.destroy();

console.log(JSON.stringify({
  wasmPath,
  wasmBytes: wasmBytes.length,
  imports: imports.length,
  framesStepped: 95,
  walkedRightPx,
  walkedRightVec,
  finalPx,
  finalVec,
  activeHitFrames: hitFrames,
  texturesUploaded: textures.length,
  pipelinesCreated: pipelines.length,
  samplersCreated: samplers.map((s) => `${s.desc.magFilter}/${s.desc.addressModeU}`),
  totalDraws: draws.length,
}, null, 2));
