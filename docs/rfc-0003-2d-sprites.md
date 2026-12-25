# RFC 0003: 2D sprite runtime and authoring pipeline

Status: accepted
Target toolchain: Blood `v0.0.22`

This RFC specifies Bloody's 2D sprite runtime (`pkg/sprite`), CPU-only 2D sprite authoring core (`pkg/sprite_author`), native authoring CLI and Studio host (`pkg/sprite_author_native`), Python authoring SDK (`pkg/sprite_author/sdk/bloody_sprite.py`), and the minimal core 2D rendering changes required in `pkg/gpu_api`, `pkg/render`, `pkg/tilemap`, and `pkg/platform_wasm`.

## Design constraints

- **Lean core.** Games that omit sprites or 2D authoring link zero code from `pkg/sprite`, `pkg/sprite_author`, or `pkg/sprite_author_native`.
- **Zero-unsafe capabilities.** `pkg/sprite` and `pkg/sprite_author` declare `caps: []` (`pkg/sprite_author` uses `test_caps: [.Scheduler]` for `PoolTasks` tests) and contain no `unsafe` code. `pkg/sprite_author_native` is CPU-only with zero `gpu_native` dependency and zero FFI.
- **No legacy fallbacks.** Moving `Camera2D` into `pkg/render` and adding per-texture `SamplerMode` updates all callers across the repository rather than keeping dual types or fallback paths.
- **Per-target determinism.** CPU rasterization, atlas packing, and sprite stepping are deterministic on a given target. Baked sprite sheet PNGs and manifests are committed build outputs.

## 1. Phase 1: Core 2D rendering and WebAssembly fixes

### Per-texture `SamplerMode`

`gpu_api.SamplerMode` defines `NearestRepeat`, `LinearRepeat`, `LinearClamp`, `NearestClamp`, and `ComparisonLessEqual`. Previously, 2D texture registration hardcoded `bind_sampler(..., true)` (native `LinearRepeat`), which bleeds texels across sprite sheet borders and blurs pixel art.

- Each 2D texture registered in `render.RenderWorld` or `render.Batch2DCache` carries a `gpu_api.SamplerMode`, defaulting to `gpu_api.SamplerMode.LinearClamp`. `TEX_FONT` defaults to `NearestClamp`.
- `Batch2DCache.register_texture` and `Batch2DCache.bind_texture_slot` accept `SamplerMode` via `register_texture_with_sampler` and `bind_texture_slot_with_sampler` (with the short forms defaulting to `LinearClamp`), binding through `Gpu.bind_sampler_mode`.
- `Batch2DCache.register_texture` fixes the unified WebAssembly re-upload bug: when the slot already owns a texture of matching `(width, height)`, it writes directly into the existing texture and updates the bind group if the sampler changed; when dimensions differ, it destroys the old texture before creating the replacement so `bloody_webgpu.js` never deletes the newly created slot.
- The legacy 2D WebAssembly pull ABI adds `WASM_OP_SET_TEX_SAMPLER` (opcode `50`, payload `(tex_id: u32, sampler_mode: u32)`), handled in both WebGL2 and WebGPU paths of `bloody_web2d.js` and the legacy 2D path of `bloody_webgpu.js`.
- WebGL2 sets `TEXTURE_MIN_FILTER`, `TEXTURE_MAG_FILTER`, `TEXTURE_WRAP_S`, and `TEXTURE_WRAP_T` from `SamplerMode` and disables mipmap generation for 2D textures.

### Shared `render.Camera2D` with `pixel_snap`

`tilemap.Camera2D` moves into `pkg/render` as `render.Camera2D`, and `render.RenderWorld` stores `camera_2d: render.Camera2D` next to `camera_3d`. `pkg/tilemap` and all callers use `render.Camera2D` directly.

`render.Camera2D` adds `pixel_snap: bool = false`. When `pixel_snap` is true and `rot_rad == 0.0`, `world_to_ndc` snaps the camera position in top-left screen pixel coordinates so odd viewport dimensions do not land on half pixels. Pixel-art views should pair `pixel_snap: true` with an integer `zoom` (1.0, 2.0, 3.0, ...).

## 2. Phase 2: `pkg/sprite` runtime (`caps: []`)

`pkg/sprite` depends only on `ecs`, `spatial`, `assets`, `gpu_api`, `render`, `agent`, and `plugin`. It omits `physics2d`, rasterizers, 2D IK, and PNG encoding.

### Strict `bloody.spritesheet/1` manifest and Aseprite importer

