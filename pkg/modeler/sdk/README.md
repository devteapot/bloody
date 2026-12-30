# Author models and animations with Python

Use `bloody_modeler.py` to write `bloody.model/2` documents with the Python standard library. The `field`, `paint` and `skin_field` calls also need numpy. The native modeler evaluates geometry, solves the rig, renders images, and exports GLB files. The [test suite](test_sdk.py) includes complete Kestrel and Juniper models.

Run these commands at the repository root.

```sh
blood build modeler_native.main -o target/modeler_native
uv run --with numpy python -m unittest pkg/modeler/sdk/test_sdk.py
export PYTHONPATH="$PWD/pkg/modeler/sdk:$PYTHONPATH"
```

The SDK looks for `bin_path=`, then `BLOODY_MODELER_BIN`, then `target/modeler_native`, then `modeler_native` on `PATH`. You can save JSON without the binary unless the model is painted.

Run a script that uses numpy with `uv run --with numpy script.py`. The other calls work with plain `python3`.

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
| Shape a cross section | Pass `rrect`, `circle`, `ellipse`, `ngon`, `stadium`, or `polygon` to `extrude` (with `depth_segs` for length subdivisions) or `loft`. A loft takes a list of `(offset, profile)` pairs. Use `lathe` with `(r, y)` points or `polygon(...)` to revolve a profile. |
| Sweep a path | Call `tube` with a radius or a profile. Set `scales` per point. Use `bands=[(0.5, steel)]` to change material halfway along one closed mesh. |
| Blend volumes | Pass a list of `sdf_sphere`, `sdf_ellipsoid`, `sdf_capsule`, `sdf_cone`, `sdf_box`, `sdf_torus`, or `sdf_chain` calls to `sdf`. Use `op="subtract"` to cut a hole or `sdf_paint(shape, material)` for a marking. |
| Shape a formula | Call `field(id, fn, lo, hi, voxel, material)` with any numpy distance function. |
| Cover a curved surface | Call `plate(id, fn, outline, bottom, top, material)` for a panel, badge, or window that follows the surface of a formula. Pass `frame=(inner, outer)` for a bezel, `allow_gaps=True` to omit faces whose rays miss, and `at`, `rot_deg`, `scale` to place the resulting mesh. |
| Place code in a part's coordinates | `m.world_matrix("Node")` or `m.world_matrix("Node/socket")` returns its 4x4 matrix at rest. |
| Hang a hose | Call `m.hose(id, start, end, radius, material, ...)` between two fittings on joints, with optional `bow` direction. |
| Supply topology | Call `mesh(id, positions, faces, material)`. Face indices start at zero. Pass `face_materials=[...]` with one name per face to use several materials. |
| Repeat parts | Define a `prototype(name, geometry, material=..., modifiers=...)` and place each `instance`. Use `between` for a group whose local Y axis follows two endpoints. |

Material transparency uses `opacity` in `[0, 1]`, `alpha_mode` (`"opaque"`, `"mask"`, or `"blend"`), and `alpha_cutoff` in `[0, 1]` on `m.material(...)`.

A `prototype` takes a `geometry` dict whose `"kind"` is one of `"box"`, `"sphere"`, `"ellipsoid"`, `"cylinder"`, `"torus"`, `"loft"`, `"slab"`, `"rim"`, `"lathe"`, `"tube"`, `"sweep"`, `"sdf"`, `"extrude"`, or `"mesh"`, with the matching geometry fields (for example `{"kind": "box", "size": {"x": 20, "y": 20, "z": 20}}`), plus optional `material`, `modifiers`, `smooth`, and `auto_smooth_deg`.

Profile builders (`extrude`, `loft`, `slab`, `rim`, and `plate`) map 2D profile coordinates `(u, v)` to 3D axes using `axis_basis`.

| Axis | `u` axis | `v` axis | `array_radial` offset axis |
| --- | --- | --- | --- |
| `"x"` | `-Z` | `+Y` | `-Z` |
| `"y"` | `+X` | `-Z` | `+X` |
| `"z"` | `+X` | `+Y` | `+X` |

