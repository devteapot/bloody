# Author models and animations with Python

Use `bloody_modeler.py` to write `bloody.model/2` documents with the Python standard library. The native modeler evaluates geometry, solves the rig, renders images, and exports GLB files. The [test suite](test_sdk.py) includes complete Kestrel and Juniper models.

Run these commands at the repository root.

```sh
blood build modeler_native.main -o target/modeler_native
python3 -m unittest pkg/modeler/sdk/test_sdk.py
export PYTHONPATH="$PWD/pkg/modeler/sdk:$PYTHONPATH"
```

The SDK looks for `bin_path=`, then `BLOODY_MODELER_BIN`, then `target/modeler_native`, then `modeler_native` on `PATH`. You can save JSON without the binary.

## Layer 1. Build the model

Use millimeters by default or set `units="m"`. The floor is at `y = 0`. Positive Y points up, positive Z points forward, and positive X is the character's left. Use `blender_to_bloody(x, y, z)` to convert Blender coordinates to `(x, z, -y)`.

Start a Python script with the robot's pelvis. Call a builder on a node to place a child in that node's local coordinates. Each node needs a unique ID.

```python
import bloody_modeler as bm

m = bm.Model("Kestrel")
steel = m.material("steel", "#AABBCC", metallic=0.8, roughness=0.3)
root = m.group("Kestrel", at=(0, 735, 0))
root.box("Pelvis", (0, 0, 0), (350, 80, 120), steel, bevel=5)
```

Choose the builder that matches the part.

| Task | Builders and options |
| --- | --- |
| Make a solid | Use `box`, `sphere`, `cyl`, `cone`, `torus`, `slab`, or `rim`. Use `rod` for two endpoints. |
| Shape a cross section | Pass `rrect`, `circle`, `ellipse`, `ngon`, `stadium`, or `polygon` to `extrude` or `loft`. A loft takes a list of `(offset, profile)` pairs. Use `lathe` to revolve a profile. |
| Sweep a path | Call `tube` with a radius or a profile. Set `scales` per point. Use `bands=[(0.5, steel)]` to change material halfway along one closed mesh. |
| Blend volumes | Pass a list of `sdf_sphere`, `sdf_ellipsoid`, `sdf_capsule`, `sdf_cone`, `sdf_box`, `sdf_torus`, or `sdf_chain` calls to `sdf`. Use `op="subtract"` to cut a hole or `sdf_paint(shape, material)` for a marking. |
| Supply topology | Call `mesh(id, positions, faces, material)`. Face indices start at zero. |
| Repeat parts | Define a `prototype` and place each `instance`. Use `between` for a group whose local Y axis follows two endpoints. |

Chain modifiers in evaluation order. For example, use `polygon(points, closed=False)` for an open loft, then call `.solidify(3).bend(angle_deg=20)`. Other modifiers include `mirror`, `array_linear`, `array_radial`, `subdiv`, `taper`, `twist`, and `weighted_normals`.

## Layer 2. Add joints and rigid parts

Continue the robot script. Promote an existing group to keep its ID, children, and rest transform. The joint rotates around the node origin. Use a free root so the pelvis can drop during a step.

```python
m.promote_to_joint("Kestrel", kind="free")
for side, sign in [("L", 1), ("R", -1)]:
	hip = root.joint(f"Hip.{side}", (149 * sign, 0, 0), limits_deg=(-85, 35))
	knee = hip.joint(f"Knee.{side}", (0, -286, 0), limits_deg=(-5, 110))
	ankle = knee.joint(f"Ankle.{side}", (0, -275, 0), limits_deg=(-28, 32))
	boot = ankle.box(f"Boot.{side}", (0, -87, 0), (120, 174, 210), steel)
	boot.socket("ground", (0, -87, 0))

m.rig(root="Kestrel", consolidate_rigid=True)
```

Use `m.node("Boot.L")` to get a `NodeHandle` for an existing node. For example, `m.node("Boot.L").socket("heel", (0, -87, -90))` adds a socket to the left boot. An unknown ID raises `KeyError`.

