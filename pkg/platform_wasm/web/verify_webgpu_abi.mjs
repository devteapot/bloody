import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createBloodyWebGpuExecutor, requestBloodyWebGpuDevice, WASM_OP } from "./bloody_webgpu.js";
import { createBloodyWeb3DRenderer } from "./bloody_web3d.js";
import {
  BLEND_ADDITIVE,
  BLEND_ALPHA,
  BLEND_CODES,
  BLEND_MULTIPLY,
  BLEND_OPAQUE,
  BLEND_PREMULTIPLIED,
  QUAD2D_WGSL,
  SAMPLER_LINEAR_CLAMP,
  VERT_ATTRIBUTES,
  VERT_STRIDE,
  applyGlBlendState,
  blendStateFromCode,
  createBloodyWeb2D,
  premultipliedOutputBlendState,
  quadFragmentEntry,
} from "./bloody_web2d.js";

function parseWgslFunctions(stripped) {
  const fns = new Map();
  const fnRe = /\bfn\s+([A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = fnRe.exec(stripped)) !== null) {
    const name = m[1];
    let i = m.index + m[0].length;
    let parenDepth = 1;
    while (i < stripped.length && parenDepth > 0) {
      if (stripped[i] === "(") parenDepth++;
      else if (stripped[i] === ")") parenDepth--;
      i++;
    }
    while (i < stripped.length && stripped[i] !== "{") i++;
    if (i >= stripped.length) break;
    const bodyStart = i;
    let braceDepth = 1;
    i++;
    while (i < stripped.length && braceDepth > 0) {
      if (stripped[i] === "{") braceDepth++;
      else if (stripped[i] === "}") braceDepth--;
      i++;
    }
    fns.set(name, stripped.slice(bodyStart, i));
    fnRe.lastIndex = i;
  }
  return fns;
}

function extractWgslUsedBindings(code, entryPoints = null) {
  const stripped = code.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const declRe = /@(?:group\(\s*(\d+)\s*\)\s*@binding\(\s*(\d+)\s*\)|binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\))\s*var(?:<[^>]*>)?\s+([A-Za-z_]\w*)\b/g;
  const decls = [];
  let m;
  while ((m = declRe.exec(stripped)) !== null) {
    decls.push({
      group: Number(m[1] ?? m[4]),
      binding: Number(m[2] ?? m[3]),
      name: m[5],
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  if (decls.length === 0) return null;

  let searchText = null;
  if (Array.isArray(entryPoints) && entryPoints.length > 0) {
    const fns = parseWgslFunctions(stripped);
    if (entryPoints.every((ep) => fns.has(ep))) {
      const visited = new Set(entryPoints);
      const queue = [...entryPoints];
      const reachableBodies = [];
      while (queue.length > 0) {
        const cur = queue.shift();
        const body = fns.get(cur);
        reachableBodies.push(body);
        for (const fnName of fns.keys()) {
          if (!visited.has(fnName) && new RegExp(`\\b${fnName}\\b`).test(body)) {
            visited.add(fnName);
            queue.push(fnName);
          }
        }
      }
      searchText = reachableBodies.join("\n");
    }
  }
  if (searchText === null) {
    let withoutDecls = stripped;
    for (let i = decls.length - 1; i >= 0; i--) {
      withoutDecls = withoutDecls.slice(0, decls[i].start) + " " + withoutDecls.slice(decls[i].end);
    }
    searchText = withoutDecls;
  }

  const byGroup = new Map();
  for (const d of decls) {
    if (new RegExp(`\\b${d.name}\\b`).test(searchText)) {
      if (!byGroup.has(d.group)) byGroup.set(d.group, new Set());
      byGroup.get(d.group).add(d.binding);
    }
  }
  return byGroup;
}

function createStrictMockGpuDevice(swapchainFormat = "bgra8unorm", { swapchainWidth = 0, swapchainHeight = 0 } = {}) {
  let nextHandle = 1;
  const log = {
    buffers: [],
    destroyedBuffers: 0,
    writeBuffers: [],
    textures: [],
    destroyedTextures: 0,
    writeTextures: [],
    externalImageCopies: [],
    samplers: [],
    shaders: [],
    renderPipelines: [],
    computePipelines: [],
    bindGroups: [],
    renderPasses: [],
    computePasses: [],
    bufferCopies: [],
    textureCopies: [],
    timeline: [],
    submits: 0,
  };

  const swapchainTexture = {
    __kind: "swapchainTexture",
    width: swapchainWidth,
    height: swapchainHeight,
    format: swapchainFormat,
    createView() {
      return {
        __kind: "textureView",
        isSwapchain: true,
        width: swapchainWidth,
        height: swapchainHeight,
        format: swapchainFormat,
      };
    },
  };

  const ctx = {
    getCurrentTexture() {
      return swapchainTexture;
    },
  };

  const queue = {
    writeBuffer(buffer, bufferOffset, data, dataOffset, size) {
      assert.equal(buffer?.__kind, "buffer", "writeBuffer requires valid GPUBuffer");
      assert.ok(!buffer.destroyed, "writeBuffer called on destroyed buffer");
      const byteLength = size !== undefined ? size : data.byteLength;
      assert.equal(bufferOffset % 4, 0, `writeBuffer offset must be 4-byte aligned, got ${bufferOffset}`);
      assert.equal(byteLength % 4, 0, `writeBuffer byteLength must be 4-byte aligned, got ${byteLength}`);
      assert.ok(bufferOffset >= 0 && bufferOffset + byteLength <= buffer.size,
        `writeBuffer out of bounds: off=${bufferOffset} len=${byteLength} size=${buffer.size}`);
      const src = data instanceof ArrayBuffer
        ? new Uint8Array(data, dataOffset || 0, byteLength)
        : new Uint8Array(data.buffer, data.byteOffset + (dataOffset || 0), byteLength);
      buffer.bytes.set(src, bufferOffset);
      log.writeBuffers.push({ id: buffer.id, offset: bufferOffset, byteLength });
    },
    writeTexture(dest, data, layout, size) {
      assert.equal(dest?.texture?.__kind, "texture", "writeTexture requires valid GPUTexture");
      assert.ok(!dest.texture.destroyed, "writeTexture called on destroyed texture");
      assert.ok((dest.texture.usage & 0x0002) !== 0, "writeTexture target lacks COPY_DST usage");
      assert.ok(layout.bytesPerRow > 0 && (layout.rowsPerImage === undefined || layout.rowsPerImage > 0),
        "writeTexture requires valid layout");
      assert.ok(Array.isArray(size) && size.length >= 2, "writeTexture requires size");
      log.writeTextures.push({
        id: dest.texture.id,
        mipLevel: dest.mipLevel ?? 0,
        byteLength: data.byteLength,
        bytesPerRow: layout.bytesPerRow,
        rowsPerImage: layout.rowsPerImage,
        size,
        firstPixel: data.byteLength >= 4 ? [data[0], data[1], data[2], data[3]] : null,
      });
      log.timeline.push({ kind: "writeTexture", id: dest.texture.id, size });
    },
    copyExternalImageToTexture(src, dst, size) {
      assert.equal(dst?.texture?.__kind, "texture", "copyExternalImageToTexture requires valid GPUTexture");
      assert.ok(!dst.texture.destroyed, "copyExternalImageToTexture called on destroyed texture");
      assert.ok(src?.source, "copyExternalImageToTexture requires source");
      log.externalImageCopies.push({ id: dst.texture.id, source: src.source, premultipliedAlpha: dst.premultipliedAlpha, size });
    },
    submit(commandBuffers) {
      assert.ok(Array.isArray(commandBuffers) && commandBuffers.length > 0, "queue.submit requires non-empty commandBuffers");
      for (const cb of commandBuffers) {
        assert.equal(cb?.__kind, "commandBuffer", "submit item must be GPUCommandBuffer");
        for (const res of cb.usedResources || []) {
          assert.ok(!res.destroyed, `resource ${res.__kind}#${res.id} destroyed before queue.submit`);
        }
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
        bytes: new Uint8Array(desc.size),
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
        layers: desc.size[2] ?? 1,
        format: desc.format,
        usage: desc.usage,
        mipLevelCount: desc.mipLevelCount ?? 1,
        sampleCount: desc.sampleCount ?? 1,
        destroyed: false,
        createView(viewDesc) {
          assert.ok(!this.destroyed, "createView called on destroyed texture");
          const baseMipLevel = viewDesc?.baseMipLevel ?? 0;
          const mipLevelCount = viewDesc?.mipLevelCount ?? (this.mipLevelCount - baseMipLevel);
          const baseArrayLayer = viewDesc?.baseArrayLayer ?? 0;
          const arrayLayerCount = viewDesc?.arrayLayerCount ?? (this.layers - baseArrayLayer);
          return {
            __kind: "textureView",
            isSwapchain: false,
            textureId: this.id,
            texture: this,
            width: this.width,
            height: this.height,
            format: this.format,
            dimension: viewDesc?.dimension ?? "2d",
            baseMipLevel,
            mipLevelCount,
            baseArrayLayer,
            arrayLayerCount,
            aspect: viewDesc?.aspect ?? "all",
          };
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
      let autoLayouts = null;
      if (desc.layout === "auto") {
        if (!isDepthOnly && desc.fragment.module === desc.vertex.module) {
          autoLayouts = extractWgslUsedBindings(desc.vertex.module.code, [
            desc.vertex.entryPoint,
            desc.fragment.entryPoint,
          ]);
        } else {
          autoLayouts = extractWgslUsedBindings(desc.vertex.module.code, [desc.vertex.entryPoint]);
          if (!isDepthOnly) {
            const fragLayouts = extractWgslUsedBindings(desc.fragment.module.code, [desc.fragment.entryPoint]);
            if (fragLayouts) {
              if (!autoLayouts) autoLayouts = new Map();
              for (const [g, set] of fragLayouts) {
                if (!autoLayouts.has(g)) autoLayouts.set(g, new Set());
                for (const b of set) autoLayouts.get(g).add(b);
              }
            }
          }
        }
      }
      const pipe = {
        __kind: "renderPipeline",
        id: nextHandle++,
        desc,
        isDepthOnly,
        autoLayouts,
        getBindGroupLayout(index) {
          assert.ok(Number.isInteger(index) && index >= 0);
          const bindings = autoLayouts ? (autoLayouts.get(index) || new Set()) : null;
          return { __kind: "bindGroupLayout", ownerKind: "render", ownerId: pipe.id, index, bindings };
        },
      };
      log.renderPipelines.push(pipe);
      return pipe;
    },
    createComputePipeline(desc) {
      assert.equal(desc?.compute?.module?.__kind, "shaderModule", "computePipeline compute.module must be GPUShaderModule");
      assert.ok(typeof desc.compute.entryPoint === "string" && desc.compute.entryPoint.length > 0);
      const autoLayouts = desc.layout === "auto"
        ? extractWgslUsedBindings(desc.compute.module.code, [desc.compute.entryPoint])
        : null;
      const pipe = {
        __kind: "computePipeline",
        id: nextHandle++,
        desc,
        autoLayouts,
        getBindGroupLayout(index) {
          assert.ok(Number.isInteger(index) && index >= 0);
          const bindings = autoLayouts ? (autoLayouts.get(index) || new Set()) : null;
          return { __kind: "bindGroupLayout", ownerKind: "compute", ownerId: pipe.id, index, bindings };
        },
      };
      log.computePipelines.push(pipe);
      return pipe;
    },
    createBindGroup(desc) {
      assert.equal(desc?.layout?.__kind, "bindGroupLayout", "createBindGroup requires GPUBindGroupLayout");
      assert.ok(Array.isArray(desc.entries), "createBindGroup requires entries array");
      const allowedBindings = desc.layout.bindings instanceof Set
        ? desc.layout.bindings
        : Array.isArray(desc.layout.entries)
          ? new Set(desc.layout.entries.map((e) => e.binding))
          : null;
      const seenBindings = new Set();
      for (const e of desc.entries) {
        assert.ok(Number.isInteger(e.binding) && e.binding >= 0);
        if (allowedBindings) {
          assert.ok(allowedBindings.has(e.binding),
            `binding index ${e.binding} not present in the bind group layout`);
        }
        seenBindings.add(e.binding);
        if (e.resource?.buffer) {
          assert.equal(e.resource.buffer.__kind, "buffer");
          assert.ok(!e.resource.buffer.destroyed, "bindGroup references destroyed buffer");
        } else {
          assert.ok(
            e.resource?.__kind === "textureView" || e.resource?.__kind === "sampler",
            `invalid bindGroup resource: ${JSON.stringify(e.resource)}`,
          );
          if (
            e.resource?.__kind === "textureView" &&
            e.resource.format?.includes("depth") &&
            e.resource.format?.includes("stencil")
          ) {
            assert.ok(
              e.resource.aspect === "depth-only" || e.resource.aspect === "stencil-only",
              `depth-stencil texture view bound for sampling must select a single aspect, got "${e.resource.aspect}"`,
            );
          }
        }
      }
      if (allowedBindings) {
        for (const req of allowedBindings) {
          assert.ok(seenBindings.has(req), `bind group missing required layout binding ${req}`);
        }
      }
      const bg = { __kind: "bindGroup", id: nextHandle++, layout: desc.layout, entries: desc.entries };
      log.bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder() {
      let finished = false;
      let activePass = null;
      const usedResources = new Set();
      return {
        beginRenderPass(desc) {
          assert.ok(!finished, "cannot beginRenderPass on finished encoder");
          assert.equal(activePass, null, "overlapping pass on command encoder");
          assert.ok(Array.isArray(desc.colorAttachments), "renderPass requires colorAttachments array");
          assert.ok(
            desc.colorAttachments.length > 0 || desc.depthStencilAttachment,
            "renderPass requires color attachment or depthStencilAttachment",
          );
          let passW = 0;
          let passH = 0;
          for (const ca of desc.colorAttachments) {
            assert.equal(ca.view?.__kind, "textureView", "colorAttachment.view must be GPUTextureView");
            if (ca.view.texture) {
              assert.ok((ca.view.texture.usage & 0x0010) !== 0, "color attachment lacks RENDER_ATTACHMENT usage");
              assert.equal(ca.view.dimension, "2d", "color attachment view must have dimension '2d'");
              assert.equal(ca.view.mipLevelCount, 1, `color attachment mipLevelCount must be 1, got ${ca.view.mipLevelCount}`);
              assert.equal(ca.view.arrayLayerCount, 1, `color attachment arrayLayerCount must be 1, got ${ca.view.arrayLayerCount}`);
              usedResources.add(ca.view.texture);
            }
            if (ca.resolveTarget) {
              if (ca.resolveTarget.texture) {
                assert.equal(ca.resolveTarget.dimension, "2d", "resolveTarget view must have dimension '2d'");
                assert.equal(ca.resolveTarget.mipLevelCount, 1, `resolveTarget mipLevelCount must be 1, got ${ca.resolveTarget.mipLevelCount}`);
                assert.equal(ca.resolveTarget.arrayLayerCount, 1, `resolveTarget arrayLayerCount must be 1, got ${ca.resolveTarget.arrayLayerCount}`);
                usedResources.add(ca.resolveTarget.texture);
              }
              if (ca.resolveTarget.format && ca.view.format) {
                assert.equal(ca.view.format, ca.resolveTarget.format,
                  `MSAA color attachment format ${ca.view.format} must match resolveTarget format ${ca.resolveTarget.format}`);
              }
            }
            if (passW === 0 && ca.view.width > 0) {
              passW = ca.view.width;
              passH = ca.view.height;
            }
          }
          if (desc.depthStencilAttachment) {
            const dsa = desc.depthStencilAttachment;
            assert.equal(dsa.view?.__kind, "textureView");
            if (dsa.view.texture) {
              assert.ok((dsa.view.texture.usage & 0x0010) !== 0, "depth attachment lacks RENDER_ATTACHMENT usage");
              assert.equal(dsa.view.dimension, "2d", "depth attachment view must have dimension '2d'");
              assert.equal(dsa.view.mipLevelCount, 1, `depth attachment mipLevelCount must be 1, got ${dsa.view.mipLevelCount}`);
              assert.equal(dsa.view.arrayLayerCount, 1, `depth attachment arrayLayerCount must be 1, got ${dsa.view.arrayLayerCount}`);
              assert.equal(dsa.view.aspect, "all", `depth attachment aspect must be 'all', got ${dsa.view.aspect}`);
              usedResources.add(dsa.view.texture);
            }
            if (passW === 0 && dsa.view.width > 0) {
              passW = dsa.view.width;
              passH = dsa.view.height;
            }
            if (dsa.view.format && dsa.view.format.includes("stencil")) {
              assert.ok(dsa.stencilLoadOp === "clear" || dsa.stencilLoadOp === "load",
                "stencilLoadOp must be set for depth-stencil format");
              assert.ok(dsa.stencilStoreOp === "store" || dsa.stencilStoreOp === "discard",
                "stencilStoreOp must be set for depth-stencil format");
            }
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
            indirectDraws: [],
            indexedIndirectDraws: [],
            ended: false,
          };
          log.renderPasses.push(rec);
          log.timeline.push({
            kind: "renderPass",
            loadOp: desc.colorAttachments[0]?.loadOp ?? null,
            texId: desc.colorAttachments[0]?.view?.textureId ?? null,
            isSwapchain: rec.usesSwapchain,
          });
          activePass = rec;
          return {
            setPipeline(pipe) {
              assert.ok(!rec.ended, "setPipeline after pass.end()");
              assert.equal(pipe?.__kind, "renderPipeline");
              if (!pipe.isDepthOnly && desc.colorAttachments.length > 0) {
                assert.equal(pipe.desc.fragment.targets.length, desc.colorAttachments.length,
                  "pipeline target count must match render pass colorAttachments");
                for (let i = 0; i < desc.colorAttachments.length; i++) {
                  const attFmt = desc.colorAttachments[i].view.format;
                  const targetFmt = pipe.desc.fragment.targets[i].format;
                  if (attFmt) {
                    assert.equal(targetFmt, attFmt,
                      `pipeline target format ${targetFmt} does not match color attachment format ${attFmt}`);
                  }
                }
              }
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
              usedResources.add(buf);
              rec.vertexBuffers.push({ slot, bufId: buf.id, offset, size });
            },
            setIndexBuffer(buf, fmt, offset = 0, size) {
              assert.ok(!rec.ended, "setIndexBuffer after pass.end()");
              assert.equal(buf?.__kind, "buffer");
              assert.ok(fmt === "uint16" || fmt === "uint32");
              usedResources.add(buf);
              rec.indexBuffers.push({ bufId: buf.id, fmt, offset, size });
            },
            setScissorRect(x, y, w, h) {
              assert.ok(!rec.ended, "setScissorRect after pass.end()");
              if (passW > 0 && passH > 0) {
                assert.ok(x >= 0 && y >= 0 && x + w <= passW && y + h <= passH,
                  `scissor (${x},${y},${w},${h}) exceeds render target (${passW}x${passH})`);
              }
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
            drawIndirect(buf, offset) {
              assert.ok(!rec.ended, "drawIndirect after pass.end()");
              assert.ok(rec.pipelines.length > 0, "drawIndirect without active render pipeline");
              assert.equal(buf?.__kind, "buffer");
              usedResources.add(buf);
              rec.indirectDraws.push({ bufId: buf.id, offset });
            },
            drawIndexedIndirect(buf, offset) {
              assert.ok(!rec.ended, "drawIndexedIndirect after pass.end()");
              assert.ok(rec.pipelines.length > 0, "drawIndexedIndirect without active render pipeline");
              assert.equal(buf?.__kind, "buffer");
              usedResources.add(buf);
              rec.indexedIndirectDraws.push({ bufId: buf.id, offset });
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
              const activePipe = rec.pipelines[rec.pipelines.length - 1];
              if (activePipe.desc?.compute?.module?.code?.includes("struct MergeParams")) {
                const bg0 = rec.bindGroups.findLast((b) => b.index === 0)?.bg;
                assert.ok(bg0, "MergeParams dispatch requires bind group 0");
                const wordsBuf = bg0.entries.find((e) => e.binding === 0).resource.buffer;
                const paramsBuf = bg0.entries.find((e) => e.binding === 1).resource.buffer;
                const wDv = new DataView(wordsBuf.bytes.buffer, wordsBuf.bytes.byteOffset, wordsBuf.bytes.byteLength);
                const pDv = new DataView(paramsBuf.bytes.buffer, paramsBuf.bytes.byteOffset, paramsBuf.bytes.byteLength);
                const w0 = wDv.getUint32(0, true);
                const w1 = wDv.getUint32(4, true);
                wDv.setUint32(0, ((w0 & pDv.getUint32(0, true)) | pDv.getUint32(4, true)) >>> 0, true);
                wDv.setUint32(4, ((w1 & pDv.getUint32(8, true)) | pDv.getUint32(12, true)) >>> 0, true);
              }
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
          dst.bytes.set(src.bytes.subarray(srcOff, srcOff + size), dstOff);
          log.bufferCopies.push({ srcId: src.id, srcOff, dstId: dst.id, dstOff, size });
        },
        copyTextureToTexture(src, dst, size) {
          assert.ok(!finished, "copyTextureToTexture on finished encoder");
          assert.equal(activePass, null, "copyTextureToTexture inside active pass");
          assert.equal(src?.texture?.__kind, "texture");
          assert.equal(dst?.texture?.__kind, "texture");
          assert.ok(!src.texture.destroyed && !dst.texture.destroyed);
          assert.ok((src.texture.usage & 0x0001) !== 0, "copyTextureToTexture src lacks COPY_SRC usage");
          assert.ok((dst.texture.usage & 0x0002) !== 0, "copyTextureToTexture dst lacks COPY_DST usage");
          usedResources.add(src.texture);
          usedResources.add(dst.texture);
          log.textureCopies.push({ srcId: src.texture.id, dstId: dst.texture.id, size });
          log.timeline.push({ kind: "copyTexture", srcId: src.texture.id, dstId: dst.texture.id, size });
        },
        finish() {
          assert.ok(!finished, "double finish() on encoder");
          assert.equal(activePass, null, "finish() called while pass is still open");
          finished = true;
          return { __kind: "commandBuffer", id: nextHandle++, usedResources };
        },
      };
    },
  };

  return { device, ctx, log };
}

const wasmPath = process.argv[2] ?? path.resolve(import.meta.dirname, "wasm_smoke.wasm");
const wasmBytes = fs.readFileSync(wasmPath);
const wasmMod = new WebAssembly.Module(wasmBytes);
const imports = WebAssembly.Module.imports(wasmMod);
assert.equal(imports.length, 0, `expected 0 Wasm imports, got ${JSON.stringify(imports)}`);

const instance = new WebAssembly.Instance(wasmMod, {});
const exp = instance.exports;
if (typeof exp.__wasm_call_ctors === "function") exp.__wasm_call_ctors();

assert.equal(exp.verify_ecs_pool(), 1, "the single-threaded ECS pool must match serial integration");

const ok = exp.run_unified_3d_compute_frame() >>> 0;
assert.equal(ok, 1, "run_unified_3d_compute_frame() must return 1");

const ptr = exp.cmd_ptr() >>> 0;
const len = exp.cmd_len() >>> 0;
assert.ok(ptr > 0 && len > 0, `expected non-empty command buffer, got ptr=${ptr} len=${len}`);

const { device, ctx, log } = createStrictMockGpuDevice("bgra8unorm");
const executor = createBloodyWebGpuExecutor(device, ctx, "bgra8unorm");
executor.execute(exp.memory, ptr, len);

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
assert.ok(
  log.samplers.some((s) => s.desc.magFilter === "linear" && s.desc.minFilter === "linear" && s.desc.mipmapFilter === "linear"),
  "linear sampler must set mipmapFilter: 'linear'",
);
assert.ok(
  log.samplers.some((s) => s.desc.magFilter === "nearest" && s.desc.minFilter === "nearest" && s.desc.mipmapFilter === "nearest"),
  "nearest sampler must set mipmapFilter: 'nearest'",
);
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

const legacyMock = createStrictMockGpuDevice("bgra8unorm");
const legacyExec = createBloodyWebGpuExecutor(legacyMock.device, legacyMock.ctx, "bgra8unorm");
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

const pipeMock = createStrictMockGpuDevice("bgra8unorm");
const pipeExec = createBloodyWebGpuExecutor(pipeMock.device, pipeMock.ctx, "bgra8unorm");
{
  const words = [];
  const cmd = (op, payload) => words.push(op, payload.length * 4, ...payload);
  const entry = [4, 0x6e69616d];
  const attr = [0, 0, 1];
  cmd(WASM_OP.COMPILE_SHADER, [1, 0, 4, 0x6e69616d]);
  let id = 10;
  for (const code of BLEND_CODES) {
    cmd(WASM_OP.CREATE_RENDER_PIPELINE, [id++, 1, 0, 0, 2, 0, code, 12, 1, ...attr, ...entry, ...entry]);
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

const repo = path.resolve(import.meta.dirname, "../../..");
const readSource = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const section = (src, start, end) => {
  const from = src.indexOf(start);
  assert.ok(from >= 0, `source section not found: ${start}`);
  return src.slice(from, src.indexOf(end, from));
};

// Full GPU opcode parity check: every WASM_OP_* constant in pkg/gpu_api/ vs bloody_webgpu.js.
function verifyWasmOpcodeParity() {
  const gpuApiDir = path.join(repo, "pkg/gpu_api");
  const bloodFiles = fs.readdirSync(gpuApiDir).filter((f) => f.endsWith(".blood")).sort();
  const bloodOps = new Map();
  const bloodByVal = new Map();
  const constRe = /^\s*pub\s+const\s+gpu_api\.WASM_OP_([A-Z0-9_]+)\s*:\s*u32\s*=\s*(0x[0-9a-fA-F]+|\d+)u32\b/;

  for (const file of bloodFiles) {
    const src = fs.readFileSync(path.join(gpuApiDir, file), "utf8");
    for (const rawLine of src.split("\n")) {
      const line = rawLine.replace(/\/\/.*$/, "");
      const m = line.match(constRe);
      if (!m) continue;
      const name = m[1];
      const val = Number(m[2]);
      assert.ok(!bloodOps.has(name), `Duplicate Blood opcode constant gpu_api.WASM_OP_${name} in ${file}`);
      assert.ok(!bloodByVal.has(val), `Duplicate Blood opcode value ${val} (${bloodByVal.get(val)} vs ${name}) in ${file}`);
      bloodOps.set(name, val);
      bloodByVal.set(val, name);
    }
  }
  assert.ok(bloodOps.size >= 49, `Expected at least 49 GPU opcodes in pkg/gpu_api/, found ${bloodOps.size}`);

  const webgpuSrc = readSource("pkg/platform_wasm/web/bloody_webgpu.js");
  const jsBlock = section(webgpuSrc, "export const WASM_OP = Object.freeze({", "});");
  const jsOps = new Map();
  const jsByVal = new Map();
  for (const rawLine of jsBlock.split("\n").slice(1)) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^([A-Z0-9_]+)\s*:\s*(0x[0-9a-fA-F]+|\d+)\s*,?$/);
    assert.ok(m, `Unexpected entry in bloody_webgpu.js WASM_OP table: "${line}"`);
    const name = m[1];
    const val = Number(m[2]);
    assert.ok(!jsOps.has(name), `Duplicate JS opcode key WASM_OP.${name} in bloody_webgpu.js`);
    assert.ok(!jsByVal.has(val), `Duplicate JS opcode value ${val} (${jsByVal.get(val)} vs ${name}) in bloody_webgpu.js`);
    jsOps.set(name, val);
    jsByVal.set(val, name);
  }

  const runtimeEntries = Object.entries(WASM_OP);
  assert.equal(runtimeEntries.length, jsOps.size, "Runtime WASM_OP export count must match bloody_webgpu.js source");
  for (const [k, v] of runtimeEntries) {
    assert.equal(jsOps.get(k), v, `Runtime WASM_OP.${k} (${v}) must match parsed source (${jsOps.get(k)})`);
  }

  const diffs = [];
  for (const [name, bVal] of bloodOps) {
    if (!jsOps.has(name)) {
      const sameVal = jsByVal.get(bVal);
      diffs.push(
        sameVal
          ? `renamed/missing opcode: pkg/gpu_api has WASM_OP_${name}=${bVal}, bloody_webgpu.js has ${sameVal}=${bVal}`
          : `missing in bloody_webgpu.js: WASM_OP_${name}=${bVal}`,
      );
    } else if (jsOps.get(name) !== bVal) {
      diffs.push(`value mismatch for ${name}: pkg/gpu_api=${bVal}, bloody_webgpu.js=${jsOps.get(name)}`);
    }
  }
  for (const [name, jVal] of jsOps) {
    if (!bloodOps.has(name)) {
      const sameVal = bloodByVal.get(jVal);
      if (!sameVal || jsOps.has(sameVal)) {
        diffs.push(`extra in bloody_webgpu.js: WASM_OP.${name}=${jVal} (not declared in pkg/gpu_api/)`);
      }
    }
  }

  // Verify every declared opcode has a switch case in bloody_webgpu.js and no unknown case exists.
  const handledCases = new Set(
    [...webgpuSrc.matchAll(/\bcase\s+WASM_OP\.([A-Z0-9_]+)\s*:/g)].map((m) => m[1]),
  );
  for (const name of bloodOps.keys()) {
    if (!handledCases.has(name)) {
      diffs.push(`unhandled opcode in bloody_webgpu.js executor switch: WASM_OP.${name}`);
    }
  }
  for (const name of handledCases) {
    if (!jsOps.has(name)) {
      diffs.push(`switch case references unknown opcode in bloody_webgpu.js: WASM_OP.${name}`);
    }
  }

  assert.equal(diffs.length, 0, `GPU opcode parity failed between pkg/gpu_api/ and bloody_webgpu.js:\n  - ${diffs.join("\n  - ")}`);
  return bloodOps.size;
}

const verifiedOpcodeCount = verifyWasmOpcodeParity();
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

// 8. Regression tests for S8-67..S8-78 (WebGPU & Web2D)
class CmdBuilder {
  constructor() { this.chunks = []; }
  op(code, buildFn) {
    const p = [];
    const w = {
      u: (v) => { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v >>> 0, true); p.push(new Uint8Array(b)); return w; },
      q: (v) => { const b = new ArrayBuffer(8); const dv = new DataView(b); dv.setUint32(0, v >>> 0, true); dv.setUint32(4, Math.floor(v / 4294967296) >>> 0, true); p.push(new Uint8Array(b)); return w; },
      f: (v) => { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, v, true); p.push(new Uint8Array(b)); return w; },
      s: (str) => { const u = new TextEncoder().encode(str); w.u(u.length); p.push(u); return w; },
      raw: (arr) => { p.push(arr instanceof Uint8Array ? arr : new Uint8Array(arr)); return w; },
    };
    if (buildFn) buildFn(w);
    const plen = p.reduce((acc, c) => acc + c.byteLength, 0);
    const hdr = new Uint8Array(8);
    const dv = new DataView(hdr.buffer);
    dv.setUint32(0, code, true);
    dv.setUint32(4, plen, true);
    this.chunks.push(hdr, ...p);
    return this;
  }
  bytes() {
    const total = this.chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of this.chunks) { out.set(c, off); off += c.byteLength; }
    return out;
  }
}

// S8-67: DRAW_INDIRECT and DRAW_INDEXED_INDIRECT (with pending bind group flushed)
{
  const m = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s("vs/fs"))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(9).q(20).q(0x108))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(1).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.DRAW_INDIRECT, (p) => p.u(9).q(0))
    .op(WASM_OP.DRAW_INDEXED_INDIRECT, (p) => p.u(9).q(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  assert.equal(m.log.renderPasses[0].indirectDraws.length, 1, "S8-67: drawIndirect must execute");
  assert.equal(m.log.renderPasses[0].indexedIndirectDraws.length, 1, "S8-67: drawIndexedIndirect must execute");
  ex.destroy();
}

// S8-68: Cube and 1-layer 2D array texture views receive their dimension
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s("wgsl"))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(1).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.CREATE_TEXTURE_ARRAY, (p) => p.u(6).u(4).u(4).u(6).u(2).u(0).q(6).u(1).u(1)) // cube
    .op(WASM_OP.CREATE_TEXTURE_ARRAY, (p) => p.u(7).u(4).u(4).u(1).u(1).u(0).q(6).u(1).u(1)) // 1-layer 2d-array
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(1).u(2).u(0).u(2).u(6).q(0).q(0).u(1).u(2).u(7).q(0).q(0))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  const bgEntries = m.log.bindGroups[0].entries;
  assert.equal(bgEntries[0].resource.dimension, "cube", "S8-68: cube texture view must pass dimension='cube'");
  assert.equal(bgEntries[1].resource.dimension, "2d-array", "S8-68: 1-layer array texture view must pass dimension='2d-array'");
  ex.destroy();
}

