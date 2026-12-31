# Author 2D sprites and animations with Python

Use `bloody_sprite.py` to write `bloody.sprite/1` documents with the Python 3 standard library. The CPU-only `sprite_author_native` CLI validates documents, rasterizes pixel and vector frames across CPU cores, packs deduplicated trimmed sprite sheets, writes combined and per-clip APNGs, renders contact-sheet filmstrips, runs the six-check audit suite, and serves live previews to Bloody Studio.

Run these commands at the repository root:

```sh
blood build sprite_author_native.main -o target/sprite_author_native
python3 -m unittest pkg/sprite_author/sdk/test_sdk.py
```

## Modes, coordinates, and shapes

Canvas coordinates place `+X` right and `+Y` down. Pixel `(x, y)` covers the half-open square `[x, x + 1)` by `[y, y + 1)` with its center at `(x + 0.5, y + 0.5)`. Ground line `y = ground_y` is the floor bottom edge, so the lowest visible pixel row, including any outline, sits at `ground_y - 1`. Contact grounding checks enforce this within `1` px in pixel mode and `2` px in vector mode.

- `mode="pixel"` rasterizes at `1x` on the integer grid using half-open `[r, r + 1)` extents. Polygons fill with pixel-center nonzero winding and row and column thin-span rescue. Ellipses quantize dimensions to `max(1, round(2 * r))`. Strokes stamp circular disks of diameter `max(1, round(2 * r))` to support both even and odd widths. Outlines use 4-neighbor expansion with `width` equal to `0` or `1`. Setting `trim_orphans=True` removes isolated specks and 1-px flat-edge bumps while preserving blade tips. Passing `Sprite(..., fill_pinholes=True)` runs a frame-level filler that traces 8-connected transparent components with `alpha < 128` and fills enclosed 1-2 px components, so the filler does not weld shut diagonal 1-px open air channels between parts. Passing `Sprite(..., max_colors=N)` with `N >= 1` sets an optional palette budget enforced in pixel mode. Palette entries in pixel mode require opaque `#RRGGBB` or `#RRGGBBFF` colors. Atlases and APNGs encode as 8-bit indexed PNG with `PLTE` and `tRNS` for up to 255 opaque colors.
- `mode="vector"` rasterizes at `4x` or `8x` supersampling in a 1-bit sample-mask compositor. Vector-mode palette entries accept `#RRGGBBAA` alpha colors. Polygon outlines with `miter_limit` in `1..=16` draw exterior rings with 2-vertex bevels past the limit. Shading uses single-pass disjoint compositing where lit overrides shadow, downsampling adds RGB edge bleed into transparent neighbors, and RGBA8 PNG outputs use adaptive per-scanline filtering.
- The schema supports four shapes: `poly`, `stroke`, `ellipse`, and `stamp`. Call `sprite.stamp(id, at, rows, legend=None, bone="", order=0, clip_to="", outline=None, visible=True, upright=False)` to add a pixel grid stamp. When you omit `legend`, each non-transparent character in `rows` looks up a matching single-character key in the document `palette`. A stamp `legend` entry marks its referenced palette color as used only when its legend key appears in `rows`. A stamp rotates with its bone by default, supports `clip_to` and `outline`, and rejects `material`, `shade`, and `trim_orphans`. The `at=(x, y)` argument on `sprite.stamp` and `shape_stamp` is the top-left corner of the `rows` grid in bone-local coordinates. With `upright=True`, the stamp's local center `(at[0] + w / 2, at[1] + h / 2)` rotates around the bone pivot while pixel rows stay horizontal. For zero orbit on a rotating bone, place the stamp at `at=(-w / 2, -h / 2)` or keep `rot_deg == 0` on the bone.

## World-space poses and animation helpers

Bones carry `id`, optional `parent`, rest world position `at=(x, y)`, and `rot_deg`. Each animation frame stores solved world-space `(x, y, rot_deg)` poses for its bones.

