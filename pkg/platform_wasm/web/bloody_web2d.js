const OP_CLEAR = 1;
const OP_WRITE_BUF = 2;
const OP_DRAW = 3;
const OP_DRAW_INDEXED = 4;
const OP_SUBMIT = 5;
const OP_SET_BLEND = 6;
const OP_SET_SCISSOR = 8;
const OP_DEFINE_TEX = 9;
const OP_WRITE_TEX = 10;
const OP_BEGIN_RT = 11;
const OP_END_RT = 12;
const OP_SET_TEX_SAMPLER = 50;

const OP_MIN_PAYLOAD = Object.freeze({
  [OP_CLEAR]: 16,
  [OP_WRITE_BUF]: 12,
  [OP_DRAW]: 16,
  [OP_DRAW_INDEXED]: 20,
  [OP_SUBMIT]: 0,
  [OP_SET_BLEND]: 4,
  [OP_SET_SCISSOR]: 16,
  [OP_DEFINE_TEX]: 12,
  [OP_WRITE_TEX]: 12,
  [OP_BEGIN_RT]: 28,
  [OP_END_RT]: 0,
  [OP_SET_TEX_SAMPLER]: 8,
});

const MAX_STAGE_BYTES = 256 * 1024 * 1024;

export const SAMPLER_NEAREST_REPEAT = 0;
export const SAMPLER_LINEAR_REPEAT = 1;
export const SAMPLER_LINEAR_CLAMP = 2;
export const SAMPLER_NEAREST_CLAMP = 3;

export const BLEND_OPAQUE = 0;
export const BLEND_ALPHA = 1;
export const BLEND_ADDITIVE = 2;
export const BLEND_PREMULTIPLIED = 3;
export const BLEND_MULTIPLY = 4;
export const BLEND_CODES = Object.freeze([BLEND_OPAQUE, BLEND_ALPHA, BLEND_ADDITIVE, BLEND_PREMULTIPLIED, BLEND_MULTIPLY]);

export const VERT_STRIDE = 68;
export const VERT_ATTRIBUTES = Object.freeze([
  Object.freeze({ shaderLocation: 0, offset: 0, format: "float32x2" }),
  Object.freeze({ shaderLocation: 1, offset: 8, format: "float32x2" }),
  Object.freeze({ shaderLocation: 2, offset: 16, format: "float32x4" }),
  Object.freeze({ shaderLocation: 3, offset: 32, format: "float32x4" }),
  Object.freeze({ shaderLocation: 4, offset: 48, format: "float32x4" }),
  Object.freeze({ shaderLocation: 5, offset: 64, format: "float32" }),
]);
const VERT_FORMAT_FLOATS = { "float32": 1, "float32x2": 2, "float32x4": 4 };

function makeBlend(colorSrc, colorDst, alphaDst) {
  return {
    color: { srcFactor: colorSrc, dstFactor: colorDst, operation: "add" },
    alpha: { srcFactor: "one", dstFactor: alphaDst, operation: "add" },
  };
}

/// GPUBlendState for a blend code, matching bgn_blend_state in gpu_native_shim.c.
/// Returns undefined for BLEND_OPAQUE, which writes without blending.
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

/// Same modes for shaders that already output premultiplied alpha in every mode, as this file's do.
export function premultipliedOutputBlendState(code) {
  const blend = blendStateFromCode(code);
  if (blend && blend.color.srcFactor === "src-alpha") blend.color.srcFactor = "one";
  return blend;
}

/// Applies a GPUBlendState to a WebGL2 context. `undefined` disables blending.
export function applyGlBlendState(gl, blend) {
  if (!blend) {
    gl.disable(gl.BLEND);
    return;
  }
  const factors = {
    "one": gl.ONE,
    "dst": gl.DST_COLOR,
    "src-alpha": gl.SRC_ALPHA,
    "one-minus-src-alpha": gl.ONE_MINUS_SRC_ALPHA,
  };
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(
    factors[blend.color.srcFactor],
    factors[blend.color.dstFactor],
    factors[blend.alpha.srcFactor],
    factors[blend.alpha.dstFactor],
  );
}

export function bindGlQuadAttributes(gl) {
  for (const a of VERT_ATTRIBUTES) {
    gl.enableVertexAttribArray(a.shaderLocation);
    gl.vertexAttribPointer(a.shaderLocation, VERT_FORMAT_FLOATS[a.format], gl.FLOAT, false, VERT_STRIDE, a.offset);
  }
}

export function quadFragmentEntry(code) {
  if (code === BLEND_PREMULTIPLIED) return "fs_2d_premultiplied";
  return code === BLEND_MULTIPLY || code === BLEND_OPAQUE ? "fs_2d_premultiply" : "fs_2d";
}

export function createProceduralTextures() {
  const textures = new Map();

  {
    const data = new Uint8Array(16).fill(255);
    textures.set(0, { width: 2, height: 2, data });
  }

  {
    const size = 64, cell = 8;
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const on = ((x / cell) | 0) % 2 === ((y / cell) | 0) % 2;
        const v = on ? 200 : 60;
        const o = (y * size + x) * 4;
        data[o] = v; data[o + 1] = v; data[o + 2] = v; data[o + 3] = 255;
      }
    }
    textures.set(1, { width: size, height: size, data });
  }

  {
    const size = 64;
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x + 0.5) / size * 2 - 1;
        const dy = (y + 0.5) / size * 2 - 1;
        const r = Math.min(1, Math.hypot(dx, dy));
        const a = 0.875 * Math.pow(Math.max(0, 1 - r), 2.1);
        const o = (y * size + x) * 4;
        data[o] = 255; data[o + 1] = 255; data[o + 2] = 255;
        data[o + 3] = Math.round(a * 255);
      }
    }
    textures.set(5, { width: size, height: size, data });
  }

  return textures;
}

