export const BLEND_OPAQUE = 0;
export const BLEND_ALPHA = 1;
export const BLEND_ADDITIVE = 2;
export const BLEND_PREMULTIPLIED = 3;
export const BLEND_MULTIPLY = 4;
export const BLEND_CODES = Object.freeze([BLEND_OPAQUE, BLEND_ALPHA, BLEND_ADDITIVE, BLEND_PREMULTIPLIED, BLEND_MULTIPLY]);

function makeBlend(colorSrc, colorDst, alphaDst) {
  return {
    color: { srcFactor: colorSrc, dstFactor: colorDst, operation: "add" },
    alpha: { srcFactor: "one", dstFactor: alphaDst, operation: "add" },
  };
}

/**
 * GPUBlendState for a blend code, matching bgn_blend_state in gpu_native_shim.c.
 * Returns undefined for BLEND_OPAQUE, which writes without blending.
 */
export function blendStateFromCode(code) {
  switch (code) {
    case BLEND_OPAQUE: return undefined;
    case BLEND_ALPHA: return makeBlend("src-alpha", "one-minus-src-alpha", "one-minus-src-alpha");
    case BLEND_ADDITIVE: return makeBlend("src-alpha", "one", "one");
    case BLEND_PREMULTIPLIED: return makeBlend("one", "one-minus-src-alpha", "one-minus-src-alpha");
    case BLEND_MULTIPLY: return makeBlend("dst", "one-minus-src-alpha", "one-minus-src-alpha");
    default: throw new Error(`Bloody: unknown blend code ${code}`);
  }
}