// S8-69: depth24plus-stencil8 sets stencilLoadOp/stencilStoreOp across FULL, MSAA, and MRT passes
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(5).u(16).u(16).u(0).q(0x10).u(1).u(1))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(6).u(16).u(16).u(10).q(0x10).u(1).u(1)) // depth24plus-stencil8
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(7).u(16).u(16).u(0).q(0x10).u(1).u(4)) // MSAA color
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(8).u(16).u(16).u(10).q(0x10).u(1).u(4)) // MSAA depth24plus-stencil8
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(5).u(0).u(0).f(0).f(0).f(0).f(1).u(1).u(6).u(0).u(0).f(1).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(7).u(5).u(0).u(0).f(0).f(0).f(0).f(1).u(1).u(8).u(1).u(0).f(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_MRT, (p) => p.u(1).u(0).u(0).u(5).f(0).f(0).f(0).f(1).u(1).u(6).u(0).u(1).f(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  assert.equal(m.log.renderPasses.length, 3);
  assert.equal(m.log.renderPasses[0].desc.depthStencilAttachment.stencilLoadOp, "clear");
  assert.equal(m.log.renderPasses[0].desc.depthStencilAttachment.stencilStoreOp, "store");
  assert.equal(m.log.renderPasses[1].desc.depthStencilAttachment.stencilLoadOp, "load");
  assert.equal(m.log.renderPasses[2].desc.depthStencilAttachment.stencilStoreOp, "discard");
  ex.destroy();
}

// S8-70 & S8-74: WRITE_BUF 6-byte padded write + reject dataLen past payload
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(9).q(6).q(0x18))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(9).u(0).u(6).raw([0, 0, 1, 0, 2, 0]));
  ex.executeBytes(b.bytes());
  assert.deepEqual([...ex.resources.buffers.get(9).bytes], [0, 0, 1, 0, 2, 0, 0, 0],
    "S8-70: 6-byte write must align cleanly into 8-byte GPU buffer");

  const bad = new CmdBuilder()
    .op(WASM_OP.WRITE_BUF, (p) => p.u(9).u(0).u(24).u(1));
  assert.throws(() => ex.executeBytes(bad.bytes()), /exceeds payload/, "S8-74: dataLen > plen-12 must throw");
  ex.destroy();
}

