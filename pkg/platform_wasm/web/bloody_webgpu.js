// Browser & Node-testable WebGPU Pull-ABI Executor + Gamepad API Bridge for Bloody Engine (`Gpu.Wasm` -> WebGPU)
// Executes BOTH legacy 2D opcodes (1..12) and unified 3D/PBR/shadow/depth/bind-group/compute opcodes (13..36)
// emitted into Wasm linear memory, polls up to 4 connected gamepads via `navigator.getGamepads()`, and drives dual-rumble haptics.

import {
  BLEND_ALPHA,
  BLEND_CODES,
  QUAD2D_WGSL,
  VERT_ATTRIBUTES,
  VERT_STRIDE,
  blendStateFromCode,
  quadFragmentEntry,
} from "./bloody_web2d.js";

export const WASM_OP = Object.freeze({
  CLEAR_PASS: 1,
  WRITE_BUF: 2,
  DRAW: 3,
  DRAW_INDEXED: 4,
  SUBMIT: 5,
  SET_BLEND: 6,
  SET_TEX: 7,
  SET_SCISSOR: 8,
  DEFINE_TEX: 9,
  WRITE_TEX: 10,
  BEGIN_RT: 11,
  END_RT: 12,
  CREATE_BUFFER: 13,
  DESTROY_BUFFER: 14,
  CREATE_TEXTURE_FULL: 15,
  DESTROY_TEXTURE: 16,
  COMPILE_SHADER: 17,
  DESTROY_SHADER: 18,
  CREATE_RENDER_PIPELINE: 19,
  DESTROY_RENDER_PIPELINE: 20,
  CREATE_COMPUTE_PIPELINE: 21,
  DESTROY_COMPUTE_PIPELINE: 22,
  CREATE_BIND_GROUP: 23,
  DESTROY_BIND_GROUP: 24,
  BEGIN_RENDER_PASS_FULL: 25,
  SET_RENDER_PIPELINE: 26,
  SET_RENDER_BIND_GROUP: 27,
  SET_VERTEX_BUFFER: 28,
  SET_INDEX_BUFFER: 29,
  END_RENDER_PASS: 30,
  BEGIN_COMPUTE: 31,
  SET_COMPUTE_PIPELINE: 32,
  SET_COMPUTE_BIND_GROUP: 33,
  DISPATCH: 34,
  END_COMPUTE: 35,
  COPY_BUFFER: 36,
  SET_VIEWPORT: 37,
  DRAW_INDIRECT: 38,
  DRAW_INDEXED_INDIRECT: 39,
  CREATE_TEXTURE_ARRAY: 40,
  CREATE_RENDER_PIPELINE_EX: 41,
  BEGIN_RENDER_PASS_MSAA: 42,
  WRITE_TEX_MIP: 43,
  CREATE_RENDER_PIPELINE_MRT: 44,
  BEGIN_RENDER_PASS_MRT: 45,
  CREATE_TIMESTAMP_QUERY_SET: 46,
  WRITE_TIMESTAMP: 47,
  RESOLVE_TIMESTAMPS: 48,
  DESTROY_TIMESTAMP_QUERY_SET: 49,
});

const PIPE_FLAG_CULL_BACK = 1;
const PIPE_FLAG_DEPTH_WRITE = 4;
const PIPE_FLAG_DEPTH_ONLY = 8;

const PASS_FLAG_DEPTH_ONLY = 1;

const BG_KIND_BUFFER = 1;
const BG_KIND_TEXTURE = 2;
const BG_KIND_SAMPLER = 3;

// Numeric WebGPU usage/stage constants so the executor runs cleanly in Node.js without browser globals
const BUF_USAGE_COPY_DST = 0x0008;
const BUF_USAGE_VERTEX = 0x0020;

const TEX_USAGE_COPY_DST = 0x0002;
const TEX_USAGE_TEXTURE_BINDING = 0x0004;
const TEX_USAGE_RENDER_ATTACHMENT = 0x0010;

const SHADER_STAGE_FRAGMENT = 0x0002;

const PAD_SOUTH = 1 << 0;
const PAD_EAST = 1 << 1;
const PAD_WEST = 1 << 2;
const PAD_NORTH = 1 << 3;
const PAD_LB = 1 << 4;
const PAD_RB = 1 << 5;
const PAD_SELECT = 1 << 6;
const PAD_START = 1 << 7;
const PAD_LSTICK = 1 << 8;
const PAD_RSTICK = 1 << 9;
const PAD_DPAD_UP = 1 << 10;
const PAD_DPAD_DOWN = 1 << 11;
const PAD_DPAD_LEFT = 1 << 12;
const PAD_DPAD_RIGHT = 1 << 13;

const textDecoder = new TextDecoder("utf-8");

function readU64Le(dv, off) {
  const lo = dv.getUint32(off, true);
  const hi = dv.getUint32(off + 4, true);
  return hi * 4294967296 + lo;
}

function textureFormatFromCode(code) {
  switch (code) {
    case 0: return "rgba8unorm";
    case 1: return "bgra8unorm";
    case 2: return "depth32float";
    case 3: return "rgba16float";
    case 4: return "rgba8unorm-srgb";
    case 5: return "bgra8unorm-srgb";
    case 6: return "r8unorm";
    case 7: return "rg8unorm";
    case 8: return "r32float";
    case 9: return "rgba32float";
    case 10: return "depth24plus-stencil8";
    case 11: return "bc1-rgba-unorm";
    case 12: return "bc3-rgba-unorm";
    case 13: return "bc4-r-unorm";
    case 14: return "bc5-rg-unorm";
    case 15: return "bc7-rgba-unorm";
    case 16: return "etc2-rgb8unorm";
    case 17: return "astc-4x4-unorm";
    default: return "rgba8unorm";
  }
}

function vertexFormatFromCode(code) {
  switch (code) {
    case 0: return "float32x2";
    case 1: return "float32x3";
    case 2: return "float32x4";
    case 3: return "float32";
    case 4: return "uint32x4";
    case 5: return "unorm8x4";
    default: return "float32x3";
  }
}

function compareFunctionFromCode(code) {
  return ["less", "less-equal", "equal", "greater", "greater-equal", "not-equal", "never", "always"][code] ?? "less";
}

function indexFormatFromCode(code) {
  return code === 1 ? "uint32" : "uint16";
}

function loadOpFromCode(code) {
  return code === 1 ? "load" : "clear";
}

function storeOpFromCode(code) {
  return code === 1 ? "discard" : "store";
}