export const QUAD2D_WGSL = `
@group(0) @binding(0) var sprite_tex: texture_2d<f32>;
@group(0) @binding(1) var sprite_samp: sampler;

struct VsIn {
	@location(0) pos: vec2<f32>,
	@location(1) uv: vec2<f32>,
	@location(2) color: vec4<f32>,
	// x = shape, y = shape_param, z = aspect (width / height), w = grad_mode
	@location(3) shape_flags: vec4<f32>,
	@location(4) color2: vec4<f32>,
	@location(5) grad_angle: f32,
}
struct VsOut {
	@builtin(position) clip: vec4<f32>,
	@location(0) uv: vec2<f32>,
	@location(1) color: vec4<f32>,
	@location(2) color2: vec4<f32>,
	@location(3) shape_flags: vec4<f32>,
	@location(4) grad_angle: f32,
}
@vertex
fn vs_2d(v: VsIn) -> VsOut {
	var out: VsOut;
	out.clip = vec4<f32>(v.pos, 0.0, 1.0);
	out.uv = v.uv;
	out.color = v.color;
	out.color2 = v.color2;
	out.shape_flags = v.shape_flags;
	out.grad_angle = v.grad_angle;
	return out;
}

// Half extents of the quad in units of its shorter side.
fn quad_extent(aspect: f32) -> vec2<f32> {
	return vec2<f32>(max(aspect, 1.0), max(1.0 / aspect, 1.0)) * 0.5;
}
// Rounded rectangle SDF, anti-aliased over one screen pixel.
fn rounded_rect_mask(in: VsOut) -> f32 {
	let ext = quad_extent(in.shape_flags.z);
	let radius = clamp(in.shape_flags.y, 0.0, 0.5);
	let q = abs((in.uv - vec2<f32>(0.5, 0.5)) * 2.0 * ext) - ext + vec2<f32>(radius, radius);
	let d = length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - radius;
	let aa = max(length(vec2<f32>(dpdx(d), dpdy(d))), 0.00001);
	return clamp(0.5 - d / aa, 0.0, 1.0);
}
// Anti-aliased ring with normalized thickness.
fn ring_mask(r: f32, th: f32) -> f32 {
	let inner_r = clamp(0.96 - th, 0.05, 0.94);
	let aa = min(0.04, th * 0.35);
	return (1.0 - smoothstep(0.96 - aa, 1.0, r)) * smoothstep(inner_r - aa, inner_r + aa, r);
}
fn quad_mask(in: VsOut) -> f32 {
	// Screen-space derivatives must run before the per-shape branch.
	let rounded = rounded_rect_mask(in);
	let p = in.uv * 2.0 - vec2<f32>(1.0, 1.0);
	let r = length(p);
	let param = in.shape_flags.y;
	switch (u32(in.shape_flags.x + 0.5)) {
		case 1u: {
			return 1.0 - smoothstep(0.92, 1.0, r);
		}
		case 2u: {
			return ring_mask(r, select(param, 0.34, param <= 0.001));
		}
		case 3u: {
			return 1.0 - smoothstep(0.92, 1.0, abs(p.x) + abs(p.y));
		}
		case 5u: {
			// 14 dashes around the circumference
			return ring_mask(r, select(param, 0.06, param <= 0.001)) * step(0.0, sin(atan2(p.y, p.x) * 14.0));
		}
		case 6u: {
			// Clockwise pie wedge from 12 o'clock (param = fraction in [0, 1])
			let ang = atan2(p.x, -p.y);
			let turn = select(ang, ang + 6.2831853, ang < 0.0) / 6.2831853;
			return (1.0 - smoothstep(0.92, 1.0, r)) * step(turn, param);
		}
		case 7u: {
			return rounded;
		}
		default: {
			return 1.0;
		}
	}
}
fn grad_t(in: VsOut) -> f32 {
	if (in.shape_flags.w < 1.5) {
		let ext = quad_extent(in.shape_flags.z);
		let dir = vec2<f32>(cos(in.grad_angle), sin(in.grad_angle));
		let p = (in.uv - vec2<f32>(0.5, 0.5)) * 2.0 * ext;
		return clamp(dot(p, dir) / (2.0 * dot(abs(dir), ext)) + 0.5, 0.0, 1.0);
	}
	let r = clamp(length(in.uv * 2.0 - vec2<f32>(1.0, 1.0)), 0.0, 1.0);
	return pow(r, select(1.0, in.grad_angle, in.grad_angle > 0.0));
}
// Straight-alpha fill. Both stops are mixed premultiplied so a transparent stop adds no color fringe.
fn fill_straight(in: VsOut) -> vec4<f32> {
	if (in.shape_flags.w < 0.5) {
		return in.color;
	}
	let t = grad_t(in);
	let a = mix(in.color.a, in.color2.a, t);
	let rgb = mix(in.color.rgb * in.color.a, in.color2.rgb * in.color2.a, t);
	return vec4<f32>(rgb / max(a, 0.00001), a);
}
fn fill_premultiplied(in: VsOut) -> vec4<f32> {
	if (in.shape_flags.w < 0.5) {
		return in.color;
	}
	return mix(in.color, in.color2, grad_t(in));
}

// Straight-alpha color of the masked quad.
fn shade_straight(in: VsOut) -> vec4<f32> {
	let c = textureSample(sprite_tex, sprite_samp, in.uv) * fill_straight(in);
	return vec4<f32>(c.rgb, c.a * quad_mask(in));
}
@fragment
fn fs_2d(in: VsOut) -> @location(0) vec4<f32> {
	let c = shade_straight(in);
	if (in.shape_flags.x > 0.5 && c.a <= 0.002) { discard; }
	return c;
}
@fragment
fn fs_2d_premultiply(in: VsOut) -> @location(0) vec4<f32> {
	let c = shade_straight(in);
	if (in.shape_flags.x > 0.5 && c.a <= 0.002) { discard; }
	return vec4<f32>(c.rgb * c.a, c.a);
}
@fragment
fn fs_2d_premultiplied(in: VsOut) -> @location(0) vec4<f32> {
	return textureSample(sprite_tex, sprite_samp, in.uv) * fill_premultiplied(in) * quad_mask(in);
}
`;

function hasDiffFromPremul(data) {
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 255 && (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 0)) {
      return true;
    }
  }
  return false;
}

const WGSL_SHADER = QUAD2D_WGSL + `
@fragment
fn fs_2d_premul_tex(in: VsOut) -> @location(0) vec4<f32> {
	let fill = fill_straight(in);
	let texel = textureSample(sprite_tex, sprite_samp, in.uv);
	let c = vec4<f32>(texel.rgb * fill.rgb * fill.a, texel.a * fill.a) * quad_mask(in);
	if (in.shape_flags.x > 0.5 && c.a <= 0.002) { discard; }
	return c;
}
`;

export const QUAD2D_GLSL_VERT = `#version 300 es
precision highp float;
layout(location=0) in vec2 a_pos;
layout(location=1) in vec2 a_uv;
layout(location=2) in vec4 a_color;
layout(location=3) in vec4 a_shape_flags;
layout(location=4) in vec4 a_color2;
layout(location=5) in float a_grad_angle;
uniform float u_flip_y;
out vec2 v_uv;
out vec4 v_color;
out vec4 v_color2;
out vec4 v_shape_flags;
out float v_grad_angle;
void main() {
  gl_Position = vec4(a_pos.x, a_pos.y * u_flip_y, 0.0, 1.0);
  v_uv = a_uv;
  v_color = a_color;
  v_color2 = a_color2;
  v_shape_flags = a_shape_flags;
  v_grad_angle = a_grad_angle;
}`;

export const QUAD2D_GLSL_FRAG_COMMON = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec4 v_color;
in vec4 v_color2;
in vec4 v_shape_flags; // x = shape, y = shape_param, z = aspect, w = grad_mode
in float v_grad_angle;
uniform sampler2D u_tex;
out vec4 outColor;