Choose a joint kind before you write poses. Use document units for distances and degrees for angles.

| Kind | Joint settings | Pose value |
| --- | --- | --- |
| `hinge` by default | `axis`, `limits_deg` | `-14` |
| `ball` | `swing_deg`, `twist_axis`, `twist_deg` | `(0, 12, 0)` in X, Y, Z order with YXZ rotation |
| `slide` | `axis`, `slide_limits` | `30` along the axis |
| `free` | The joint can translate and rotate. | `{"offset": (0, -45, 0), "rot_deg": (0, 5, 0)}` |
| `fixed` | The joint follows its parent. | Omit the joint. |

Set `length` to override the distance to the first child joint. Set `deform=False` to exclude a joint from skin weights. Rigid children follow their parent. Call `part.bind("Knee.L")` to attach an existing part at its current world position. Set `consolidate_rigid=True` to merge rigid parts by material on export.

### Drive a hose and a piston

Use socket names such as `Elbow.L/port` for fittings. Give each tangent in its fitting's local coordinates. Order the helper joints along the hose. By default, the driver spaces them evenly. Use `helper_anchors` to specify their positions as fractions of the hose length.

```python
arm = root.joint("Shoulder.L", (200, 200, 0))
arm.socket("port", (0, 0, -30))
arm.joint("Elbow.L", (0, -200, 0)).socket("port", (0, -50, -30))
arm.joint("ElbowHose.L", (0, -125, -30), kind="fixed")
down = (0, -1, 0)
driver = bm.hose_driver("Shoulder.L/port", "Elbow.L/port", down, down, ["ElbowHose.L"])
hose = m.tube("FlexLine.L", [(200, 935, -30), (200, 685, -30)], 6, steel)
hose.skin_path(["Shoulder.L", "ElbowHose.L", "Elbow.L"], anchors=[0, 0.5, 1],
	blend=0.8, rigid_start_len=20, rigid_end_len=20, hose_driver=driver)

lift = root.joint("Lift", (0, 200, 0), kind="slide", axis=(0, 1, 0), slide_limits=(0, 60))
lift.socket("end")
root.joint("Sleeve", kind="fixed").cyl("Barrel", (0, 75, 0), 18, 150, steel)
lift.joint("Rod", kind="fixed", rot_deg=(0, 0, 180)).cyl("Shaft", (0, 60, 0), 12, 120, steel)
m.piston("Sleeve", "Rod", "Kestrel", "Lift/end", axis=(0, 1, 0))
```

The rigid lengths keep the hose ends attached. The piston driver aims the sleeve and rod at opposite anchors.

### Pose and animate the robot

Key times and contact windows use seconds. Use `base` to inherit a pose. Set `mirror=True` to fill the opposite side. The rig matches `.L` and `.R` by default. Change `mirror_suffix_l` and `mirror_suffix_r` or supply `mirror_pairs=[("LeftHip", "RightHip")]` for other names.

```python
m.pose("crouch", {"Hip.L": -10, "Knee.L": 20}, mirror=True)
walk = m.clip("walk", duration=1, fps=60)
walk.key(0, {"Kestrel": {"offset": (0, -45, 0)}, "Hip.L": -14, "Ankle.L": 14})
walk.key(0.25, {"Kestrel": {"offset": (0, -35, 0)}, "Hip.L": 0, "Ankle.L": 0})
walk.mirror_cycle().root_motion((0, 0, 300))
walk.plant("Boot.L", window=(0, 0.42), ik_tip="Ankle.L", sole_nodes=["Boot.L"])
walk.plant("Boot.R", window=(0.5, 0.92), ik_tip="Ankle.R", sole_nodes=["Boot.R"])

wave = m.clip("wave", duration=1.6, loop=False)
wave.key(0, pose="rest").key(0.6, {"Elbow.L": -40, "Lift": 30})
wave.key(1.6, pose="rest", ease="ease")
```

Omitted joints hold their last value. Use `pose="rest"` to reset all joints. Set `ease` to `spline`, `linear`, `ease`, or `step`. Keep each step channel separate from continuous interpolation.