Chain modifiers in evaluation order. For example, use `polygon(points, closed=False)` for an open loft, then call `.solidify(3).bend(angle_deg=20)`. Other modifiers include `mirror`, `array_linear`, `array_radial`, `subdiv`, `taper`, `twist`, `weighted_normals`, and `reduce`. On `bend`, `bend_axis` must differ from `axis`.

### Shape a part with a formula

Use `field` when the ready-made shapes do not fit. Pleats, folds, tapered ears, rims, vents and pointed fur tufts are each a few lines of numpy. The function receives points with shape `(N, 3)` in node space. It returns `N` numbers that are negative inside the shape. The values should be close to a distance in model units. Use a voxel of about a third of the thinnest detail.

```python
import numpy as np

def skirt(p):
	angle = np.arctan2(p[:, 0], p[:, 2])
	radius = np.hypot(p[:, 0], p[:, 2])
	drop = np.clip((300 - p[:, 1]) / 240, 0, 1)
	wall = 90 + 84 * drop + 8 * drop * np.cos(12 * angle)      # pleats deepen towards the hem
	shell = np.abs(radius - wall) - 3                          # 6 mm thick cloth
	vent = np.maximum(np.abs(p[:, 0]) - 12 * drop, -p[:, 2])   # a slit at the front
	return np.maximum.reduce([shell, p[:, 1] - 300, 60 - p[:, 1], -vent])

s = bm.Model("Skirt")
cloth = s.material("cloth", "#4060A0", roughness=0.8)
part = s.field("Skirt", skirt, (-200, 50, -200), (200, 310, 200), 3, cloth)
part.reduce(0.3)
```

Combine shapes with `np.minimum` for a union, `np.maximum(a, b)` for an overlap and `np.maximum(a, -b)` for a cut. Creases from these calls stay sharp. Use `bm.smooth_min(a, b, k)` and `bm.smooth_max(a, b, k)` for a rounded join of width `k`. `bm.outline_distance(outline, u, v)` gives the distance to a 2D profile such as `bm.rrect(80, 40, 10)`. It serves to cut a recess, and to paint a mark with that outline.

The mesher splits the cells near a bend into 3 cells per side, so rims, grooves and cuts need no finer voxel. Set `detail=1` to turn that off, or `detail=4` for very thin edges. It also finds grooves and ribs that pass between two grid points, down to a third of the voxel.

Pass `keep=lambda p: ...` to drop the surface under clothing. It receives vertices and returns True for those to keep. Pass `face_materials=lambda centres: ...` to choose a material per face. That border follows the voxels, so paint the surface when you need a clean line.

The mesher calls the function from several threads with blocks of points. Make each result depend only on its own point. Blocks far from the surface are skipped, so return values close to a distance. A small separate part can go missing when the function changes much faster than distance around it. Divide the function by its steepest slope in that case. The mesh is always closed, and each edge joins two faces.

Call `reduce(0.3)` to keep 30 percent of the triangles. Start with a fine voxel and reduce afterwards. This keeps tips and folds sharper than a coarse voxel. On a part that bends, set `max_edge` so that joints keep enough vertices.

### Lay plates and frames on a curved surface

Pass the same formula to `plate` that shaped the part. The outline is projected along `axis` onto the surface. `bottom` and `top` are heights over it, and negative heights lie inside. This cuts a recess in a helmet, puts glass in it and frames the edge. The mesh is coarse on flat ground and finer where the surface bends.