- `solve_fk(bones, local_poses=None, pinned_world=None)` computes world-space `(x, y, rot_deg)` poses for every bone from rest poses, parent-local `(dx, dy, drot_deg)` deltas, and optional world-space pins such as IK targets. Children of a pinned bone inherit from its pinned world pose.
- `solve_2bone_ik(root, target, l1, l2, bend_sign=1.0)` returns `IkResult(joint, end, upper_deg, lower_deg, reached)`. In Y-down canvas coordinates, `bend_sign=+1.0` bends counter-clockwise from `root` to `target`, which bends a right-facing leg knee forward or a rightward arm elbow up. `bend_sign=-1.0` bends clockwise.
- `foot_roll_pose(center_x, ground_y, phase, travel_px, lift_px, heel_offset, toe_offset, ankle_height, stance_end=0.5, heel_strike_deg=-16.0, toe_off_deg=22.0, heel_frac=0.28, toe_frac=0.72)` returns rigid `ankle`, `heel`, `toe`, `pitch_deg`, and `contact` values. Both `heel` and `toe` are exact rigid transforms of `(ankle, pitch_deg)`. During stance, each planted socket (`heel` during heel-strike, both during flat stance, and `toe` during toe-off) stays on `y == ground_y` and moves backward at `-travel_px` per cycle with zero slip. During swing, both sockets stay at `y <= ground_y`. `heel_frac` and `toe_frac` must satisfy `0.0 <= heel_frac <= toe_frac <= 1.0`. When `heel_frac == 0.0` or `toe_frac == 1.0`, swing interpolates from the actual stance boundary pitch so transitions across stance boundaries and the loop seam stay continuous.
- `foot_local_to_world(ankle, pitch_deg, lx, ly)` transforms a local foot-frame offset into world-space canvas coordinates as `ankle + R(pitch_deg) * (lx, ly)`. `ankle_from_contact(contact_xy, pitch_deg, contact_lx, contact_ly)` inverts that rigid transform and returns the world-space `(ankle_x, ankle_y)` position.
- `periodic_spring_chain` warms up a damped spring chain over multiple cycles so looping clips wrap from the last frame back to frame `0`. It evaluates `anchor_fn` and `wind_fn` once per substep of one period, totaling `n_frames * substeps` calls, and reuses those cached samples across warmup and recording cycles. It always runs at least `warmup_cycles` cycles and continues up to `max_warmup_cycles`, which defaults to `64`, until maximum Euclidean node drift across a cycle is at most `tol`, which defaults to `1e-3` px. The default `stiffness=8.0` produces slow sway for long cycles. For 0.6 to 0.8 s walk or run loops, use `stiffness` 80 to 220 and `wind_fn` amplitude 500 to 1500 for visible sway. The spring chain's rest direction follows `gravity`. Pass negative Y gravity, such as `(0.0, -220.0)`, for upright whip antennae. Pass optional `max_bend_deg` in `[0, 180]` to clamp each joint bend angle, or pass optional `floor_y` to keep nodes at `y <= floor_y`. Both clamps preserve exact segment lengths; when both are active, segment clamping selects the closest angle inside the bend cone that stays at or above `floor_y` when feasible. Pass `return_vel=True` to return `(poses, velocities)` for smooth handoff into `damped_spring_chain`.
- `damped_spring_chain` forward-integrates a damped spring chain across non-looping frames from an optional `initial_pose` and `initial_vel`. Per-frame sequence or callable `wind` values interpolate linearly from frame `i - 1` to frame `i` across substeps, so `wind[0]` applies during the transition from frame 0 to frame 1. It accepts the same optional `max_bend_deg` and `floor_y` clamps, and `return_vel=True` returns `(poses, velocities)`. Both clamps apply on every integration substep, to the gravity-aligned frame-0 rest pose when `initial_pose` is omitted, and when projecting a provided `initial_pose` from `anchors[0]` on frame 0 so exact segment lengths, `max_bend_deg`, and `floor_y` hold on frame 0. As in `periodic_spring_chain`, the rest direction follows `gravity`, so pass negative Y gravity, such as `(0.0, -220.0)`, for upright whip antennae. For rapid one-shot lunges, raise `damping` to 12 to 24 and use `max_bend_deg`.
- `scalar_spring` integrates a 1D damped spring with unconditionally A-stable 2nd-order Crank-Nicolson integration for vertical bobs or squash lag. It supports `loop=True` or one-shot sequences. When `loop=True`, it runs at least `warmup_cycles` periods and continues up to `max_warmup_cycles`, which defaults to `128`, until position drift and period-scaled velocity drift across a full period are both at most `tol`, which defaults to `1e-4`. Pass a float or a per-frame `dt` sequence for variable frame timing. The sequence length must equal `n_frames` when `loop=True`, or equal `n_frames` or `n_frames - 1` when `loop=False`. Pass `min_value` and `max_value` as a scalar float or as a per-frame sequence of length `n_frames` to clamp each integration step and every returned value. Per-frame bounds interpolate linearly across substeps and wrap when `loop=True`. Pass `return_vel=True` to return `(values, velocities)` for clip-to-clip velocity handoff via `initial_value` and `initial_vel`.
- `catmull_rom_flatten` accepts either `(x, y)` 2-tuples or `(x, y, r)` 3-tuples. For 3-tuples, it interpolates stroke radii and clamps them to `r >= 0.0`.
- `bezier_flatten(p0, p1, p2, p3, samples=12)` and `quad_bezier_flatten(p0, p1, p2, samples=8)` sample cubic and quadratic Bezier curves at `samples + 1` evenly spaced `t` values. `bezier_path_flatten(start, segments, samples_per_seg=10, closed=False)` chains 1-point lines, 2-point quadratic curves, and 3-point cubic curves, drops duplicate seam points, and drops a closing point matching `start` when `closed=True`.
- `squash_stretch(points, anchor, sx, sy, shear_x=0.0, rot_deg=0.0)` applies non-uniform scale, horizontal shear, and clockwise rotation around `anchor`. `volume_squash(points, anchor, sy, shear_x=0.0, rot_deg=0.0)` validates `sy > 0.0` and sets `sx = 1.0 / sy` for area-preserving deformation.
- `warp_polygon`, `ribbon_polygon`, and `crescent_arc` build deforming cloth, ribbons, and slash arcs for per-frame `part_override` shapes. When `half_widths[0] == 0.0` or `half_widths[-1] == 0.0`, `ribbon_polygon` emits a single sharp endpoint vertex without consecutive duplicate vertices.

