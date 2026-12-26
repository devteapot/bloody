import {
  BLEND_ADDITIVE,
  BLEND_ALPHA,
  BLEND_CODES,
  BLEND_MULTIPLY,
  BLEND_OPAQUE,
  BLEND_PREMULTIPLIED,
  QUAD2D_GLSL_FRAG_COMMON,
  QUAD2D_GLSL_VERT,
  QUAD2D_WGSL,
  VERT_ATTRIBUTES,
  VERT_STRIDE,
  applyGlBlendState,
  bindGlQuadAttributes,
  blendStateFromCode,
  quadFragmentEntry,
} from "./bloody_web2d.js";
import { isDomKeyEvent } from "./bloody_webinput.js";

const SKY3_MAGIC = 0x33594B53;
const SKY3_VERSION = 2;
const SKY3_FLAG_UPLOAD_STATIC = 1;
const SKY3_FLAG_DRAW_STATIC = 2;
const SKY3_FLAG_HUD_SCISSOR = 4;
const SKY3_HEADER_BYTES = 48;
const SKY3_SKY_UNIFORM_BYTES = 192;
const SKY3_SCENE_UNIFORM_BYTES = 176;
const SKY3_VERT3D_BYTES = 48;
const SKY3_VERTHUD_BYTES = VERT_STRIDE;
const SKY3_RUN_BYTES = 16;
const SKY3_SCISSOR_BYTES = 16;

const TEX_WHITE = 0;
const TEX_FONT = 6;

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

const SHADER_SKY_DOME_WGSL = `
struct SkyUniforms {
	cam_right_tanx: vec4<f32>,
	cam_up_tany: vec4<f32>,
	cam_fwd_night: vec4<f32>,
	zenith_clock: vec4<f32>,
	mid_density: vec4<f32>,
	horizon_sun_sz: vec4<f32>,
	sun_dir_pad: vec4<f32>,
	sun_color_pad: vec4<f32>,
	cloud_color_pad: vec4<f32>,
	cloud_glow_pad: vec4<f32>,
	aurora_color_pad: vec4<f32>,
	fog_color_pad: vec4<f32>,
}
@group(0) @binding(0) var<uniform> u: SkyUniforms;

struct SkyOut {
	@builtin(position) clip: vec4<f32>,
	@location(0) ndc: vec2<f32>,
}

@vertex
fn vs_sky(@builtin(vertex_index) vid: u32) -> SkyOut {
	var pos = array<vec2<f32>, 3>(
		vec2<f32>(-1.0, -1.0),
		vec2<f32>(3.0, -1.0),
		vec2<f32>(-1.0, 3.0),
	);
	let p = pos[vid];
	var out: SkyOut;
	out.clip = vec4<f32>(p, 1.0, 1.0);
	out.ndc = p;
	return out;
}

fn sky_hash21(p: vec2<f32>) -> f32 {
	var q = fract(p * vec2<f32>(123.34, 456.21));
	q = q + dot(q, q + 45.32);
	return fract(q.x * q.y);
}

fn sky_noise(p: vec2<f32>) -> f32 {
	let i = floor(p);
	let f = fract(p);
	let s = f * f * (3.0 - 2.0 * f);
	let a = sky_hash21(i);
	let b = sky_hash21(i + vec2<f32>(1.0, 0.0));
	let c = sky_hash21(i + vec2<f32>(0.0, 1.0));
	let d = sky_hash21(i + vec2<f32>(1.0, 1.0));
	return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

fn sky_fbm(p: vec2<f32>) -> f32 {
	var v = 0.0;
	var a = 0.54;
	var st = p;
	for (var i = 0; i < 4; i = i + 1) {
		v = v + a * sky_noise(st);
		st = st * 2.13 + vec2<f32>(17.1, 9.7);
		a = a * 0.5;
	}
	return v;
}

@fragment
fn fs_sky(in: SkyOut) -> @location(0) vec4<f32> {
	let ray = normalize(
		u.cam_fwd_night.xyz
		+ u.cam_right_tanx.xyz * (in.ndc.x * u.cam_right_tanx.w)
		+ u.cam_up_tany.xyz * (in.ndc.y * u.cam_up_tany.w)
	);
	let h = max(0.0, ray.y);
	let night = u.cam_fwd_night.w;
	let clock = u.zenith_clock.w;

	let horizon = u.horizon_sun_sz.rgb;
	let mid = u.mid_density.rgb;
	let zenith = u.zenith_clock.rgb;

	var col = mix(horizon, mid, smoothstep(0.0, 0.34, h));
	col = mix(col, zenith, smoothstep(0.16, 0.78, h));
	if (ray.y < 0.0) {
		col = mix(horizon, u.fog_color_pad.rgb, clamp(-ray.y * 4.5, 0.0, 1.0));
	}

	if (night > 0.01 && h > 0.01) {
		let sp = ray.xz / (1.0 + h) * 150.0;
		let cell = floor(sp);
		let rnd = sky_hash21(cell);
		let rnd2 = sky_hash21(cell + vec2<f32>(19.3, 7.1));
		let star_d = length(fract(sp) - vec2<f32>(0.25 + 0.5 * rnd, 0.25 + 0.5 * rnd2));
		let star = smoothstep(0.92, 0.995, rnd) * (1.0 - smoothstep(0.0, 0.14, star_d));
		col = col + vec3<f32>(0.80, 0.90, 1.0) * night * star * smoothstep(0.05, 0.22, h);

		let au = ray.x / (0.62 + abs(ray.z));
		let fold = sin(au * 4.2 + clock * 0.15) * 0.09 + sin(au * 9.0 - clock * 0.09) * 0.04;
		let ay = h - 0.32 - fold;
		let curtain = smoothstep(-0.05, 0.04, ay) * exp(-5.8 * max(ay, 0.0));
		let rays = 0.55 + 0.45 * sky_noise(vec2<f32>(au * 22.0 + fold * 4.0, clock * 0.1 + 3.0));
		let aur_col = mix(u.aurora_color_pad.rgb, vec3<f32>(0.36, 0.22, 0.88), smoothstep(0.04, 0.24, ay));
		col = col + aur_col * night * curtain * rays * 1.15;
	}

	let sun_dir = normalize(u.sun_dir_pad.xyz);
	let sun_d = length(ray - sun_dir);
	let sun_sz = u.horizon_sun_sz.w;
	let day_vis = clamp(1.0 - night * 0.9, 0.0, 1.0);
	let halo = (0.34 * exp(-sun_d * 3.4) + 0.58 * exp(-sun_d * 10.0)) * day_vis;
	col = col + u.cloud_glow_pad.rgb * halo;

	let disk = (1.0 - smoothstep(sun_sz * 0.95, sun_sz * 1.03, sun_d)) * day_vis;
	col = mix(col, u.sun_color_pad.rgb, disk);

	let dens = u.mid_density.w;
	if (h > 0.015 && dens > 0.01) {
		let wind = vec2<f32>(0.045, 0.02) * clock;
		let st = ray.xz / (h + 0.16) * 1.85 + wind;
		let wisp = sky_noise(st * 2.2 - wind * 0.4);
		let f = sky_fbm(st + vec2<f32>(wisp * 0.42, -wisp * 0.28));
		let f_sun = sky_fbm(st - sun_dir.xz * 0.18);
		let thresh = 0.62 - dens * 0.22;
		let vol = smoothstep(0.015, 0.14, h) * smoothstep(thresh, thresh + 0.055, f);
		let edge = 1.0 - smoothstep(thresh, thresh + 0.12, f);
		let lit_t = smoothstep(-0.08, 0.24, f - f_sun + 0.12);
		let shade_c = mix(mid, zenith, 0.35);
		var c_col = mix(shade_c, u.cloud_color_pad.rgb, 0.28 + 0.72 * lit_t);
		c_col = c_col + u.cloud_glow_pad.rgb * (edge * 0.35 + exp(-sun_d * 2.4) * 0.42) * day_vis;
		let cloud_alpha = vol * (0.90 - 0.50 * night) * (1.0 - 0.58 * disk);
		col = mix(col, c_col, clamp(cloud_alpha, 0.0, 1.0));
	}

	return vec4<f32>(clamp(col, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}
`;