```python
h = bm.Model("Helmet")
paint, glass, trim = h.material("paint", "#E0D8C0"), h.material("glass", "#04161C", roughness=0.1), h.material("trim", "#7C858F", metallic=0.9)
window = bm.rrect(180, 90, 40)

def dome(p):
	return (np.linalg.norm(p / [150, 130, 140], axis=1) - 1) * 130

def helmet(p):
	d = dome(p)
	recess = np.maximum.reduce([bm.outline_distance(window, p[:, 0], p[:, 1] - 10), -(d + 16), -p[:, 2]])
	return bm.smooth_max(d, -recess, 3)

h.field("Helmet", helmet, (-160, -140, -150), (160, 140, 150), 4, paint).reduce(0.3)
h.plate("Visor", dome, window, -20, -10, glass, center=(0, 10))
h.plate("Bezel", dome, window, -12, 4, trim, center=(0, 10), frame=(4, 7), bevel=3)
h.plate("Badge", dome, bm.circle(18), -3, 3, trim, axis="x")
h.render("out/helmet.png")
```

## Paint the surface

Flat materials suit separate hard parts. For markings, stitching, trim, cloth texture and soft colour changes, paint the finished meshes. The engine unwraps every mesh that uses the material into one picture, so you never handle texture coordinates.

```python
def cloth_color(s):
	color = np.tile(bm.rgb("#4060A0"), (len(s), 1))
	color *= (0.9 + 0.2 * bm.value_noise(s.pos, 10))[:, None]
	trim = bm.smoothstep(76, 74, s.pos[:, 1])[:, None]
	color = color * (1 - trim) + bm.rgb("#E0B040") * trim
	angle = np.arctan2(s.pos[:, 0], s.pos[:, 2])
	stitch = (np.sin(120 * angle) > 0) & (np.abs(s.pos[:, 1] - 80) < 1)
	color[stitch] = bm.rgb("#F5E6CC")
	return color

s.paint("cloth", cloth_color, size=2048, shadow=0.5)
s.render("out/skirt.png")
print(s.paint_info)
```

The function returns one of these outputs.

- An sRGB array with shape `(len(s), 3)` and values in `[0, 1]`.
- A straight sRGBA array with shape `(len(s), 4)` and values in `[0, 1]`. Set `alpha_mode="mask"` or `alpha_mode="blend"` on the material before returning four channels. The renderer and GLB exporter multiply `opacity` by the texture alpha (`opacity * texel.a`).
- A dict with required `"color"` of shape `(len(s), 3)` or `(len(s), 4)`, plus optional 1D `"roughness"`, `"metallic"`, and `"height"` arrays of shape `(len(s),)`. Both `"roughness"` and `"metallic"` use linear values in `[0, 1]`. When a dict includes only one of `"roughness"` or `"metallic"`, the SDK fills the omitted channel from the material's scalar value. `"height"` is an unclamped height in model units, where positive values raise the surface. The SDK differentiates `"height"` on the atlas grid and writes a linear RGB8 `normal_png`. Omitting `"height"` produces no normal map, and a dict with only `"color"` emits neither a metallic-roughness map nor a normal map. Use `smoothstep` to spread abrupt height changes over about three texels. `normal_png` matches Bloody's PBR shader tangent frame. External MikkTSpace viewers may show small normal differences on strongly tilted charts.

| Member | Value |
| --- | --- |
| `s.pos`, `s.normal` | World position at rest in model units and unit surface direction. Both have shape `(N, 3)`. |
| `s.shade` | How much nearby surfaces hide the point, from 0 to 1. Requires a positive ray count, so pass `rays=64` when `shadow=0`. |
| `s.on("Head", "Ear.L")` | Mask of the points on those nodes. |
| `s.interpolate("Tail", values)` | One value or row per vertex of the node, spread over its points. Use the vertex order of `m.node("Tail").vertices()`. |