export function createBloodyWebGpuExecutor(device, ctx, format = "bgra8unorm") {
  const buffers = new Map();
  const textures = new Map(); // id -> { texture, width, height, format }
  const shaders = new Map();
  const renderPipelines = new Map();
  const computePipelines = new Map();
  const bindGroupSpecs = new Map(); // id -> { entries, cached: Map<string, GPUBindGroup> }
  const querySets = new Map();

  const samplers = new Map();

  function getSamplerByMode(mode) {
    let s = samplers.get(mode);
    if (s) return s;
    if (mode === 0) {
      s = device.createSampler({ magFilter: "nearest", minFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" });
    } else if (mode === 1) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
    } else if (mode === 2) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    } else if (mode === 3) {
      s = device.createSampler({ magFilter: "nearest", minFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    } else if (mode === 4) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", compare: "less-equal" });
    } else {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    }
    samplers.set(mode, s);
    return s;
  }

  function getSampler(linear) {
    return getSamplerByMode(linear ? 2 : 3);
  }

  // Lazy legacy 2D resources (only allocated when legacy opcodes 1..12 execute)
  let legacy2d = null;
  function ensureLegacy2D() {
    if (legacy2d) return legacy2d;
    const module = device.createShaderModule({ code: QUAD2D_WGSL });
    const bgLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: SHADER_STAGE_FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: SHADER_STAGE_FRAGMENT, sampler: { type: "filtering" } },
      ],
    });
    const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [bgLayout] });

    // Indexed by blend code
    const pipelines = BLEND_CODES.map((code) => device.createRenderPipeline({
      layout: pipeLayout,
      vertex: {
        module,
        entryPoint: "vs_2d",
        buffers: [{ arrayStride: VERT_STRIDE, attributes: VERT_ATTRIBUTES }],
      },
      fragment: { module, entryPoint: quadFragmentEntry(code), targets: [{ format, blend: blendStateFromCode(code) }] },
      primitive: { topology: "triangle-list" },
    }));

    const whiteTex = device.createTexture({
      size: [2, 2, 1],
      format: "rgba8unorm",
      usage: TEX_USAGE_TEXTURE_BINDING | TEX_USAGE_COPY_DST,
    });
    device.queue.writeTexture(
      { texture: whiteTex },
      new Uint8Array(16).fill(255),
      { bytesPerRow: 8, rowsPerImage: 2 },
      [2, 2, 1],
    );

    const samp = getSampler(true);
    const texBindGroups = new Map();
    texBindGroups.set(0, device.createBindGroup({
      layout: bgLayout,
      entries: [
        { binding: 0, resource: whiteTex.createView() },
        { binding: 1, resource: samp },
      ],
    }));

    const vbuf = device.createBuffer({
      size: 65536,
      usage: BUF_USAGE_VERTEX | BUF_USAGE_COPY_DST,
    });

    legacy2d = {
      bgLayout,
      pipelines,
      whiteTex,
      texBindGroups,
      vbuf,
      vbufSize: 65536,
    };
    return legacy2d;
  }

  function ensureLegacyTexBindGroup(texId, tex) {
    const l2d = ensureLegacy2D();
    l2d.texBindGroups.set(texId, device.createBindGroup({
      layout: l2d.bgLayout,
      entries: [
        { binding: 0, resource: tex.createView() },
        { binding: 1, resource: getSampler(true) },
      ],
    }));
  }

  function invalidateBindGroupsForResource(kind, handleId) {
    for (const spec of bindGroupSpecs.values()) {
      for (const e of spec.entries) {
        if (e.kind === kind && e.handle === handleId) {
          spec.cached.clear();
          break;
        }
      }
    }
  }

  function invalidateBindGroupsForPipeline(pipeKind, pipeId) {
    const prefix = `${pipeKind}:${pipeId}:`;
    for (const spec of bindGroupSpecs.values()) {
      for (const key of Array.from(spec.cached.keys())) {
        if (key.startsWith(prefix)) {
          spec.cached.delete(key);
        }
      }
    }
  }

  function materializeBindGroup(pipeKind, pipeId, pipe, groupIndex, bgId) {
    const spec = bindGroupSpecs.get(bgId);
    if (!spec) {
      throw new Error(`Bloody WebGPU: unknown bind group id ${bgId}`);
    }
    const cacheKey = `${pipeKind}:${pipeId}:${groupIndex}`;
    let bg = spec.cached.get(cacheKey);
    if (bg) return bg;

    const entries = [];
    for (const e of spec.entries) {
      if (e.kind === BG_KIND_BUFFER) {
        const buf = buffers.get(e.handle);
        if (!buf) {
          throw new Error(`Bloody WebGPU: bind group ${bgId} references unknown buffer ${e.handle}`);
        }
        const resource = e.size > 0
          ? { buffer: buf, offset: e.offset, size: e.size }
          : { buffer: buf, offset: e.offset };
        entries.push({ binding: e.binding, resource });
      } else if (e.kind === BG_KIND_TEXTURE) {
        const texRec = textures.get(e.handle);
        if (!texRec) {
          throw new Error(`Bloody WebGPU: bind group ${bgId} references unknown texture ${e.handle}`);
        }
        entries.push({ binding: e.binding, resource: texRec.texture.createView() });
      } else if (e.kind === BG_KIND_SAMPLER) {
        entries.push({ binding: e.binding, resource: getSamplerByMode(e.handle) });
      } else {
        throw new Error(`Bloody WebGPU: unknown bind group entry kind ${e.kind}`);
      }
    }

    const layout = pipe.getBindGroupLayout(groupIndex);
    bg = device.createBindGroup({ layout, entries });
    spec.cached.set(cacheKey, bg);
    return bg;
  }

  const stats = {
    frames: 0,
    submits: 0,
    renderPasses: 0,
    computePasses: 0,
    draws: 0,
    dispatches: 0,
    bufferCopies: 0,
  };

  function executeRange(dv, u8, startOff, byteLen) {
    let off = startOff;
    const end = startOff + byteLen;

    // Unified command encoder & active pass state
    let encoder = null;
    let activeRenderPass = null;
    let activeRenderPipe = null;
    let activeRenderPipeId = 0;
    let pendingRenderBindGroups = [];
    let activeComputePass = null;
    let activeComputePipe = null;
    let activeComputePipeId = 0;
    let pendingComputeBindGroups = [];

    // Legacy 2D pass state
    let legacyPassActive = false;
    let legacyRtView = null;
    let legacyClear = { r: 0, g: 0, b: 0, a: 1 };
    let legacyBlend = BLEND_ALPHA;
    let legacyTex = 0;
    let legacyScissor = null;
    let legacyDraws = [];

    function ensureEncoder() {
      if (!encoder) {
        encoder = device.createCommandEncoder();
      }
      return encoder;
    }

    function flushLegacyPass(targetView) {
      const l2d = ensureLegacy2D();
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view: targetView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: legacyClear,
        }],
      });
      if (legacyDraws.length > 0) {
        pass.setVertexBuffer(0, l2d.vbuf);
        let lastBlend = -1;
        let lastTex = -1;
        for (const d of legacyDraws) {
          if (d.blend !== lastBlend) {
            pass.setPipeline(l2d.pipelines[d.blend]);
            lastBlend = d.blend;
          }
          if (d.tex !== lastTex) {
            pass.setBindGroup(0, l2d.texBindGroups.get(d.tex) || l2d.texBindGroups.get(0));
            lastTex = d.tex;
          }
          if (d.scissor) {
            pass.setScissorRect(d.scissor.x, d.scissor.y, d.scissor.w, d.scissor.h);
          }
          pass.draw(d.count, d.instances, d.first, d.firstInstance);
        }
      }
      pass.end();
      device.queue.submit([enc.finish()]);
      stats.renderPasses++;
      stats.submits++;
      legacyDraws = [];
      legacyScissor = null;
    }

    while (off < end) {
      if (off + 8 > end) {
        throw new Error(`Bloody WebGPU: truncated command header at offset ${off - startOff}`);
      }
      const op = dv.getUint32(off, true);
      const plen = dv.getUint32(off + 4, true);
      off += 8;
      if (off + plen > end) {
        throw new Error(`Bloody WebGPU: truncated payload for opcode ${op} (need ${plen} bytes)`);
      }

      switch (op) {
        // ---- Legacy 2D opcodes (1..12) & shared ops ----
        case WASM_OP.CLEAR_PASS: {
          ensureLegacy2D();
          legacyPassActive = true;
          legacyRtView = null;
          legacyClear = {
            r: dv.getFloat32(off, true),
            g: dv.getFloat32(off + 4, true),
            b: dv.getFloat32(off + 8, true),
            a: dv.getFloat32(off + 12, true),
          };
          legacyBlend = BLEND_ALPHA;
          legacyTex = 0;
          legacyScissor = null;
          legacyDraws = [];
          break;
        }
        case WASM_OP.WRITE_BUF: {
          const bufId = dv.getUint32(off, true);
          const bufOffset = dv.getUint32(off + 4, true);
          const dataLen = dv.getUint32(off + 8, true);
          const data = u8.subarray(off + 12, off + 12 + dataLen);
          const unifiedBuf = buffers.get(bufId);
          if (unifiedBuf) {
            device.queue.writeBuffer(unifiedBuf, bufOffset, data);
          } else {
            const l2d = ensureLegacy2D();
            if (bufOffset + dataLen > l2d.vbufSize) {
              l2d.vbuf.destroy();
              l2d.vbufSize = Math.max((bufOffset + dataLen) * 2, 65536);
              l2d.vbuf = device.createBuffer({
                size: l2d.vbufSize,
                usage: BUF_USAGE_VERTEX | BUF_USAGE_COPY_DST,
              });
            }
            device.queue.writeBuffer(l2d.vbuf, bufOffset, data);
          }
          break;
        }
        case WASM_OP.DRAW: {
          const vertices = dv.getUint32(off, true);
          const instances = dv.getUint32(off + 4, true);
          const firstVertex = dv.getUint32(off + 8, true);
          const firstInstance = dv.getUint32(off + 12, true);
          if (activeRenderPass) {
            activeRenderPass.draw(vertices, instances, firstVertex, firstInstance);
          } else {
            legacyDraws.push({
              blend: legacyBlend,
              tex: legacyTex,
              scissor: legacyScissor ? { ...legacyScissor } : null,
              count: vertices,
              instances,
              first: firstVertex,
              firstInstance,
            });
          }
          stats.draws++;
          break;
        }
        case WASM_OP.DRAW_INDEXED: {
          const indices = dv.getUint32(off, true);
          const instances = dv.getUint32(off + 4, true);
          const firstIndex = dv.getUint32(off + 8, true);
          const baseVertex = dv.getInt32(off + 12, true);
          const firstInstance = dv.getUint32(off + 16, true);
          if (activeRenderPass) {
            activeRenderPass.drawIndexed(indices, instances, firstIndex, baseVertex, firstInstance);
          } else {
            legacyDraws.push({
              blend: legacyBlend,
              tex: legacyTex,
              scissor: legacyScissor ? { ...legacyScissor } : null,
              count: indices,
              instances,
              first: firstIndex,
              firstInstance,
            });
          }
          stats.draws++;
          break;
        }
        case WASM_OP.SUBMIT: {
          if (activeRenderPass) {
            activeRenderPass.end();
            activeRenderPass = null;
            activeRenderPipe = null;
            activeRenderPipeId = 0;
          }
          if (activeComputePass) {
            activeComputePass.end();
            activeComputePass = null;
            activeComputePipe = null;
            activeComputePipeId = 0;
          }
          if (encoder) {
            device.queue.submit([encoder.finish()]);
            encoder = null;
            stats.submits++;
          } else if (legacyPassActive) {
            flushLegacyPass(ctx.getCurrentTexture().createView());
            legacyPassActive = false;
          }
          break;
        }
        case WASM_OP.SET_BLEND: {
          legacyBlend = dv.getUint32(off, true);
          break;
        }
        case WASM_OP.SET_TEX: {
          legacyTex = dv.getUint32(off, true);
          break;
        }
        case WASM_OP.SET_SCISSOR: {
          const sx = dv.getUint32(off, true);
          const sy = dv.getUint32(off + 4, true);
          const sw = dv.getUint32(off + 8, true);
          const sh = dv.getUint32(off + 12, true);
          if (activeRenderPass) {
            activeRenderPass.setScissorRect(sx, sy, sw, sh);
          } else {
            legacyScissor = { x: sx, y: sy, w: sw, h: sh };
          }
          break;
        }
        case WASM_OP.DEFINE_TEX: {
          const texId = dv.getUint32(off, true);
          const w = Math.max(1, dv.getUint32(off + 4, true));
          const h = Math.max(1, dv.getUint32(off + 8, true));
          const prev = textures.get(texId);
          if (prev) {
            prev.texture.destroy();
            invalidateBindGroupsForResource(BG_KIND_TEXTURE, texId);
          }
          const texture = device.createTexture({
            size: [w, h, 1],
            format: "rgba8unorm",
            usage: TEX_USAGE_TEXTURE_BINDING | TEX_USAGE_COPY_DST | TEX_USAGE_RENDER_ATTACHMENT,
          });
          textures.set(texId, { texture, width: w, height: h, format: "rgba8unorm" });
          ensureLegacyTexBindGroup(texId, texture);
          break;
        }
        case WASM_OP.WRITE_TEX: {
          const texId = dv.getUint32(off, true);
          const w = dv.getUint32(off + 4, true);
          const h = dv.getUint32(off + 8, true);
          const rgba = u8.subarray(off + 12, off + plen);
          let rec = textures.get(texId);
          if (!rec) {
            const texture = device.createTexture({
              size: [w, h, 1],
              format: "rgba8unorm",
              usage: TEX_USAGE_TEXTURE_BINDING | TEX_USAGE_COPY_DST,
            });
            rec = { texture, width: w, height: h, format: "rgba8unorm" };
            textures.set(texId, rec);
            if (legacy2d) ensureLegacyTexBindGroup(texId, texture);
          }
          device.queue.writeTexture(
            { texture: rec.texture },
            rgba,
            { bytesPerRow: w * 4, rowsPerImage: h },
            [w, h, 1],
          );
          break;
        }
        case WASM_OP.BEGIN_RT: {
          ensureLegacy2D();
          const rtId = dv.getUint32(off, true);
          const w = Math.max(1, dv.getUint32(off + 4, true));
          const h = Math.max(1, dv.getUint32(off + 8, true));
          let rec = textures.get(rtId);
          if (!rec || rec.width !== w || rec.height !== h) {
            if (rec) {
              rec.texture.destroy();
              invalidateBindGroupsForResource(BG_KIND_TEXTURE, rtId);
            }
            const texture = device.createTexture({
              size: [w, h, 1],
              format,
              usage: TEX_USAGE_TEXTURE_BINDING | TEX_USAGE_RENDER_ATTACHMENT,
            });
            rec = { texture, width: w, height: h, format };
            textures.set(rtId, rec);
            ensureLegacyTexBindGroup(rtId, texture);
          }
          legacyRtView = rec.texture.createView();
          legacyClear = {
            r: dv.getFloat32(off + 12, true),
            g: dv.getFloat32(off + 16, true),
            b: dv.getFloat32(off + 20, true),
            a: dv.getFloat32(off + 24, true),
          };
          legacyBlend = BLEND_ALPHA;
          legacyTex = 0;
          legacyScissor = null;
          legacyDraws = [];
          break;
        }
        case WASM_OP.END_RT: {
          if (legacyRtView) {
            flushLegacyPass(legacyRtView);
            legacyRtView = null;
          }
          break;
        }

        // ---- Unified 3D/PBR/shadow/depth/bind-group/compute opcodes (13..37) ----
        case WASM_OP.CREATE_BUFFER: {
          const id = dv.getUint32(off, true);
          const size = readU64Le(dv, off + 4);
          const usage = readU64Le(dv, off + 12);
          const prev = buffers.get(id);
          if (prev) {
            prev.destroy();
            invalidateBindGroupsForResource(BG_KIND_BUFFER, id);
          }
          const buf = device.createBuffer({ size, usage });
          buffers.set(id, buf);
          break;
        }
        case WASM_OP.DESTROY_BUFFER: {
          const id = dv.getUint32(off, true);
          const buf = buffers.get(id);
          if (buf) {
            buf.destroy();
            buffers.delete(id);
          }
          invalidateBindGroupsForResource(BG_KIND_BUFFER, id);
          break;
        }
        case WASM_OP.CREATE_TEXTURE_FULL: {
          const id = dv.getUint32(off, true);
          const width = dv.getUint32(off + 4, true);
          const height = dv.getUint32(off + 8, true);
          const texFormat = textureFormatFromCode(dv.getUint32(off + 12, true));
          const usage = readU64Le(dv, off + 16);
          const mipLevelCount = dv.getUint32(off + 24, true);
          const sampleCount = dv.getUint32(off + 28, true);
          const prev = textures.get(id);
          if (prev) {
            prev.texture.destroy();
            invalidateBindGroupsForResource(BG_KIND_TEXTURE, id);
          }
          const texture = device.createTexture({
            size: [width, height, 1],
            format: texFormat,
            usage,
            mipLevelCount,
            sampleCount,
          });
          textures.set(id, { texture, width, height, format: texFormat });
          break;
        }
        case WASM_OP.DESTROY_TEXTURE: {
          const id = dv.getUint32(off, true);
          const rec = textures.get(id);
          if (rec) {
            rec.texture.destroy();
            textures.delete(id);
          }
          if (legacy2d) legacy2d.texBindGroups.delete(id);
          invalidateBindGroupsForResource(BG_KIND_TEXTURE, id);
          break;
        }
        case WASM_OP.COMPILE_SHADER: {
          const id = dv.getUint32(off, true);
          // format_code at off + 4 (0 = WGSL)
          const codeLen = dv.getUint32(off + 8, true);
          const code = textDecoder.decode(u8.subarray(off + 12, off + 12 + codeLen));
          const mod = device.createShaderModule({ code });
          shaders.set(id, mod);
          break;
        }
        case WASM_OP.DESTROY_SHADER: {
          const id = dv.getUint32(off, true);
          shaders.delete(id);
          break;
        }
        case WASM_OP.CREATE_RENDER_PIPELINE: {
          const id = dv.getUint32(off, true);
          const shaderId = dv.getUint32(off + 4, true);
          const colorFmt = textureFormatFromCode(dv.getUint32(off + 8, true));
          const hasDepth = dv.getUint32(off + 12, true) !== 0;
          const depthFmt = textureFormatFromCode(dv.getUint32(off + 16, true));
          const flags = dv.getUint32(off + 20, true);
          const blendCode = dv.getUint32(off + 24, true);
          const vertexStride = dv.getUint32(off + 28, true);
          const attrCount = dv.getUint32(off + 32, true);

          const shader = shaders.get(shaderId);
          if (!shader) {
            throw new Error(`Bloody WebGPU: render pipeline ${id} references unknown shader ${shaderId}`);
          }

          let cur = off + 36;
          const attributes = [];
          for (let i = 0; i < attrCount; i++) {
            const shaderLocation = dv.getUint32(cur, true);
            const attrOffset = dv.getUint32(cur + 4, true);
            const attrFormat = vertexFormatFromCode(dv.getUint32(cur + 8, true));
            attributes.push({ shaderLocation, offset: attrOffset, format: attrFormat });
            cur += 12;
          }

          const vsLen = dv.getUint32(cur, true);
          cur += 4;
          const vsEntry = textDecoder.decode(u8.subarray(cur, cur + vsLen));
          cur += vsLen;

          const fsLen = dv.getUint32(cur, true);
          cur += 4;
          const fsEntry = textDecoder.decode(u8.subarray(cur, cur + fsLen));

          const cullBack = (flags & PIPE_FLAG_CULL_BACK) !== 0;
          const depthWrite = (flags & PIPE_FLAG_DEPTH_WRITE) !== 0;
          const depthOnly = (flags & PIPE_FLAG_DEPTH_ONLY) !== 0;

          const vertex = {
            module: shader,
            entryPoint: vsEntry,
            buffers: vertexStride > 0 && attributes.length > 0
              ? [{ arrayStride: vertexStride, stepMode: "vertex", attributes }]
              : [],
          };

          const pipeDesc = {
            layout: "auto",
            vertex,
            primitive: {
              topology: "triangle-list",
              frontFace: "ccw",
              cullMode: cullBack ? "back" : "none",
            },
          };

          if (!depthOnly) {
            pipeDesc.fragment = {
              module: shader,
              entryPoint: fsEntry,
              targets: [{ format: colorFmt, blend: blendStateFromCode(blendCode) }],
            };
          }

          if (hasDepth || depthOnly) {
            pipeDesc.depthStencil = {
              format: depthFmt,
              depthWriteEnabled: depthWrite || depthOnly,
              depthCompare: depthOnly ? "less-equal" : "less",
            };
            if (depthOnly) {
              pipeDesc.depthStencil.depthBias = 2;
              pipeDesc.depthStencil.depthBiasSlopeScale = 2.0;
              pipeDesc.depthStencil.depthBiasClamp = 0.0;
            }
          }

          const pipe = device.createRenderPipeline(pipeDesc);
          renderPipelines.set(id, pipe);
          break;
        }
        case WASM_OP.DESTROY_RENDER_PIPELINE: {
          const id = dv.getUint32(off, true);
          renderPipelines.delete(id);
          invalidateBindGroupsForPipeline("r", id);
          break;
        }
        case WASM_OP.CREATE_COMPUTE_PIPELINE: {
          const id = dv.getUint32(off, true);
          const shaderId = dv.getUint32(off + 4, true);
          const entryLen = dv.getUint32(off + 8, true);
          const entryPoint = textDecoder.decode(u8.subarray(off + 12, off + 12 + entryLen));
          const shader = shaders.get(shaderId);
          if (!shader) {
            throw new Error(`Bloody WebGPU: compute pipeline ${id} references unknown shader ${shaderId}`);
          }
          const pipe = device.createComputePipeline({
            layout: "auto",
            compute: { module: shader, entryPoint },
          });
          computePipelines.set(id, pipe);
          break;
        }
        case WASM_OP.DESTROY_COMPUTE_PIPELINE: {
          const id = dv.getUint32(off, true);
          computePipelines.delete(id);
          invalidateBindGroupsForPipeline("c", id);
          break;
        }
        case WASM_OP.CREATE_BIND_GROUP: {
          const id = dv.getUint32(off, true);
          const entryCount = dv.getUint32(off + 4, true);
          const entries = [];
          let cur = off + 8;
          for (let i = 0; i < entryCount; i++) {
            const binding = dv.getUint32(cur, true);
            const kind = dv.getUint32(cur + 4, true);
            const handle = dv.getUint32(cur + 8, true);
            const offset = readU64Le(dv, cur + 12);
            const size = readU64Le(dv, cur + 20);
            entries.push({ binding, kind, handle, offset, size });
            cur += 28;
          }
          bindGroupSpecs.set(id, { entries, cached: new Map() });
          break;
        }
        case WASM_OP.DESTROY_BIND_GROUP: {
          const id = dv.getUint32(off, true);
          bindGroupSpecs.delete(id);
          break;
        }
        case WASM_OP.BEGIN_RENDER_PASS_FULL: {
          const colorTexId = dv.getUint32(off, true);
          const loadOp = loadOpFromCode(dv.getUint32(off + 4, true));
          const storeOp = storeOpFromCode(dv.getUint32(off + 8, true));
          const clearValue = {
            r: dv.getFloat32(off + 12, true),
            g: dv.getFloat32(off + 16, true),
            b: dv.getFloat32(off + 20, true),
            a: dv.getFloat32(off + 24, true),
          };
          const hasDepth = dv.getUint32(off + 28, true) !== 0;
          const depthTexId = dv.getUint32(off + 32, true);
          const depthLoadOp = loadOpFromCode(dv.getUint32(off + 36, true));
          const depthStoreOp = storeOpFromCode(dv.getUint32(off + 40, true));
          const depthClearValue = dv.getFloat32(off + 44, true);
          const flags = dv.getUint32(off + 48, true);
          const depthOnly = (flags & PASS_FLAG_DEPTH_ONLY) !== 0;

          const enc = ensureEncoder();
          const passDesc = { colorAttachments: [] };
          if (!depthOnly) {
            let colorView;
            if (colorTexId === 0) {
              colorView = ctx.getCurrentTexture().createView();
            } else {
              const rec = textures.get(colorTexId);
              if (!rec) {
                throw new Error(`Bloody WebGPU: render pass references unknown color texture ${colorTexId}`);
              }
              colorView = rec.texture.createView();
            }
            passDesc.colorAttachments.push({
              view: colorView,
              loadOp,
              storeOp,
              clearValue,
            });
          }
          if (hasDepth) {
            const drec = textures.get(depthTexId);
            if (!drec) {
              throw new Error(`Bloody WebGPU: render pass references unknown depth texture ${depthTexId}`);
            }
            passDesc.depthStencilAttachment = {
              view: drec.texture.createView(),
              depthLoadOp,
              depthStoreOp,
              depthClearValue,
            };
          }

          activeRenderPass = enc.beginRenderPass(passDesc);
          activeRenderPipe = null;
          activeRenderPipeId = 0;
          pendingRenderBindGroups = [];
          stats.renderPasses++;
          break;
        }
        case WASM_OP.SET_RENDER_PIPELINE: {
          const pipeId = dv.getUint32(off, true);
          const pipe = renderPipelines.get(pipeId);
          if (!pipe) {
            throw new Error(`Bloody WebGPU: unknown render pipeline ${pipeId}`);
          }
          activeRenderPipe = pipe;
          activeRenderPipeId = pipeId;
          activeRenderPass.setPipeline(pipe);
          if (pendingRenderBindGroups.length > 0) {
            for (const p of pendingRenderBindGroups) {
              const bg = materializeBindGroup("r", activeRenderPipeId, activeRenderPipe, p.index, p.bgId);
              activeRenderPass.setBindGroup(p.index, bg);
            }
            pendingRenderBindGroups = [];
          }
          break;
        }
        case WASM_OP.SET_RENDER_BIND_GROUP: {
          const index = dv.getUint32(off, true);
          const bgId = dv.getUint32(off + 4, true);
          if (activeRenderPipe) {
            const bg = materializeBindGroup("r", activeRenderPipeId, activeRenderPipe, index, bgId);
            activeRenderPass.setBindGroup(index, bg);
          } else {
            pendingRenderBindGroups.push({ index, bgId });
          }
          break;
        }
        case WASM_OP.SET_VERTEX_BUFFER: {
          const slot = dv.getUint32(off, true);
          const bufId = dv.getUint32(off + 4, true);
          const vbOffset = readU64Le(dv, off + 8);
          const vbSize = readU64Le(dv, off + 16);
          const buf = buffers.get(bufId);
          if (!buf) {
            throw new Error(`Bloody WebGPU: unknown vertex buffer ${bufId}`);
          }
          if (vbSize > 0) {
            activeRenderPass.setVertexBuffer(slot, buf, vbOffset, vbSize);
          } else {
            activeRenderPass.setVertexBuffer(slot, buf, vbOffset);
          }
          break;
        }
        case WASM_OP.SET_INDEX_BUFFER: {
          const bufId = dv.getUint32(off, true);
          const idxFormat = indexFormatFromCode(dv.getUint32(off + 4, true));
          const ibOffset = readU64Le(dv, off + 8);
          const ibSize = readU64Le(dv, off + 16);
          const buf = buffers.get(bufId);
          if (!buf) {
            throw new Error(`Bloody WebGPU: unknown index buffer ${bufId}`);
          }
          if (ibSize > 0) {
            activeRenderPass.setIndexBuffer(buf, idxFormat, ibOffset, ibSize);
          } else {
            activeRenderPass.setIndexBuffer(buf, idxFormat, ibOffset);
          }
          break;
        }
        case WASM_OP.END_RENDER_PASS: {
          if (activeRenderPass) {
            activeRenderPass.end();
            activeRenderPass = null;
            activeRenderPipe = null;
            activeRenderPipeId = 0;
            pendingRenderBindGroups = [];
          }
          break;
        }
        case WASM_OP.BEGIN_COMPUTE: {
          const enc = ensureEncoder();
          activeComputePass = enc.beginComputePass();
          activeComputePipe = null;
          activeComputePipeId = 0;
          pendingComputeBindGroups = [];
          stats.computePasses++;
          break;
        }
        case WASM_OP.SET_COMPUTE_PIPELINE: {
          const pipeId = dv.getUint32(off, true);
          const pipe = computePipelines.get(pipeId);
          if (!pipe) {
            throw new Error(`Bloody WebGPU: unknown compute pipeline ${pipeId}`);
          }
          activeComputePipe = pipe;
          activeComputePipeId = pipeId;
          activeComputePass.setPipeline(pipe);
          if (pendingComputeBindGroups.length > 0) {
            for (const p of pendingComputeBindGroups) {
              const bg = materializeBindGroup("c", activeComputePipeId, activeComputePipe, p.index, p.bgId);
              activeComputePass.setBindGroup(p.index, bg);
            }
            pendingComputeBindGroups = [];
          }
          break;
        }
        case WASM_OP.SET_COMPUTE_BIND_GROUP: {
          const index = dv.getUint32(off, true);
          const bgId = dv.getUint32(off + 4, true);
          if (activeComputePipe) {
            const bg = materializeBindGroup("c", activeComputePipeId, activeComputePipe, index, bgId);
            activeComputePass.setBindGroup(index, bg);
          } else {
            pendingComputeBindGroups.push({ index, bgId });
          }
          break;
        }
        case WASM_OP.DISPATCH: {
          const x = dv.getUint32(off, true);
          const y = dv.getUint32(off + 4, true);
          const z = dv.getUint32(off + 8, true);
          activeComputePass.dispatchWorkgroups(x, y, z);
          stats.dispatches++;
          break;
        }
        case WASM_OP.END_COMPUTE: {
          if (activeComputePass) {
            activeComputePass.end();
            activeComputePass = null;
            activeComputePipe = null;
            activeComputePipeId = 0;
            pendingComputeBindGroups = [];
          }
          break;
        }
        case WASM_OP.COPY_BUFFER: {
          const srcId = dv.getUint32(off, true);
          const srcOff = readU64Le(dv, off + 4);
          const dstId = dv.getUint32(off + 12, true);
          const dstOff = readU64Le(dv, off + 16);
          const copyLen = readU64Le(dv, off + 24);
          const srcBuf = buffers.get(srcId);
          const dstBuf = buffers.get(dstId);
          if (!srcBuf || !dstBuf) {
            throw new Error(`Bloody WebGPU: copyBuffer references unknown buffer (src=${srcId}, dst=${dstId})`);
          }
          const enc = ensureEncoder();
          enc.copyBufferToBuffer(srcBuf, srcOff, dstBuf, dstOff, copyLen);
          stats.bufferCopies++;
          break;
        }
        case WASM_OP.SET_VIEWPORT: {
          const vx = dv.getFloat32(off, true);
          const vy = dv.getFloat32(off + 4, true);
          const vw = dv.getFloat32(off + 8, true);
          const vh = dv.getFloat32(off + 12, true);
          const minDepth = dv.getFloat32(off + 16, true);
          const maxDepth = dv.getFloat32(off + 20, true);
          if (activeRenderPass && typeof activeRenderPass.setViewport === "function") {
            activeRenderPass.setViewport(vx, vy, vw, vh, minDepth, maxDepth);
          }
          break;
        }
        case WASM_OP.DRAW_INDIRECT: {
          const bufId = dv.getUint32(off, true);
          const indOff = readU64Le(dv, off + 4);
          const buf = buffers.get(bufId);
          if (activeRenderPass && buf && typeof activeRenderPass.drawIndirect === "function") {
            flushRenderBindGroups();
            activeRenderPass.drawIndirect(buf, indOff);
            stats.draws++;
          }
          break;
        }
        case WASM_OP.DRAW_INDEXED_INDIRECT: {
          const bufId = dv.getUint32(off, true);
          const indOff = readU64Le(dv, off + 4);
          const buf = buffers.get(bufId);
          if (activeRenderPass && buf && typeof activeRenderPass.drawIndexedIndirect === "function") {
            flushRenderBindGroups();
            activeRenderPass.drawIndexedIndirect(buf, indOff);
            stats.draws++;
          }
          break;
        }
        case WASM_OP.CREATE_TEXTURE_ARRAY: {
          const id = dv.getUint32(off, true);
          const w = dv.getUint32(off + 4, true);
          const h = dv.getUint32(off + 8, true);
          const layers = Math.max(1, dv.getUint32(off + 12, true));
          const _dim = dv.getUint32(off + 16, true);
          const texFmt = textureFormatFromCode(dv.getUint32(off + 20, true));
          const usage = readU64Le(dv, off + 24);
          const mipLevels = Math.max(1, dv.getUint32(off + 32, true));
          const sampleCount = Math.max(1, dv.getUint32(off + 36, true));
          if (textures.has(id)) {
            textures.get(id).texture.destroy();
            invalidateBindGroupsForResource(BG_KIND_TEXTURE, id);
          }
          const tex = device.createTexture({
            size: [w, h, layers],
            format: texFmt,
            usage,
            mipLevelCount: mipLevels,
            sampleCount,
          });
          textures.set(id, { texture: tex, width: w, height: h, layers, format: texFmt });
          break;
        }
        case WASM_OP.CREATE_RENDER_PIPELINE_EX: {
          const id = dv.getUint32(off, true);
          const shaderId = dv.getUint32(off + 4, true);
          const colorFmt = textureFormatFromCode(dv.getUint32(off + 8, true));
          const hasDepth = dv.getUint32(off + 12, true) !== 0;
          const depthFmt = textureFormatFromCode(dv.getUint32(off + 16, true));
          const blendCode = dv.getUint32(off + 20, true);
          const topoCode = dv.getUint32(off + 24, true);
          const _polyCode = dv.getUint32(off + 28, true);
          const cullCode = dv.getUint32(off + 32, true);
          const sampleCount = Math.max(1, dv.getUint32(off + 36, true));
          const depthWrite = dv.getUint32(off + 40, true) !== 0;
          const depthOnly = dv.getUint32(off + 44, true) !== 0;
          const depthCompare = compareFunctionFromCode(dv.getUint32(off + 48, true));
          const stride = dv.getUint32(off + 52, true);
          const attrCount = dv.getUint32(off + 56, true);
          let cur = off + 60;
          const attrs = [];
          for (let i = 0; i < attrCount; i++) {
            attrs.push({
              shaderLocation: dv.getUint32(cur, true),
              offset: dv.getUint32(cur + 4, true),
              format: vertexFormatFromCode(dv.getUint32(cur + 8, true)),
            });
            cur += 12;
          }
          const vsLen = dv.getUint32(cur, true); cur += 4;
          const vsEntry = textDecoder.decode(u8.subarray(cur, cur + vsLen)); cur += vsLen;
          const fsLen = dv.getUint32(cur, true); cur += 4;
          const fsEntry = textDecoder.decode(u8.subarray(cur, cur + fsLen));

          const module = shaders.get(shaderId);
          if (!module) {
            throw new Error(`Bloody WebGPU: render pipeline ex ${id} references unknown shader ${shaderId}`);
          }
          const vertexBuffers = stride > 0 && attrs.length > 0
            ? [{ arrayStride: stride, attributes: attrs }]
            : [];
          const cullMode = cullCode === 1 ? "back" : cullCode === 2 ? "front" : "none";
          const topology = topoCode === 1 ? "line-list" : "triangle-list";
          const desc = {
            layout: "auto",
            vertex: { module, entryPoint: vsEntry, buffers: vertexBuffers },
            primitive: { topology, frontFace: "ccw", cullMode },
            multisample: { count: sampleCount },
          };
          if (!depthOnly) {
            const target = { format: colorFmt, blend: blendStateFromCode(blendCode) };
            desc.fragment = { module, entryPoint: fsEntry, targets: [target] };
          }
          if (hasDepth || depthOnly) {
            desc.depthStencil = {
              format: depthFmt,
              depthWriteEnabled: depthWrite,
              depthCompare,
            };
          }
          if (renderPipelines.has(id)) {
            invalidateBindGroupsForPipeline("render", id);
          }
          renderPipelines.set(id, device.createRenderPipeline(desc));
          break;
        }
        case WASM_OP.BEGIN_RENDER_PASS_MSAA: {
          const msaaTexId = dv.getUint32(off, true);
          const resolveTexId = dv.getUint32(off + 4, true);
          const loadOp = loadOpFromCode(dv.getUint32(off + 8, true));
          const storeOp = storeOpFromCode(dv.getUint32(off + 12, true));
          const clearValue = {
            r: dv.getFloat32(off + 16, true),
            g: dv.getFloat32(off + 20, true),
            b: dv.getFloat32(off + 24, true),
            a: dv.getFloat32(off + 28, true),
          };
          const hasDepth = dv.getUint32(off + 32, true) !== 0;
          const depthTexId = dv.getUint32(off + 36, true);
          const depthLoadOp = loadOpFromCode(dv.getUint32(off + 40, true));
          const depthStoreOp = storeOpFromCode(dv.getUint32(off + 44, true));
          const depthClearValue = dv.getFloat32(off + 48, true);

          const msaaRec = textures.get(msaaTexId);
          if (!msaaRec) {
            throw new Error(`Bloody WebGPU: MSAA pass references unknown MSAA texture ${msaaTexId}`);
          }
          let resolveView;
          if (resolveTexId === 0) {
            resolveView = ctx.getCurrentTexture().createView();
          } else {
            const resRec = textures.get(resolveTexId);
            if (!resRec) {
              throw new Error(`Bloody WebGPU: MSAA pass references unknown resolve texture ${resolveTexId}`);
            }
            resolveView = resRec.texture.createView();
          }
          const enc = ensureEncoder();
          const passDesc = {
            colorAttachments: [{
              view: msaaRec.texture.createView(),
              resolveTarget: resolveView,
              loadOp,
              storeOp,
              clearValue,
            }],
          };
          if (hasDepth) {
            const drec = textures.get(depthTexId);
            if (!drec) {
              throw new Error(`Bloody WebGPU: MSAA pass references unknown depth texture ${depthTexId}`);
            }
            passDesc.depthStencilAttachment = {
              view: drec.texture.createView(),
              depthLoadOp,
              depthStoreOp,
              depthClearValue,
            };
          }
          activeRenderPass = enc.beginRenderPass(passDesc);
          activeRenderPipe = null;
          activeRenderPipeId = 0;
          pendingRenderBindGroups = [];
          stats.renderPasses++;
          break;
        }
        case WASM_OP.WRITE_TEX_MIP: {
          const texId = dv.getUint32(off, true);
          const mipLevel = dv.getUint32(off + 4, true);
          const arrayLayer = dv.getUint32(off + 8, true);
          const w = dv.getUint32(off + 12, true);
          const h = dv.getUint32(off + 16, true);
          const bytesPerRow = dv.getUint32(off + 20, true);
          const dataLen = dv.getUint32(off + 24, true);
          const rec = textures.get(texId);
          if (rec && dataLen > 0) {
            device.queue.writeTexture(
              { texture: rec.texture, mipLevel, origin: [0, 0, arrayLayer] },
              u8.subarray(off + 28, off + 28 + dataLen),
              { bytesPerRow, rowsPerImage: h },
              [w, h, 1],
            );
          }
          break;
        }
        case WASM_OP.CREATE_RENDER_PIPELINE_MRT: {
          const id = dv.getUint32(off, true);
          const shaderId = dv.getUint32(off + 4, true);
          const colorCount = dv.getUint32(off + 8, true);
          let cur = off + 12;
          const colorFmts = [];
          for (let i = 0; i < colorCount; i++) {
            colorFmts.push(textureFormatFromCode(dv.getUint32(cur, true)));
            cur += 4;
          }
          const hasDepth = dv.getUint32(cur, true) !== 0; cur += 4;
          const depthFmt = textureFormatFromCode(dv.getUint32(cur, true)); cur += 4;
          const blendCode = dv.getUint32(cur, true); cur += 4;
          const topoCode = dv.getUint32(cur, true); cur += 4;
          const cullCode = dv.getUint32(cur, true); cur += 4;
          const sampleCount = Math.max(1, dv.getUint32(cur, true)); cur += 4;
          const depthWrite = dv.getUint32(cur, true) !== 0; cur += 4;
          const stride = dv.getUint32(cur, true); cur += 4;
          const attrCount = dv.getUint32(cur, true); cur += 4;
          const attrs = [];
          for (let i = 0; i < attrCount; i++) {
            attrs.push({
              shaderLocation: dv.getUint32(cur, true),
              offset: dv.getUint32(cur + 4, true),
              format: vertexFormatFromCode(dv.getUint32(cur + 8, true)),
            });
            cur += 12;
          }
          const vsLen = dv.getUint32(cur, true); cur += 4;
          const vsEntry = textDecoder.decode(u8.subarray(cur, cur + vsLen)); cur += vsLen;
          const fsLen = dv.getUint32(cur, true); cur += 4;
          const fsEntry = textDecoder.decode(u8.subarray(cur, cur + fsLen));

          const module = shaders.get(shaderId);
          if (!module) {
            throw new Error(`Bloody WebGPU: MRT pipeline ${id} references unknown shader ${shaderId}`);
          }
          const targets = colorFmts.map((fmt) => ({ format: fmt, blend: blendStateFromCode(blendCode) }));
          const vertexBuffers = stride > 0 && attrs.length > 0
            ? [{ arrayStride: stride, attributes: attrs }]
            : [];
          const desc = {
            layout: "auto",
            vertex: { module, entryPoint: vsEntry, buffers: vertexBuffers },
            fragment: { module, entryPoint: fsEntry, targets },
            primitive: {
              topology: topoCode === 1 ? "line-list" : "triangle-list",
              frontFace: "ccw",
              cullMode: cullCode === 1 ? "back" : cullCode === 2 ? "front" : "none",
            },
            multisample: { count: sampleCount },
          };
          if (hasDepth) {
            desc.depthStencil = { format: depthFmt, depthWriteEnabled: depthWrite, depthCompare: "less" };
          }
          if (renderPipelines.has(id)) {
            invalidateBindGroupsForPipeline("render", id);
          }
          renderPipelines.set(id, device.createRenderPipeline(desc));
          break;
        }
        case WASM_OP.BEGIN_RENDER_PASS_MRT: {
          const count = dv.getUint32(off, true);
          const loadOp = loadOpFromCode(dv.getUint32(off + 4, true));
          const storeOp = storeOpFromCode(dv.getUint32(off + 8, true));
          let cur = off + 12;
          const colorAttachments = [];
          for (let i = 0; i < count; i++) {
            const texId = dv.getUint32(cur, true);
            const clearValue = {
              r: dv.getFloat32(cur + 4, true),
              g: dv.getFloat32(cur + 8, true),
              b: dv.getFloat32(cur + 12, true),
              a: dv.getFloat32(cur + 16, true),
            };
            cur += 20;
            let view;
            if (texId === 0) {
              view = ctx.getCurrentTexture().createView();
            } else {
              const rec = textures.get(texId);
              if (!rec) throw new Error(`Bloody WebGPU: MRT pass references unknown color texture ${texId}`);
              view = rec.texture.createView();
            }
            colorAttachments.push({ view, loadOp, storeOp, clearValue });
          }
          const hasDepth = dv.getUint32(cur, true) !== 0;
          const depthTexId = dv.getUint32(cur + 4, true);
          const depthLoadOp = loadOpFromCode(dv.getUint32(cur + 8, true));
          const depthStoreOp = storeOpFromCode(dv.getUint32(cur + 12, true));
          const depthClearValue = dv.getFloat32(cur + 16, true);
          const enc = ensureEncoder();
          const passDesc = { colorAttachments };
          if (hasDepth) {
            const drec = textures.get(depthTexId);
            if (!drec) throw new Error(`Bloody WebGPU: MRT pass references unknown depth texture ${depthTexId}`);
            passDesc.depthStencilAttachment = {
              view: drec.texture.createView(),
              depthLoadOp,
              depthStoreOp,
              depthClearValue,
            };
          }
          activeRenderPass = enc.beginRenderPass(passDesc);
          activeRenderPipe = null;
          activeRenderPipeId = 0;
          pendingRenderBindGroups = [];
          stats.renderPasses++;
          break;
        }
        case WASM_OP.CREATE_TIMESTAMP_QUERY_SET: {
          const id = dv.getUint32(off, true);
          const count = dv.getUint32(off + 4, true);
          if (typeof device.createQuerySet === "function") {
            try {
              querySets.set(id, device.createQuerySet({ type: "timestamp", count }));
            } catch (_) {
              querySets.set(id, null);
            }
          }
          break;
        }
        case WASM_OP.WRITE_TIMESTAMP: {
          const id = dv.getUint32(off, true);
          const queryIndex = dv.getUint32(off + 4, true);
          const qs = querySets.get(id);
          const enc = ensureEncoder();
          if (qs && typeof enc.writeTimestamp === "function") {
            enc.writeTimestamp(qs, queryIndex);
          }
          break;
        }
        case WASM_OP.RESOLVE_TIMESTAMPS: {
          const id = dv.getUint32(off, true);
          const firstQuery = dv.getUint32(off + 4, true);
          const queryCount = dv.getUint32(off + 8, true);
          const dstId = dv.getUint32(off + 12, true);
          const dstOffset = readU64Le(dv, off + 16);
          const qs = querySets.get(id);
          const dstBuf = buffers.get(dstId);
          const enc = ensureEncoder();
          if (qs && dstBuf && typeof enc.resolveQuerySet === "function") {
            enc.resolveQuerySet(qs, firstQuery, queryCount, dstBuf, dstOffset);
          }
          break;
        }
        case WASM_OP.DESTROY_TIMESTAMP_QUERY_SET: {
          const id = dv.getUint32(off, true);
          const qs = querySets.get(id);
          if (qs && typeof qs.destroy === "function") qs.destroy();
          querySets.delete(id);
          break;
        }
        default:
          throw new Error(`Bloody WebGPU: unknown opcode ${op}`);
      }

      off += plen;
    }

    if (off !== end) {
      throw new Error(`Bloody WebGPU: command framing mismatch (off=${off}, end=${end})`);
    }
    stats.frames++;
  }

  return {
    stats,
    resources: {
      buffers,
      textures,
      shaders,
      renderPipelines,
      computePipelines,
      bindGroupSpecs,
    },
    execute(memory, ptr, len) {
      if (len === 0) return;
      const dv = new DataView(memory.buffer, ptr, len);
      const u8 = new Uint8Array(memory.buffer, ptr, len);
      executeRange(dv, u8, 0, len);
    },
    executeBytes(bytes) {
      if (bytes.byteLength === 0) return;
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      executeRange(dv, bytes, 0, bytes.byteLength);
    },
    destroy() {
      for (const b of buffers.values()) b.destroy();
      buffers.clear();
      for (const t of textures.values()) t.texture.destroy();
      textures.clear();
      shaders.clear();
      renderPipelines.clear();
      computePipelines.clear();
      bindGroupSpecs.clear();
      if (legacy2d) {
        legacy2d.vbuf.destroy();
        legacy2d.whiteTex.destroy();
        legacy2d = null;
      }
    },
  };
}