const SHADER_COLOR_3D_WGSL = `
struct Scene3DUniforms {
	view_proj: mat4x4<f32>,
	cam_eye_fog_start: vec4<f32>,
	sun_dir_fog_end: vec4<f32>,
	sun_light_pad: vec4<f32>,
	amb_sky_pad: vec4<f32>,
	amb_gnd_pad: vec4<f32>,
	fog_color_pad: vec4<f32>,
	horizon_clock: vec4<f32>,
}
@group(0) @binding(0) var<uniform> scene: Scene3DUniforms;

struct VsIn {
	@location(0) pos: vec3<f32>,
	@location(1) normal: vec3<f32>,
	@location(2) color: vec4<f32>,
	@location(3) mat: vec2<f32>,
}
struct VsOut {
	@builtin(position) clip: vec4<f32>,
	@location(0) world_pos: vec3<f32>,
	@location(1) normal: vec3<f32>,
	@location(2) color: vec4<f32>,
	@location(3) mat: vec2<f32>,
}

@vertex
fn vs_color3d(v: VsIn) -> VsOut {
	var out: VsOut;
	out.clip = scene.view_proj * vec4<f32>(v.pos, 1.0);
	out.world_pos = v.pos;
	out.normal = v.normal;
	out.color = v.color;
	out.mat = v.mat;
	return out;
}

@fragment
fn fs_color3d(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4<f32> {
	var n = normalize(in.normal);
	if (!front) {
		n = -n;
	}
	let l = normalize(scene.sun_dir_fog_end.xyz);
	let to_eye = scene.cam_eye_fog_start.xyz - in.world_pos;
	let dist = length(to_eye);
	let v = to_eye / max(dist, 0.0001);

	let hemi = mix(scene.amb_gnd_pad.rgb, scene.amb_sky_pad.rgb, n.y * 0.5 + 0.5);
	let ndotl = max(dot(n, l), 0.0);
	let wrap_diff = clamp(dot(n, l) * 0.55 + 0.45, 0.0, 1.0);
	let diff = mix(wrap_diff, ndotl, 0.65);
	let rim = pow(1.0 - max(dot(n, v), 0.0), 3.2) * 0.14;

	var rgb = in.color.rgb * (hemi * 0.52 + scene.sun_light_pad.rgb * (0.12 + 0.78 * diff)) + scene.amb_sky_pad.rgb * rim;
	let emissive = clamp(in.mat.x, 0.0, 2.0);
	let em_t = clamp(emissive, 0.0, 1.0);
	rgb = mix(rgb, in.color.rgb * (1.0 + max(emissive - 0.8, 0.0) * 0.35), em_t);

	let an = abs(n);
	let grid_uv = select(select(in.world_pos.xy, in.world_pos.zy, an.x > an.z), in.world_pos.xz, an.y > 0.6);
	let grid_freq = max(in.mat.y, 0.0);
	let grid_fw = max(fwidth(grid_uv * grid_freq), vec2<f32>(0.008));

	var alpha = in.color.a;
	if (in.mat.y > 0.5) {
		let g = abs(fract(grid_uv * grid_freq + 0.5) - 0.5);
		let line_x = 1.0 - smoothstep(grid_fw.x * 0.6, grid_fw.x * 1.9, g.x);
		let line_y = 1.0 - smoothstep(grid_fw.y * 0.6, grid_fw.y * 1.9, g.y);
		let grid = max(line_x, line_y);
		let scan = 1.0 - smoothstep(0.0, 0.12, abs(fract(in.world_pos.y * 0.35 - scene.horizon_clock.w * 0.35) - 0.5));
		alpha = clamp(alpha + grid * 0.42 + scan * 0.14, 0.0, 0.96);
		rgb = in.color.rgb * (0.95 + grid * 0.45 + scan * 0.25);
	}

	if (in.mat.y < -0.5) {
		let clock = scene.horizon_clock.w;
		let wave_n = normalize(n + vec3<f32>(
			sin(in.world_pos.x * 1.7 + clock * 1.3) * 0.06,
			0.0,
			cos(in.world_pos.z * 1.9 + clock * 1.1) * 0.06
		));
		let fresnel = pow(1.0 - max(dot(wave_n, v), 0.0), 4.0);
		let sky_refl = mix(scene.fog_color_pad.rgb, scene.horizon_clock.rgb, 0.55);
		let sun_spec = pow(max(dot(reflect(-v, wave_n), l), 0.0), 28.0);
		let shimmer = 0.5 + 0.5 * sin(in.world_pos.x * 3.1 + in.world_pos.z * 2.3 + clock * 2.2);
		rgb = mix(rgb, sky_refl, fresnel * 0.55) + scene.sun_light_pad.rgb * sun_spec * 0.8 + scene.horizon_clock.rgb * shimmer * 0.06;
		alpha = clamp(alpha + fresnel * 0.15, 0.0, 0.92);
	}

	let f_start = scene.cam_eye_fog_start.w;
	let f_end = max(scene.sun_dir_fog_end.w, f_start + 1.0);
	let ft_raw = clamp((dist - f_start) / (f_end - f_start), 0.0, 1.0);
	let ft = ft_raw * ft_raw * (3.0 - 2.0 * ft_raw) * (0.82 - em_t * 0.52);
	let final_rgb = mix(min(rgb, vec3<f32>(1.0)), scene.fog_color_pad.rgb, clamp(ft, 0.0, 0.88));
	return vec4<f32>(final_rgb, alpha);
}
`;

// GLSL ES 3.00 ports of the same three shaders for the WebGL2 backend.
// Camera3D.view_proj outputs WebGPU [0,1] clip z, so the 3D vertex shader
// remaps z into the GL [-1,1] range to keep depth precision and clipping identical.
const SKY_VS_GLSL = `#version 300 es
precision highp float;
out vec2 v_ndc;
void main() {
  vec2 pos[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  vec2 p = pos[gl_VertexID];
  gl_Position = vec4(p, 1.0, 1.0);
  v_ndc = p;
}
`;

