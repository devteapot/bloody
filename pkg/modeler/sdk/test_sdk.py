import base64
import json
import math
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

try:
    import numpy as np
except ImportError:
    np = None

from pkg.modeler.sdk import bloody_modeler as sdk


BINARY = Path(__file__).resolve().parents[3] / "target" / "modeler_native"


def kestrel():
    m = sdk.Model("Kestrel")
    steel = m.material("steel", "#AABBCC", metallic=0.8)
    root = m.group("Kestrel", at=(0, 735, 0))
    root.box("Pelvis", (0, 0, 0), (350, 80, 120), steel)
    for side, sign in [("L", 1), ("R", -1)]:
        hip = root.joint(f"Hip.{side}", (149 * sign, 0, 0), limits_deg=(-85, 35))
        knee = hip.joint(f"Knee.{side}", (0, -286, 0), limits_deg=(-5, 110))
        ankle = knee.joint(f"Ankle.{side}", (0, -275, 0), limits_deg=(-28, 32))
        boot = ankle.box(f"Boot.{side}", (0, -87, 0), (120, 174, 210), steel)
        boot.socket("ground", (0, -87, 0)).socket("heel", (0, -87, -90)).socket("toe", (0, -87, 90))
    m.promote_to_joint("Kestrel", kind="free")
    arm = root.joint("Shoulder.L", (200, 200, 0))
    arm.socket("port", (0, 0, -30))
    arm.joint("Elbow.L", (0, -200, 0)).socket("port", (0, -50, -30))
    arm.joint("ElbowHose.L", (0, -125, -30), kind="fixed")
    down = (0, -1, 0)
    hose = sdk.hose_driver("Shoulder.L/port", "Elbow.L/port", down, down, ["ElbowHose.L"])
    m.tube("FlexLine.L", [(200, 935, -30), (200, 685, -30)], 6, steel, segs=8).skin_path(
        ["Shoulder.L", "ElbowHose.L", "Elbow.L"], anchors=[0, 0.5, 1], blend=0.8,
        rigid_start_len=20, rigid_end_len=20, hose_driver=hose)
    slide = root.joint("Lift", (0, 200, 0), kind="slide", axis=(0, 1, 0), slide_limits=(0, 60))
    slide.socket("end")
    root.joint("Sleeve", kind="fixed").cyl("Barrel", (0, 75, 0), 18, 150, steel)
    slide.joint("Rod", kind="fixed", rot_deg=(0, 0, 180)).cyl("Shaft", (0, 60, 0), 12, 120, steel)
    m.piston("Sleeve", "Rod", "Kestrel", "Lift/end")
    m.rig(root="Kestrel", consolidate_rigid=True, mirror_pairs=[("Hip.L", "Hip.R")])
    m.pose("raised", {"Lift": 30, "Shoulder.L": -35})
    m.pose("crouch", {"Hip.L": -10, "Knee.L": 20}, base="raised", mirror=True)
    walk = m.clip("walk", duration=1, fps=30)
    walk.key(0, {"Kestrel": {"offset": (0, -45, 0)}, "Hip.L": -14, "Ankle.L": 14})
    walk.key(0.25, {"Kestrel": {"offset": (0, -35, 0)}, "Hip.L": 0, "Ankle.L": 0})
    walk.mirror_cycle().root_motion((0, 0, 300))
    for side, start in [("L", 0), ("R", 0.5)]:
        walk.plant(f"Boot.{side}", window=(start, start + 0.42), ik_tip=f"Ankle.{side}",
                   heel_socket="heel", toe_socket="toe")
    wave = m.clip("wave", duration=1.6, loop=False)
    wave.key(0, pose="rest").key(0.6, {"Elbow.L": -40}, pose="raised").key(1.6, pose="rest", ease="ease")
    m.clip("idle", duration=3).oscillate("Elbow.L", 5)
    m.allow_hidden("Shaft").sweep_config(pose_samples=8, slide_tol_mm=1.5)
    return m


def juniper():
    m = sdk.Model("Juniper")
    fur = m.material("fur", "#AB6428")
    cream = m.material("cream", "#FFE2BE")
    root = m.joint("Root", kind="fixed", deform=False)
    hips = root.joint("Hips", (0, 100, 0), kind="ball", length=90)
    hips.joint("Chest", (0, 90, 0), kind="ball", swing_deg=25, twist_deg=(-20, 20), length=60)
    m.rig(root="Root", skin_voxel=10)
    coat = m.sdf("Coat", [sdk.sdf_ellipsoid((0, 155, 0), (80, 115, 65))], fur, voxel=15)
    coat.skin(["Hips", "Chest"], blend=0.3, smooth_iters=2, regions=[
        sdk.skin_sphere("Chest", (0, 215, 0), 55, falloff=10),
        sdk.skin_box("Hips", (0, 90, 0), (45, 35, 40)),
    ])
    m.sphere("Mantle", (0, 205, 0), (83, 60, 70), cream, lat_segs=6, lon_segs=8).skin_transfer(
        ["Coat"], max_dist=120, normal_min_dot=-0.9,
        regions=[sdk.skin_capsule("Chest", (-30, 230, 0), (30, 230, 0), 30)])
    m.box("Map case", (85, 170, 0), (15, 60, 45), cream).bind("Chest")
    tail = ["Tail1", "Tail2", "Tail3"]
    points = [(0, 100, -60), (0, 100, -150), (0, 100, -240)]
    parent = hips
    for i, name in enumerate(tail):
        parent = parent.joint(name, (0, 0, -90 if i else -60), kind="ball", twist_axis=(0, 0, -1))
    for i, material in enumerate([fur, cream]):
        m.tube(f"Band{i}", points[i:i+2], 25, material, segs=8).skin_path(
            tail, path_points=points, anchors=[0, 0.5, 1], blend=1)
    vertices = [(-12, 126, -135), (12, 126, -135), (0, 126, -175)]
    rows = sdk.centerline_gaussian_weights(vertices, points, [0, 0.5, 1], 0.2)
    m.mesh("Tuft", vertices, [[0, 1, 2]], cream).skin_explicit(tail, *rows)
    m.pose("look", {"Chest": (0, 12, 0)})
    idle = m.clip("idle", duration=3)
    idle.oscillate("Chest", (3, 0, 0), phase=0.25)
    idle.oscillate("Tail1", (0, 8, 0), phase=0.1, chain=tail[1:], lag=0.08)
    solved = m.clip("solved", duration=1, fps=90, loop=False)
    for i in range(91):
        solved.baked_frame(i / 90, {"Chest": (0, i / 9, 0)})
    return m


