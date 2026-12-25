// Check that wasm_smoke has no host imports and that the ECS pool matches serial execution.
// Validate the WebGPU commands against a strict mock GPUDevice.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createBloodyWebGpuExecutor, WASM_OP } from "./bloody_webgpu.js";
import {
  BLEND_ADDITIVE,
  BLEND_ALPHA,
  BLEND_CODES,
  BLEND_MULTIPLY,
  BLEND_OPAQUE,
  BLEND_PREMULTIPLIED,
  QUAD2D_WGSL,
  VERT_ATTRIBUTES,
  VERT_STRIDE,
  applyGlBlendState,
  blendStateFromCode,
  premultipliedOutputBlendState,
  quadFragmentEntry,
} from "./bloody_web2d.js";

function createStrictMockGpuDevice(swapchainFormat = "bgra8unorm") {
  let nextHandle = 1;
  const log = {
    buffers: [],
    destroyedBuffers: 0,
    writeBuffers: [],
    textures: [],
    destroyedTextures: 0,
    writeTextures: [],
    samplers: [],
    shaders: [],
    renderPipelines: [],
    computePipelines: [],
    bindGroups: [],
    renderPasses: [],
    computePasses: [],
    bufferCopies: [],
    submits: 0,
  };

  const swapchainTexture = {
    __kind: "swapchainTexture",
    format: swapchainFormat,
    createView() {
      return { __kind: "textureView", isSwapchain: true, format: swapchainFormat };
    },
  };

  const ctx = {
    getCurrentTexture() {
      return swapchainTexture;
    },
  };

  const queue = {
    writeBuffer(buffer, bufferOffset, data) {
      assert.equal(buffer?.__kind, "buffer", "writeBuffer requires valid GPUBuffer");
      assert.ok(!buffer.destroyed, "writeBuffer called on destroyed buffer");
      assert.ok(bufferOffset >= 0 && bufferOffset + data.byteLength <= buffer.size,
        `writeBuffer out of bounds: off=${bufferOffset} len=${data.byteLength} size=${buffer.size}`);
      log.writeBuffers.push({ id: buffer.id, offset: bufferOffset, byteLength: data.byteLength });
    },
    writeTexture(dest, data, layout, size) {
      assert.equal(dest?.texture?.__kind, "texture", "writeTexture requires valid GPUTexture");
      assert.ok(!dest.texture.destroyed, "writeTexture called on destroyed texture");
      assert.ok(layout.bytesPerRow > 0 && layout.rowsPerImage > 0, "writeTexture requires valid layout");
      assert.ok(Array.isArray(size) && size.length >= 2, "writeTexture requires size");
      log.writeTextures.push({ id: dest.texture.id, byteLength: data.byteLength, size });
    },
    submit(commandBuffers) {
      assert.ok(Array.isArray(commandBuffers) && commandBuffers.length > 0, "queue.submit requires non-empty commandBuffers");
      for (const cb of commandBuffers) {
        assert.equal(cb?.__kind, "commandBuffer", "submit item must be GPUCommandBuffer");
      }
      log.submits++;
    },
  };

  const device = {
    queue,
    createBuffer(desc) {
      assert.ok(desc.size > 0, "createBuffer size must be > 0");
      assert.ok(desc.usage > 0, "createBuffer usage must be > 0");
      const buf = {
        __kind: "buffer",
        id: nextHandle++,
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() {
          assert.ok(!this.destroyed, "double destroy on GPUBuffer");
          this.destroyed = true;
          log.destroyedBuffers++;
        },
      };
      log.buffers.push(buf);
      return buf;
    },
    createTexture(desc) {
      assert.ok(Array.isArray(desc.size) && desc.size[0] > 0 && desc.size[1] > 0, "createTexture requires positive dimensions");
      assert.equal(typeof desc.format, "string", "createTexture requires format string");
      assert.ok(desc.usage > 0, "createTexture requires usage");
      const tex = {
        __kind: "texture",
        id: nextHandle++,
        width: desc.size[0],
        height: desc.size[1],
        format: desc.format,
        usage: desc.usage,
        mipLevelCount: desc.mipLevelCount ?? 1,
        sampleCount: desc.sampleCount ?? 1,
        destroyed: false,
        createView() {
          assert.ok(!this.destroyed, "createView called on destroyed texture");
          return { __kind: "textureView", isSwapchain: false, textureId: this.id, format: this.format };
        },
        destroy() {
          assert.ok(!this.destroyed, "double destroy on GPUTexture");
          this.destroyed = true;
          log.destroyedTextures++;
        },
      };
      log.textures.push(tex);
      return tex;
    },
    createSampler(desc) {
      const s = { __kind: "sampler", id: nextHandle++, desc };
      log.samplers.push(s);
      return s;
    },
    createShaderModule(desc) {
      assert.equal(typeof desc.code, "string", "createShaderModule requires WGSL code string");
      assert.ok(desc.code.length > 0, "createShaderModule code must be non-empty");
      const mod = { __kind: "shaderModule", id: nextHandle++, code: desc.code };
      log.shaders.push(mod);
      return mod;
    },
    createBindGroupLayout(desc) {
      assert.ok(Array.isArray(desc.entries), "createBindGroupLayout requires entries");
      return { __kind: "bindGroupLayout", id: nextHandle++, entries: desc.entries };
    },
    createPipelineLayout(desc) {
      assert.ok(Array.isArray(desc.bindGroupLayouts), "createPipelineLayout requires bindGroupLayouts");
      return { __kind: "pipelineLayout", id: nextHandle++ };
    },
    createRenderPipeline(desc) {
      assert.equal(desc?.vertex?.module?.__kind, "shaderModule", "renderPipeline vertex.module must be GPUShaderModule");
      assert.equal(typeof desc.vertex.entryPoint, "string");
      assert.ok(desc.vertex.entryPoint.length > 0, "vertex entryPoint must be non-empty");
      const isDepthOnly = desc.fragment === undefined;
      if (isDepthOnly) {
        assert.ok(desc.depthStencil, "depth-only renderPipeline must have depthStencil");
      } else {
        assert.equal(desc.fragment.module.__kind, "shaderModule");
        assert.ok(desc.fragment.entryPoint.length > 0, "fragment entryPoint must be non-empty");
        assert.ok(Array.isArray(desc.fragment.targets) && desc.fragment.targets.length > 0);
      }
      const pipe = {
        __kind: "renderPipeline",
        id: nextHandle++,
        desc,
        isDepthOnly,
        getBindGroupLayout(index) {
          assert.ok(Number.isInteger(index) && index >= 0);
          return { __kind: "bindGroupLayout", ownerKind: "render", ownerId: pipe.id, index };
        },
      };
      log.renderPipelines.push(pipe);
      return pipe;
    },
    createComputePipeline(desc) {
      assert.equal(desc?.compute?.module?.__kind, "shaderModule", "computePipeline compute.module must be GPUShaderModule");
      assert.ok(typeof desc.compute.entryPoint === "string" && desc.compute.entryPoint.length > 0);
      const pipe = {
        __kind: "computePipeline",
        id: nextHandle++,
        desc,
        getBindGroupLayout(index) {
          assert.ok(Number.isInteger(index) && index >= 0);
          return { __kind: "bindGroupLayout", ownerKind: "compute", ownerId: pipe.id, index };
        },
      };
      log.computePipelines.push(pipe);
      return pipe;
    },
    createBindGroup(desc) {
      assert.equal(desc?.layout?.__kind, "bindGroupLayout", "createBindGroup requires GPUBindGroupLayout");
      assert.ok(Array.isArray(desc.entries), "createBindGroup requires entries array");
      for (const e of desc.entries) {
        assert.ok(Number.isInteger(e.binding) && e.binding >= 0);
        if (e.resource?.buffer) {
          assert.equal(e.resource.buffer.__kind, "buffer");
          assert.ok(!e.resource.buffer.destroyed, "bindGroup references destroyed buffer");
        } else {
          assert.ok(
            e.resource?.__kind === "textureView" || e.resource?.__kind === "sampler",
            `invalid bindGroup resource: ${JSON.stringify(e.resource)}`,
          );
        }
      }
      const bg = { __kind: "bindGroup", id: nextHandle++, layout: desc.layout, entries: desc.entries };
      log.bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder() {
      let finished = false;
      let activePass = null;
      return {
        beginRenderPass(desc) {
          assert.ok(!finished, "cannot beginRenderPass on finished encoder");
          assert.equal(activePass, null, "overlapping pass on command encoder");
          assert.ok(Array.isArray(desc.colorAttachments), "renderPass requires colorAttachments array");
          assert.ok(
            desc.colorAttachments.length > 0 || desc.depthStencilAttachment,
            "renderPass requires color attachment or depthStencilAttachment",
          );
          for (const ca of desc.colorAttachments) {
            assert.equal(ca.view?.__kind, "textureView", "colorAttachment.view must be GPUTextureView");
          }
          if (desc.depthStencilAttachment) {
            assert.equal(desc.depthStencilAttachment.view?.__kind, "textureView");
          }
          const rec = {
            desc,
            depthOnly: desc.colorAttachments.length === 0 && !!desc.depthStencilAttachment,
            usesSwapchain: desc.colorAttachments.some((c) => c.view.isSwapchain),
            pipelines: [],
            bindGroups: [],
            vertexBuffers: [],
            indexBuffers: [],
            scissors: [],
            draws: [],
            indexedDraws: [],
            ended: false,
          };
          log.renderPasses.push(rec);
          activePass = rec;
          return {
            setPipeline(pipe) {
              assert.ok(!rec.ended, "setPipeline after pass.end()");
              assert.equal(pipe?.__kind, "renderPipeline");
              rec.pipelines.push(pipe);
            },
            setBindGroup(index, bg) {
              assert.ok(!rec.ended, "setBindGroup after pass.end()");
              assert.equal(bg?.__kind, "bindGroup");
              rec.bindGroups.push({ index, bg });
            },
            setVertexBuffer(slot, buf, offset = 0, size) {
              assert.ok(!rec.ended, "setVertexBuffer after pass.end()");
              assert.equal(buf?.__kind, "buffer");
              assert.ok(!buf.destroyed, "setVertexBuffer on destroyed buffer");
              rec.vertexBuffers.push({ slot, bufId: buf.id, offset, size });
            },
            setIndexBuffer(buf, fmt, offset = 0, size) {
              assert.ok(!rec.ended, "setIndexBuffer after pass.end()");
              assert.equal(buf?.__kind, "buffer");
              assert.ok(fmt === "uint16" || fmt === "uint32");
              rec.indexBuffers.push({ bufId: buf.id, fmt, offset, size });
            },
            setScissorRect(x, y, w, h) {
              assert.ok(!rec.ended, "setScissorRect after pass.end()");
              rec.scissors.push({ x, y, w, h });
            },
            draw(vertexCount, instanceCount, firstVertex, firstInstance) {
              assert.ok(!rec.ended, "draw after pass.end()");
              assert.ok(rec.pipelines.length > 0, "draw without active render pipeline");
              rec.draws.push({ vertexCount, instanceCount, firstVertex, firstInstance });
            },
            drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
              assert.ok(!rec.ended, "drawIndexed after pass.end()");
              assert.ok(rec.pipelines.length > 0, "drawIndexed without active render pipeline");
              assert.ok(rec.indexBuffers.length > 0, "drawIndexed without bound index buffer");
              rec.indexedDraws.push({ indexCount, instanceCount, firstIndex, baseVertex, firstInstance });
            },
            end() {
              assert.ok(!rec.ended, "double end() on render pass");
              rec.ended = true;
              activePass = null;
            },
          };
        },
        beginComputePass() {
          assert.ok(!finished, "cannot beginComputePass on finished encoder");
          assert.equal(activePass, null, "overlapping pass on command encoder");
          const rec = {
            pipelines: [],
            bindGroups: [],
            dispatches: [],
            ended: false,
          };
          log.computePasses.push(rec);
          activePass = rec;
          return {
            setPipeline(pipe) {
              assert.ok(!rec.ended, "setPipeline after compute pass.end()");
              assert.equal(pipe?.__kind, "computePipeline");
              rec.pipelines.push(pipe);
            },
            setBindGroup(index, bg) {
              assert.ok(!rec.ended, "setBindGroup after compute pass.end()");
              assert.equal(bg?.__kind, "bindGroup");
              rec.bindGroups.push({ index, bg });
            },
            dispatchWorkgroups(x, y, z) {
              assert.ok(!rec.ended, "dispatchWorkgroups after compute pass.end()");
              assert.ok(rec.pipelines.length > 0, "dispatchWorkgroups without active compute pipeline");
              assert.ok(x > 0 && y > 0 && z > 0);
              rec.dispatches.push({ x, y, z });
            },
            end() {
              assert.ok(!rec.ended, "double end() on compute pass");
              rec.ended = true;
              activePass = null;
            },
          };
        },
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
          assert.ok(!finished, "copyBufferToBuffer on finished encoder");
          assert.equal(activePass, null, "copyBufferToBuffer inside active pass");
          assert.equal(src?.__kind, "buffer");
          assert.equal(dst?.__kind, "buffer");
          assert.ok(!src.destroyed && !dst.destroyed);
          assert.ok(srcOff + size <= src.size && dstOff + size <= dst.size);
          log.bufferCopies.push({ srcId: src.id, srcOff, dstId: dst.id, dstOff, size });
        },
        finish() {
          assert.ok(!finished, "double finish() on encoder");
          assert.equal(activePass, null, "finish() called while pass is still open");
          finished = true;
          return { __kind: "commandBuffer", id: nextHandle++ };
        },
      };
    },
  };

  return { device, ctx, log };
}

