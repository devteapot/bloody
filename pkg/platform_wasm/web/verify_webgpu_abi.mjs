import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  BLEND_ADDITIVE,
  BLEND_ALPHA,
  BLEND_CODES,
  BLEND_MULTIPLY,
  BLEND_OPAQUE,
  BLEND_PREMULTIPLIED,
  WASM_OP,
  blendStateFromCode,
  createBloodyWebGpuExecutor,
  requestBloodyWebGpuDevice,
} from "./bloody_webgpu.js";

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

function bglEntriesEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const mapA = new Map(a.map((e) => [e.binding, JSON.stringify(e)]));
  for (const e of b) {
    if (mapA.get(e.binding) !== JSON.stringify(e)) return false;
  }
  return true;
}

function createStrictMockGpuDevice(swapchainFormat = "bgra8unorm", { swapchainWidth = 0, swapchainHeight = 0, swapchainUsage = 0x0010 | 0x0001 | 0x0002 } = {}) {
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
    bindGroupLayouts: [],
    pipelineLayouts: [],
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
    usage: swapchainUsage,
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
    onSubmittedWorkDone() {
      return Promise.resolve();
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
      for (const e of desc.entries) {
        assert.ok(Number.isInteger(e.binding) && e.binding >= 0, "bgl entry binding must be non-negative int");
        assert.ok(Number.isInteger(e.visibility) && e.visibility > 0, "bgl entry visibility must be non-zero");
        assert.ok(e.buffer || e.texture || e.sampler, "bgl entry must declare buffer, texture, or sampler");
      }
      const bgl = { __kind: "bindGroupLayout", id: nextHandle++, entries: desc.entries };
      log.bindGroupLayouts.push(bgl);
      return bgl;
    },
    createPipelineLayout(desc) {
      assert.ok(Array.isArray(desc.bindGroupLayouts), "createPipelineLayout requires bindGroupLayouts");
      for (const bgl of desc.bindGroupLayouts) {
        assert.equal(bgl?.__kind, "bindGroupLayout", "pipelineLayout entries must be GPUBindGroupLayout");
      }
      const pl = { __kind: "pipelineLayout", id: nextHandle++, bindGroupLayouts: desc.bindGroupLayouts };
      log.pipelineLayouts.push(pl);
      return pl;
    },
    createRenderPipeline(desc) {
      assert.notEqual(desc.layout, "auto", "auto-layout is forbidden; createRenderPipeline must use an explicit GPUPipelineLayout");
      assert.equal(desc?.layout?.__kind, "pipelineLayout", "renderPipeline layout must be GPUPipelineLayout");
      assert.equal(desc?.vertex?.module?.__kind, "shaderModule", "renderPipeline vertex.module must be GPUShaderModule");
      assert.equal(typeof desc.vertex.entryPoint, "string");
      assert.ok(desc.vertex.entryPoint.length > 0, "vertex entryPoint must be non-empty");
      const hasFragment = desc.fragment !== undefined;
      const colorCount = hasFragment ? (desc.fragment.targets?.length ?? 0) : 0;
      const isDepthOnly = colorCount === 0;
      if (isDepthOnly) {
        assert.ok(desc.depthStencil, "depth-only renderPipeline must have depthStencil");
      }
      if (hasFragment) {
        assert.equal(desc.fragment.module.__kind, "shaderModule");
        assert.ok(desc.fragment.entryPoint.length > 0, "fragment entryPoint must be non-empty");
        assert.ok(Array.isArray(desc.fragment.targets), "fragment.targets must be an array");
      }
      const pipe = {
        __kind: "renderPipeline",
        id: nextHandle++,
        desc,
        isDepthOnly,
      };
      log.renderPipelines.push(pipe);
      return pipe;
    },
    createComputePipeline(desc) {
      assert.notEqual(desc.layout, "auto", "auto-layout is forbidden; createComputePipeline must use an explicit GPUPipelineLayout");
      assert.equal(desc?.layout?.__kind, "pipelineLayout", "computePipeline layout must be GPUPipelineLayout");
      assert.equal(desc?.compute?.module?.__kind, "shaderModule", "computePipeline compute.module must be GPUShaderModule");
      assert.ok(typeof desc.compute.entryPoint === "string" && desc.compute.entryPoint.length > 0);
      const pipe = {
        __kind: "computePipeline",
        id: nextHandle++,
        desc,
      };
      log.computePipelines.push(pipe);
      return pipe;
    },
    createBindGroup(desc) {
      assert.equal(desc?.layout?.__kind, "bindGroupLayout", "createBindGroup requires GPUBindGroupLayout");
      assert.ok(Array.isArray(desc.entries), "createBindGroup requires entries array");
      const expectedByBinding = new Map(desc.layout.entries.map((e) => [e.binding, e]));
      const seenBindings = new Set();
      for (const e of desc.entries) {
        assert.ok(Number.isInteger(e.binding) && e.binding >= 0);
        const layoutEntry = expectedByBinding.get(e.binding);
        assert.ok(layoutEntry, `binding index ${e.binding} not present in the bind group layout`);
        assert.ok(!seenBindings.has(e.binding), `duplicate binding index ${e.binding} in bind group`);
        seenBindings.add(e.binding);
        if (e.resource?.buffer) {
          assert.ok(layoutEntry.buffer, `binding ${e.binding} expects non-buffer resource per layout`);
          assert.equal(e.resource.buffer.__kind, "buffer");
          assert.ok(!e.resource.buffer.destroyed, "bindGroup references destroyed buffer");
        } else if (e.resource?.__kind === "textureView") {
          assert.ok(layoutEntry.texture, `binding ${e.binding} expects non-texture resource per layout`);
          assert.ok(!e.resource.texture?.destroyed, "bindGroup references destroyed texture");
          if (
            e.resource.format?.includes("depth") &&
            e.resource.format?.includes("stencil")
          ) {
            assert.ok(
              e.resource.aspect === "depth-only" || e.resource.aspect === "stencil-only",
              `depth-stencil texture view bound for sampling must select a single aspect, got "${e.resource.aspect}"`,
            );
          }
        } else if (e.resource?.__kind === "sampler") {
          assert.ok(layoutEntry.sampler, `binding ${e.binding} expects non-sampler resource per layout`);
          const isCmp = e.resource.desc?.compare !== undefined;
          if (layoutEntry.sampler.type === "comparison") {
            assert.ok(isCmp, `binding ${e.binding} requires a comparison sampler`);
          } else {
            assert.ok(!isCmp, `binding ${e.binding} cannot bind a comparison sampler to a non-comparison layout entry`);
          }
        } else {
          assert.fail(`invalid bindGroup resource: ${JSON.stringify(e.resource)}`);
        }
      }
      for (const req of expectedByBinding.keys()) {
        assert.ok(seenBindings.has(req), `bind group missing required layout binding ${req}`);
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
            if (dsa.depthReadOnly === true) {
              assert.equal(dsa.depthLoadOp, undefined, "depthReadOnly pass must omit depthLoadOp");
              assert.equal(dsa.depthStoreOp, undefined, "depthReadOnly pass must omit depthStoreOp");
              assert.equal(dsa.depthClearValue, undefined, "depthReadOnly pass must omit depthClearValue");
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
          let currentPipeline = null;
          const currentBindGroups = new Map();
          return {
            setPipeline(pipe) {
              assert.ok(!rec.ended, "setPipeline after pass.end()");
              assert.equal(pipe?.__kind, "renderPipeline");
              if (desc.depthStencilAttachment?.depthReadOnly === true && pipe.desc.depthStencil?.depthWriteEnabled) {
                assert.fail("cannot bind depthWriteEnabled pipeline in a depthReadOnly render pass");
              }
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
              currentPipeline = pipe;
              rec.pipelines.push(pipe);
            },
            setBindGroup(index, bg) {
              assert.ok(!rec.ended, "setBindGroup after pass.end()");
              assert.equal(bg?.__kind, "bindGroup");
              currentBindGroups.set(index, bg);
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
              const pipeLayouts = currentPipeline.desc.layout.bindGroupLayouts;
              for (let gi = 0; gi < pipeLayouts.length; gi++) {
                const bound = currentBindGroups.get(gi);
                assert.ok(bound, `draw missing bind group at index ${gi}`);
                assert.ok(
                  bound.layout.id === pipeLayouts[gi].id || bglEntriesEqual(bound.layout.entries, pipeLayouts[gi].entries),
                  `draw bind group ${gi} layout mismatch: expected ${pipeLayouts[gi].id}, got ${bound.layout.id}`,
                );
              }
              rec.draws.push({
                vertexCount,
                instanceCount,
                firstVertex,
                firstInstance,
                pipeline: currentPipeline,
                bindGroups: new Map(currentBindGroups),
              });
            },
            drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
              assert.ok(!rec.ended, "drawIndexed after pass.end()");
              assert.ok(rec.pipelines.length > 0, "drawIndexed without active render pipeline");
              assert.ok(rec.indexBuffers.length > 0, "drawIndexed without bound index buffer");
              const pipeLayouts = currentPipeline.desc.layout.bindGroupLayouts;
              for (let gi = 0; gi < pipeLayouts.length; gi++) {
                const bound = currentBindGroups.get(gi);
                assert.ok(bound, `drawIndexed missing bind group at index ${gi}`);
                assert.ok(
                  bound.layout.id === pipeLayouts[gi].id || bglEntriesEqual(bound.layout.entries, pipeLayouts[gi].entries),
                  `drawIndexed bind group ${gi} layout mismatch: expected ${pipeLayouts[gi].id}, got ${bound.layout.id}`,
                );
              }
              rec.indexedDraws.push({
                indexCount,
                instanceCount,
                firstIndex,
                baseVertex,
                firstInstance,
                pipeline: currentPipeline,
                bindGroups: new Map(currentBindGroups),
              });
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
          assert.ok(src?.texture?.__kind === "texture" || src?.texture?.__kind === "swapchainTexture");
          assert.ok(dst?.texture?.__kind === "texture" || dst?.texture?.__kind === "swapchainTexture");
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
assert.equal(log.bindGroups.length, 3, `expected 3 eagerly created bind groups (shadow, lit, compute), got ${log.bindGroups.length}`);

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

executor.destroy();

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

const pipeMock = createStrictMockGpuDevice("bgra8unorm");
const pipeExec = createBloodyWebGpuExecutor(pipeMock.device, pipeMock.ctx, "bgra8unorm");
{
  const b = new CmdBuilder();
  b.op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s("main"));
  let id = 10;
  for (const code of BLEND_CODES) {
    // Single target with instance + vertex buffer layouts and depth bias
    b.op(WASM_OP.CREATE_RENDER_PIPELINE, (p) =>
      p.u(id++).u(1).u(1).u(1).u(2).u(1).u(4).u(2).f(1.5).f(0.0).u(0).u(0).u(0).u(1).u(2).u(0)
        .u(0).u(code)
        .u(12).u(0).u(1).u(0).u(0).u(1)
        .u(16).u(1).u(1).u(1).u(0).u(2)
        .s("main").s("main"),
    );
    // 2-target MRT with per-target blend modes
    b.op(WASM_OP.CREATE_RENDER_PIPELINE, (p) =>
      p.u(id++).u(1).u(2).u(1).u(2).u(1).u(0).u(0).f(0.0).f(0.0).u(0).u(0).u(0).u(1).u(1).u(0)
        .u(0).u(code).u(3).u(BLEND_OPAQUE)
        .u(12).u(0).u(1).u(0).u(0).u(1)
        .s("main").s("main"),
    );
  }
  pipeExec.executeBytes(b.bytes());
}
assert.equal(pipeMock.log.renderPipelines.length, BLEND_CODES.length * 2);
pipeMock.log.renderPipelines.forEach((p, i) => {
  const want = blendStateFromCode(BLEND_CODES[Math.floor(i / 2)]);
  if (i % 2 === 0) {
    assert.equal(p.desc.fragment.targets.length, 1);
    assert.deepEqual(p.desc.fragment.targets[0].blend, want, `pipeline ${i} has the wrong blend state`);
    assert.equal(p.desc.vertex.buffers.length, 2);
    assert.equal(p.desc.vertex.buffers[0].arrayStride, 12);
    assert.equal(p.desc.vertex.buffers[0].stepMode, "vertex");
    assert.equal(p.desc.vertex.buffers[1].arrayStride, 16);
    assert.equal(p.desc.vertex.buffers[1].stepMode, "instance");
    assert.equal(p.desc.depthStencil.depthCompare, "greater-equal");
    assert.equal(p.desc.depthStencil.depthBias, 2);
    assert.equal(p.desc.depthStencil.depthBiasSlopeScale, 1.5);
  } else {
    assert.equal(p.desc.fragment.targets.length, 2);
    assert.deepEqual(p.desc.fragment.targets[0].blend, want, `MRT pipeline ${i} target 0 has wrong blend`);
    assert.equal(p.desc.fragment.targets[1].blend, undefined, `MRT pipeline ${i} target 1 must be opaque`);
  }
});
pipeExec.destroy();

const repo = path.resolve(import.meta.dirname, "../../..");
const readSource = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const section = (src, start, end) => {
  const from = src.indexOf(start);
  assert.ok(from >= 0, `source section not found: ${start}`);
  return src.slice(from, src.indexOf(end, from));
};

// Full GPU opcode parity check: every unified WASM_OP_* constant in pkg/gpu_api/ vs bloody_webgpu.js.
const DELETED_OPCODES = new Set([
  "CLEAR_PASS",
  "SET_BLEND",
  "DEFINE_TEX",
  "BEGIN_RT",
  "END_RT",
  "SET_TEX_SAMPLER",
  "CREATE_RENDER_PIPELINE_EX",
  "BEGIN_RENDER_PASS_MSAA",
  "CREATE_RENDER_PIPELINE_MRT",
  "BEGIN_RENDER_PASS_MRT",
]);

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
      assert.ok(!DELETED_OPCODES.has(name), `Deleted legacy/duplicate opcode gpu_api.WASM_OP_${name} must not exist in ${file}`);
      assert.ok(!bloodOps.has(name), `Duplicate Blood opcode constant gpu_api.WASM_OP_${name} in ${file}`);
      assert.ok(!bloodByVal.has(val), `Duplicate Blood opcode value ${val} (${bloodByVal.get(val)} vs ${name}) in ${file}`);
      bloodOps.set(name, val);
      bloodByVal.set(val, name);
    }
  }
  assert.ok(bloodOps.size >= 39, `Expected at least 39 unified GPU opcodes in pkg/gpu_api/, found ${bloodOps.size}`);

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
    assert.ok(!DELETED_OPCODES.has(name), `Deleted opcode WASM_OP.${name} must not exist in bloody_webgpu.js`);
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
assert.deepEqual(blendStateFromCode(BLEND_MULTIPLY).color, { srcFactor: "dst", dstFactor: "one-minus-src-alpha", operation: "add" });

// 8. Regression tests for S8-67..S8-78 (WebGPU & Web2D)
// Helpers for unified CREATE_BIND_GROUP_LAYOUT, CREATE_RENDER_PIPELINE, and BEGIN_RENDER_PASS_FULL payloads
function encBgl(p, id, entries) {
  p.u(id).u(entries.length);
  for (const e of entries) {
    p.u(e.binding).u(e.vis).u(e.kind).u(e.p0 ?? 0).u(e.p1 ?? 0).u(e.p2 ?? 0);
  }
}
function encSimplePipe(
  p,
  id,
  shaderId,
  colorFmts = [1],
  { sampleCount = 1, blend = 0, vs = "vs", fs = "fs", bgls = [], hasDepth = 0, depthFmt = 2, depthWrite = 0 } = {},
) {
  p.u(id).u(shaderId).u(colorFmts.length).u(hasDepth).u(depthFmt).u(depthWrite).u(0).u(0).f(0).f(0).u(0).u(0).u(0).u(sampleCount).u(0).u(bgls.length);
  for (const fmt of colorFmts) p.u(fmt).u(blend);
  for (const bglId of bgls) p.u(bglId);
  p.s(vs).s(fs);
}
function encPass(p, colors, depth = null) {
  p.u(colors.length);
  for (const c of colors) {
    const hasRes = c.resolve !== undefined ? 1 : 0;
    const cl = c.clear ?? [0, 0, 0, 1];
    p.u(c.target).u(hasRes).u(c.resolve ?? 0).u(c.load ?? 0).u(c.store ?? 0).f(cl[0]).f(cl[1]).f(cl[2]).f(cl[3]);
  }
  if (depth) {
    p.u(1).u(depth.target).u(depth.load ?? 0).u(depth.store ?? 0).f(depth.clear ?? 1).u(depth.readOnly ? 1 : 0);
  } else {
    p.u(0).u(0).u(0).u(0).f(1).u(0);
  }
}

// S8-67: DRAW_INDIRECT and DRAW_INDEXED_INDIRECT (with pending bind group flushed)
{
  const m = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const completedFences = [];
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm", {
    onFenceCompleted: (fid) => completedFences.push(fid),
  });
  const b = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s("vs/fs"))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(9).q(20).q(0x108))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 1, 1, [1]))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.DRAW_INDIRECT, (p) => p.u(9).q(0))
    .op(WASM_OP.DRAW_INDEXED_INDIRECT, (p) => p.u(9).q(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(7));
  ex.executeBytes(b.bytes());
  assert.equal(m.log.renderPasses[0].indirectDraws.length, 1, "S8-67: drawIndirect must execute");
  assert.equal(m.log.renderPasses[0].indexedIndirectDraws.length, 1, "S8-67: drawIndexedIndirect must execute");
  assert.equal(ex.stats.lastSubmittedFenceId, 7, "SUBMIT must record submitted fence_id");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(ex.stats.lastCompletedFenceId, 7, "onSubmittedWorkDone must advance lastCompletedFenceId");
  assert.deepEqual(completedFences, [7], "onFenceCompleted callback must fire with decoded fence_id");
  ex.destroy();
}