`shadow` darkens creases and contact areas in RGB by up to that share and leaves alpha, roughness, metallic, and height unchanged. Shadow rays hit triangles without testing texture alpha, so set `shadow=0` or pass `shadow_exclude` for masked foliage cards and cutouts. `shadow` is computed for the picture, so large triangles do not smear it. `shadow_reach` sets the longest shadow distance in model units. `rays` sets the ambient-occlusion ray count per texel. When `rays` is `None`, the default uses 64 rays for `shadow > 0` and 0 rays for `shadow == 0`. Pass `rays=64` with `shadow=0` to read `s.shade` in the paint function without darkening RGB. Accessing `s.shade` when the effective ray count is 0 raises `ValueError`. Pass `shadow_exclude=[...]` to stop specific nodes from casting baked ambient-occlusion shadows onto this material, or set `shadow_self_only=True` so only meshes sharing this material cast shadows onto it. Large pictures are painted in blocks on several threads. The SDK checks a 4096-point probe across the atlas and falls back to one full call when a whole-array calculation, such as `s.pos[:, 1].max()`, disagrees with the blocks. Because the probe samples 4096 points, a whole-array reduction applied only inside a tiny localized patch can miss the probe. Compute fixed bounds or constants outside the paint function instead. Each material can have its own `shadow_reach` at no extra cost. Painting runs when you save, render, export, sweep, or push the model, and runs again when a mesh or material changes. Material borders and part borders do not limit the picture, so several nodes can share one painted material. When you bake a metallic-roughness map, editing the material's scalar `metallic` or `roughness` fields in the saved JSON does not change that baked map. Repaint in Python to update it.

Check `paint_info` for the picture scale. A line needs about three pixels to look clean, so raise `size` to 4096 for fine stitching on a large character. Nodes that share one prototype also share its paint.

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
| `ball` | `twist_axis` along the bone, `swing_deg`, `twist_deg` | `(0, 12, 0)` in X, Y, Z order with YXZ rotation |
| `slide` | `axis`, `slide_limits` | `30` along the axis |
| `free` | The joint can translate and rotate. | `{"offset": (0, -45, 0), "rot_deg": (0, 5, 0)}` |
| `fixed` | The joint follows its parent. | Omit the joint. |

For a ball joint, `swing_deg` is the largest tilt of the bone. One number gives a round cone. Most shoulders, hips and ankles need a different angle on each side. Give the tilt toward both sides of two joint axes. One such joint replaces a chain of hinges.

```python
legs = bm.Model("Legs")
body = legs.joint("Pelvis", (0, 400, 0), kind="free")
for side, sign in [("L", 1), ("R", -1)]:
	out, inward = ("+x", "-x") if sign > 0 else ("-x", "+x")
	thigh = body.joint(f"Thigh.{side}", (60 * sign, 0, 0), kind="ball", twist_axis=(0, -1, 0), twist_deg=(-20, 20),
		swing_deg={out: 40, inward: 5, "+z": 60, "-z": 30})
	shank = thigh.joint(f"Shank.{side}", (0, -180, 0), limits_deg=(-5, 130))
	shank.joint(f"Foot.{side}", (0, -180, 0), kind="ball", twist_axis=(0, -1, 0), swing_deg=50)
```

The axes belong to the joint at rest. Pick the two that cross the bone, such as y and z for an arm that points along x. Between two sides the limit follows an ellipse. The sweep tests each side and names it, for example `Thigh.L@swing+z`.

Start with rough limits. After the last clip, call `m.fit_limits()` to tighten each moved joint's limits to the exact range used by poses and clips (`margin_deg=0.0` by default). Pass `margin_deg=2` to add margin only on sides that moved away from zero. Authored hard limits are never widened unless fixing a `pose_limits` violation, and an unused zero boundary is never pushed past zero. Unmoved joints keep their limits unless you pass `lock_unused=True`. Pass `joints=["Thigh.L", "Thigh.R"]` to restrict fitting to those joints even when widening a violation. It covers splines, IK, and foot plants between the keys, and returns the range of each fitted joint as text. If a key leaves the limits, `validate` returns `ok=False` and lists the joint, the first clip and time, and the limits it needs.

Set `length` to override the distance to the first child joint. Set `deform=False` to exclude a joint from skin weights. Rigid children follow their parent. Call `part.bind("Knee.L")` to attach an existing part at its current world position. Set `consolidate_rigid=True` to merge rigid parts by material on export.

