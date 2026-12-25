# Author 2D sprites and animations with Python

Use `bloody_sprite.py` to write `bloody.sprite/1` documents with the Python standard library. The CPU-only `sprite_author_native` CLI validates documents, rasterizes pixel and vector frames across CPU cores, packs trimmed sprite sheets, writes lossless APNG and contact-sheet filmstrips, runs the six-check audit suite, and serves live previews to Bloody Studio.

Run these commands at the repository root:

```sh
blood build sprite_author_native.main -o target/sprite_author_native
python3 -m unittest pkg/sprite_author/sdk/test_sdk.py
```

## Modes and shapes

- `mode="pixel"` rasterizes at `1x` on the integer grid with edge-inclusive polygons, Bresenham strokes, 4-neighbor outlines, binary alpha, and strict palette membership.
- `mode="vector"` rasterizes at `4x` or `8x` supersampling using a 1-bit sample-mask compositor with mitered polygon outlines, rotated flat-facet normals, single-pass downsampling, and RGB edge bleed.
- Four shapes are supported: `poly`, `stroke`, `ellipse`, and `stamp`, plus per-frame shape overrides for deforming capes, plumes, blinks, and slash arcs.

## Helpers

`bloody_sprite.py` includes plain-Python helpers:
- `solve_2bone_ik`: 2-bone 2D inverse kinematics.
- `foot_roll_pose`: heel-strike, flat-stance, and toe-off trajectories matched to `travel_px`.
- `periodic_spring_chain`: multi-cycle damped spring chain that wraps cleanly across loop seams.
- `catmull_rom_flatten`, `warp_polygon`, `ribbon_polygon`, and `crescent_arc`.

## Live preview in Bloody Studio

```sh
target/sprite_author_native serve out/pixel_knight.sprite.json --port 7745
target/bloody_studio attach 7745 --workspace plugin:bloody.sprite_author
```

Call `sprite.push_live(port=7745)` from Python to reload the document in Studio.