// S8-68: Cube and 1-layer 2D array texture views receive their dimension
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s("wgsl"))
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 10, [
      { binding: 0, vis: 2, kind: 3, p0: 0, p1: 2, p2: 0 }, // cube float
      { binding: 1, vis: 2, kind: 3, p0: 0, p1: 1, p2: 0 }, // 2d-array float
    ]))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 1, 1, [1], { bgls: [10] }))
    .op(WASM_OP.CREATE_TEXTURE_ARRAY, (p) => p.u(6).u(4).u(4).u(6).u(2).u(0).q(6).u(1).u(1)) // cube
    .op(WASM_OP.CREATE_TEXTURE_ARRAY, (p) => p.u(7).u(4).u(4).u(1).u(1).u(0).q(6).u(1).u(1)) // 1-layer 2d-array
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(1).u(10).u(2).u(0).u(2).u(6).q(0).q(0).u(1).u(2).u(7).q(0).q(0))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
  ex.executeBytes(b.bytes());
  const bgEntries = m.log.bindGroups[0].entries;
  assert.equal(bgEntries[0].resource.dimension, "cube", "S8-68: cube texture view must pass dimension='cube'");
  assert.equal(bgEntries[1].resource.dimension, "2d-array", "S8-68: 1-layer array texture view must pass dimension='2d-array'");
  ex.destroy();
}