// S8-71: DESTROY_BUFFER after END_RENDER_PASS and before SUBMIT defers destroy until after submit
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s("wgsl"))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(9).q(64).q(0x28))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(1).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_VERTEX_BUFFER, (p) => p.u(0).u(9).q(0).q(0))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.DESTROY_BUFFER, (p) => p.u(9))
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  assert.equal(m.log.submits, 1);
  assert.equal(m.log.destroyedBuffers, 1, "S8-71: buffer must be destroyed after submit");
  ex.destroy();
}

// S8-72: requestBloodyWebGpuDevice requests supported compression and timestamp features
{
  let capturedDesc = null;
  const fakeAdapter = {
    features: new Set(["texture-compression-bc", "timestamp-query", "unrelated-feature"]),
    async requestDevice(desc) { capturedDesc = desc; return {}; },
  };
  await requestBloodyWebGpuDevice(fakeAdapter);
  assert.deepEqual(capturedDesc, { requiredFeatures: ["texture-compression-bc", "timestamp-query"] },
    "S8-72: must request adapter-supported compression and timestamp features");
}

// S8-73: WRITE_TEX_MIP rounds small BC mip copy sizes up to 4x4 block size
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(6).u(4).u(4).u(11).q(6).u(3).u(1)); // bc1-rgba-unorm
  for (const [lvl, s] of [[0, 4], [1, 2], [2, 1]]) {
    b.op(WASM_OP.WRITE_TEX_MIP, (p) => p.u(6).u(lvl).u(0).u(s).u(s).u(8).u(8).raw(new Uint8Array(8)));
  }
  ex.executeBytes(b.bytes());
  assert.equal(m.log.writeTextures.length, 3);
  for (const wt of m.log.writeTextures) {
    assert.deepEqual(wt.size, [4, 4, 1], "S8-73: BC mip copy size must round up to 4x4");
    assert.equal(wt.rowsPerImage, 1, "S8-73: BC rowsPerImage must be block rows");
  }
  ex.destroy();
}

// S8-75, S8-76, S8-77, S8-78 on bloody_webgpu.js legacy 2D executor
{
  // T1: main -> RT -> main again flushes main before RT and resumes with load
  const m1 = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const ex1 = createBloodyWebGpuExecutor(m1.device, m1.ctx, "bgra8unorm");
  const verts = new Uint8Array(VERT_STRIDE * 12);
  const b1 = new CmdBuilder()
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(verts.byteLength).raw(verts))
    .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
    .op(WASM_OP.BEGIN_RT, (p) => p.u(77).u(8).u(8).f(1).f(0).f(0).f(0.5))
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
    .op(WASM_OP.END_RT)
    .op(WASM_OP.SET_SCISSOR, (p) => p.u(0).u(0).u(128).u(128))
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(6).u(0))
    .op(WASM_OP.SUBMIT);
  ex1.executeBytes(b1.bytes());
  assert.equal(m1.log.renderPasses.length, 3, "S8-75: main pre-RT, RT, and main post-RT passes must all run");
  assert.equal(m1.log.renderPasses[0].usesSwapchain, true);
  assert.equal(m1.log.renderPasses[0].desc.colorAttachments[0].loadOp, "clear");
  assert.equal(m1.log.renderPasses[1].usesSwapchain, false);
  assert.deepEqual(m1.log.renderPasses[1].desc.colorAttachments[0].clearValue, { r: 0.5, g: 0, b: 0, a: 0.5 },
    "S8-78: RT clear must premultiply RGB by alpha");
  assert.equal(m1.log.renderPasses[2].usesSwapchain, true);
  assert.equal(m1.log.renderPasses[2].desc.colorAttachments[0].loadOp, "load",
    "S8-75: post-RT main pass must resume with loadOp='load'");
  assert.deepEqual(m1.log.renderPasses[2].scissors[0], { x: 0, y: 0, w: 64, h: 64 },
    "S8-78: scissor exceeding swapchain must be clamped");
  ex1.destroy();

  // T2: two legacy WRITE_BUF + DRAW calls must use distinct offsets
  const m2 = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const ex2 = createBloodyWebGpuExecutor(m2.device, m2.ctx, "bgra8unorm");
  const quadBytes = new Uint8Array(VERT_STRIDE * 6);
  const b2 = new CmdBuilder()
    .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(quadBytes.byteLength).raw(quadBytes))
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(2).u(0).u(quadBytes.byteLength).raw(quadBytes))
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
    .op(WASM_OP.SUBMIT);
  ex2.executeBytes(b2.bytes());
  assert.equal(m2.log.writeBuffers.length, 2);
  assert.equal(m2.log.writeBuffers[0].offset, 0);
  assert.equal(m2.log.writeBuffers[1].offset, quadBytes.byteLength, "S8-76: second write must append at non-zero offset");
  assert.deepEqual(m2.log.renderPasses[0].vertexBuffers.map((v) => v.offset), [0, quadBytes.byteLength],
    "S8-76: each draw must bind its own vertex buffer offset");
  ex2.destroy();

  // T3: second SUBMIT without CLEAR must present with loadOp='load'
  const m3 = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const ex3 = createBloodyWebGpuExecutor(m3.device, m3.ctx, "bgra8unorm");
  const b3 = new CmdBuilder()
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(verts.byteLength).raw(verts))
    .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
    .op(WASM_OP.SUBMIT)
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(6).u(0))
    .op(WASM_OP.SUBMIT);
  ex3.executeBytes(b3.bytes());
  assert.equal(m3.log.renderPasses.length, 2, "S8-77: second submit must execute");
  assert.equal(m3.log.renderPasses[0].desc.colorAttachments[0].loadOp, "clear");
  assert.equal(m3.log.renderPasses[1].desc.colorAttachments[0].loadOp, "load",
    "S8-77: second submit without clear must use loadOp='load'");
  ex3.destroy();
}

// S8-75..S8-78 on bloody_web2d.js (WebGPU + WebGL2 backends)
{
  const prevNav = globalThis.navigator;
  const prevStage = globalThis.GPUShaderStage;
  const prevTexUsage = globalThis.GPUTextureUsage;
  const prevBufUsage = globalThis.GPUBufferUsage;
  try {
    globalThis.GPUShaderStage = { FRAGMENT: 0x0002 };
    globalThis.GPUTextureUsage = { COPY_SRC: 0x0001, COPY_DST: 0x0002, TEXTURE_BINDING: 0x0004, RENDER_ATTACHMENT: 0x0010 };
    globalThis.GPUBufferUsage = { COPY_DST: 0x0008, VERTEX: 0x0020 };

    // Web2D WebGPU backend
    const mock2d = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => mock2d.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const fakeCanvas = {
      width: 64,
      height: 64,
      getContext: (kind) => (kind === "webgpu" ? { configure() {}, getCurrentTexture: () => mock2d.ctx.getCurrentTexture() } : null),
    };
    const w2d = await createBloodyWeb2D(fakeCanvas);
    assert.equal(w2d.backend, "WebGPU");
    const q = new Uint8Array(VERT_STRIDE * 6);
    const frameBytes = new CmdBuilder()
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(q.byteLength).raw(q))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(2).u(0).u(q.byteLength).raw(q))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.BEGIN_RT, (p) => p.u(77).u(8).u(8).f(1).f(0).f(0).f(0.5))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.SET_SCISSOR, (p) => p.u(0).u(0).u(128).u(128))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.SUBMIT)
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.SUBMIT)
      .bytes();
    const mem = { buffer: frameBytes.buffer };
    w2d.executeFrame(mem, frameBytes.byteOffset, frameBytes.byteLength);
    assert.equal(mock2d.log.renderPasses.length, 4, "Web2D WebGPU: pre-RT, RT, post-RT submit 1, and submit 2");
    assert.equal(mock2d.log.renderPasses[0].desc.colorAttachments[0].loadOp, "clear");
    assert.deepEqual(mock2d.log.renderPasses[0].vertexBuffers.map((v) => v.offset), [0, q.byteLength],
      "S8-76 Web2D: draws must use distinct vertex buffer offsets");
    assert.deepEqual(mock2d.log.renderPasses[1].desc.colorAttachments[0].clearValue, { r: 0.5, g: 0, b: 0, a: 0.5 },
      "S8-78 Web2D: RT clear must premultiply RGB by alpha");
    assert.equal(mock2d.log.renderPasses[2].desc.colorAttachments[0].loadOp, "load",
      "S8-75 Web2D: post-RT main pass must use load");
    assert.deepEqual(mock2d.log.renderPasses[2].scissors[0], { x: 0, y: 0, w: 64, h: 64 },
      "S8-78 Web2D: scissor must be clamped to canvas");
    assert.equal(mock2d.log.renderPasses[3].desc.colorAttachments[0].loadOp, "load",
      "S8-77 Web2D: second submit must use load");

    // Web2D WebGL2 backend: S8-75 endRenderTarget must restore canvas viewport, R2-S8-9 LoadOp.Load, R2-S8-10 vertex offset, R2-S8-12 texture/RT reuse
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    const viewports = [];
    const glClears = [];
    const glBufferDatas = [];
    const glBufferSubDatas = [];
    let glTexSeq = 1;
    const glTexUploads = [];
    const glTexSubUploads = [];
    const glDeletedTextures = [];
    const glFboAttachments = [];
    const glUniforms = [];
    const glBlendFuncs = [];
    const glTexCopies = [];
    const glBoundDraws = [];
    const glFboDraws = [];
    let glCurDrawFbo = null;
    const glMock = new Proxy({
      getExtension: () => null,
      createShader: () => ({}),
      shaderSource() {},
      compileShader() {},
      getShaderParameter: () => true,
      createProgram: () => ({}),
      attachShader() {},
      linkProgram() {},
      getProgramParameter: () => true,
      createVertexArray: () => ({}),
      createBuffer: () => ({}),
      bindVertexArray() {},
      bindBuffer() {},
      bufferData(_t, size) { glBufferDatas.push(size); },
      bufferSubData(_t, offset, data) { glBufferSubDatas.push({ offset, byteLength: data.byteLength }); },
      enableVertexAttribArray() {},
      vertexAttribPointer() {},
      getUniformLocation: (_p, name) => ({ name }),
      useProgram() {},
      uniform1i(loc, val) { glUniforms.push({ name: loc?.name, val }); },
      uniform1f() {},
      createTexture: () => ({ id: glTexSeq++ }),
      deleteTexture(tex) { glDeletedTextures.push(tex); },
      deleteFramebuffer() {},
      bindTexture(_t, tex) { glMock._boundTex = tex; },
      texImage2D(...args) {
        if (args.length === 6) {
          glTexUploads.push({ tex: glMock._boundTex, source: args[5], premul: !!glMock._unpackPremul });
        } else {
          glTexUploads.push({ tex: glMock._boundTex, w: args[3], h: args[4], hasData: args[8] !== null, premul: !!glMock._unpackPremul });
        }
      },
      texSubImage2D(_t, _l, x, y, w, h) { glTexSubUploads.push({ tex: glMock._boundTex, x, y, w, h, premul: !!glMock._unpackPremul }); },
      copyTexSubImage2D(_t, _l, xoff, yoff, x, y, w, h) { glTexCopies.push({ dstTex: glMock._boundTex, xoff, yoff, x, y, w, h }); },
      texParameteri() {},
      pixelStorei(pname, val) { if (pname === "UNPACK_PREMULTIPLY_ALPHA_WEBGL") glMock._unpackPremul = val; },
      createFramebuffer: () => ({ fboId: glTexSeq++ }),
      bindFramebuffer(target, fbo) { if (target === "FRAMEBUFFER" || target === "DRAW_FRAMEBUFFER") glCurDrawFbo = fbo; },
      framebufferTexture2D(target, _a, _tt, tex) { if (target === "FRAMEBUFFER") glFboAttachments.push(tex); },
      activeTexture() {},
      enable() {},
      disable() {},
      blendFuncSeparate(...args) { glBlendFuncs.push(args); },
      clearColor() {},
      clear(mask) { glClears.push(mask); },
      drawArrays() { glBoundDraws.push(glMock._boundTex); glFboDraws.push(glCurDrawFbo); },
      scissor() {},
      viewport(x, y, w, h) { viewports.push([x, y, w, h]); },
    }, { get: (t, k) => (k in t ? t[k] : k) });
    const glCanvas = { width: 64, height: 64, getContext: (kind) => (kind === "webgl2" ? glMock : null) };
    const wgl = await createBloodyWeb2D(glCanvas);
    assert.equal(wgl.backend, "WebGL2");
    glBufferDatas.length = 0;
    glBufferSubDatas.length = 0;
    glClears.length = 0;
    glFboAttachments.length = 0;
    glTexUploads.length = 0;
    const rgba2x2 = new Uint8Array(16).fill(200);
    const glBytes = new CmdBuilder()
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(q.byteLength).raw(q))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(q.byteLength).u(q.byteLength).raw(q))
      .op(WASM_OP.DRAW, (p) => p.u(12).u(1).u(0).u(0))
      .op(WASM_OP.WRITE_TEX, (p) => p.u(55).u(2).u(2).raw(rgba2x2))
      .op(WASM_OP.BEGIN_RT, (p) => p.u(55).u(2).u(2).f(0).f(1).f(0).f(1).u(1)) // LoadOp.Load on uploaded tex
      .op(WASM_OP.END_RT)
      .op(WASM_OP.BEGIN_RT, (p) => p.u(77).u(8).u(8).f(0).f(1).f(0).f(1).u(0)) // LoadOp.Clear
      .op(WASM_OP.END_RT)
      .op(WASM_OP.BEGIN_RT, (p) => p.u(77).u(8).u(8).f(0).f(0).f(1).f(1).u(1)) // LoadOp.Load
      .op(WASM_OP.END_RT)
      .op(WASM_OP.SUBMIT)
      .bytes();
    wgl.executeFrame({ buffer: glBytes.buffer }, glBytes.byteOffset, glBytes.byteLength);
    assert.deepEqual(viewports, [[0, 0, 64, 64], [0, 0, 2, 2], [0, 0, 64, 64], [0, 0, 8, 8], [0, 0, 64, 64], [0, 0, 8, 8], [0, 0, 64, 64]],
      "S8-75 WebGL2: endRenderTarget must restore full canvas viewport");
    assert.equal(glClears.length, 2, "R2-S8-9 WebGL2: LoadOp.Load RT passes must not call gl.clear");
    assert.equal(glBufferDatas.length, 1, "R2-S8-10 WebGL2: non-zero offset WRITE_BUF must not orphan VBO");
    assert.deepEqual(glBufferSubDatas, [
      { offset: 0, byteLength: q.byteLength },
      { offset: q.byteLength, byteLength: q.byteLength },
    ], "R2-S8-10 WebGL2: vertex writes must land at their given byte offsets");
    assert.equal(glFboAttachments[0], glTexUploads[0].tex,
      "R2-S8-12 WebGL2: BEGIN_RT on uploaded texture id must attach existing texture without wiping it");

    // R6-S8-2, A6-PL-2, A6-PL-3, A6-PL-9 WebGL2:
    // - Sub-rect write into RT copies RT texels into raw companion without destructive DST_ALPHA blend (A6-PL-2) or leaking blend factors under BLEND_OPAQUE (A6-PL-9)
    // - LoadOp.Load RT pass without drawing preserves raw companion; drawing into LoadOp.Load RT renders to both premul and raw FBOs (A6-PL-3)
    glUniforms.length = 0;
    glTexSubUploads.length = 0;
    glTexCopies.length = 0;
    glBlendFuncs.length = 0;
    glBoundDraws.length = 0;
    glFboDraws.length = 0;
    const rgba8x8 = new Uint8Array(8 * 8 * 4).fill(128);
    const rgba4x4 = new Uint8Array(4 * 4 * 4).fill(128);
    const glR6Bytes = new CmdBuilder()
      // A6-PL-3 case 1: overwrite former RT 78, draw premul, then BEGIN_RT(Load) + END_RT, draw premul again -> same rawTex
      .op(WASM_OP.BEGIN_RT, (p) => p.u(78).u(8).u(8).f(0).f(1).f(0).f(0.5).u(0))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.WRITE_TEX, (p) => p.u(78).u(8).u(8).raw(rgba8x8))
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(q.byteLength).raw(q))
      .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
      .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(78).u(SAMPLER_LINEAR_CLAMP))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.BEGIN_RT, (p) => p.u(78).u(8).u(8).f(0).f(0).f(0).f(0).u(1))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
      .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(78).u(SAMPLER_LINEAR_CLAMP))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      // A6-PL-2 & A6-PL-9: select BLEND_OPAQUE, sub-rect write into former RT 79 -> copyTexSubImage2D, no DST_ALPHA blend mutation
      .op(WASM_OP.BEGIN_RT, (p) => p.u(79).u(8).u(8).f(0).f(1).f(0).f(0.5).u(0))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_OPAQUE))
      .op(WASM_OP.WRITE_TEX, (p) => p.u(79).u(4).u(4).raw(rgba4x4))
      .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(79).u(SAMPLER_LINEAR_CLAMP))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      // A6-PL-3 case 2: LoadOp.Load RT with sub-rect upload + subsequent draw renders to BOTH premul and raw FBOs
      .op(WASM_OP.BEGIN_RT, (p) => p.u(79).u(8).u(8).f(0).f(0).f(0).f(0).u(1))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.SUBMIT)
      .bytes();
    wgl.executeFrame({ buffer: glR6Bytes.buffer }, glR6Bytes.byteOffset, glR6Bytes.byteLength);
    assert.ok(
      !glBlendFuncs.some((b) => b[1] === "DST_ALPHA"),
      "A6-PL-2 & A6-PL-9 WebGL2: partial RT write must never run destructive DST_ALPHA blend or leak blend factors",
    );
    assert.deepEqual(
      glTexCopies.map((c) => [c.w, c.h]),
      [[8, 8]],
      "A6-PL-2 WebGL2: sub-rect write into former RT must copy untouched RT texels via copyTexSubImage2D",
    );
    assert.equal(glBoundDraws[0], glBoundDraws[1],
      "A6-PL-3 WebGL2: LoadOp.Load + END_RT without drawing must keep binding the same raw texture under BLEND_PREMULTIPLIED");
    assert.notEqual(glBoundDraws[2], glBoundDraws[3],
      "A6-PL-2 WebGL2: BLEND_OPAQUE and BLEND_PREMULTIPLIED on mixed RT must bind premul vs raw textures");
    assert.ok(glFboDraws[4] && glFboDraws[5] && glFboDraws[4] !== glFboDraws[5],
      "A6-PL-3 WebGL2: drawing into LoadOp.Load RT with uploaded texels must draw into both premul and raw FBOs");
    assert.ok(
      glUniforms.filter((u) => u.name === "u_fill").every((u) => u.val === 0 || u.val === 1),
      "WebGL2: shader only uses FILL_STRAIGHT (0) and FILL_PREMULTIPLIED (1)",
    );

    // A7-PL-1 WebGL2: Canvas, HTMLImageElement, and ImageBitmap populate both premultiplied and raw companion textures,
    // ImageBitmap rasterizes through a 2D canvas so UNPACK_PREMULTIPLY_ALPHA_WEBGL is honored, and redefining cleans up rawTex
    {
      const prevDoc = globalThis.document;
      const prevCanvas = globalThis.HTMLCanvasElement;
      const prevImg = globalThis.HTMLImageElement;
      const prevBmp = globalThis.ImageBitmap;
      try {
        class FakeCanvas { constructor(w, h) { this.width = w; this.height = h; } }
        class FakeImage { constructor(w, h) { this.naturalWidth = w; this.naturalHeight = h; this.width = w; this.height = h; } }
        class FakeBitmap { constructor(w, h) { this.width = w; this.height = h; } }
        globalThis.HTMLCanvasElement = FakeCanvas;
        globalThis.HTMLImageElement = FakeImage;
        globalThis.ImageBitmap = FakeBitmap;
        const bitmapBlits = [];
        globalThis.document = {
          createElement(tag) {
            assert.equal(tag, "canvas");
            const c = new FakeCanvas(0, 0);
            c.getContext = (kind) => {
              assert.equal(kind, "2d");
              return { drawImage(s, x, y, w, h) { bitmapBlits.push({ s, x, y, w, h }); } };
            };
            return c;
          },
        };

        const sources = [
          [91, new FakeCanvas(8, 8)],
          [92, new FakeImage(8, 8)],
          [93, new FakeBitmap(8, 8)],
        ];
        for (const [texId, src] of sources) {
          glTexUploads.length = 0;
          glBoundDraws.length = 0;
          wgl.setTexture(texId, src);
          assert.equal(glTexUploads.length, 2, `A7-PL-1 WebGL2: tex ${texId} must upload premul + raw`);
          assert.equal(glTexUploads[0].premul, true, `A7-PL-1 WebGL2: tex ${texId} main upload must premultiply`);
          assert.equal(glTexUploads[1].premul, false, `A7-PL-1 WebGL2: tex ${texId} raw companion must not premultiply`);
          assert.notEqual(glTexUploads[0].tex, glTexUploads[1].tex, `A7-PL-1 WebGL2: tex ${texId} raw companion must be distinct`);
          if (src instanceof FakeBitmap) {
            assert.ok(glTexUploads[0].source instanceof FakeCanvas && glTexUploads[1].source === glTexUploads[0].source,
              "A7-PL-1 WebGL2: ImageBitmap must upload via a single 2D canvas so UNPACK_PREMULTIPLY_ALPHA_WEBGL applies");
          }
          const drawPair = new CmdBuilder()
            .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
            .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(q.byteLength).raw(q))
            .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(texId).u(SAMPLER_LINEAR_CLAMP))
            .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_ALPHA))
            .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
            .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
            .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
            .op(WASM_OP.SUBMIT)
            .bytes();
          wgl.executeFrame({ buffer: drawPair.buffer }, drawPair.byteOffset, drawPair.byteLength);
          assert.equal(glBoundDraws[0], glTexUploads[0].tex, `A7-PL-1 WebGL2: BLEND_ALPHA must bind premul tex ${texId}`);
          assert.equal(glBoundDraws[1], glTexUploads[1].tex, `A7-PL-1 WebGL2: BLEND_PREMULTIPLIED must bind raw tex ${texId}`);
        }
        assert.equal(bitmapBlits.length, 1, "A7-PL-1 WebGL2: ImageBitmap must be drawn once to temp canvas");

        // Redefining tex 91 with opaque bytes deletes its raw companion and binds main tex under BLEND_PREMULTIPLIED
        const rawTex91 = glTexUploads[1].tex;
        glDeletedTextures.length = 0;
        glBoundDraws.length = 0;
        wgl.setTexture(93, { width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(255) });
        assert.ok(glDeletedTextures.includes(rawTex91),
          "A7-PL-1 WebGL2: redefining external texture with opaque bytes must delete old raw companion");
        const drawRedef = new CmdBuilder()
          .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
          .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(q.byteLength).raw(q))
          .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(93).u(SAMPLER_LINEAR_CLAMP))
          .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_ALPHA))
          .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
          .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
          .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
          .op(WASM_OP.SUBMIT)
          .bytes();
        wgl.executeFrame({ buffer: drawRedef.buffer }, drawRedef.byteOffset, drawRedef.byteLength);
        assert.equal(glBoundDraws[0], glBoundDraws[1],
          "A7-PL-1 WebGL2: after opaque redefinition, BLEND_PREMULTIPLIED must not bind a stale raw companion");
      } finally {
        globalThis.document = prevDoc;
        globalThis.HTMLCanvasElement = prevCanvas;
        globalThis.HTMLImageElement = prevImg;
        globalThis.ImageBitmap = prevBmp;
      }
    }
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    globalThis.GPUShaderStage = prevStage;
    globalThis.GPUTextureUsage = prevTexUsage;
    globalThis.GPUBufferUsage = prevBufUsage;
  }
}

