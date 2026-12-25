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
- `Batch2DCache.register_texture` fixes the unified WebAssembly re-upload bug: it destroys the old slot and owned texture before creating the replacement so `bloody_webgpu.js` never deletes the newly created slot.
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
- Each named clip records `frames: Vec<u32>`, `loop: bool`, `facing: str` (`"right"` or `"left"`), `travel_px: f32` (matching `anim.AnimClip.root_motion`, so games derive horizontal speed from `travel_px / clip_duration_s`), and `contacts` with `socket`, `start_frame`, `end_frame`, `ground_y`, and optional `part`.
- `sprite.import_aseprite_json` converts both Aseprite hash (`frames: {...}`, `loop`) and array (`frames: [...]`, `repeat`) exports into `sprite.SpriteSheet`.

### Typed ECS runtime API and host upload

Because `plugin.Plugin.extract` receives only `(p, mut rw)` and `PluginCtx.world` is JSON, `pkg/sprite` exposes concrete table functions matching RFC 0001:

- `sprite.step_players(entities, mut players, library, dt_ms, tick)` advances `SpritePlayer` columns and emits `sprite.SpriteFrameEvent` on initial frame entry (frame `0` when a player starts or switches clips via `play_clip`) and for every subsequent frame crossed during `dt_ms`, so neither frame-0 events nor hit frames are skipped.
- `sprite.extract_sprites(entities, positions, players, library, cam, mut rw)` emits `render.Quad2D` via `render.Camera2D`, handling `flip_x` around the frame pivot. When `cam.pixel_snap` is true, the sheet uses `NearestClamp`, and rotation is zero, extraction rounds only the sprite pivot in top-left pixel coordinates; `LinearClamp` and rotated sprites stay unrounded.
- `sprite.query_boxes_world` and `sprite.query_socket_world` return world-space `spatial.Aabb2D` and `sprite.SocketPose2D`, respecting `flip_x`, `scale`, rotation, and pivot.
- `sprite.upload_sheet(mut cache, slot_id, tex, filter)` uploads a sheet RGBA buffer into reserved `Batch2DCache` texture slots `512..=999` (disjoint from `RenderWorld.register_texture` IDs `100..511` and WASM auto IDs `1000+`), surviving per-frame `RenderWorld` rebuilds.
- `sprite.SpritePlugin` implements `plugin.Plugin`, owns a `sprite.SheetLibrary`, and provides a read-only Studio inspector contribution.

Runtime 2D skeletal rendering, normal-map and palette-LUT slots, and hit-flash shaders are deferred from v1. Palette variants bake separate sheets; `flip_x` mirrors baked lighting, with separate left-facing clips available when directional lighting must stay fixed.

## 3. Phase 3: `pkg/sprite_author`, `pkg/sprite_author_native`, and Python SDK

### Division of labor

- **Python SDK (`pkg/sprite_author/sdk/bloody_sprite.py`).** Builds `bloody.sprite/1` JSON documents using only the Python 3 standard library. Provides `solve_fk`, `solve_2bone_ik`, `foot_roll_pose`, `ankle_from_contact`, `periodic_spring_chain` and `damped_spring_chain` with optional `max_bend_deg` and `floor_y` clamps, `scalar_spring`, `catmull_rom_flatten`, `bezier_flatten`, `quad_bezier_flatten`, `bezier_path_flatten`, `warp_polygon`, `squash_stretch`, `volume_squash`, `ribbon_polygon`, `crescent_arc`, `Sprite(..., fill_pinholes=False)`, `Sprite.part`, typed schema helpers, CLI wrappers that raise `SpriteError`, and live Studio push.
- **Blood core (`pkg/sprite_author`, `caps: []`).** Parses and validates `bloody.sprite/1` documents, rasterizes pixel and vector frames through one 1-bit sample-mask compositor, bakes frames across CPU cores with `std.tasks.PoolTasks`, packs deduplicated trimmed atlases, and runs the six-check audit suite. Encodes 8-bit indexed PNG, RGBA8 PNG, APNG, and contact-sheet filmstrips by reusing `render.zlib_compress_deflate` and `render.png_crc32`.
- **Native CLI and Studio host (`pkg/sprite_author_native`).** Compiles with zero `gpu_native` dependency and zero FFI. Provides `validate`, `render`, `audit`, `pack`, `build`, and `serve` subcommands plus `SpriteAuthorPlugin`.

### Pixel coordinate and ground-line conventions