### Drive hoses, pistons, and coupled joints

Give each end of a hose a socket on a part that moves with a joint. Both tangents point along the hose from start to end, in the coordinates of their fitting. `m.hose` adds the tube, its helper joints, and the skin using a two-segment cubic Hermite centerline that keeps its rest length in every pose. Set `slack` to the share by which the fittings move apart, so that the hose does not stretch. Pass `bow=(x, y, z)` to set an explicit world bow direction when tangents are collinear or planar.

```python
arm = root.joint("Shoulder.L", (200, 200, 0))
arm.socket("port", (0, 0, -30))
arm.joint("Elbow.L", (0, -200, 0)).socket("port", (0, -50, -30))
m.hose("FlexLine.L", "Shoulder.L/port", "Elbow.L/port", 6, steel, start_tangent=(0, -1, -0.5), end_tangent=(0, -1, 0.5),
	slack=0.1, fittings=steel)

lift = root.joint("Lift", (0, 200, 0), kind="slide", axis=(0, 1, 0), slide_limits=(0, 60))
lift.socket("end")
root.joint("Sleeve", kind="fixed").cyl("Barrel", (0, 75, 0), 18, 150, steel)
lift.joint("Rod", kind="fixed", rot_deg=(0, 0, 180)).cyl("Shaft", (0, 60, 0), 12, 120, steel)
m.piston("Sleeve", "Rod", "Kestrel", "Lift/end", axis=(0, 1, 0))
```

The piston driver aims the sleeve and rod at opposite anchors. Both may be solid, because the sweep lets the rod slide inside the sleeve. It reports a pose that pulls the rod out of the sleeve, or that pushes either of them into another part. For a hose that you mesh yourself, pass `bm.hose_driver(...)` to `skin_path` and order the helper joints along the hose.

Use `m.drive(joint, source_or_terms, ratio=1.0, *, offset=0.0)` to couple a hinge (degrees) or slide (document units) joint linearly to one or more source joints (`follower = offset + sum(ratio * source)`). Pass a single source joint with `ratio`, a `{source: ratio}` dict, or a list of `(source, ratio)` pairs.

```python
m.drive("Finger2.L", "Finger1.L", 0.8)
m.drive("SpineMid", {"SpineLow": 0.5, "Chest": 0.5}, offset=2.0)
```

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
wave.key(0, pose="rest").key(0.6, {"Elbow.L": -40, "Lift": 30}, ease="ease")
wave.key(1.6, pose="rest")
```

Omitted joints hold their last value in both `key()` and `baked_frame()`. Pass `pose="rest"` to reset all joints, or pass another named pose. Set `ease` to `spline`, `linear`, `ease`, or `step`. `ease` applies to the outgoing segment starting at that key and ending at the next key, so put it on `t = 0.6` rather than the final key of a non-looping clip. Keep each step channel separate from continuous interpolation.

Use `mirror_cycle()` to shift mirrored keys by half a cycle. Call `plant` for each foot. Put its sockets on the foot joint. A socket on a skinned mesh does not bend with the mesh, so contacts and inverse kinematics reject it. Omit `window` to detect contact by height. When a stance runs over the end of a loop, pass a window that ends before it starts, such as `(0.9, 0.3)`. Set `heel_socket` and `toe_socket` to check the sole. Pass the IDs of the meshes that touch the floor in `sole_nodes`. For a two-piece sole, use `sole_nodes=["Heel.L", "Tread.L"]`. Optional `pole`, `lock_yaw=False`, and `ramp_frames` control the plant solver's bend plane, yaw locking, and stance blend length.

Call `clip.ik` to move a hand or foot along a path. Each target is `(time, pos_or_node)`, `(time, pos_or_node, rotation)`, `(time, pos_or_node, rotation, pole)`, or a dict with `t` and `pos` or `target_node`. Pass a string such as `"Hand.R/grip"` as the position to track a moving node or socket after upstream forward kinematics. `chain` defaults to `2` for `"two_bone"` and `1` for `"aim"`, and must be passed explicitly for `"fabrik"`. Omit `pole` to let the solver choose the pole direction automatically, or set a clip-level `pole` or per-key `pole`. Pass `windows=[(from_s, to_s)]` and `ramp_s` to blend IK in and out over time. The rotation turns the tip joint away from its rest pose in world axes, so `(0, 0, 0)` keeps a foot level however the hips turn. Targets join in straight lines, so sample a curved path once per frame. On a clip with `root_motion`, write the path in place because a planted foot moves backward by the travel.

```python
import math