const SKY_FS_GLSL = `#version 300 es
precision highp float;
uniform vec4 u_sky[12];
in vec2 v_ndc;
out vec4 o_col;

float sky_hash21(vec2 p) {
  vec2 q = fract(p * vec2(123.34, 456.21));
  q += dot(q, q + 45.32);
  return fract(q.x * q.y);
}

float sky_noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 s = f * f * (3.0 - 2.0 * f);
  float a = sky_hash21(i);
  float b = sky_hash21(i + vec2(1.0, 0.0));
  float c = sky_hash21(i + vec2(0.0, 1.0));
  float d = sky_hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

float sky_fbm(vec2 p) {
  float v = 0.0;
  float a = 0.54;
  vec2 st = p;
  for (int i = 0; i < 4; i++) {
    v += a * sky_noise(st);
    st = st * 2.13 + vec2(17.1, 9.7);
    a *= 0.5;
  }
  return v;
}

void main() {
  vec3 ray = normalize(
    u_sky[2].xyz
    + u_sky[0].xyz * (v_ndc.x * u_sky[0].w)
    + u_sky[1].xyz * (v_ndc.y * u_sky[1].w)
  );
  float h = max(0.0, ray.y);
  float night = u_sky[2].w;
  float clock = u_sky[3].w;

  vec3 horizon = u_sky[5].rgb;
  vec3 mid = u_sky[4].rgb;
  vec3 zenith = u_sky[3].rgb;

  vec3 col = mix(horizon, mid, smoothstep(0.0, 0.34, h));
  col = mix(col, zenith, smoothstep(0.16, 0.78, h));
  if (ray.y < 0.0) {
    col = mix(horizon, u_sky[11].rgb, clamp(-ray.y * 4.5, 0.0, 1.0));
  }

  if (night > 0.01 && h > 0.01) {
    vec2 sp = ray.xz / (1.0 + h) * 150.0;
    vec2 cell = floor(sp);
    float rnd = sky_hash21(cell);
    float rnd2 = sky_hash21(cell + vec2(19.3, 7.1));
    float star_d = length(fract(sp) - vec2(0.25 + 0.5 * rnd, 0.25 + 0.5 * rnd2));
    float star = smoothstep(0.92, 0.995, rnd) * (1.0 - smoothstep(0.0, 0.14, star_d));
    col += vec3(0.80, 0.90, 1.0) * night * star * smoothstep(0.05, 0.22, h);

    float au = ray.x / (0.62 + abs(ray.z));
    float fold = sin(au * 4.2 + clock * 0.15) * 0.09 + sin(au * 9.0 - clock * 0.09) * 0.04;
    float ay = h - 0.32 - fold;
    float curtain = smoothstep(-0.05, 0.04, ay) * exp(-5.8 * max(ay, 0.0));
    float rays = 0.55 + 0.45 * sky_noise(vec2(au * 22.0 + fold * 4.0, clock * 0.1 + 3.0));
    vec3 aur_col = mix(u_sky[10].rgb, vec3(0.36, 0.22, 0.88), smoothstep(0.04, 0.24, ay));
    col += aur_col * night * curtain * rays * 1.15;
  }

  vec3 sun_dir = normalize(u_sky[6].xyz);
  float sun_d = length(ray - sun_dir);
  float sun_sz = u_sky[5].w;
  float day_vis = clamp(1.0 - night * 0.9, 0.0, 1.0);
  float halo = (0.34 * exp(-sun_d * 3.4) + 0.58 * exp(-sun_d * 10.0)) * day_vis;
  col += u_sky[9].rgb * halo;

  float disk = (1.0 - smoothstep(sun_sz * 0.95, sun_sz * 1.03, sun_d)) * day_vis;
  col = mix(col, u_sky[7].rgb, disk);

  float dens = u_sky[4].w;
  if (h > 0.015 && dens > 0.01) {
    vec2 wind = vec2(0.045, 0.02) * clock;
    vec2 st = ray.xz / (h + 0.16) * 1.85 + wind;
    float wisp = sky_noise(st * 2.2 - wind * 0.4);
    float f = sky_fbm(st + vec2(wisp * 0.42, -wisp * 0.28));
    float f_sun = sky_fbm(st - sun_dir.xz * 0.18);
    float thresh = 0.62 - dens * 0.22;
    float vol = smoothstep(0.015, 0.14, h) * smoothstep(thresh, thresh + 0.055, f);
    float edge = 1.0 - smoothstep(thresh, thresh + 0.12, f);
    float lit_t = smoothstep(-0.08, 0.24, f - f_sun + 0.12);
    vec3 shade_c = mix(mid, zenith, 0.35);
    vec3 c_col = mix(shade_c, u_sky[8].rgb, 0.28 + 0.72 * lit_t);
    c_col += u_sky[9].rgb * (edge * 0.35 + exp(-sun_d * 2.4) * 0.42) * day_vis;
    float cloud_alpha = vol * (0.90 - 0.50 * night) * (1.0 - 0.58 * disk);
    col = mix(col, c_col, clamp(cloud_alpha, 0.0, 1.0));
  }

  o_col = vec4(clamp(col, vec3(0.0), vec3(1.0)), 1.0);
}
`;

const SKY_FS_GLSL_FAST = `#version 300 es
precision mediump float;
uniform vec4 u_sky[12];
in vec2 v_ndc;
out vec4 o_col;

float sky_hash21(vec2 p) {
  vec2 q = fract(p * vec2(123.34, 456.21));
  q += dot(q, q + 45.32);
  return fract(q.x * q.y);
}

float sky_noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 s = f * f * (3.0 - 2.0 * f);
  float a = sky_hash21(i);
  float b = sky_hash21(i + vec2(1.0, 0.0));
  float c = sky_hash21(i + vec2(0.0, 1.0));
  float d = sky_hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

float sky_fbm2(vec2 p) {
  return 0.62 * sky_noise(p) + 0.38 * sky_noise(p * 2.13 + vec2(17.1, 9.7));
}

void main() {
  vec3 ray = normalize(
    u_sky[2].xyz
    + u_sky[0].xyz * (v_ndc.x * u_sky[0].w)
    + u_sky[1].xyz * (v_ndc.y * u_sky[1].w)
  );
  float h = max(0.0, ray.y);
  float night = u_sky[2].w;
  float clock = u_sky[3].w;

  vec3 horizon = u_sky[5].rgb;
  vec3 mid = u_sky[4].rgb;
  vec3 zenith = u_sky[3].rgb;

  vec3 col = mix(horizon, mid, smoothstep(0.0, 0.34, h));
  col = mix(col, zenith, smoothstep(0.16, 0.78, h));
  if (ray.y < 0.0) {
    col = mix(horizon, u_sky[11].rgb, clamp(-ray.y * 4.5, 0.0, 1.0));
  }

  if (night > 0.01 && h > 0.01) {
    float au = ray.x / (0.62 + abs(ray.z));
    float fold = sin(au * 4.2 + clock * 0.15) * 0.09;
    float ay = h - 0.32 - fold;
    float curtain = smoothstep(-0.05, 0.04, ay) * exp(-5.8 * max(ay, 0.0));
    vec3 aur_col = mix(u_sky[10].rgb, vec3(0.36, 0.22, 0.88), smoothstep(0.04, 0.24, ay));
    col += aur_col * night * curtain * 0.95;
  }

  vec3 sun_dir = normalize(u_sky[6].xyz);
  float sun_d = length(ray - sun_dir);
  float sun_sz = u_sky[5].w;
  float day_vis = clamp(1.0 - night * 0.9, 0.0, 1.0);
  float halo = (0.34 * exp(-sun_d * 3.4) + 0.58 * exp(-sun_d * 10.0)) * day_vis;
  col += u_sky[9].rgb * halo;

  float disk = (1.0 - smoothstep(sun_sz * 0.95, sun_sz * 1.03, sun_d)) * day_vis;
  col = mix(col, u_sky[7].rgb, disk);

  float dens = u_sky[4].w;
  if (h > 0.015 && dens > 0.01) {
    vec2 wind = vec2(0.045, 0.02) * clock;
    vec2 st = ray.xz / (h + 0.16) * 1.85 + wind;
    float f = sky_fbm2(st);
    float f_sun = sky_noise(st - sun_dir.xz * 0.18);
    float thresh = 0.62 - dens * 0.22;
    float vol = smoothstep(0.015, 0.14, h) * smoothstep(thresh, thresh + 0.06, f);
    float edge = 1.0 - smoothstep(thresh, thresh + 0.12, f);
    float lit_t = smoothstep(-0.08, 0.24, f - f_sun + 0.12);
    vec3 shade_c = mix(mid, zenith, 0.35);
    vec3 c_col = mix(shade_c, u_sky[8].rgb, 0.28 + 0.72 * lit_t);
    c_col += u_sky[9].rgb * (edge * 0.35 + exp(-sun_d * 2.4) * 0.42) * day_vis;
    float cloud_alpha = vol * (0.90 - 0.50 * night) * (1.0 - 0.58 * disk);
    col = mix(col, c_col, clamp(cloud_alpha, 0.0, 1.0));
  }

  o_col = vec4(clamp(col, vec3(0.0), vec3(1.0)), 1.0);
}
`;