// 1. Load compiled wasm_smoke.wasm and verify 0 Wasm imports
const wasmPath = process.argv[2] ?? path.resolve(import.meta.dirname, "wasm_smoke.wasm");
const wasmBytes = fs.readFileSync(wasmPath);
const wasmMod = new WebAssembly.Module(wasmBytes);
const imports = WebAssembly.Module.imports(wasmMod);
assert.equal(imports.length, 0, `expected 0 Wasm imports, got ${JSON.stringify(imports)}`);

const instance = new WebAssembly.Instance(wasmMod, {});
const exp = instance.exports;
if (typeof exp.__wasm_call_ctors === "function") exp.__wasm_call_ctors();

// 2. Blood runs PoolTasks inline on wasm32, without pthread imports.
assert.equal(exp.verify_ecs_pool(), 1, "the single-threaded ECS pool must match serial integration");

// 3. Execute unified 3D + shadow + bind-group + compute frame from Wasm
const ok = exp.run_unified_3d_compute_frame() >>> 0;
assert.equal(ok, 1, "run_unified_3d_compute_frame() must return 1");

const ptr = exp.cmd_ptr() >>> 0;
const len = exp.cmd_len() >>> 0;
assert.ok(ptr > 0 && len > 0, `expected non-empty command buffer, got ptr=${ptr} len=${len}`);