- Manifest JSON uses `"schema": "bloody.spritesheet/1"` and `"filter": "nearest" | "linear"`, mapping to `gpu_api.SamplerMode.NearestClamp` and `gpu_api.SamplerMode.LinearClamp`.
- Decoding rejects unknown fields explicitly rather than silently ignoring them.
- Each frame records trimmed atlas `frame` (`x`, `y`, `w`, `h`), `spriteSourceSize` (`x`, `y`, `w`, `h`), `sourceSize` (`w`, `h`), `pivot` (`x`, `y`), `duration_ms`, tagged `boxes` (`tag`, `x`, `y`, `w`, `h` covering both `hit` and `hurt` boxes), named 2D `sockets` (`name`, `x`, `y`, `rot_deg`), and frame-keyed `events` (`Vec<str>`).
- Each named clip records `frames: Vec<u32>`, `loop: bool`, `facing: str` (`"right"` or `"left"`), and `travel_px: f32` (matching `anim.AnimClip.root_motion`, so games derive horizontal speed from `travel_px / clip_duration_s`).
- `sprite.import_aseprite_json` converts both Aseprite hash (`frames: {...}`, `loop`) and array (`frames: [...]`, `repeat`) exports into `sprite.SpriteSheet`.

### Typed ECS runtime API and host upload

Because `plugin.Plugin.extract` receives only `(p, mut rw)` and `PluginCtx.world` is JSON, `pkg/sprite` exposes concrete table functions matching RFC 0001:

- `sprite.step_players(entities, mut players, library, dt_ms)` advances `SpritePlayer` columns and emits `sprite.SpriteFrameEvent` for every frame crossed during `dt_ms`, so long ticks never skip hit frames or events.
- `sprite.extract_sprites(entities, positions, players, library, cam, mut rw)` emits `render.Quad2D` via `render.Camera2D`, handling `flip_x` around the frame pivot. When `cam.pixel_snap` is true, the sheet uses `NearestClamp`, and rotation is zero, extraction rounds only the sprite pivot in top-left pixel coordinates; `LinearClamp` and rotated sprites stay unrounded.
- `sprite.query_boxes_world` and `sprite.query_socket_world` return world-space `spatial.Aabb2D` and `sprite.SocketPose2D`, respecting `flip_x`, `scale`, rotation, and pivot.
- `sprite.upload_sheet(mut cache, slot_id, tex, filter)` uploads a sheet RGBA buffer into reserved `Batch2DCache` texture slots `512..=999` (disjoint from `RenderWorld.register_texture` IDs `100..511` and WASM auto IDs `1000+`), surviving per-frame `RenderWorld` rebuilds.
- `sprite.SpritePlugin` implements `plugin.Plugin`, owns a `sprite.SheetLibrary`, and provides a read-only Studio inspector contribution.

Runtime 2D skeletal rendering, normal-map and palette-LUT slots, and hit-flash shaders are deferred from v1. Palette variants bake separate sheets; `flip_x` mirrors baked lighting, with separate left-facing clips available when directional lighting must stay fixed.

## 3. Phase 3: `pkg/sprite_author`, `pkg/sprite_author_native`, and Python SDK

### Division of labor

- **Python SDK (`pkg/sprite_author/sdk/bloody_sprite.py`):** builds `bloody.sprite/1` JSON documents and provides plain-Python helpers for 2-bone 2D IK, heel/toe foot roll, periodic damped spring chains (capes, plumes, hair), parametric vertex warps, and Catmull-Rom spline flattening.
- **Blood core (`pkg/sprite_author`, `caps: []`):** strict schema validation (rejecting unknown fields and bad references), dual CPU rasterizer feeding one 1-bit sample-mask compositor, multi-core frame baking over `std.tasks.PoolTasks`, trimmed atlas packing, APNG and contact-sheet filmstrip encoding (reusing `render.zlib_compress_deflate` and `render.png_crc32`), and the six-check audit suite.
- **Native CLI and Studio host (`pkg/sprite_author_native`):** zero `gpu_native` dependency and zero FFI. Provides `validate`, `render`, `audit`, `pack`, `build`, and `serve` subcommands plus `SpriteAuthorPlugin: plugin.Plugin`.

### `bloody.sprite/1` document IR