// 9. Round 2 regressions: R2-S8-1, R2-S8-7, R2-S8-8, R2-S8-9..13
// R2-S8-7: strict mock rejects bind group entries omitted from auto layout (unused shader bindings)
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const unusedBindingWgsl = `
@group(0) @binding(0) var<uniform> u_used: vec4<f32>;
@group(0) @binding(1) var unused_tex: texture_2d<f32>;
@vertex fn vs() -> @builtin(position) vec4<f32> { return u_used; }
@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }
`;
  const bad = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s(unusedBindingWgsl))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(2).q(16).q(0x48))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(3).u(2).u(2).u(0).q(0x06).u(1).u(1))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(1).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(1).u(2).u(0).u(1).u(2).q(0).q(16).u(1).u(2).u(3).q(0).q(0))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  assert.throws(() => ex.executeBytes(bad.bytes()), /binding index 1 not present in the bind group layout/,
    "R2-S8-7: strict mock must reject bind group entries dropped by layout:'auto'");
  ex.destroy();
}

// R2-S8-9, R2-S8-11, R2-S8-12, R2-S8-13 on bloody_webgpu.js legacy 2D executor
{
  const m = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");

  // R2-S8-13: WRITE_TEX as very first command before CLEAR_PASS/DRAW must bind that texture (not white fallback)
  const red2x2 = new Uint8Array([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]);
  // R2-S8-11: split vertex upload across 64 KiB (40 KiB + 32 KiB)
  const chunkA = new Uint8Array(40 * 1024);
  chunkA[0] = 0xA1;
  chunkA[chunkA.length - 1] = 0xA2;
  const chunkB = new Uint8Array(32 * 1024);
  chunkB[0] = 0xB1;
  chunkB[chunkB.length - 1] = 0xB2;

  const b = new CmdBuilder()
    .op(WASM_OP.WRITE_TEX, (p) => p.u(42).u(2).u(2).raw(red2x2))
    .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(chunkA.byteLength).raw(chunkA))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(chunkA.byteLength).u(chunkB.byteLength).raw(chunkB))
    .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(42).u(SAMPLER_LINEAR_CLAMP))
    .op(WASM_OP.DRAW, (p) => p.u(12).u(1).u(0).u(0))
    // R2-S8-12 + R2-S8-9: BEGIN_RT with Load on uploaded tex 42, then BEGIN_RT on 43 followed by WRITE_TEX on 43
    .op(WASM_OP.BEGIN_RT, (p) => p.u(42).u(2).u(2).f(0).f(0).f(0).f(1).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
    .op(WASM_OP.END_RT)
    .op(WASM_OP.BEGIN_RT, (p) => p.u(43).u(2).u(2).f(0).f(1).f(0).f(1).u(0))
    .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
    .op(WASM_OP.END_RT)
    .op(WASM_OP.WRITE_TEX, (p) => p.u(43).u(2).u(2).raw(red2x2))
    .op(WASM_OP.SUBMIT);

  ex.executeBytes(b.bytes());
  const tex42 = ex.resources.textures.get(42).texture;
  const mainBg = m.log.renderPasses[0].bindGroups[0].bg;
  assert.equal(mainBg.entries[0].resource.textureId, tex42.id,
    "R2-S8-13: texture uploaded before first 2D draw must bind its own texture, not white fallback");
  const drawnVbId = m.log.renderPasses[0].vertexBuffers[0].bufId;
  const drawnVb = m.log.buffers.find((buf) => buf.id === drawnVbId);
  assert.equal(drawnVb.bytes[0], 0xA1, "R2-S8-11: grown vertex buffer must preserve first chunk start");
  assert.equal(drawnVb.bytes[chunkA.length - 1], 0xA2, "R2-S8-11: grown vertex buffer must preserve first chunk end");
  assert.equal(drawnVb.bytes[chunkA.length], 0xB1, "R2-S8-11: grown vertex buffer must contain second chunk start");
  assert.equal(drawnVb.bytes[chunkA.length + chunkB.length - 1], 0xB2,
    "R2-S8-11: grown vertex buffer must contain second chunk end");
  assert.equal(m.log.renderPasses[1].desc.colorAttachments[0].loadOp, "load",
    "R2-S8-9: BEGIN_RT loadOp=1 must pass loadOp='load'");
  assert.equal(m.log.renderPasses[2].desc.colorAttachments[0].loadOp, "clear",
    "R2-S8-9: BEGIN_RT loadOp=0 must pass loadOp='clear'");
  ex.destroy();
}

// R2-S8-9, R2-S8-10, R2-S8-12 on bloody_web2d.js WebGPU backend
{
  const prevNav = globalThis.navigator;
  const prevStage = globalThis.GPUShaderStage;
  const prevTexUsage = globalThis.GPUTextureUsage;
  const prevBufUsage = globalThis.GPUBufferUsage;
  try {
    globalThis.GPUShaderStage = { FRAGMENT: 0x0002 };
    globalThis.GPUTextureUsage = { COPY_SRC: 0x0001, COPY_DST: 0x0002, TEXTURE_BINDING: 0x0004, RENDER_ATTACHMENT: 0x0010 };
    globalThis.GPUBufferUsage = { COPY_DST: 0x0008, VERTEX: 0x0020 };
    const m = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => m.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const fakeCanvas = {
      width: 64,
      height: 64,
      getContext: (kind) => (kind === "webgpu" ? { configure() {}, getCurrentTexture: () => m.ctx.getCurrentTexture() } : null),
    };
    const w2d = await createBloodyWeb2D(fakeCanvas);
    const q1 = new Uint8Array(VERT_STRIDE * 6).fill(0x11);
    const q2 = new Uint8Array(VERT_STRIDE * 6).fill(0x22);
    const rgba2x2 = new Uint8Array(16).fill(255);
    const frameBytes = new CmdBuilder()
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(q1.byteLength).raw(q1))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(q1.byteLength).u(q2.byteLength).raw(q2))
      .op(WASM_OP.DRAW, (p) => p.u(12).u(1).u(0).u(0))
      .op(WASM_OP.WRITE_TEX, (p) => p.u(80).u(2).u(2).raw(rgba2x2))
      .op(WASM_OP.BEGIN_RT, (p) => p.u(80).u(2).u(2).f(0).f(0).f(0).f(1).u(1))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.BEGIN_RT, (p) => p.u(81).u(2).u(2).f(0).f(0).f(0).f(1).u(0))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.WRITE_TEX, (p) => p.u(81).u(2).u(2).raw(rgba2x2))
      .op(WASM_OP.SUBMIT)
      .bytes();
    w2d.executeFrame({ buffer: frameBytes.buffer }, frameBytes.byteOffset, frameBytes.byteLength);
    const vb = m.log.buffers.find((buf) => buf.id === m.log.renderPasses[0].vertexBuffers[0].bufId);
    assert.equal(vb.bytes[0], 0x11, "R2-S8-10 Web2D WebGPU: first quad at offset 0 must be preserved");
    assert.equal(vb.bytes[q1.byteLength], 0x22, "R2-S8-10 Web2D WebGPU: second quad must append at offset");
    assert.equal(m.log.renderPasses[1].desc.colorAttachments[0].loadOp, "load",
      "R2-S8-9 Web2D WebGPU: BEGIN_RT loadOp=1 must pass load");
    assert.equal(m.log.renderPasses[2].desc.colorAttachments[0].loadOp, "clear",
      "R2-S8-9 Web2D WebGPU: BEGIN_RT loadOp=0 must pass clear");
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    globalThis.GPUShaderStage = prevStage;
    globalThis.GPUTextureUsage = prevTexUsage;
    globalThis.GPUBufferUsage = prevBufUsage;
  }
}