const { device, ctx, log } = createStrictMockGpuDevice("bgra8unorm");
const executor = createBloodyWebGpuExecutor(device, ctx, "bgra8unorm");
executor.execute(exp.memory, ptr, len);

// 4. Strict assertions on every WebGPU resource and pass
assert.equal(log.shaders.length, 3, "expected 3 shaders (shadow, 3D lit, compute)");
assert.equal(log.buffers.length, 5, "expected 5 buffers (vertex, index, uniform, storage in, storage out)");
assert.equal(log.writeBuffers.length, 4, "expected 4 writeBuffer calls");
assert.equal(log.textures.length, 4, "expected 4 textures (shadow depth, HDR color, main depth, albedo)");
assert.equal(log.writeTextures.length, 1, "expected 1 writeTexture call for albedo");
assert.ok(log.textures.some((t) => t.format === "depth32float" && t.width === 512), "expected 512x512 depth32float shadow texture");
assert.ok(log.textures.some((t) => t.format === "rgba16float" && t.width === 320), "expected 320x180 rgba16float HDR texture");

assert.equal(log.renderPipelines.length, 3, "expected 3 render pipelines (depth-only shadow, HDR lit, swapchain lit)");
assert.equal(log.renderPipelines.filter((p) => p.isDepthOnly).length, 1, "expected 1 depth-only shadow render pipeline");
assert.equal(log.computePipelines.length, 1, "expected 1 compute pipeline");
assert.equal(log.samplers.length, 2, "expected 2 samplers (linear + nearest)");
assert.ok(log.bindGroups.length >= 4, `expected at least 4 materialized bind groups, got ${log.bindGroups.length}`);