vec2 quad_extent(float aspect) {
  return vec2(max(aspect, 1.0), max(1.0 / aspect, 1.0)) * 0.5;
}
float rounded_rect_mask() {
  vec2 ext = quad_extent(v_shape_flags.z);
  float radius = clamp(v_shape_flags.y, 0.0, 0.5);
  vec2 q = abs((v_uv - vec2(0.5)) * 2.0 * ext) - ext + vec2(radius);
  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - radius;
  float aa = max(length(vec2(dFdx(d), dFdy(d))), 0.00001);
  return clamp(0.5 - d / aa, 0.0, 1.0);
}
float ring_mask(float r, float th) {
  float inner_r = clamp(0.96 - th, 0.05, 0.94);
  float aa = min(0.04, th * 0.35);
  return (1.0 - smoothstep(0.96 - aa, 1.0, r)) * smoothstep(inner_r - aa, inner_r + aa, r);
}
float quad_mask() {
  float rounded = rounded_rect_mask();
  vec2 p = v_uv * 2.0 - vec2(1.0);
  float r = length(p);
  float param = v_shape_flags.y;
  switch (int(v_shape_flags.x + 0.5)) {
    case 1:
      return 1.0 - smoothstep(0.92, 1.0, r);
    case 2:
      return ring_mask(r, param <= 0.001 ? 0.34 : param);
    case 3:
      return 1.0 - smoothstep(0.92, 1.0, abs(p.x) + abs(p.y));
    case 5:
      return ring_mask(r, param <= 0.001 ? 0.06 : param) * step(0.0, sin(atan(p.y, p.x) * 14.0));
    case 6: {
      float ang = atan(p.x, -p.y);
      float turn = (ang < 0.0 ? ang + 6.2831853 : ang) / 6.2831853;
      return (1.0 - smoothstep(0.92, 1.0, r)) * step(turn, param);
    }
    case 7:
      return rounded;
    default:
      return 1.0;
  }
}
float grad_t() {
  if (v_shape_flags.w < 1.5) {
    vec2 ext = quad_extent(v_shape_flags.z);
    vec2 dir = vec2(cos(v_grad_angle), sin(v_grad_angle));
    vec2 p = (v_uv - vec2(0.5)) * 2.0 * ext;
    return clamp(dot(p, dir) / (2.0 * dot(abs(dir), ext)) + 0.5, 0.0, 1.0);
  }
  float r = clamp(length(v_uv * 2.0 - vec2(1.0)), 0.0, 1.0);
  return pow(r, v_grad_angle > 0.0 ? v_grad_angle : 1.0);
}
vec4 fill_straight() {
  if (v_shape_flags.w < 0.5) return v_color;
  float t = grad_t();
  float a = mix(v_color.a, v_color2.a, t);
  vec3 rgb = mix(v_color.rgb * v_color.a, v_color2.rgb * v_color2.a, t);
  return vec4(rgb / max(a, 0.00001), a);
}
vec4 fill_premultiplied() {
  if (v_shape_flags.w < 0.5) return v_color;
  return mix(v_color, v_color2, grad_t());
}
`;

const FILL_STRAIGHT = 0;
const FILL_PREMULTIPLIED = 1;

const GLSL_FRAG = QUAD2D_GLSL_FRAG_COMMON + `
uniform int u_fill;
void main() {
  vec4 texel = texture(u_tex, v_uv);
  float mask = quad_mask();
  if (u_fill == ${FILL_STRAIGHT}) {
    vec4 fill = fill_straight();
    vec4 c = vec4(texel.rgb * fill.rgb * fill.a, texel.a * fill.a) * mask;
    if (v_shape_flags.x > 0.5 && c.a <= 0.002) discard;
    outColor = c;
    return;
  }
  outColor = texel * fill_premultiplied() * mask;
}`;

function createWebGL2Backend(canvas, textureMap) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    powerPreference: "high-performance",
    premultipliedAlpha: false,
  });
  if (!gl) return null;

  let isSoftware = false;
  try {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    if (dbg) {
      const r = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "");
      isSoftware = /SwiftShader|llvmpipe|Software|Basic Render/i.test(r);
    }
  } catch (_) {}

  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error("Shader compile: " + gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  const vs = compileShader(gl.VERTEX_SHADER, QUAD2D_GLSL_VERT);
  const fs = compileShader(gl.FRAGMENT_SHADER, GLSL_FRAG);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error("Program link: " + gl.getProgramInfoLog(prog));
  }

  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  let vboCapacity = 512 * 1024;
  let vboData = new Uint8Array(vboCapacity);
  let vboLen = 0;

  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, vboCapacity, gl.DYNAMIC_DRAW);
  bindGlQuadAttributes(gl);
  gl.bindVertexArray(null);

  const uTexLoc = gl.getUniformLocation(prog, "u_tex");
  const uFlipYLoc = gl.getUniformLocation(prog, "u_flip_y");
  const uFillLoc = gl.getUniformLocation(prog, "u_fill");
  gl.useProgram(prog);
  gl.uniform1i(uTexLoc, 0);
  gl.uniform1f(uFlipYLoc, 1.0);
  gl.uniform1i(uFillLoc, FILL_STRAIGHT);
  let curFill = FILL_STRAIGHT;

  const glTextures = new Map();
  const glRawTextures = new Map();
  const glTexDims = new Map();
  const glTexSamplers = new WeakMap();
  const glFbos = new Map();
  let activeRtEntry = null;
  let copyReadFbo = null;
  const whiteTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, whiteTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16).fill(255));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  glTextures.set(0, whiteTex);
  glTexDims.set(0, { w: 2, h: 2 });
  glTexSamplers.set(whiteTex, SAMPLER_LINEAR_CLAMP);

  function applyGlSamplerParams(mode) {
    const isNearest = mode === SAMPLER_NEAREST_REPEAT || mode === SAMPLER_NEAREST_CLAMP;
    const isRepeat = mode === SAMPLER_NEAREST_REPEAT || mode === SAMPLER_LINEAR_REPEAT;
    const filter = isNearest ? gl.NEAREST : gl.LINEAR;
    const wrap = isRepeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  }

  let curBlend = -1;
  let curTex = 0;
  let curSampler = SAMPLER_LINEAR_CLAMP;
  let curBoundTex = null;
  let scissorEnabled = false;

  function configureGlTexParams(tex, mode = SAMPLER_LINEAR_CLAMP) {
    applyGlSamplerParams(mode);
    glTexSamplers.set(tex, mode);
  }

  function ensureRawFbo(entry, rawTex) {
    if (entry.rawFbo && entry.rawTex === rawTex) return;
    if (!entry.rawFbo) entry.rawFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, entry.rawFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rawTex, 0);
    entry.rawTex = rawTex;
    gl.bindFramebuffer(gl.FRAMEBUFFER, activeRtEntry ? activeRtEntry.fbo : null);
  }

  function deleteRawTexture(id) {
    const rawTex = glRawTextures.get(id);
    if (rawTex) {
      if (curBoundTex === rawTex) curBoundTex = null;
      glTexSamplers.delete(rawTex);
      gl.deleteTexture(rawTex);
      glRawTextures.delete(id);
    }
    const fboEntry = glFbos.get(id);
    if (fboEntry && fboEntry.rawFbo) {
      gl.deleteFramebuffer(fboEntry.rawFbo);
      fboEntry.rawFbo = null;
      fboEntry.rawTex = null;
    }
  }

  function createRawTexFromCopy(id, srcTex, w, h) {
    const rawTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, rawTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    if (!copyReadFbo) copyReadFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, copyReadFbo);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, srcTex, 0);
    gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, w, h);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, activeRtEntry ? activeRtEntry.fbo : null);
    configureGlTexParams(rawTex, glTexSamplers.get(srcTex) ?? SAMPLER_LINEAR_CLAMP);
    glRawTextures.set(id, rawTex);
    const fboEntry = glFbos.get(id);
    if (fboEntry) ensureRawFbo(fboEntry, rawTex);
    curBoundTex = null;
    return rawTex;
  }

  function uploadTexture(id, source, opts = {}) {
    let tex = glTextures.get(id);
    if (!tex) {
      tex = gl.createTexture();
      glTextures.set(id, tex);
    }
    const w = source.naturalWidth || source.width || source.displayWidth || 2;
    const h = source.naturalHeight || source.height || source.displayHeight || 2;
    const fboEntry = glFbos.get(id);
    if (fboEntry && fboEntry.tex === tex) {
      fboEntry.w = w;
      fboEntry.h = h;
    }
    const isBitmap = !source.data && typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap;
    const isCanvas = !source.data && typeof HTMLCanvasElement !== "undefined" && source instanceof HTMLCanvasElement;
    const isImage = !source.data && typeof HTMLImageElement !== "undefined" && source instanceof HTMLImageElement;
    const isExternal = isBitmap || isCanvas || isImage;

    // WebGL2 ignores UNPACK_PREMULTIPLY_ALPHA_WEBGL for ImageBitmap sources, so
    // rasterize ImageBitmap onto a 2D canvas to produce both premultiplied and raw uploads.
    let uploadSrc = source;
    if (isBitmap) {
      let tmp = null;
      if (typeof document !== "undefined" && typeof document.createElement === "function") {
        tmp = document.createElement("canvas");
        tmp.width = w;
        tmp.height = h;
      } else if (typeof OffscreenCanvas !== "undefined") {
        tmp = new OffscreenCanvas(w, h);
      }
      const ctx2d = tmp && tmp.getContext ? tmp.getContext("2d") : null;
      if (ctx2d) {
        ctx2d.drawImage(source, 0, 0, w, h);
        uploadSrc = tmp;
      }
    }

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    if (source.data) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, source.data);
    } else if (source.data === null) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    } else if (isExternal) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, uploadSrc);
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    const mode = opts.samplerMode !== undefined ? opts.samplerMode : (glTexSamplers.get(tex) ?? SAMPLER_LINEAR_CLAMP);
    glTexDims.set(id, { w, h });
    configureGlTexParams(tex, mode);

    if ((source.data && hasDiffFromPremul(source.data)) || isExternal) {
      let rawTex = glRawTextures.get(id);
      if (!rawTex) {
        rawTex = gl.createTexture();
        glRawTextures.set(id, rawTex);
      }
      gl.bindTexture(gl.TEXTURE_2D, rawTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      if (source.data) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, source.data);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, uploadSrc);
      }
      configureGlTexParams(rawTex, mode);
      if (fboEntry) ensureRawFbo(fboEntry, rawTex);
    } else {
      deleteRawTexture(id);
    }
    curBoundTex = null;
    if (activeRtEntry && activeRtEntry.id === id) {
      gl.viewport(0, 0, w, h);
    }
  }

  for (const [id, src] of textureMap) {
    uploadTexture(id, src);
  }

  const blendStates = BLEND_CODES.map(premultipliedOutputBlendState);

  function applyBlend(mode) {
    if (mode === curBlend) return;
    curBlend = mode;
    applyGlBlendState(gl, blendStates[mode]);
  }

  function applyTextureSampler(id, mode) {
    curTex = id;
    curSampler = mode;
  }

  return {
    kind: "WebGL2",
    isSoftware,
    gl,
    uploadTexture(id, source) {
      uploadTexture(id, source);
    },
    writeTexture(id, w, h, data) {
      const existingTex = glTextures.get(id);
      const existingDim = glTexDims.get(id);
      if (!existingTex || !existingDim || w > existingDim.w || h > existingDim.h) {
        uploadTexture(id, { width: w, height: h, data });
        return;
      }
      let rawTex = glRawTextures.get(id);
      const isSubRect = w < existingDim.w || h < existingDim.h;
      const diff = hasDiffFromPremul(data);
      if (!rawTex && diff) {
        if (isSubRect) {
          rawTex = createRawTexFromCopy(id, existingTex, existingDim.w, existingDim.h);
        } else {
          rawTex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, rawTex);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, existingDim.w, existingDim.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
          configureGlTexParams(rawTex, glTexSamplers.get(existingTex) ?? SAMPLER_LINEAR_CLAMP);
          glRawTextures.set(id, rawTex);
          const fboEntry = glFbos.get(id);
          if (fboEntry) ensureRawFbo(fboEntry, rawTex);
          rawTex = null; // already populated with full-size data
        }
      } else if (rawTex && !isSubRect && !diff) {
        deleteRawTexture(id);
        rawTex = null;
      }
      gl.bindTexture(gl.TEXTURE_2D, existingTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      if (rawTex) {
        gl.bindTexture(gl.TEXTURE_2D, rawTex);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
      }
      curBoundTex = null;
    },
    beginRenderTarget(id, w, h, clearR, clearG, clearB, clearA, loadOp = 0) {
      if (loadOp !== 1) {
        deleteRawTexture(id);
      }
      let entry = glFbos.get(id);
      if (!entry || entry.w !== w || entry.h !== h) {
        const existingTex = glTextures.get(id);
        const existingDim = glTexDims.get(id);
        if (existingTex && existingDim && existingDim.w === w && existingDim.h === h) {
          if (entry && entry.tex !== existingTex) {
            gl.deleteFramebuffer(entry.fbo);
            if (entry.rawFbo) gl.deleteFramebuffer(entry.rawFbo);
            entry = null;
          }
          const fbo = entry ? entry.fbo : gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, existingTex, 0);
          entry = {
            id,
            fbo,
            tex: existingTex,
            rawFbo: entry ? entry.rawFbo : null,
            rawTex: entry ? entry.rawTex : null,
            w,
            h,
          };
          glFbos.set(id, entry);
        } else {
          deleteRawTexture(id);
          if (entry) {
            gl.deleteFramebuffer(entry.fbo);
            if (entry.tex !== existingTex) {
              glTexSamplers.delete(entry.tex);
              gl.deleteTexture(entry.tex);
            }
          }
          if (existingTex) {
            glTexSamplers.delete(existingTex);
            gl.deleteTexture(existingTex);
          }
          const tex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          configureGlTexParams(tex, SAMPLER_LINEAR_CLAMP);
          const fbo = gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
          entry = { id, fbo, tex, rawFbo: null, rawTex: null, w, h };
          glFbos.set(id, entry);
          glTextures.set(id, tex);
          glTexDims.set(id, { w, h });
        }
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, entry.fbo);
      }
      activeRtEntry = entry;
      if (loadOp === 1 && glRawTextures.has(id)) {
        ensureRawFbo(entry, glRawTextures.get(id));
      }
      if (scissorEnabled) {
        gl.disable(gl.SCISSOR_TEST);
        scissorEnabled = false;
      }
      gl.viewport(0, 0, w, h);
      if (loadOp !== 1) {
        gl.clearColor(clearR * clearA, clearG * clearA, clearB * clearA, clearA);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.useProgram(prog);
      gl.uniform1f(uFlipYLoc, -1.0);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0);
      curBlend = -1;
      curTex = 0;
      curBoundTex = null;
      applyBlend(BLEND_ALPHA);
    },
    endRenderTarget() {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (activeRtEntry && activeRtEntry.tex) {
        gl.bindTexture(gl.TEXTURE_2D, activeRtEntry.tex);
        configureGlTexParams(activeRtEntry.tex, SAMPLER_LINEAR_CLAMP);
      }
      if (activeRtEntry && activeRtEntry.rawTex) {
        gl.bindTexture(gl.TEXTURE_2D, activeRtEntry.rawTex);
        configureGlTexParams(activeRtEntry.rawTex, SAMPLER_LINEAR_CLAMP);
      }
      activeRtEntry = null;
      if (scissorEnabled) {
        gl.disable(gl.SCISSOR_TEST);
        scissorEnabled = false;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(prog);
      gl.uniform1f(uFlipYLoc, 1.0);
      curBlend = -1;
      curTex = 0;
      curSampler = SAMPLER_LINEAR_CLAMP;
      curBoundTex = null;
      applyBlend(BLEND_ALPHA);
    },
    beginFrame(clearR, clearG, clearB, clearA) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (scissorEnabled) {
        gl.disable(gl.SCISSOR_TEST);
        scissorEnabled = false;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(clearR, clearG, clearB, clearA);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(prog);
      gl.uniform1f(uFlipYLoc, 1.0);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0);
      curBlend = -1;
      curTex = 0;
      curSampler = SAMPLER_LINEAR_CLAMP;
      curBoundTex = null;
      applyBlend(BLEND_ALPHA);
    },
    writeVertices(bytes, byteLen, bufOffset = 0) {
      if (byteLen <= 0) return;
      const end = bufOffset + byteLen;
      if (end > MAX_STAGE_BYTES) {
        throw new RangeError(`Bloody Web2D: vertex staging buffer size ${end} exceeds ${MAX_STAGE_BYTES} byte limit`);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      const src = bytes.subarray(0, byteLen);
      if (bufOffset === 0) {
        if (byteLen > vboCapacity) {
          vboCapacity = Math.min(MAX_STAGE_BYTES, Math.max(byteLen * 2, 512 * 1024));
          vboData = new Uint8Array(vboCapacity);
        }
        vboData.set(src, 0);
        vboLen = byteLen;
        gl.bufferData(gl.ARRAY_BUFFER, vboCapacity, gl.STREAM_DRAW);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, src);
        return;
      }
      if (end > vboCapacity) {
        vboCapacity = Math.min(MAX_STAGE_BYTES, Math.max(end * 2, vboCapacity * 2, 512 * 1024));
        const next = new Uint8Array(vboCapacity);
        next.set(vboData.subarray(0, vboLen), 0);
        vboData = next;
        vboData.set(src, bufOffset);
        vboLen = Math.max(vboLen, end);
        gl.bufferData(gl.ARRAY_BUFFER, vboCapacity, gl.STREAM_DRAW);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, vboData.subarray(0, vboLen));
        return;
      }
      if (bufOffset > vboLen) vboData.fill(0, vboLen, bufOffset);
      vboData.set(src, bufOffset);
      vboLen = Math.max(vboLen, end);
      gl.bufferSubData(gl.ARRAY_BUFFER, bufOffset, src);
    },
    setBlend(mode) { applyBlend(mode); },
    bindTextureSampler(id, mode) { applyTextureSampler(id, mode); },
    setScissor(x, y, w, h) {
      gl.enable(gl.SCISSOR_TEST);
      scissorEnabled = true;
      gl.scissor(x, activeRtEntry ? y : canvas.height - y - h, w, h);
    },
    draw(vertCount, firstVert) {
      const wantRaw = curBlend === BLEND_PREMULTIPLIED && glRawTextures.has(curTex);
      const targetTex = (wantRaw ? glRawTextures.get(curTex) : glTextures.get(curTex)) || whiteTex;
      if (targetTex !== curBoundTex) {
        gl.bindTexture(gl.TEXTURE_2D, targetTex);
        curBoundTex = targetTex;
      }
      if (glTexSamplers.get(targetTex) !== curSampler) {
        configureGlTexParams(targetTex, curSampler);
      }
      const fill = curBlend === BLEND_PREMULTIPLIED ? FILL_PREMULTIPLIED : FILL_STRAIGHT;
      if (fill !== curFill) {
        gl.uniform1i(uFillLoc, fill);
        curFill = fill;
      }
      gl.drawArrays(gl.TRIANGLES, firstVert, vertCount);
      if (activeRtEntry && activeRtEntry.rawFbo) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, activeRtEntry.rawFbo);
        gl.drawArrays(gl.TRIANGLES, firstVert, vertCount);
        gl.bindFramebuffer(gl.FRAMEBUFFER, activeRtEntry.fbo);
      }
    },
    endFrame() {
      if (scissorEnabled) {
        gl.disable(gl.SCISSOR_TEST);
        scissorEnabled = false;
      }
    },
  };
}

async function createWebGPUBackend(canvas, textureMap) {
  if (!navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  const ctx = canvas.getContext("webgpu");
  if (!ctx) return null;
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: "opaque" });

  const module = device.createShaderModule({ code: WGSL_SHADER });
  const bgLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
    ],
  });
  const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [bgLayout] });

  function makePipeline(blendMode, entryPoint, targetFormat) {
    return device.createRenderPipeline({
      layout: pipeLayout,
      vertex: {
        module,
        entryPoint: "vs_2d",
        buffers: [{ arrayStride: VERT_STRIDE, attributes: VERT_ATTRIBUTES }],
      },
      fragment: { module, entryPoint, targets: [{ format: targetFormat, blend: premultipliedOutputBlendState(blendMode) }] },
      primitive: { topology: "triangle-list" },
    });
  }

  function makePipelineSet(targetFormat) {
    return BLEND_CODES.map((code) =>
      makePipeline(code, code === BLEND_PREMULTIPLIED ? "fs_2d_premultiplied" : "fs_2d_premul_tex", targetFormat));
  }

  const pipelinesByFormat = new Map();
  pipelinesByFormat.set(format, makePipelineSet(format));
  function getPipelineSet(targetFormat) {
    let set = pipelinesByFormat.get(targetFormat);
    if (!set) {
      set = makePipelineSet(targetFormat);
      pipelinesByFormat.set(targetFormat, set);
    }
    return set;
  }
  const samplers = new Map();
  function getSampler(mode) {
    let s = samplers.get(mode);
    if (s) return s;
    const isNearest = mode === SAMPLER_NEAREST_REPEAT || mode === SAMPLER_NEAREST_CLAMP;
    const isRepeat = mode === SAMPLER_NEAREST_REPEAT || mode === SAMPLER_LINEAR_REPEAT;
    const filter = isNearest ? "nearest" : "linear";
    const addr = isRepeat ? "repeat" : "clamp-to-edge";
    s = device.createSampler({ magFilter: filter, minFilter: filter, addressModeU: addr, addressModeV: addr });
    samplers.set(mode, s);
    return s;
  }

  const TEX_USAGE = (GPUTextureUsage.COPY_SRC ?? 0x0001) |
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.COPY_DST |
    GPUTextureUsage.RENDER_ATTACHMENT;

  const gpuTextures = new Map();
  const bindGroups = new Map();
  const rawGpuTextures = new Map();
  const rawBindGroups = new Map();

  function allocGpuTexture(width, height, id, isRaw) {
    const texMap = isRaw ? rawGpuTextures : gpuTextures;
    const bgMap = isRaw ? rawBindGroups : bindGroups;
    const prev = texMap.get(id);
    if (prev) prev.destroy();
    const tex = device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage: TEX_USAGE,
    });
    texMap.set(id, tex);
    bgMap.delete(id);
    return tex;
  }

  function destroyRawTexture(id) {
    const rawTex = rawGpuTextures.get(id);
    if (rawTex) {
      rawTex.destroy();
      rawGpuTextures.delete(id);
      rawBindGroups.delete(id);
    }
  }

  function copyTexToRaw(id, srcTex) {
    const rawTex = allocGpuTexture(srcTex.width, srcTex.height, id, true);
    const enc = device.createCommandEncoder();
    enc.copyTextureToTexture({ texture: srcTex }, { texture: rawTex }, [srcTex.width, srcTex.height]);
    device.queue.submit([enc.finish()]);
    return rawTex;
  }

  function premultiplyRgba(src) {
    const premul = new Uint8Array(src.length);
    for (let i = 0; i < src.length; i += 4) {
      const a = src[i + 3] / 255;
      premul[i] = Math.round(src[i] * a);
      premul[i + 1] = Math.round(src[i + 1] * a);
      premul[i + 2] = Math.round(src[i + 2] * a);
      premul[i + 3] = src[i + 3];
    }
    return premul;
  }

  function ensureRawGpuTexture(id, width, height) {
    let rawTex = rawGpuTextures.get(id);
    if (!rawTex || rawTex.width !== width || rawTex.height !== height) {
      rawTex = allocGpuTexture(width, height, id, true);
    }
    return rawTex;
  }

  function getOrCreateBindGroup(id, mode, isRaw) {
    const texMap = isRaw ? rawGpuTextures : gpuTextures;
    const bgMap = isRaw ? rawBindGroups : bindGroups;
    const targetId = texMap.has(id) ? id : 0;
    const tex = texMap.get(targetId) || gpuTextures.get(0);
    let byMode = bgMap.get(targetId);
    if (!byMode) {
      byMode = new Map();
      bgMap.set(targetId, byMode);
    }
    let bg = byMode.get(mode);
    if (bg) return bg;
    bg = device.createBindGroup({
      layout: bgLayout,
      entries: [
        { binding: 0, resource: tex.createView() },
        { binding: 1, resource: getSampler(mode) },
      ],
    });
    byMode.set(mode, bg);
    return bg;
  }

  function uploadTexture(id, source) {
    const width = source.naturalWidth || source.width || source.displayWidth || 2;
    const height = source.naturalHeight || source.height || source.displayHeight || 2;
    let tex = gpuTextures.get(id);
    if (!tex || tex.width !== width || tex.height !== height || source.data === null) {
      tex = allocGpuTexture(width, height, id, false);
    }
    if (source.data) {
      device.queue.writeTexture(
        { texture: tex },
        premultiplyRgba(source.data),
        { bytesPerRow: width * 4, rowsPerImage: height },
        [width, height],
      );
      if (hasDiffFromPremul(source.data)) {
        const rawTex = ensureRawGpuTexture(id, width, height);
        device.queue.writeTexture(
          { texture: rawTex },
          source.data,
          { bytesPerRow: width * 4, rowsPerImage: height },
          [width, height],
        );
      } else {
        destroyRawTexture(id);
      }
    } else if (
      (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) ||
      (typeof HTMLCanvasElement !== "undefined" && source instanceof HTMLCanvasElement)
    ) {
      const rawTex = ensureRawGpuTexture(id, width, height);
      device.queue.copyExternalImageToTexture({ source }, { texture: tex, premultipliedAlpha: true }, [width, height]);
      device.queue.copyExternalImageToTexture({ source }, { texture: rawTex, premultipliedAlpha: false }, [width, height]);
    } else if (typeof HTMLImageElement !== "undefined" && source instanceof HTMLImageElement) {
      const rawTex = ensureRawGpuTexture(id, width, height);
      try {
        device.queue.copyExternalImageToTexture({ source }, { texture: tex, premultipliedAlpha: true }, [width, height]);
        device.queue.copyExternalImageToTexture({ source }, { texture: rawTex, premultipliedAlpha: false }, [width, height]);
      } catch (_) {
        const tmp = document.createElement("canvas");
        tmp.width = width;
        tmp.height = height;
        tmp.getContext("2d").drawImage(source, 0, 0, width, height);
        device.queue.copyExternalImageToTexture({ source: tmp }, { texture: tex, premultipliedAlpha: true }, [width, height]);
        device.queue.copyExternalImageToTexture({ source: tmp }, { texture: rawTex, premultipliedAlpha: false }, [width, height]);
      }
    } else {
      destroyRawTexture(id);
    }
  }

  uploadTexture(0, { width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  for (const [id, src] of textureMap) {
    uploadTexture(id, src);
  }

  let vbufCapacity = 512 * 1024;
  let vbuf = device.createBuffer({ size: vbufCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  let vbufCursor = 0;
  let curVbuf = vbuf;
  let curVbOffset = 0;
  let stage = new Uint8Array(65536);
  let stageLen = 0;
  const retiredVbufs = [];

  function ensureStage(minLen) {
    if (minLen > MAX_STAGE_BYTES) {
      throw new RangeError(`Bloody Web2D: vertex staging buffer size ${minLen} exceeds ${MAX_STAGE_BYTES} byte limit`);
    }
    if (minLen <= stage.length) return;
    const nextLen = Math.min(MAX_STAGE_BYTES, Math.max(minLen * 2, stage.length * 2));
    const next = new Uint8Array(nextLen);
    next.set(stage.subarray(0, stageLen), 0);
    stage = next;
  }

  const mainClearValue = { r: 0, g: 0, b: 0, a: 1 };
  const rtClearValue = { r: 0, g: 0, b: 0, a: 1 };
  let mainLoadOp = "clear";
  let mainDirty = false;
  let drawCap = 256;
  let drawBlend = new Uint8Array(drawCap);
  let drawTex = new Uint32Array(drawCap);
  let drawSampler = new Uint8Array(drawCap);
  let drawFirst = new Uint32Array(drawCap);
  let drawCount = new Uint32Array(drawCap);
  let drawHasScissor = new Uint8Array(drawCap);
  let drawScissor = new Uint32Array(drawCap * 4);
  let drawVbuf = new Array(drawCap);
  let drawVbOffset = new Uint32Array(drawCap);
  let numDraws = 0;

  let curBlend = BLEND_ALPHA;
  let curTex = 0;
  let curSampler = SAMPLER_LINEAR_CLAMP;
  let hasScissor = false;
  let scX = 0, scY = 0, scW = 0, scH = 0;

  function growDrawPool() {
    const next = drawCap * 2;
    const grow = (arr, Ctor) => { const n = new Ctor(next); n.set(arr); return n; };
    drawBlend = grow(drawBlend, Uint8Array);
    drawTex = grow(drawTex, Uint32Array);
    drawSampler = grow(drawSampler, Uint8Array);
    drawFirst = grow(drawFirst, Uint32Array);
    drawCount = grow(drawCount, Uint32Array);
    drawHasScissor = grow(drawHasScissor, Uint8Array);
    drawVbOffset = grow(drawVbOffset, Uint32Array);
    const nv = new Array(next);
    for (let i = 0; i < drawCap; i++) nv[i] = drawVbuf[i];
    drawVbuf = nv;
    const ns = new Uint32Array(next * 4);
    ns.set(drawScissor);
    drawScissor = ns;
    drawCap = next;
  }

  function flushRetiredVbufs() {
    while (retiredVbufs.length > 0) {
      retiredVbufs.shift().destroy();
    }
  }

  let activeRtId = -1;
  let activeRtView = null;
  let activeRtW = 0;
  let activeRtH = 0;
  let activeRtLoadOp = "clear";
  let activeRtFormat = "rgba8unorm";

  function drawSamplesTex(id) {
    for (let i = 0; i < numDraws; i++) {
      if (drawTex[i] === id) return true;
    }
    return false;
  }

  function flushPass(targetView, loadOp, clearValue, targetW, targetH, targetFormat = format, clearDraws = true) {
    const pipelines = getPipelineSet(targetFormat);
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: targetView,
        loadOp,
        storeOp: "store",
        clearValue,
      }],
    });
    let lastPipe = null;
    let lastBg = null;
    let lastVbuf = null;
    let lastVbOff = -1;
    let scissorApplied = false;
    for (let i = 0; i < numDraws; i++) {
      const vb = drawVbuf[i] || vbuf;
      const vbOff = drawVbOffset[i];
      if (vb !== lastVbuf || vbOff !== lastVbOff) {
        if (vbOff > 0) pass.setVertexBuffer(0, vb, vbOff);
        else pass.setVertexBuffer(0, vb);
        lastVbuf = vb;
        lastVbOff = vbOff;
      }
      const t = drawTex[i];
      const sm = drawSampler[i];
      const b = drawBlend[i];
      const pipe = pipelines[b];
      if (pipe !== lastPipe) {
        pass.setPipeline(pipe);
        lastPipe = pipe;
      }
      const useRaw = b === BLEND_PREMULTIPLIED && rawGpuTextures.has(t);
      const bg = getOrCreateBindGroup(t, sm, useRaw);
      if (bg !== lastBg) {
        pass.setBindGroup(0, bg);
        lastBg = bg;
      }
      if (drawHasScissor[i]) {
        const so = i * 4;
        let sx = drawScissor[so];
        let sy = drawScissor[so + 1];
        let sw = drawScissor[so + 2];
        let sh = drawScissor[so + 3];
        if (targetW > 0 && targetH > 0) {
          sx = Math.min(Math.max(0, sx), targetW);
          sy = Math.min(Math.max(0, sy), targetH);
          sw = Math.min(Math.max(0, sw), targetW - sx);
          sh = Math.min(Math.max(0, sh), targetH - sy);
        }
        pass.setScissorRect(sx, sy, sw, sh);
        scissorApplied = true;
      } else if (scissorApplied && targetW > 0 && targetH > 0) {
        pass.setScissorRect(0, 0, targetW, targetH);
        scissorApplied = false;
      }
      pass.draw(drawCount[i], 1, drawFirst[i], 0);
    }
    pass.end();
    device.queue.submit([enc.finish()]);
    if (clearDraws) numDraws = 0;
  }

  function flushActiveRtPass() {
    if (!activeRtView) return;
    const rawTex = rawGpuTextures.get(activeRtId);
    if (activeRtLoadOp === "clear" || numDraws > 0) {
      if (rawTex && numDraws > 0) {
        flushPass(activeRtView, activeRtLoadOp, rtClearValue, activeRtW, activeRtH, activeRtFormat, false);
        flushPass(rawTex.createView(), activeRtLoadOp, rtClearValue, activeRtW, activeRtH, activeRtFormat, true);
      } else {
        flushPass(activeRtView, activeRtLoadOp, rtClearValue, activeRtW, activeRtH, activeRtFormat, true);
      }
    }
    activeRtLoadOp = "load";
  }

  function flushBeforeTextureMutation(id) {
    if (activeRtView) {
      if (activeRtId === id || drawSamplesTex(id)) {
        flushActiveRtPass();
      }
    } else if (mainDirty && drawSamplesTex(id)) {
      const scTex = ctx.getCurrentTexture();
      flushPass(scTex.createView(), mainLoadOp, mainClearValue, scTex.width || canvas.width, scTex.height || canvas.height);
      mainLoadOp = "load";
      mainDirty = false;
    }
  }

  return {
    kind: "WebGPU",
    device,
    uploadTexture(id, source) {
      flushBeforeTextureMutation(id);
      uploadTexture(id, source);
      if (activeRtId === id) {
        const nextTex = gpuTextures.get(id);
        activeRtView = nextTex.createView();
        activeRtW = nextTex.width;
        activeRtH = nextTex.height;
        activeRtFormat = nextTex.format || "rgba8unorm";
      }
    },
    writeTexture(id, w, h, data) {
      flushBeforeTextureMutation(id);
      const tex = gpuTextures.get(id);
      if (!tex || w > tex.width || h > tex.height) {
        uploadTexture(id, { width: w, height: h, data });
        if (activeRtId === id) {
          const nextTex = gpuTextures.get(id);
          activeRtView = nextTex.createView();
          activeRtW = w;
          activeRtH = h;
          activeRtFormat = nextTex.format || "rgba8unorm";
        }
        return;
      }
      let rawTex = rawGpuTextures.get(id);
      const isSubRect = w < tex.width || h < tex.height;
      const diff = hasDiffFromPremul(data);
      if (!rawTex && diff) {
        if (isSubRect) {
          rawTex = copyTexToRaw(id, tex);
        } else {
          rawTex = allocGpuTexture(tex.width, tex.height, id, true);
        }
      } else if (rawTex && !isSubRect && !diff) {
        destroyRawTexture(id);
        rawTex = null;
      }
      device.queue.writeTexture(
        { texture: tex },
        premultiplyRgba(data),
        { bytesPerRow: w * 4, rowsPerImage: h },
        [w, h],
      );
      if (rawTex) {
        device.queue.writeTexture(
          { texture: rawTex },
          data,
          { bytesPerRow: w * 4, rowsPerImage: h },
          [w, h],
        );
      }
    },
    beginExecuteFrame() {
      vbufCursor = 0;
    },
    endExecuteFrame() {
      flushRetiredVbufs();
    },
    beginRenderTarget(id, w, h, r, g, b, a, loadOp = 0) {
      if (mainDirty) {
        const scTex = ctx.getCurrentTexture();
        flushPass(scTex.createView(), mainLoadOp, mainClearValue, scTex.width || canvas.width, scTex.height || canvas.height);
        mainLoadOp = "load";
        mainDirty = false;
      }
      if (loadOp !== 1) {
        destroyRawTexture(id);
      }
      let tex = gpuTextures.get(id);
      if (!tex || tex.width !== w || tex.height !== h) {
        destroyRawTexture(id);
        tex = allocGpuTexture(w, h, id, false);
      }
      activeRtId = id;
      activeRtView = tex.createView();
      activeRtW = w;
      activeRtH = h;
      activeRtLoadOp = loadOp === 1 ? "load" : "clear";
      activeRtFormat = tex.format || "rgba8unorm";
      rtClearValue.r = r * a; rtClearValue.g = g * a; rtClearValue.b = b * a; rtClearValue.a = a;
      numDraws = 0;
      curBlend = BLEND_ALPHA;
      curTex = 0;
      curSampler = SAMPLER_LINEAR_CLAMP;
      hasScissor = false;
    },
    endRenderTarget() {
      if (activeRtView) {
        flushActiveRtPass();
        activeRtId = -1;
        activeRtView = null;
        activeRtW = 0;
        activeRtH = 0;
        activeRtLoadOp = "clear";
        curBlend = BLEND_ALPHA;
        curTex = 0;
        hasScissor = false;
      }
    },
    beginFrame(r, g, b, a) {
      activeRtId = -1;
      activeRtView = null;
      activeRtW = 0;
      activeRtH = 0;
      mainClearValue.r = r; mainClearValue.g = g; mainClearValue.b = b; mainClearValue.a = a;
      mainLoadOp = "clear";
      mainDirty = true;
      numDraws = 0;
      curBlend = BLEND_ALPHA;
      curTex = 0;
      curSampler = SAMPLER_LINEAR_CLAMP;
      hasScissor = false;
    },
    writeVertices(bytes, byteLen, bufOffset = 0) {
      if (byteLen <= 0) return;
      const src = bytes.subarray(0, byteLen);
      if (bufOffset === 0) {
        const alignedLen = Math.ceil(byteLen / 4) * 4;
        ensureStage(alignedLen);
        stage.set(src, 0);
        if (alignedLen > byteLen) stage.fill(0, byteLen, alignedLen);
        stageLen = byteLen;
        if (vbufCursor + alignedLen > vbufCapacity) {
          retiredVbufs.push(vbuf);
          vbufCapacity = Math.min(MAX_STAGE_BYTES, Math.max(alignedLen * 2, vbufCapacity * 2, 512 * 1024));
          vbuf = device.createBuffer({ size: vbufCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
          vbufCursor = 0;
        }
        device.queue.writeBuffer(vbuf, vbufCursor, stage.subarray(0, alignedLen));
        curVbuf = vbuf;
        curVbOffset = vbufCursor;
        vbufCursor += alignedLen;
        return;
      }
      const end = bufOffset + byteLen;
      const alignedStart = bufOffset - (bufOffset % 4);
      const alignedEnd = Math.ceil(end / 4) * 4;
      ensureStage(alignedEnd);
      if (bufOffset > stageLen) stage.fill(0, stageLen, bufOffset);
      stage.set(src, bufOffset);
      if (end > stageLen) {
        if (alignedEnd > end) stage.fill(0, end, alignedEnd);
        stageLen = end;
      }
      const writeEnd = curVbOffset + alignedEnd;
      if (curVbuf !== vbuf || writeEnd > vbufCapacity) {
        const totalAligned = Math.ceil(stageLen / 4) * 4;
        retiredVbufs.push(vbuf);
        vbufCapacity = Math.min(MAX_STAGE_BYTES, Math.max(totalAligned * 2, vbufCapacity * 2, 512 * 1024));
        vbuf = device.createBuffer({ size: vbufCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(vbuf, 0, stage.subarray(0, totalAligned));
        curVbuf = vbuf;
        curVbOffset = 0;
        vbufCursor = totalAligned;
      } else {
        device.queue.writeBuffer(curVbuf, curVbOffset + alignedStart, stage.subarray(alignedStart, alignedEnd));
        if (writeEnd > vbufCursor) vbufCursor = writeEnd;
      }
    },
    setBlend(mode) { curBlend = mode; },
    bindTextureSampler(id, mode) { curTex = id; curSampler = mode; },
    setScissor(x, y, w, h) {
      hasScissor = true;
      scX = x; scY = y; scW = w; scH = h;
    },
    draw(vertCount, firstVert) {
      if (numDraws >= drawCap) growDrawPool();
      const idx = numDraws++;
      drawBlend[idx] = curBlend;
      drawTex[idx] = curTex;
      drawSampler[idx] = curSampler;
      drawFirst[idx] = firstVert;
      drawCount[idx] = vertCount;
      drawVbuf[idx] = curVbuf;
      drawVbOffset[idx] = curVbOffset;
      drawHasScissor[idx] = hasScissor ? 1 : 0;
      if (hasScissor) {
        const so = idx * 4;
        drawScissor[so] = scX;
        drawScissor[so + 1] = scY;
        drawScissor[so + 2] = scW;
        drawScissor[so + 3] = scH;
      }
      if (!activeRtView) mainDirty = true;
    },
    endFrame() {
      if (!mainDirty) return;
      const scTex = ctx.getCurrentTexture();
      flushPass(scTex.createView(), mainLoadOp, mainClearValue, scTex.width || canvas.width, scTex.height || canvas.height);
      mainLoadOp = "load";
      mainDirty = false;
      flushRetiredVbufs();
    },
  };
}

export async function createBloodyWeb2D(canvas, textureMap) {
  let backend = null;
  try {
    backend = await createWebGPUBackend(canvas, textureMap || new Map());
  } catch (_) {
    backend = null;
  }
  if (!backend) {
    backend = createWebGL2Backend(canvas, textureMap || new Map());
  }
  if (!backend) {
    throw new Error("Neither WebGPU nor WebGL2 is available in this browser");
  }

  let cachedBuffer = null;
  let cachedDV = null;
  let cachedU8 = null;

  function ensureViews(memory) {
    if (memory.buffer !== cachedBuffer) {
      cachedBuffer = memory.buffer;
      cachedDV = new DataView(cachedBuffer);
      cachedU8 = new Uint8Array(cachedBuffer);
    }
  }

  const stats = { vertices: 0, draws: 0 };

  return {
    backend: backend.kind,
    isSoftware: !!backend.isSoftware,
    stats,
    setTexture(id, source) { backend.uploadTexture(id, source); },
    executeFrame(memory, ptr, len) {
      ensureViews(memory);
      const dv = cachedDV;
      const u8 = cachedU8;

      if (backend.beginExecuteFrame) backend.beginExecuteFrame();

      let off = ptr;
      const end = ptr + len;
      let verts = 0;
      let draws = 0;
      let inMainFrame = false;
      let inRt = false;

      while (off + 8 <= end) {
        const op = dv.getUint32(off, true);
        const plen = dv.getUint32(off + 4, true);
        off += 8;
        if (off + plen > end) break;
        const minPlen = OP_MIN_PAYLOAD[op];
        if (minPlen === undefined || plen < minPlen) {
          off += plen;
          continue;
        }
        switch (op) {
          case OP_BEGIN_RT: {
            const rtId = dv.getUint32(off, true);
            const rtW = Math.max(1, dv.getUint32(off + 4, true));
            const rtH = Math.max(1, dv.getUint32(off + 8, true));
            const r = dv.getFloat32(off + 12, true);
            const g = dv.getFloat32(off + 16, true);
            const b = dv.getFloat32(off + 20, true);
            const a = dv.getFloat32(off + 24, true);
            const loadOp = plen >= 32 ? dv.getUint32(off + 28, true) : 0;
            backend.beginRenderTarget(rtId, rtW, rtH, r, g, b, a, loadOp);
            inRt = true;
            break;
          }
          case OP_END_RT: {
            if (inRt) {
              backend.endRenderTarget();
              inRt = false;
            }
            break;
          }
          case OP_CLEAR: {
            const r = dv.getFloat32(off, true);
            const g = dv.getFloat32(off + 4, true);
            const b = dv.getFloat32(off + 8, true);
            const a = dv.getFloat32(off + 12, true);
            backend.beginFrame(r, g, b, a);
            inMainFrame = true;
            break;
          }
          case OP_WRITE_BUF: {
            const bufOffset = dv.getUint32(off + 4, true);
            const byteLen = dv.getUint32(off + 8, true);
            if (byteLen <= plen - 12 && byteLen > 0) {
              backend.writeVertices(u8.subarray(off + 12, off + 12 + byteLen), byteLen, bufOffset);
            }
            break;
          }
          case OP_SET_BLEND: {
            backend.setBlend(dv.getUint32(off, true));
            break;
          }
          case OP_SET_TEX_SAMPLER: {
            backend.bindTextureSampler(dv.getUint32(off, true), dv.getUint32(off + 4, true));
            break;
          }
          case OP_SET_SCISSOR: {
            backend.setScissor(
              dv.getUint32(off, true),
              dv.getUint32(off + 4, true),
              dv.getUint32(off + 8, true),
              dv.getUint32(off + 12, true),
            );
            break;
          }
          case OP_WRITE_TEX: {
            const texId = dv.getUint32(off, true);
            const w = dv.getUint32(off + 4, true);
            const h = dv.getUint32(off + 8, true);
            const rgba = u8.subarray(off + 12, off + plen);
            if (w > 0 && h > 0 && rgba.byteLength >= w * h * 4) {
              backend.writeTexture(texId, w, h, rgba.subarray(0, w * h * 4));
            }
            break;
          }
          case OP_DRAW: {
            const vertCount = dv.getUint32(off, true);
            const firstVert = dv.getUint32(off + 8, true);
            backend.draw(vertCount, firstVert);
            if (!inRt) {
              inMainFrame = true;
              verts += vertCount;
              draws++;
            }
            break;
          }
          case OP_SUBMIT: {
            if (inMainFrame) {
              backend.endFrame();
              inMainFrame = false;
            }
            break;
          }
          case OP_DEFINE_TEX: {
            const texId = dv.getUint32(off, true);
            const w = Math.max(1, dv.getUint32(off + 4, true));
            const h = Math.max(1, dv.getUint32(off + 8, true));
            backend.uploadTexture(texId, { width: w, height: h, data: null });
            break;
          }
          case OP_DRAW_INDEXED: {
            const idxCount = dv.getUint32(off, true);
            const firstIdx = dv.getUint32(off + 8, true);
            backend.draw(idxCount, firstIdx);
            if (!inRt) {
              inMainFrame = true;
              verts += idxCount;
              draws++;
            }
            break;
          }
          default:
            break;
        }
        off += plen;
      }

      if (inMainFrame) backend.endFrame();
      if (backend.endExecuteFrame) backend.endExecuteFrame();
      stats.vertices = verts;
      stats.draws = draws;
    },
  };
}