function readBrowserGamepad(gp) {
  if (!gp || !gp.connected) {
    return { connected: 0, buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 };
  }
  const b = gp.buttons || [];
  const pressed = (idx) => !!(b[idx] && (b[idx].pressed || b[idx].value > 0.5));
  let mask = 0;
  if (pressed(0)) mask |= PAD_SOUTH;
  if (pressed(1)) mask |= PAD_EAST;
  if (pressed(2)) mask |= PAD_WEST;
  if (pressed(3)) mask |= PAD_NORTH;
  if (pressed(4)) mask |= PAD_LB;
  if (pressed(5)) mask |= PAD_RB;
  if (pressed(8)) mask |= PAD_SELECT;
  if (pressed(9)) mask |= PAD_START;
  if (pressed(10)) mask |= PAD_LSTICK;
  if (pressed(11)) mask |= PAD_RSTICK;
  if (pressed(12)) mask |= PAD_DPAD_UP;
  if (pressed(13)) mask |= PAD_DPAD_DOWN;
  if (pressed(14)) mask |= PAD_DPAD_LEFT;
  if (pressed(15)) mask |= PAD_DPAD_RIGHT;

  const ax = gp.axes || [];
  const dead = (v) => (Math.abs(v || 0) < 0.15 ? 0 : v);
  const lt = b[6] ? b[6].value : 0;
  const rt = b[7] ? b[7].value : 0;
  return {
    connected: 1,
    buttons: mask >>> 0,
    lx: dead(ax[0]),
    ly: dead(ax[1]),
    rx: dead(ax[2]),
    ry: dead(ax[3]),
    lt,
    rt,
  };
}