step = legs.clip("step", duration=1, fps=30, loop=False)
step.key(0, {"Pelvis": {"offset": (0, -40, 0), "rot_deg": (0, 8, 0)}})
step.key(1, {"Pelvis": {"offset": (0, -40, 60), "rot_deg": (0, -8, 0)}})
path = []
for i in range(31):
	t = i / 30
	lift = math.sin(math.pi * t)
	path.append((t, (60, 40 + 50 * lift, 120 * t), (15 * lift, 0, 0)))
step.ik("Foot.L", path).ik("Foot.R", [(0, (-60, 40, 0), (0, 0, 0))])
```

`ik` also works on a clip made with `baked_frame`. You then write the body, arms and head for each frame and leave the legs to the solver. `plant` only checks the contact on such a clip and does not move the foot. Start and end each stance on a frame. The other solvers are `fabrik` for longer chains and `aim`.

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

Transfer interpolates weights on the closest eligible host triangle. Set `max_dist` to zero for unlimited distance. Set `normal_min_dot` to -1 to accept any normal. Pass `rigid=True` to assign every vertex of the transferred part to the single dominant bone on its host.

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

For generated or reduced meshes, use `skin_field`. It gives your function the world position of every vertex after the modifiers, and the function returns one weight per bone. Call it after the last modifier.

```python
band = j.field("Scarf", lambda p: np.linalg.norm((p - [0, 235, 0]) / [70, 18, 62], axis=1) * 18 - 18,
	(-80, 210, -70), (80, 260, 70), 4, cream).reduce(0.4, max_edge=15)
def scarf_weights(p):
	up = bm.smoothstep(225, 245, p[:, 1])
	return np.stack([1 - up, up], axis=1)
band.skin_field(["Hips", "Chest"], scarf_weights, smooth_iters=4)
```

`smooth_iters` averages the weights along the surface. Use it when the sweep reports stretched or flipped triangles. Surfaces that are close but not connected, such as two legs or a sleeve and the body, do not mix. Leave it at zero where a border must stay exact.

To give split copies different weights, supply one row per evaluated vertex across all material parts in part order. The evaluator uses this order whenever the row count matches the evaluated count, even if both counts are equal.

The Gaussian helper projects vertices onto the path and normalizes the four closest influences. Anchors and `sigma` use fractions of total path length. Matching seam positions get identical rows when both bands use the same inputs. For a vertical blend, use `bm.height_mask_weights(vertices, 0, 1, y_low=100, y_high=190)`. Both helpers return `joints, weights`.

### Add follow-through or supply solved frames

`oscillate` appends native sinusoidal layers (`OscillateSpec`) evaluated per sample in joint space, rather than injecting sparse keys. Pass a scalar for hinge `deg`, a 3-tuple for ball or free `rot_deg`, or a dict with `deg`, `rot_deg`, and `offset`. Set `cycles` as any positive float, `phase` in turns, `offset`, `bias`, `window=(start_s, end_s)`, and optional `chain` with `lag` in seconds per child. Multiple `oscillate` calls on the same joint add together.

For a solved clip, use `baked_frame(t, joints=None, *, pose="")` in increasing time order. Include zero and the exact duration. Omitted joints hold their last value, and `pose="rest"` resets all joints. Baked frames bypass sparse interpolation and foot-plant locking. `ik` still solves on top of baked frames.

```python
idle = j.clip("idle", duration=3)
idle.oscillate("Tail1", (0, 8, 0), phase=0.1, chain=bones[1:], lag=0.08)
solved = j.clip("turn", duration=1, fps=90, loop=False)
for i in range(91):
	solved.baked_frame(i / 90, {"Chest": (0, i / 9, 0)})