assert.equal(log.renderPasses.length, 3, "expected 3 render passes (shadow, HDR lit, swapchain)");
assert.ok(log.renderPasses[0].depthOnly && log.renderPasses[0].ended, "pass 0 must be depth-only shadow pass");
assert.equal(log.renderPasses[0].indexedDraws.length, 1, "shadow pass must issue 1 indexed draw");
assert.ok(!log.renderPasses[1].depthOnly && log.renderPasses[1].desc.depthStencilAttachment && log.renderPasses[1].ended,
  "pass 1 must be HDR color + depth pass");
assert.equal(log.renderPasses[1].scissors.length, 1, "HDR pass must set scissor rect");
assert.equal(log.renderPasses[1].indexedDraws.length, 1, "HDR pass must issue 1 instanced indexed draw");
assert.equal(log.renderPasses[1].indexedDraws[0].instanceCount, 2, "HDR pass must draw 2 instances");
assert.ok(log.renderPasses[2].usesSwapchain && log.renderPasses[2].ended, "pass 2 must target swapchain");
assert.equal(log.renderPasses[2].draws.length, 1, "swapchain pass must issue 1 draw");

assert.equal(log.computePasses.length, 1, "expected 1 compute pass");
assert.ok(log.computePasses[0].ended, "compute pass must be ended");
assert.deepEqual(log.computePasses[0].dispatches, [{ x: 4, y: 1, z: 1 }], "compute dispatch must be (4,1,1)");
assert.equal(log.bufferCopies.length, 1, "expected 1 copyBufferToBuffer");
assert.equal(log.bufferCopies[0].size, 16, "copyBufferToBuffer must copy 16 bytes");
assert.equal(log.submits, 1, "expected 1 queue.submit");
assert.equal(log.destroyedBuffers, 5, "all 5 buffers must be destroyed cleanly by defer");
assert.equal(log.destroyedTextures, 4, "all 4 textures must be destroyed cleanly by defer");