## Typed schema helpers

Use these typed constructors to build valid `bloody.sprite/1` entries:

- **Shapes.** `shape_poly(points, normal=None)`, `shape_stroke(points)`, `shape_ellipse(center, radii, rot_deg=0.0)`, and `shape_stamp(at, rows, legend=None, upright=False)`. Pass any shape dict directly to `sprite.part(id, shape, material="", bone="", order=0, clip_to="", outline=None, shade=None, trim_orphans=False, visible=True)`.
- **Styling.** `outline(width, color="", miter_limit=0.0, group="")` and `shade(lit_depth=0.0, shade_depth=0.0)`. `outline` rejects negative `miter_limit` values with `ValueError`. Do not combine `shade` with `poly` normals, and do not combine `miter_limit` with `outline.group`. When non-group parts interleave between members of an `outline.group`, each contiguous draw-order span of group members composites the shared exterior outline behind that span.
- **Per-frame data.** `part_override(part, visible=None, order=None, material="", shape=None)`, `box(tag, x, y, w, h)`, and `socket_override(name, x, y, rot_deg=0.0)`. Standard box tags are `"hit"` and `"hurt"`. The runtime accepts custom box tags such as `"push"` or `"grab"` and emits a validation warning.
- **Clips.** `sprite.clip(name, loop=True, facing="right", travel_px=0.0)` returns a `ClipBuilder`. Read `clip.name` for the clip name and `clip.frame_count` for the number of appended frames.
- **Contacts.** `clip.contact(socket, start_frame, end_frame, ground_y, part="")` accepts an optional `part` ID for part-scoped pixel grounding and allows wrap-around ranges where `end_frame < start_frame` on looping clips. Both `build` and `pack` export clip `contacts` into `bloody.spritesheet/1` manifests.
- **Exemptions.** Call `sprite.allow(check, clip="", part="")` to add a `doc.allow` audit exemption. `doc.allow` accepts `part` for both `"canvas"` and `"contacts"` checks.
- **Finite coordinates.** All numeric and coordinate constructors (`shape_poly`, `shape_stroke`, `shape_ellipse`, `shape_stamp`, `outline`, `shade`, `box`, `socket_override`, `Sprite`, `Sprite.bone`, `Sprite.socket`, `Sprite.clip`, `ClipBuilder.frame`, and `ClipBuilder.contact`) reject `NaN` and `Inf` values early with `ValueError`. `Sprite.to_json()` also passes `allow_nan=False` so invalid JSON cannot be emitted.