const COLOR_3D_VS_GLSL = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec4 a_color;
layout(location = 3) in vec2 a_mat;
uniform mat4 u_view_proj;
out vec3 v_world_pos;
out vec3 v_normal;
out vec4 v_color;
out vec2 v_mat;
void main() {
  vec4 clip = u_view_proj * vec4(a_pos, 1.0);
  clip.z = clip.z * 2.0 - clip.w;
  gl_Position = clip;
  v_world_pos = a_pos;
  v_normal = a_normal;
  v_color = a_color;
  v_mat = a_mat;
}
`;

const COLOR_3D_FS_GLSL = `#version 300 es
precision highp float;
uniform vec4 u_scene[7];
in vec3 v_world_pos;
in vec3 v_normal;
in vec4 v_color;
in vec2 v_mat;
out vec4 o_col;
void main() {
  vec3 n = normalize(v_normal);
  if (!gl_FrontFacing) {
    n = -n;
  }
  vec3 l = normalize(u_scene[1].xyz);
  vec3 to_eye = u_scene[0].xyz - v_world_pos;
  float dist = length(to_eye);
  vec3 v = to_eye / max(dist, 0.0001);

  vec3 hemi = mix(u_scene[4].rgb, u_scene[3].rgb, n.y * 0.5 + 0.5);
  float ndotl = max(dot(n, l), 0.0);
  float wrap_diff = clamp(dot(n, l) * 0.55 + 0.45, 0.0, 1.0);
  float diff = mix(wrap_diff, ndotl, 0.65);
  float rim_b = 1.0 - max(dot(n, v), 0.0);
  float rim = rim_b * rim_b * rim_b * 0.14;

  vec3 rgb = v_color.rgb * (hemi * 0.52 + u_scene[2].rgb * (0.12 + 0.78 * diff)) + u_scene[3].rgb * rim;
  float emissive = clamp(v_mat.x, 0.0, 2.0);
  float em_t = clamp(emissive, 0.0, 1.0);
  rgb = mix(rgb, v_color.rgb * (1.0 + max(emissive - 0.8, 0.0) * 0.35), em_t);

  float alpha = v_color.a;
  if (v_mat.y > 0.5) {
    float freq = v_mat.y;
    vec3 an = abs(n);
    vec2 uv = v_world_pos.xy;
    if (an.y > 0.6) {
      uv = v_world_pos.xz;
    } else if (an.x > an.z) {
      uv = v_world_pos.zy;
    }
    vec2 g = abs(fract(uv * freq + 0.5) - 0.5);
    vec2 fw = max(fwidth(uv * freq), vec2(0.008));
    float line_x = 1.0 - smoothstep(fw.x * 0.6, fw.x * 1.9, g.x);
    float line_y = 1.0 - smoothstep(fw.y * 0.6, fw.y * 1.9, g.y);
    float grid = max(line_x, line_y);
    float scan = 1.0 - smoothstep(0.0, 0.12, abs(fract(v_world_pos.y * 0.35 - u_scene[6].w * 0.35) - 0.5));
    alpha = clamp(alpha + grid * 0.42 + scan * 0.14, 0.0, 0.96);
    rgb = v_color.rgb * (0.95 + grid * 0.45 + scan * 0.25);
  }

  if (v_mat.y < -0.5) {
    float clock = u_scene[6].w;
    vec3 wave_n = normalize(n + vec3(
      sin(v_world_pos.x * 1.7 + clock * 1.3) * 0.06,
      0.0,
      cos(v_world_pos.z * 1.9 + clock * 1.1) * 0.06
    ));
    float fresnel = pow(1.0 - max(dot(wave_n, v), 0.0), 4.0);
    vec3 sky_refl = mix(u_scene[5].rgb, u_scene[6].rgb, 0.55);
    float sun_spec = pow(max(dot(reflect(-v, wave_n), l), 0.0), 28.0);
    float shimmer = 0.5 + 0.5 * sin(v_world_pos.x * 3.1 + v_world_pos.z * 2.3 + clock * 2.2);
    rgb = mix(rgb, sky_refl, fresnel * 0.55) + u_scene[2].rgb * sun_spec * 0.8 + u_scene[6].rgb * shimmer * 0.06;
    alpha = clamp(alpha + fresnel * 0.15, 0.0, 0.92);
  }

  float f_start = u_scene[0].w;
  float f_end = max(u_scene[1].w, f_start + 1.0);
  float ft_raw = clamp((dist - f_start) / (f_end - f_start), 0.0, 1.0);
  float ft = ft_raw * ft_raw * (3.0 - 2.0 * ft_raw) * (0.82 - em_t * 0.52);
  vec3 final_rgb = mix(min(rgb, vec3(1.0)), u_scene[5].rgb, clamp(ft, 0.0, 0.88));
  o_col = vec4(final_rgb, alpha);
}
`;

const HUD_FS_GLSL = QUAD2D_GLSL_FRAG_COMMON + `
uniform int u_blend;
void main() {
  vec4 texel = texture(u_tex, v_uv);
  float mask = quad_mask();
  if (u_blend == ${BLEND_PREMULTIPLIED}) {
    outColor = texel * fill_premultiplied() * mask;
    return;
  }
  vec4 c = texel * fill_straight();
  c.a *= mask;
  if (v_shape_flags.x > 0.5 && c.a <= 0.002) discard;
  if (u_blend == ${BLEND_MULTIPLY} || u_blend == ${BLEND_OPAQUE}) c.rgb *= c.a;
  outColor = c;
}`;

function parseSky3Frame(dv, len) {
  if (len < SKY3_HEADER_BYTES) {
    throw new Error("SKY3 frame too short: " + len + " bytes");
  }
  if (dv.getUint32(0, true) !== SKY3_MAGIC) {
    throw new Error("SKY3 bad magic 0x" + dv.getUint32(0, true).toString(16));
  }
  const version = dv.getUint32(4, true);
  if (version !== SKY3_VERSION) {
    throw new Error("SKY3 unsupported version " + version);
  }
  const f = {
    width: dv.getUint32(8, true),
    height: dv.getUint32(12, true),
    opaqueVCount: dv.getUint32(16, true),
    translucentVCount: dv.getUint32(20, true),
    additiveVCount: dv.getUint32(24, true),
    hudVCount: dv.getUint32(28, true),
    hudRunCount: dv.getUint32(32, true),
    flags: dv.getUint32(36, true),
    staticOpaqueVCount: dv.getUint32(40, true),
  };
  let off = SKY3_HEADER_BYTES;
  f.skyUniformsOff = off; off += SKY3_SKY_UNIFORM_BYTES;
  f.sceneUniformsOff = off; off += SKY3_SCENE_UNIFORM_BYTES;
  f.opaqueOff = off; off += f.opaqueVCount * SKY3_VERT3D_BYTES;
  f.translucentOff = off; off += f.translucentVCount * SKY3_VERT3D_BYTES;
  f.additiveOff = off; off += f.additiveVCount * SKY3_VERT3D_BYTES;
  f.hudVertsOff = off; off += f.hudVCount * SKY3_VERTHUD_BYTES;
  f.hudRunsOff = off; off += f.hudRunCount * SKY3_RUN_BYTES;
  f.staticOpaqueOff = off;
  if ((f.flags & SKY3_FLAG_UPLOAD_STATIC) !== 0) {
    off += f.staticOpaqueVCount * SKY3_VERT3D_BYTES;
  }
  f.hudScissorsOff = (f.flags & SKY3_FLAG_HUD_SCISSOR) !== 0 ? off : -1;
  if (f.hudScissorsOff >= 0) {
    off += f.hudRunCount * SKY3_SCISSOR_BYTES;
  }
  if (off > len) {
    throw new Error("SKY3 frame truncated: need " + off + " bytes, have " + len);
  }
  return f;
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

async function createWebGpuBackend(canvas, options) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("WebGPU requestAdapter returned null");
  const device = await adapter.requestDevice();
  const ctx = canvas.getContext("webgpu");
  if (!ctx) throw new Error("canvas.getContext('webgpu') returned null");
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: "opaque" });

  const hasErrorScope = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
  if (hasErrorScope) device.pushErrorScope("validation");

  const skyModule = device.createShaderModule({ code: SHADER_SKY_DOME_WGSL });
  const colorModule = device.createShaderModule({ code: SHADER_COLOR_3D_WGSL });
  const hudModule = device.createShaderModule({ code: QUAD2D_WGSL });

  const bgLayoutSky = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }],
  });
  const bgLayoutScene = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }],
  });
  const bgLayoutHud = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
    ],
  });
  const layoutSky = device.createPipelineLayout({ bindGroupLayouts: [bgLayoutSky] });
  const layoutScene = device.createPipelineLayout({ bindGroupLayouts: [bgLayoutScene] });
  const layoutHud = device.createPipelineLayout({ bindGroupLayouts: [bgLayoutHud] });

  const skyPipeline = device.createRenderPipeline({
    layout: layoutSky,
    vertex: { module: skyModule, entryPoint: "vs_sky" },
    fragment: { module: skyModule, entryPoint: "fs_sky", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
    depthStencil: {
      format: "depth32float",
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    },
  });

  const vertexLayout3d = {
    arrayStride: SKY3_VERT3D_BYTES,
    attributes: [
      { shaderLocation: 0, offset: 0, format: "float32x3" },
      { shaderLocation: 1, offset: 12, format: "float32x3" },
      { shaderLocation: 2, offset: 24, format: "float32x4" },
      { shaderLocation: 3, offset: 40, format: "float32x2" },
    ],
  };
  const depthStencil = (writeEnabled) => ({
    format: "depth32float",
    depthWriteEnabled: writeEnabled,
    depthCompare: "less",
  });
  const pipe3dOpaque = device.createRenderPipeline({
    layout: layoutScene,
    vertex: { module: colorModule, entryPoint: "vs_color3d", buffers: [vertexLayout3d] },
    fragment: { module: colorModule, entryPoint: "fs_color3d", targets: [{ format, blend: blendStateFromCode(BLEND_ALPHA) }] },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: depthStencil(true),
  });
  const pipe3dTranslucent = device.createRenderPipeline({
    layout: layoutScene,
    vertex: { module: colorModule, entryPoint: "vs_color3d", buffers: [vertexLayout3d] },
    fragment: { module: colorModule, entryPoint: "fs_color3d", targets: [{ format, blend: blendStateFromCode(BLEND_ALPHA) }] },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: depthStencil(false),
  });
  const pipe3dAdditive = device.createRenderPipeline({
    layout: layoutScene,
    vertex: { module: colorModule, entryPoint: "vs_color3d", buffers: [vertexLayout3d] },
    fragment: { module: colorModule, entryPoint: "fs_color3d", targets: [{ format, blend: blendStateFromCode(BLEND_ADDITIVE) }] },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: depthStencil(false),
  });

  const hudPipelines = BLEND_CODES.map((code) => device.createRenderPipeline({
    layout: layoutHud,
    vertex: { module: hudModule, entryPoint: "vs_2d", buffers: [{ arrayStride: SKY3_VERTHUD_BYTES, attributes: VERT_ATTRIBUTES }] },
    fragment: { module: hudModule, entryPoint: quadFragmentEntry(code), targets: [{ format, blend: blendStateFromCode(code) }] },
    primitive: { topology: "triangle-list" },
  }));

  if (hasErrorScope) {
    const validationErr = await device.popErrorScope();
    if (validationErr) {
      if (typeof device.destroy === "function") device.destroy();
      throw new Error(`WebGPU pipeline validation failed: ${validationErr.message || validationErr}`);
    }
  }

  const skyUniformBuf = device.createBuffer({
    size: SKY3_SKY_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const sceneUniformBuf = device.createBuffer({
    size: SKY3_SCENE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const bgSky = device.createBindGroup({
    layout: bgLayoutSky,
    entries: [{ binding: 0, resource: { buffer: skyUniformBuf } }],
  });
  const bgScene = device.createBindGroup({
    layout: bgLayoutScene,
    entries: [{ binding: 0, resource: { buffer: sceneUniformBuf } }],
  });

  const samplerLinear = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  const samplerNearest = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
  const textures = new Map();

  function uploadTexture(texId, width, height, rgbaBytes, nearest) {
    const old = textures.get(texId);
    if (old) old.texture.destroy();
    const texture = device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture }, rgbaBytes, { bytesPerRow: width * 4 }, [width, height]);
    const bindGroup = device.createBindGroup({
      layout: bgLayoutHud,
      entries: [
        { binding: 0, resource: texture.createView() },
        { binding: 1, resource: nearest ? samplerNearest : samplerLinear },
      ],
    });
    textures.set(texId, { texture, bindGroup });
  }

  uploadTexture(TEX_WHITE, 1, 1, new Uint8Array([255, 255, 255, 255]), false);

  let vbuf3d = null;
  let vbuf3dSize = 0;
  let vbufStatic3d = null;
  let vbufStatic3dSize = 0;
  let staticOpaqueVCount = 0;
  let vbufHud = null;
  let vbufHudSize = 0;
  let depthTexture = null;

  function ensureStaticBuffer(staticBytes) {
    if (staticBytes > vbufStatic3dSize) {
      if (vbufStatic3d) vbufStatic3d.destroy();
      vbufStatic3dSize = Math.max(staticBytes, 48);
      vbufStatic3d = device.createBuffer({ size: vbufStatic3dSize, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
  }

  function ensureVertexBuffers(total3dBytes, hudBytes) {
    if (total3dBytes > vbuf3dSize) {
      if (vbuf3d) vbuf3d.destroy();
      vbuf3dSize = Math.max(total3dBytes * 2, 48);
      vbuf3d = device.createBuffer({ size: vbuf3dSize, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    if (hudBytes > vbufHudSize) {
      if (vbufHud) vbufHud.destroy();
      vbufHudSize = Math.max(hudBytes * 2, SKY3_VERTHUD_BYTES);
      vbufHud = device.createBuffer({ size: vbufHudSize, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
  }

  function ensureDepth(w, h) {
    if (depthTexture && depthTexture.width === w && depthTexture.height === h) return;
    if (depthTexture) depthTexture.destroy();
    depthTexture = device.createTexture({
      size: [w, h],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
  }

  function resize(w, h) {
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    if (depthTexture) {
      depthTexture.destroy();
      depthTexture = null;
    }
  }

  function renderFrame(memoryBuffer, ptr, len) {
    const dv = new DataView(memoryBuffer, ptr, len);
    const f = parseSky3Frame(dv, len);
    if (canvas.width !== f.width || canvas.height !== f.height) resize(f.width, f.height);
    const bytes = new Uint8Array(memoryBuffer, ptr, len);

    device.queue.writeBuffer(skyUniformBuf, 0, bytes, f.skyUniformsOff, SKY3_SKY_UNIFORM_BYTES);
    device.queue.writeBuffer(sceneUniformBuf, 0, bytes, f.sceneUniformsOff, SKY3_SCENE_UNIFORM_BYTES);

    const total3d = f.opaqueVCount + f.translucentVCount + f.additiveVCount;
    const total3dBytes = total3d * SKY3_VERT3D_BYTES;
    const hudBytes = f.hudVCount * SKY3_VERTHUD_BYTES;
    ensureVertexBuffers(total3dBytes, hudBytes);
    if (total3dBytes > 0) {
      device.queue.writeBuffer(vbuf3d, 0, bytes, f.opaqueOff, total3dBytes);
    }
    if ((f.flags & SKY3_FLAG_UPLOAD_STATIC) !== 0) {
      staticOpaqueVCount = f.staticOpaqueVCount;
      const staticBytes = staticOpaqueVCount * SKY3_VERT3D_BYTES;
      if (staticBytes > 0) {
        ensureStaticBuffer(staticBytes);
        device.queue.writeBuffer(vbufStatic3d, 0, bytes, f.staticOpaqueOff, staticBytes);
      }
    }
    if (hudBytes > 0) {
      device.queue.writeBuffer(vbufHud, 0, bytes, f.hudVertsOff, hudBytes);
    }

    const drawStatic = (f.flags & SKY3_FLAG_DRAW_STATIC) !== 0 && staticOpaqueVCount > 0 && vbufStatic3d;
    const view = ctx.getCurrentTexture().createView();
    const clearR = dv.getFloat32(f.skyUniformsOff + 80, true);
    const clearG = dv.getFloat32(f.skyUniformsOff + 84, true);
    const clearB = dv.getFloat32(f.skyUniformsOff + 88, true);
    const enc = device.createCommandEncoder();

    ensureDepth(f.width, f.height);
    const pass3d = enc.beginRenderPass({
      colorAttachments: [{
        view,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: clearR, g: clearG, b: clearB, a: 1 },
      }],
      depthStencilAttachment: {
        view: depthTexture.createView(),
        depthLoadOp: "clear",
        depthStoreOp: "store",
        depthClearValue: 1.0,
      },
    });
    if (drawStatic || f.opaqueVCount > 0) {
      pass3d.setPipeline(pipe3dOpaque);
      pass3d.setBindGroup(0, bgScene);
      if (drawStatic) {
        pass3d.setVertexBuffer(0, vbufStatic3d);
        pass3d.draw(staticOpaqueVCount, 1, 0, 0);
      }
      if (f.opaqueVCount > 0) {
        pass3d.setVertexBuffer(0, vbuf3d);
        pass3d.draw(f.opaqueVCount, 1, 0, 0);
      }
    }
    pass3d.setPipeline(skyPipeline);
    pass3d.setBindGroup(0, bgSky);
    pass3d.draw(3);
    if (f.translucentVCount > 0 || f.additiveVCount > 0) {
      pass3d.setVertexBuffer(0, vbuf3d);
      pass3d.setBindGroup(0, bgScene);
      if (f.translucentVCount > 0) {
        pass3d.setPipeline(pipe3dTranslucent);
        pass3d.draw(f.translucentVCount, 1, f.opaqueVCount, 0);
      }
      if (f.additiveVCount > 0) {
        pass3d.setPipeline(pipe3dAdditive);
        pass3d.draw(f.additiveVCount, 1, f.opaqueVCount + f.translucentVCount, 0);
      }
    }
    pass3d.end();

    if (f.hudRunCount > 0 && f.hudVCount > 0) {
      const passHud = enc.beginRenderPass({
        colorAttachments: [{ view, loadOp: "load", storeOp: "store" }],
      });
      passHud.setVertexBuffer(0, vbufHud);
      const white = textures.get(TEX_WHITE);
      let scissorApplied = false;
      for (let i = 0; i < f.hudRunCount; i++) {
        const ro = f.hudRunsOff + i * SKY3_RUN_BYTES;
        const firstVert = dv.getUint32(ro, true);
        const vertCount = dv.getUint32(ro + 4, true);
        const texId = dv.getUint32(ro + 8, true);
        const blendCode = dv.getUint32(ro + 12, true);
        if (vertCount === 0) continue;
        if (f.hudScissorsOff >= 0) {
          const so = f.hudScissorsOff + i * SKY3_SCISSOR_BYTES;
          const sx = dv.getUint32(so, true);
          const sy = dv.getUint32(so + 4, true);
          const sw = dv.getUint32(so + 8, true);
          const sh = dv.getUint32(so + 12, true);
          if (sw > 0 && sh > 0) {
            const cx = Math.min(Math.max(0, sx), f.width);
            const cy = Math.min(Math.max(0, sy), f.height);
            const cw = Math.min(Math.max(0, sw), f.width - cx);
            const ch = Math.min(Math.max(0, sh), f.height - cy);
            passHud.setScissorRect(cx, cy, cw, ch);
            scissorApplied = true;
          } else if (scissorApplied) {
            passHud.setScissorRect(0, 0, f.width, f.height);
            scissorApplied = false;
          }
        }
        const tex = textures.get(texId) || white;
        passHud.setPipeline(hudPipelines[blendCode]);
        passHud.setBindGroup(0, tex.bindGroup);
        passHud.draw(vertCount, 1, firstVert, 0);
      }
      passHud.end();
    }

    device.queue.submit([enc.finish()]);
  }

  function destroy() {
    if (vbuf3d) vbuf3d.destroy();
    if (vbufStatic3d) vbufStatic3d.destroy();
    if (vbufHud) vbufHud.destroy();
    if (depthTexture) depthTexture.destroy();
    for (const t of textures.values()) t.texture.destroy();
    textures.clear();
    skyUniformBuf.destroy();
    sceneUniformBuf.destroy();
    device.destroy();
  }

  return { backend: "webgpu", uploadTexture, renderFrame, resize, destroy };
}

function createWebGl2Backend(canvas, options) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: true,
    stencil: false,
    preserveDrawingBuffer: false,
  });
  if (!gl) throw new Error("WebGL2 not supported");

  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error("shader compile failed: " + log);
    }
    return sh;
  }

  function createProgram(vsSrc, fsSrc) {
    const vs = compileShader(gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error("program link failed: " + gl.getProgramInfoLog(prog));
    }
    return prog;
  }

  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  const rendererName = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "") : "";
  const isSoftware = /swiftshader|llvmpipe|software|microsoft basic/i.test(rendererName);

  const progSky = createProgram(SKY_VS_GLSL, isSoftware ? SKY_FS_GLSL_FAST : SKY_FS_GLSL);
  const prog3d = createProgram(COLOR_3D_VS_GLSL, COLOR_3D_FS_GLSL);
  const progHud = createProgram(QUAD2D_GLSL_VERT, HUD_FS_GLSL);

  const uSky = gl.getUniformLocation(progSky, "u_sky[0]");
  const uViewProj = gl.getUniformLocation(prog3d, "u_view_proj");
  const uScene = gl.getUniformLocation(prog3d, "u_scene[0]");
  const uTex = gl.getUniformLocation(progHud, "u_tex");
  const uFlipY = gl.getUniformLocation(progHud, "u_flip_y");
  const uBlend = gl.getUniformLocation(progHud, "u_blend");

  const vaoSky = gl.createVertexArray();
  const vao3d = gl.createVertexArray();
  const vaoStatic3d = gl.createVertexArray();
  const vaoHud = gl.createVertexArray();
  const vbo3d = gl.createBuffer();
  const vboStatic3d = gl.createBuffer();
  const vboHud = gl.createBuffer();
  let staticOpaqueVCount = 0;

  function bind3dLayout(vao, vbo) {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, SKY3_VERT3D_BYTES, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, SKY3_VERT3D_BYTES, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, SKY3_VERT3D_BYTES, 24);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, SKY3_VERT3D_BYTES, 40);
  }
  bind3dLayout(vao3d, vbo3d);
  bind3dLayout(vaoStatic3d, vboStatic3d);

  gl.bindVertexArray(vaoHud);
  gl.bindBuffer(gl.ARRAY_BUFFER, vboHud);
  bindGlQuadAttributes(gl);
  gl.bindVertexArray(null);

  const textures = new Map();

  function uploadTexture(texId, width, height, rgbaBytes, nearest) {
    const old = textures.get(texId);
    if (old) gl.deleteTexture(old.tex);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgbaBytes);
    const filter = nearest ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    textures.set(texId, { tex });
  }

  uploadTexture(TEX_WHITE, 1, 1, new Uint8Array([255, 255, 255, 255]), false);

  let vbo3dSize = 0;
  let vboHudSize = 0;
  const skyFloats = new Float32Array(48);
  const viewProjFloats = new Float32Array(16);
  const sceneFloats = new Float32Array(28);

  function readFloats(dst, bytes, off, byteLen) {
    new Uint8Array(dst.buffer).set(bytes.subarray(off, off + byteLen));
  }

  function uploadArrayBuffer(vbo, curSize, bytes, off, byteLen) {
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    let size = curSize;
    if (byteLen > size) {
      size = Math.max(byteLen * 2, 64);
      gl.bufferData(gl.ARRAY_BUFFER, size, gl.STREAM_DRAW);
    } else {
      gl.bufferData(gl.ARRAY_BUFFER, size, gl.STREAM_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, bytes.subarray(off, off + byteLen));
    return size;
  }

  function resize(w, h) {
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
  }

  function renderFrame(memoryBuffer, ptr, len) {
    const dv = new DataView(memoryBuffer, ptr, len);
    const f = parseSky3Frame(dv, len);
    if (canvas.width !== f.width || canvas.height !== f.height) resize(f.width, f.height);
    const bytes = new Uint8Array(memoryBuffer, ptr, len);
    gl.viewport(0, 0, f.width, f.height);

    if ((f.flags & SKY3_FLAG_UPLOAD_STATIC) !== 0) {
      staticOpaqueVCount = f.staticOpaqueVCount;
      const staticBytes = staticOpaqueVCount * SKY3_VERT3D_BYTES;
      gl.bindBuffer(gl.ARRAY_BUFFER, vboStatic3d);
      if (staticBytes > 0) {
        gl.bufferData(gl.ARRAY_BUFFER, bytes.subarray(f.staticOpaqueOff, f.staticOpaqueOff + staticBytes), gl.STATIC_DRAW);
      }
    }

    const clearR = dv.getFloat32(f.skyUniformsOff + 80, true);
    const clearG = dv.getFloat32(f.skyUniformsOff + 84, true);
    const clearB = dv.getFloat32(f.skyUniformsOff + 88, true);

    const drawStatic = (f.flags & SKY3_FLAG_DRAW_STATIC) !== 0 && staticOpaqueVCount > 0;
    const total3d = f.opaqueVCount + f.translucentVCount + f.additiveVCount;
    const total3dBytes = total3d * SKY3_VERT3D_BYTES;
    if (total3d > 0) {
      vbo3dSize = uploadArrayBuffer(vbo3d, vbo3dSize, bytes, f.opaqueOff, total3dBytes);
    }

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.clearColor(clearR, clearG, clearB, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    if (drawStatic || total3d > 0) {
      gl.useProgram(prog3d);
      readFloats(viewProjFloats, bytes, f.sceneUniformsOff, 64);
      readFloats(sceneFloats, bytes, f.sceneUniformsOff + 64, SKY3_SCENE_UNIFORM_BYTES - 64);
      gl.uniformMatrix4fv(uViewProj, false, viewProjFloats);
      gl.uniform4fv(uScene, sceneFloats);
      if (drawStatic || f.opaqueVCount > 0) {
        gl.disable(gl.BLEND);
        gl.depthMask(true);
        if (drawStatic) {
          gl.bindVertexArray(vaoStatic3d);
          gl.drawArrays(gl.TRIANGLES, 0, staticOpaqueVCount);
        }
        if (f.opaqueVCount > 0) {
          gl.bindVertexArray(vao3d);
          gl.drawArrays(gl.TRIANGLES, 0, f.opaqueVCount);
        }
      }
    }

    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.disable(gl.BLEND);
    gl.useProgram(progSky);
    readFloats(skyFloats, bytes, f.skyUniformsOff, SKY3_SKY_UNIFORM_BYTES);
    gl.uniform4fv(uSky, skyFloats);
    gl.bindVertexArray(vaoSky);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (f.translucentVCount > 0 || f.additiveVCount > 0) {
      gl.depthFunc(gl.LESS);
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.useProgram(prog3d);
      gl.bindVertexArray(vao3d);
      if (f.translucentVCount > 0) {
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, f.opaqueVCount, f.translucentVCount);
      }
      if (f.additiveVCount > 0) {
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE);
        gl.drawArrays(gl.TRIANGLES, f.opaqueVCount + f.translucentVCount, f.additiveVCount);
      }
    }
    gl.depthMask(true);

    const hudBytes = f.hudVCount * SKY3_VERTHUD_BYTES;
    if (f.hudRunCount > 0 && f.hudVCount > 0) {
      vboHudSize = uploadArrayBuffer(vboHud, vboHudSize, bytes, f.hudVertsOff, hudBytes);
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(progHud);
      gl.uniform1i(uTex, 0);
      gl.uniform1f(uFlipY, 1.0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindVertexArray(vaoHud);
      const white = textures.get(TEX_WHITE);
      let scissorEnabled = false;
      for (let i = 0; i < f.hudRunCount; i++) {
        const ro = f.hudRunsOff + i * SKY3_RUN_BYTES;
        const firstVert = dv.getUint32(ro, true);
        const vertCount = dv.getUint32(ro + 4, true);
        const texId = dv.getUint32(ro + 8, true);
        const blendCode = dv.getUint32(ro + 12, true);
        if (vertCount === 0) continue;
        if (f.hudScissorsOff >= 0) {
          const so = f.hudScissorsOff + i * SKY3_SCISSOR_BYTES;
          const sx = dv.getUint32(so, true);
          const sy = dv.getUint32(so + 4, true);
          const sw = dv.getUint32(so + 8, true);
          const sh = dv.getUint32(so + 12, true);
          if (sw > 0 && sh > 0) {
            const cx = Math.min(Math.max(0, sx), f.width);
            const cy = Math.min(Math.max(0, sy), f.height);
            const cw = Math.min(Math.max(0, sw), f.width - cx);
            const ch = Math.min(Math.max(0, sh), f.height - cy);
            if (!scissorEnabled) {
              gl.enable(gl.SCISSOR_TEST);
              scissorEnabled = true;
            }
            gl.scissor(cx, f.height - cy - ch, cw, ch);
          } else if (scissorEnabled) {
            gl.disable(gl.SCISSOR_TEST);
            scissorEnabled = false;
          }
        }
        const tex = textures.get(texId) || white;
        gl.bindTexture(gl.TEXTURE_2D, tex.tex);
        gl.uniform1i(uBlend, blendCode);
        applyGlBlendState(gl, blendStateFromCode(blendCode));
        gl.drawArrays(gl.TRIANGLES, firstVert, vertCount);
      }
      if (scissorEnabled) {
        gl.disable(gl.SCISSOR_TEST);
      }
    }

    gl.bindVertexArray(null);
  }

  function destroy() {
    for (const t of textures.values()) gl.deleteTexture(t.tex);
    textures.clear();
    gl.deleteBuffer(vbo3d);
    gl.deleteBuffer(vboStatic3d);
    gl.deleteBuffer(vboHud);
    gl.deleteVertexArray(vaoSky);
    gl.deleteVertexArray(vao3d);
    gl.deleteVertexArray(vaoStatic3d);
    gl.deleteVertexArray(vaoHud);
    gl.deleteProgram(progSky);
    gl.deleteProgram(prog3d);
    gl.deleteProgram(progHud);
    const ext = gl.getExtension("WEBGL_lose_context");
    if (ext) ext.loseContext();
  }

  return { backend: "webgl2", isSoftware, uploadTexture, renderFrame, resize, destroy };
}

function uploadFontAtlas(renderer, exports) {
  if (!exports || typeof exports.font_atlas_ptr !== "function") return false;
  if (typeof exports.font_atlas_width !== "function" || typeof exports.font_atlas_height !== "function") return false;
  if (!exports.memory) return false;
  const ptr = exports.font_atlas_ptr() >>> 0;
  const w = exports.font_atlas_width() >>> 0;
  const h = exports.font_atlas_height() >>> 0;
  if (ptr === 0 || w === 0 || h === 0) return false;
  const bytes = new Uint8Array(exports.memory.buffer, ptr, w * h * 4);
  renderer.uploadTexture(TEX_FONT, w, h, bytes, true);
  return true;
}

export async function createBloodyWeb3DRenderer(canvas, options = {}) {
  let renderer = null;
  if (options.webgpu !== false && typeof navigator !== "undefined" && navigator.gpu) {
    try {
      renderer = await createWebGpuBackend(canvas, options);
    } catch (err) {
      if (options.webgpu === true) throw err;
      renderer = null;
    }
  }
  if (!renderer) {
    renderer = createWebGl2Backend(canvas, options);
  }
  if (options.exports) {
    uploadFontAtlas(renderer, options.exports);
  }
  return renderer;
}

export function attachBloodyInput(canvas, options = {}) {
  const exports = options.exports || null;
  const pointerLock = options.pointerLock !== false;
  const overlaySelector = options.overlaySelector || "";
  const keys = new Set();
  const mouseButtons = new Set();
  let mouseDX = 0;
  let mouseDY = 0;
  let scrollDelta = 0;
  let locked = false;

  const GAME_KEYS = new Set([
    "Space", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  ]);

  function onKeyDown(e) {
    if (isDomKeyEvent(e, overlaySelector)) return;
    keys.add(e.code);
    if (options.captureKeys !== false && GAME_KEYS.has(e.code)) {
      if (locked || e.target === canvas || (typeof document !== "undefined" && e.target === document.body)) {
        e.preventDefault();
      }
    }
  }
  function onKeyUp(e) {
    if (!keys.has(e.code) && isDomKeyEvent(e, overlaySelector)) return;
    keys.delete(e.code);
  }
  function onBlur() {
    keys.clear();
    mouseButtons.clear();
  }
  function onVisibilityChange() {
    if (typeof document !== "undefined" && document.hidden) {
      keys.clear();
      mouseButtons.clear();
    }
  }
  function requestLock() {
    if (!pointerLock || locked) return;
    try {
      const p = canvas.requestPointerLock();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (err) {
      // Browser refused the lock (for example the post-ESC cooldown). Ignore.
    }
  }
  function onMouseDown(e) {
    mouseButtons.add(e.button);
    if (e.target === canvas) requestLock();
  }
  function onMouseUp(e) {
    mouseButtons.delete(e.button);
  }
  function onMouseMove(e) {
    if (locked || e.target === canvas) {
      mouseDX += e.movementX || 0;
      mouseDY += e.movementY || 0;
    }
  }
  function onWheel(e) {
    e.preventDefault();
    // Wheel up reports +1 like native button 4, wheel down -1 like button 5.
    scrollDelta -= Math.sign(e.deltaY);
  }
  function onContextMenu(e) {
    if (options.preventContextMenu !== false) e.preventDefault();
  }
  function onPointerLockChange() {
    locked = document.pointerLockElement === canvas;
    mouseDX = 0;
    mouseDY = 0;
  }

  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onBlur);
  document.addEventListener("visibilitychange", onVisibilityChange);
  document.addEventListener("mousedown", onMouseDown);
  document.addEventListener("mouseup", onMouseUp);
  document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("pointerlockchange", onPointerLockChange);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", onContextMenu);

  function pollGamepads() {
    let pads = [];
    if (typeof navigator !== "undefined" && typeof navigator.getGamepads === "function") {
      try {
        pads = navigator.getGamepads() || [];
      } catch (_) {}
    }
    const out = [];
    for (let slot = 0; slot < 4; slot++) {
      const gp = pads[slot] || null;
      const st = readBrowserGamepad(gp);
      out.push(st);
      if (exports && typeof exports.set_gamepad === "function") {
        exports.set_gamepad(slot, st.connected, st.buttons, st.lx, st.ly, st.rx, st.ry, st.lt, st.rt);
      }
      if (gp && gp.vibrationActuator && exports && typeof exports.pop_rumble_ms === "function") {
        const ms = exports.pop_rumble_ms(slot) >>> 0;
        if (ms > 0) {
          const strong = typeof exports.rumble_low === "function" ? exports.rumble_low(slot) : 0.5;
          const weak = typeof exports.rumble_high === "function" ? exports.rumble_high(slot) : 0.5;
          gp.vibrationActuator.playEffect("dual-rumble", {
            startDelay: 0,
            duration: ms,
            strongMagnitude: Math.max(0, Math.min(1, strong)),
            weakMagnitude: Math.max(0, Math.min(1, weak)),
          }).catch(() => {});
        }
      }
    }
    return out;
  }

  function destroy() {
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    document.removeEventListener("mousedown", onMouseDown);
    document.removeEventListener("mouseup", onMouseUp);
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("pointerlockchange", onPointerLockChange);
    canvas.removeEventListener("wheel", onWheel);
    canvas.removeEventListener("contextmenu", onContextMenu);
    if (locked && document.exitPointerLock) document.exitPointerLock();
  }

  return {
    keys,
    mouseButtons,
    get locked() { return locked; },
    get mouseDX() { return mouseDX; },
    get mouseDY() { return mouseDY; },
    get scrollDelta() { return scrollDelta; },
    consumeMouseDelta() {
      const d = { dx: mouseDX, dy: mouseDY };
      mouseDX = 0;
      mouseDY = 0;
      return d;
    },
    consumeScrollDelta() {
      const s = scrollDelta;
      scrollDelta = 0;
      return s;
    },
    requestLock,
    exitLock() {
      if (locked && document.exitPointerLock) document.exitPointerLock();
    },
    pollGamepads,
    destroy,
  };
}