- **Setup:** `schema: "bloody.sprite/1"`, `name`, `width`, `height`, `pivot`, `mode` (`"pixel"` or `"vector"`), `supersample` (4 or 8 in vector mode), `light_dir`, `palette` (named `#RRGGBB` or `#RRGGBBAA` colors), and `materials` (base, lit, shade, and outline palette keys).
- **Bones:** bone hierarchy (`id`, `parent`, rest `x`, `y`, `rot_deg`, `length`) plus solved per-frame transforms (`x`, `y`, `rot_deg`) and named sockets attached to bones.
- **Parts:** `id`, `order` (draw order), `bone` parent, optional `clip_to` part ID, `material`, `outline` (`width`, `color`, `miter_limit`, `group`), `shade` (`lit_depth`, `shade_depth`, `rim`), `trim_orphans` (opt-in per-layer 1 px spike removal), and one of four shape primitives:
  - `poly`: closed polygon with optional local normal for flat-facet directional lighting (e.g. rotated sword blades).
  - `stroke`: polyline with per-point radius, filled as joined round cones.
  - `ellipse`: center, radii, and local rotation.
  - `stamp`: rows of single-character palette keys for eyes and hand-placed pixel details.
- **Per-frame shape overrides:** clips may supply per-frame shape overrides for deforming cloth hems, plumes, and crescent slash arcs, plus per-frame tagged boxes, events, and visibility toggles.
- **Contacts and exemptions:** clips declare contact constraints (`socket`, `start_frame`, `end_frame`, `ground_y`) and documents may list `allow` exemptions (`check`, `clip`, `part`).

### Dual rasterizer and 1-bit sample-mask compositor

- **Vector mode:** rasterizes each part into a tight local 1-bit sample mask at `4x` or `8x` supersampling. Unions are bitwise OR, clipping is bitwise AND, lit rims are `mask(p) & !mask(p + light_dir * d)`, and shaded interiors are `mask(p) & !mask(p - light_dir * d)`. Downsamples once to output RGBA and bleeds RGB into adjacent transparent pixels for clean bilinear filtering.
- **Pixel mode:** rasterizes at `1x` on the integer grid by rounding transformed vertices to integers, filling polygons with edge-inclusive scanlines, and drawing strokes with Bresenham segments so thin rotated parts stay connected. Uses the same 1-bit mask compositor, 4-neighbor pixel outlines, and opt-in per-layer orphan-pixel trimming.

### Six-check `audit` suite

`sprite_author_native audit` exits `1` on errors and `0` on warnings alone, honoring `allow` exemptions:

1. **Canvas:** error if geometry clips the canvas or a frame is empty; warn if margin falls below threshold.
2. **Contacts:** error if a declared contact socket leaves `ground_y` or slides relative to `travel_px` (allowing 1 px non-accumulating rounding in pixel mode); warn if a clip sets `travel_px` without declaring contacts.
3. **Loop seam:** warn if the last-to-first step exceeds `1.5x` the largest interior step, or if the last frame duplicates the first.
4. **Sheet round trip:** error if decoded atlas PNG pixels differ from rendered frames, or in pixel mode contain non-binary alpha or off-palette colors.
5. **Boxes:** error on zero-area boxes; warn if a box leaves the canvas, a `hurt` box is under 50% opaque, or a `hit` box covers zero opaque pixels.
6. **Specks:** warn on isolated 1 px pixels in pixel mode, reporting frame and `(x, y)` coordinates.

### CLI, Studio plugin, and 3D-to-2D bridge

- `pack` accepts either a `bloody.sprite/1` document or a folder of transparent PNG frames plus a timing JSON file, bridging `modeler_native frames` outputs into `bloody.spritesheet/1` with zero dependency between `pkg/modeler` and `pkg/sprite_author`.
- `build` emits `<name>.png` (trimmed atlas), `<name>.spritesheet.json` (`bloody.spritesheet/1`), `<name>.apng` (lossless APNG with exact millisecond frame delays), and `<name>_sheet.png` (labeled contact-sheet filmstrip with optional overlays).
- `SpriteAuthorPlugin` draws bone, pivot, socket, and box overlays into an RGBA buffer and shows it in Bloody Studio's `PreviewImage` widget. Studio refreshes the active workspace's preview every 50 ms and draws the image at its native size, so integer zoom stays crisp. The controls are a clip `TreeList` that selects by clip name, playback speed (default `1.0x`), integer zoom, background, flip-X, single-frame step, and a frame slider. The caption shows the frame number.
- `serve <doc.json>` checks the document file every 250 ms and reloads it when its modification time, length, or inode changes. A reload keeps the zoom and the selected clip. If the new file is invalid, the preview keeps the last valid document and shows the error.