- Canvas coordinates place `+X` right and `+Y` down. Pixel `(x, y)` covers the half-open square `[x, x + 1)` by `[y, y + 1)` with its center at `(x + 0.5, y + 0.5)`.
- Every shape in pixel mode uses half-open `[r, r + 1)` extents:
  - Polygons round transformed vertices to integers and fill with nonzero winding at pixel centers `(x + 0.5, y + 0.5)`. Row and column thin-span rescue sets one pixel at the span midpoint whenever a non-empty span contains no pixel center.
  - Ellipses quantize width to `w = max(1, round(2 * rx))` and height to `h = max(1, round(2 * ry))`. They align to `[round(cx - rx), round(cx - rx) + w)` and `[round(cy - ry), round(cy - ry) + h)`.
  - Strokes subdivide each segment and stamp a circular disk brush of diameter `d = max(1, round(2 * r))` at top-left cell `floor(cx - d * 0.5 + 0.5)`. This supports even widths of 2, 4, and 6 px as well as odd widths of 1, 3, and 5 px.
- Ground line `y = ground_y` is the floor bottom edge. The lowest visible pixel row, including any outline, sits at row `ground_y - 1` so its bottom edge `max_y + 1` equals `ground_y`. Pixel grounding checks allow `1` px tolerance in pixel mode and `2` px in vector mode.

### `bloody.sprite/1` document schema

- **Setup.** Documents require `schema` equal to `"bloody.sprite/1"`. Top-level fields define `name`, `width`, `height`, `pivot`, `mode` as `"pixel"` or `"vector"`, `supersample` as `4` or `8` in vector mode, `light_dir`, an optional `fill_pinholes` boolean defaulting to `false` that runs a pixel-mode frame-level filler for enclosed 1-2 px transparent pinholes, `palette` with named `#RRGGBB` or `#RRGGBBAA` colors, and `materials` with `name`, `base`, and optional `lit`, `shade`, and `outline` color references.
- **World-space bones and sockets.** Each `BoneDef` has `id`, optional `parent`, and world-space rest pose `x`, `y`, and `rot_deg`. The `length` field is removed. Each frame stores solved world-space `(x, y, rot_deg)` poses for its bones. Author hierarchical posing in Python with `solve_fk`. Named sockets attach to a bone with local `(x, y, rot_deg)` or override per frame in world space.
- **Parts and shapes.** Each `PartDef` has `id`, draw `order`, optional `bone`, optional `clip_to` part ID, `material`, `outline`, `shade`, `trim_orphans`, `visible`, and one of four shape kinds:
  - `poly` draws a closed polygon from `points` with an optional local `normal` for flat-facet directional lighting.
  - `stroke` draws a polyline from `stroke_points` of `[x, y, r]` as diameter-quantized disks in pixel mode or joined round cones in vector mode.
  - `ellipse` draws an ellipse from `cx`, `cy`, `rx`, `ry`, and local `rot_deg`.
  - `stamp` draws a pixel grid at `(x, y)` from `rows`, optional `legend`, and optional `upright`. When `legend` omits a character or is absent, validation and rasterization fall back to single-character keys in `doc.palette`. A stamp rotates rigidly with its bone by default. Setting `upright: true` keeps the stamp unrotated while centered on the transformed bone center. Stamps participate in `clip_to` and `outline`. Validation rejects `material`, `shade`, and `trim_orphans` on stamps.
- **Shading.** `ShadeSpec` has `lit_depth` and `shade_depth`. The `rim` field is removed. `shade` is mutually exclusive with `poly.normal`. Shaded fills composite in a single pass with disjoint colors where lit overrides shadow.
- **Outlines.** `OutlineSpec` has `width`, optional `color` that falls back to `material.outline`, `miter_limit`, and `group`. In pixel mode, `width` must be `0` or `1`. Setting `color`, `group`, or `miter_limit` when `width` is `0` fails validation. In vector mode, polygon outlines with `miter_limit` in `1..=16` render as exterior rings with the raw fill subtracted, using miter quads up to `miter_limit * width` and 2-vertex bevel triangles past the limit. Members of an `outline.group` must share the same `width` and resolved outline color and cannot set `miter_limit`. Faceted blades use one outlined full-blade underlay polygon with unoutlined facet polygons clipped to it via `clip_to`.
- **Orphan trimming.** Opt-in `trim_orphans: true` in pixel mode removes 0-neighbor specks and 1-px bumps on a contiguous 5-px flat edge while preserving line ends, diagonal chains, and narrow blade tips.
- **Per-frame overrides, contacts, and exemptions.** Clips supply per-frame `overrides` for `visible`, `order`, `material`, and `shape`, plus tagged `boxes`, world-space `sockets`, and `events`. Clips declare contact constraints with `socket`, optional `part` for part-scoped pixel grounding, `start_frame`, `end_frame`, and `ground_y`. Looping clips allow wrap-around ranges where `end_frame < start_frame`. Documents may list `allow` exemptions with `check`, optional `clip`, and optional `part`.
- **Strict validation.** Decoding rejects unknown fields, shape fields on the wrong shape kind, non-finite numbers, and integers outside `i32` or `u32` range. Validation requires asset and clip identifiers matching `[A-Za-z0-9][A-Za-z0-9_.-]*` without `..`, canvas size `1..=2048`, sample budget `width * height * supersample^2 <= 67108864`, and coordinates within `-16384..=16384`. It enforces a pixel-mode palette limit of 255 opaque entries with `alpha == 255`, `duration_ms` in `1..=65535`, `shade` depths in `0..=256`, `outline.width` in `0..=64`, `miter_limit` equal to `0` or in `1..=16`, non-empty unique per-frame event names, and acyclic `parent` and `clip_to` chains. Validation evaluates effective per-frame state after applying overrides, checking stamp restrictions, `poly.normal` versus `shade`, outline colors, outline-group consistency, and visible parts clipped to hidden targets. Validation emits warnings for custom box tags outside `hit` and `hurt`, a pivot outside the canvas, undeclared per-frame socket overrides, unequal stamp rows, no-op shade bands, and partial bone poses that move a parent bone without posing its child bone.

