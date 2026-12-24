// Check that wasm_smoke has no host imports and that the ECS pool matches serial execution.
// Validate the WebGPU commands against a strict mock GPUDevice.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createBloodyWebGpuExecutor, WASM_OP } from "./bloody_webgpu.js";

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
const legacyBuf = new ArrayBuffer(8 + 16 + 8 + 12 + 40 + 8 + 16 + 8);
const ldv = new DataView(legacyBuf);
let loff = 0;
// OP_CLEAR
ldv.setUint32(loff, WASM_OP.CLEAR_PASS, true); ldv.setUint32(loff + 4, 16, true); loff += 8;
ldv.setFloat32(loff, 0.1, true); ldv.setFloat32(loff + 4, 0.2, true); ldv.setFloat32(loff + 8, 0.3, true); ldv.setFloat32(loff + 12, 1.0, true); loff += 16;
// OP_WRITE_BUF (1 vertex = 40 bytes)
ldv.setUint32(loff, WASM_OP.WRITE_BUF, true); ldv.setUint32(loff + 4, 52, true); loff += 8;
ldv.setUint32(loff, 99, true); ldv.setUint32(loff + 4, 0, true); ldv.setUint32(loff + 8, 40, true); loff += 52;
// OP_DRAW
ldv.setUint32(loff, WASM_OP.DRAW, true); ldv.setUint32(loff + 4, 16, true); loff += 8;
ldv.setUint32(loff, 6, true); ldv.setUint32(loff + 4, 1, true); ldv.setUint32(loff + 8, 0, true); ldv.setUint32(loff + 12, 0, true); loff += 16;
// OP_SUBMIT
ldv.setUint32(loff, WASM_OP.SUBMIT, true); ldv.setUint32(loff + 4, 0, true); loff += 8;

legacyExec.executeBytes(new Uint8Array(legacyBuf, 0, loff));
assert.equal(legacyMock.log.renderPasses.length, 1, "legacy 2D path must execute 1 swapchain render pass");
assert.equal(legacyMock.log.renderPasses[0].draws.length, 1, "legacy 2D path must execute 1 draw");
assert.equal(legacyMock.log.submits, 1, "legacy 2D path must submit once");
legacyExec.destroy();
executor.destroy();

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
}, null, 2));