// 5. Verify legacy 2D opcodes (CLEAR + WRITE_BUF + DRAW + SUBMIT) also run cleanly on the same executor
const legacyMock = createStrictMockGpuDevice("bgra8unorm");
const legacyExec = createBloodyWebGpuExecutor(legacyMock.device, legacyMock.ctx, "bgra8unorm");
// One draw per blend code, plus a leading draw before any SET_BLEND that must use BLEND_ALPHA.
const legacyWords = [];
const f32Word = (v) => new Uint32Array(new Float32Array([v]).buffer)[0];
const emit = (op, words) => legacyWords.push(op, words.length * 4, ...words);
emit(WASM_OP.CLEAR_PASS, [0.1, 0.2, 0.3, 1.0].map(f32Word));
emit(WASM_OP.WRITE_BUF, [99, 0, VERT_STRIDE * 6, ...new Array((VERT_STRIDE / 4) * 6).fill(0)]);
emit(WASM_OP.DRAW, [6, 1, 0, 0]);
for (const code of BLEND_CODES) {
  emit(WASM_OP.SET_BLEND, [code]);
  emit(WASM_OP.DRAW, [6, 1, 0, 0]);
}
emit(WASM_OP.SUBMIT, []);

legacyExec.executeBytes(new Uint8Array(new Uint32Array(legacyWords).buffer));
assert.equal(legacyMock.log.renderPasses.length, 1, "legacy 2D path must execute 1 swapchain render pass");
assert.equal(legacyMock.log.renderPasses[0].draws.length, 1 + BLEND_CODES.length, "legacy 2D path must execute every draw");
assert.equal(legacyMock.log.submits, 1, "legacy 2D path must submit once");
assert.deepEqual(
  legacyMock.log.renderPasses[0].pipelines.map((p) => p.desc.fragment.targets[0].blend),
  [BLEND_ALPHA, ...BLEND_CODES].map(blendStateFromCode),
  "SET_BLEND must select the pipeline with the matching blend state",
);
assert.deepEqual(
  legacyMock.log.renderPasses[0].pipelines.map((p) => p.desc.fragment.entryPoint),
  [BLEND_ALPHA, ...BLEND_CODES].map(quadFragmentEntry),
  "SET_BLEND must select the fragment entry point that matches the blend state",
);
for (const p of legacyMock.log.renderPipelines) {
  assert.equal(p.desc.vertex.buffers[0].arrayStride, VERT_STRIDE, "2D pipelines must use the 68-byte vertex");
}
legacyExec.destroy();
executor.destroy();