Use `mirror_cycle()` to shift mirrored keys by half a cycle. Call `plant` for each foot. Omit `window` to detect contact by height. Set `heel_socket` and `toe_socket` to check the sole. Pass the IDs of the meshes that touch the floor in `sole_nodes`. For a two-piece sole, use `sole_nodes=["Heel.L", "Tread.L"]`.

For other inverse kinematics targets, call `clip.ik(tip, [(time, world_position)], pole=(0, 0, 1))`. The available solvers are `two_bone`, `fabrik`, and `aim`.

By default, `root_motion` records travel per cycle and leaves the clip in place. Pass `yaw_deg` to turn or `bake=True` to put travel on the root track.

## Bind an organic character

Start a separate character with a fixed root. Limit the candidate bones to those that should affect the coat. The automatic solver uses a voxel grid. Use `skin_nearest` for a preview based on bone distance.

```python
import bloody_modeler as bm

j = bm.Model("Juniper")
fur = j.material("fur", "#AB6428")
cream = j.material("cream", "#FFE2BE")
hips = j.joint("Root", kind="fixed", deform=False).joint("Hips", (0, 100, 0), kind="ball")
hips.joint("Chest", (0, 90, 0), kind="ball", length=60)
j.rig(root="Root", skin_voxel=10)
coat = j.sdf("Coat", [bm.sdf_ellipsoid((0, 155, 0), (80, 115, 65))], fur, voxel=15)
coat.skin(["Hips", "Chest"], blend=0.3, smooth_iters=2, regions=[
	bm.skin_sphere("Chest", (0, 215, 0), 55, falloff=10),
	bm.skin_box("Hips", (0, 90, 0), (45, 35, 40)),
])
mantle = j.sphere("Mantle", (0, 205, 0), (83, 60, 70), cream)
mantle.skin_transfer(["Coat"], max_dist=120, normal_min_dot=-0.9)
j.box("Map case", (85, 170, 0), (15, 60, 45), cream).bind("Chest")
```

Regions give one bone full weight inside a shape. Use world coordinates at rest. A box takes half extents. A capsule takes two endpoints and a radius. Set `falloff` to blend outside the shape. A group passes its skin to descendants until a child sets its own skin or rigid binding.

Transfer interpolates weights on the closest eligible host triangle. Set `max_dist` to zero for unlimited distance. Set `normal_min_dot` to -1 to accept any normal.

### Keep tail bands together

Give every band the same world path at rest. Use increasing anchors between zero and one. For a single tube, omit `path_points` to use its own path.

```python
bones = ["Tail1", "Tail2", "Tail3"]
path = [(0, 100, -60), (0, 100, -150), (0, 100, -240)]
parent = hips
for i, name in enumerate(bones):
	parent = parent.joint(name, (0, 0, -90 if i else -60), kind="ball", twist_axis=(0, 0, -1))
for i, material in enumerate([fur, cream]):
	band = j.tube(f"Band{i}", path[i:i+2], 25, material)
	band.skin_path(bones, path_points=path, anchors=[0, 0.5, 1], blend=1)

vertices = [(-12, 126, -135), (12, 126, -135), (0, 126, -175)]
rows = bm.centerline_gaussian_weights(vertices, path, [0, 0.5, 1], sigma=0.2)
j.mesh("Tuft", vertices, [[0, 1, 2]], cream).skin_explicit(bones, *rows)
```

For `skin_explicit(bones, joints, weights)`, supply one row per source vertex. On a plain `mesh`, use the order of `positions`. Every copy at a sharp edge or material seam inherits the same row. For generated geometry or modifiers that change topology, use the vertex order after generation and modifiers, before the evaluator splits vertices. Each row has four indices into `bones` and four weights. Pad unused slots with zeros.

To give split copies different weights, supply one row per evaluated vertex across all material parts in part order. The evaluator uses this order whenever the row count matches the evaluated count, even if both counts are equal.

The Gaussian helper projects vertices onto the path and normalizes the four closest influences. Anchors and `sigma` use fractions of total path length. Matching seam positions get identical rows when both bands use the same inputs. For a vertical blend, use `bm.height_mask_weights(vertices, 0, 1, y_low=100, y_high=190)`. Both helpers return `joints, weights`.