## Faceted blade recipe with `clip_to`

To light upper and lower sword facets without drawing an outline seam down the center ridge, draw one outlined full-blade underlay and clip two unoutlined normal-lit facets to it:

```python
blade_full = [(8, -5), (56, -4), (68, 0), (56, 4), (8, 5)]
blade_upper = [(8, -5), (56, -4), (68, 0), (8, 0)]
blade_lower = [(8, 0), (68, 0), (56, 4), (8, 5)]

s.poly(
    "blade_base",
    blade_full,
    blade_mat,
    bone="sword",
    order=20,
    outline=bs.outline(2.0, "ink", miter_limit=4.5),
)
s.poly(
    "blade_upper",
    blade_upper,
    blade_mat,
    bone="sword",
    order=21,
    clip_to="blade_base",
    normal=(0.0, -1.0),
)
s.poly(
    "blade_lower",
    blade_lower,
    blade_mat,
    bone="sword",
    order=22,
    clip_to="blade_base",
    normal=(0.0, 1.0),
)
```

Do not pass `shade` on `blade_upper` or `blade_lower` because `poly.normal` and `shade` are mutually exclusive.

## Authoring clips and frames with `ClipBuilder`

Append frames to a clip with `ClipBuilder.frame(...)`, passing world-space bone poses, per-frame part overrides, tagged boxes, socket overrides, and frame events:

```python
walk = s.clip("walk", loop=True, facing="right", travel_px=32.0)
walk.frame(
    duration_ms=90,
    bones={"root": (64.0, 61.0, 0.0), "foot_front": (70.0, 80.0, 0.0)},
    overrides=[bs.part_override("cape", shape=bs.shape_poly(cape_pts))],
    boxes=[bs.box("hurt", 55, 29, 18, 53)],
    sockets=[bs.socket_override("foot_front_sole", 70.0, 84.0, 0.0)],
    events=["step_r"],
)
walk.contact("foot_front_sole", 0, 3, 84.0, part="boot_front")
```

## Building, auditing, and `SpriteError`

`Sprite` wraps every `sprite_author_native` subcommand:

- `sprite.save(path, indent=2, compact=False)` writes the `bloody.sprite/1` JSON file with 2-space indentation by default. Pass `compact=True` to omit indentation and whitespace using `separators=(",", ":")` for a smaller `.sprite.json` file.
- `sprite.validate(strict=False)` returns the validation report dict with `ok`, `errors`, and `warnings`. Pass `strict=True` to forward `--strict` to the CLI so warnings also fail validation.
  - On the CLI, `sprite_author_native validate` accepts both `bloody.sprite/1` documents and `bloody.spritesheet/1` manifests.
  - Document validation rejects zero-length `poly.normal` values, zero-area polygons, and palettes exceeding `max_colors`. It warns on unused materials, unused palette entries, never-visible parts, custom box tags, out-of-canvas pivots and sockets, unequal stamp rows, no-op shade bands, and partial bone poses.
  - Manifest validation verifies the referenced atlas PNG, checks `frame` rectangles against atlas bounds, checks `spriteSourceSize` against `sourceSize` and `frame` dimensions, rejects duplicate clip names, and checks that each clip contact's socket exists on every covered frame.