class RigTests(unittest.TestCase):
    def test_explicit_weights_follow_sharp_mesh_vertices(self):
        m = sdk.Model()
        m.joint("Base", kind="fixed").joint("Tip", (0, 100, 0))
        vertices = [(0, 0, 0), (100, 0, 0), (0, 100, 0), (0, 0, 100)]
        m.mesh("Fold", vertices, [[0, 1, 2], [1, 0, 3]], m.material("cloth", "#336699"), smooth=False)
        rows = sdk.height_mask_weights(vertices, 0, 1, 0, 100)
        m.node("Fold").skin_explicit(["Base", "Tip"], *rows)
        self.assertEqual(m.weights("Fold", bin_path=BINARY)["vertices"], 6)
        for index in range(6):
            vertex = m.weights("Fold", vertex=index, bin_path=BINARY)
            self.assertEqual(vertex["bones"], ["Tip" if vertex["position_m"]["y"] > 0 else "Base"])
            self.assertEqual(vertex["weights"], [1])

    def check_native(self, model):
        validation = model.validate(bin_path=BINARY)
        self.assertTrue(validation["ok"])
        self.assertEqual(validation["errors"], [])
        info = model.rig_info(bin_path=BINARY)
        errors = [i for i in info["issues"] if not i["passed"] and i["severity"] == "error"]
        self.assertEqual(errors, [])
        self.assertEqual(info["clips"], len(model.to_dict()["clips"]))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "rig.glb"
            export = model.export(path, bin_path=BINARY)
            self.assertTrue(export["verified"] and export["round_trip_ok"])
            self.assertEqual(path.read_bytes()[:4], b"glTF")
        return info

    def test_kestrel(self):
        m = kestrel()
        doc = json.loads(m.to_json())
        nodes = {n["id"]: n for n in doc["nodes"]}
        self.assertEqual(doc["schema_version"], 2)
        self.assertTrue(doc["rig"]["consolidate_rigid"])
        self.assertEqual(doc["rig"]["mirror_pairs"], [["Hip.L", "Hip.R"]])
        self.assertEqual(doc["rig"]["pistons"][0]["rod_anchor"], "Lift/end")
        self.assertEqual(nodes["Kestrel"]["pos"]["y"], 735)
        self.assertEqual(nodes["Kestrel"]["joint"]["kind"], "free")
        self.assertEqual(nodes["Pelvis"]["parent"], "Kestrel")
        self.assertEqual(nodes["Lift"]["joint"]["max"], 60)
        self.assertEqual(nodes["FlexLine.L"]["skin"]["hose_driver"]["helper_anchors"], [0.5])
        self.assertEqual(doc["poses"][0]["joints"][0]["offset"]["x"], 30)
        walk = doc["clips"][0]
        self.assertTrue(walk["mirror_cycle"])
        self.assertEqual(walk["keys"][0]["joints"][0]["offset"]["y"], -45)
        self.assertEqual(walk["contacts"][0]["windows"], [{"from": 0, "to": 0.42}])
        self.assertEqual(doc["audit"]["allow_hidden"], ["Shaft"])
        self.assertEqual(doc["audit"]["sweep"]["slide_tol_mm"], 1.5)
        info = self.check_native(m)
        self.assertIn("ElbowHose.L", info["joints"])
        self.assertEqual(info["skin_modes"], ["path"])

    def test_juniper(self):
        m = juniper()
        doc = json.loads(m.to_json())
        nodes = {n["id"]: n for n in doc["nodes"]}
        skins = {n["id"]: n["skin"] for n in doc["nodes"] if "skin" in n}
        self.assertEqual(skins["Band0"]["path_points"], skins["Band1"]["path_points"])
        self.assertEqual(skins["Mantle"]["from"], ["Coat"])
        self.assertEqual(skins["Mantle"]["max_transfer_dist"], 120)
        self.assertEqual(skins["Mantle"]["transfer_normal_min_dot"], -0.9)
        self.assertEqual(nodes["Map case"]["bind_bone"], "Chest")
        self.assertIsInstance(skins["Tuft"]["explicit_joints"][0], list)
        self.assertEqual(set(skins["Tuft"]["explicit_weights"][0]), set("xyzw"))
        self.assertEqual(len(doc["clips"][1]["baked_frames"]), 91)
        info = self.check_native(m)
        self.assertEqual(dict(zip(info["skin_nodes"], info["skin_modes"])), {
            "Coat": "auto", "Mantle": "transfer", "Band0": "path", "Band1": "path", "Tuft": "explicit"})
        self.assertEqual(m.weights("Coat", bin_path=BINARY)["mode"], "auto")
        vertex = m.weights("Tuft", vertex=0, bin_path=BINARY)
        self.assertEqual(vertex["bones"][0], "Tail2")
        self.assertAlmostEqual(sum(vertex["weights"]), 1, places=6)