### Add follow-through or supply solved frames

`oscillate` writes spline keys every quarter period. Give `phase` in turns and `lag` in seconds per child. For a solved clip, use `baked_frame` in increasing time order. Include zero and the exact duration. Solved frames bypass sparse interpolation and inverse kinematics.

```python
idle = j.clip("idle", duration=3)
idle.oscillate("Tail1", (0, 8, 0), phase=0.1, chain=bones[1:], lag=0.08)
solved = j.clip("turn", duration=1, fps=90, loop=False)
for i in range(91):
	solved.baked_frame(i / 90, {"Chest": (0, i / 9, 0)})
```

## Inspect and export

Use `validate` to check the document. Use `rig_info` to check joint order, parents, limits, skin modes, and clip count. Request a vertex to inspect its bone names and weights.

```python
m.save("out/kestrel.json")
print(m.validate(), m.rig_info())
print(j.weights("Coat"), j.weights("Tuft", vertex=0))
m.render("out/wave.png", clip="wave", time=0.6)
m.export("out/kestrel.glb", verify=True)
```

Use `m.audit_config` to change individual settings. Distances use document units. The audit measures `coplanar_min_area` in square millimeters. Set `contact_tolerance` before calling `expect_contact` to change its default gap.

```python
m.audit_config(floor_tol=0.5, max_penetration=1, contact_tolerance=0.25,
               target_height=1000, height_tol=20, allow_coplanar=False, coplanar_min_area=4)
```

Use `expect_contact(a, b, max_gap)`, `expect_clearance(a, b, min_gap)`, and `allow_intersection(a, b, max_depth)` to describe part fit. Use `allow_detached` for separate parts and `allow_hidden` for enclosed parts. Run `m.audit("out/audit.json")` for a static report.

The following calls require a native build with the animation inspection commands. Use `probe` to check a socket over time. A filmstrip shares one camera across all frames. Set `travel=True` to view root motion. The sweep returns the contents of `sweep.json`. Its distance settings ending in `_mm` always use millimeters.

```python
print(m.probe("walk", "Boot.L/ground"))
m.filmstrip("out/walk.png", clip="walk", frames=8, cols=4, view="side", overlay="skeleton", header=True)
m.filmstrip("out/poses.png", poses=["rest", "crouch"], cols=2)
j.render("out/coat.png", clip="idle", mode="bone_weights", bone="Chest", focus="Coat")
m.sweep_config(pose_samples=16, slide_tol_mm=2)
report = m.sweep("out/sweep", clip="walk", render_worst=True)
m.frames("out/frames", clip="walk", fps=30, cycles=2, travel=True, video="mp4")
m.export("out/walk.glb", verify=True, probe_out="out/probe.json")
```

Each filmstrip cell has a caption below the image with the pose name or the frame index and time in seconds. Set `header=True` to show the view and, for clips, the name and source frame rate. The adjacent JSON file records `caption_height` and `header_height` in pixels. The `render` and `frames` commands leave images uncaptioned.

Omit `video` for PNG files alone. The SDK keeps the PNG files and adds `animation.mp4` or `animation.webp` in the same directory. Read the path in the result's `video` field. Install ffmpeg on `PATH` or at `/opt/homebrew/bin/ffmpeg`. MP4 needs `libx264` with `yuv420p`. Animated WebP needs `libwebp_anim`. Check the installed encoders with `ffmpeg -encoders`.

For a contact sheet and a static audit in one session, run `m.build("out/build", views=("front_3q", "side"), sheet=True, audit=True)`. The build uses orthographic projection by default. Set `ortho=False` for perspective.

## Update a model in Bloody Studio

Start the server and attach Studio in separate terminals.

```sh
target/modeler_native serve out/kestrel.json --port 7744 --width 800 --height 600 --ssaa 1
target/studio attach 7744 --workspace plugin:bloody.modeler
```

After you edit the model in Python, run `m.push_live(port=7744)` to reload the document.