// 6. The simple, EX, and MRT pipeline opcodes must decode every blend code.
const pipeMock = createStrictMockGpuDevice("bgra8unorm");
const pipeExec = createBloodyWebGpuExecutor(pipeMock.device, pipeMock.ctx, "bgra8unorm");
{
  const words = [];
  const cmd = (op, payload) => words.push(op, payload.length * 4, ...payload);
  const entry = [4, 0x6e69616d]; // length-prefixed "main"
  const attr = [0, 0, 1]; // location 0, offset 0, float32x3
  cmd(WASM_OP.COMPILE_SHADER, [1, 4, 0x6e69616d]);
  let id = 10;
  for (const code of BLEND_CODES) {
    cmd(WASM_OP.CREATE_RENDER_PIPELINE, [id++, 1, 0, 0, 2, 0, code, 12, 1, ...attr, ...entry, ...entry]);
    // depth_compare = 4 (GreaterEqual) sits between depth_only and the vertex stride
    cmd(WASM_OP.CREATE_RENDER_PIPELINE_EX, [id++, 1, 0, 1, 2, code, 0, 0, 0, 1, 1, 0, 4, 12, 1, ...attr, ...entry, ...entry]);
    cmd(WASM_OP.CREATE_RENDER_PIPELINE_MRT, [id++, 1, 2, 0, 3, 0, 2, code, 0, 0, 1, 0, 12, 1, ...attr, ...entry, ...entry]);
  }
  pipeExec.executeBytes(new Uint8Array(new Uint32Array(words).buffer));
}
assert.equal(pipeMock.log.renderPipelines.length, BLEND_CODES.length * 3);
pipeMock.log.renderPipelines.forEach((p, i) => {
  const want = blendStateFromCode(BLEND_CODES[Math.floor(i / 3)]);
  assert.equal(p.desc.fragment.targets.length, i % 3 === 2 ? 2 : 1);
  for (const t of p.desc.fragment.targets) assert.deepEqual(t.blend, want, `pipeline ${i} has the wrong blend state`);
  assert.equal(p.desc.vertex.buffers[0].arrayStride, 12, `pipeline ${i} has the wrong vertex stride`);
  if (i % 3 === 1) assert.equal(p.desc.depthStencil.depthCompare, "greater-equal", "EX pipelines must decode depth_compare");
});
pipeExec.destroy();

// 7. The 2D shader, vertex layout, and blend tables must match the Blood and C sources.
const repo = path.resolve(import.meta.dirname, "../../..");
const readSource = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const section = (src, start, end) => {
  const from = src.indexOf(start);
  assert.ok(from >= 0, `source section not found: ${start}`);
  return src.slice(from, src.indexOf(end, from));
};
const renderSrc = readSource("pkg/render/render.blood");
const wgslMarker = 'pub const render.SHADER_2D_WGSL: str = r#"';
assert.equal(QUAD2D_WGSL, section(renderSrc, wgslMarker, '"#').slice(wgslMarker.length),
  "QUAD2D_WGSL in bloody_web2d.js must be a verbatim copy of render.SHADER_2D_WGSL");