export async function mountBloodyWebGpu(canvas, wasmUrl) {
  if (!navigator.gpu) throw new Error("WebGPU not supported in this browser");
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter.requestDevice();
  const ctx = canvas.getContext("webgpu");
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: "opaque" });

  const executor = createBloodyWebGpuExecutor(device, ctx, format);

  const resp = await fetch(wasmUrl);
  const { instance } = await WebAssembly.instantiate(await resp.arrayBuffer(), {});
  const exp = instance.exports;
  if (typeof exp.__wasm_call_ctors === "function") exp.__wasm_call_ctors();
  exp.init();

  const keysDown = new Set();
  window.addEventListener("keydown", (e) => keysDown.add(e.code));
  window.addEventListener("keyup", (e) => keysDown.delete(e.code));

  function pollInputAndRumble() {
    const pads = typeof navigator.getGamepads === "function" ? navigator.getGamepads() : [];
    let p0 = { connected: 0, buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 };

    for (let slot = 0; slot < 4; slot++) {
      const gp = pads[slot] || null;
      const st = readBrowserGamepad(gp);
      if (slot === 0) p0 = st;
      if (typeof exp.set_gamepad === "function") {
        exp.set_gamepad(slot, st.connected, st.buttons, st.lx, st.ly, st.rx, st.ry, st.lt, st.rt);
      }
      if (gp && gp.vibrationActuator && typeof exp.pop_rumble_ms === "function") {
        const ms = exp.pop_rumble_ms(slot) >>> 0;
        if (ms > 0) {
          const strong = typeof exp.rumble_low === "function" ? exp.rumble_low(slot) : 0.5;
          const weak = typeof exp.rumble_high === "function" ? exp.rumble_high(slot) : 0.5;
          gp.vibrationActuator.playEffect("dual-rumble", {
            startDelay: 0,
            duration: ms,
            strongMagnitude: Math.max(0, Math.min(1, strong)),
            weakMagnitude: Math.max(0, Math.min(1, weak)),
          }).catch(() => {});
        }
      }
    }

    let ax = (keysDown.has("KeyD") || keysDown.has("ArrowRight") ? 1 : 0)
      - (keysDown.has("KeyA") || keysDown.has("ArrowLeft") ? 1 : 0);
    let ay = (keysDown.has("KeyW") || keysDown.has("ArrowUp") ? 1 : 0)
      - (keysDown.has("KeyS") || keysDown.has("ArrowDown") ? 1 : 0);
    let btns = (keysDown.has("KeyJ") || keysDown.has("Space") ? 1 : 0)
      | (keysDown.has("ShiftLeft") || keysDown.has("KeyE") ? 2 : 0)
      | (keysDown.has("KeyK") || keysDown.has("KeyR") ? 4 : 0);

    if (p0.connected) {
      if (Math.abs(p0.lx) > 0.01) ax = p0.lx;
      if (Math.abs(p0.ly) > 0.01) ay = -p0.ly;
      if (p0.buttons & PAD_DPAD_LEFT) ax = -1;
      if (p0.buttons & PAD_DPAD_RIGHT) ax = 1;
      if (p0.buttons & PAD_DPAD_UP) ay = 1;
      if (p0.buttons & PAD_DPAD_DOWN) ay = -1;
      if ((p0.buttons & (PAD_SOUTH | PAD_WEST)) || p0.rt > 0.35) btns |= 1;
      if (p0.buttons & (PAD_EAST | PAD_RB)) btns |= 2;
      if (p0.buttons & (PAD_NORTH | PAD_LB)) btns |= 4;
    }
    return { ax, ay, btns };
  }

  function frame() {
    const { ax, ay, btns } = pollInputAndRumble();
    if (exp.step_frame.length >= 3) {
      exp.step_frame(ax, ay, btns);
    } else {
      exp.step_frame();
    }
    const ptr = exp.cmd_ptr() >>> 0;
    const len = exp.cmd_len() >>> 0;
    executor.execute(exp.memory, ptr, len);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  return { device, exp, executor };
}
