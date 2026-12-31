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
  WRITE_TEX_MIP: 43,
  CREATE_TIMESTAMP_QUERY_SET: 46,
  WRITE_TIMESTAMP: 47,
  RESOLVE_TIMESTAMPS: 48,
  DESTROY_TIMESTAMP_QUERY_SET: 49,
  CREATE_BIND_GROUP_LAYOUT: 51,
  DESTROY_BIND_GROUP_LAYOUT: 52,
  COPY_TEX_TO_TEX: 53,
});

const WASM_OP_MIN_PAYLOAD = Object.freeze({
  [WASM_OP.WRITE_BUF]: 12,
  [WASM_OP.DRAW]: 16,
  [WASM_OP.DRAW_INDEXED]: 20,
  [WASM_OP.SUBMIT]: 8,
  [WASM_OP.SET_SCISSOR]: 16,
  [WASM_OP.WRITE_TEX]: 12,
  [WASM_OP.CREATE_BUFFER]: 20,
  [WASM_OP.DESTROY_BUFFER]: 4,
  [WASM_OP.CREATE_TEXTURE_FULL]: 32,
  [WASM_OP.DESTROY_TEXTURE]: 4,
  [WASM_OP.COMPILE_SHADER]: 12,
  [WASM_OP.DESTROY_SHADER]: 4,
  [WASM_OP.CREATE_RENDER_PIPELINE]: 72,
  [WASM_OP.DESTROY_RENDER_PIPELINE]: 4,
  [WASM_OP.CREATE_COMPUTE_PIPELINE]: 16,
  [WASM_OP.DESTROY_COMPUTE_PIPELINE]: 4,
  [WASM_OP.CREATE_BIND_GROUP]: 12,
  [WASM_OP.DESTROY_BIND_GROUP]: 4,
  [WASM_OP.BEGIN_RENDER_PASS_FULL]: 28,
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
  [WASM_OP.WRITE_TEX_MIP]: 28,
  [WASM_OP.CREATE_TIMESTAMP_QUERY_SET]: 8,
  [WASM_OP.WRITE_TIMESTAMP]: 8,
  [WASM_OP.RESOLVE_TIMESTAMPS]: 24,
  [WASM_OP.DESTROY_TIMESTAMP_QUERY_SET]: 4,
  [WASM_OP.CREATE_BIND_GROUP_LAYOUT]: 8,
  [WASM_OP.DESTROY_BIND_GROUP_LAYOUT]: 4,
  [WASM_OP.COPY_TEX_TO_TEX]: 16,
});

const SHADER_STAGE_VERTEX = 0x1;
const SHADER_STAGE_FRAGMENT = 0x2;
const SHADER_STAGE_COMPUTE = 0x4;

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

const TEX_USAGE_COPY_SRC = 0x0001;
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