class AuthoringTests(unittest.TestCase):
    def test_ball_joint_tilts_by_a_different_angle_on_each_side(self):
        sides = {"+x": 40, "-x": 5, "+z": 60, "-z": 20}
        for bone, moved in {(0, -1, 0): sides, (0, 1, 0): sides, (0.6, -0.8, 0): {"+y": 50, "-y": 10, "+z": 30, "-z": 15}}.items():
            m = sdk.Model("Hip")
            m.joint("Root", kind="fixed").joint("Hip", (0, 500, 0), kind="ball", twist_axis=bone, swing_deg=moved)
            m.rig(root="Root")
            for side, limit in moved.items():
                axis = sdk._v_cross(bone, tuple((1 if side[0] == "+" else -1) * float(side[1] == a) for a in "xyz"))
                axis = sdk._v_norm(axis)
                for angle, allowed in ((limit - 0.5, True), (limit + 0.5, False)):
                    c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
                    x, y, z = axis
                    turn = [math.degrees(v) for v in (
                        math.asin(-(y * z * (1 - c) - x * s)),
                        math.atan2(x * z * (1 - c) + y * s, c + z * z * (1 - c)),
                        math.atan2(x * y * (1 - c) + z * s, c + y * y * (1 - c)))]
                    m._poses = []
                    m.pose("tilt", {"Hip": tuple(turn)})
                    with self.subTest(bone=bone, side=side, angle=angle):
                        if allowed:
                            self.assertTrue(m.validate()["ok"])
                        else:
                            with self.assertRaisesRegex(RuntimeError, "pose_limits"):
                                m.validate()
        for bad in ({"+x": 40, "-x": 5}, {"+x": 4, "-x": 4, "+y": 4, "-y": 4}, {"+x": 40, "-x": -5, "+z": 6, "-z": 3}):
            with self.assertRaises(ValueError):
                m.joint("Bad", kind="ball", swing_deg=bad)

    def test_fit_limits_covers_keys_and_foot_plants(self):
        m = sdk.Model()
        hips = m.joint("Hips", (0, 400, 0), kind="free")
        thigh = hips.joint("Thigh", kind="ball", swing_deg=3, twist_deg=(-1, 1))
        shin = thigh.joint("Shin", (0, -200, 0), limits_deg=(-1, 4))
        foot = shin.joint("Foot", (0, -180, 0), limits_deg=(-60, 60))
        foot.socket("ground", (0, -20, 0))
        hips.joint("Tail", limits_deg=(-7, 7))
        clip = m.clip("step", 1, fps=30)
        clip.key(0, {"Thigh": (-20, 0, 0), "Shin": 35, "Foot": -15})
        clip.key(0.5, {"Thigh": (15, 0, 0), "Shin": 20})
        with self.assertRaisesRegex(RuntimeError, "Thigh leaves its limits in 2 keys"):
            m.validate()
        used = m.fit_limits(margin_deg=3)
        self.assertTrue(m.validate()["ok"])
        self.assertEqual(set(used), {"Thigh", "Shin", "Foot"})
        joint = lambda name: m.node(name)._data["joint"]
        self.assertGreaterEqual(joint("Shin")["max_deg"], 38)
        self.assertLess(joint("Shin")["max_deg"], 48)
        self.assertEqual((joint("Tail")["min_deg"], joint("Tail")["max_deg"]), (-7, 7))
        with self.assertRaises(ValueError):
            m.fit_limits(joints=["Knee"])

        # R3-S7-8: fit_limits(joints=[...]) must not modify unlisted joints, and rejects unlisted limit violations
        m2 = sdk.Model()
        a = m2.joint("A", limits_deg=(-10, 10))
        a.joint("B", limits_deg=(-10, 10))
        c = m2.clip("c", 1, fps=8, loop=False)
        c.key(0, {"A": 40, "B": 9})
        m2.fit_limits(joints=["A"])
        j2 = lambda name: m2.node(name)._data["joint"]
        self.assertGreaterEqual(j2("A")["max_deg"], 42)
        self.assertEqual((j2("B")["min_deg"], j2("B")["max_deg"]), (-10, 10))
        c.key(0.5, {"B": 40})
        with self.assertRaisesRegex(RuntimeError, r"\bB leaves its limits\b"):
            m2.fit_limits(joints=["A"])
        self.assertEqual((j2("B")["min_deg"], j2("B")["max_deg"]), (-10, 10))

    def test_node_lookup_and_sole_nodes(self):
        m = sdk.Model()
        m.group("Foot")
        foot = m.node("Foot")
        self.assertIsInstance(foot, sdk.NodeHandle)
        foot.socket("ground").group("Sole")
        with self.assertRaises(KeyError):
            m.node("Missing")
        clip = m.clip("walk", duration=1)
        soles = ["Sole"]
        clip.plant("Foot", sole_nodes=soles).plant("Foot")
        soles.append("Other")
        doc = json.loads(m.to_json())
        self.assertEqual(doc["nodes"][0]["sockets"][0]["name"], "ground")
        self.assertEqual(doc["nodes"][1]["parent"], "Foot")
        self.assertEqual([c["sole_nodes"] for c in doc["clips"][0]["contacts"]], [["Sole"], []])

    def test_failed_checks_return_their_report(self):
        m = sdk.Model("Crash")
        steel = m.material("steel")
        root = m.joint("Root", kind="fixed")
        root.box("Base", (0, 50, 0), (100, 100, 100), steel)
        arm = root.joint("Arm", (0, 100, 0), kind="fixed").joint("Hand", (0, 100, 0), axis=(0, 0, 1), limits_deg=(0, 170))
        arm.box("Palm", (0, 90, 0), (40, 180, 40), steel)
        m.rig(root="Root")
        with tempfile.TemporaryDirectory() as tmp:
            sweep = m.sweep(tmp, bin_path=BINARY)
            self.assertFalse(sweep["passed"])
            pair = sweep["colliding_pairs"][0]
            self.assertEqual({pair["node_a"], pair["node_b"]}, {"Base", "Palm"})
            self.assertGreaterEqual(pair["poses"], 1)
            self.assertIn("Hand", pair["sources"])
            built = m.build(tmp, views=[], sheet=False, sweep=True, bin_path=BINARY)
            self.assertFalse(built["sweep_passed"])
            m.audit_config(target_height=900)
            self.assertFalse(m.audit(bin_path=BINARY)["passed"])
            doc = m.save(Path(tmp) / "crash.json", bin_path=BINARY)
            for args in (["audit"], ["sweep", "--out-dir", tmp], ["build", "--out-dir", tmp, "--views", "none", "--audit"]):
                run = subprocess.run([str(BINARY), args[0], str(doc), *args[1:]], capture_output=True, text=True)
                self.assertEqual(run.returncode, 1, args)
                self.assertTrue(json.loads(run.stdout.splitlines()[-1]))
                self.assertLess(len(run.stdout), 9000)

    def test_world_matrix(self):
        m = sdk.Model("Frames")
        root = m.joint("Root", (0, 100, 0), kind="fixed", rot_deg=(0, 90, 0))
        root.group("Mount", (10, 0, 0)).socket("pin", (0, 0, 5))
        np = sdk._numpy()
        np.testing.assert_allclose(m.world_matrix("Mount")[:3, 3], (0, 100, -10), atol=1e-9)
        np.testing.assert_allclose(m.world_matrix("Mount/pin") @ (0, 0, 1, 1), (6, 100, -10, 1), atol=1e-9)
        with self.assertRaises(KeyError):
            m.world_matrix("Mount/none")

    def test_partial_audit_settings(self):
        m = sdk.Model(units="mm", target_height_m=1.5)
        m.audit_config(floor_tol=0.25, max_penetration=0, contact_tolerance=0.2,
                       height_tol=4, allow_coplanar=True, coplanar_min_area=1.25).expect_contact("A", "B")
        self.assertEqual(m.to_dict()["audit"]["target_height"], 1500)
        m.audit_config(target_height=1650, allow_coplanar=False)
        audit = json.loads(m.to_json())["audit"]
        self.assertEqual(audit["pair_expectations"][0]["distance"], 0.2)
        self.assertEqual(audit["target_height"], 1650)
        self.assertEqual(audit["height_tol"], 4)
        self.assertEqual(audit["floor_tol"], 0.25)
        self.assertEqual(audit["max_penetration"], 0)
        self.assertIs(audit["allow_coplanar"], False)
        self.assertEqual(audit["coplanar_min_area"], 1.25)

    def test_promote_preserves_rest_transform_and_children(self):
        m = sdk.Model()
        group = m.group("Head", (4, 5, 6), rot_deg=(15, 20, 25), scale=(2, 2, 2))
        group.group("Ear.L")
        before = json.loads(m.to_json())["nodes"]
        m.promote_to_joint("Head", kind="ball", swing_deg=35, twist_deg=(-45, 50), deform=False)
        node, ear = m.to_dict()["nodes"]
        self.assertEqual({key: node[key] for key in before[0]}, before[0])
        self.assertEqual(ear, before[1])
        self.assertEqual(node["joint"]["twist_max_deg"], 50)
        self.assertFalse(node["joint"]["deform"])
        m.pose("turn", joints_dict={"Head": (0, 15, 0)})
        self.assertEqual(m.to_dict()["poses"][0]["joints"][0]["rot_deg"]["y"], 15)

    def test_gaussian_seam_and_arc_length(self):
        path = [(0, 0, 0), (0, 1, 0), (0, 1, 0), (3, 1, 0)]
        anchors = [0, 0.25, 0.5, 0.75, 1]
        seam = (1, 1, 0.02)
        left = sdk.centerline_gaussian_weights([path[0], seam], path, anchors, 0.25)
        right = sdk.centerline_gaussian_weights([seam, path[-1]], path, anchors, 0.25)
        for a, b in zip(left, right):
            self.assertEqual(a[-1], b[0])
        indices, weights = left
        self.assertEqual(indices[-1], [2, 1, 3, 0])
        self.assertAlmostEqual(sum(weights[-1]), 1)
        self.assertAlmostEqual(weights[-1][1] / weights[-1][0], math.exp(-0.5))
        _, narrow = sdk.centerline_gaussian_weights([seam], path, [0, 0.9], 1e-10)
        self.assertEqual(narrow, [[1, 0, 0, 0]])
        with self.assertRaises(ValueError):
            sdk.centerline_gaussian_weights([seam], path, anchors, 0)
        with self.assertRaises(ValueError):
            sdk.centerline_gaussian_weights([seam], [seam, seam], anchors, 1)

    def test_height_mask_and_binding(self):
        verts = [(0, -1, 0), (0, 1, 0), (0, 5, 0)]
        joints, weights = sdk.height_mask_weights(verts, 1, 0, 0, 4)
        self.assertEqual(joints, [[1, 0, 0, 0]] * 3)
        self.assertEqual(weights, [[1, 0, 0, 0], [0.75, 0.25, 0, 0], [0, 1, 0, 0]])
        m = sdk.Model()
        node = m.group("Body").bind("Root").skin_nearest(["Chest", "Hips"], smooth_iters=1)
        data = m.to_dict()["nodes"][0]
        self.assertNotIn("bind_bone", data)
        self.assertEqual(data["skin"]["mode"], "nearest")
        node.skin_explicit(["Chest", "Hips"], joints, weights)
        self.assertEqual(data["skin"]["explicit_weights"][1]["y"], 0.25)
        with self.assertRaises(ValueError):
            node.skin_explicit(["Chest"], [[0]], [[1]])
        with self.assertRaises(ValueError):
            sdk.height_mask_weights(verts, 0, 1, 1, 1)

    def test_oscillation_phase_lag_and_ik(self):
        m = sdk.Model()
        clip = m.clip("idle", duration=4)
        clip.oscillate("A", 10, phase=0.25, cycles=2, chain=["B", "C"], lag=0.5)
        clip.ik("C/end", [(0.8, (1, 2, 3))], kind="fabrik", chain=3, weight=0.6)
        data = m.to_dict()["clips"][0]
        self.assertEqual([key["t"] for key in data["keys"]], [i / 2 for i in range(9)])
        for i in range(3):
            self.assertEqual(data["keys"][i]["ease"], "spline")
            self.assertAlmostEqual(data["keys"][i]["joints"][i]["deg"], 10)
        self.assertEqual(data["keys"][0]["joints"], data["keys"][-1]["joints"])
        self.assertEqual(data["ik"][0], {
            "kind": "fabrik", "chain": 3, "weight": 0.6, "tip": "C/end", "pole": {"x": 0, "y": 0, "z": 1},
            "targets": [{"t": 0.8, "pos": {"x": 1, "y": 2, "z": 3}}]})
        clip.ik("C", [(0, (1, 2, 3), (15, 0, 0))])
        self.assertEqual(m.to_dict()["clips"][0]["ik"][1]["targets"], [
            {"t": 0, "pos": {"x": 1, "y": 2, "z": 3}, "rot_deg": {"x": 15, "y": 0, "z": 0}}])
        with self.assertRaises(ValueError):
            clip.baked_frame(0, {})

    def test_free_joint_and_baked_frames(self):
        m = sdk.Model()
        m.joint("Root", kind="free")
        clip = m.clip("turn", fps=60, loop=False)
        clip.baked_frame(0, {}).baked_frame(1, {"Root": {"rot_deg": (0, 30, 0), "offset": (1, 2, 3)}})
        data = m.to_dict()["clips"][0]
        self.assertEqual(data["keys"], [])
        self.assertEqual(data["baked_frames"][1]["joints"][0], {
            "joint": "Root", "rot_deg": {"x": 0, "y": 30, "z": 0}, "offset": {"x": 1, "y": 2, "z": 3}})
        with self.assertRaises(ValueError):
            clip.baked_frame(0.5, {})
        with self.assertRaises(ValueError):
            clip.key(0)