const batchSrc = readSource("pkg/render/batch.blood");
assert.equal(Number(batchSrc.match(/QUAD2D_VERT_STRIDE: u32 = (\d+)u32/)[1]), VERT_STRIDE);
assert.deepEqual(
  [...section(batchSrc, "pub fn render.quad2d_vertex_layout", "\n}\n")
    .matchAll(/location: (\d+)u32, offset: (\d+)u32, format: \.(\w+)/g)]
    .map((m) => ({ shaderLocation: Number(m[1]), offset: Number(m[2]), format: m[3].toLowerCase() })),
  VERT_ATTRIBUTES.map((a) => ({ ...a })),
  "VERT_ATTRIBUTES must match render.quad2d_vertex_layout",
);

const blendNames = {
  Opaque: BLEND_OPAQUE, Alpha: BLEND_ALPHA, Additive: BLEND_ADDITIVE, Premultiplied: BLEND_PREMULTIPLIED, Multiply: BLEND_MULTIPLY,
};
for (const [file, fn] of [
  ["pkg/gpu_api/sim_wasm.blood", "pub fn gpu_api.wasm_blend_code"],
  ["pkg/gpu_native/gpu_native.blood", "priv fn blend_code"],
]) {
  const codes = Object.fromEntries(
    [...section(readSource(file), fn, "\n}\n").matchAll(/\.(\w+) => (\d+)u32/g)].map((m) => [m[1], Number(m[2])]));
  assert.deepEqual(codes, blendNames, `${fn} must match the BLEND_* constants`);
}
assert.deepEqual(
  Object.fromEntries([...section(batchSrc, "pub fn render.quad_fragment_entry", "\n}\n").matchAll(/\.(\w+) => "(\w+)"/g)]
    .map((m) => [blendNames[m[1]], m[2]])),
  Object.fromEntries(BLEND_CODES.map((c) => [c, quadFragmentEntry(c)])),
  "quadFragmentEntry must match render.quad_fragment_entry",
);

// WebGL2 blend calls must use the same factors as the WebGPU blend states.
const glFactor = { "one": "ONE", "dst": "DST_COLOR", "src-alpha": "SRC_ALPHA", "one-minus-src-alpha": "ONE_MINUS_SRC_ALPHA" };
const glNames = new Proxy({}, { get: (_, k) => k });
for (const code of BLEND_CODES) {
  for (const blend of [blendStateFromCode(code), premultipliedOutputBlendState(code)]) {
    const calls = [];
    const gl = new Proxy({
      enable: (c) => calls.push(["enable", c]),
      disable: (c) => calls.push(["disable", c]),
      blendFuncSeparate: (...f) => calls.push(["blendFuncSeparate", ...f]),
    }, { get: (t, k) => t[k] ?? glNames[k] });
    applyGlBlendState(gl, blend);
    assert.deepEqual(calls, blend === undefined
      ? [["disable", "BLEND"]]
      : [["enable", "BLEND"], ["blendFuncSeparate",
          glFactor[blend.color.srcFactor], glFactor[blend.color.dstFactor],
          glFactor[blend.alpha.srcFactor], glFactor[blend.alpha.dstFactor]]]);
  }
}
assert.deepEqual(blendStateFromCode(BLEND_MULTIPLY).color, { srcFactor: "dst", dstFactor: "one-minus-src-alpha", operation: "add" });

console.log(JSON.stringify({
  wasmPath,
  wasmBytes: wasmBytes.length,
  imports: imports.length,
  ecsPoolVerified: true,
  cmdBytes: len,
  shaders: log.shaders.length,
  buffers: log.buffers.length,
  textures: log.textures.length,
  renderPipelines: log.renderPipelines.length,
  computePipelines: log.computePipelines.length,
  bindGroups: log.bindGroups.length,
  renderPasses: log.renderPasses.length,
  computePasses: log.computePasses.length,
  bufferCopies: log.bufferCopies.length,
  submits: log.submits,
  legacy2dVerified: true,
  blendModesVerified: BLEND_CODES.length,
  shader2dParityVerified: true,
}, null, 2));