// R2-S8-1 & R2-S8-8: bloody_web3d.js uniform fwidth, error-scope fallback, and SKY3 HUD scissors (WebGPU + WebGL2)
{
  const prevNav = globalThis.navigator;
  const prevStage = globalThis.GPUShaderStage;
  const prevTexUsage = globalThis.GPUTextureUsage;
  const prevBufUsage = globalThis.GPUBufferUsage;
  try {
    globalThis.GPUShaderStage = { VERTEX: 0x0001, FRAGMENT: 0x0002 };
    globalThis.GPUTextureUsage = { COPY_SRC: 0x0001, COPY_DST: 0x0002, TEXTURE_BINDING: 0x0004, RENDER_ATTACHMENT: 0x0010 };
    globalThis.GPUBufferUsage = { COPY_DST: 0x0008, VERTEX: 0x0020, UNIFORM: 0x0040 };

    function makeSky3FrameWithScissors(w, h) {
      const hudVCount = 12;
      const hudRunCount = 2;
      const total = 48 + 192 + 176 + hudVCount * VERT_STRIDE + hudRunCount * 16 + hudRunCount * 16;
      const buf = new ArrayBuffer(total);
      const dv = new DataView(buf);
      dv.setUint32(0, 0x33594B53, true); // SKY3
      dv.setUint32(4, 2, true);          // version 2
      dv.setUint32(8, w, true);
      dv.setUint32(12, h, true);
      dv.setUint32(28, hudVCount, true);
      dv.setUint32(32, hudRunCount, true);
      dv.setUint32(36, 4, true);         // SKY3_FLAG_HUD_SCISSOR
      const runsOff = 48 + 192 + 176 + hudVCount * VERT_STRIDE;
      // Run 0: verts 0..6, tex 0, blend alpha
      dv.setUint32(runsOff + 0, 0, true);
      dv.setUint32(runsOff + 4, 6, true);
      dv.setUint32(runsOff + 8, 0, true);
      dv.setUint32(runsOff + 12, BLEND_ALPHA, true);
      // Run 1: verts 6..12, tex 0, blend alpha
      dv.setUint32(runsOff + 16, 6, true);
      dv.setUint32(runsOff + 20, 6, true);
      dv.setUint32(runsOff + 24, 0, true);
      dv.setUint32(runsOff + 28, BLEND_ALPHA, true);
      const scOff = runsOff + hudRunCount * 16;
      // Scissor 0: (0, 0, 16, 16)
      dv.setUint32(scOff + 0, 0, true);
      dv.setUint32(scOff + 4, 0, true);
      dv.setUint32(scOff + 8, 16, true);
      dv.setUint32(scOff + 12, 16, true);
      // Scissor 1: none (0, 0, 0, 0)
      return buf;
    }

    // WebGPU path: verify uniform fwidth + error scope + SKY3 HUD scissors
    const m3d = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
    let errorScopePushed = 0;
    let errorScopePopped = 0;
    m3d.device.pushErrorScope = () => { errorScopePushed++; };
    m3d.device.popErrorScope = async () => { errorScopePopped++; return null; };
    m3d.device.destroy = () => {};
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => m3d.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const gpuCanvas = {
      width: 64,
      height: 64,
      getContext: (kind) => (kind === "webgpu" ? { configure() {}, getCurrentTexture: () => m3d.ctx.getCurrentTexture() } : null),
    };
    const rGpu = await createBloodyWeb3DRenderer(gpuCanvas, { webgpu: true });
    assert.equal(rGpu.backend, "webgpu");
    assert.equal(errorScopePushed, 1, "R2-S8-1: WebGPU backend must validate pipelines in an error scope");
    assert.equal(errorScopePopped, 1);
    const color3dShader = m3d.log.shaders.find((s) => s.code.includes("fs_color3d"));
    assert.ok(color3dShader, "expected fs_color3d WGSL shader");
    const matBranchIdx = color3dShader.code.indexOf("if (in.mat.y > 0.5)");
    const fwidthIdx = color3dShader.code.indexOf("fwidth(");
    assert.ok(fwidthIdx > 0 && fwidthIdx < matBranchIdx,
      "R2-S8-1: fwidth must be evaluated before the non-uniform in.mat.y branch");

    const frame = makeSky3FrameWithScissors(64, 64);
    rGpu.renderFrame(frame, 0, frame.byteLength);
    assert.equal(m3d.log.renderPasses.length, 2, "SKY3 frame with HUD must emit 3D pass + HUD pass");
    assert.deepEqual(m3d.log.renderPasses[1].scissors, [
      { x: 0, y: 0, w: 16, h: 16 },
      { x: 0, y: 0, w: 64, h: 64 },
    ], "R2-S8-8 WebGPU: SKY3 HUD runs must apply and reset scissor rects");
    rGpu.destroy();

    // Error scope validation failure must trigger fallback to WebGL2
    const badDevice = {
      ...m3d.device,
      pushErrorScope() {},
      popErrorScope: async () => ({ message: "simulated WGSL validation error" }),
      destroy() {},
    };
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => badDevice }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const glOps = [];
    const gl3dMock = new Proxy({
      getExtension: () => null,
      createShader: () => ({}),
      shaderSource() {},
      compileShader() {},
      getShaderParameter: () => true,
      createProgram: () => ({}),
      attachShader() {},
      linkProgram() {},
      deleteShader() {},
      deleteProgram() {},
      getProgramParameter: () => true,
      createVertexArray: () => ({}),
      deleteVertexArray() {},
      createBuffer: () => ({}),
      deleteBuffer() {},
      bindVertexArray() {},
      bindBuffer() {},
      bufferData() {},
      bufferSubData() {},
      enableVertexAttribArray() {},
      vertexAttribPointer() {},
      getUniformLocation: () => ({}),
      useProgram() {},
      uniform1i() {},
      uniform1f() {},
      uniform4fv() {},
      uniformMatrix4fv() {},
      createTexture: () => ({}),
      deleteTexture() {},
      bindTexture() {},
      texImage2D() {},
      texParameteri() {},
      activeTexture() {},
      enable(cap) { if (cap === "SCISSOR_TEST") glOps.push(["enable", cap]); },
      disable(cap) { if (cap === "SCISSOR_TEST") glOps.push(["disable", cap]); },
      depthFunc() {},
      depthMask() {},
      blendFuncSeparate() {},
      clearColor() {},
      clear() {},
      drawArrays(_m, first, count) { glOps.push(["draw", first, count]); },
      scissor(x, y, w, h) { glOps.push(["scissor", x, y, w, h]); },
      viewport() {},
    }, { get: (t, k) => (k in t ? t[k] : k) });
    const fallbackCanvas = {
      width: 64,
      height: 64,
      getContext: (kind) => (kind === "webgpu"
        ? { configure() {}, getCurrentTexture: () => m3d.ctx.getCurrentTexture() }
        : kind === "webgl2" ? gl3dMock : null),
    };
    const rFallback = await createBloodyWeb3DRenderer(fallbackCanvas);
    assert.equal(rFallback.backend, "webgl2", "R2-S8-1: WebGPU pipeline error must fall back to WebGL2");
    rFallback.renderFrame(frame, 0, frame.byteLength);
    assert.deepEqual(glOps, [
      ["draw", 0, 3], // sky
      ["enable", "SCISSOR_TEST"],
      ["scissor", 0, 48, 16, 16],
      ["draw", 0, 6],
      ["disable", "SCISSOR_TEST"],
      ["draw", 6, 6],
    ], "R2-S8-8 WebGL2: SKY3 HUD runs must enable, set, and disable scissor test");
    rFallback.destroy();
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    globalThis.GPUShaderStage = prevStage;
    globalThis.GPUTextureUsage = prevTexUsage;
    globalThis.GPUBufferUsage = prevBufUsage;
  }
}

// 10. Round 3 regressions: R3-S8-3, R3-S8-4, R3-S8-6, R3-S8-15

// R3-S8-3: mipmapped and layered color/depth attachments use single-mip, single-layer 2d views
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(10).u(64).u(64).u(0).q(0x14).u(7).u(1))      // 7-mip color
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(11).u(64).u(64).u(2).q(0x14).u(3).u(1))      // 3-mip depth
    .op(WASM_OP.CREATE_TEXTURE_ARRAY, (p) => p.u(12).u(64).u(64).u(4).u(1).u(0).q(0x14).u(1).u(1)) // 4-layer color
    .op(WASM_OP.CREATE_TEXTURE_ARRAY, (p) => p.u(13).u(64).u(64).u(4).u(1).u(2).q(0x14).u(1).u(1)) // 4-layer depth
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(14).u(64).u(64).u(0).q(0x10).u(1).u(4))      // MSAA color
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(10).u(0).u(0).f(0).f(0).f(0).f(1).u(1).u(11).u(0).u(0).f(1).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(12).u(0).u(0).f(0).f(0).f(0).f(1).u(1).u(13).u(0).u(0).f(1).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(14).u(10).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_MRT, (p) => p.u(2).u(0).u(0).u(10).f(0).f(0).f(0).f(1).u(12).f(0).f(0).f(0).f(1).u(1).u(13).u(0).u(0).f(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  assert.equal(m.log.renderPasses.length, 4, "R3-S8-3: mipmapped and layered render passes must all succeed");
  ex.destroy();
}

// R3-S8-4: unaligned WRITE_BUF preserves neighboring bytes for odd lengths, unaligned offsets, and buffer copies
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(1).q(8).q(0x0c)) // COPY_SRC | COPY_DST
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(2).q(8).q(0x0c))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(3).q(8).q(0x08))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(8).raw([1, 2, 3, 4, 5, 6, 7, 8]))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(5).raw([9, 9, 9, 9, 9]))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(2).u(0).u(8).raw([1, 2, 3, 4, 5, 6, 7, 8]))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(2).u(2).u(4).raw([9, 9, 9, 9]))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(2).u(5).u(1).raw([42]))
    .op(WASM_OP.COPY_BUFFER, (p) => p.u(1).q(0).u(3).q(0).q(8))
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  assert.deepEqual([...ex.resources.buffers.get(1).bytes], [9, 9, 9, 9, 9, 6, 7, 8],
    "R3-S8-4: 5-byte write at offset 0 must preserve trailing bytes");
  assert.deepEqual([...ex.resources.buffers.get(2).bytes], [1, 2, 9, 9, 9, 42, 7, 8],
    "R3-S8-4: unaligned offset writes must preserve leading and trailing bytes");

  // Unaligned write after COPY_BUFFER must preserve copied neighboring bytes
  const b2 = new CmdBuilder()
    .op(WASM_OP.WRITE_BUF, (p) => p.u(3).u(1).u(3).raw([77, 78, 79]));
  ex.executeBytes(b2.bytes());
  assert.deepEqual([...ex.resources.buffers.get(3).bytes], [9, 77, 78, 79, 9, 6, 7, 8],
    "R3-S8-4: unaligned write after COPY_BUFFER must preserve copied bytes");

  // R4-S8-3: GPU-written bytes (never written via WRITE_BUF) must survive unaligned WRITE_BUF
  const bGpu = new CmdBuilder()
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(4).q(16).q(0x88)) // STORAGE | COPY_DST (no COPY_SRC requested)
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(5).q(16).q(0x08)); // COPY_DST only
  ex.executeBytes(bGpu.bytes());
  // Simulate GPU compute writing 0x22 to bytes 4..7 and 0x33 to bytes 8..11
  ex.resources.buffers.get(4).bytes.set([0x22, 0x22, 0x22, 0x22, 0x33, 0x33, 0x33, 0x33], 4);
  const bMerge = new CmdBuilder()
    .op(WASM_OP.COPY_BUFFER, (p) => p.u(4).q(0).u(5).q(0).q(16))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(4).u(5).u(1).raw([0xAA]))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(5).u(3).u(6).raw([0xB1, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6]));
  ex.executeBytes(bMerge.bytes());
  assert.deepEqual([...ex.resources.buffers.get(4).bytes.subarray(4, 8)], [0x22, 0xAA, 0x22, 0x22],
    "R4-S8-3: single-byte unaligned WRITE_BUF must preserve neighboring GPU-written bytes");
  assert.deepEqual([...ex.resources.buffers.get(5).bytes.subarray(0, 12)],
    [0x00, 0x00, 0x00, 0xB1, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0x33, 0x33, 0x33],
    "R4-S8-3: head+mid+tail unaligned WRITE_BUF after COPY_BUFFER must preserve GPU-written edge bytes");
  ex.destroy();
}

// 11. Round 4 regressions: R4-S8-2 (MSAA/MRT swapchain format adaptation) and R4-S8-7 (sub-region WRITE_TEX)
{
  const m = createStrictMockGpuDevice("rgba8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "rgba8unorm");
  const wgsl = `
@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
@fragment fn fs1() -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }
struct MrtOut { @location(0) a: vec4<f32>, @location(1) b: vec4<f32> };
@fragment fn fs2() -> MrtOut { return MrtOut(vec4<f32>(0.0, 1.0, 0.0, 1.0), vec4<f32>(0.0, 0.0, 1.0, 1.0)); }
`;
  const b = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s(wgsl))
    // MSAA texture with bgra8unorm (swapchain_format default) and one with rgba8unorm
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(10).u(64).u(64).u(1).q(0x10).u(1).u(4))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(11).u(64).u(64).u(0).q(0x10).u(1).u(4))
    // Offscreen MRT attachment (rgba16float)
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(12).u(64).u(64).u(3).q(0x10).u(1).u(1))
    // MSAA pipeline compiled for bgra8unorm (code 1), sampleCount=4
    .op(WASM_OP.CREATE_RENDER_PIPELINE_EX, (p) => p.u(1).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).u(4).u(0).u(0).u(0).u(0).u(0).s("vs").s("fs1"))
    // MRT pipeline compiled for [rgba16float (3), bgra8unorm (1)]
    .op(WASM_OP.CREATE_RENDER_PIPELINE_MRT, (p) => p.u(2).u(1).u(2).u(3).u(1).u(0).u(2).u(0).u(0).u(0).u(1).u(0).u(0).u(0).s("vs").s("fs2"))
    // MSAA pass resolving bgra8unorm MSAA tex to rgba8unorm canvas (0)
    .op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(10).u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    // MSAA pass resolving rgba8unorm MSAA tex to rgba8unorm canvas (0)
    .op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(11).u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    // MRT pass targeting [offscreen rgba16float (12), canvas rgba8unorm (0)]
    .op(WASM_OP.BEGIN_RENDER_PASS_MRT, (p) => p.u(2).u(0).u(0).u(12).f(0).f(0).f(0).f(1).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(2))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  assert.equal(m.log.renderPasses.length, 4, "R4-S8-2/R5-S8-3: MSAA (plus canvas blit) and MRT passes to rgba8unorm canvas must all validate");
  // Pass 0 renders into tex 10 (bgra8unorm) with pipeline 1 (bgra8unorm) and resolves to internal bgra8unorm target,
  // followed by Pass 1 blitting to the rgba8unorm canvas so tex 10 remains the single MSAA backing texture.
  assert.equal(m.log.renderPasses[0].pipelines[0].desc.fragment.targets[0].format, "bgra8unorm");
  assert.equal(m.log.renderPasses[1].desc.colorAttachments[0].view.isSwapchain, true);
  assert.equal(m.log.renderPasses[1].pipelines[0].desc.fragment.targets[0].format, "rgba8unorm");
  assert.equal(m.log.renderPasses[2].pipelines[0].desc.fragment.targets[0].format, "rgba8unorm");
  assert.equal(m.log.renderPasses[3].pipelines[0].desc.fragment.targets[0].format, "rgba16float");
  assert.equal(m.log.renderPasses[3].pipelines[0].desc.fragment.targets[1].format, "rgba8unorm");

  // R5-S8-3: offscreen MSAA resolve and canvas MSAA resolve share the same MSAA backing texture in both orders
  const bMsaaShare = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(15).u(64).u(64).u(1).q(0x10).u(1).u(1))
    .op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(10).u(15).u(0).u(0).f(1).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(10).u(0).u(1).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(10).u(0).u(0).u(0).f(0).f(1).f(0).f(1).u(0).u(0).u(0).u(0).f(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(10).u(15).u(1).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  const beforeMsaa = m.log.renderPasses.length;
  ex.executeBytes(bMsaaShare.bytes());
  const msaaTexId = ex.resources.textures.get(10).texture.id;
  // Pass indices: +0 (offscreen), +1 (canvas MSAA), +2 (canvas blit), +3 (canvas MSAA), +4 (canvas blit), +5 (offscreen)
  assert.equal(m.log.renderPasses[beforeMsaa + 0].desc.colorAttachments[0].view.textureId, msaaTexId);
  assert.equal(m.log.renderPasses[beforeMsaa + 1].desc.colorAttachments[0].view.textureId, msaaTexId);
  assert.equal(m.log.renderPasses[beforeMsaa + 2].desc.colorAttachments[0].view.isSwapchain, true);
  assert.equal(m.log.renderPasses[beforeMsaa + 3].desc.colorAttachments[0].view.textureId, msaaTexId);
  assert.equal(m.log.renderPasses[beforeMsaa + 4].desc.colorAttachments[0].view.isSwapchain, true);
  assert.equal(m.log.renderPasses[beforeMsaa + 5].desc.colorAttachments[0].view.textureId, msaaTexId);

  // R5-S8-2: setting a bind group before switching pipelines in compute and render passes materializes against the new pipeline
  const swWgslA = `
@group(0) @binding(0) var<storage, read_write> out_buf: array<u32>;
@compute @workgroup_size(1) fn main() { out_buf[0] = 11u; }
`;
  const swWgslB = `
@group(0) @binding(0) var<storage, read_write> out_buf: array<u32>;
@group(0) @binding(1) var<uniform> extra: vec4<u32>;
@compute @workgroup_size(1) fn main() { out_buf[1] = extra.x; }
`;
  const swRenderA = `
@group(0) @binding(0) var<uniform> u0: vec4<f32>;
@vertex fn vs() -> @builtin(position) vec4<f32> { return u0; }
@fragment fn fs() -> @location(0) vec4<f32> { return u0; }
`;
  const swRenderB = `
@group(0) @binding(0) var<uniform> u0: vec4<f32>;
@group(0) @binding(1) var<uniform> u1: vec4<f32>;
@vertex fn vs() -> @builtin(position) vec4<f32> { return u0; }
@fragment fn fs() -> @location(0) vec4<f32> { return u1; }
`;
  const bSw = new CmdBuilder()
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(50).q(16).q(0x8c))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(51).q(16).q(0x48))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(50).u(0).s(swWgslA))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(51).u(0).s(swWgslB))
    .op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(50).u(50).s("main"))
    .op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(51).u(51).s("main"))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(50).u(1).u(0).u(1).u(50).q(0).q(16))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(51).u(2).u(0).u(1).u(50).q(0).q(16).u(1).u(1).u(51).q(0).q(16))
    .op(WASM_OP.BEGIN_COMPUTE)
    .op(WASM_OP.SET_COMPUTE_PIPELINE, (p) => p.u(50))
    .op(WASM_OP.SET_COMPUTE_BIND_GROUP, (p) => p.u(0).u(50))
    .op(WASM_OP.DISPATCH, (p) => p.u(1).u(1).u(1))
    .op(WASM_OP.SET_COMPUTE_BIND_GROUP, (p) => p.u(0).u(51))
    .op(WASM_OP.SET_COMPUTE_PIPELINE, (p) => p.u(51))
    .op(WASM_OP.DISPATCH, (p) => p.u(1).u(1).u(1))
    .op(WASM_OP.END_COMPUTE)
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(52).u(0).s(swRenderA))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(53).u(0).s(swRenderB))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(52).u(52).u(0).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(53).u(53).u(0).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(52).u(1).u(0).u(1).u(51).q(0).q(16))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(53).u(2).u(0).u(1).u(51).q(0).q(16).u(1).u(1).u(51).q(0).q(16))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(52))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(52))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(53))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(53))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(bSw.bytes());

  // R4-S8-7: small WRITE_TEX into an existing 8x8 texture updates in place without replacing it
  const bTex = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(30).u(8).u(8).u(0).q(0x06).u(1).u(1))
    .op(WASM_OP.WRITE_TEX, (p) => p.u(30).u(4).u(4).raw(new Uint8Array(4 * 4 * 4).fill(0xCC)));
  ex.executeBytes(bTex.bytes());
  const texRec = ex.resources.textures.get(30);
  assert.equal(texRec.width, 8, "R4-S8-7: small WRITE_TEX must not shrink existing texture width");
  assert.equal(texRec.height, 8, "R4-S8-7: small WRITE_TEX must not shrink existing texture height");
  assert.equal(m.log.destroyedTextures, 0, "R4-S8-7: small WRITE_TEX must not destroy existing texture");
  assert.deepEqual(m.log.writeTextures.at(-1).size, [4, 4, 1]);
  assert.equal(m.log.writeTextures.at(-1).id, texRec.texture.id);
  ex.destroy();
}