- `sprite.render(out_path, clip="", frame=0, overlays=False)` writes a single frame PNG.
- `sprite.audit(out_path=None, strict=False, raise_on_fail=False)` runs the six-check audit suite and returns the `AuditReport` dict, including `pinholes_filled`, `filled_pinholes`, and `strict`.
  - Pass `strict=True` to forward `--strict` so warnings also fail the audit. Pass `raise_on_fail=True` to raise `SpriteError` with `stage="audit"` whenever `passed` is `False`.
  - Audit warns on always-empty visible parts under `canvas`, unused `doc.allow` exemptions under `allow`, consecutive duplicate frames inside a clip, and `hit` boxes contained inside a `hurt` box.
  - Contact checks enforce pixel and vector grounding and slide tolerances, check vector ground bleed with `alpha >= 64`, and check horizontal sole-band pixel slide on non-rotating `contact.part` contacts.
  - Speck checks report 1 or 2 px detached opaque islands and enclosed 1 or 2 px transparent pinholes (`alpha < 128`) as a structured `specks` array of `{x, y, kind, size}` entries capped at 64 per frame. Vector mode uses `alpha >= 16` connectivity for opaque specks and requires at least one pixel with `alpha < 64` inside enclosed pinholes so antialiased tips and open diagonal V-notches do not trigger false positives. Pixel-mode `fill_pinholes` and `specks` both trace 8-connected transparent components so diagonal 1-px open air channels stay open.
- `sprite.pack(out_dir, name=None)`, `pack_folder(frames_dir, out_dir, name=None, filter=None)`, and `pack_documents(docs, out_dir, name="packed_sheet", filter=None, duration_ms=100, overlays=False, scratch_dir=None)` pack deduplicated trimmed atlases and `bloody.spritesheet/1` manifests with 3-decimal-place float formatting.
- All document-input CLI commands (`validate`, `render`, `audit`, `pack`, `build`) accept `-` as the input path to read JSON from stdin. `Sprite` methods pipe compact JSON over stdin directly instead of creating temporary files in `/tmp`. For scripts or tools that use Python's `tempfile` module, set `TMPDIR` (or `TEMP` and `TMP` on Windows) to redirect temporary directories off `/tmp`.
- `sprite.build(out_dir, sheet_layout="dual", audit=True, strict=False, treadmill=False, max_cols=0, name=None, keep_sheet=False, socket_labels=False)` writes `<name>.png`, `<name>.spritesheet.json`, `<name>.apng`, per-clip `<name>_<clip>.apng`, `<name>_sheet.png`, and `<name>.audit.json`.
  - **Layouts and flags.** `sheet_layout` accepts `"dual"`, `"overlay"`, or `"clean"`. `"dual"` draws a clean art row above a bone-free overlay row with contact and event badges. `"clean"` omits the overlay legend, shows document palette swatches in the pixel-mode header, and uses a compact header in vector mode. Pass `socket_labels=True` to draw socket name labels on contact-sheet overlays, `max_cols > 0` to wrap clip rows after `max_cols` columns, and `name` to override the output filename stem. Pass `treadmill=True` to emit scrolling ground-reference `<name>_<clip>_treadmill.apng` previews for clips with `abs(travel_px) > 0.001`.
  - **Audit and strict mode.** Pass `audit=False` to skip auditing via `--no-audit` and remove any stale `<name>.audit.json`. Pass `strict=True` to forward `--strict` and raise `SpriteError` if the CLI exits non-zero or reports warnings or errors.
  - **Stale artifact cleanup.** Failed `build` and `build --strict` runs remove stale build outputs from earlier builds (`<name>.png`, `<name>.spritesheet.json`, `<name>.apng`, `<name>_sheet.png`, and per-clip APNGs for both current clips and clips listed in a previous manifest) while keeping the failed `<name>.audit.json`. When `audit=False` and `strict=True` fail on validation warnings, any stale `<name>.audit.json` is also removed. Pass `keep_sheet=True` to write and keep `<name>_sheet.png` on audit or strict failure. Successful rebuilds remove stale clip and treadmill APNGs for removed clips, and remove treadmill APNGs when `treadmill=False` or `abs(travel_px) <= 0.001`.