@unittest.skipUnless(np, "run with: uv run --with numpy")
class FieldAndPaintTests(unittest.TestCase):
    def assert_closed(self, vertices, faces):
        size = len(vertices)
        ahead = np.concatenate([(f * size + np.roll(f, -1, axis=1)).ravel() for f in faces])
        back = np.concatenate([(np.roll(f, -1, axis=1) * size + f).ravel() for f in faces])
        self.assertEqual(len(np.unique(ahead)), len(ahead))
        self.assertTrue(np.array_equal(np.sort(ahead), np.sort(back)))
        self.assertEqual(len(sdk._torn_vertices(*faces, size)), 0)

    def test_field_is_closed_accurate_and_sharp(self):
        rotation = np.linalg.qr(np.random.default_rng(1).normal(size=(3, 3)))[0]
        shapes = {
            "ball": (lambda p: np.linalg.norm(p, axis=1) - 50, 4 / 3 * math.pi * 50 ** 3, 0.01),
            "box": (lambda p: np.max(np.abs(p @ rotation) - [40, 30, 20], axis=1), 192000, 0.8),
        }
        for name, (fn, volume, error) in shapes.items():
            with self.subTest(name):
                vertices, *faces = sdk._mesh_field(fn, (-60,) * 3, (60,) * 3, 5, name, 1)
                self.assertLess(np.abs(fn(vertices)).max(), error)
                self.assertEqual(len(faces[1]), 0)
                a, b, c, d = (vertices[faces[0][:, k]] for k in range(4))
                measured = (np.sum(a * np.cross(b, c)) + np.sum(a * np.cross(c, d))) / 6
                self.assertAlmostEqual(measured / volume, 1, delta=0.01)
                self.assert_closed(vertices, faces)

    def test_field_splits_cells_at_a_groove(self):
        def groove(p):
            ball = np.linalg.norm(p, axis=1) - 50
            return sdk.smooth_max(ball, -np.maximum(np.abs(p[:, 1]) - 2.5, -ball - 3), 1)

        def spread(detail):
            vertices, *faces = sdk._mesh_field(groove, (-60,) * 3, (60,) * 3, 3, "groove", detail)
            self.assert_closed(vertices, faces)
            centers = np.concatenate([vertices[f].mean(axis=1) for f in faces])
            return np.abs(groove(centers)).max(), sum(map(len, faces)), vertices

        coarse, fine = spread(1), spread(3)
        self.assertGreater(coarse[0], 0.6)
        self.assertLess(fine[0], 0.3)
        self.assertLess(fine[1], 5 * coarse[1])
        away = [np.sum(np.abs(r[2][:, 1]) > 12) for r in (coarse, fine)]
        self.assertEqual(*away)

    def test_field_joins_split_and_whole_cells_on_many_shapes(self):
        random = np.random.default_rng(7)
        for k in range(12):
            balls = random.uniform(-25, 25, (6, 3))
            turn = np.linalg.qr(random.normal(size=(3, 3)))[0]
            def shape(p):
                d = np.linalg.norm(p[:, None] - balls, axis=2).min(axis=1) - 14
                slab = np.abs((p @ turn)[:, 0]) - 2
                return np.maximum(d, -slab)
            with self.subTest(k):
                vertices, *faces = sdk._mesh_field(shape, (-45,) * 3, (45,) * 3, 4, "balls", 3)
                self.assert_closed(vertices, faces)
                self.assertLess(np.abs(shape(vertices)).max(), 1.4)

    def test_outlines_measure_distance(self):
        u, v = np.meshgrid(np.linspace(-9, 9, 19), np.linspace(-9, 9, 19))
        square = sdk.outline_distance(sdk.polygon([(-4, -4), (-4, 4), (4, 4), (4, -4)]), u, v)
        self.assertTrue(np.allclose(square, sdk.outline_distance(sdk.rrect(8, 8, 0), u, v)))
        self.assertAlmostEqual(float(sdk.outline_distance(sdk.rrect(10, 6, 2), 5, 3)), math.sqrt(2) * 2 - 2)
        self.assertAlmostEqual(float(sdk.outline_distance(sdk.circle(3), 0, 0)), -3)
        self.assertAlmostEqual(float(sdk.outline_distance(sdk.stadium(10, 4), 6, 0)), 1)
        self.assertAlmostEqual(float(sdk.smooth_max(1.0, 1.0, 2)), 1.5)
        self.assertAlmostEqual(float(sdk.smooth_min(1.0, 9.0, 2)), 1.0)

    def test_plate_follows_the_surface_on_every_side(self):
        surface = lambda p: np.linalg.norm(p, axis=1) - 60
        for frame in (None, (3, 5)):
            for axis in ("x", "y", "z", "-x", "-y", "-z"):
                with self.subTest(axis=axis, frame=frame):
                    m = sdk.Model("Plate")
                    node = m.plate("Plate", surface, sdk.rrect(50, 30, 8), -4, 3, m.material("a"), axis=axis,
                                   center=(5, 2), frame=frame)
                    geometry = node._data["geometry"]
                    points = np.array([[p[k] for k in "xyz"] for p in geometry["positions"]])
                    self.assertAlmostEqual(surface(points).max(), 3, places=3)
                    self.assertAlmostEqual(surface(points).min(), -4, places=3)
                    k = "xyz".index(axis[-1])
                    self.assertGreater((points[:, k] * (-1 if axis[0] == "-" else 1)).min(), 40)
                    faces = [[f for f in geometry["faces"] if len(f) == n] for n in (4, 3)]
                    faces = [np.array(f, dtype=np.int64).reshape(-1, n) for f, n in zip(faces, (4, 3))]
                    self.assert_closed(points, faces)
                    a, b, c = (points[np.array([f[k] for f in geometry["faces"]])] for k in range(3))
                    lid = surface(points)[[f[0] for f in geometry["faces"]]] > 2.9
                    self.assertGreater(np.einsum("ij,ij->i", np.cross(b - a, c - a), a)[lid].min(), 0)
        with self.assertRaisesRegex(ValueError, "leaves the surface at"):
            m.plate("Wide", surface, sdk.rrect(150, 30, 8), -4, 3, "a")
        with self.assertRaisesRegex(ValueError, "Use x, y, z"):
            m.plate("Side", surface, sdk.rrect(50, 30, 8), -4, 3, "a", axis="front")

    def test_plate_corners_never_fold(self):
        arrow = sdk.polygon([(0, 20), (-6, -10), (0, -4), (6, -10)])
        corner = sdk.polygon([(0, 0), (30, 0), (30, 10), (10, 10), (10, 25), (0, 25)])
        for outline in (sdk.polygon([(-20, -5), (20, -5), (0, 6)]), sdk.rrect(12, 8, 1), sdk.stadium(20, 5), corner, arrow):
            for frame in (None, (1, 2)):
                for spacing in (None, 0.7):
                    with self.subTest(outline=outline["kind"], frame=frame, spacing=spacing):
                        m = sdk.Model("Plate")
                        node = m.plate("Plate", lambda p: p[:, 2].copy(), outline, 0, 3, m.material("a"), bevel=2,
                                       frame=frame, spacing=spacing)
                        geometry = node._data["geometry"]
                        points = np.array([[p[k] for k in "xyz"] for p in geometry["positions"]])
                        faces = [[f for f in geometry["faces"] if len(f) == n] for n in (4, 3)]
                        self.assert_closed(points, [np.array(f, dtype=np.int64).reshape(-1, n) for f, n in zip(faces, (4, 3))])
                        for face in geometry["faces"]:
                            a, b, c, d = (points[i] for i in (face + face[-1:])[:4])
                            if max(a[2], b[2], c[2]) > 0.01:
                                self.assertGreater(np.cross(c - a, d - b)[2] if len(face) == 4 else np.cross(b - a, c - a)[2], -1e-6)
        with self.assertRaisesRegex(ValueError, "Split the outline"):
            zigzag = sdk.polygon([(0, 0), (30, 0), (30, 25), (20, 25), (20, 5), (10, 5), (10, 25), (0, 25)])
            m.plate("U", lambda p: p[:, 2].copy(), zigzag, 0, 3, "a")

    def test_small_flat_plates_stay_light(self):
        m = sdk.Model("Plate")
        flat = m.plate("Flat", lambda p: p[:, 2].copy(), sdk.rrect(12, 8, 2), 0, 2, m.material("a"), bevel=0.5)
        round_ = m.plate("Round", lambda p: np.linalg.norm(p, axis=1) - 20, sdk.rrect(24, 16, 4), 0, 2, "a", bevel=0.5)
        count = [sum(len(f) - 2 for f in n._data["geometry"]["faces"]) for n in (flat, round_)]
        self.assertLess(count[0], 600)
        self.assertLess(count[1], 2500)
        points = np.array([[p[k] for k in "xyz"] for p in round_._data["geometry"]["positions"]])
        lid = [f for f in round_._data["geometry"]["faces"] if all(np.linalg.norm(points[i]) > 21.99 for i in f)]
        middles = np.linalg.norm([points[f].mean(axis=0) for f in lid], axis=1)
        self.assertGreater(middles.min(), 21.8)

    def test_hose_hangs_between_turned_fittings(self):
        m = sdk.Model("Hose")
        rubber, brass = m.material("rubber"), m.material("brass", metallic=1.0)
        root = m.joint("Root", kind="fixed")
        chest = root.joint("Chest", (0, 300, 0), kind="free", rot_deg=(20, 30, 10))
        chest.box("Block", (0, 0, 0), (100, 100, 60), brass)
        chest.group("Side", (0, 0, -30), rot_deg=(0, 180, 0)).socket("feed", (10, 20, 5), rot_deg=(15, 0, 0))
        head = root.joint("Head", (0, 520, 0), kind="free")
        head.box("Skull", (0, 0, 0), (80, 80, 80), brass)
        head.socket("port", (0, 0, -40))
        hose = m.hose("Feed.L", "Side/feed", "Head/port", 8, rubber, start_tangent=(0, 0, 1), end_tangent=(0, 0, 1),
                      slack=0.1, fittings=brass)
        self.assertEqual(hose._data["skin"]["bones"], ["Chest", "Feed1.L", "Feed2.L", "Feed3.L", "Feed4.L", "Head"])
        m.rig(root="Root")
        m.pose("near", {"Head": {"offset": (0, -40, 0)}})
        m.pose("far", {"Head": {"offset": (0, 25, 0)}})
        result = m.validate()
        self.assertTrue(result["ok"], result)
        path = [[p[k] for k in "xyz"] for p in hose._data["geometry"]["path"]]
        for collar, end in (("FeedStartCollar.L", path[0]), ("FeedEndCollar.L", path[-1])):
            corners = np.array(m.node(collar).vertices())
            self.assertTrue(np.allclose((corners.min(axis=0) + corners.max(axis=0)) / 2, end, atol=0.05), (collar, end))
        with self.assertRaisesRegex(ValueError, "no joint above it"):
            m.box("Loose", (0, 0, 0), (1, 1, 1), brass)
            m.hose("B", "Loose", "Head", 8, rubber, start_tangent=(0, 1, 0), end_tangent=(0, 1, 0))
        with self.assertRaisesRegex(KeyError, "no socket 'gone'"):
            m.hose("C", "Side/gone", "Head", 8, rubber, start_tangent=(0, 1, 0), end_tangent=(0, 1, 0))

    def test_field_separates_sheets_and_keeps_distant_parts(self):
        balls = lambda p, *rows: np.min([np.linalg.norm(p - r[:3], axis=1) - r[3] for r in rows], axis=0)
        waves = lambda p: sum(np.sin(p[:, i] / 5) * np.cos(p[:, i - 1] / 5) for i in range(3))

        def touching(p):
            sheet = np.maximum(np.abs(p[:, 1] - 0.35 * p[:, 0]) - 1.5, np.abs(p).max(axis=1) - 38)
            return np.minimum(balls(p, (-20.5, 0, 0, 20), (20.5, 3, 1, 20)), sheet)

        shapes = {
            "touching": touching,
            "noise": lambda p: np.maximum(sdk.value_noise(p, 5, 3) - 0.5, (np.linalg.norm(p, axis=1) - 45) / 50),
            "waves": lambda p: np.maximum(waves(p), (np.linalg.norm(p, axis=1) - 45) / 8),
            "steep": lambda p: 30 * balls(p, (0, 0, 0, 30)),
            "flags": lambda p: np.where(balls(p, (5, 0, 0, 30)) < 0, -1.0, 1.0),
            "distant": lambda p: balls(p, (-20, -20, -20, 20), (43, 43, 43, 3)),
        }
        ticks = -48 + 3.0 * np.arange(33)
        points = np.stack(np.meshgrid(ticks, ticks, ticks, indexing="ij"), axis=-1).reshape(-1, 3)
        for name, fn in shapes.items():
            with self.subTest(name):
                vertices, *faces = sdk._mesh_field(fn, (-48,) * 3, (48,) * 3, 3, name, 1)
                inside = np.pad((fn(points) < 0).reshape(33, 33, 33), 1)
                self.assertEqual(len(faces[0]), sum(np.count_nonzero(np.diff(inside, axis=a)) for a in range(3)))
                self.assertEqual(len(faces[1]), 0)
                self.assert_closed(vertices, faces)
                vertices, *faces = sdk._mesh_field(fn, (-48,) * 3, (48,) * 3, 3, name, 3)
                self.assert_closed(vertices, faces)

    def test_smoothed_weights_follow_the_surface(self):
        m = sdk.Model("Smooth")
        m.joint("A", kind="fixed").joint("B", (0, 100, 0))
        m.rig(root="A")
        skin = m.material("skin")
        points = [(x, 10 * i, z) for z in (0, 1) for i in range(11) for x in (0, 10)]
        faces = [[k + 2 * i, k + 2 * i + 1, k + 2 * i + 3, k + 2 * i + 2] for k in (0, 22) for i in range(10)]
        strips = m.mesh("Strips", points, faces, skin)

        def weights(p):
            b = ((p[:, 1] > 45) & (p[:, 2] < 0.5)).astype(float)
            return np.stack([1 - b, b], axis=1)

        def share_of_b():
            spec = strips._data["skin"]
            rows = zip(spec["explicit_joints"], spec["explicit_weights"])
            return np.array([sum(w for j, w in zip(joints, row.values()) if j == 1) for joints, row in rows])

        strips.skin_field(["A", "B"], weights)
        hard = share_of_b()
        self.assertEqual(set(hard), {0.0, 1.0})
        strips.skin_field(["A", "B"], weights, smooth_iters=4)
        soft = share_of_b()
        self.assertTrue(np.all(soft[22:] == 0))
        rise = soft[0:22:2]
        self.assertTrue(np.all(np.diff(rise) >= 0) and np.diff(rise).max() < 0.4)
        self.assertEqual((rise[0], rise[-1]), (0, 1))
        self.assertTrue(m.validate()["ok"])

    def test_paint_blocks_match_one_call(self):
        def stripes(s):
            return np.stack([np.sin(s.pos[:, 0]) / 2 + 0.5, sdk.value_noise(s.pos, 9), s.shade], axis=1)

        def height(s):
            y = s.pos[:, 1]
            return np.repeat(((y - y.min()) / (y.max() - y.min()))[:, None], 3, axis=1)

        for fn, whole_calls in ((stripes, 0), (height, 1)):
            pictures = []
            for block in (1 << 14, 1 << 30):
                calls = []
                m = sdk.Model("Blocks")
                m.sphere("Ball", (0, 60, 0), 60, m.material("coat"))
                m.paint("coat", lambda s: calls.append(len(s)) or fn(s), size=512)
                with patch.object(sdk, "_PAINT_BLOCK", block):
                    m._paint()
                pictures.append(m._materials[0]["paint"]["png"])
                if block == 1 << 14:
                    self.assertGreater(len(calls), 5)
                    self.assertEqual(sum(n > block for n in calls), whole_calls)
            self.assertEqual(*pictures)

    def test_field_options_and_errors(self):
        m = sdk.Model("Fields")
        red, blue = m.material("red"), m.material("blue")
        ball = lambda p: np.linalg.norm(p, axis=1) - 50
        node = m.field("Bowl", ball, (-60,) * 3, (60,) * 3, 6, red, at=(0, 60, 0), keep=lambda p: p[:, 1] < 20,
                       face_materials=lambda c: np.where(c[:, 0] > 0, "blue", "red"))
        node.reduce(0.4, max_edge=30)
        top = max(v[1] for v in node.vertices())
        self.assertLess(top, 60 + 20 + 7)
        result = m.validate()
        self.assertTrue(result["ok"], result)
        self.assertLess(result["triangles"], 900)
        node.skin_field(["A", "B"], lambda p: np.stack([p[:, 1], 100 - p[:, 1]], axis=1))
        self.assertEqual(len(node._data["skin"]["explicit_joints"]), len(node.vertices()))
        with self.assertWarns(UserWarning):
            m.field("Cut", ball, (-60, -60, -60), (60, 0, 60), 6, blue)
        with self.assertRaisesRegex(ValueError, "positive everywhere"):
            m.field("Empty", lambda p: ball(p) + 200, (-60,) * 3, (60,) * 3, 6, blue)
        with self.assertRaisesRegex(ValueError, "one number per point"):
            m.field("Shape", lambda p: p, (-60,) * 3, (60,) * 3, 6, blue)
        with self.assertRaisesRegex(ValueError, "face materials"):
            m.mesh("M", [(0, 0, 0), (1, 0, 0), (0, 1, 0)], [[0, 1, 2]], red, face_materials=[])

    def test_paint_follows_positions_and_reruns_after_a_change(self):
        m = sdk.Model("Painted")
        coat = m.material("coat", "#808080")
        m.material("steel")
        box = m.box("Box", (0, 50, 0), (100, 100, 100), coat)
        ball = m.sphere("Ball", (200, 50, 0), 50, coat)
        m.box("Stand", (100, -10, 0), (400, 20, 200), "steel")
        calls = []

        def color(s):
            calls.append(len(s))
            on_box = s.on(box)
            np.testing.assert_allclose(np.abs(s.pos[on_box] - [0, 50, 0]).max(axis=1), 50, atol=0.01)
            np.testing.assert_allclose(np.linalg.norm(s.normal, axis=1), 1, atol=1e-5)
            heights = s.interpolate("Ball", [v[1] for v in ball.vertices()], outside=-1)
            np.testing.assert_allclose(heights[~on_box], s.pos[~on_box, 1], atol=0.01)
            self.assertTrue(np.all(heights[on_box] == -1))
            out = np.zeros((len(s), 3))
            out[:, 0] = s.pos[:, 1] / 100
            out[on_box, 2] = 1
            return out

        m.paint("coat", color, size=256, shadow=0)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            m.render(path / "clay.png", mode="clay", size=64)
            m.audit()
            self.assertEqual(calls, [])
            m.render(path / "a.png", size=128)
            m.export(path / "a.glb")
            self.assertEqual(len(calls), 1)
            m.pose("still", {})
            m.save(path / "model.json")
            self.assertEqual(len(calls), 1)
            self.assertTrue(sdk._run_cli_json([str(BINARY), "validate", str(path / "model.json")])["ok"])
            box.taper(factor=0.0).subdiv(1)
            m.paint("coat", lambda s: np.ones((len(s), 3)), size=256)
            m.render(path / "b.png", size=128)
            self.assertNotEqual((path / "a.png").read_bytes(), (path / "b.png").read_bytes())
            self.assertGreater(m.paint_info["coat"]["coverage"], 0.3)
        m.paint("coat", lambda s: np.ones(len(s)), size=256)
        with self.assertRaisesRegex(ValueError, "shape"):
            m.to_dict() and m._paint()
        with self.assertRaises(KeyError):
            m.paint("missing", color)

    def test_bound_part_paints_and_names_duplicates(self):
        def build(fur_id):
            m = sdk.Model("Bound")
            coat = m.material("coat")
            m.joint("Root", kind="fixed", deform=False).joint("Head", (0, 100, 0), kind="ball", length=60)
            m.rig(root="Root")
            m.box("Hat", (0, 150, 0), (30, 30, 30), coat).bind("Head")
            m.sphere(fur_id, (0, 110, 0), 30, coat)
            m.paint("coat", lambda s: np.full((len(s), 3), 0.5), size=256)
            m._paint()
            return m

        self.assertEqual(build("Head fur").paint_info["coat"]["nodes"], ["Hat", "Head fur"])
        with self.assertRaisesRegex(RuntimeError, "Duplicate node id Head"):
            build("Head")

    def test_failed_commands_leave_no_older_output(self):
        binary = str(sdk._resolve_bin())
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            m = sdk.Model("Stale")
            m.box("Crate", (0, 50, 0), (100, 100, 100), m.material("Fur", "#C06020"))
            doc = m.save(folder / "model.json")
            report = folder / "audit.json"
            subprocess.run([binary, "audit", str(doc), "--out", str(report)], capture_output=True, check=False)
            self.assertTrue(report.exists())
            broken = folder / "broken.json"
            broken.write_text("{", encoding="utf-8")
            failed = subprocess.run([binary, "audit", str(broken), "--out", str(report)], capture_output=True, check=False)
            self.assertNotEqual(failed.returncode, 0)
            self.assertFalse(report.exists())
            subprocess.run([binary, "audit", str(doc), "--out", str(doc)], capture_output=True, check=False)
            self.assertTrue(doc.exists())
            m.paint("Fur", lambda s: [[1, 1]])
            with self.assertRaises(ValueError):
                m.save(doc)
            self.assertFalse(doc.exists())

    def test_approved_overlap_needs_a_depth(self):
        m = sdk.Model("Fit")
        with self.assertRaises(TypeError):
            m.allow_intersection("A", "B")
        with self.assertRaises(ValueError):
            m.allow_intersection("A", "B", 0)
        m.allow_intersection("A", "B", 4).allow_intersection("A", "C", 4, visible_mm2=900)
        first, second = m.to_dict()["audit"]["pair_expectations"]
        self.assertNotIn("visible_mm2", first)
        self.assertEqual((second["distance"], second["visible_mm2"]), (4.0, 900.0))

    def test_painted_document_loads_live(self):
        m = sdk.Model("Live")
        m.box("Box", (0, 50, 0), (100, 100, 100), m.material("coat"))
        m.paint("coat", lambda s: np.random.default_rng(0).random((len(s), 3)), size=1024)
        with subprocess.Popen([BINARY, "serve", "--width", "128", "--height", "128", "--port", "0"],
                              stdout=subprocess.PIPE, text=True) as server:
            try:
                port = int(server.stdout.readline().split("127.0.0.1:")[1].split()[0])
                self.assertTrue(m.push_live(port=port)["ok"])
            finally:
                server.terminate()


class LiveInspectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.model = kestrel()

    def test_native_inspection(self):
        m, out = self.model, self.directory
        m.render(out / "rest.png", mode="clay", size=160, bin_path=BINARY)
        m.render(out / "zero.png", mode="clay", clip="wave", time=0, size=160, bin_path=BINARY)
        self.assertEqual((out / "rest.png").read_bytes(), (out / "zero.png").read_bytes())
        m.render(out / "bones.png", mode="skeleton", pose="raised", size=192, bin_path=BINARY)
        m.render(out / "weights.png", mode="bone_weights", bone="Elbow.L", focus="FlexLine.L",
                 overlay="axes", pose="raised", size=192, bin_path=BINARY)
        sheet = m.filmstrip(out / "walk.png", clip="walk", cycles=2, travel=True, mode="bone_id",
                            overlay="skeleton", size=160, header=True, bin_path=BINARY)
        self.assertEqual((sheet["frames"], sheet["pool_rebuilds"], sheet["wgpu_errors"]), (8, 0, 0))
        report = json.loads((out / "walk.json").read_text())
        self.assertGreater(report["header_height"], 0)
        self.assertGreater(report["caption_height"], 0)
        cells = report["cells"]
        self.assertEqual([cell["time"] for cell in cells], [i / 4 for i in range(8)])
        m.filmstrip(out / "poses.png", poses=["crouch", "rest"], focus="Hip.L", size=96, bin_path=BINARY)
        poses = json.loads((out / "poses.json").read_text())
        self.assertEqual(poses["header_height"], 0)
        self.assertEqual([c["pose"] for c in poses["cells"]], ["crouch", "rest"])
        m.filmstrip(out / "tall.png", poses=["rest"], cols=1, mode="clay", view="front", bin_path=BINARY)
        tall = json.loads((out / "tall.json").read_text())
        self.assertEqual(tall["height"], 512)
        self.assertEqual(tall["width"] % 8, 0)
        self.assertNotEqual(tall["width"], 512)
        seq = m.frames(out / "frames", "walk", fps=3, cycles=2, travel=True, width=128, height=96,
                       mode="clay", overlay="axes", bin_path=BINARY)
        self.assertEqual(seq["pool_rebuilds"], 0)
        self.assertEqual(len(list((out / "frames").glob("*.png"))), 6)
        probe = m.probe("walk", "Boot.L/ground", fps=10, out=out / "socket.json", bin_path=BINARY)
        self.assertEqual(probe, json.loads((out / "socket.json").read_text()))
        self.assertEqual(len(probe["frames"]), 10)
        plant = probe["frames"][2]
        self.assertLess(plant["ik_residual_mm"], 0.1)
        self.assertAlmostEqual(plant["compensated_m"]["z"] - plant["actual_m"]["z"], 0.06, places=5)
        sweep = m.sweep(out, "walk", "Hip.L", True, bin_path=BINARY)
        self.assertGreater(sweep["poses_tested"], 8)
        self.assertTrue(0 < len(sweep["worst_poses"]) <= 4)
        self.assertEqual(len(list(out.glob("worst_*.png"))), len(sweep["worst_poses"]))
        result = m.build(out / "build", views=[], sheet=False, audit=True, sweep=True, bin_path=BINARY)
        self.assertTrue(Path(result["audit_path"]).is_file() and Path(result["sweep_path"]).is_file())
        m.export(out / "rig.glb", probe_out=out / "rig.json", bin_path=BINARY)
        ref = json.loads((out / "rig.json").read_text())
        self.assertTrue(ref["vertices"] and not ref["rigid_only"])
        for row in ref["clips"]["walk"]["samples"]:
            self.assertIn("Boot.L/ground", row["sockets"])
            self.assertEqual(len(row["vertices"]), len(ref["vertices"]))
            for p, q in zip(row["vertices"], row["quantized_vertices"]):
                self.assertLess(math.dist(p, q), 0.0005)

    def test_playback_and_scrub(self):
        model = self.model.save(self.directory / "live.json")
        with subprocess.Popen([BINARY, "serve", model, "--width", "736", "--height", "414", "--port", "0"],
                              stdout=subprocess.PIPE, text=True) as server:
            try:
                line = server.stdout.readline()
                port = int(line.split("127.0.0.1:")[1].split()[0])

                def command(name, **values):
                    self.assertTrue(sdk.send_studio_command(name, json.dumps(values), port=port)["ok"])

                def rpc(method, **params):
                    req = dict(jsonrpc="2.0", id=1, method=method, params_json=json.dumps(params), auth_token="")
                    with socket.create_connection(("127.0.0.1", port), timeout=10) as sock:
                        sock.sendall((json.dumps(req) + "\n").encode())
                        with sock.makefile() as stream:
                            reply = json.loads(stream.readline())
                    self.assertTrue(reply["ok"])
                    return json.loads(reply["result_json"])

                def preview():
                    return rpc("studio.plugin_preview", image_key="modeler.viewport", since_seq=0)

                command("set_clip", clip="wave", playing=True)
                first = preview()
                time.sleep(0.45)
                following = preview()
                self.assertGreater(following["seq"], first["seq"] + 1)
                self.assertNotEqual(first["data_b64"], following["data_b64"])
                state = json.loads(rpc("studio.contributions")[0]["media_entries"][0]["tags"][0])
                self.assertGreater(state["time"], 0.3)
                for t in (0, 0.5):
                    command("scrub", time=t)
                    image = preview()
                    path = self.directory / f"cli-{t}.png"
                    self.model.render(path, clip="wave", time=t, width=736, height=414, bin_path=BINARY)
                    self.assertEqual(base64.b64decode(image["data_b64"]), path.read_bytes())
                    studio = BINARY.with_name("studio")
                    if studio.is_file():
                        capture = self.directory / f"studio-{t}.png"
                        subprocess.run([studio, "attach", str(port), "--workspace", "animation", "--out", capture],
                                       check=True, capture_output=True, timeout=30)
                        self.assertTrue(capture.read_bytes().startswith(b"\x89PNG"))
                        self.check_viewport(capture, path)
                command("quit")
                self.assertEqual(server.wait(timeout=10), 0)
            finally:
                if server.poll() is None:
                    server.terminate()

    def check_viewport(self, capture, path):
        try:
            from PIL import Image, ImageChops, ImageStat
        except ImportError:
            return
        with Image.open(capture) as studio, Image.open(path) as cli:
            viewport = studio.crop((238, 83, 238 + 736, 83 + 414)).convert("RGB")
            diff = ImageChops.difference(viewport, cli.convert("RGB"))
            self.assertLessEqual(sum(ImageStat.Stat(diff).mean) / 3, 3)