// S8-69: depth24plus-stencil8 sets stencilLoadOp/stencilStoreOp across single, MSAA, and MRT passes
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const b = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(5).u(16).u(16).u(0).q(0x10).u(1).u(1))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(6).u(16).u(16).u(10).q(0x10).u(1).u(1)) // depth24plus-stencil8
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(7).u(16).u(16).u(0).q(0x10).u(1).u(4)) // MSAA color
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(8).u(16).u(16).u(10).q(0x10).u(1).u(4)) // MSAA depth24plus-stencil8
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 5 }], { target: 6, load: 0, store: 0 }))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 7, resolve: 5 }], { target: 8, load: 1, store: 0 }))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 5 }], { target: 6, load: 0, store: 1 }))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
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
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 1, 1, [1]))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_VERTEX_BUFFER, (p) => p.u(0).u(9).q(0).q(0))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.DESTROY_BUFFER, (p) => p.u(9))
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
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

// 9. Explicit BindGroupLayout contracts: shared layout with unused binding succeeds,
// incompatible bindings fail eagerly at CREATE_BIND_GROUP, and destroyed handles fail safely.
{
  const m = createStrictMockGpuDevice("bgra8unorm");
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");
  const sharedWgslA = `
@group(0) @binding(0) var<uniform> u0: vec4<f32>;
@group(0) @binding(1) var<uniform> u1: vec4<f32>;
@vertex fn vs() -> @builtin(position) vec4<f32> { return u0; }
@fragment fn fs() -> @location(0) vec4<f32> { return u1; }
`;
  const sharedWgslB = `
@group(0) @binding(0) var<uniform> u0: vec4<f32>;
@vertex fn vs() -> @builtin(position) vec4<f32> { return u0; }
@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }
`;
  const sharedOk = new CmdBuilder()
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(1).u(0).s(sharedWgslA))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(2).u(0).s(sharedWgslB))
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 10, [
      { binding: 0, vis: 3, kind: 0 },
      { binding: 1, vis: 2, kind: 0 },
    ]))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(2).q(16).q(0x48))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(3).u(2).u(2).u(0).q(0x06).u(1).u(1))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 1, 1, [1], { bgls: [10] }))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 2, 2, [1], { bgls: [10] }))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(1).u(10).u(2).u(0).u(1).u(2).q(0).q(16).u(1).u(1).u(2).q(0).q(16))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(2))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
  ex.executeBytes(sharedOk.bytes());
  assert.equal(m.log.renderPasses[0].draws.length, 2, "two pipelines sharing one explicit BindGroupLayout must draw cleanly");
  assert.equal(m.log.bindGroups.length, 1, "bind group must be created once eagerly without per-pipeline cloning");

  // Incompatible binding kind fails eagerly at CREATE_BIND_GROUP.
  const badKind = new CmdBuilder()
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(2).u(10).u(2).u(0).u(1).u(2).q(0).q(16).u(1).u(2).u(3).q(0).q(0));
  assert.throws(() => ex.executeBytes(badKind.bytes()), /non-texture resource/,
    "incompatible binding resource kind must fail eagerly at CREATE_BIND_GROUP");

  // Destroyed texture referenced by CREATE_BIND_GROUP fails cleanly.
  const staleTexCmds = new CmdBuilder()
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 11, [{ binding: 0, vis: 2, kind: 3, p0: 0, p1: 0, p2: 0 }]))
    .op(WASM_OP.DESTROY_TEXTURE, (p) => p.u(3))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(3).u(11).u(1).u(0).u(2).u(3).q(0).q(0));
  assert.throws(() => ex.executeBytes(staleTexCmds.bytes()), /unknown or destroyed texture/,
    "destroyed texture handle in CREATE_BIND_GROUP must fail cleanly");

  // Destroyed BindGroupLayout referenced by CREATE_BIND_GROUP fails cleanly.
  const staleBglCmds = new CmdBuilder()
    .op(WASM_OP.DESTROY_BIND_GROUP_LAYOUT, (p) => p.u(10))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(4).u(10).u(2).u(0).u(1).u(2).q(0).q(16).u(1).u(1).u(2).q(0).q(16));
  assert.throws(() => ex.executeBytes(staleBglCmds.bytes()), /unknown or destroyed bind group layout|unknown bindGroupLayout/,
    "destroyed BindGroupLayout handle in CREATE_BIND_GROUP must fail cleanly");

  ex.destroy();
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
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 10 }], { target: 11 }))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 12 }], { target: 13 }))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 14, resolve: 10 }]))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 10 }, { target: 12 }], { target: 13 }))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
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
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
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
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 1, 1, [1], { sampleCount: 4, fs: "fs1" }))
    // MRT pipeline compiled for [rgba16float (3), bgra8unorm (1)]
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 2, 1, [3, 1], { fs: "fs2" }))
    // MSAA pass resolving bgra8unorm MSAA tex to rgba8unorm canvas (0)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 10, resolve: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    // MSAA pass resolving rgba8unorm MSAA tex to rgba8unorm canvas (0)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 11, resolve: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    // MRT pass targeting [offscreen rgba16float (12), canvas rgba8unorm (0)]
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 12 }, { target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(2))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
  ex.executeBytes(b.bytes());
  assert.equal(m.log.renderPasses.length, 4, "R4-S8-2/R5-S8-3: MSAA (plus canvas blit) and MRT passes to rgba8unorm canvas must all validate");
  assert.equal(m.log.renderPasses[0].pipelines[0].desc.fragment.targets[0].format, "bgra8unorm");
  assert.equal(m.log.renderPasses[1].desc.colorAttachments[0].view.isSwapchain, true);
  assert.equal(m.log.renderPasses[1].pipelines[0].desc.fragment.targets[0].format, "rgba8unorm");
  assert.equal(m.log.renderPasses[2].pipelines[0].desc.fragment.targets[0].format, "rgba8unorm");
  assert.equal(m.log.renderPasses[3].pipelines[0].desc.fragment.targets[0].format, "rgba16float");
  assert.equal(m.log.renderPasses[3].pipelines[0].desc.fragment.targets[1].format, "rgba8unorm");

  // R5-S8-3: offscreen MSAA resolve and canvas MSAA resolve share the same MSAA backing texture in both orders
  const bMsaaShare = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(15).u(64).u(64).u(1).q(0x10).u(1).u(1))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 10, resolve: 15, clear: [1, 0, 0, 1] }]))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 10, resolve: 0, load: 1 }]))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 10, resolve: 0, clear: [0, 1, 0, 1] }]))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 10, resolve: 15, load: 1 }]))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(2));
  const beforeMsaa = m.log.renderPasses.length;
  ex.executeBytes(bMsaaShare.bytes());
  const msaaTexId = ex.resources.textures.get(10).texture.id;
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
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 50, [{ binding: 0, vis: 4, kind: 2 }]))
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 51, [
      { binding: 0, vis: 4, kind: 2 },
      { binding: 1, vis: 4, kind: 0 },
    ]))
    .op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(50).u(50).u(1).u(50).s("main"))
    .op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(51).u(51).u(1).u(51).s("main"))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(50).u(50).u(1).u(0).u(1).u(50).q(0).q(16))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(51).u(51).u(2).u(0).u(1).u(50).q(0).q(16).u(1).u(1).u(51).q(0).q(16))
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
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 52, [{ binding: 0, vis: 3, kind: 0 }]))
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 53, [
      { binding: 0, vis: 1, kind: 0 },
      { binding: 1, vis: 2, kind: 0 },
    ]))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 52, 52, [0], { bgls: [52] }))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 53, 53, [0], { bgls: [53] }))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(52).u(52).u(1).u(0).u(1).u(51).q(0).q(16))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(53).u(53).u(2).u(0).u(1).u(51).q(0).q(16).u(1).u(1).u(51).q(0).q(16))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(52))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(52))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(53))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(53))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(3));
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
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 20, [
      { binding: 0, vis: 2, kind: 3, p0: 2, p1: 0, p2: 0 }, // depth 2d
      { binding: 1, vis: 2, kind: 3, p0: 2, p1: 1, p2: 0 }, // depth 2d-array
    ]))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(20).u(16).u(16).u(10).q(0x14).u(1).u(1)) // depth24plus-stencil8
    .op(WASM_OP.CREATE_TEXTURE_ARRAY, (p) => p.u(21).u(16).u(16).u(2).u(1).u(10).q(0x14).u(1).u(1)) // 2d-array depth24plus-stencil8
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 1, 1, [1], { bgls: [20] }))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(1).u(20).u(2).u(0).u(2).u(20).q(0).q(0).u(1).u(2).u(21).q(0).q(0))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [], { target: 20 }))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
  ex.executeBytes(b.bytes());
  assert.equal(m.log.renderPasses[0].desc.depthStencilAttachment.view.aspect, "all");
  assert.equal(m.log.bindGroups[0].entries[0].resource.aspect, "depth-only",
    "R3-S8-6: depth24plus-stencil8 binding must use depth-only view");
  assert.equal(m.log.bindGroups[0].entries[1].resource.aspect, "depth-only",
    "R3-S8-6: depth24plus-stencil8 array binding must use depth-only view");
  assert.equal(m.log.bindGroups[0].entries[1].resource.dimension, "2d-array");
  ex.destroy();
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
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 10, [
      { binding: 0, vis: 2, kind: 4, p0: 0 },
      { binding: 1, vis: 2, kind: 4, p0: 0 },
      { binding: 2, vis: 2, kind: 4, p0: 0 },
      { binding: 3, vis: 2, kind: 4, p0: 0 },
      { binding: 4, vis: 2, kind: 4, p0: 2 },
      { binding: 5, vis: 2, kind: 4, p0: 0 },
      { binding: 6, vis: 2, kind: 3, p0: 0, p1: 0, p2: 0 },
      { binding: 7, vis: 2, kind: 3, p0: 2, p1: 0, p2: 0 },
    ]))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(10).u(2).u(2).u(0).q(0x06).u(1).u(1))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(11).u(2).u(2).u(2).q(0x14).u(1).u(1))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 1, 1, [1], { bgls: [10] }))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p
      .u(1).u(10).u(8)
      .u(0).u(3).u(0).q(0).q(0)
      .u(1).u(3).u(1).q(0).q(0)
      .u(2).u(3).u(2).q(0).q(0)
      .u(3).u(3).u(3).q(0).q(0)
      .u(4).u(3).u(4).q(0).q(0)
      .u(5).u(3).u(99).q(0).q(0)
      .u(6).u(2).u(10).q(0).q(0)
      .u(7).u(2).u(11).q(0).q(0))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(1))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(1))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
  samplerAllExec.executeBytes(samplerAllCmds.bytes());
  assert.deepEqual(
    samplerAllMock.log.samplers.map((s) => s.desc),
    [
      { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" },
      { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat", maxAnisotropy: 8 },
      { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", maxAnisotropy: 8 },
      { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
      { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", compare: "less-equal" },
      { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", maxAnisotropy: 8 },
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

const pbrSceneBindGroup = pbrLog.bindGroups.find((bg) => {
  const b13 = bg.entries.find((e) => e.binding === 13);
  const b17 = bg.entries.find((e) => e.binding === 17);
  return (
    b13?.resource?.__kind === "sampler" &&
    b13.resource.desc.compare === "less-equal" &&
    b13.resource.desc.mipmapFilter === "linear" &&
    b17?.resource?.buffer?.__kind === "buffer" &&
    (b17.resource.size === undefined || b17.resource.size >= 32)
  );
});
assert.ok(
  pbrSceneBindGroup,
  "PBR frame must materialize a @group(0) scene bind group with binding 13 (ComparisonLessEqual) and binding 17 (pbr_fog buffer)",
);
const pbrMaterialBindGroup = pbrLog.bindGroups.find((bg) => {
  const b1 = bg.entries.find((e) => e.binding === 1);
  const b6 = bg.entries.find((e) => e.binding === 6);
  return (
    bg.entries.length === 7 &&
    b1?.resource?.__kind === "sampler" &&
    b1.resource.desc.magFilter === "nearest" &&
    b1.resource.desc.mipmapFilter === "nearest" &&
    b1.resource.desc.addressModeU === "clamp-to-edge" &&
    b6?.resource?.__kind === "sampler" &&
    b6.resource.desc.magFilter === "linear" &&
    b6.resource.desc.mipmapFilter === "linear"
  );
});
assert.ok(
  pbrMaterialBindGroup,
  "PBR frame must materialize a @group(1) material bind group with binding 1 (NearestClamp) and binding 6 (mat_env_samp)",
);
const fogEntry = pbrSceneBindGroup.entries.find((e) => e.binding === 17);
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
const pbrHdrPass = pbrLog.renderPasses[pbrHdrPassIdx];
assert.ok(
  pbrHdrPass.indexedDraws.length >= 5,
  `PBR HDR main pass must draw cube, alpha-masked sprite, two opaque custom cubes, and one blended custom quad, got ${pbrHdrPass.indexedDraws.length} indexed draws`,
);

// Verify M2 custom lit PBR materials share one shader pipeline across two distinct @group(2) uniform buffers.
const customMatShaders = pbrLog.shaders.filter((s) => s.code.includes("u_custom_tint"));
assert.equal(customMatShaders.length, 1, `expected exactly 1 custom material shader module, got ${customMatShaders.length}`);
const customMatShader = customMatShaders[0];
const customMatPipelines = pbrLog.renderPipelines.filter((p) => p.desc.fragment?.module === customMatShader);
assert.equal(
  customMatPipelines.length,
  3,
  `expected 3 compiled pipelines (normal, mirrored, double-sided) for 1 custom shader, got ${customMatPipelines.length}`,
);
for (const p of customMatPipelines) {
  assert.equal(p.desc.fragment.targets[0].blend, undefined, "opaque custom pipeline must not enable alpha blending");
  assert.equal(p.desc.depthStencil.depthWriteEnabled, true, "opaque custom pipeline must enable depth writes");
}

const customDraws = pbrHdrPass.indexedDraws.filter((d) => d.pipeline?.desc?.fragment?.module === customMatShader);
assert.equal(customDraws.length, 2, `expected 2 custom-material indexed draws in PBR HDR pass, got ${customDraws.length}`);
assert.equal(
  customDraws[0].pipeline.id,
  customDraws[1].pipeline.id,
  "both custom-material draws must share the same compiled render pipeline",
);
assert.ok(
  customDraws[0].pipeline.desc.layout.bindGroupLayouts[2]?.entries?.some((e) => e.binding === 0),
  "custom material pipeline explicit @group(2) layout must include @binding(0)",
);

// Verify static blended custom PBR material compiles 3 alpha-blended pipelines, skips shadow/prepass, and draws in the transparent section.
const customBlendShaders = pbrLog.shaders.filter((s) => s.code.includes("u_custom_blend"));
assert.equal(customBlendShaders.length, 1, `expected exactly 1 blended custom shader module, got ${customBlendShaders.length}`);
const customBlendShader = customBlendShaders[0];
const customBlendPipelines = pbrLog.renderPipelines.filter((p) => p.desc.fragment?.module === customBlendShader);
assert.equal(
  customBlendPipelines.length,
  3,
  `expected 3 compiled pipelines (normal, mirrored, double-sided) for blended custom shader, got ${customBlendPipelines.length}`,
);
const expectedAlphaBlend = blendStateFromCode(BLEND_ALPHA);
for (const p of customBlendPipelines) {
  assert.deepEqual(p.desc.fragment.targets[0].blend, expectedAlphaBlend, "blended custom pipeline must use standard alpha blending");
  assert.equal(p.desc.depthStencil.depthWriteEnabled, false, "blended custom pipeline must disable depth writes");
  assert.equal(p.desc.depthStencil.depthCompare, "greater-equal", "blended custom pipeline must keep Reverse-Z depth test");
}
const customBlendDraws = pbrHdrPass.indexedDraws.filter((d) => d.pipeline?.desc?.fragment?.module === customBlendShader);
assert.equal(customBlendDraws.length, 1, `expected 1 blended custom indexed draw in PBR HDR pass, got ${customBlendDraws.length}`);
assert.equal(
  customBlendDraws[0].pipeline.desc.primitive.cullMode,
  "none",
  "double-sided blended custom draw must bind the double-sided (cullMode='none') blended pipeline",
);
assert.equal(
  pbrHdrPass.indexedDraws[pbrHdrPass.indexedDraws.length - 1],
  customBlendDraws[0],
  "blended custom draw must execute in the transparent section after opaque draws",
);
for (const dp of pbrDepthOnlyPasses) {
  assert.ok(
    dp.indexedDraws.every((d) => d.pipeline?.desc?.fragment?.module !== customBlendShader),
    "blended custom draw must skip shadow and depth prepass passes",
  );
}

const group2Binds = pbrHdrPass.bindGroups.filter((b) => b.index === 2);
assert.equal(group2Binds.length, 3, `expected 3 @group(2) bind group binds in PBR HDR pass (2 opaque + 1 blended), got ${group2Binds.length}`);
const customBg1 = customDraws[0].bindGroups.get(2);
const customBg2 = customDraws[1].bindGroups.get(2);
const customBlendBg = customBlendDraws[0].bindGroups.get(2);
assert.ok(customBg1 && customBg2 && customBlendBg, "all custom-material draws must bind @group(2)");
assert.equal(group2Binds[0].bg.id, customBg1.id, "first @group(2) setBindGroup must match first opaque custom draw");
assert.equal(group2Binds[1].bg.id, customBg2.id, "second @group(2) setBindGroup must match second opaque custom draw");
assert.equal(group2Binds[2].bg.id, customBlendBg.id, "third @group(2) setBindGroup must match blended custom draw");
assert.equal(customBlendBg.layout.id, customBlendDraws[0].pipeline.desc.layout.bindGroupLayouts[2].id, "blended @group(2) bind group must match blended pipeline explicit layout");
const customBlendEntry = customBlendBg.entries.find((e) => e.binding === 0);
assert.equal(customBlendEntry?.resource?.buffer?.__kind, "buffer", "blended @group(2) binding 0 must bind a uniform buffer");
assert.ok(customBlendEntry.resource.buffer.destroyed, "blended custom uniform buffer must be destroyed on teardown");
assert.notEqual(customBg1.id, customBg2.id, "the two custom-material draws must bind distinct @group(2) bind groups");
assert.equal(customBg1.layout.id, customDraws[0].pipeline.desc.layout.bindGroupLayouts[2].id, "custom @group(2) bind group 1 must match shared pipeline explicit layout");
assert.equal(customBg2.layout.id, customDraws[1].pipeline.desc.layout.bindGroupLayouts[2].id, "custom @group(2) bind group 2 must match shared pipeline explicit layout");

const customEntry1 = customBg1.entries.find((e) => e.binding === 0);
const customEntry2 = customBg2.entries.find((e) => e.binding === 0);
assert.equal(customEntry1?.resource?.buffer?.__kind, "buffer", "custom @group(2) binding 0 draw 1 must bind a buffer");
assert.equal(customEntry2?.resource?.buffer?.__kind, "buffer", "custom @group(2) binding 0 draw 2 must bind a buffer");
const customBuf1 = customEntry1.resource.buffer;
const customBuf2 = customEntry2.resource.buffer;
assert.notEqual(customBuf1.id, customBuf2.id, "the two @group(2) bind groups must reference distinct uniform buffers");
assert.ok((customBuf1.usage & 0x0040) !== 0, "custom material buffer 1 must have UNIFORM usage");
assert.ok((customBuf2.usage & 0x0040) !== 0, "custom material buffer 2 must have UNIFORM usage");
assert.ok(customBuf1.destroyed && customBuf2.destroyed, "both custom material uniform buffers must be destroyed on teardown");

const readTintVec4 = (entry) => {
  const b = entry.resource.buffer.bytes;
  const dv = new DataView(b.buffer, b.byteOffset + (entry.resource.offset ?? 0), 16);
  return [dv.getFloat32(0, true), dv.getFloat32(4, true), dv.getFloat32(8, true), dv.getFloat32(12, true)];
};
const tintA = readTintVec4(customEntry1);
const tintB = readTintVec4(customEntry2);
assert.notDeepEqual(tintA, tintB, "the two custom uniform buffers must contain distinct written data");
const expectedTints = [
  [0.75, 0.25, 0.125, 1.0],
  [0.125, 0.5, 0.875, 1.0],
];
for (const want of expectedTints) {
  assert.ok(
    (tintA[0] === want[0] && tintA[1] === want[1] && tintA[2] === want[2] && tintA[3] === want[3])
      || (tintB[0] === want[0] && tintB[1] === want[1] && tintB[2] === want[2] && tintB[3] === want[3]),
    `expected custom uniform buffer data ${JSON.stringify(want)}, got ${JSON.stringify([tintA, tintB])}`,
  );
}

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
assert.equal(pbrHudExec.resources.buffers.size, 0, "teardown must leave zero leaked buffer handles");
assert.equal(pbrHudExec.resources.textures.size, 0, "teardown must leave zero leaked texture handles");
assert.equal(pbrHudExec.resources.shaders.size, 0, "teardown must leave zero leaked shader handles");
assert.equal(pbrHudExec.resources.renderPipelines.size, 0, "teardown must leave zero leaked render pipeline handles");
assert.equal(pbrHudExec.resources.computePipelines.size, 0, "teardown must leave zero leaked compute pipeline handles");
assert.equal(pbrHudExec.resources.bindGroups.size, 0, "teardown must leave zero leaked bind group handles");
assert.equal(pbrHudExec.resources.bindGroupLayouts.size, 0, "teardown must leave zero leaked bind group layout handles");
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
assert.equal(pbrHudRgbaExec.resources.buffers.size, 0, "rgba8unorm replay must leave zero leaked buffers");
assert.equal(pbrHudRgbaExec.resources.textures.size, 0, "rgba8unorm replay must leave zero leaked textures");
assert.equal(pbrHudRgbaExec.resources.shaders.size, 0, "rgba8unorm replay must leave zero leaked shaders");
assert.equal(pbrHudRgbaExec.resources.renderPipelines.size, 0, "rgba8unorm replay must leave zero leaked render pipelines");
assert.equal(pbrHudRgbaExec.resources.bindGroups.size, 0, "rgba8unorm replay must leave zero leaked bind groups");
assert.equal(pbrHudRgbaExec.resources.bindGroupLayouts.size, 0, "rgba8unorm replay must leave zero leaked bind group layouts");
pbrHudRgbaExec.destroy();

// 13. Round 1 fuzz consensus regressions: S4-1, S4-2, S4-3, S4-7, S4-8
{
  const m = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 64, swapchainHeight: 64 });
  const ex = createBloodyWebGpuExecutor(m.device, m.ctx, "bgra8unorm");

  // S4-1: short payloads throw on WebGPU, and deleted legacy/duplicate opcodes are rejected as unknown opcodes
  for (const legacyCode of [1, 6, 9, 11, 12, 41, 42, 44, 45, 50]) {
    assert.throws(
      () => ex.executeBytes(new CmdBuilder().op(legacyCode, (p) => p.u(0).u(0).u(0).u(0).u(0).u(0).u(0).u(0)).bytes()),
      /unknown opcode/,
      `Deleted opcode ${legacyCode} must be rejected`,
    );
  }
  const shortCases = [
    ["SUBMIT", new CmdBuilder().op(WASM_OP.SUBMIT, (p) => p.u(1))],
    ["SET_SCISSOR", new CmdBuilder().op(WASM_OP.SET_SCISSOR, (p) => p.u(0).u(0))],
    ["CREATE_BUFFER", new CmdBuilder().op(WASM_OP.CREATE_BUFFER, (p) => p.u(1).q(16))],
    ["CREATE_BIND_GROUP", new CmdBuilder().op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(1))],
    ["CREATE_RENDER_PIPELINE", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(1).u(1))],
    ["CREATE_COMPUTE_PIPELINE", new CmdBuilder().op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(1).u(1))],
    ["BEGIN_RENDER_PASS_FULL", new CmdBuilder().op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(0).u(0))],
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
    ["CREATE_COMPUTE_PIPELINE entryLen", new CmdBuilder().op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(2).u(1).u(0).u(64).raw([109, 97, 105, 110]))],
    ["CREATE_BIND_GROUP entryCount", new CmdBuilder().op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(2).u(1).u(5))],
    ["CREATE_RENDER_PIPELINE colorCount", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(2).u(1).u(10).u(0).u(2).u(0).u(0).u(0).f(0).f(0).u(0).u(0).u(0).u(1).u(0).u(0).u(0).u(0))],
    ["CREATE_RENDER_PIPELINE vbufCount", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(2).u(1).u(0).u(1).u(2).u(1).u(0).u(0).f(0).f(0).u(0).u(0).u(0).u(1).u(5).u(0).u(0).u(0))],
    ["CREATE_RENDER_PIPELINE vsLen", new CmdBuilder().op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => p.u(2).u(1).u(0).u(1).u(2).u(1).u(0).u(0).f(0).f(0).u(0).u(0).u(0).u(1).u(0).u(0).u(100).u(0))],
    ["BEGIN_RENDER_PASS_FULL count", new CmdBuilder().op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => p.u(4).u(0).u(0).u(0).u(0).f(1).u(0))],
    ["WRITE_TEX dims", new CmdBuilder().op(WASM_OP.WRITE_TEX, (p) => p.u(5).u(16).u(16).raw([1, 2, 3, 4]))],
  ];
  for (const [label, builder] of overrunCases) {
    assert.throws(() => ex.executeBytes(builder.bytes()), /exceeds payload/, `S4-3: ${label} overrun must throw`);
  }

  // Unknown buffer id in WRITE_BUF throws cleanly (no legacy fallback buffer)
  const unknownBufWrite = new CmdBuilder()
    .op(WASM_OP.WRITE_BUF, (p) => p.u(9999).u(0).u(4).raw([1, 2, 3, 4]));
  assert.throws(() => ex.executeBytes(unknownBufWrite.bytes()), /unknown buffer/, "WRITE_BUF on unknown buffer must throw");

  // S4-7: unsigned scissor width/height >= 0x80000000 clamps to target size instead of wrapping negative to 0
  const bScissor = new CmdBuilder()
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_SCISSOR, (p) => p.u(0).u(0).u(0x80000000).u(0xFFFFFFFF))
    .op(WASM_OP.SET_SCISSOR, (p) => p.u(0x80000000).u(0).u(32).u(32))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
  ex.executeBytes(bScissor.bytes());
  assert.deepEqual(m.log.renderPasses.at(-1).scissors, [
    { x: 0, y: 0, w: 64, h: 64 },
    { x: 64, y: 0, w: 0, h: 32 },
  ], "S4-7: high-bit unsigned scissor coordinates must clamp cleanly without signed |0 wrap");

  // S4-8 + A1 + B2 + A3: replacing pipelines with explicit layout, depth-only fragment stage,
  // COPY_TEX_TO_TEX, and depthReadOnly pass contracts.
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
  const depthDiscardWgsl = `
@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.5, 1.0); }
@fragment fn fs_discard() { discard; }
`;
  const bReplace = new CmdBuilder()
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(200).q(16).q(0x48))
    .op(WASM_OP.CREATE_BUFFER, (p) => p.u(201).q(16).q(0x8c))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(200).u(0).s(rWgsl1))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(201).u(0).s(rWgsl2))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(202).u(0).s(cWgsl1))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(203).u(0).s(cWgsl2))
    .op(WASM_OP.COMPILE_SHADER, (p) => p.u(204).u(0).s(depthDiscardWgsl))
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 300, [{ binding: 0, vis: 3, kind: 0 }]))
    .op(WASM_OP.CREATE_BIND_GROUP_LAYOUT, (p) => encBgl(p, 301, [{ binding: 0, vis: 4, kind: 2 }]))
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 300, 200, [1], { bgls: [300] }))
    .op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(301).u(202).u(1).u(301).s("main"))
    // A1: depth-only pipeline WITH fragment entryPoint (targets: [])
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 302, 204, [], { vs: "vs", fs: "fs_discard", hasDepth: 1, depthFmt: 2, depthWrite: 1 }))
    // A3: read-only depth pipeline (depthWrite: 0)
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 303, 200, [1], { bgls: [300], hasDepth: 1, depthFmt: 2, depthWrite: 0 }))
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(310).u(8).u(8).u(0).q(0x03).u(1).u(1)) // COPY_SRC | COPY_DST
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(311).u(8).u(8).u(0).q(0x02).u(1).u(1)) // COPY_DST
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(312).u(64).u(64).u(2).q(0x14).u(1).u(1)) // depth32float
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(300).u(300).u(1).u(0).u(1).u(200).q(0).q(16))
    .op(WASM_OP.CREATE_BIND_GROUP, (p) => p.u(301).u(301).u(1).u(0).u(1).u(201).q(0).q(16))
    .op(WASM_OP.COPY_TEX_TO_TEX, (p) => p.u(310).u(311).u(8).u(8))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [], { target: 312 }))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(302))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }], { target: 312, readOnly: true }))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(303))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(300))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_COMPUTE)
    .op(WASM_OP.SET_COMPUTE_PIPELINE, (p) => p.u(301))
    .op(WASM_OP.SET_COMPUTE_BIND_GROUP, (p) => p.u(0).u(301))
    .op(WASM_OP.DISPATCH, (p) => p.u(1).u(1).u(1))
    .op(WASM_OP.END_COMPUTE)
    // Replace pipeline IDs 300 and 301 with the same explicit layouts
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 300, 201, [1], { bgls: [300] }))
    .op(WASM_OP.CREATE_COMPUTE_PIPELINE, (p) => p.u(301).u(203).u(1).u(301).s("main"))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }]))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(300))
    .op(WASM_OP.SET_RENDER_BIND_GROUP, (p) => p.u(0).u(300))
    .op(WASM_OP.DRAW, (p) => p.u(3).u(1).u(0).u(0))
    .op(WASM_OP.END_RENDER_PASS)
    .op(WASM_OP.BEGIN_COMPUTE)
    .op(WASM_OP.SET_COMPUTE_PIPELINE, (p) => p.u(301))
    .op(WASM_OP.SET_COMPUTE_BIND_GROUP, (p) => p.u(0).u(301))
    .op(WASM_OP.DISPATCH, (p) => p.u(1).u(1).u(1))
    .op(WASM_OP.END_COMPUTE)
    .op(WASM_OP.SUBMIT, (p) => p.q(2));
  const rpBefore = m.log.renderPasses.length;
  const copyBefore = m.log.textureCopies.length;
  ex.executeBytes(bReplace.bytes());
  assert.equal(m.log.textureCopies.length, copyBefore + 1, "COPY_TEX_TO_TEX must execute copyTextureToTexture");
  assert.deepEqual(m.log.textureCopies.at(-1).size, [8, 8, 1]);
  const depthDiscardPipe = m.log.renderPasses[rpBefore].pipelines[0];
  assert.equal(depthDiscardPipe.isDepthOnly, true, "A1: depth-only discard pipeline must have 0 color targets");
  assert.equal(depthDiscardPipe.desc.fragment?.entryPoint, "fs_discard", "A1: depth-only discard pipeline must attach fragment stage");
  assert.deepEqual(depthDiscardPipe.desc.fragment?.targets, [], "A1: depth-only discard pipeline fragment.targets must be []");
  const roDepthPass = m.log.renderPasses[rpBefore + 1];
  assert.equal(roDepthPass.desc.depthStencilAttachment.depthReadOnly, true, "A3: depthReadOnly pass must set depthReadOnly: true");
  assert.equal(roDepthPass.desc.depthStencilAttachment.depthLoadOp, undefined, "A3: depthReadOnly pass must omit depthLoadOp");

  // A1 rejection: colorCount > 0 with empty fsEntry must throw.
  const badColorNoFs = new CmdBuilder()
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 304, 200, [1], { vs: "vs", fs: "" }));
  assert.throws(() => ex.executeBytes(badColorNoFs.bytes()), /empty fragment entry/,
    "A1: color targets with empty fsEntry must throw");

  // A3 rejection: depthWriteEnabled pipeline inside depthReadOnly pass must fail strict mock.
  const badRoWrite = new CmdBuilder()
    .op(WASM_OP.CREATE_RENDER_PIPELINE, (p) => encSimplePipe(p, 305, 200, [1], { bgls: [300], hasDepth: 1, depthFmt: 2, depthWrite: 1 }))
    .op(WASM_OP.BEGIN_RENDER_PASS_FULL, (p) => encPass(p, [{ target: 0 }], { target: 312, readOnly: true }))
    .op(WASM_OP.SET_RENDER_PIPELINE, (p) => p.u(305))
    .op(WASM_OP.END_RENDER_PASS);
  assert.throws(() => ex.executeBytes(badRoWrite.bytes()), /depthReadOnly/,
    "A3: depthWriteEnabled pipeline inside depthReadOnly pass must fail");

  ex.destroy();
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
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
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
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
  exNoComp.executeBytes(bNoComp.bytes());
  assert.deepEqual([...exNoComp.resources.buffers.get(1).bytes], [1, 2, 55, 66, 77, 6, 7, 8],
    "R2-S4-2: device without createComputePipeline must merge unaligned writes against prior aligned bytes");
  exNoComp.destroy();

  // R1-7: Swapchain COPY_TEX_TO_TEX succeeds when swapchain has COPY_SRC/COPY_DST and throws cleanly when missing.
  const mSwapOk = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 16, swapchainHeight: 16, swapchainUsage: 0x0010 | 0x0001 | 0x0002 });
  const exSwapOk = createBloodyWebGpuExecutor(mSwapOk.device, mSwapOk.ctx, "bgra8unorm");
  const bSwapOk = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(1).u(16).u(16).u(1).q(0x03).u(1).u(1))
    .op(WASM_OP.COPY_TEX_TO_TEX, (p) => p.u(0).u(1).u(16).u(16))
    .op(WASM_OP.COPY_TEX_TO_TEX, (p) => p.u(1).u(0).u(16).u(16))
    .op(WASM_OP.SUBMIT, (p) => p.q(1));
  exSwapOk.executeBytes(bSwapOk.bytes());
  assert.equal(mSwapOk.log.textureCopies.length, 2, "R1-7: swapchain copy with COPY_SRC|COPY_DST must succeed");
  exSwapOk.destroy();

  const mSwapNoCopy = createStrictMockGpuDevice("bgra8unorm", { swapchainWidth: 16, swapchainHeight: 16, swapchainUsage: 0x0010 });
  const exSwapNoCopy = createBloodyWebGpuExecutor(mSwapNoCopy.device, mSwapNoCopy.ctx, "bgra8unorm");
  const bSwapNoSrc = new CmdBuilder()
    .op(WASM_OP.CREATE_TEXTURE_FULL, (p) => p.u(1).u(16).u(16).u(1).q(0x03).u(1).u(1))
    .op(WASM_OP.COPY_TEX_TO_TEX, (p) => p.u(0).u(1).u(16).u(16));
  assert.throws(() => exSwapNoCopy.executeBytes(bSwapNoSrc.bytes()), /lacks COPY_SRC/,
    "R1-7: COPY_TEX_TO_TEX from swapchain without COPY_SRC must fail cleanly");
  const bSwapNoDst = new CmdBuilder()
    .op(WASM_OP.COPY_TEX_TO_TEX, (p) => p.u(1).u(0).u(16).u(16));
  assert.throws(() => exSwapNoCopy.executeBytes(bSwapNoDst.bytes()), /lacks COPY_DST/,
    "R1-7: COPY_TEX_TO_TEX to swapchain without COPY_DST must fail cleanly");
  assert.equal(mSwapNoCopy.log.textureCopies.length, 0);
  exSwapNoCopy.destroy();

  // R2-13: destroy() destroys all live GPUQuerySets and clears querySets map.
  const mQs = createStrictMockGpuDevice("bgra8unorm");
  const createdQuerySets = [];
  mQs.device.createQuerySet = (desc) => {
    if (desc.count === 999) throw new Error("unsupported count");
    const qs = { desc, destroyed: 0, destroy() { this.destroyed++; } };
    createdQuerySets.push(qs);
    return qs;
  };
  const exQs = createBloodyWebGpuExecutor(mQs.device, mQs.ctx, "bgra8unorm");
  const bQs = new CmdBuilder()
    .op(WASM_OP.CREATE_TIMESTAMP_QUERY_SET, (p) => p.u(10).u(4))
    .op(WASM_OP.CREATE_TIMESTAMP_QUERY_SET, (p) => p.u(11).u(8))
    .op(WASM_OP.CREATE_TIMESTAMP_QUERY_SET, (p) => p.u(12).u(999)) // stored as null fallback
    .op(WASM_OP.DESTROY_TIMESTAMP_QUERY_SET, (p) => p.u(10));
  exQs.executeBytes(bQs.bytes());
  assert.equal(createdQuerySets.length, 2);
  assert.equal(createdQuerySets[0].destroyed, 1, "explicitly destroyed querySet must be destroyed once");
  assert.equal(createdQuerySets[1].destroyed, 0, "live querySet must remain alive before executor.destroy()");
  assert.equal(exQs.resources.querySets.size, 2, "remaining live + null fallback entries stay tracked until destroy()");
  exQs.destroy();
  assert.equal(createdQuerySets[0].destroyed, 1, "already-destroyed querySet must not be double-destroyed");
  assert.equal(createdQuerySets[1].destroyed, 1, "executor.destroy() must destroy all outstanding GPUQuerySets");
  assert.equal(exQs.resources.querySets.size, 0, "executor.destroy() must clear querySets map");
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
  pbrCustomMaterialDraws: customDraws.length,
  blendModesVerified: BLEND_CODES.length,
  opcodesVerified: verifiedOpcodeCount,
}, null, 2));