General CLI failures (`usage`, `io`, `parse`, and `validate`) emit JSON with `{"ok": false, "stage": "...", "errors": [...]}`. Failed `build` runs at `stage="audit"` also include `audit_path`, `audit_passed`, `strict_failed`, `warnings`, and `audit_warning_findings`. `audit` emits `AuditReport` JSON (`passed`, `errors`, and `warnings`). `SpriteError` carries `err.stage` (`usage`, `io`, `parse`, `validate`, `audit`, `rpc`, or `cli`) and the full response dict in `err.report`:

```python
try:
    result = sprite.build("out", sheet_layout="dual")
except bs.SpriteError as err:
    print(err.stage, err.report.get("errors"))
```

## Packing environment props and tiles

Author each environment prop, tile, or pickup as its own `Sprite` (`bloody.sprite/1`) document without changing the document schema. Contact checks in `audit` run only when a clip declares `contacts` or non-zero `travel_px`, so static props and tiles validate and audit cleanly as single-frame documents.

Use `pack_documents` to render multiple independent prop, tile, or animated prop documents and pack them into one combined `<name>.png` atlas and `<name>.spritesheet.json` (`bloody.spritesheet/1`) manifest:

```python
result = bs.pack_documents(
    {
        "stone_tile": stone_tile,
        "crate": crate_prop,
        "torch": (torch_prop, {"clip": "burn", "loop": True}),
        "chest_open": (chest_prop, {"clip": "open", "frame": 2, "pivot": (16, 28)}),
    },
    out_dir="out/env",
    name="dungeon_props",
)
```

`pack_documents` accepts a mapping or a sequence of `(name, doc)` or `(name, doc, options)` tuples. Each `doc` can be a `Sprite` or a raw `bloody.sprite/1` dict. Supported keys in `options` are `clip`, `frame`, `frames`, `pivot`, `duration_ms`, `loop`, `facing`, `travel_px`, and `overlays`. When `options` omits `clip`, `frame`, and `frames`, a single-clip document exports under `name` and a multi-clip document exports each clip as `<name>_<clip>`. When `filter` is omitted, `pack_documents` selects `"nearest"` if all documents use `mode="pixel"` and `"linear"` otherwise.

`pack_documents` stages intermediate PNGs in a temporary subdirectory inside `out_dir` by default (or inside `scratch_dir` when provided) and deletes that staging directory on exit, so `/tmp` is not required.

To pack an existing directory of transparent PNGs directly, call `pack_folder(frames_dir, out_dir, name=None, filter=None)` or run `sprite_author_native pack <frames_dir> --out-dir <out_dir>`. Add an optional `timing.json` inside `frames_dir` with sheet-level `name`, `filter`, `duration_ms`, `pivot_x`, `pivot_y`, and `clips`, plus an optional `frames` array of `{"file", "name", "pivot_x", "pivot_y", "duration_ms"}` objects when individual props or tiles need distinct pivots, frame durations, or explicit ordering.

## Live preview in Bloody Studio

```sh
target/sprite_author_native serve out/pixel_knight.sprite.json --port 7745
target/bloody_studio attach 7745 --workspace plugin:bloody.sprite_author
```

Call `sprite.push_live(port=7745)` from Python to validate the document locally and reload it in Studio over loopback TCP. If local validation fails, `push_live` raises `SpriteError` without sending an RPC. If the TCP response is empty, unterminated, oversized, has a mismatched `id`, or reports an RPC error, `push_live` raises `SpriteError` with `stage="rpc"`. Enable the `Treadmill` toggle in Studio to scroll a ground reference under clips with `abs(travel_px) > 0.001` so you can check foot slip live.