// R3-S8-6: depth24plus-stencil8 textures bind with aspect='depth-only' for sampling and aspect='all' as depth attachment
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const wgsl = `
@group(0) @binding(0) var d2d: texture_depth_2d;
@group(0) @binding(1) var darr: texture_depth_2d_array;
@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
@fragment fn fs() -> @location(0) vec4<f32> {
  let a = textureLoad(d2d, vec2<i32>(0, 0), 0);
  let b = textureLoad(darr, vec2<i32>(0, 0), 0, 0);
  return vec4<f32>(a + b, 0.0, 0.0, 1.0);
}
`;
  const b = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s(wgsl))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(20).u(16).u(16).u(10).q(0x14).u(1).u(1)) // depth24plus-stencil8
    .op(WASM_OP.CREATE_TEXTURE_ARRAY, (p) => p.u(21).u(16).u(16).u(2).u(1).u(10).q(0x14).u(1).u(1)) // 2d-array depth24plus-stencil8
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(1).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(1).u(2).u(0).u(2).u(20).q(0).q(0).u(1).u(2).u(21).q(0).q(0))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(1).u(20).u(0).u(0).f(1).u(1))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  assert.equal(m.log.renderPasses[0].desc.depthStencilAttachment.view.aspect, "all");
  assert.equal(m.log.bindGroups[0].entries[0].resource.aspect, "depth-only",
    "R3-S8-6: depth24plus-stencil8 binding must use depth-only view");
  assert.equal(m.log.bindGroups[0].entries[1].resource.aspect, "depth-only",
    "R3-S8-6: depth24plus-stencil8 array binding must use depth-only view");
  assert.equal(m.log.bindGroups[0].entries[1].resource.dimension, "2d-array");
  ex.destroy();
}

// R3-S8-15 & A7-PL-1: bloody_web2d.js WebGPU backend uploads HTMLCanvasElement, HTMLImageElement (direct + canvas fallback),
// and ImageBitmap to both premultiplied main and unpremultiplied raw companion textures, and cleans up companions on redefinition
{
  const prevNav = globalThis.navigator;
  const prevDoc = globalThis.document;
  const prevCanvas = globalThis.HTMLCanvasElement;
  const prevImg = globalThis.HTMLImageElement;
  const prevBmp = globalThis.ImageBitmap;
  const prevStage = globalThis.GPUShaderStage;
  const prevTexUsage = globalThis.GPUTextureUsage;
  const prevBufUsage = globalThis.GPUBufferUsage;
  try {
    globalThis.GPUShaderStage = { FRAGMENT: 0x0002 };
    globalThis.GPUTextureUsage = { COPY_SRC: 0x0001, COPY_DST: 0x0002, TEXTURE_BINDING: 0x0004, RENDER_ATTACHMENT: 0x0010 };
    globalThis.GPUBufferUsage = { COPY_DST: 0x0008, VERTEX: 0x0020 };
    class FakeCanvas {
      constructor(w, h) { this.width = w; this.height = h; }
    }
    class FakeImage {
      constructor(w, h) { this.naturalWidth = w; this.naturalHeight = h; this.width = w; this.height = h; }
    }
    class FakeBitmap {
      constructor(w, h) { this.width = w; this.height = h; }
    }
    globalThis.HTMLCanvasElement = FakeCanvas;
    globalThis.HTMLImageElement = FakeImage;
    globalThis.ImageBitmap = FakeBitmap;

    // Direct copyExternalImageToTexture acceptance across Image, Canvas, and ImageBitmap
    const m1 = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => m1.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const fakeCanvas = {
      width: 64,
      height: 64,
      getContext: (kind) => (kind === "webgpu" ? { configure() {}, getCurrentTexture: () => m1.ctx.getCurrentTexture() } : null),
    };
    const w2d1 = await createBloodyWeb2D(fakeCanvas);
    const img = new FakeImage(16, 12);
    const extCanvas = new FakeCanvas(16, 12);
    const extBmp = new FakeBitmap(16, 12);
    const extQuad = new Uint8Array(VERT_STRIDE * 6);
    for (const [texId, src] of [[9, img], [20, extCanvas], [21, extBmp]]) {
      const extBefore = m1.log.externalImageCopies.length;
      const passesBeforeExt = m1.log.renderPasses.length;
      w2d1.setTexture(texId, src);
      const copies = m1.log.externalImageCopies.slice(extBefore);
      assert.equal(copies.length, 2, `A7-PL-1 WebGPU: tex ${texId} must copy both premultiplied and raw companion`);
      assert.equal(copies[0].source, src);
      assert.equal(copies[1].source, src);
      assert.equal(copies[0].premultipliedAlpha, true);
      assert.equal(copies[1].premultipliedAlpha, false);
      assert.notEqual(copies[0].id, copies[1].id, `A7-PL-1 WebGPU: tex ${texId} premul and raw textures must be distinct`);
      assert.deepEqual(copies[0].size, [16, 12]);
      assert.deepEqual(copies[1].size, [16, 12]);

      const drawExt = new CmdBuilder()
        .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
        .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(extQuad.byteLength).raw(extQuad))
        .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(texId).u(SAMPLER_LINEAR_CLAMP))
        .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_ALPHA))
        .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
        .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
        .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
        .op(WASM_OP.SUBMIT)
        .bytes();
      w2d1.executeFrame({ buffer: drawExt.buffer }, drawExt.byteOffset, drawExt.byteLength);
      const extPass = m1.log.renderPasses[passesBeforeExt];
      assert.equal(extPass.bindGroups[0].bg.entries[0].resource.textureId, copies[0].id,
        `A7-PL-1 WebGPU: BLEND_ALPHA must bind premul texture for tex ${texId}`);
      assert.equal(extPass.bindGroups[1].bg.entries[0].resource.textureId, copies[1].id,
        `A7-PL-1 WebGPU: BLEND_PREMULTIPLIED must bind raw companion texture for tex ${texId}`);
    }

    // Resizing external tex 21 destroys old main + raw textures; redefining with opaque bytes destroys raw companion
    const destroyedBeforeResize = m1.log.destroyedTextures;
    w2d1.setTexture(21, new FakeBitmap(32, 32));
    assert.equal(m1.log.destroyedTextures, destroyedBeforeResize + 2,
      "A7-PL-1 WebGPU: resizing external texture must destroy previous premul and raw textures");
    const destroyedBeforeOpaque = m1.log.destroyedTextures;
    w2d1.setTexture(21, { width: 32, height: 32, data: new Uint8Array(32 * 32 * 4).fill(255) });
    assert.equal(m1.log.destroyedTextures, destroyedBeforeOpaque + 1,
      "A7-PL-1 WebGPU: redefining external texture with opaque bytes must destroy old raw companion");
    const passesBeforeOpaqueDraw = m1.log.renderPasses.length;
    const drawOpaqueRedef = new CmdBuilder()
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(extQuad.byteLength).raw(extQuad))
      .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(21).u(SAMPLER_LINEAR_CLAMP))
      .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_ALPHA))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.SUBMIT)
      .bytes();
    w2d1.executeFrame({ buffer: drawOpaqueRedef.buffer }, drawOpaqueRedef.byteOffset, drawOpaqueRedef.byteLength);
    const redefPass = m1.log.renderPasses[passesBeforeOpaqueDraw];
    assert.equal(redefPass.bindGroups.length, 1,
      "A7-PL-1 WebGPU: after opaque redefinition, BLEND_PREMULTIPLIED must reuse the main texture bind group");

    // R5-S8-1, R6-S8-2, A6-PL-2, A6-PL-3, A6-PL-4 WebGPU:
    // - Sub-rect OP_WRITE_TEX updates in place without destroying existing texture
    // - Partial write into former RT copies RT texels into raw companion via copyTextureToTexture (no destructive DST_ALPHA pass)
    // - LoadOp.Load RT without draws preserves raw companion; drawing into LoadOp.Load RT flushes to both premul and raw textures
    // - OP_WRITE_TEX inside an active RT flushes the deferred clear BEFORE queue.writeTexture (A6-PL-4)
    const qQuad = new Uint8Array(VERT_STRIDE * 6);
    const halfRed4x4 = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < halfRed4x4.length; i += 4) {
      halfRed4x4[i] = 128; halfRed4x4[i + 3] = 128;
    }
    const halfRed8x8 = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < halfRed8x8.length; i += 4) {
      halfRed8x8[i] = 128; halfRed8x8[i + 3] = 128;
    }
    const b2d = new CmdBuilder()
      // R5-S8-1: sub-rect write into tex 10
      .op(WASM_OP.DEFINE_TEX, (p) => p.u(10).u(8).u(8))
      .op(WASM_OP.WRITE_TEX, (p) => p.u(10).u(8).u(8).raw(new Uint8Array(8 * 8 * 4).fill(255)))
      .op(WASM_OP.WRITE_TEX, (p) => p.u(10).u(4).u(4).raw(halfRed4x4))
      // A6-PL-3 case 1: overwrite former RT 11, draw premul, then BEGIN_RT(Load) + END_RT without drawing, draw premul again
      .op(WASM_OP.BEGIN_RT, (p) => p.u(11).u(8).u(8).f(0).f(1).f(0).f(0.5).u(0))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.WRITE_TEX, (p) => p.u(11).u(8).u(8).raw(halfRed8x8))
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(qQuad.byteLength).raw(qQuad))
      .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
      .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(11).u(SAMPLER_LINEAR_CLAMP))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.SUBMIT)
      .op(WASM_OP.BEGIN_RT, (p) => p.u(11).u(8).u(8).f(0).f(0).f(0).f(0).u(1))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1))
      .op(WASM_OP.SET_BLEND, (p) => p.u(BLEND_PREMULTIPLIED))
      .op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(11).u(SAMPLER_LINEAR_CLAMP))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.SUBMIT)
      // A6-PL-2 & A6-PL-3 case 2: clear RT 12, partial write 4x4, then LoadOp.Load + draw into RT 12
      .op(WASM_OP.BEGIN_RT, (p) => p.u(12).u(8).u(8).f(0).f(1).f(0).f(0.5).u(0))
      .op(WASM_OP.END_RT)
      .op(WASM_OP.WRITE_TEX, (p) => p.u(12).u(4).u(4).raw(halfRed4x4))
      .op(WASM_OP.BEGIN_RT, (p) => p.u(12).u(8).u(8).f(0).f(0).f(0).f(0).u(1))
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0))
      .op(WASM_OP.END_RT)
      // A6-PL-4: BEGIN_RT(clear) on RT 13, WRITE_TEX 4x4 BEFORE END_RT -> clear pass must submit before copy+writeTexture
      .op(WASM_OP.BEGIN_RT, (p) => p.u(13).u(8).u(8).f(0).f(1).f(0).f(0.5).u(0))
      .op(WASM_OP.WRITE_TEX, (p) => p.u(13).u(4).u(4).raw(halfRed4x4))
      .op(WASM_OP.END_RT);
    const b2dBytes = b2d.bytes();
    const destroysBefore = m1.log.destroyedTextures;
    const writesBefore = m1.log.writeTextures.length;
    const passesBefore = m1.log.renderPasses.length;
    const copiesBefore = m1.log.textureCopies.length;
    const timelineBefore = m1.log.timeline.length;
    w2d1.executeFrame({ buffer: b2dBytes.buffer }, b2dBytes.byteOffset, b2dBytes.byteLength);
    assert.equal(m1.log.destroyedTextures, destroysBefore, "R5-S8-1: sub-rect OP_WRITE_TEX must not destroy existing texture");
    assert.equal(m1.log.writeTextures[writesBefore + 1].id, m1.log.writeTextures[writesBefore].id,
      "R5-S8-1: sub-rect OP_WRITE_TEX must write into the same premul texture");
    assert.deepEqual(m1.log.writeTextures[writesBefore + 1].size, [4, 4]);
    assert.deepEqual(m1.log.writeTextures[writesBefore + 1].firstPixel, [64, 0, 0, 128],
      "A6-PL-2 WebGPU: premul texture receives premultiplied bytes");
    assert.deepEqual(m1.log.writeTextures[writesBefore + 2].firstPixel, [128, 0, 0, 128],
      "A6-PL-2 WebGPU: raw companion texture receives raw unpremultiplied bytes");
    const newCopies = m1.log.textureCopies.slice(copiesBefore);
    assert.equal(newCopies.length, 3, "A6-PL-2 WebGPU: sub-rect writes into tex 10, RT 12, and RT 13 must copy into raw companions");
    const r6Passes = m1.log.renderPasses.slice(passesBefore);
    // Passes: 0=RT11 clear, 1=draw tex11 (premul), 2=draw tex11 again after LoadOp.Load, 3=RT12 clear,
    // 4=RT12 Load draw (premul tex), 5=RT12 Load draw (raw tex), 6=RT13 clear flushed before WRITE_TEX
    assert.equal(r6Passes.length, 7, `WebGPU: expected 7 passes, got ${r6Passes.length}`);
    assert.equal(r6Passes[1].pipelines[0].desc.fragment.entryPoint, "fs_2d_premultiplied");
    assert.equal(r6Passes[1].bindGroups[0].bg.id, r6Passes[2].bindGroups[0].bg.id,
      "A6-PL-3 WebGPU: LoadOp.Load + END_RT without drawing must keep binding the same raw texture");
    assert.notEqual(r6Passes[4].desc.colorAttachments[0].view.textureId, r6Passes[5].desc.colorAttachments[0].view.textureId,
      "A6-PL-3 WebGPU: drawing into LoadOp.Load RT with uploaded texels must flush to both premul and raw textures");
    // Verify A6-PL-4 timeline order for RT 13: clear renderPass MUST precede copyTexture and writeTexture
    const tl = m1.log.timeline.slice(timelineBefore);
    const rt13TexId = r6Passes[6].desc.colorAttachments[0].view.textureId;
    const clearIdx = tl.findIndex((e) => e.kind === "renderPass" && e.loadOp === "clear" && e.texId === rt13TexId);
    const copyIdx = tl.findIndex((e) => e.kind === "copyTexture" && e.srcId === rt13TexId);
    const writeIdx = tl.findIndex((e) => e.kind === "writeTexture" && e.id === rt13TexId);
    assert.ok(clearIdx >= 0 && copyIdx > clearIdx && writeIdx > copyIdx,
      `A6-PL-4 WebGPU: active RT clear (${clearIdx}) must flush before copyTexture (${copyIdx}) and writeTexture (${writeIdx})`);

    // Fallback when a browser rejects HTMLImageElement in copyExternalImageToTexture
    const m2 = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
    const origCopy = m2.device.queue.copyExternalImageToTexture;
    m2.device.queue.copyExternalImageToTexture = (src, dst, size) => {
      if (src.source instanceof FakeImage) throw new TypeError("HTMLImageElement unsupported");
      origCopy(src, dst, size);
    };
    let drawn = null;
    globalThis.document = {
      createElement(tag) {
        assert.equal(tag, "canvas");
        return {
          width: 0,
          height: 0,
          getContext(kind) {
            assert.equal(kind, "2d");
            return { drawImage(s, x, y, w, h) { drawn = { s, x, y, w, h }; } };
          },
        };
      },
    };
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => m2.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const fakeCanvas2 = {
      width: 64,
      height: 64,
      getContext: (kind) => (kind === "webgpu" ? { configure() {}, getCurrentTexture: () => m2.ctx.getCurrentTexture() } : null),
    };
    const w2d2 = await createBloodyWeb2D(fakeCanvas2);
    w2d2.setTexture(9, img);
    assert.deepEqual(drawn, { s: img, x: 0, y: 0, w: 16, h: 12 },
      "R3-S8-15: rejected HTMLImageElement must be rasterized onto a 2D canvas");
    assert.equal(m2.log.externalImageCopies.length, 2,
      "A7-PL-1 WebGPU: fallback HTMLImageElement upload must copy both premultiplied and raw companion textures");
    assert.equal(m2.log.externalImageCopies[0].premultipliedAlpha, true);
    assert.equal(m2.log.externalImageCopies[1].premultipliedAlpha, false);
    assert.notEqual(m2.log.externalImageCopies[0].id, m2.log.externalImageCopies[1].id);
    assert.deepEqual(m2.log.externalImageCopies[0].size, [16, 12]);
    assert.deepEqual(m2.log.externalImageCopies[1].size, [16, 12]);
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    globalThis.document = prevDoc;
    globalThis.HTMLCanvasElement = prevCanvas;
    globalThis.HTMLImageElement = prevImg;
    globalThis.ImageBitmap = prevBmp;
    globalThis.GPUShaderStage = prevStage;
    globalThis.GPUTextureUsage = prevTexUsage;
    globalThis.GPUBufferUsage = prevBufUsage;
  }
}

const reuploadOk = exp.run_unified_2d_reupload_frame() >>> 0;
assert.equal(reuploadOk, 1, "run_unified_2d_reupload_frame must return 1");
const reuploadPtr = exp.cmd_ptr() >>> 0;
const reuploadLen = exp.cmd_len() >>> 0;
assert.ok(reuploadLen > 0, "run_unified_2d_reupload_frame must emit commands");
const reuploadMock = createStrictMockGpuDevice("bgra8unorm");
const reuploadExec = createBloodyWebGpuExecutor(reuploadMock.device, reuploadMock.ctx, "bgra8unorm");
reuploadExec.execute(exp.memory, reuploadPtr, reuploadLen);
assert.equal(reuploadMock.log.renderPasses.length, 1, "reupload 2D frame must render 1 pass");
assert.equal(reuploadMock.log.renderPasses[0].draws.length, 1, "reupload 2D frame must draw 1 quad");
assert.ok(reuploadMock.log.writeTextures.length >= 3, "reupload 2D frame must execute 3 texture writes to slot 512");
reuploadExec.destroy();