### Dual rasterizer and 1-bit sample-mask compositor

- **Shared compositor.** Both modes rasterize each visible part, including stamps, into a tight local 1-bit `BitMask` inside a padded sample window past `[0, width * ss)` by `[0, height * ss)` so canvas borders never create false outlines or shade bands. Topological `clip_to` resolution intersects fill masks regardless of draw order. Ungrouped outlines and shade bands, defined as `mask(p) & !mask(p + light_dir * d)` for lit and `mask(p) & !mask(p - light_dir * d)` for shadow, compute from raw fill masks and intersect with any clip target. Outline groups union their visible members' clipped fills and dilate once behind the group's first visible member.
- **Vector mode.** Rasterizes at `4x` or `8x` supersampling with exterior mitered polygon outlines or circular disk outlines, single-pass disjoint shading or rotated flat-facet normals, one final downsample to output RGBA8, and RGB edge bleed into adjacent transparent pixels for bilinear filtering.
- **Pixel mode.** Rasterizes at `1x` on the integer grid using half-open pixel-center polygons with thin-span rescue, integer-extent ellipses, diameter-quantized disk strokes, and nearest-cell stamps. Uses 4-neighbor pixel outlines, opt-in `trim_orphans`, opt-in frame-level `fill_pinholes` for enclosed 1-2 px transparent pinholes, binary alpha, and palette membership.

### Six-check `audit` suite

`sprite_author_native audit` exits `1` on errors, exits `0` on warnings alone unless `--strict` is set (which exits `1` on validation or audit warnings), and honors `allow` exemptions:

1. **Canvas (`canvas`).** Inspects post-clip, post-outline masks in `clipped_parts` and errors if any part clips outside the canvas or a frame is empty. Warns if opaque bounds fall within `1` px of the canvas edge in pixel mode or `2` px in vector mode. `allow.part` is valid only for `canvas` findings and applies only to that part.
2. **Contacts (`contacts`).** Evaluates contact ranges, including wrap-around ranges where `end_frame < start_frame` on looping clips. Errors if a contact socket deviates from `ground_y` beyond `1.0` px in pixel mode or `1.5` px in vector mode, or slides relative to `travel_px` beyond `1.1` px in pixel mode or `1.75` px in vector mode. Checks pixel grounding of `max_y + 1` against `ground_y` within `1.0` px in pixel mode and `2.0` px in vector mode on `contact.part` when set, or on opaque pixels with `alpha >= 128` inside a vertical strip around the socket of `8` px half-width in pixel mode and `18` px half-width in vector mode. Warns if a clip sets `travel_px` without declaring contacts.
3. **Loop seam (`loop_seam`).** On looping clips with at least 3 frames, warns if the last frame duplicates frame `0` under premultiplied RGBA equality. Warns if the last-to-first seam exceeds `1.5x` the maximum interior step on bone position RMS above a `0.5` px floor, shortest-arc bone rotation RMS above a `3.0` deg floor, or premultiplied RGBA pixel difference above a `0.02` floor equal to 2% of mean opaque area.
4. **Sheet round trip (`sheet_roundtrip`).** Decodes the atlas PNG through `assets.decode_png_rgba8`, which supports both 8-bit indexed PNG and RGBA8 PNG. Errors if decoded atlas pixels differ from rendered frames, or in pixel mode if non-binary alpha or off-palette colors appear.
5. **Boxes (`boxes`).** Errors on zero-area or negative-area boxes. Counts pixels with `alpha >= 128` inside each box and warns if a box leaves the canvas, a `hurt` box is under 50% opaque, or a `hit` box covers zero opaque pixels.
6. **Specks (`specks`).** In pixel mode, detects 8-connected detached 1-2 px opaque islands with `alpha >= 128`, and 4-connected interior 1-2 px transparent pinholes with `alpha < 128` that do not touch the frame border. Emits one summary warning per frame with both counts, up to 8 preview coordinates in the message, and a structured `specks` array of `{x, y, kind, size}` entries capped at 64 entries per frame on `AuditFinding`.