export const WASM_OP = Object.freeze({
  WRITE_BUF: 2,
  DRAW: 3,
  DRAW_INDEXED: 4,
  SUBMIT: 5,
  SET_SCISSOR: 8,
  WRITE_TEX: 10,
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

const WASM_OP_MIN_PAYLOAD = Object.freeze({
  [WASM_OP.WRITE_BUF]: 12,
  [WASM_OP.DRAW]: 16,
  [WASM_OP.DRAW_INDEXED]: 20,
  [WASM_OP.SUBMIT]: 0,
  [WASM_OP.SET_SCISSOR]: 16,
  [WASM_OP.WRITE_TEX]: 12,
  [WASM_OP.CREATE_BUFFER]: 20,
  [WASM_OP.DESTROY_BUFFER]: 4,
  [WASM_OP.CREATE_TEXTURE_FULL]: 32,
  [WASM_OP.DESTROY_TEXTURE]: 4,
  [WASM_OP.COMPILE_SHADER]: 12,
  [WASM_OP.DESTROY_SHADER]: 4,
  [WASM_OP.CREATE_RENDER_PIPELINE]: 44,
  [WASM_OP.DESTROY_RENDER_PIPELINE]: 4,
  [WASM_OP.CREATE_COMPUTE_PIPELINE]: 12,
  [WASM_OP.DESTROY_COMPUTE_PIPELINE]: 4,
  [WASM_OP.CREATE_BIND_GROUP]: 8,
  [WASM_OP.DESTROY_BIND_GROUP]: 4,
  [WASM_OP.BEGIN_RENDER_PASS_FULL]: 52,
  [WASM_OP.SET_RENDER_PIPELINE]: 4,
  [WASM_OP.SET_RENDER_BIND_GROUP]: 8,
  [WASM_OP.SET_VERTEX_BUFFER]: 24,
  [WASM_OP.SET_INDEX_BUFFER]: 24,
  [WASM_OP.END_RENDER_PASS]: 0,
  [WASM_OP.BEGIN_COMPUTE]: 0,
  [WASM_OP.SET_COMPUTE_PIPELINE]: 4,
  [WASM_OP.SET_COMPUTE_BIND_GROUP]: 8,
  [WASM_OP.DISPATCH]: 12,
  [WASM_OP.END_COMPUTE]: 0,
  [WASM_OP.COPY_BUFFER]: 32,
  [WASM_OP.SET_VIEWPORT]: 24,
  [WASM_OP.DRAW_INDIRECT]: 12,
  [WASM_OP.DRAW_INDEXED_INDIRECT]: 12,
  [WASM_OP.CREATE_TEXTURE_ARRAY]: 40,
  [WASM_OP.CREATE_RENDER_PIPELINE_EX]: 68,
  [WASM_OP.BEGIN_RENDER_PASS_MSAA]: 52,
  [WASM_OP.WRITE_TEX_MIP]: 28,
  [WASM_OP.CREATE_RENDER_PIPELINE_MRT]: 56,
  [WASM_OP.BEGIN_RENDER_PASS_MRT]: 32,
  [WASM_OP.CREATE_TIMESTAMP_QUERY_SET]: 8,
  [WASM_OP.WRITE_TIMESTAMP]: 8,
  [WASM_OP.RESOLVE_TIMESTAMPS]: 24,
  [WASM_OP.DESTROY_TIMESTAMP_QUERY_SET]: 4,
});

const PIPE_FLAG_CULL_BACK = 1;
const PIPE_FLAG_DEPTH_WRITE = 4;
const PIPE_FLAG_DEPTH_ONLY = 8;

const PASS_FLAG_DEPTH_ONLY = 1;

const BG_KIND_BUFFER = 1;
const BG_KIND_TEXTURE = 2;
const BG_KIND_SAMPLER = 3;

// Numeric WebGPU usage/stage constants so the executor runs cleanly in Node.js without browser globals
const BUF_USAGE_MAP_READ = 0x0001;
const BUF_USAGE_MAP_WRITE = 0x0002;
const BUF_USAGE_COPY_SRC = 0x0004;
const BUF_USAGE_COPY_DST = 0x0008;
const BUF_USAGE_VERTEX = 0x0020;
const BUF_USAGE_UNIFORM = 0x0040;
const BUF_USAGE_STORAGE = 0x0080;

const UNALIGNED_MERGE_WGSL = `
struct MergeParams {
  mask0: u32,
  val0: u32,
  mask1: u32,
  val1: u32,
};
@group(0) @binding(0) var<storage, read_write> words: array<u32, 2>;
@group(0) @binding(1) var<uniform> params: MergeParams;
@compute @workgroup_size(1)
fn main() {
  words[0] = (words[0] & params.mask0) | params.val0;
  words[1] = (words[1] & params.mask1) | params.val1;
}
`;

const CANVAS_BLIT_WGSL = `
@group(0) @binding(0) var src_tex: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi & 1u) << 2u) - 1.0;
  let y = f32((vi & 2u) << 1u) - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  return textureLoad(src_tex, vec2<i32>(pos.xy), 0);
}
`;

const TEX_USAGE_COPY_DST = 0x0002;
const TEX_USAGE_TEXTURE_BINDING = 0x0004;
const TEX_USAGE_RENDER_ATTACHMENT = 0x0010;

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

function textureViewDimensionFromCode(code) {
  switch (code) {
    case 1: return "2d-array";
    case 2: return "cube";
    default: return "2d";
  }
}

function textureBlockSize(format) {
  if (
    format.startsWith("bc") ||
    format.startsWith("etc2-") ||
    format.startsWith("astc-4x4-")
  ) {
    return 4;
  }
  return 1;
}

function clampScissorRect(x, y, w, h, maxW, maxH) {
  if (!(maxW > 0 && maxH > 0)) return { x, y, w, h };
  const cx = Math.min(x, maxW);
  const cy = Math.min(y, maxH);
  const cw = Math.min(w, maxW - cx);
  const ch = Math.min(h, maxH - cy);
  return { x: cx, y: cy, w: cw, h: ch };
}

const ATTACHMENT_VIEW_DESC = Object.freeze({
  dimension: "2d",
  baseMipLevel: 0,
  mipLevelCount: 1,
  baseArrayLayer: 0,
  arrayLayerCount: 1,
});

function createAttachmentView(texture) {
  return texture.createView(ATTACHMENT_VIEW_DESC);
}

function buildDepthStencilAttachment(drec, depthLoadOp, depthStoreOp, depthClearValue) {
  const att = {
    view: createAttachmentView(drec.texture),
    depthLoadOp,
    depthStoreOp,
    depthClearValue,
  };
  if (drec.format && drec.format.includes("stencil")) {
    att.stencilLoadOp = depthLoadOp;
    att.stencilStoreOp = depthStoreOp;
    att.stencilClearValue = 0;
  }
  return att;
}

export const OPTIONAL_WEBGPU_FEATURES = Object.freeze([
  "texture-compression-bc",
  "texture-compression-etc2",
  "texture-compression-astc",
  "timestamp-query",
]);

export async function requestBloodyWebGpuDevice(adapter) {
  const requiredFeatures = [];
  if (adapter && adapter.features && typeof adapter.features.has === "function") {
    for (const f of OPTIONAL_WEBGPU_FEATURES) {
      if (adapter.features.has(f)) requiredFeatures.push(f);
    }
  }
  return requiredFeatures.length > 0
    ? adapter.requestDevice({ requiredFeatures })
    : adapter.requestDevice();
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
  const bufferMeta = new Map();
  const textures = new Map();
  const shaders = new Map();
  const renderPipelines = new Map();
  const renderPipelineDescs = new Map();
  const renderPipelineSwapVariants = new Map();
  const computePipelines = new Map();
  const bindGroupSpecs = new Map();
  const querySets = new Map();

  const samplers = new Map();

  function getSamplerByMode(mode) {
    let s = samplers.get(mode);
    if (s) return s;
    if (mode === 0) {
      s = device.createSampler({ magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" });
    } else if (mode === 1) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
    } else if (mode === 2) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    } else if (mode === 3) {
      s = device.createSampler({ magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    } else if (mode === 4) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", compare: "less-equal" });
    } else {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    }
    samplers.set(mode, s);
    return s;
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

  function materializeBindGroup(pipeKind, pipeId, pipe, groupIndex, bgId, explicitSpec = null) {
    const spec = explicitSpec || bindGroupSpecs.get(bgId);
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
        const viewDesc = {};
        if (texRec.dimension && texRec.dimension !== "2d") {
          viewDesc.dimension = texRec.dimension;
        }
        if (texRec.format && texRec.format.includes("depth") && texRec.format.includes("stencil")) {
          viewDesc.aspect = "depth-only";
        }
        const view = Object.keys(viewDesc).length > 0
          ? texRec.texture.createView(viewDesc)
          : texRec.texture.createView();
        entries.push({ binding: e.binding, resource: view });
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

  function deleteSwapVariants(pipeId) {
    const prefix = `${pipeId}:`;
    for (const key of Array.from(renderPipelineSwapVariants.keys())) {
      if (key.startsWith(prefix)) renderPipelineSwapVariants.delete(key);
    }
  }

  let canvasBlitPipeline = null;
  function ensureCanvasBlitPipeline() {
    if (canvasBlitPipeline) return canvasBlitPipeline;
    const module = device.createShaderModule({ code: CANVAS_BLIT_WGSL });
    canvasBlitPipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "vs", buffers: [] },
      fragment: { module, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
    });
    return canvasBlitPipeline;
  }

  let unalignedMerge = null;
  function ensureUnalignedMerge() {
    if (unalignedMerge) return unalignedMerge;
    const module = device.createShaderModule({ code: UNALIGNED_MERGE_WGSL });
    const pipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    const wordBuf = device.createBuffer({
      size: 8,
      usage: BUF_USAGE_STORAGE | BUF_USAGE_COPY_SRC | BUF_USAGE_COPY_DST,
    });
    const paramsBuf = device.createBuffer({
      size: 16,
      usage: BUF_USAGE_UNIFORM | BUF_USAGE_COPY_DST,
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: wordBuf, offset: 0, size: 8 } },
        { binding: 1, resource: { buffer: paramsBuf, offset: 0, size: 16 } },
      ],
    });
    unalignedMerge = { pipeline, wordBuf, paramsBuf, bindGroup, paramsData: new Uint32Array(4) };
    return unalignedMerge;
  }

  function buildWordMergeMask(sub, bytes, start, count) {
    let mask = 0xFFFFFFFF;
    let val = 0;
    for (let k = 0; k < count; k++) {
      const shift = (sub + k) * 8;
      mask = (mask & ~(0xFF << shift)) >>> 0;
      val = (val | (bytes[start + k] << shift)) >>> 0;
    }
    return { mask, val };
  }

  function writeUnifiedBuffer(bufId, buf, bufOffset, data, flushOpenEncoder) {
    const len = data.byteLength;
    if (len === 0) return;
    const meta = bufferMeta.get(bufId);
    const endOff = bufOffset + len;
    if (!meta || endOff > meta.alignedSize) {
      device.queue.writeBuffer(buf, bufOffset, data);
      return;
    }
    const needsShadow = (meta.usage & BUF_USAGE_COPY_SRC) === 0 || typeof device.createComputePipeline !== "function";
    if ((bufOffset % 4) === 0 && (len % 4) === 0) {
      if (needsShadow && !meta.shadow) {
        meta.shadow = new Uint8Array(meta.alignedSize);
      }
      if (meta.shadow) meta.shadow.set(data, bufOffset);
      device.queue.writeBuffer(buf, bufOffset, data);
      return;
    }
    if (!needsShadow) {
      if (flushOpenEncoder) flushOpenEncoder();
      const headWord = bufOffset - (bufOffset % 4);
      const tailWord = (endOff - 1) - ((endOff - 1) % 4);
      let pos = 0;
      let cur = bufOffset;

      let hasWord0 = false;
      let word0Off = 0;
      let mask0 = 0xFFFFFFFF;
      let val0 = 0;
      let hasWord1 = false;
      let word1Off = 0;
      let mask1 = 0xFFFFFFFF;
      let val1 = 0;

      if (headWord === tailWord) {
        const m = buildWordMergeMask(bufOffset - headWord, data, 0, len);
        hasWord0 = true;
        word0Off = headWord;
        mask0 = m.mask;
        val0 = m.val;
      } else {
        const headSub = cur - headWord;
        if (headSub !== 0) {
          const lead = 4 - headSub;
          const m = buildWordMergeMask(headSub, data, 0, lead);
          hasWord0 = true;
          word0Off = headWord;
          mask0 = m.mask;
          val0 = m.val;
          pos += lead;
          cur += lead;
        }
        const remAfterHead = endOff - cur;
        const midLen = remAfterHead - (remAfterHead % 4);
        if (midLen > 0) {
          device.queue.writeBuffer(buf, cur, data.subarray(pos, pos + midLen));
          pos += midLen;
          cur += midLen;
        }
        const tailLen = len - pos;
        if (tailLen > 0) {
          const m = buildWordMergeMask(0, data, pos, tailLen);
          if (!hasWord0) {
            hasWord0 = true;
            word0Off = cur;
            mask0 = m.mask;
            val0 = m.val;
          } else {
            hasWord1 = true;
            word1Off = cur;
            mask1 = m.mask;
            val1 = m.val;
          }
        }
      }

      if (hasWord0) {
        const m = ensureUnalignedMerge();
        m.paramsData[0] = mask0;
        m.paramsData[1] = val0;
        m.paramsData[2] = mask1;
        m.paramsData[3] = val1;
        device.queue.writeBuffer(m.paramsBuf, 0, m.paramsData);
        const mergeEnc = device.createCommandEncoder();
        mergeEnc.copyBufferToBuffer(buf, word0Off, m.wordBuf, 0, 4);
        if (hasWord1) {
          mergeEnc.copyBufferToBuffer(buf, word1Off, m.wordBuf, 4, 4);
        }
        const pass = mergeEnc.beginComputePass();
        pass.setPipeline(m.pipeline);
        pass.setBindGroup(0, m.bindGroup);
        pass.dispatchWorkgroups(1, 1, 1);
        pass.end();
        mergeEnc.copyBufferToBuffer(m.wordBuf, 0, buf, word0Off, 4);
        if (hasWord1) {
          mergeEnc.copyBufferToBuffer(m.wordBuf, 4, buf, word1Off, 4);
        }
        device.queue.submit([mergeEnc.finish()]);
      }
      return;
    }

    if (!meta.shadow) {
      meta.shadow = new Uint8Array(meta.alignedSize);
    }
    meta.shadow.set(data, bufOffset);
    const alignedStart = bufOffset - (bufOffset % 4);
    const alignedEnd = Math.ceil(endOff / 4) * 4;
    device.queue.writeBuffer(buf, alignedStart, meta.shadow.subarray(alignedStart, alignedEnd));
  }

  function executeRange(dv, u8, startOff, byteLen) {
    let off = startOff;
    const end = startOff + byteLen;

    let encoder = null;
    let activeRenderPass = null;
    let activeRenderPipe = null;
    let activeRenderPipeId = 0;
    let activePassWidth = 0;
    let activePassHeight = 0;
    let activePassSwapSlots = [];
    let activePassCanvasBlit = null;
    const pendingRenderBindGroups = new Map();
    let activeComputePass = null;
    let activeComputePipe = null;
    let activeComputePipeId = 0;
    const pendingComputeBindGroups = new Map();
    const pendingDestroys = [];

    function scheduleDestroy(resource) {
      if (!resource || typeof resource.destroy !== "function") return;
      if (encoder) {
        pendingDestroys.push(resource);
      } else {
        resource.destroy();
      }
    }

    function flushPendingDestroys() {
      while (pendingDestroys.length > 0) {
        const res = pendingDestroys.shift();
        res.destroy();
      }
    }

    function ensureEncoder() {
      if (!encoder) {
        encoder = device.createCommandEncoder();
      }
      return encoder;
    }

    function flushOpenEncoder() {
      if (encoder && !activeRenderPass && !activeComputePass) {
        device.queue.submit([encoder.finish()]);
        encoder = null;
        stats.submits++;
        flushPendingDestroys();
      }
    }

    function flushRenderBindGroups() {
      if (activeRenderPass && activeRenderPipe && pendingRenderBindGroups.size > 0) {
        for (const [index, entry] of pendingRenderBindGroups) {
          const bg = materializeBindGroup("r", activeRenderPipeId, activeRenderPipe, index, entry.bgId, entry.spec);
          activeRenderPass.setBindGroup(index, bg);
        }
        pendingRenderBindGroups.clear();
      }
    }

    function flushComputeBindGroups() {
      if (activeComputePass && activeComputePipe && pendingComputeBindGroups.size > 0) {
        for (const [index, entry] of pendingComputeBindGroups) {
          const bg = materializeBindGroup("c", activeComputePipeId, activeComputePipe, index, entry.bgId, entry.spec);
          activeComputePass.setBindGroup(index, bg);
        }
        pendingComputeBindGroups.clear();
      }
    }

    function flushCanvasBlit() {
      if (!activePassCanvasBlit) return;
      const blit = activePassCanvasBlit;
      activePassCanvasBlit = null;
      const enc = ensureEncoder();
      const pipe = ensureCanvasBlitPipeline();
      if (!blit.rec.canvasResolveBindGroup) {
        blit.rec.canvasResolveBindGroup = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: blit.rec.canvasResolveTexture.createView() }],
        });
      }
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view: blit.dstView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        }],
      });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, blit.rec.canvasResolveBindGroup);
      pass.draw(3, 1, 0, 0);
      pass.end();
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
      const minPlen = WASM_OP_MIN_PAYLOAD[op];
      if (minPlen !== undefined && plen < minPlen) {
        throw new Error(`Bloody WebGPU: short payload for opcode ${op} (${plen} < ${minPlen} bytes)`);
      }
      const cmdEnd = off + plen;

      switch (op) {
        case WASM_OP.WRITE_BUF: {
          const bufId = dv.getUint32(off, true);
          const bufOffset = dv.getUint32(off + 4, true);
          const dataLen = dv.getUint32(off + 8, true);
          const maxDataLen = plen - 12;
          if (dataLen > maxDataLen) {
            throw new Error(`Bloody WebGPU: WRITE_BUF dataLen (${dataLen}) exceeds payload (${maxDataLen})`);
          }
          const data = u8.subarray(off + 12, off + 12 + dataLen);
          const unifiedBuf = buffers.get(bufId);
          if (!unifiedBuf) {
            throw new Error(`Bloody WebGPU: WRITE_BUF references unknown buffer ${bufId}`);
          }
          writeUnifiedBuffer(bufId, unifiedBuf, bufOffset, data, flushOpenEncoder);
          break;
        }
        case WASM_OP.DRAW: {
          const vertices = dv.getUint32(off, true);
          const instances = dv.getUint32(off + 4, true);
          const firstVertex = dv.getUint32(off + 8, true);
          const firstInstance = dv.getUint32(off + 12, true);
          if (!activeRenderPass) {
            throw new Error("Bloody WebGPU: DRAW outside active render pass");
          }
          flushRenderBindGroups();
          activeRenderPass.draw(vertices, instances, firstVertex, firstInstance);
          stats.draws++;
          break;
        }
        case WASM_OP.DRAW_INDEXED: {
          const indices = dv.getUint32(off, true);
          const instances = dv.getUint32(off + 4, true);
          const firstIndex = dv.getUint32(off + 8, true);
          const baseVertex = dv.getInt32(off + 12, true);
          const firstInstance = dv.getUint32(off + 16, true);
          if (!activeRenderPass) {
            throw new Error("Bloody WebGPU: DRAW_INDEXED outside active render pass");
          }
          flushRenderBindGroups();
          activeRenderPass.drawIndexed(indices, instances, firstIndex, baseVertex, firstInstance);
          stats.draws++;
          break;
        }
        case WASM_OP.SUBMIT: {
          if (activeRenderPass) {
            flushRenderBindGroups();
            activeRenderPass.end();
            activeRenderPass = null;
            activeRenderPipe = null;
            activeRenderPipeId = 0;
            activePassWidth = 0;
            activePassHeight = 0;
            activePassSwapSlots = [];
            pendingRenderBindGroups.clear();
            flushCanvasBlit();
          }
          if (activeComputePass) {
            flushComputeBindGroups();
            activeComputePass.end();
            activeComputePass = null;
            activeComputePipe = null;
            activeComputePipeId = 0;
            pendingComputeBindGroups.clear();
          }
          if (encoder) {
            device.queue.submit([encoder.finish()]);
            encoder = null;
            stats.submits++;
            flushPendingDestroys();
          }
          break;
        }
        case WASM_OP.SET_SCISSOR: {
          const sx = dv.getUint32(off, true);
          const sy = dv.getUint32(off + 4, true);
          const sw = dv.getUint32(off + 8, true);
          const sh = dv.getUint32(off + 12, true);
          if (!activeRenderPass) {
            throw new Error("Bloody WebGPU: SET_SCISSOR outside active render pass");
          }
          const sc = clampScissorRect(sx, sy, sw, sh, activePassWidth, activePassHeight);
          activeRenderPass.setScissorRect(sc.x, sc.y, sc.w, sc.h);
          break;
        }
        case WASM_OP.WRITE_TEX: {
          const texId = dv.getUint32(off, true);
          const w = dv.getUint32(off + 4, true);
          const h = dv.getUint32(off + 8, true);
          if (w === 0 || h === 0) break;
          const needBytes = w * h * 4;
          const availBytes = plen - 12;
          if (needBytes > availBytes) {
            throw new Error(`Bloody WebGPU: WRITE_TEX data (${w}x${h}) exceeds payload (${availBytes})`);
          }
          const rgba = u8.subarray(off + 12, off + 12 + needBytes);
          const rec = textures.get(texId);
          if (!rec) {
            throw new Error(`Bloody WebGPU: WRITE_TEX references unknown texture ${texId}`);
          }
          device.queue.writeTexture(
            { texture: rec.texture },
            rgba,
            { bytesPerRow: w * 4, rowsPerImage: h },
            [w, h, 1],
          );
          break;
        }

        case WASM_OP.CREATE_BUFFER: {
          const id = dv.getUint32(off, true);
          const size = readU64Le(dv, off + 4);
          const usage = readU64Le(dv, off + 12);
          const prev = buffers.get(id);
          if (prev) {
            scheduleDestroy(prev);
            invalidateBindGroupsForResource(BG_KIND_BUFFER, id);
          }
          const alignedSize = size > 0 ? Math.ceil(size / 4) * 4 : 4;
          const canAddCopySrc = (usage & BUF_USAGE_COPY_DST) !== 0
            && (usage & (BUF_USAGE_MAP_READ | BUF_USAGE_MAP_WRITE)) === 0;
          const actualUsage = canAddCopySrc ? (usage | BUF_USAGE_COPY_SRC) : usage;
          const buf = device.createBuffer({ size: alignedSize, usage: actualUsage });
          buffers.set(id, buf);
          bufferMeta.set(id, { alignedSize, usage: actualUsage, shadow: null });
          break;
        }
        case WASM_OP.DESTROY_BUFFER: {
          const id = dv.getUint32(off, true);
          const buf = buffers.get(id);
          if (buf) {
            scheduleDestroy(buf);
            buffers.delete(id);
          }
          bufferMeta.delete(id);
          invalidateBindGroupsForResource(BG_KIND_BUFFER, id);
          break;
        }
        case WASM_OP.CREATE_TEXTURE_FULL: {
          const id = dv.getUint32(off, true);
          const width = dv.getUint32(off + 4, true);
          const height = dv.getUint32(off + 8, true);
          const texFormat = textureFormatFromCode(dv.getUint32(off + 12, true));
          const usage = readU64Le(dv, off + 16);
          const mipLevelCount = Math.max(1, dv.getUint32(off + 24, true));
          const sampleCount = Math.max(1, dv.getUint32(off + 28, true));
          const prev = textures.get(id);
          if (prev) {
            scheduleDestroy(prev.texture);
            if (prev.canvasResolveTexture) scheduleDestroy(prev.canvasResolveTexture);
            invalidateBindGroupsForResource(BG_KIND_TEXTURE, id);
          }
          const texture = device.createTexture({
            size: [width, height, 1],
            format: texFormat,
            usage,
            mipLevelCount,
            sampleCount,
          });
          textures.set(id, {
            texture,
            width,
            height,
            layers: 1,
            format: texFormat,
            dimension: "2d",
            usage,
            mipLevelCount,
            sampleCount,
          });
          break;
        }
        case WASM_OP.DESTROY_TEXTURE: {
          const id = dv.getUint32(off, true);
          const rec = textures.get(id);
          if (rec) {
            scheduleDestroy(rec.texture);
            if (rec.canvasResolveTexture) scheduleDestroy(rec.canvasResolveTexture);
            textures.delete(id);
          }
          invalidateBindGroupsForResource(BG_KIND_TEXTURE, id);
          break;
        }
        case WASM_OP.COMPILE_SHADER: {
          const id = dv.getUint32(off, true);
          const codeLen = dv.getUint32(off + 8, true);
          const maxCodeLen = plen - 12;
          if (codeLen > maxCodeLen) {
            throw new Error(`Bloody WebGPU: COMPILE_SHADER codeLen (${codeLen}) exceeds payload (${maxCodeLen})`);
          }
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
          if (cur + attrCount * 12 + 8 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE attrCount (${attrCount}) exceeds payload (${plen})`);
          }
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
          if (cur + vsLen + 4 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE vsLen (${vsLen}) exceeds payload (${plen})`);
          }
          const vsEntry = textDecoder.decode(u8.subarray(cur, cur + vsLen));
          cur += vsLen;

          const fsLen = dv.getUint32(cur, true);
          cur += 4;
          if (cur + fsLen > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE fsLen (${fsLen}) exceeds payload (${plen})`);
          }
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
          if (renderPipelines.has(id)) {
            invalidateBindGroupsForPipeline("r", id);
          }
          renderPipelines.set(id, pipe);
          renderPipelineDescs.set(id, pipeDesc);
          deleteSwapVariants(id);
          break;
        }
        case WASM_OP.DESTROY_RENDER_PIPELINE: {
          const id = dv.getUint32(off, true);
          renderPipelines.delete(id);
          renderPipelineDescs.delete(id);
          deleteSwapVariants(id);
          invalidateBindGroupsForPipeline("r", id);
          break;
        }
        case WASM_OP.CREATE_COMPUTE_PIPELINE: {
          const id = dv.getUint32(off, true);
          const shaderId = dv.getUint32(off + 4, true);
          const entryLen = dv.getUint32(off + 8, true);
          const maxEntryLen = plen - 12;
          if (entryLen > maxEntryLen) {
            throw new Error(`Bloody WebGPU: CREATE_COMPUTE_PIPELINE entryLen (${entryLen}) exceeds payload (${maxEntryLen})`);
          }
          const entryPoint = textDecoder.decode(u8.subarray(off + 12, off + 12 + entryLen));
          const shader = shaders.get(shaderId);
          if (!shader) {
            throw new Error(`Bloody WebGPU: compute pipeline ${id} references unknown shader ${shaderId}`);
          }
          const pipe = device.createComputePipeline({
            layout: "auto",
            compute: { module: shader, entryPoint },
          });
          if (computePipelines.has(id)) {
            invalidateBindGroupsForPipeline("c", id);
          }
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
          if (entryCount * 28 > plen - 8) {
            throw new Error(`Bloody WebGPU: CREATE_BIND_GROUP entryCount (${entryCount}) exceeds payload (${plen})`);
          }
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
          activePassWidth = 0;
          activePassHeight = 0;
          activePassSwapSlots = [];
          if (!depthOnly) {
            let colorView;
            if (colorTexId === 0) {
              const scTex = ctx.getCurrentTexture();
              colorView = scTex.createView();
              activePassWidth = scTex.width || 0;
              activePassHeight = scTex.height || 0;
              activePassSwapSlots = [0];
            } else {
              const rec = textures.get(colorTexId);
              if (!rec) {
                throw new Error(`Bloody WebGPU: render pass references unknown color texture ${colorTexId}`);
              }
              colorView = createAttachmentView(rec.texture);
              activePassWidth = rec.width || 0;
              activePassHeight = rec.height || 0;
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
            if (activePassWidth === 0) {
              activePassWidth = drec.width || 0;
              activePassHeight = drec.height || 0;
            }
            passDesc.depthStencilAttachment = buildDepthStencilAttachment(
              drec,
              depthLoadOp,
              depthStoreOp,
              depthClearValue,
            );
          }

          activeRenderPass = enc.beginRenderPass(passDesc);
          activeRenderPipe = null;
          activeRenderPipeId = 0;
          activePassCanvasBlit = null;
          pendingRenderBindGroups.clear();
          stats.renderPasses++;
          break;
        }
        case WASM_OP.SET_RENDER_PIPELINE: {
          const pipeId = dv.getUint32(off, true);
          let pipe = renderPipelines.get(pipeId);
          if (!pipe) {
            throw new Error(`Bloody WebGPU: unknown render pipeline ${pipeId}`);
          }
          let pipeKey = pipeId;
          if (activePassSwapSlots.length > 0) {
            const pdesc = renderPipelineDescs.get(pipeId);
            const targets = pdesc?.fragment?.targets;
            if (targets && activePassSwapSlots.some((idx) => targets[idx] && targets[idx].format !== format)) {
              const slotKey = activePassSwapSlots.join(",");
              const variantKey = `${pipeId}:swap:${slotKey}`;
              let variant = renderPipelineSwapVariants.get(variantKey);
              if (!variant) {
                const swapSet = new Set(activePassSwapSlots);
                const swapDesc = {
                  ...pdesc,
                  fragment: {
                    ...pdesc.fragment,
                    targets: targets.map((t, idx) => (swapSet.has(idx) ? { ...t, format } : t)),
                  },
                };
                variant = device.createRenderPipeline(swapDesc);
                renderPipelineSwapVariants.set(variantKey, variant);
              }
              pipe = variant;
              pipeKey = variantKey;
            }
          }
          activeRenderPipe = pipe;
          activeRenderPipeId = pipeKey;
          activeRenderPass.setPipeline(pipe);
          break;
        }
        case WASM_OP.SET_RENDER_BIND_GROUP: {
          const index = dv.getUint32(off, true);
          const bgId = dv.getUint32(off + 4, true);
          pendingRenderBindGroups.set(index, { bgId, spec: bindGroupSpecs.get(bgId) || null });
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
            flushRenderBindGroups();
            activeRenderPass.end();
            activeRenderPass = null;
            activeRenderPipe = null;
            activeRenderPipeId = 0;
            activePassWidth = 0;
            activePassHeight = 0;
            activePassSwapSlots = [];
            pendingRenderBindGroups.clear();
            flushCanvasBlit();
          }
          break;
        }
        case WASM_OP.BEGIN_COMPUTE: {
          const enc = ensureEncoder();
          activeComputePass = enc.beginComputePass();
          activeComputePipe = null;
          activeComputePipeId = 0;
          pendingComputeBindGroups.clear();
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
          break;
        }
        case WASM_OP.SET_COMPUTE_BIND_GROUP: {
          const index = dv.getUint32(off, true);
          const bgId = dv.getUint32(off + 4, true);
          pendingComputeBindGroups.set(index, { bgId, spec: bindGroupSpecs.get(bgId) || null });
          break;
        }
        case WASM_OP.DISPATCH: {
          const x = dv.getUint32(off, true);
          const y = dv.getUint32(off + 4, true);
          const z = dv.getUint32(off + 8, true);
          flushComputeBindGroups();
          activeComputePass.dispatchWorkgroups(x, y, z);
          stats.dispatches++;
          break;
        }
        case WASM_OP.END_COMPUTE: {
          if (activeComputePass) {
            flushComputeBindGroups();
            activeComputePass.end();
            activeComputePass = null;
            activeComputePipe = null;
            activeComputePipeId = 0;
            pendingComputeBindGroups.clear();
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
          const srcMeta = bufferMeta.get(srcId);
          const dstMeta = bufferMeta.get(dstId);
          if (srcMeta?.shadow && dstMeta && (dstMeta.usage & BUF_USAGE_COPY_SRC) === 0 && copyLen > 0) {
            if (!dstMeta.shadow && (dstMeta.usage & BUF_USAGE_COPY_DST) !== 0) {
              dstMeta.shadow = new Uint8Array(dstMeta.alignedSize);
            }
            if (
              dstMeta.shadow &&
              srcOff + copyLen <= srcMeta.shadow.byteLength &&
              dstOff + copyLen <= dstMeta.shadow.byteLength
            ) {
              dstMeta.shadow.set(srcMeta.shadow.subarray(srcOff, srcOff + copyLen), dstOff);
            }
          }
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
          const dimCode = dv.getUint32(off + 16, true);
          const dimension = textureViewDimensionFromCode(dimCode);
          const texFmt = textureFormatFromCode(dv.getUint32(off + 20, true));
          const usage = readU64Le(dv, off + 24);
          const mipLevels = Math.max(1, dv.getUint32(off + 32, true));
          const sampleCount = Math.max(1, dv.getUint32(off + 36, true));
          if (textures.has(id)) {
            const prev = textures.get(id);
            scheduleDestroy(prev.texture);
            if (prev.canvasResolveTexture) scheduleDestroy(prev.canvasResolveTexture);
            invalidateBindGroupsForResource(BG_KIND_TEXTURE, id);
          }
          const tex = device.createTexture({
            size: [w, h, layers],
            format: texFmt,
            usage,
            mipLevelCount: mipLevels,
            sampleCount,
          });
          textures.set(id, {
            texture: tex,
            width: w,
            height: h,
            layers,
            dimension,
            format: texFmt,
            usage,
            mipLevelCount: mipLevels,
            sampleCount,
          });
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
          if (cur + attrCount * 12 + 8 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE_EX attrCount (${attrCount}) exceeds payload (${plen})`);
          }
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
          if (cur + vsLen + 4 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE_EX vsLen (${vsLen}) exceeds payload (${plen})`);
          }
          const vsEntry = textDecoder.decode(u8.subarray(cur, cur + vsLen)); cur += vsLen;
          const fsLen = dv.getUint32(cur, true); cur += 4;
          if (cur + fsLen > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE_EX fsLen (${fsLen}) exceeds payload (${plen})`);
          }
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
            invalidateBindGroupsForPipeline("r", id);
          }
          renderPipelines.set(id, device.createRenderPipeline(desc));
          renderPipelineDescs.set(id, desc);
          deleteSwapVariants(id);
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
          activePassSwapSlots = [];
          activePassCanvasBlit = null;
          if (resolveTexId === 0) {
            const canvasView = ctx.getCurrentTexture().createView();
            if (msaaRec.format !== format) {
              if (!msaaRec.canvasResolveTexture) {
                msaaRec.canvasResolveTexture = device.createTexture({
                  size: [msaaRec.width, msaaRec.height, 1],
                  format: msaaRec.format,
                  usage: TEX_USAGE_RENDER_ATTACHMENT | TEX_USAGE_TEXTURE_BINDING,
                  mipLevelCount: 1,
                  sampleCount: 1,
                });
                msaaRec.canvasResolveBindGroup = null;
              }
              resolveView = createAttachmentView(msaaRec.canvasResolveTexture);
              activePassCanvasBlit = { rec: msaaRec, dstView: canvasView };
            } else {
              resolveView = canvasView;
              activePassSwapSlots = [0];
            }
          } else {
            const resRec = textures.get(resolveTexId);
            if (!resRec) {
              throw new Error(`Bloody WebGPU: MSAA pass references unknown resolve texture ${resolveTexId}`);
            }
            resolveView = createAttachmentView(resRec.texture);
          }
          const enc = ensureEncoder();
          activePassWidth = msaaRec.width || 0;
          activePassHeight = msaaRec.height || 0;
          const passDesc = {
            colorAttachments: [{
              view: createAttachmentView(msaaRec.texture),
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
            passDesc.depthStencilAttachment = buildDepthStencilAttachment(
              drec,
              depthLoadOp,
              depthStoreOp,
              depthClearValue,
            );
          }
          activeRenderPass = enc.beginRenderPass(passDesc);
          activeRenderPipe = null;
          activeRenderPipeId = 0;
          pendingRenderBindGroups.clear();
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
          const maxDataLen = plen - 28;
          if (dataLen > maxDataLen) {
            throw new Error(`Bloody WebGPU: WRITE_TEX_MIP dataLen (${dataLen}) exceeds payload (${maxDataLen})`);
          }
          const rec = textures.get(texId);
          if (rec && dataLen > 0) {
            const block = textureBlockSize(rec.format);
            const copyW = Math.ceil(w / block) * block;
            const copyH = Math.ceil(h / block) * block;
            const rowsPerImage = Math.ceil(copyH / block);
            device.queue.writeTexture(
              { texture: rec.texture, mipLevel, origin: [0, 0, arrayLayer] },
              u8.subarray(off + 28, off + 28 + dataLen),
              { bytesPerRow, rowsPerImage },
              [copyW, copyH, 1],
            );
          }
          break;
        }
        case WASM_OP.CREATE_RENDER_PIPELINE_MRT: {
          const id = dv.getUint32(off, true);
          const shaderId = dv.getUint32(off + 4, true);
          const colorCount = dv.getUint32(off + 8, true);
          let cur = off + 12;
          if (cur + colorCount * 4 + 36 + 8 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE_MRT colorCount (${colorCount}) exceeds payload (${plen})`);
          }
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
          if (cur + attrCount * 12 + 8 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE_MRT attrCount (${attrCount}) exceeds payload (${plen})`);
          }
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
          if (cur + vsLen + 4 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE_MRT vsLen (${vsLen}) exceeds payload (${plen})`);
          }
          const vsEntry = textDecoder.decode(u8.subarray(cur, cur + vsLen)); cur += vsLen;
          const fsLen = dv.getUint32(cur, true); cur += 4;
          if (cur + fsLen > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE_MRT fsLen (${fsLen}) exceeds payload (${plen})`);
          }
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
            invalidateBindGroupsForPipeline("r", id);
          }
          renderPipelines.set(id, device.createRenderPipeline(desc));
          renderPipelineDescs.set(id, desc);
          deleteSwapVariants(id);
          break;
        }
        case WASM_OP.BEGIN_RENDER_PASS_MRT: {
          const count = dv.getUint32(off, true);
          const loadOp = loadOpFromCode(dv.getUint32(off + 4, true));
          const storeOp = storeOpFromCode(dv.getUint32(off + 8, true));
          let cur = off + 12;
          if (cur + count * 20 + 20 > cmdEnd) {
            throw new Error(`Bloody WebGPU: BEGIN_RENDER_PASS_MRT count (${count}) exceeds payload (${plen})`);
          }
          const colorAttachments = [];
          activePassWidth = 0;
          activePassHeight = 0;
          activePassSwapSlots = [];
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
              const scTex = ctx.getCurrentTexture();
              view = scTex.createView();
              activePassSwapSlots.push(i);
              if (activePassWidth === 0) {
                activePassWidth = scTex.width || 0;
                activePassHeight = scTex.height || 0;
              }
            } else {
              const rec = textures.get(texId);
              if (!rec) throw new Error(`Bloody WebGPU: MRT pass references unknown color texture ${texId}`);
              view = createAttachmentView(rec.texture);
              if (activePassWidth === 0) {
                activePassWidth = rec.width || 0;
                activePassHeight = rec.height || 0;
              }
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
            if (activePassWidth === 0) {
              activePassWidth = drec.width || 0;
              activePassHeight = drec.height || 0;
            }
            passDesc.depthStencilAttachment = buildDepthStencilAttachment(
              drec,
              depthLoadOp,
              depthStoreOp,
              depthClearValue,
            );
          }
          activeRenderPass = enc.beginRenderPass(passDesc);
          activeRenderPipe = null;
          activeRenderPipeId = 0;
          activePassCanvasBlit = null;
          pendingRenderBindGroups.clear();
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
          if (qs && typeof qs.destroy === "function") scheduleDestroy(qs);
          querySets.delete(id);
          break;
        }
        default:
          throw new Error(`Bloody WebGPU: unknown opcode ${op}`);
      }

      off += plen;
    }

    flushPendingDestroys();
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
      bufferMeta.clear();
      for (const t of textures.values()) {
        t.texture.destroy();
        if (t.canvasResolveTexture) t.canvasResolveTexture.destroy();
      }
      textures.clear();
      shaders.clear();
      renderPipelines.clear();
      renderPipelineDescs.clear();
      renderPipelineSwapVariants.clear();
      computePipelines.clear();
      bindGroupSpecs.clear();
      canvasBlitPipeline = null;
      if (unalignedMerge) {
        unalignedMerge.wordBuf.destroy();
        unalignedMerge.paramsBuf.destroy();
        unalignedMerge = null;
      }
    },
  };
}
