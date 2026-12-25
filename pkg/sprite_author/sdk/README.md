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
- `foot_roll_pose(center_x, ground_y, phase, travel_px, lift_px, heel_offset, toe_offset, ankle_height, stance_end=0.5, heel_strike_deg=-16.0, toe_off_deg=22.0, heel_frac=0.28, toe_frac=0.72)` returns rigid `ankle`, `heel`, `toe`, `pitch_deg`, and `contact` values. Both `heel` and `toe` are exact rigid transforms of `(ankle, pitch_deg)`, move backward at `-travel_px` with zero slip during stance, and keep `y <= ground_y` during swing. `heel_frac` and `toe_frac` must satisfy `0.0 <= heel_frac <= toe_frac <= 1.0`.
- `foot_local_to_world(ankle, pitch_deg, lx, ly)` transforms a local foot-frame offset into world-space canvas coordinates as `ankle + R(pitch_deg) * (lx, ly)`. `ankle_from_contact(contact_xy, pitch_deg, contact_lx, contact_ly)` inverts that rigid transform and returns the world-space `(ankle_x, ankle_y)` position.
- `periodic_spring_chain` warms up a damped spring chain over multiple cycles so looping clips wrap from the last frame back to frame `0`. It evaluates `anchor_fn` and `wind_fn` once per substep of one period, totaling `n_frames * substeps` calls, and reuses those cached samples across warmup and recording cycles. It always runs at least `warmup_cycles` cycles and continues up to `max_warmup_cycles`, which defaults to `64`, until maximum Euclidean node drift across a cycle is at most `tol`, which defaults to `1e-3` px. The default `stiffness=8.0` produces slow sway for long cycles. For 0.6 to 0.8 s walk or run loops, use `stiffness` 80 to 220 and `wind_fn` amplitude 500 to 1500 for visible sway. The spring chain's rest direction follows `gravity`. Pass negative Y gravity, such as `(0.0, -220.0)`, for upright whip antennae. Pass optional `max_bend_deg` in `[0, 180]` to clamp each joint bend angle, or pass optional `floor_y` to keep nodes at `y <= floor_y`. Both clamps preserve exact segment lengths. Pass `return_vel=True` to return `(poses, velocities)` for smooth handoff into `damped_spring_chain`.
- `damped_spring_chain` forward-integrates a damped spring chain across non-looping frames from an optional `initial_pose` and `initial_vel`. Per-frame sequence or callable `wind` values interpolate linearly from frame `i - 1` to frame `i` across substeps, so `wind[0]` applies during the transition from frame 0 to frame 1. It accepts the same optional `max_bend_deg` and `floor_y` clamps, and `return_vel=True` returns `(poses, velocities)`. Both clamps apply on every integration substep, to the gravity-aligned frame-0 rest pose when `initial_pose` is omitted, and when projecting a provided `initial_pose` from `anchors[0]` on frame 0 so exact segment lengths, `max_bend_deg`, and `floor_y` hold on frame 0. As in `periodic_spring_chain`, the rest direction follows `gravity`, so pass negative Y gravity, such as `(0.0, -220.0)`, for upright whip antennae. For rapid one-shot lunges, raise `damping` to 12 to 24 and use `max_bend_deg`.
- `scalar_spring` integrates a 1D damped spring with unconditionally A-stable 2nd-order Crank-Nicolson integration for vertical bobs or squash lag. It supports `loop=True` or one-shot sequences. When `loop=True`, it runs at least `warmup_cycles` periods and continues up to `max_warmup_cycles`, which defaults to `128`, until position drift and period-scaled velocity drift across a full period are both at most `tol`, which defaults to `1e-4`. Pass a float or a per-frame `dt` sequence for variable frame timing. The sequence length must equal `n_frames` when `loop=True`, or equal `n_frames` or `n_frames - 1` when `loop=False`. Pass `min_value` and `max_value` as a scalar float or as a per-frame sequence of length `n_frames` to clamp each integration step and every returned value. Per-frame bounds interpolate linearly across substeps and wrap when `loop=True`. Pass `return_vel=True` to return `(values, velocities)` for clip-to-clip velocity handoff via `initial_value` and `initial_vel`.
- `catmull_rom_flatten` accepts either `(x, y)` 2-tuples or `(x, y, r)` 3-tuples. For 3-tuples, it interpolates stroke radii and clamps them to `r >= 0.0`.
- `bezier_flatten(p0, p1, p2, p3, samples=12)` and `quad_bezier_flatten(p0, p1, p2, samples=8)` sample cubic and quadratic Bezier curves at `samples + 1` evenly spaced `t` values. `bezier_path_flatten(start, segments, samples_per_seg=10, closed=False)` chains 1-point lines, 2-point quadratic curves, and 3-point cubic curves, drops duplicate seam points, and drops a closing point matching `start` when `closed=True`.
- `squash_stretch(points, anchor, sx, sy, shear_x=0.0, rot_deg=0.0)` applies non-uniform scale, horizontal shear, and clockwise rotation around `anchor`. `volume_squash(points, anchor, sy, shear_x=0.0, rot_deg=0.0)` validates `sy > 0.0` and sets `sx = 1.0 / sy` for area-preserving deformation.
- `warp_polygon`, `ribbon_polygon`, and `crescent_arc` build deforming cloth, ribbons, and slash arcs for per-frame `part_override` shapes. When `half_widths[0] == 0.0` or `half_widths[-1] == 0.0`, `ribbon_polygon` emits a single sharp endpoint vertex without consecutive duplicate vertices.