### CLI, outputs, Studio plugin, and 3D-to-2D bridge

- **Packing and atlas encoding.** `pack` accepts either a `bloody.sprite/1` document or a folder of transparent PNG frames plus optional `timing.json`. This bridges `modeler_native frames` outputs into `bloody.spritesheet/1` with zero dependency between `pkg/modeler` and `pkg/sprite_author`. Packing trims each frame and deduplicates identical trimmed RGBA frames before shelf packing so identical frames share atlas rectangles. Pixel-mode atlases encode as 8-bit indexed PNG with `PLTE` and a 1-byte `tRNS` chunk marking index `0` transparent, or fall back to RGBA8 PNG if semi-transparent pixels or more than 255 unique opaque colors appear. Vector-mode atlases encode as RGBA8 PNG with a 1-px RGB edge bleed around each packed frame.
- **Build outputs and default audit.** `build` writes `<name>.png` as the deduplicated trimmed atlas, `<name>.spritesheet.json` as the `bloody.spritesheet/1` manifest, `<name>.apng` as the combined lossless APNG across all clips with millisecond delays, per-clip APNGs `<name>_<clip>.apng` with `acTL.num_plays = 0` for looping clips and `1` for one-shot clips, and `<name>_sheet.png` as the contact-sheet filmstrip. Pixel-mode combined and per-clip APNGs encode as 8-bit indexed APNG (color type `3` with `PLTE` and `tRNS`) with automatic fallback to RGBA8 if semi-transparent pixels or more than 255 colors appear. Pass `--treadmill` to emit optional scrolling-ground `<name>_<clip>_treadmill.apng` previews for clips with nonzero `travel_px`. `build` runs the audit suite by default, writes `<name>.audit.json`, and exits `1` on audit errors. Failed `build` and `build --strict` runs remove stale build artifacts from earlier builds while keeping the failed `<name>.audit.json`. Rebuilding without `--treadmill` removes stale `<name>_<clip>_treadmill.apng` files. Pass `--no-audit` to skip auditing and remove any stale `<name>.audit.json`.
- **Contact sheet layouts.** `build` accepts `--sheet-layout dual|overlay|clean` (default `dual`) and `--max-cols N` (default auto wrap under `2160` px so 6-frame and 8-frame clips stay on one row). `dual` renders a clean art row above a bone-free overlay row with the horizontal ground line, pivot crosshair, tagged boxes, and sockets. `overlay` draws one row with bone lines and joints included. `clean` draws art only and omits the overlay legend. Pixel-mode sheets include a palette swatch strip in the header. Sheets render 5x7 bitmap labels, clip subheaders, event badges, and active contact badges.
- **Strict CLI errors and atomic writes.** Subcommands reject unknown flags, missing option values, unexpected positional arguments, and invalid integers. Failures print structured JSON `{"ok":false,"stage":"...","errors":[...]}` with `stage` set to `usage`, `io`, `parse`, `validate`, or `audit`. Output files write atomically with `0644` permissions through `std.sys.Fs.write_atomic`.
- **Studio plugin and live server.** `SpriteAuthorPlugin` draws ground line, bone, pivot, socket, and box overlays into an RGBA buffer and shows it in Bloody Studio's `PreviewImage` widget. Studio refreshes the active workspace's preview every 50 ms and draws the image at its native size, so integer zoom stays crisp. Controls include a clip `TreeList` that selects by clip name, playback speed defaulting to `1.0x`, integer zoom, background, flip-X, single-frame step, a frame slider, an overlays toggle, and a `Treadmill` toggle that scrolls ground ticks at the clip's `travel_px`. The caption shows the clip name, frame index, and frame duration. `serve [<doc.json>] [--port 7745]` checks the document file every 250 ms and reloads it when its modification time, length, or inode changes. A reload keeps the zoom and the selected clip. If the new file is invalid, the preview keeps the last valid document and displays the error.