```

## Inspect and export

Use `validate` to check the document. `validate` returns the report dict even on failure. Read its `ok` and `errors` fields. Use `rig_info` to check joint order, parents, limits, the range that the clips use, skin modes, and clip count. Request `vertex` (evaluated vertex index) or `source_vertex` (pre-split source vertex index) in `weights()` to inspect bone names and weights.

```python
m.save("out/kestrel.json")
print(m.validate(), m.rig_info())
print(j.weights("Coat"), j.weights("Tuft", vertex=0), j.weights("Tuft", source_vertex=0))
m.render("out/wave.png", clip="wave", time=0.6)
m.export("out/kestrel.glb", verify=True)
```

`m.save()` and `m.to_json()` emit compact JSON by default (`indent=None`). Pass `indent=2` when you want formatted output.

Use `m.audit_config` to change individual settings, including `require_floor_contact` and `expected_components`. Distances use document units. `max_penetration` defaults to `None`, which uses `min(5 mm, 1% of model diagonal)`. The audit measures `coplanar_min_area` in square millimeters. Set `contact_tolerance` before calling `expect_contact` to change its default gap.

```python
m.audit_config(floor_tol=0.5, max_penetration=1, contact_tolerance=0.25,
               target_height=1000, height_tol=20, allow_coplanar=False,
               coplanar_min_area=4, require_floor_contact=True, expected_components=1)