class CommandTests(unittest.TestCase):
    def setUp(self):
        self.m = sdk.Model("Inspection")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        runner = patch.object(sdk, "_run_cli_json", side_effect=self.capture)
        runner.start()
        self.addCleanup(runner.stop)

    def capture(self, cmd, failed_ok=False):
        self.assertEqual(json.loads(Path(cmd[2]).read_text())["name"], "Inspection")
        self.args = [cmd[1], *cmd[3:]]
        if cmd[1] == "sweep":
            (self.directory / "sweep.json").write_text('{"issues":[]}')
        if cmd[1] == "frames":
            for i in range(2):
                (self.directory / f"frame_{i:04d}.png").write_bytes(b"png")
        return {"ok": True}

    def test_inspection_flags(self):
        self.m.probe("walk", "Boot.L/ground", bin_path=BINARY)
        self.assertEqual(self.args, ["probe", "--clip", "walk", "--socket", "Boot.L/ground"])
        self.m.render("pose.png", pose="crouch", mode="bone_weights", bone="Hip.L",
                      focus="Boot.L", overlay="axes", bin_path=BINARY)
        for flag, value in [("--pose", "crouch"), ("--mode", "bone_weights"), ("--bone", "Hip.L"),
                            ("--focus", "Boot.L"), ("--overlay", "axes")]:
            self.assertEqual(self.args[self.args.index(flag) + 1], value)
        self.m.filmstrip("poses.png", poses=["crouch", "rest"], bin_path=BINARY)
        self.assertIn("crouch,rest", self.args)
        self.assertNotIn("--frames", self.args)
        self.m.filmstrip("walk.png", clip="walk", travel=True, overlay="skeleton", bin_path=BINARY)
        self.assertIn("--travel", self.args)
        for flag, value in [("--clip", "walk"), ("--frames", "8"), ("--view", "side"),
                            ("--overlay", "skeleton"), ("--cols", "4"), ("--ssaa", "2")]:
            self.assertEqual(self.args[self.args.index(flag) + 1], value)
        self.assertNotIn("--size", self.args)
        self.m.filmstrip("walk.png", clip="walk", size="640x360", bin_path=BINARY)
        self.assertEqual(self.args[self.args.index("--size") + 1], "640x360")
        report = self.m.sweep(self.directory, "walk", "Hip.L", True, bin_path=BINARY)
        self.assertEqual(report, {"issues": []})
        self.assertEqual(self.args, ["sweep", "--out-dir", str(self.directory),
                                     "--clip", "walk", "--joint", "Hip.L", "--render-worst"])
        self.m.export("rig.glb", probe_out="probe.json", bin_path=BINARY)
        self.assertEqual(self.args, ["export", "--out", "rig.glb", "--verify", "--probe", "probe.json"])

    def test_video_commands_keep_pngs(self):
        (self.directory / "frame_0002.png").write_bytes(b"stale")
        for video, codec in [("mp4", "libx264"), ("webp", "libwebp_anim")]:
            with self.subTest(video=video), patch.object(sdk.shutil, "which", return_value="ffmpeg"), \
                    patch.object(sdk.subprocess, "run") as run:
                result = self.m.frames(self.directory, "walk", fps=24, focus="Hip.L", travel=True,
                                       cycles=2, video=video, bin_path=BINARY)
                self.assertEqual(self.args, ["frames", "--out-dir", str(self.directory), "--clip", "walk",
                                             "--fps", "24", "--view", "front_3q", "--cycles", "2",
                                             "--focus", "Hip.L", "--travel"])
                args = run.call_args.args[0]
                self.assertIn(codec, args)
                if video == "mp4":
                    self.assertIn("yuv420p", args)
                self.assertEqual(args[args.index("-framerate") + 1], "24")
                self.assertEqual(args[args.index("-frames:v") + 1], "2")
                self.assertEqual(args[-1], result["video"])
                self.assertEqual(len(list(self.directory.glob("*.png"))), 3)
                for i in range(2):
                    (self.directory / f"frame_{i:04d}.png").unlink()

    def test_hose_rejects_degenerate_fittings_and_tangents(self) -> None:
        m = sdk.Model("hose_bad", units="mm")
        m.material("mat", "#888888")
        root = m.joint("Root", (0, 0, 0))
        root.socket("a", (0, 50, 0)).socket("b", (0, 50, 0)).socket("c", (0, 120, 0))
        with self.assertRaisesRegex(ValueError, "Root/a"):
            m.hose("H1", "Root/a", "Root/b", 4, "mat", start_tangent=(0, 1, 0), end_tangent=(0, 1, 0))
        with self.assertRaisesRegex(ValueError, "Root/a"):
            m.hose("H2", "Root/a", "Root/c", 4, "mat", start_tangent=(0, 0, 0), end_tangent=(0, 1, 0))
        with self.assertRaisesRegex(ValueError, "Root/c"):
            m.hose("H3", "Root/a", "Root/c", 4, "mat", start_tangent=(0, 1, 0), end_tangent=(0, 0, 0))


if __name__ == "__main__":
    unittest.main()