function buildDepthStencilAttachment(drec, depthLoadOp, depthStoreOp, depthClearValue, depthReadOnly) {
  if (depthReadOnly) {
    const att = {
      view: createAttachmentView(drec.texture),
      depthReadOnly: true,
    };
    if (drec.format && drec.format.includes("stencil")) {
      att.stencilReadOnly = true;
    }
    return att;
  }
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

function textureSampleTypeFromCode(code) {
  switch (code) {
    case 1: return "unfilterable-float";
    case 2: return "depth";
    case 3: return "sint";
    case 4: return "uint";
    default: return "float";
  }
}

function samplerBindingTypeFromCode(code) {
  switch (code) {
    case 1: return "non-filtering";
    case 2: return "comparison";
    default: return "filtering";
  }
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

function normalizeWebGpuUncapturedError(event) {
  const gpuErr = event && event.error !== undefined ? event.error : null;
  if (gpuErr instanceof Error) return gpuErr;
  if (gpuErr && typeof gpuErr === "object" && typeof gpuErr.message === "string") {
    return gpuErr;
  }
  if (typeof gpuErr === "string" && gpuErr.length > 0) {
    return new Error(`Bloody WebGPU: uncaptured error: ${gpuErr}`);
  }
  return new Error("Bloody WebGPU: uncaptured error");
}

function formatWebGpuDeviceLostError(info) {
  const reason = info && typeof info.reason === "string" && info.reason ? info.reason : "unknown";
  const message = info && typeof info.message === "string" ? info.message.trim() : "";
  const detail = message ? `${reason}: ${message}` : reason;
  const err = new Error(`Bloody WebGPU: device lost (${detail})`);
  err.reason = reason;
  return err;
}

/**
 * Attaches `uncapturederror` and `device.lost` handlers to a WebGPU device.
 * Tolerates minimal mock devices that omit `addEventListener`, `removeEventListener`, or `lost`.
 * Returns a cleanup function that detaches listeners and ignores late callbacks.
 */
export function attachWebGpuDeviceErrorHandlers(
  device,
  { onUncapturedError = null, onDeviceLost = null } = {},
) {
  let active = true;
  const cleanups = [];

  if (device && typeof device.addEventListener === "function" && typeof onUncapturedError === "function") {
    const handleUncaptured = (event) => {
      if (!active) return;
      onUncapturedError(normalizeWebGpuUncapturedError(event), event);
    };
    device.addEventListener("uncapturederror", handleUncaptured);
    if (typeof device.removeEventListener === "function") {
      cleanups.push(() => device.removeEventListener("uncapturederror", handleUncaptured));
    }
  }

  if (device && device.lost && typeof device.lost.then === "function" && typeof onDeviceLost === "function") {
    device.lost.then(
      (info) => {
        if (!active) return;
        onDeviceLost(formatWebGpuDeviceLostError(info), info);
      },
      (err) => {
        if (!active) return;
        const wrapped = err instanceof Error ? err : new Error(`Bloody WebGPU: device lost (${String(err)})`);
        onDeviceLost(wrapped, null);
      },
    );
  }

  return () => {
    if (!active) return;
    active = false;
    for (const fn of cleanups.splice(0)) fn();
  };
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

export function createBloodyWebGpuExecutor(device, ctx, format = "bgra8unorm", options = {}) {
  const onFenceCompleted = typeof options?.onFenceCompleted === "function" ? options.onFenceCompleted : null;
  const canvasUsage = typeof options?.canvasUsage === "number" ? options.canvasUsage : null;
  const buffers = new Map();
  const bufferMeta = new Map();
  const textures = new Map();
  const shaders = new Map();
  const bindGroupLayouts = new Map();
  const renderPipelines = new Map();
  const renderPipelineDescs = new Map();
  const renderPipelineSwapVariants = new Map();
  const computePipelines = new Map();
  const bindGroups = new Map();
  const querySets = new Map();

  const samplers = new Map();

  function getSamplerByMode(mode) {
    let s = samplers.get(mode);
    if (s) return s;
    if (mode === 0) {
      s = device.createSampler({ magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" });
    } else if (mode === 1) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat", maxAnisotropy: 8 });
    } else if (mode === 2) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", maxAnisotropy: 8 });
    } else if (mode === 3) {
      s = device.createSampler({ magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    } else if (mode === 4) {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", compare: "less-equal" });
    } else {
      s = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", maxAnisotropy: 8 });
    }
    samplers.set(mode, s);
    return s;
  }

  function buildPipelineLayout(bglIds, pipeKind, pipeId) {
    const layouts = [];
    for (let i = 0; i < bglIds.length; i++) {
      const bgl = bindGroupLayouts.get(bglIds[i]);
      if (!bgl) {
        throw new Error(`Bloody WebGPU: ${pipeKind} pipeline ${pipeId} group ${i} references unknown or destroyed bind group layout ${bglIds[i]}`);
      }
      layouts.push(bgl);
    }
    return device.createPipelineLayout({ bindGroupLayouts: layouts });
  }

  const stats = {
    frames: 0,
    submits: 0,
    renderPasses: 0,
    computePasses: 0,
    draws: 0,
    dispatches: 0,
    bufferCopies: 0,
    textureCopies: 0,
    lastSubmittedFenceId: 0,
    lastCompletedFenceId: 0,
  };

  function deleteSwapVariants(pipeId) {
    const prefix = `${pipeId}:`;
    for (const key of Array.from(renderPipelineSwapVariants.keys())) {
      if (key.startsWith(prefix)) renderPipelineSwapVariants.delete(key);
    }
  }

  let canvasBlit = null;
  function ensureCanvasBlit() {
    if (canvasBlit) return canvasBlit;
    const bgl = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: SHADER_STAGE_FRAGMENT, texture: { sampleType: "float", viewDimension: "2d", multisampled: false } }],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    const module = device.createShaderModule({ code: CANVAS_BLIT_WGSL });
    const pipeline = device.createRenderPipeline({
      layout,
      vertex: { module, entryPoint: "vs", buffers: [] },
      fragment: { module, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
    });
    canvasBlit = { pipeline, bgl };
    return canvasBlit;
  }

  let unalignedMerge = null;
  function ensureUnalignedMerge() {
    if (unalignedMerge) return unalignedMerge;
    const bgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: "uniform" } },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    const module = device.createShaderModule({ code: UNALIGNED_MERGE_WGSL });
    const pipeline = device.createComputePipeline({
      layout,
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
      layout: bgl,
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
    let activePassWidth = 0;
    let activePassHeight = 0;
    let activePassSwapSlots = [];
    let activePassCanvasBlit = null;
    let activeComputePass = null;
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

    function flushCanvasBlit() {
      if (!activePassCanvasBlit) return;
      const blit = activePassCanvasBlit;
      activePassCanvasBlit = null;
      const enc = ensureEncoder();
      const { pipeline, bgl } = ensureCanvasBlit();
      if (!blit.rec.canvasResolveBindGroup) {
        blit.rec.canvasResolveBindGroup = device.createBindGroup({
          layout: bgl,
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
      pass.setPipeline(pipeline);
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
          activeRenderPass.drawIndexed(indices, instances, firstIndex, baseVertex, firstInstance);
          stats.draws++;
          break;
        }
        case WASM_OP.SUBMIT: {
          const fenceId = readU64Le(dv, off);
          if (activeRenderPass) {
            activeRenderPass.end();
            activeRenderPass = null;
            activePassWidth = 0;
            activePassHeight = 0;
            activePassSwapSlots = [];
            flushCanvasBlit();
          }
          if (activeComputePass) {
            activeComputePass.end();
            activeComputePass = null;
          }
          if (encoder) {
            device.queue.submit([encoder.finish()]);
            encoder = null;
            stats.submits++;
            flushPendingDestroys();
          }
          if (fenceId > 0) {
            if (fenceId > stats.lastSubmittedFenceId) {
              stats.lastSubmittedFenceId = fenceId;
            }
            if (typeof device.queue.onSubmittedWorkDone === "function") {
              const submittedFenceId = fenceId;
              Promise.resolve(device.queue.onSubmittedWorkDone()).then(
                () => {
                  if (submittedFenceId > stats.lastCompletedFenceId) {
                    stats.lastCompletedFenceId = submittedFenceId;
                    if (onFenceCompleted) onFenceCompleted(submittedFenceId);
                  }
                },
                () => {},
              );
            }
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
        case WASM_OP.CREATE_BIND_GROUP_LAYOUT: {
          const id = dv.getUint32(off, true);
          const entryCount = dv.getUint32(off + 4, true);
          if (entryCount * 24 > plen - 8) {
            throw new Error(`Bloody WebGPU: CREATE_BIND_GROUP_LAYOUT entryCount (${entryCount}) exceeds payload (${plen})`);
          }
          const entries = [];
          let cur = off + 8;
          for (let i = 0; i < entryCount; i++) {
            const binding = dv.getUint32(cur, true);
            const visBits = dv.getUint32(cur + 4, true);
            const kind = dv.getUint32(cur + 8, true);
            const p0 = dv.getUint32(cur + 12, true);
            const p1 = dv.getUint32(cur + 16, true);
            const p2 = dv.getUint32(cur + 20, true);
            cur += 24;
            let visibility = 0;
            if (visBits & 1) visibility |= SHADER_STAGE_VERTEX;
            if (visBits & 2) visibility |= SHADER_STAGE_FRAGMENT;
            if (visBits & 4) visibility |= SHADER_STAGE_COMPUTE;
            const entry = { binding, visibility };
            if (kind === 0) {
              entry.buffer = { type: "uniform" };
            } else if (kind === 1) {
              entry.buffer = { type: "read-only-storage" };
            } else if (kind === 2) {
              entry.buffer = { type: "storage" };
            } else if (kind === 3) {
              entry.texture = {
                sampleType: textureSampleTypeFromCode(p0),
                viewDimension: textureViewDimensionFromCode(p1),
                multisampled: p2 !== 0,
              };
            } else if (kind === 4) {
              entry.sampler = { type: samplerBindingTypeFromCode(p0) };
            } else {
              throw new Error(`Bloody WebGPU: CREATE_BIND_GROUP_LAYOUT unknown kind ${kind}`);
            }
            entries.push(entry);
          }
          const bgl = device.createBindGroupLayout({ entries });
          bindGroupLayouts.set(id, bgl);
          break;
        }
        case WASM_OP.DESTROY_BIND_GROUP_LAYOUT: {
          const id = dv.getUint32(off, true);
          bindGroupLayouts.delete(id);
          break;
        }
        case WASM_OP.CREATE_RENDER_PIPELINE: {
          const id = dv.getUint32(off, true);
          const shaderId = dv.getUint32(off + 4, true);
          const colorCount = dv.getUint32(off + 8, true);
          const hasDepth = dv.getUint32(off + 12, true) !== 0;
          const depthFmt = textureFormatFromCode(dv.getUint32(off + 16, true));
          const depthWrite = dv.getUint32(off + 20, true) !== 0;
          const depthCompare = compareFunctionFromCode(dv.getUint32(off + 24, true));
          const depthBiasConstant = dv.getInt32(off + 28, true);
          const depthBiasSlopeScale = dv.getFloat32(off + 32, true);
          const depthBiasClamp = dv.getFloat32(off + 36, true);
          const topoCode = dv.getUint32(off + 40, true);
          const _polyCode = dv.getUint32(off + 44, true);
          const cullCode = dv.getUint32(off + 48, true);
          const sampleCount = Math.max(1, dv.getUint32(off + 52, true));
          const vbufCount = dv.getUint32(off + 56, true);
          const bglCount = dv.getUint32(off + 60, true);

          const shader = shaders.get(shaderId);
          if (!shader) {
            throw new Error(`Bloody WebGPU: render pipeline ${id} references unknown shader ${shaderId}`);
          }

          let cur = off + 64;
          if (cur + colorCount * 8 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE colorCount (${colorCount}) exceeds payload (${plen})`);
          }
          const targets = [];
          for (let i = 0; i < colorCount; i++) {
            const fmt = textureFormatFromCode(dv.getUint32(cur, true));
            const blendCode = dv.getUint32(cur + 4, true);
            targets.push({ format: fmt, blend: blendStateFromCode(blendCode) });
            cur += 8;
          }

          const vertexBuffers = [];
          for (let vi = 0; vi < vbufCount; vi++) {
            if (cur + 12 > cmdEnd) {
              throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE vbufCount (${vbufCount}) exceeds payload (${plen})`);
            }
            const arrayStride = dv.getUint32(cur, true);
            const stepModeCode = dv.getUint32(cur + 4, true);
            const attrCount = dv.getUint32(cur + 8, true);
            cur += 12;
            if (cur + attrCount * 12 > cmdEnd) {
              throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE attrCount (${attrCount}) exceeds payload (${plen})`);
            }
            const attributes = [];
            for (let ai = 0; ai < attrCount; ai++) {
              const shaderLocation = dv.getUint32(cur, true);
              const attrOffset = dv.getUint32(cur + 4, true);
              const attrFormat = vertexFormatFromCode(dv.getUint32(cur + 8, true));
              attributes.push({ shaderLocation, offset: attrOffset, format: attrFormat });
              cur += 12;
            }
            vertexBuffers.push({
              arrayStride,
              stepMode: stepModeCode === 1 ? "instance" : "vertex",
              attributes,
            });
          }

          if (cur + bglCount * 4 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE bglCount (${bglCount}) exceeds payload (${plen})`);
          }
          const bglIds = [];
          for (let li = 0; li < bglCount; li++) {
            bglIds.push(dv.getUint32(cur, true));
            cur += 4;
          }

          if (cur + 4 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_RENDER_PIPELINE vsLen exceeds payload (${plen})`);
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

          if (targets.length > 0 && fsEntry.length === 0) {
            throw new Error(`Bloody WebGPU: render pipeline ${id} has ${targets.length} color targets but empty fragment entry point`);
          }

          const pipelineLayout = buildPipelineLayout(bglIds, "render", id);
          const cullMode = cullCode === 1 ? "back" : cullCode === 2 ? "front" : "none";
          const topology = topoCode === 1 ? "line-list" : "triangle-list";
          const pipeDesc = {
            layout: pipelineLayout,
            vertex: { module: shader, entryPoint: vsEntry, buffers: vertexBuffers },
            primitive: { topology, frontFace: "ccw", cullMode },
            multisample: { count: sampleCount },
          };

          if (fsEntry.length > 0) {
            pipeDesc.fragment = {
              module: shader,
              entryPoint: fsEntry,
              targets,
            };
          }

          if (hasDepth) {
            pipeDesc.depthStencil = {
              format: depthFmt,
              depthWriteEnabled: depthWrite,
              depthCompare,
              depthBias: depthBiasConstant,
              depthBiasSlopeScale,
              depthBiasClamp,
            };
          }

          const pipe = device.createRenderPipeline(pipeDesc);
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
          break;
        }
        case WASM_OP.CREATE_COMPUTE_PIPELINE: {
          const id = dv.getUint32(off, true);
          const shaderId = dv.getUint32(off + 4, true);
          const bglCount = dv.getUint32(off + 8, true);
          let cur = off + 12;
          if (cur + bglCount * 4 + 4 > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_COMPUTE_PIPELINE bglCount (${bglCount}) exceeds payload (${plen})`);
          }
          const bglIds = [];
          for (let li = 0; li < bglCount; li++) {
            bglIds.push(dv.getUint32(cur, true));
            cur += 4;
          }
          const entryLen = dv.getUint32(cur, true);
          cur += 4;
          if (cur + entryLen > cmdEnd) {
            throw new Error(`Bloody WebGPU: CREATE_COMPUTE_PIPELINE entryLen (${entryLen}) exceeds payload (${plen})`);
          }
          const entryPoint = textDecoder.decode(u8.subarray(cur, cur + entryLen));
          const shader = shaders.get(shaderId);
          if (!shader) {
            throw new Error(`Bloody WebGPU: compute pipeline ${id} references unknown shader ${shaderId}`);
          }
          const pipelineLayout = buildPipelineLayout(bglIds, "compute", id);
          const pipe = device.createComputePipeline({
            layout: pipelineLayout,
            compute: { module: shader, entryPoint },
          });
          computePipelines.set(id, pipe);
          break;
        }
        case WASM_OP.DESTROY_COMPUTE_PIPELINE: {
          const id = dv.getUint32(off, true);
          computePipelines.delete(id);
          break;
        }
        case WASM_OP.CREATE_BIND_GROUP: {
          const id = dv.getUint32(off, true);
          const layoutId = dv.getUint32(off + 4, true);
          const entryCount = dv.getUint32(off + 8, true);
          if (entryCount * 28 > plen - 12) {
            throw new Error(`Bloody WebGPU: CREATE_BIND_GROUP entryCount (${entryCount}) exceeds payload (${plen})`);
          }
          const layout = bindGroupLayouts.get(layoutId);
          if (!layout) {
            throw new Error(`Bloody WebGPU: bind group ${id} references unknown or destroyed bind group layout ${layoutId}`);
          }
          const entries = [];
          let cur = off + 12;
          for (let i = 0; i < entryCount; i++) {
            const binding = dv.getUint32(cur, true);
            const kind = dv.getUint32(cur + 4, true);
            const handle = dv.getUint32(cur + 8, true);
            const offset = readU64Le(dv, cur + 12);
            const size = readU64Le(dv, cur + 20);
            cur += 28;
            if (kind === BG_KIND_BUFFER) {
              const buf = buffers.get(handle);
              if (!buf) {
                throw new Error(`Bloody WebGPU: bind group ${id} binding ${binding} references unknown buffer ${handle}`);
              }
              const resource = size > 0
                ? { buffer: buf, offset, size }
                : { buffer: buf, offset };
              entries.push({ binding, resource });
            } else if (kind === BG_KIND_TEXTURE) {
              const texRec = textures.get(handle);
              if (!texRec) {
                throw new Error(`Bloody WebGPU: bind group ${id} binding ${binding} references unknown or destroyed texture ${handle}`);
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
              entries.push({ binding, resource: view });
            } else if (kind === BG_KIND_SAMPLER) {
              entries.push({ binding, resource: getSamplerByMode(handle) });
            } else {
              throw new Error(`Bloody WebGPU: bind group ${id} unknown entry kind ${kind}`);
            }
          }
          const bg = device.createBindGroup({ layout, entries });
          bindGroups.set(id, bg);
          break;
        }
        case WASM_OP.DESTROY_BIND_GROUP: {
          const id = dv.getUint32(off, true);
          bindGroups.delete(id);
          break;
        }
        case WASM_OP.BEGIN_RENDER_PASS_FULL: {
          const count = dv.getUint32(off, true);
          let cur = off + 4;
          if (cur + count * 36 + 24 > cmdEnd) {
            throw new Error(`Bloody WebGPU: BEGIN_RENDER_PASS_FULL count (${count}) exceeds payload (${plen})`);
          }
          const colorAttachments = [];
          activePassWidth = 0;
          activePassHeight = 0;
          activePassSwapSlots = [];
          activePassCanvasBlit = null;

          for (let i = 0; i < count; i++) {
            const targetTexId = dv.getUint32(cur, true);
            const hasResolve = dv.getUint32(cur + 4, true) !== 0;
            const resolveTexId = dv.getUint32(cur + 8, true);
            const loadOp = loadOpFromCode(dv.getUint32(cur + 12, true));
            const storeOp = storeOpFromCode(dv.getUint32(cur + 16, true));
            const clearValue = {
              r: dv.getFloat32(cur + 20, true),
              g: dv.getFloat32(cur + 24, true),
              b: dv.getFloat32(cur + 28, true),
              a: dv.getFloat32(cur + 32, true),
            };
            cur += 36;

            if (hasResolve) {
              const msaaRec = textures.get(targetTexId);
              if (!msaaRec) {
                throw new Error(`Bloody WebGPU: MSAA render pass references unknown color texture ${targetTexId}`);
              }
              let resolveView;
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
                  activePassSwapSlots.push(i);
                }
              } else {
                const resRec = textures.get(resolveTexId);
                if (!resRec) {
                  throw new Error(`Bloody WebGPU: MSAA render pass references unknown resolve texture ${resolveTexId}`);
                }
                resolveView = createAttachmentView(resRec.texture);
              }
              if (activePassWidth === 0) {
                activePassWidth = msaaRec.width || 0;
                activePassHeight = msaaRec.height || 0;
              }
              colorAttachments.push({
                view: createAttachmentView(msaaRec.texture),
                resolveTarget: resolveView,
                loadOp,
                storeOp,
                clearValue,
              });
            } else {
              let view;
              if (targetTexId === 0) {
                const scTex = ctx.getCurrentTexture();
                view = scTex.createView();
                activePassSwapSlots.push(i);
                if (activePassWidth === 0) {
                  activePassWidth = scTex.width || 0;
                  activePassHeight = scTex.height || 0;
                }
              } else {
                const rec = textures.get(targetTexId);
                if (!rec) {
                  throw new Error(`Bloody WebGPU: render pass references unknown color texture ${targetTexId}`);
                }
                view = createAttachmentView(rec.texture);
                if (activePassWidth === 0) {
                  activePassWidth = rec.width || 0;
                  activePassHeight = rec.height || 0;
                }
              }
              colorAttachments.push({ view, loadOp, storeOp, clearValue });
            }
          }

          const hasDepth = dv.getUint32(cur, true) !== 0;
          const depthTexId = dv.getUint32(cur + 4, true);
          const depthLoadOp = loadOpFromCode(dv.getUint32(cur + 8, true));
          const depthStoreOp = storeOpFromCode(dv.getUint32(cur + 12, true));
          const depthClearValue = dv.getFloat32(cur + 16, true);
          const depthReadOnly = dv.getUint32(cur + 20, true) !== 0;

          const enc = ensureEncoder();
          const passDesc = { colorAttachments };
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
              depthReadOnly,
            );
          }

          activeRenderPass = enc.beginRenderPass(passDesc);
          stats.renderPasses++;
          break;
        }
        case WASM_OP.SET_RENDER_PIPELINE: {
          const pipeId = dv.getUint32(off, true);
          let pipe = renderPipelines.get(pipeId);
          if (!pipe) {
            throw new Error(`Bloody WebGPU: unknown render pipeline ${pipeId}`);
          }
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
            }
          }
          activeRenderPass.setPipeline(pipe);
          break;
        }
        case WASM_OP.SET_RENDER_BIND_GROUP: {
          const index = dv.getUint32(off, true);
          const bgId = dv.getUint32(off + 4, true);
          const bg = bindGroups.get(bgId);
          if (!bg) {
            throw new Error(`Bloody WebGPU: SET_RENDER_BIND_GROUP references unknown bind group ${bgId}`);
          }
          activeRenderPass.setBindGroup(index, bg);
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
            activePassWidth = 0;
            activePassHeight = 0;
            activePassSwapSlots = [];
            flushCanvasBlit();
          }
          break;
        }
        case WASM_OP.BEGIN_COMPUTE: {
          const enc = ensureEncoder();
          activeComputePass = enc.beginComputePass();
          stats.computePasses++;
          break;
        }
        case WASM_OP.SET_COMPUTE_PIPELINE: {
          const pipeId = dv.getUint32(off, true);
          const pipe = computePipelines.get(pipeId);
          if (!pipe) {
            throw new Error(`Bloody WebGPU: unknown compute pipeline ${pipeId}`);
          }
          activeComputePass.setPipeline(pipe);
          break;
        }
        case WASM_OP.SET_COMPUTE_BIND_GROUP: {
          const index = dv.getUint32(off, true);
          const bgId = dv.getUint32(off + 4, true);
          const bg = bindGroups.get(bgId);
          if (!bg) {
            throw new Error(`Bloody WebGPU: SET_COMPUTE_BIND_GROUP references unknown bind group ${bgId}`);
          }
          activeComputePass.setBindGroup(index, bg);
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
          }
          break;
        }
        case WASM_OP.COPY_TEX_TO_TEX: {
          const srcId = dv.getUint32(off, true);
          const dstId = dv.getUint32(off + 4, true);
          const width = dv.getUint32(off + 8, true);
          const height = dv.getUint32(off + 12, true);
          const srcRec = srcId === 0 ? null : textures.get(srcId);
          const dstRec = dstId === 0 ? null : textures.get(dstId);
          const srcTex = srcId === 0 ? ctx.getCurrentTexture() : srcRec?.texture;
          const dstTex = dstId === 0 ? ctx.getCurrentTexture() : dstRec?.texture;
          if (!srcTex || !dstTex) {
            throw new Error(`Bloody WebGPU: COPY_TEX_TO_TEX references unknown or destroyed texture (src=${srcId}, dst=${dstId})`);
          }
          if (width === 0 || height === 0) {
            throw new Error(`Bloody WebGPU: COPY_TEX_TO_TEX invalid extent (${width}x${height})`);
          }
          const srcUsage = srcId === 0
            ? (typeof srcTex.usage === "number" ? srcTex.usage : canvasUsage)
            : srcRec?.usage;
          const dstUsage = dstId === 0
            ? (typeof dstTex.usage === "number" ? dstTex.usage : canvasUsage)
            : dstRec?.usage;
          if (typeof srcUsage === "number" && (srcUsage & TEX_USAGE_COPY_SRC) === 0) {
            throw new Error(`Bloody WebGPU: COPY_TEX_TO_TEX source texture ${srcId} lacks COPY_SRC usage`);
          }
          if (typeof dstUsage === "number" && (dstUsage & TEX_USAGE_COPY_DST) === 0) {
            throw new Error(`Bloody WebGPU: COPY_TEX_TO_TEX destination texture ${dstId} lacks COPY_DST usage`);
          }
          const enc = ensureEncoder();
          enc.copyTextureToTexture(
            { texture: srcTex, mipLevel: 0 },
            { texture: dstTex, mipLevel: 0 },
            [width, height, 1],
          );
          stats.textureCopies++;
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
      bindGroupLayouts,
      renderPipelines,
      computePipelines,
      bindGroups,
      querySets,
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
      for (const qs of querySets.values()) {
        if (qs && typeof qs.destroy === "function") qs.destroy();
      }
      querySets.clear();
      shaders.clear();
      bindGroupLayouts.clear();
      renderPipelines.clear();
      renderPipelineDescs.clear();
      renderPipelineSwapVariants.clear();
      computePipelines.clear();
      bindGroups.clear();
      canvasBlit = null;
      if (unalignedMerge) {
        unalignedMerge.wordBuf.destroy();
        unalignedMerge.paramsBuf.destroy();
        unalignedMerge = null;
      }
    },
  };
}