const samplerLegacyMock = createStrictMockGpuDevice("bgra8unorm");
const samplerLegacyExec = createBloodyWebGpuExecutor(samplerLegacyMock.device, samplerLegacyMock.ctx, "bgra8unorm");
{
  const words = [];
  const cmd = (op, payload) => words.push(op, payload.length * 4, ...payload);
  cmd(WASM_OP.DEFINE_TEX, [512, 2, 2]);
  cmd(WASM_OP.CLEAR_PASS, [0, 0, 0, 0x3f800000]);
  cmd(WASM_OP.SET_TEX_SAMPLER, [512, 3]);
  cmd(WASM_OP.DRAW, [6, 1, 0, 0]);
  cmd(WASM_OP.SET_TEX_SAMPLER, [512, 2]);
  cmd(WASM_OP.DRAW, [6, 1, 6, 0]);
  cmd(WASM_OP.SUBMIT, []);
  samplerLegacyExec.executeBytes(new Uint8Array(new Uint32Array(words).buffer));
}
const samplerBgs = samplerLegacyMock.log.renderPasses[0].bindGroups;
assert.equal(samplerLegacyMock.log.renderPasses[0].draws.length, 2, "SET_TEX_SAMPLER must record both draws");
assert.equal(samplerBgs.length, 2, "SET_TEX_SAMPLER must bind both sampler bind groups in order");
assert.deepEqual(
  samplerBgs.map((b) => b.bg.entries[1].resource.desc),
  [
    { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
    { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
  ],
  "SET_TEX_SAMPLER must bind nearest clamp-to-edge first and then linear clamp-to-edge",
);
samplerLegacyExec.destroy();

// Verify all getSamplerByMode(mode) descriptors match native gpu_native_shim.c mipmapFilter parity
{
  const samplerAllMock = createStrictMockGpuDevice("bgra8unorm");
  const samplerAllExec = createBloodyWebGpuExecutor(samplerAllMock.device, samplerAllMock.ctx, "bgra8unorm");
  const allSamplersWgsl = `
@group(0) @binding(0) var s_nr: sampler;
@group(0) @binding(1) var s_lr: sampler;
@group(0) @binding(2) var s_lc: sampler;
@group(0) @binding(3) var s_nc: sampler;
@group(0) @binding(4) var s_cmp: sampler_comparison;
@group(0) @binding(5) var s_fb: sampler;
@group(0) @binding(6) var t_col: texture_2d<f32>;
@group(0) @binding(7) var t_dep: texture_depth_2d;
@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
@fragment fn fs() -> @location(0) vec4<f32> {
  let c = textureSample(t_col, s_nr, vec2<f32>(0.5))
    + textureSample(t_col, s_lr, vec2<f32>(0.5))
    + textureSample(t_col, s_lc, vec2<f32>(0.5))
    + textureSample(t_col, s_nc, vec2<f32>(0.5))
    + textureSample(t_col, s_fb, vec2<f32>(0.5));
  let d = textureSampleCompare(t_dep, s_cmp, vec2<f32>(0.5), 0.5);
  return vec4<f32>(c.rgb, d);
}
`;
  const samplerAllCmds = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s(allSamplersWgsl))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(10).u(2).u(2).u(0).q(0x06).u(1).u(1))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(11).u(2).u(2).u(3).q(0x14).u(1).u(1))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(1).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p
      .u(1).u(8)
      .u(0).u(3).u(0).q(0).q(0)
      .u(1).u(3).u(1).q(0).q(0)
      .u(2).u(3).u(2).q(0).q(0)
      .u(3).u(3).u(3).q(0).q(0)
      .u(4).u(3).u(4).q(0).q(0)
      .u(5).u(3).u(99).q(0).q(0)
      .u(6).u(2).u(10).q(0).q(0)
      .u(7).u(2).u(11).q(0).q(0))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  samplerAllExec.executeBytes(samplerAllCmds.bytes());
  assert.deepEqual(
    samplerAllMock.log.samplers.map((s) => s.desc),
    [
      { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" },
      { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" },
      { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
      { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
      { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", compare: "less-equal" },
      { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
    ],
    "getSamplerByMode must set mipmapFilter matching native samplers for all modes (0..4 and fallback)",
  );
  samplerAllExec.destroy();
}

// 12. Wave 2E: real PBR + LoadOp.Load 2D HUD overlay frame on WASM unified WebGPU ABI
const pbrHudOk = exp.run_unified_pbr_hud_frame(320, 180) >>> 0;
assert.equal(pbrHudOk, 1, "run_unified_pbr_hud_frame(320, 180) must return 1");
const pbrHudPtr = exp.cmd_ptr() >>> 0;
const pbrHudLen = exp.cmd_len() >>> 0;
assert.ok(pbrHudPtr > 0 && pbrHudLen > 0, `run_unified_pbr_hud_frame must emit commands, got ptr=${pbrHudPtr} len=${pbrHudLen}`);

const pbrHudMock = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 320, swapchainHeight: 180 });
const pbrHudExec = createBloodyWebGpuExecutor(pbrHudMock.device, pbrHudMock.ctx, "bgra8unorm");
pbrHudExec.execute(exp.memory, pbrHudPtr, pbrHudLen);

const pbrLog = pbrHudMock.log;
assert.ok(pbrLog.shaders.length >= 4, `expected PBR + shadow + post + 2D shaders, got ${pbrLog.shaders.length}`);
assert.ok(pbrLog.textures.some((t) => t.format === "depth32float"), "PBR frame must allocate depth32float textures");
assert.ok(pbrLog.textures.some((t) => t.format === "rgba16float"), "PBR frame must allocate rgba16float HDR textures");
assert.ok(
  pbrLog.samplers.some(
    (s) => s.desc.magFilter === "nearest" && s.desc.minFilter === "nearest"
      && s.desc.mipmapFilter === "nearest"
      && s.desc.addressModeU === "clamp-to-edge" && s.desc.addressModeV === "clamp-to-edge",
  ),
  "PBR frame must create NearestClamp sampler",
);
assert.ok(
  pbrLog.samplers.some((s) => s.desc.compare === "less-equal" && s.desc.mipmapFilter === "linear"),
  "PBR frame must create ComparisonLessEqual shadow sampler with linear mipmapFilter",
);

const pbrMainBindGroup = pbrLog.bindGroups.find((bg) => {
  const b3 = bg.entries.find((e) => e.binding === 3);
  const b13 = bg.entries.find((e) => e.binding === 13);
  const b16 = bg.entries.find((e) => e.binding === 16);
  const b17 = bg.entries.find((e) => e.binding === 17);
  return (
    b3?.resource?.__kind === "sampler" &&
    b3.resource.desc.magFilter === "nearest" &&
    b3.resource.desc.mipmapFilter === "nearest" &&
    b3.resource.desc.addressModeU === "clamp-to-edge" &&
    b13?.resource?.__kind === "sampler" &&
    b13.resource.desc.compare === "less-equal" &&
    b13.resource.desc.mipmapFilter === "linear" &&
    b16?.resource?.__kind === "sampler" &&
    b16.resource.desc.magFilter === "linear" &&
    b16.resource.desc.mipmapFilter === "linear" &&
    b17?.resource?.buffer?.__kind === "buffer" &&
    (b17.resource.size === undefined || b17.resource.size >= 32)
  );
});
assert.ok(
  pbrMainBindGroup,
  "PBR frame must materialize a main bind group with binding 3 (NearestClamp), binding 13 (ComparisonLessEqual), binding 16 (mat_env_samp), and binding 17 (pbr_fog buffer)",
);
const fogEntry = pbrMainBindGroup.entries.find((e) => e.binding === 17);
const fogDv = new DataView(
  fogEntry.resource.buffer.bytes.buffer,
  fogEntry.resource.buffer.bytes.byteOffset + (fogEntry.resource.offset ?? 0),
  32,
);
assert.equal(fogDv.getFloat32(12, true), 4.0, "pbr_fog buffer must encode fog_near = 4.0");
assert.equal(fogDv.getFloat32(16, true), 32.0, "pbr_fog buffer must encode fog_far = 32.0");

const maskedShadowBg = pbrLog.bindGroups.find((bg) => {
  const b3 = bg.entries.find((e) => e.binding === 3);
  const b4 = bg.entries.find((e) => e.binding === 4);
  return (
    bg.entries.length === 4 &&
    b3?.resource?.__kind === "textureView" &&
    b4?.resource?.__kind === "sampler" &&
    b4.resource.desc.magFilter === "nearest" &&
    b4.resource.desc.addressModeU === "clamp-to-edge"
  );
});
assert.ok(maskedShadowBg, "alpha-masked draw must bind NearestClamp sampler at binding 4 in masked shadow pass");

assert.ok(pbrLog.renderPasses.every((p) => p.ended), "every PBR + HUD render pass must end cleanly");
const pbrDepthOnlyPasses = pbrLog.renderPasses.filter(
  (p) => p.depthOnly && p.desc.depthStencilAttachment?.view?.format === "depth32float",
);
assert.ok(pbrDepthOnlyPasses.length >= 2, `expected at least 2 depth-only shadow/prepass passes, got ${pbrDepthOnlyPasses.length}`);
const pbrHdrPassIdx = pbrLog.renderPasses.findIndex(
  (p) => !p.depthOnly && p.desc.colorAttachments[0]?.view?.format === "rgba16float" && p.desc.depthStencilAttachment,
);
assert.ok(pbrHdrPassIdx > 0, "PBR HDR main pass must execute after shadow/depth passes");
assert.ok(
  pbrLog.renderPasses[pbrHdrPassIdx].indexedDraws.length >= 2,
  `PBR HDR main pass must draw both cube and alpha-masked sprite, got ${pbrLog.renderPasses[pbrHdrPassIdx].indexedDraws.length} indexed draws`,
);

const pbrSwapchainPasses = pbrLog.renderPasses
  .map((pass, idx) => ({ pass, idx }))
  .filter(({ pass }) => pass.usesSwapchain);
assert.equal(pbrSwapchainPasses.length, 2, `expected 2 swapchain passes (PBR post + 2D HUD overlay), got ${pbrSwapchainPasses.length}`);
const postSwapPass = pbrSwapchainPasses[0];
const hudSwapPass = pbrSwapchainPasses[1];
assert.ok(postSwapPass.idx > pbrHdrPassIdx, "PBR post pass must execute after HDR main pass");
assert.equal(
  postSwapPass.pass.desc.colorAttachments[0].loadOp,
  "clear",
  "PBR post pass targeting swapchain must use loadOp === 'clear'",
);
assert.equal(
  hudSwapPass.idx,
  pbrLog.renderPasses.length - 1,
  "2D HUD overlay pass must be the final render pass",
);
assert.equal(
  hudSwapPass.pass.desc.colorAttachments[0].loadOp,
  "load",
  "final 2D HUD overlay pass targeting swapchain must use loadOp === 'load' so PBR output is preserved",
);
assert.ok(hudSwapPass.pass.draws.length >= 1, "2D HUD overlay pass must issue at least 1 draw");
assert.ok(pbrLog.submits >= 2, `expected at least 2 submits (PBR + 2D HUD overlay), got ${pbrLog.submits}`);
assert.equal(pbrLog.destroyedBuffers, pbrLog.buffers.length, "PBR + HUD caches must destroy all buffers cleanly");
assert.equal(pbrLog.destroyedTextures, pbrLog.textures.length, "PBR + HUD caches must destroy all textures cleanly");
pbrHudExec.destroy();

// Verify swapchain format adaptation when browser canvas format is rgba8unorm instead of bgra8unorm
const pbrHudRgbaMock = createStrictMockGpuDevice("rgba8unorm", { swapchainWidth: 320, swapchainHeight: 180 });
const pbrHudRgbaExec = createBloodyWebGpuExecutor(pbrHudRgbaMock.device, pbrHudRgbaMock.ctx, "rgba8unorm");
pbrHudRgbaExec.execute(exp.memory, pbrHudPtr, pbrHudLen);
const rgbaSwapPasses = pbrHudRgbaMock.log.renderPasses.filter((p) => p.usesSwapchain);
assert.equal(rgbaSwapPasses.length, 2, "rgba8unorm canvas must still run PBR post + 2D HUD swapchain passes");
assert.equal(rgbaSwapPasses[0].desc.colorAttachments[0].loadOp, "clear");
assert.equal(rgbaSwapPasses[0].pipelines[0].desc.fragment.targets[0].format, "rgba8unorm");
assert.equal(rgbaSwapPasses[1].desc.colorAttachments[0].loadOp, "load");
assert.equal(rgbaSwapPasses[1].pipelines[0].desc.fragment.targets[0].format, "rgba8unorm");
pbrHudRgbaExec.destroy();

// 13. Round 1 fuzz consensus regressions: S4-1, S4-2, S4-3, S4-7, S4-8
{
  const m = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");

  // S4-1: short payloads throw on WebGPU (including BEGIN_RT < 28), while 28-byte and 32-byte BEGIN_RT both work
  const shortCases = [
    ["CLEAR_PASS", new CmdBuilder().op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0))],
    ["SET_SCISSOR", new CmdBuilder().op(WASM_OP.SET_SCISSOR, (p) => p.u(0).u(0))],
    ["BEGIN_RT(24)", new CmdBuilder().op(WASM_OP.BEGIN_RT, (p) => p.u(1).u(8).u(8).f(0).f(0).f(0))],
    ["CREATE_BUFFER", new CmdBuilder().op(WASM_OP.CREATE_BUFFER, (p) => p.u(1).q(16))],
    ["CREATE_BIND_GROUP", new CmdBuilder().op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(1))],
    ["CREATE_RENDER_PIPELINE", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(1).u(1))],
    ["CREATE_COMPUTE_PIPELINE", new CmdBuilder().op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(1).u(1))],
    ["BEGIN_RENDER_PASS_FULL", new CmdBuilder().op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0))],
    ["BEGIN_RENDER_PASS_MSAA", new CmdBuilder().op(WASM_OP.BEGIN_RENDER_PASS_MSAA, (p) => p.u(1).u(0))],
    ["BEGIN_RENDER_PASS_MRT", new CmdBuilder().op(WASM_OP.BEGIN_RENDER_PASS_MRT, (p) => p.u(0).u(0).u(0))],
    ["SET_TEX_SAMPLER", new CmdBuilder().op(WASM_OP.SET_TEX_SAMPLER, (p) => p.u(1))],
  ];
  for (const [label, builder] of shortCases) {
    assert.throws(() => ex.executeBytes(builder.bytes()), /short payload/, `S4-1: ${label} short payload must throw`);
  }

  // S4-3: variable-length count/length overruns throw before reading past off + plen or invoking device
  const validShader = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s("@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); } @fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }"));
  ex.executeBytes(validShader.bytes());

  const overrunCases = [
    ["COMPILE_SHADER codeLen", new CmdBuilder().op(WASM_OP.COMPILE_SHADER, (p) => p.u(2).u(0).u(999).raw([65, 66, 67, 68]))],
    ["CREATE_COMPUTE_PIPELINE entryLen", new CmdBuilder().op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(2).u(1).u(64).raw([109, 97, 105, 110]))],
    ["CREATE_BIND_GROUP entryCount", new CmdBuilder().op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(2).u(5))],
    ["CREATE_RENDER_PIPELINE attrCount", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(2).u(1).u(1).u(0).u(2).u(0).u(0).u(12).u(4).u(0).u(0))],
    ["CREATE_RENDER_PIPELINE vsLen", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(2).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).u(100).u(0))],
    ["CREATE_RENDER_PIPELINE_EX attrCount", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE_EX, (p) => p.u(2).u(1).u(1).u(0).u(2).u(0).u(0).u(0).u(0).u(1).u(0).u(0).u(0).u(12).u(3).u(0).u(0))],
    ["CREATE_RENDER_PIPELINE_MRT colorCount", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE_MRT, (p) => p.u(2).u(1).u(10).u(0).u(0).u(0).u(0).u(0).u(1).u(0).u(0).u(0).u(0).u(0))],
    ["BEGIN_RENDER_PASS_MRT count", new CmdBuilder().op(WASM_OP.BEGIN_RENDER_PASS_MRT, (p) => p.u(4).u(0).u(0).u(0).u(0).u(0).u(0).f(1))],
    ["WRITE_TEX dims", new CmdBuilder().op(WASM_OP.WRITE_TEX, (p) => p.u(5).u(16).u(16).raw([1, 2, 3, 4]))],
  ];
  for (const [label, builder] of overrunCases) {
    assert.throws(() => ex.executeBytes(builder.bytes()), /exceeds payload/, `S4-3: ${label} overrun must throw`);
  }

  // S4-2: adversarial huge legacy WRITE_BUF offset hits 256 MiB cap without signed-32-bit wraparound or OOM
  const hugeOff = new CmdBuilder()
    .op(WASM_OP.WRITE_BUF, (p) => p.u(9999).u(0xFFFFFFF0).u(4).raw([1, 2, 3, 4]));
  assert.throws(() => ex.executeBytes(hugeOff.bytes()), RangeError, "S4-2: huge legacy WRITE_BUF offset must throw RangeError");

  // S4-7: unsigned scissor width/height >= 0x80000000 clamps to target size instead of wrapping negative to 0
  const bScissor = new CmdBuilder()
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_SCISSOR, (p) => p.u(0).u(0).u(0x80000000).u(0xFFFFFFFF))
    .op(WASM_OP.SET_SCISSOR, (p) => p.u(0x80000000).u(0).u(32).u(32))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(bScissor.bytes());
  assert.deepEqual(m.log.renderPasses.at(-1).scissors, [
    { x: 0, y: 0, w: 64, h: 64 },
    { x: 64, y: 0, w: 0, h: 32 },
  ], "S4-7: high-bit unsigned scissor coordinates must clamp cleanly without signed |0 wrap");

  // S4-8: replacing an existing basic render or compute pipeline ID invalidates cached bind groups for that pipeline
  const rWgsl1 = `
@group(0) @binding(0) var<uniform> u0: vec4<f32>;
@vertex fn vs() -> @builtin(position) vec4<f32> { return u0; }
@fragment fn fs() -> @location(0) vec4<f32> { return u0; }
`;
  const rWgsl2 = `
@group(0) @binding(0) var<uniform> u0: vec4<f32>;
@vertex fn vs() -> @builtin(position) vec4<f32> { return u0 * 2.0; }
@fragment fn fs() -> @location(0) vec4<f32> { return u0; }
`;
  const cWgsl1 = `
@group(0) @binding(0) var<storage, read_write> b: array<u32>;
@compute @workgroup_size(1) fn main() { b[0] = 1u; }
`;
  const cWgsl2 = `
@group(0) @binding(0) var<storage, read_write> b: array<u32>;
@compute @workgroup_size(1) fn main() { b[0] = 2u; }
`;
  const bReplace = new CmdBuilder()
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(200).q(16).q(0x48))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(201).q(16).q(0x8c))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(200).u(0).s(rWgsl1))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(201).u(0).s(rWgsl2))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(202).u(0).s(cWgsl1))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(203).u(0).s(cWgsl2))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(300).u(200).u(1).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(301).u(202).s("main"))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(300).u(1).u(0).u(1).u(200).q(0).q(16))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(301).u(1).u(0).u(1).u(201).q(0).q(16))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(300))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(300))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_COMPUTE)
    .op(WASM_OP.SET_COMPUTE_PIPELINE, (p) => p.u(301))
    .op(WASM_OP.SET_COMPUTE_BIND_GROUP, (p) => p.u(0).u(301))
    .op(WASM_OP.DISPATCH, (p) => p.u(1).u(1).u(1))
    .op(WASM_OP.END_COMPUTE)
    // Replace pipeline IDs 300 and 301 in place and draw/dispatch with the same bind groups
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(300).u(201).u(1).u(0).u(2).u(0).u(0).u(0).u(0).s("vs").s("fs"))
    .op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(301).u(203).s("main"))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0).u(0).f(0).f(0).f(0).f(1).u(0).u(0).u(0).u(0).f(1).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(300))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(300))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_COMPUTE)
    .op(WASM_OP.SET_COMPUTE_PIPELINE, (p) => p.u(301))
    .op(WASM_OP.SET_COMPUTE_BIND_GROUP, (p) => p.u(0).u(301))
    .op(WASM_OP.DISPATCH, (p) => p.u(1).u(1).u(1))
    .op(WASM_OP.END_COMPUTE)
    .op(WASM_OP.SUBMIT);
  const rpBefore = m.log.renderPasses.length;
  const cpBefore = m.log.computePasses.length;
  ex.executeBytes(bReplace.bytes());
  const rPass1 = m.log.renderPasses[rpBefore];
  const rPass2 = m.log.renderPasses[rpBefore + 1];
  assert.notEqual(rPass1.bindGroups[0].bg.layout.ownerId, rPass2.bindGroups[0].bg.layout.ownerId,
    "S4-8: replacing render pipeline ID must invalidate cached bind group");
  assert.equal(rPass2.bindGroups[0].bg.layout.ownerId, rPass2.pipelines[0].id);
  const cPass1 = m.log.computePasses[cpBefore];
  const cPass2 = m.log.computePasses[cpBefore + 1];
  assert.notEqual(cPass1.bindGroups[0].bg.layout.ownerId, cPass2.bindGroups[0].bg.layout.ownerId,
    "S4-8: replacing compute pipeline ID must invalidate cached bind group");
  assert.equal(cPass2.bindGroups[0].bg.layout.ownerId, cPass2.pipelines[0].id);
  ex.destroy();
}