```

Build parts into each other where they join, like a pin in a hinge or a neck in a collar. Parts on the same joint, or on joints next to each other, may overlap at rest by any depth and slide deeper in motion. You do not declare them. Two skins that share a joint count as parts on the same joint. `penetration_limit` counts these fits and names the deepest one.

The audit fails when parts that sit further apart overlap at rest by more than `max_penetration`, such as a hand inside a thigh. The sweep fails when a pose pushes two parts deeper into each other than `max_delta_penetration_mm` (default `None`, which uses `min(5 mm, 1% of model diagonal)`) and they were not built into each other at rest. Move a part, reduce the motion, or approve the pair with `allow_intersection(a, b, max_depth)`, for example for a rubber seal that a joint squeezes. Both `a` and `b` accept a node handle, a node ID, a glob pattern such as `"Arm.*"`, or a list of them. Approve a pair only after you have looked at it.

Use `expect_contact(a, b, max_gap, clip=..., windows=...)` and `expect_clearance(a, b, min_gap, clip=..., windows=...)` for a fit that must hold. Omit `clip` to check at rest and across every pose, or pass `clip` and optional `windows` to restrict the sweep check to specific clip intervals.

The sweep also measures what players can see. It fails with `visible_overlap` when a clip pushes outside surface of one part into another, whether or not the pair is approved. It reports patches larger than one percent of the model's diagonal squared, about 200 square millimeters for a character of 1.2 m, that sink at least 5 mm. The file `closeups.png` next to `sweep.json` shows each one. Open it, then add clearance, share weights between the two parts, or reduce the motion. If a patch looks right, such as an elbow pressing into a cuff, accept its area with `m.allow_intersection("Sleeve", "Cuff", 12, visible_mm2=600)`.

The `skin_stretch` and `skin_flip` warnings count surface that shows in the pose. Hidden folds do not count. `closeups.png` also shows the worst place of each part whose skin stretches or turns inside out in a clip, with the length ratio in the caption. Overlaps come first, then the worst skin. Look for smeared texture, pinched cloth, and torn seams. A high ratio that looks clean needs no fix.

Use `allow_detached` for separate parts and `allow_hidden` for enclosed parts. Both accept a `NodeHandle` or string. `allow_detached` also accepts a subtree parent ID or glob pattern. Run `m.audit("out/audit.json")` for a static report. `m.validate`, `m.audit`, `m.sweep`, and `m.build` return the report of a failed check, so read `ok` for validate, `passed` for audit or sweep, or `audit_passed` and `sweep_passed` for a build. The commands `modeler_native audit`, `sweep`, and `build` exit with code 1 when a check fails. A command first removes the file it is about to write. If it fails, the file is missing, so you cannot mistake an older result for a new one.

The following calls require a native build with the animation inspection commands. Use `probe` to check a socket over time. A filmstrip shares one camera across all frames. Its cells are 512 pixels tall and take the shape of the subject. Set `size=384` for square cells, or `size="640x360"` for another shape. Pass `azimuth`, `elevation`, `times=[...]`, `t_start`, or `t_end` to control camera angles and sample times. Set `travel=True` to view root motion. All render calls (`render`, `filmstrip`, `frames`, and `build`) accept `backdrop_color`, `exposure`, `sun_azimuth`, and `sun_elevation`.

The sweep returns the contents of `sweep.json`. `free` joints have no angle or slide limits, so the sweep tests them only through named poses and clips. To skip random joint-limit sampling and test clips and feet only, set `m.sweep_config(mode="clips")`, pass `clips_only=True` to `m.sweep(...)`, or pass `sweep="clips"` to `m.build(...)`. Read `colliding_pairs` first. It has one row per pair of parts with the number of poses, the clips and joints that cause it, and the deepest pose, while `collisions` has one row per pose. In `skin_summary`, `max_clip_stretch` and `clip_flip_count` cover the clips alone, while `max_stretch` also covers poses at the joint limits. Fix a high clip value first, because players see it. The sweep's distance settings ending in `_mm` always use millimeters.

```python
print(m.probe("walk", "Boot.L/ground"))
m.filmstrip("out/walk.png", clip="walk", frames=8, cols=4, view="side", overlay="skeleton", header=True)
m.filmstrip("out/poses.png", poses=["rest", "crouch"], cols=2)
j.render("out/coat.png", clip="idle", mode="bone_weights", bone="Chest", focus="Coat")
m.sweep_config(mode="full", pose_samples=16, slide_tol_mm=2)
report = m.sweep("out/sweep", clip="walk", render_worst=True)
m.frames("out/frames", clip="walk", fps=30, cycles=2, travel=True, video="mp4")
m.export("out/walk.glb", verify=True, probe_out="out/probe.json")
```

Each filmstrip cell has a caption below the image with the pose name or the frame index and time in seconds. Set `header=True` to show the view and, for clips, the name and source frame rate. The adjacent JSON file records `caption_height` and `header_height` in pixels. The `render` and `frames` commands leave images uncaptioned.

Omit `video` for PNG files alone. The SDK keeps the PNG files and adds `animation.mp4` or `animation.webp` in the same directory. Read the path in the result's `video` field. Install ffmpeg on `PATH` or at `/opt/homebrew/bin/ffmpeg`. MP4 needs `libx264` with `yuv420p`. Animated WebP needs `libwebp_anim`. Check the installed encoders with `ffmpeg -encoders`.

For a contact sheet, static audit, sweep, and verified GLB export in one session, run `m.build("out/build", views=("front_3q", "side"), sheet=True, audit=True, sweep="clips", export_glb="kestrel.glb")`. `export_glb` writes the GLB inside `out_dir`, or to an explicit path containing `/`, and verifies round-trip decoding when `verify=True`. The build uses orthographic projection by default. Set `ortho=False` for perspective.

## Update a model in Bloody Studio

Start the server and attach Studio in separate terminals.

```sh
target/modeler_native serve out/kestrel.json --port 7744 --width 800 --height 600 --ssaa 1
target/studio attach 7744 --workspace plugin:bloody.modeler
```

After you edit the model in Python, run `m.push_live(port=7744)` to reload the document.