## Typed schema helpers

Use these typed constructors to build valid `bloody.sprite/1` entries:

- **Shapes.** `shape_poly(points, normal=None)`, `shape_stroke(points)`, `shape_ellipse(center, radii, rot_deg=0.0)`, and `shape_stamp(at, rows, legend=None, upright=False)`. Pass any shape dict directly to `sprite.part(id, shape, material="", bone="", order=0, clip_to="", outline=None, shade=None, trim_orphans=False, visible=True)`.
- **Styling.** `outline(width, color="", miter_limit=0.0, group="")` and `shade(lit_depth=0.0, shade_depth=0.0)`. Do not combine `shade` with `poly` normals, and do not combine `miter_limit` with `outline.group`. When non-group parts interleave between members of an `outline.group`, each contiguous draw-order span of group members composites the shared exterior outline behind that span.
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

## Building, auditing, and `SpriteError`

`Sprite` wraps every `sprite_author_native` subcommand:

- `sprite.save(path, indent=2, compact=False)` writes the `bloody.sprite/1` JSON file with 2-space indentation by default. Pass `compact=True` to omit indentation and whitespace using `separators=(",", ":")` for a smaller `.sprite.json` file.
- `sprite.validate(strict=False)` returns the validation report dict with `ok`, `errors`, and `warnings`. Pass `strict=True` to forward `--strict` to the CLI so warnings also fail validation. On the CLI, `sprite_author_native validate` accepts both `bloody.sprite/1` documents and `bloody.spritesheet/1` manifests. Manifest validation verifies the referenced atlas PNG, checks `frame` rectangles against atlas bounds, checks `spriteSourceSize` against `sourceSize` and `frame` dimensions, rejects duplicate clip names, and checks that each clip contact's socket exists on every covered frame. Document validation rejects zero-length `poly.normal` values, zero-area polygons, and palettes exceeding `max_colors`. It also warns on unused `allow` entries, unused materials, unused palette entries, never-visible parts, always-empty parts, and out-of-canvas sockets.
- `sprite.render(out_path, clip="", frame=0, overlays=False)` writes a single frame PNG.
- `sprite.audit(out_path=None, strict=False, raise_on_fail=False)` runs the six-check audit suite and returns the `AuditReport` dict, including `pinholes_filled`, `filled_pinholes`, and `strict`. Pass `strict=True` to forward `--strict` to the CLI so warnings also fail the audit. Pass `raise_on_fail=True` to raise `SpriteError` with `stage="audit"` whenever `passed` is `False`. The audit checks tightened pixel and vector grounding and slide tolerances, checks vector ground bleed using pixels with `alpha >= 64`, detects horizontal pixel slide across the sole band on non-rotating `contact.part` contacts, warns on consecutive duplicate frames inside a clip, and warns when a `hit` box sits completely inside a `hurt` box. In vector mode, `specks` checks 8-connected opaque islands with `alpha >= 16` connectivity so antialiased tapered tips do not trigger false positives. For vector-mode pinholes, `specks` traces 8-connected transparent components with `alpha < 128` and flags enclosed 1-2 px components that contain at least one pixel with `alpha < 64`. That rule ignores open diagonal V-notches and reports true enclosed pinholes. In pixel mode, `specks` reports 1-2 px isolated opaque islands. Both `fill_pinholes` and pixel-mode `specks` trace 8-connected transparent components with `alpha < 128` and treat enclosed 1-2 px components as pinholes, so they do not flag or weld shut diagonal 1-px open air channels between parts. Both modes include a structured `specks` array of `{x, y, kind, size}` entries, capped at 64 entries per frame.
- `sprite.pack(out_dir, name=None)` and `pack_folder(frames_dir, out_dir, name=None, filter=None)` pack deduplicated trimmed atlases and `bloody.spritesheet/1` manifests with 3-decimal-place float formatting.
- `sprite.build(out_dir, sheet_layout="dual", audit=True, strict=False, treadmill=False, max_cols=0, name=None, keep_sheet=False, socket_labels=False)` writes `<name>.png`, `<name>.spritesheet.json`, `<name>.apng`, per-clip `<name>_<clip>.apng`, `<name>_sheet.png`, and `<name>.audit.json`. `sheet_layout` accepts `"dual"`, `"overlay"`, or `"clean"`. `"dual"` draws a clean art row above a bone-free overlay row with compact contact and event badges. Pass `socket_labels=True` to forward `--socket-labels` and draw socket name labels on contact-sheet overlays. Ground socket labels lock to their horizontal side in non-crossing order and fall back to vertical edges when horizontal slots fill. `"clean"` omits the overlay legend, shows document palette swatches in the pixel-mode header, and uses a compact header in vector mode. Pass `name` to override the output filename stem via `--name`. Pass `treadmill=True` to emit scrolling ground-reference `<name>_<clip>_treadmill.apng` previews for clips with `travel_px != 0`. Pass `max_cols > 0` to wrap contact-sheet clip rows after `max_cols` columns. Pass `audit=False` to skip auditing via `--no-audit`. Pass `strict=True` to forward `--strict` to the CLI and raise `SpriteError` if the CLI exits non-zero or reports any warnings or errors. Failed `build` and `build --strict` runs remove stale build artifacts from earlier builds while keeping the failed `<name>.audit.json`. Pass `keep_sheet=True` to forward `--keep-sheet` and keep `<name>_sheet.png` alongside `<name>.audit.json` on audit failure. Rebuilding removes stale `<name>_<clip>.apng` and `<name>_<clip>_treadmill.apng` files from renamed or removed clips, and rebuilding without `treadmill=True` removes all stale treadmill APNGs.

CLI failures emit structured JSON with the shape `{"ok": false, "stage": "...", "errors": [...]}` and raise `SpriteError`. Inspect `err.stage` for `usage`, `io`, `parse`, `validate`, `audit`, or `cli`, and read `err.report` for the full JSON response:

```python
try:
    result = sprite.build("out", sheet_layout="dual")
except bs.SpriteError as err:
    print(err.stage, err.report.get("errors"))
```

## Live preview in Bloody Studio

```sh
target/sprite_author_native serve out/pixel_knight.sprite.json --port 7745
target/bloody_studio attach 7745 --workspace plugin:bloody.sprite_author
```

Call `sprite.push_live(port=7745)` from Python to validate the document locally and reload it in Studio over loopback TCP. If local validation fails, `push_live` raises `SpriteError` without sending an RPC. Enable the `Treadmill` toggle in Studio to scroll a ground reference under clips with `travel_px != 0` so you can check foot slip live.