// S4-1 & S4-2 on bloody_web2d.js: short commands skip cleanly, and huge WRITE_BUF offset hits 256 MiB cap
{
  const prevNav = globalThis.navigator;
  const prevStage = globalThis.GPUShaderStage;
  const prevTexUsage = globalThis.GPUTextureUsage;
  const prevBufUsage = globalThis.GPUBufferUsage;
  try {
    globalThis.GPUShaderStage = { FRAGMENT: 0x0002 };
    globalThis.GPUTextureUsage = { COPY_SRC: 0x0001, COPY_DST: 0x0002, TEXTURE_BINDING: 0x0004, RENDER_ATTACHMENT: 0x0010 };
    globalThis.GPUBufferUsage = { COPY_DST: 0x0008, VERTEX: 0x0020 };
    const m = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => m.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const fakeCanvas = {
      width: 64,
      height: 64,
      getContext: (kind) => (kind === "webgpu" ? { configure() {}, getCurrentTexture: () => m.ctx.getCurrentTexture() } : null),
    };
    const w2d = await createBloodyWeb2D(fakeCanvas);
    const shortAndValid = new CmdBuilder()
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0)) // short (8 < 16) -> skipped
      .op(WASM_OP.BEGIN_RT, (p) => p.u(1).u(8).u(8).f(0).f(0).f(0)) // short (24 < 28) -> skipped
      .op(WASM_OP.SET_SCISSOR, (p) => p.u(0)) // short (4 < 16) -> skipped
      .op(WASM_OP.CLEAR_PASS, (p) => p.f(0).f(0).f(0).f(1)) // valid
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1)) // short (8 < 16) -> skipped
      .op(WASM_OP.DRAW, (p) => p.u(6).u(1).u(0).u(0)) // valid
      .op(WASM_OP.SUBMIT)
      .bytes();
    w2d.executeFrame({ buffer: shortAndValid.buffer }, shortAndValid.byteOffset, shortAndValid.byteLength);
    assert.equal(m.log.renderPasses.length, 1, "S4-1 Web2D: short commands must skip cleanly and allow valid pass");
    assert.equal(m.log.renderPasses[0].draws.length, 1, "S4-1 Web2D: short DRAW must be skipped");

    const hugeWrite = new CmdBuilder()
      .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0xFFFFFFF0).u(4).raw([1, 2, 3, 4]))
      .bytes();
    assert.throws(
      () => w2d.executeFrame({ buffer: hugeWrite.buffer }, hugeWrite.byteOffset, hugeWrite.byteLength),
      RangeError,
      "S4-2 Web2D: huge WRITE_BUF offset must throw RangeError",
    );
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    globalThis.GPUShaderStage = prevStage;
    globalThis.GPUTextureUsage = prevTexUsage;
    globalThis.GPUBufferUsage = prevBufUsage;
  }
}

// 14. Round 2 fuzz consensus regressions: R2-S4-2 (shadow sync for non-COPY_SRC / non-compute buffers) and R2-S4-3 (zero-CPU OP_DEFINE_TEX)
{
  // R2-S4-2a: MAP_READ | COPY_DST buffer (cannot add COPY_SRC) preserves prior aligned writes on subsequent unaligned writes
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(1).q(8).q(0x09)) // MAP_READ | COPY_DST
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(8).raw([10, 11, 12, 13, 14, 15, 16, 17]))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(1).u(1).raw([99]))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(3).u(2).raw([77, 88]))
    .op(WASM_OP.SUBMIT);
  ex.executeBytes(b.bytes());
  assert.deepEqual([...ex.resources.buffers.get(1).bytes], [10, 99, 12, 77, 88, 15, 16, 17],
    "R2-S4-2: MAP_READ | COPY_DST buffer must merge unaligned writes against prior aligned bytes");
  assert.equal(m.log.computePipelines.length, 0, "R2-S4-2: MAP_READ buffer must use shadow path, not compute merge");
  ex.destroy();

  // R2-S4-2b: device without createComputePipeline preserves prior aligned writes on subsequent unaligned writes
  const mNoComp = createStrictMockGpuDevice("bgra8unorm");
  delete mNoComp.device.createComputePipeline;
  const exNoComp = createBloodyWebGpuExecutor(mNoComp.device, mNoComp.ctx, "bgra8unorm");
  const bNoComp = new CmdBuilder()
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(1).q(8).q(0x0c)) // COPY_SRC | COPY_DST
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(0).u(8).raw([1, 2, 3, 4, 5, 6, 7, 8]))
    .op(WASM_OP.WRITE_BUF, (p) => p.u(1).u(2).u(3).raw([55, 66, 77]))
    .op(WASM_OP.SUBMIT);
  exNoComp.executeBytes(bNoComp.bytes());
  assert.deepEqual([...exNoComp.resources.buffers.get(1).bytes], [1, 2, 55, 66, 77, 6, 7, 8],
    "R2-S4-2: device without createComputePipeline must merge unaligned writes against prior aligned bytes");
  exNoComp.destroy();
}

{
  // R2-S4-3: OP_DEFINE_TEX allocates no CPU pixel buffer and recreates/clears same-size textures on both WebGPU and WebGL2
  const prevNav = globalThis.navigator;
  const prevStage = globalThis.GPUShaderStage;
  const prevTexUsage = globalThis.GPUTextureUsage;
  const prevBufUsage = globalThis.GPUBufferUsage;
  try {
    globalThis.GPUShaderStage = { FRAGMENT: 0x0002 };
    globalThis.GPUTextureUsage = { COPY_SRC: 0x0001, COPY_DST: 0x0002, TEXTURE_BINDING: 0x0004, RENDER_ATTACHMENT: 0x0010 };
    globalThis.GPUBufferUsage = { COPY_DST: 0x0008, VERTEX: 0x0020 };

    // WebGPU backend
    const m = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({ requestDevice: async () => m.device }),
          getPreferredCanvasFormat: () => "bgra8unorm",
        },
      },
      configurable: true,
    });
    const gpuCanvas = {
      width: 64,
      height: 64,
      getContext: (kind) => (kind === "webgpu" ? { configure() {}, getCurrentTexture: () => m.ctx.getCurrentTexture() } : null),
    };
    const w2dGpu = await createBloodyWeb2D(gpuCanvas);
    const halfPx = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < halfPx.length; i += 4) { halfPx[i] = 128; halfPx[i + 3] = 128; }

    // Initial large DEFINE_TEX allocates zero CPU pixels and issues no writeTexture
    const writesBeforeLarge = m.log.writeTextures.length;
    const texCountBeforeLarge = m.log.textures.length;
    const defineLarge = new CmdBuilder()
      .op(WASM_OP.DEFINE_TEX, (p) => p.u(40).u(16384).u(16384))
      .bytes();
    w2dGpu.executeFrame({ buffer: defineLarge.buffer }, defineLarge.byteOffset, defineLarge.byteLength);
    assert.equal(m.log.writeTextures.length, writesBeforeLarge,
      "R2-S4-3 WebGPU: OP_DEFINE_TEX must not call writeTexture");
    assert.equal(m.log.textures.length, texCountBeforeLarge + 1);
    assert.equal(m.log.textures.at(-1).width, 16384);
    assert.equal(m.log.textures.at(-1).height, 16384);

    // Populate tex 41 (8x8 with semi-transparent pixels -> creates premul + raw textures), then redefine same 8x8 via DEFINE_TEX
    const populate = new CmdBuilder()
      .op(WASM_OP.WRITE_TEX, (p) => p.u(41).u(8).u(8).raw(halfPx))
      .bytes();
    w2dGpu.executeFrame({ buffer: populate.buffer }, populate.byteOffset, populate.byteLength);
    const oldMainTexId = m.log.textures.at(-2).id;
    const writesBeforeRedef = m.log.writeTextures.length;
    const destroysBeforeRedef = m.log.destroyedTextures;
    const texCountBeforeRedef = m.log.textures.length;
    const redefineSame = new CmdBuilder()
      .op(WASM_OP.DEFINE_TEX, (p) => p.u(41).u(8).u(8))
      .bytes();
    w2dGpu.executeFrame({ buffer: redefineSame.buffer }, redefineSame.byteOffset, redefineSame.byteLength);
    assert.equal(m.log.writeTextures.length, writesBeforeRedef,
      "R2-S4-3 WebGPU: redefining same-size texture via OP_DEFINE_TEX must not call writeTexture");
    assert.equal(m.log.destroyedTextures, destroysBeforeRedef + 2,
      "R2-S4-3 WebGPU: redefining same-size texture via OP_DEFINE_TEX must destroy old main and raw textures");
    assert.equal(m.log.textures.length, texCountBeforeRedef + 1,
      "R2-S4-3 WebGPU: redefining same-size texture via OP_DEFINE_TEX must allocate a fresh GPU texture");
    assert.notEqual(m.log.textures.at(-1).id, oldMainTexId,
      "R2-S4-3 WebGPU: redefined same-size texture must have a new GPU texture handle");

    // WebGL2 backend
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    let glTexId = 1;
    const glTexImages = [];
    const glDeleted = [];
    const glMock = new Proxy({
      getExtension: () => null,
      createShader: () => ({}),
      shaderSource() {},
      compileShader() {},
      getShaderParameter: () => true,
      createProgram: () => ({}),
      attachShader() {},
      linkProgram() {},
      getProgramParameter: () => true,
      createVertexArray: () => ({}),
      createBuffer: () => ({}),
      bindVertexArray() {},
      bindBuffer() {},
      bufferData() {},
      bufferSubData() {},
      enableVertexAttribArray() {},
      vertexAttribPointer() {},
      getUniformLocation: () => ({}),
      useProgram() {},
      uniform1i() {},
      uniform1f() {},
      createTexture: () => ({ id: glTexId++ }),
      deleteTexture(tex) { glDeleted.push(tex); },
      deleteFramebuffer() {},
      bindTexture(_t, tex) { glMock._bound = tex; },
      texImage2D(...args) {
        glTexImages.push({ tex: glMock._bound, w: args[3], h: args[4], data: args[8] });
      },
      texSubImage2D() {},
      texParameteri() {},
      pixelStorei() {},
      activeTexture() {},
      enable() {},
      disable() {},
      blendFuncSeparate() {},
      clearColor() {},
      clear() {},
      drawArrays() {},
      scissor() {},
      viewport() {},
    }, { get: (t, k) => (k in t ? t[k] : k) });
    const glCanvas = { width: 64, height: 64, getContext: (kind) => (kind === "webgl2" ? glMock : null) };
    const w2dGl = await createBloodyWeb2D(glCanvas);
    assert.equal(w2dGl.backend, "WebGL2");

    glTexImages.length = 0;
    glDeleted.length = 0;
    w2dGl.executeFrame({ buffer: defineLarge.buffer }, defineLarge.byteOffset, defineLarge.byteLength);
    assert.equal(glTexImages.length, 1, "R2-S4-3 WebGL2: OP_DEFINE_TEX must call gl.texImage2D once");
    assert.equal(glTexImages[0].w, 16384);
    assert.equal(glTexImages[0].h, 16384);
    assert.equal(glTexImages[0].data, null, "R2-S4-3 WebGL2: OP_DEFINE_TEX must pass null data to gl.texImage2D");

    glTexImages.length = 0;
    glDeleted.length = 0;
    w2dGl.executeFrame({ buffer: populate.buffer }, populate.byteOffset, populate.byteLength);
    assert.equal(glTexImages.length, 2, "R2-S4-3 WebGL2: semi-transparent WRITE_TEX allocates premul + raw");
    const rawTex = glTexImages[1].tex;
    glTexImages.length = 0;
    w2dGl.executeFrame({ buffer: redefineSame.buffer }, redefineSame.byteOffset, redefineSame.byteLength);
    assert.equal(glTexImages.length, 1, "R2-S4-3 WebGL2: same-size OP_DEFINE_TEX must reallocate storage via texImage2D");
    assert.equal(glTexImages[0].w, 8);
    assert.equal(glTexImages[0].h, 8);
    assert.equal(glTexImages[0].data, null, "R2-S4-3 WebGL2: same-size OP_DEFINE_TEX must pass null data to clear storage");
    assert.ok(glDeleted.includes(rawTex), "R2-S4-3 WebGL2: same-size OP_DEFINE_TEX must delete stale raw companion texture");
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    globalThis.GPUShaderStage = prevStage;
    globalThis.GPUTextureUsage = prevTexUsage;
    globalThis.GPUBufferUsage = prevBufUsage;
  }
}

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
  pbrHudCmdBytes: pbrHudLen,
  pbrHudRenderPasses: pbrLog.renderPasses.length,
  pbrHudBindGroups: pbrLog.bindGroups.length,
  pbrHudSubmits: pbrLog.submits,
  pbrHudFinalLoadOp: hudSwapPass.pass.desc.colorAttachments[0].loadOp,
  legacy2dVerified: true,
  blendModesVerified: BLEND_CODES.length,
  shader2dParityVerified: true,
  opcodesVerified: verifiedOpcodeCount,
}, null, 2));
