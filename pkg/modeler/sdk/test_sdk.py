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
import zlib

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
    wave.key(0, pose="rest").key(0.6, {"Elbow.L": -40}, pose="raised", ease="ease").key(1.6, pose="rest")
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
                        res = m.validate()
                        if allowed:
                            self.assertTrue(res["ok"], res)
                        else:
                            self.assertFalse(res["ok"])
                            self.assertTrue(any("pose_limits" in e for e in res["errors"]), res)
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
        res = m.validate()
        self.assertFalse(res["ok"])
        self.assertTrue(any("Thigh leaves its limits in 2 keys" in e for e in res["errors"]), res)
        used = m.fit_limits(margin_deg=3)
        self.assertTrue(m.validate()["ok"])
        self.assertEqual(set(used), {"Thigh", "Shin", "Foot"})
        joint = lambda name: m.node(name)._data["joint"]
        self.assertEqual(joint("Shin")["min_deg"], 0.0)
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
        self.assertGreaterEqual(j2("A")["max_deg"], 40)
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
        clip.oscillate("A", {"deg": 4, "offset": (0, 2, 0)}, cycles=1.5, bias=1.5, window=(0.5, 3.5))
        clip.ik("C/end", [(0.8, (1, 2, 3))], kind="fabrik", chain=3, weight=0.6)
        data = m.to_dict()["clips"][0]
        self.assertEqual(data["keys"], [])
        self.assertEqual(len(data["oscillations"]), 4)
        self.assertEqual([o["joint"] for o in data["oscillations"][:3]], ["A", "B", "C"])
        self.assertAlmostEqual(data["oscillations"][0]["phase"], 0.25)
        self.assertAlmostEqual(data["oscillations"][1]["phase"], 0.0)
        self.assertAlmostEqual(data["oscillations"][2]["phase"], -0.25)
        self.assertEqual(data["oscillations"][3], {
            "joint": "A", "cycles": 1.5, "phase": 0.0, "deg": 4.0,
            "offset": {"x": 0.0, "y": 2.0, "z": 0.0}, "bias_deg": 1.5,
            "window": {"from": 0.5, "to": 3.5},
        })
        self.assertEqual(data["ik"][0], {
            "kind": "fabrik", "chain": 3, "weight": 0.6, "tip": "C/end",
            "targets": [{"t": 0.8, "pos": {"x": 1.0, "y": 2.0, "z": 3.0}}],
        })
        with self.assertRaises(ValueError):
            clip.ik("C/end", [(0, (1, 2, 3))], kind="fabrik")
        clip.ik("C", [
            (0, (1, 2, 3), (15, 0, 0), (0, 1, 0)),
            (1, "Hand.R/grip"),
        ], windows=[(0.0, 1.0)], ramp_s=0.1)
        ik1 = m.to_dict()["clips"][0]["ik"][1]
        self.assertEqual(ik1["chain"], 2)
        self.assertNotIn("pole", ik1)
        self.assertEqual(ik1["windows"], [{"from": 0.0, "to": 1.0}])
        self.assertEqual(ik1["ramp_s"], 0.1)
        self.assertEqual(ik1["targets"], [
            {"t": 0.0, "pos": {"x": 1.0, "y": 2.0, "z": 3.0},
             "rot_deg": {"x": 15.0, "y": 0.0, "z": 0.0}, "pole": {"x": 0.0, "y": 1.0, "z": 0.0}},
            {"t": 1.0, "target_node": "Hand.R/grip"},
        ])
        clip.ik("Head", [(0, "LookTarget")], kind="aim")
        self.assertEqual(m.to_dict()["clips"][0]["ik"][2]["chain"], 1)
        clip.baked_frame(0, {}, pose="rest")
        self.assertEqual(data["baked_frames"][0]["pose"], "rest")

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
        expected_uv = {
            "x": (2, -5.0, 1, 2.0),
            "-x": (2, -5.0, 1, 2.0),
            "y": (0, 5.0, 2, -2.0),
            "-y": (0, 5.0, 2, -2.0),
            "z": (0, 5.0, 1, 2.0),
            "-z": (0, 5.0, 1, 2.0),
        }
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
                    u_idx, u_exp, v_idx, v_exp = expected_uv[axis]
                    self.assertAlmostEqual(float(points[:, u_idx].min() + points[:, u_idx].max()) / 2.0, u_exp, places=1)
                    self.assertAlmostEqual(float(points[:, v_idx].min() + points[:, v_idx].max()) / 2.0, v_exp, places=1)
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
        with self.assertRaisesRegex(RuntimeError, r"duplicate node id 'Head'"):
            build("Head")

    def decode_png(self, data):
        self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n")
        pos = 8
        width = height = color_type = 0
        idat = bytearray()
        while pos < len(data):
            length = int.from_bytes(data[pos:pos + 4], "big")
            kind = data[pos + 4:pos + 8]
            chunk = data[pos + 8:pos + 8 + length]
            pos += 12 + length
            if kind == b"IHDR":
                width = int.from_bytes(chunk[0:4], "big")
                height = int.from_bytes(chunk[4:8], "big")
                self.assertEqual(chunk[8], 8)
                color_type = chunk[9]
            elif kind == b"IDAT":
                idat.extend(chunk)
            elif kind == b"IEND":
                break
        channels = 3 if color_type == 2 else 4
        raw = np.frombuffer(zlib.decompress(bytes(idat)), dtype=np.uint8).reshape(height, 1 + width * channels)
        self.assertTrue(np.all(raw[:, 0] == 2))
        pixels = np.cumsum(raw[:, 1:], axis=0, dtype=np.uint32).astype(np.uint8)
        return color_type, pixels.reshape(height, width, channels)

    def test_paint_rgba_alpha_mode_and_glb(self):
        m = sdk.Model("Leaf")
        leaf = m.material("leaf", "#808080", alpha_mode="mask", alpha_cutoff=0.4)
        stone = m.material("stone")
        m.box("Leaf", (0, 50, 0), (100, 100, 100), leaf)
        m.box("Roof", (0, 115, 0), (160, 20, 160), stone)
        max_shade = [0.0]

        def leaf_rgba(s):
            max_shade[0] = max(max_shade[0], float(s.shade.max()))
            out = np.zeros((len(s), 4))
            transparent = s.pos[:, 0] < 0
            out[transparent, 0] = 1.0
            out[~transparent, 1] = 1.0
            out[~transparent, 3] = 0.75
            return out

        m.paint("leaf", leaf_rgba, size=128, shadow=0.8)
        m._paint(bin_path=BINARY)
        self.assertGreater(max_shade[0], 0.2)
        color_type, rgba = self.decode_png(base64.b64decode(m._materials[0]["paint"]["png"]))
        self.assertEqual(color_type, 6)
        self.assertEqual(rgba.shape, (128, 128, 4))
        # Shadow darkens RGB but leaves alpha exact (0 or round(0.75 * 255) == 191).
        self.assertEqual(set(np.unique(rgba[:, :, 3]).tolist()), {0, 191})
        opaque_mask = rgba[:, :, 3] == 191
        self.assertGreater(int(rgba[opaque_mask, 1].max()) - int(rgba[opaque_mask, 1].min()), 20)
        # Transparent texels preserve non-zero RGB (not zeroed or premultiplied).
        trans_texels = (rgba[:, :, 3] == 0) & (rgba[:, :, 1] == 0)
        self.assertGreater(int(trans_texels.sum()), 100)
        self.assertGreater(int(rgba[trans_texels, 0].min()), 20)
        # Unused background pixels carry alpha 0 and mean RGB from both halves.
        unused = (rgba[:, :, 3] == 0) & (rgba[:, :, 0] > 0) & (rgba[:, :, 1] > 0)
        self.assertGreater(int(unused.sum()), 100)

        with tempfile.TemporaryDirectory() as tmp:
            glb_path = Path(tmp) / "leaf.glb"
            res = m.export(glb_path, bin_path=BINARY)
            self.assertTrue(res["verified"] and res["round_trip_ok"])
            glb = glb_path.read_bytes()
            self.assertEqual(glb[:4], b"glTF")
            json_len = int.from_bytes(glb[12:16], "little")
            gltf = json.loads(glb[20:20 + json_len].decode("utf-8"))
            bin_off = 20 + json_len
            bin_len = int.from_bytes(glb[bin_off:bin_off + 4], "little")
            bin_buf = glb[bin_off + 8:bin_off + 8 + bin_len]
            gltf_mat = next(mat for mat in gltf["materials"] if mat["name"] == "leaf")
            self.assertEqual(gltf_mat["alphaMode"], "MASK")
            self.assertAlmostEqual(gltf_mat["alphaCutoff"], 0.4, places=5)
            tex_idx = gltf_mat["pbrMetallicRoughness"]["baseColorTexture"]["index"]
            bv = gltf["bufferViews"][gltf["images"][gltf["textures"][tex_idx]["source"]]["bufferView"]]
            img_bytes = bin_buf[bv.get("byteOffset", 0):bv.get("byteOffset", 0) + bv["byteLength"]]
            glb_ct, glb_rgba = self.decode_png(img_bytes)
            self.assertEqual(glb_ct, 6)
            np.testing.assert_array_equal(glb_rgba, rgba)

        # Block-mode probe checks alpha and falls back to one call when alpha is global-dependent.
        def global_alpha(s):
            y = s.pos[:, 1]
            span = max(float(y.max() - y.min()), 1e-9)
            out = np.full((len(s), 4), 0.5)
            out[:, 3] = (y - y.min()) / span
            return out

        pictures = []
        for block in (1 << 12, 1 << 30):
            calls = []
            mb = sdk.Model("AlphaBlocks")
            mb.sphere("Ball", (0, 60, 0), 60, mb.material("glass", alpha_mode="blend"))
            mb.paint("glass", lambda s: calls.append(len(s)) or global_alpha(s), size=256, shadow=0)
            with patch.object(sdk, "_PAINT_BLOCK", block):
                mb._paint(bin_path=BINARY)
            pictures.append(mb._materials[0]["paint"]["png"])
            if block == 1 << 12:
                self.assertEqual(sum(n > block for n in calls), 1)
        self.assertEqual(*pictures)

        # Opaque materials reject 4-channel RGBA regardless of opacity or alpha=1.0.
        for opacity in (1.0, 0.5):
            with self.subTest(opacity=opacity):
                mo = sdk.Model("OpaqueReject")
                mo.box("Box", (0, 50, 0), (100, 100, 100), mo.material("wall", opacity=opacity, alpha_mode="opaque"))
                mo.paint("wall", lambda s: np.ones((len(s), 4)), size=64, shadow=0)
                with self.assertRaisesRegex(ValueError, "alpha_mode"):
                    mo._paint(bin_path=BINARY)

    def test_paint_metallic_roughness_dict_and_validation(self):
        m = sdk.Model("PbrPaint")
        coat = m.material("coat", "#808080", metallic=0.2, roughness=0.6)
        stone = m.material("stone")
        m.box("Box", (0, 50, 0), (100, 100, 100), coat)
        m.box("Roof", (0, 115, 0), (160, 20, 160), stone)

        captured = {}

        def full_pbr(s):
            half = s.pos[:, 0] < 0
            r = np.where(half, 0.2, 0.8)
            met = np.where(half, 0.0, 1.0)
            captured["mean_g"] = int(np.round(r.mean() * 255))
            captured["mean_b"] = int(np.round(met.mean() * 255))
            return {"color": np.full((len(s), 3), 0.8), "roughness": r, "metallic": met}

        m.paint("coat", full_pbr, size=128, shadow=0.8)
        m._paint(bin_path=BINARY)
        paint_spec = m._materials[0]["paint"]
        self.assertIn("metallic_roughness_png", paint_spec)
        self.assertNotIn("metallic_roughness_png", m._plain_dict()["materials"][0]["paint"])
        col_ct, col_rgb = self.decode_png(base64.b64decode(paint_spec["png"]))
        self.assertEqual(col_ct, 2)
        self.assertGreater(int(col_rgb[:, :, 0].max()) - int(col_rgb[:, :, 0].min()), 20)
        mr_ct, mr_rgb = self.decode_png(base64.b64decode(paint_spec["metallic_roughness_png"]))
        self.assertEqual(mr_ct, 2)
        self.assertEqual(mr_rgb.shape, (128, 128, 3))
        self.assertTrue(np.all(mr_rgb[:, :, 0] == 255))
        # Shadow does not alter active G or B; unused pixels hold mean G and B.
        unused = (mr_rgb[:, :, 1] != 51) & (mr_rgb[:, :, 1] != 204)
        self.assertGreater(int(unused.sum()), 100)
        self.assertTrue(np.all(mr_rgb[unused, 1] == captured["mean_g"]))
        self.assertTrue(np.all(mr_rgb[unused, 2] == captured["mean_b"]))
        self.assertEqual(set(np.unique(mr_rgb[~unused, 1]).tolist()), {51, 204})
        self.assertEqual(set(np.unique(mr_rgb[~unused, 2]).tolist()), {0, 255})

        with tempfile.TemporaryDirectory() as tmp:
            glb_path = Path(tmp) / "pbr_paint.glb"
            res = m.export(glb_path, bin_path=BINARY)
            self.assertTrue(res["verified"] and res["round_trip_ok"])
            glb = glb_path.read_bytes()
            self.assertEqual(glb[:4], b"glTF")
            json_len = int.from_bytes(glb[12:16], "little")
            gltf = json.loads(glb[20:20 + json_len].decode("utf-8"))
            bin_off = 20 + json_len
            bin_len = int.from_bytes(glb[bin_off:bin_off + 4], "little")
            bin_buf = glb[bin_off + 8:bin_off + 8 + bin_len]
            gltf_mat = next(mat for mat in gltf["materials"] if mat["name"] == "coat")
            pbr_mr = gltf_mat["pbrMetallicRoughness"]
            self.assertAlmostEqual(pbr_mr["metallicFactor"], 1.0, places=5)
            self.assertAlmostEqual(pbr_mr["roughnessFactor"], 1.0, places=5)
            mr_tex_idx = pbr_mr["metallicRoughnessTexture"]["index"]
            bv = gltf["bufferViews"][gltf["images"][gltf["textures"][mr_tex_idx]["source"]]["bufferView"]]
            img_bytes = bin_buf[bv.get("byteOffset", 0):bv.get("byteOffset", 0) + bv["byteLength"]]
            glb_mr_ct, glb_mr_rgb = self.decode_png(img_bytes)
            self.assertEqual(glb_mr_ct, 2)
            np.testing.assert_array_equal(glb_mr_rgb, mr_rgb)
            # Also verify viewport PBR render succeeds with metallic_roughness_png bound.
            png_path = Path(tmp) / "pbr_paint.png"
            m.render(png_path, size=64, bin_path=BINARY)
            self.assertTrue(png_path.exists() and png_path.stat().st_size > 100)

        # Partial dict with roughness fills metallic from scalar, and scalar edits invalidate paint cache.
        m.paint("coat", lambda s: {"color": np.full((len(s), 3), 0.5), "roughness": np.full(len(s), 0.4)}, size=64, shadow=0)
        m._paint(bin_path=BINARY)
        _, mr_r = self.decode_png(base64.b64decode(m._materials[0]["paint"]["metallic_roughness_png"]))
        self.assertTrue(np.all(mr_r[:, :, 0] == 255))
        self.assertTrue(np.all(mr_r[:, :, 1] == 102))
        self.assertTrue(np.all(mr_r[:, :, 2] == 51))
        m._materials[0]["metallic"] = 0.8
        m._paint(bin_path=BINARY)
        _, mr_r2 = self.decode_png(base64.b64decode(m._materials[0]["paint"]["metallic_roughness_png"]))
        self.assertTrue(np.all(mr_r2[:, :, 2] == 204))

        # Partial dict with metallic fills roughness from scalar.
        m.paint("coat", lambda s: {"color": np.full((len(s), 3), 0.5), "metallic": np.full(len(s), 0.9)}, size=64, shadow=0)
        m._paint(bin_path=BINARY)
        _, mr_m = self.decode_png(base64.b64decode(m._materials[0]["paint"]["metallic_roughness_png"]))
        self.assertTrue(np.all(mr_m[:, :, 1] == 153))
        self.assertTrue(np.all(mr_m[:, :, 2] == 230))

        # Color-only dict produces no metallic_roughness_png.
        m.paint("coat", lambda s: {"color": np.full((len(s), 3), 0.5)}, size=64, shadow=0)
        m._paint(bin_path=BINARY)
        self.assertNotIn("metallic_roughness_png", m._materials[0]["paint"])

        # Dict validation errors.
        bad_cases = [
            ("missing color", lambda s: {"roughness": np.zeros(len(s))}, "color"),
            ("unknown key", lambda s: {"color": np.ones((len(s), 3)), "ao": np.ones(len(s))},
             r"'color'.*'roughness'.*'metallic'"),
            ("roughness 2D", lambda s: {"color": np.ones((len(s), 3)), "roughness": np.ones((len(s), 1))}, "roughness"),
            ("metallic scalar", lambda s: {"color": np.ones((len(s), 3)), "metallic": 0.5}, "metallic"),
            ("roughness nan", lambda s: {"color": np.ones((len(s), 3)), "roughness": np.full(len(s), np.nan)}, "roughness"),
            ("metallic inf", lambda s: {"color": np.ones((len(s), 3)), "metallic": np.full(len(s), np.inf)}, "metallic"),
            ("complex color", lambda s: np.full((len(s), 3), 0.4 + 1j), "real numeric"),
            ("complex roughness", lambda s: {"color": np.ones((len(s), 3)), "roughness": np.full(len(s), 0.4 + 1j)}, "real numeric"),
            ("complex metallic infj", lambda s: {"color": np.ones((len(s), 3)), "metallic": np.full(len(s), 0.4 + np.inf * 1j)}, "real numeric"),
            ("object complex color", lambda s: np.full((len(s), 3), np.complex128(complex(0.4, np.inf)), dtype=object), "real numeric"),
            ("object complex roughness", lambda s: {"color": np.ones((len(s), 3)), "roughness": np.full(len(s), np.complex128(complex(0.4, np.inf)), dtype=object)}, "real numeric"),
            ("object complex metallic", lambda s: {"color": np.ones((len(s), 3)), "metallic": np.full(len(s), np.complex128(complex(0.4, np.inf)), dtype=object)}, "real numeric"),
            ("structured complex color", lambda s: np.full((len(s), 3), (complex(0.4, np.inf),), dtype=[("value", "c16")]), "real numeric"),
            ("structured complex roughness", lambda s: {"color": np.ones((len(s), 3)), "roughness": np.full(len(s), (complex(0.4, np.inf),), dtype=[("value", "c16")])}, "real numeric"),
            ("structured complex metallic", lambda s: {"color": np.ones((len(s), 3)), "metallic": np.full(len(s), (complex(0.4, np.inf),), dtype=[("value", "c16")])}, "real numeric"),
        ]
        for label, fn, pattern in bad_cases:
            with self.subTest(label):
                m.paint("coat", fn, size=64, shadow=0)
                with self.assertRaisesRegex(ValueError, pattern):
                    m._paint(bin_path=BINARY)

        # Block-mode probe checks roughness, metallic, and dict key mismatches.
        def global_channel(channel):
            def fn(s):
                y = s.pos[:, 1]
                span = max(float(y.max() - y.min()), 1e-9)
                return {"color": np.full((len(s), 3), 0.5), channel: (y - y.min()) / span}
            return fn

        for channel in ("roughness", "metallic"):
            mr_pics = []
            for block in (1 << 12, 1 << 30):
                calls = []
                mb = sdk.Model("MrBlocks")
                mb.sphere("Ball", (0, 60, 0), 60, mb.material("coat"))
                mb.paint("coat", lambda s, f=global_channel(channel): calls.append(len(s)) or f(s), size=256, shadow=0)
                with patch.object(sdk, "_PAINT_BLOCK", block):
                    mb._paint(bin_path=BINARY)
                mr_pics.append(mb._materials[0]["paint"]["metallic_roughness_png"])
                if block == 1 << 12:
                    self.assertEqual(sum(n > block for n in calls), 1)
            self.assertEqual(*mr_pics)

        # Probe vs block key mismatch falls back to the single full-array call.
        mismatch_calls = []

        def mismatch_fn(s):
            mismatch_calls.append(len(s))
            if len(s) == 4096:
                return {"color": np.full((len(s), 3), 0.5), "roughness": np.full(len(s), 0.3)}
            return {"color": np.full((len(s), 3), 0.5)}

        mm = sdk.Model("KeyMismatch")
        mm.sphere("Ball", (0, 60, 0), 60, mm.material("coat"))
        mm.paint("coat", mismatch_fn, size=256, shadow=0)
        with patch.object(sdk, "_PAINT_BLOCK", 1 << 12):
            mm._paint(bin_path=BINARY)
        self.assertEqual(sum(n > (1 << 12) for n in mismatch_calls), 1)
        self.assertNotIn("metallic_roughness_png", mm._materials[0]["paint"])

    def _decode_fs_pbr_normal(self, rgb_u8, p0, p1, p2, uv0_px, uv1_px, uv2_px, size, n_vec):
        n = np.asarray(n_vec, dtype=np.float64)
        n = n / np.linalg.norm(n)
        ref = np.array([1.0, 0.0, 0.0]) if abs(n[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
        u_tan = np.cross(ref, n)
        u_tan /= np.linalg.norm(u_tan)
        v_tan = np.cross(u_tan, n)  # cross(u_tan, v_tan) == -n (WebGPU front-facing screen orientation)
        dp1 = 1.3 * u_tan + 0.4 * v_tan
        dp2 = -0.2 * u_tan + 0.9 * v_tan
        basis = np.stack([u_tan, v_tan], axis=0)
        e_2d = np.column_stack([basis @ (p1 - p0), basis @ (p2 - p0)])
        d1_n = (uv1_px - uv0_px) / float(size)
        d2_n = (uv2_px - uv0_px) / float(size)
        w1 = np.linalg.solve(e_2d, basis @ dp1)
        w2 = np.linalg.solve(e_2d, basis @ dp2)
        duv1 = w1[0] * d1_n + w1[1] * d2_n
        duv2 = w2[0] * d1_n + w2[1] * d2_n
        dp2perp = np.cross(dp2, n)
        dp1perp = np.cross(n, dp1)
        t_vec = -(dp2perp * duv1[0] + dp1perp * duv2[0])
        b_vec = dp2perp * duv1[1] + dp1perp * duv2[1]
        invmax = 1.0 / math.sqrt(max(float(np.dot(t_vec, t_vec)), float(np.dot(b_vec, b_vec))))
        t_n = t_vec * invmax
        b_n = b_vec * invmax
        map_n = (np.asarray(rgb_u8, dtype=np.float64) / 255.0) * 2.0 - 1.0
        out_n = t_n * map_n[0] + b_n * map_n[1] + n * map_n[2]
        return out_n / np.linalg.norm(out_n)

    def test_paint_height_normals_match_fs_pbr_frame(self):
        # Part 1: pure-math _bake_paint_normals on a tilted, rotated, sheared UV chart in "m" and "mm".
        size = 64
        n_face = np.array([0.35, 0.80, -0.48], dtype=np.float64)
        n_face /= np.linalg.norm(n_face)
        ax = np.cross(np.array([0.0, 0.0, 1.0]), n_face)
        ax /= np.linalg.norm(ax)
        ay = np.cross(n_face, ax)
        quad_m = np.array([
            np.zeros(3),
            ax,
            ax + ay,
            ay,
        ], dtype=np.float64)
        # Rotated + anisotropically scaled + sheared chart in pixel coordinates [0, size].
        uv_quad = np.array([
            [20.0, 14.0],
            [48.0, 25.0],
            [39.0, 46.0],
            [11.0, 35.0],
        ], dtype=np.float64)
        faces = np.array([[0, 1, 2], [0, 2, 3]], dtype=np.uint32)
        normals = np.repeat(n_face[None, :], 4, axis=0).astype(np.float32)
        grad_world = np.array([0.32, -0.21, 0.27], dtype=np.float64)
        grad_tan = grad_world - np.dot(grad_world, n_face) * n_face
        expected_n = (n_face - grad_tan) / np.linalg.norm(n_face - grad_tan)

        texels_l, tris_l, wb_l, wc_l = [], [], [], []
        for y in range(size):
            for x in range(size):
                p = np.array([x + 0.5, y + 0.5])
                for ti, (i0, i1, i2) in enumerate(faces):
                    v0, v1, v2 = uv_quad[i0], uv_quad[i1], uv_quad[i2]
                    mat = np.column_stack([v1 - v0, v2 - v0])
                    b, c = np.linalg.solve(mat, p - v0)
                    if b >= 0.0 and c >= 0.0 and b + c <= 1.0:
                        texels_l.append(y * size + x)
                        tris_l.append(ti)
                        wb_l.append(b)
                        wc_l.append(c)
                        break
        texels = np.array(texels_l, dtype=np.uint32)
        tris = np.array(tris_l, dtype=np.uint32)
        wb = np.array(wb_l, dtype=np.float32)
        wc = np.array(wc_l, dtype=np.float32)
        solid_count = len(texels)
        self.assertGreater(solid_count, 300)

        baked_by_unit = {}
        for label, scale in (("m", 1.0), ("mm", 1000.0)):
            positions = (quad_m * scale).astype(np.float32)
            corners = faces[tris]
            wa = 1.0 - wb.astype(np.float64) - wc.astype(np.float64)
            pos_px = (
                wa[:, None] * positions[corners[:, 0]].astype(np.float64)
                + wb.astype(np.float64)[:, None] * positions[corners[:, 1]].astype(np.float64)
                + wc.astype(np.float64)[:, None] * positions[corners[:, 2]].astype(np.float64)
            )
            height = pos_px @ grad_world
            baked_by_unit[label] = sdk._bake_paint_normals(
                size, texels, solid_count, tris, wb, wc, faces, positions, normals, uv_quad.astype(np.float32), height
            )

        np.testing.assert_array_equal(baked_by_unit["m"], baked_by_unit["mm"])
        covered = np.zeros((size, size), dtype=bool)
        covered[texels // size, texels % size] = True
        checked = 0
        for row in range(solid_count):
            x, y = int(texels[row] % size), int(texels[row] // size)
            if 0 < x < size - 1 and 0 < y < size - 1 and covered[y, x - 1] and covered[y, x + 1] and covered[y - 1, x] and covered[y + 1, x]:
                i0, i1, i2 = faces[tris[row]]
                decoded = self._decode_fs_pbr_normal(
                    baked_by_unit["m"][y, x],
                    quad_m[i0], quad_m[i1], quad_m[i2],
                    uv_quad[i0], uv_quad[i1], uv_quad[i2],
                    size, n_face,
                )
                self.assertLess(float(np.linalg.norm(decoded - expected_n)), 0.015)
                checked += 1
        self.assertGreater(checked, 200)

        # Degenerate fallbacks: solid_count == 0 and zero-area triangle stay flat (128, 128, 255).
        flat = np.array([128, 128, 255], dtype=np.uint8)
        empty_n = sdk._bake_paint_normals(
            16, texels[:0], 0, tris[:0], wb[:0], wc[:0], faces, quad_m.astype(np.float32), normals, uv_quad.astype(np.float32), np.zeros(0)
        )
        self.assertTrue(np.all(empty_n == flat))
        degen_pos = np.zeros((4, 3), dtype=np.float32)
        degen_n = sdk._bake_paint_normals(
            size, texels, solid_count, tris, wb, wc, faces, degen_pos, normals, uv_quad.astype(np.float32), np.arange(solid_count, dtype=np.float64)
        )
        self.assertTrue(np.all(degen_n == flat))

        # Part 2: end-to-end paint() on a tilted rotated box in both "mm" and "m" units.
        e2e_normals = {}
        e2e_capture = {}
        for units, dim, pos_y in (("mm", 100.0, 60.0), ("m", 0.1, 0.06)):
            m = sdk.Model(f"Tilt_{units}", units=units)
            mat = m.material("mat", "#808080")
            m.box("Box", (0, pos_y, 0), (dim, dim, dim), mat, rot_deg=(28, 37, -19))
            m.paint(
                "mat",
                lambda s: {"color": np.full((len(s), 3), 0.7), "height": s.pos @ grad_world},
                size=128,
                shadow=0,
            )
            orig_bake = sdk._bake_paint_normals

            def spy_bake(*args, _u=units, _orig=orig_bake):
                e2e_capture[_u] = args
                return _orig(*args)

            with patch.object(sdk, "_bake_paint_normals", side_effect=spy_bake):
                m._paint(bin_path=BINARY)
            paint_spec = m._materials[0]["paint"]
            self.assertIn("normal_png", paint_spec)
            ct, n_rgb = self.decode_png(base64.b64decode(paint_spec["normal_png"]))
            self.assertEqual(ct, 2)
            self.assertEqual(n_rgb.shape, (128, 128, 3))
            e2e_normals[units] = n_rgb

        # Strict unit invariance between "mm" and "m" (allow at most 1 LSB for float32 atlas scaling).
        self.assertLessEqual(int(np.abs(e2e_normals["mm"].astype(int) - e2e_normals["m"].astype(int)).max()), 1)

        # Decode interior pass-1 texels from the native atlas through fs_pbr and compare to analytic normal.
        c_size, c_texels, c_solid, c_tris, c_wb, c_wc, c_faces, c_pos, c_norm, c_uvs, _ = e2e_capture["mm"]
        grid_row = np.full((c_size, c_size), -1, dtype=np.int32)
        grid_row[c_texels[:c_solid] // c_size, c_texels[:c_solid] % c_size] = np.arange(c_solid, dtype=np.int32)
        e2e_checked = 0
        for row in range(c_solid):
            x, y = int(c_texels[row] % c_size), int(c_texels[row] // c_size)
            if not (0 < x < c_size - 1 and 0 < y < c_size - 1):
                continue
            nb = [grid_row[y, x - 1], grid_row[y, x + 1], grid_row[y - 1, x], grid_row[y + 1, x]]
            if any(idx < 0 for idx in nb):
                continue
            i0, i1, i2 = c_faces[c_tris[row]]
            n_tri = c_norm[i0].astype(np.float64)
            n_tri /= np.linalg.norm(n_tri)
            if any(float(np.dot(n_tri, c_norm[c_faces[c_tris[idx]][0]])) < 0.999 for idx in nb):
                continue
            decoded = self._decode_fs_pbr_normal(
                e2e_normals["mm"][y, x],
                c_pos[i0].astype(np.float64), c_pos[i1].astype(np.float64), c_pos[i2].astype(np.float64),
                c_uvs[i0].astype(np.float64), c_uvs[i1].astype(np.float64), c_uvs[i2].astype(np.float64),
                c_size, n_tri,
            )
            gt = grad_world - np.dot(grad_world, n_tri) * n_tri
            exp = (n_tri - gt) / np.linalg.norm(n_tri - gt)
            self.assertLess(float(np.linalg.norm(decoded - exp)), 0.02)
            e2e_checked += 1
        self.assertGreater(e2e_checked, 200)

    def test_paint_height_validation_gutter_blocks_and_export(self):
        # 1. Pass-2 and gutter texels copy their exact pass-1 source normal; unmatched slivers stay flat.
        size = 16
        positions = np.array([[0, 0, 0], [6, 0, 0], [6, 6, 0], [0, 6, 0]], dtype=np.float32)
        normals = np.repeat(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), 4, axis=0)
        uvs = np.array([[4.0, 4.0], [10.0, 4.0], [10.0, 10.0], [4.0, 10.0]], dtype=np.float32)
        faces = np.array([[0, 1, 2], [0, 2, 3]], dtype=np.uint32)
        pass1_texels, pass1_tris, pass1_wb, pass1_wc, pass1_h = [], [], [], [], []
        for y in range(4, 10):
            for x in range(4, 10):
                u = (x + 0.5 - 4.0) / 6.0
                v = (y + 0.5 - 4.0) / 6.0
                pass1_texels.append(y * size + x)
                if u >= v:
                    pass1_tris.append(0)
                    pass1_wb.append(u - v)
                    pass1_wc.append(v)
                else:
                    pass1_tris.append(1)
                    pass1_wb.append(u)
                    pass1_wc.append(v - u)
                pass1_h.append(0.12 * (x - 4) ** 2 - 0.09 * (y - 4) ** 2 + 0.07 * (x - 4) * (y - 4))
        solid_count = len(pass1_texels)
        # Gutter texel (3, 4) clamps onto (4, 4) -> (dx=0, dy=0) hit; gutter texel (10, 4) clamps to x=10.0 -> (-1, 0) hit;
        # isolated sliver at (0, 0) uses a second UV vertex pair far from pass-1 -> stays flat (128, 128, 255).
        positions_ext = np.vstack([positions, [[0, 0, 0], [1, 0, 0], [0, 1, 0]]]).astype(np.float32)
        normals_ext = np.vstack([normals, normals[:3]]).astype(np.float32)
        uvs_ext = np.vstack([uvs, [[0.1, 0.1], [0.2, 0.1], [0.1, 0.2]]]).astype(np.float32)
        faces_ext = np.vstack([faces, [[4, 5, 6]]]).astype(np.uint32)
        rest_texels = [4 * size + 3, 4 * size + 10, 0]
        rest_tris = [0, 0, 2]
        rest_wb = [0.0, 1.0, 0.1]
        rest_wc = [0.0, 0.0, 0.1]
        texels_all = np.array(pass1_texels + rest_texels, dtype=np.uint32)
        tris_all = np.array(pass1_tris + rest_tris, dtype=np.uint32)
        wb_all = np.array(pass1_wb + rest_wb, dtype=np.float32)
        wc_all = np.array(pass1_wc + rest_wc, dtype=np.float32)
        h_all = np.array(pass1_h + [99.0, -99.0, 5.0], dtype=np.float64)
        baked = sdk._bake_paint_normals(
            size, texels_all, solid_count, tris_all, wb_all, wc_all, faces_ext, positions_ext, normals_ext, uvs_ext, h_all
        )
        flat = np.array([128, 128, 255], dtype=np.uint8)
        self.assertFalse(np.array_equal(baked[4, 4], flat))
        self.assertFalse(np.array_equal(baked[4, 4], baked[4, 9]))
        np.testing.assert_array_equal(baked[4, 3], baked[4, 4])
        np.testing.assert_array_equal(baked[4, 10], baked[4, 9])
        np.testing.assert_array_equal(baked[0, 0], flat)
        np.testing.assert_array_equal(baked[15, 15], flat)

        # Overflow resilience under strict NumPy errstate:
        # (a) huge finite slopes (1.5e308, 1.5e308) normalize to a valid unit vector (never (128, 128, 128));
        # (b) overflowing height differences (1e308 - (-1e308)) cleanly restore flat (128, 128, 255).
        h_huge = np.zeros(len(texels_all), dtype=np.float64)
        for idx, tid in enumerate(pass1_texels):
            x_i, y_i = tid % size, tid // size
            if x_i == 6 and y_i == 6:
                h_huge[idx] = 0.0
            elif x_i == 7 and y_i == 6:
                h_huge[idx] = 1.5e308
            elif x_i == 5 and y_i == 6:
                h_huge[idx] = -1.5e308
            elif x_i == 6 and y_i == 7:
                h_huge[idx] = 1.5e308
            elif x_i == 6 and y_i == 5:
                h_huge[idx] = -1.5e308
        h_over = np.zeros(len(texels_all), dtype=np.float64)
        for idx, tid in enumerate(pass1_texels):
            x_i, y_i = tid % size, tid // size
            if x_i == 7 and y_i == 6:
                h_over[idx] = 1.0e308
            elif x_i == 5 and y_i == 6:
                h_over[idx] = -1.0e308
        with np.errstate(all="raise"):
            baked_huge = sdk._bake_paint_normals(
                size, texels_all, solid_count, tris_all, wb_all, wc_all, faces_ext, positions_ext, normals_ext, uvs_ext, h_huge
            )
            baked_over = sdk._bake_paint_normals(
                size, texels_all, solid_count, tris_all, wb_all, wc_all, faces_ext, positions_ext, normals_ext, uvs_ext, h_over
            )
        # (6, 6) has h_r - h_l = inf (1.5e308 - (-1.5e308) overflows) -> restores flat (128, 128, 255).
        np.testing.assert_array_equal(baked_huge[6, 6], flat)
        # Test finite dh_dx = 1.5e308, dh_dy = 1.5e308 (one-sided at corner (4, 4)): valid unit normal, never (128, 128, 128).
        h_corner = np.zeros(len(texels_all), dtype=np.float64)
        for idx, tid in enumerate(pass1_texels):
            x_i, y_i = tid % size, tid // size
            if (x_i, y_i) in ((5, 4), (4, 5)):
                h_corner[idx] = 1.5e308
        with np.errstate(all="raise"):
            baked_corner = sdk._bake_paint_normals(
                size, texels_all, solid_count, tris_all, wb_all, wc_all, faces_ext, positions_ext, normals_ext, uvs_ext, h_corner
            )
        np.testing.assert_array_equal(baked_corner[4, 4], np.array([37, 218, 128], dtype=np.uint8))
        np.testing.assert_array_equal(baked_over[6, 6], flat)

        # 2. End-to-end unclamped heights, constant flat height, omitted height, _plain_dict, shadow invariance, render, GLB.
        m = sdk.Model("HeightPaint")
        coat = m.material("coat", "#808080", metallic=0.1, roughness=0.5)
        stone = m.material("stone")
        m.box("Box", (0, 50, 0), (100, 100, 100), coat)
        m.box("Roof", (0, 115, 0), (160, 20, 160), stone)

        m.paint("coat", lambda s: {"color": np.full((len(s), 3), 0.7), "height": -25.0 + 0.3 * s.pos[:, 0]}, size=128, shadow=0.8)
        m._paint(bin_path=BINARY)
        spec_shaded = m._materials[0]["paint"]
        self.assertIn("normal_png", spec_shaded)
        self.assertNotIn("normal_png", m._plain_dict()["materials"][0]["paint"])
        n_ct, n_rgb = self.decode_png(base64.b64decode(spec_shaded["normal_png"]))
        self.assertEqual(n_ct, 2)
        self.assertEqual(n_rgb.shape, (128, 128, 3))
        self.assertTrue(np.any(n_rgb != flat))

        # Offset-invariant and shadow-invariant (heights outside [0, 1] are not clipped).
        m.paint("coat", lambda s: {"color": np.full((len(s), 3), 0.7), "height": 0.3 * s.pos[:, 0]}, size=128, shadow=0.0)
        m._paint(bin_path=BINARY)
        self.assertEqual(m._materials[0]["paint"]["normal_png"], spec_shaded["normal_png"])

        with tempfile.TemporaryDirectory() as tmp:
            png_path = Path(tmp) / "height_paint.png"
            m.render(png_path, size=64, bin_path=BINARY)
            self.assertTrue(png_path.exists() and png_path.stat().st_size > 100)
            glb_path = Path(tmp) / "height_paint.glb"
            res = m.export(glb_path, bin_path=BINARY)
            self.assertTrue(res["verified"] and res["round_trip_ok"])
            glb = glb_path.read_bytes()
            self.assertEqual(glb[:4], b"glTF")
            json_len = int.from_bytes(glb[12:16], "little")
            gltf = json.loads(glb[20:20 + json_len].decode("utf-8"))
            bin_off = 20 + json_len
            bin_len = int.from_bytes(glb[bin_off:bin_off + 4], "little")
            bin_buf = glb[bin_off + 8:bin_off + 8 + bin_len]
            gltf_mat = next(mat for mat in gltf["materials"] if mat["name"] == "coat")
            self.assertIn("normalTexture", gltf_mat)
            nt_idx = gltf_mat["normalTexture"]["index"]
            bv = gltf["bufferViews"][gltf["images"][gltf["textures"][nt_idx]["source"]]["bufferView"]]
            img_bytes = bin_buf[bv.get("byteOffset", 0):bv.get("byteOffset", 0) + bv["byteLength"]]
            glb_ct, glb_n_rgb = self.decode_png(img_bytes)
            self.assertEqual(glb_ct, 2)
            np.testing.assert_array_equal(glb_n_rgb, n_rgb)

        # Constant height produces flat (128, 128, 255) everywhere.
        m.paint("coat", lambda s: {"color": np.full((len(s), 3), 0.5), "height": np.full(len(s), -42.5)}, size=64, shadow=0)
        m._paint(bin_path=BINARY)
        _, flat_rgb = self.decode_png(base64.b64decode(m._materials[0]["paint"]["normal_png"]))
        self.assertTrue(np.all(flat_rgb == flat))

        # Omitted height produces no normal_png.
        for fn in (
            lambda s: np.full((len(s), 3), 0.5),
            lambda s: {"color": np.full((len(s), 3), 0.5), "roughness": np.full(len(s), 0.4)},
        ):
            m.paint("coat", fn, size=64, shadow=0)
            m._paint(bin_path=BINARY)
            self.assertNotIn("normal_png", m._materials[0]["paint"])

        # 3. Validation errors for height and unknown key "normal".
        bad_cases = [
            ("unknown normal", lambda s: {"color": np.ones((len(s), 3)), "normal": np.ones((len(s), 3))},
             r"'color'.*'roughness'.*'metallic'.*'height'"),
            ("height 2D", lambda s: {"color": np.ones((len(s), 3)), "height": np.ones((len(s), 1))}, "height"),
            ("height scalar", lambda s: {"color": np.ones((len(s), 3)), "height": 0.5}, "height"),
            ("height nan", lambda s: {"color": np.ones((len(s), 3)), "height": np.full(len(s), np.nan)}, "height"),
            ("height inf", lambda s: {"color": np.ones((len(s), 3)), "height": np.full(len(s), np.inf)}, "height"),
            ("height -inf", lambda s: {"color": np.ones((len(s), 3)), "height": np.full(len(s), -np.inf)}, "height"),
            ("height complex", lambda s: {"color": np.ones((len(s), 3)), "height": np.full(len(s), 0.2 + 1j)}, "real numeric"),
            ("height strings", lambda s: {"color": np.ones((len(s), 3)), "height": np.full(len(s), "1.0")}, "real numeric"),
        ]
        for label, fn, pattern in bad_cases:
            with self.subTest(label):
                m.paint("coat", fn, size=64, shadow=0)
                with self.assertRaisesRegex(ValueError, pattern):
                    m._paint(bin_path=BINARY)

        # 4. Block-parallel probe consistency with height (pointwise stays parallel; global falls back in "m" units).
        def pointwise_height(s):
            return {"color": np.full((len(s), 3), 0.5), "height": 0.002 * np.sin(s.pos[:, 0] * 60.0)}

        def global_height(s):
            y = s.pos[:, 1]
            span = max(float(y.max() - y.min()), 1e-9)
            return {"color": np.full((len(s), 3), 0.5), "height": 0.005 * (y - y.min()) / span}

        for fn, whole_calls in ((pointwise_height, 0), (global_height, 1)):
            n_pics = []
            for block in (1 << 12, 1 << 30):
                calls = []
                mb = sdk.Model("HeightBlocks", units="m")
                mb.sphere("Ball", (0, 0.06, 0), 0.06, mb.material("coat"))
                mb.paint("coat", lambda s, f=fn: calls.append(len(s)) or f(s), size=256, shadow=0)
                with patch.object(sdk, "_PAINT_BLOCK", block):
                    mb._paint(bin_path=BINARY)
                n_pics.append(mb._materials[0]["paint"]["normal_png"])
                if block == 1 << 12:
                    self.assertEqual(sum(n > block for n in calls), whole_calls)
            self.assertEqual(*n_pics)

        # Huge finite constant height (1.5e308) must not overflow the block probe or retry the full atlas.
        huge_calls = []
        mh = sdk.Model("HugeConstHeight", units="mm")
        mh.box("Cube", (0, 0, 0), (100, 100, 100), mh.material("coat"))
        mh.paint(
            "coat",
            lambda s: huge_calls.append(len(s)) or {"color": np.full((len(s), 3), 0.5), "height": np.full(len(s), 1.5e308)},
            size=512,
            shadow=0,
        )
        with np.errstate(all="raise"):
            mh._paint(bin_path=BINARY)
        self.assertEqual(sum(n > sdk._PAINT_BLOCK for n in huge_calls), 0)
        _, huge_rgb = self.decode_png(base64.b64decode(mh._materials[0]["paint"]["normal_png"]))
        self.assertTrue(np.all(huge_rgb == flat))

    def test_paint_rays_default_override_and_zero_ray_shade_guard(self):
        m = sdk.Model("ShadeGuard")
        coat = m.material("coat", "#808080")
        stone = m.material("stone")
        m.box("Box", (0, 50, 0), (100, 100, 100), coat)
        m.box("Roof", (0, 115, 0), (160, 20, 160), stone)

        for bad_rays in (-1, True, -0.5, 0.9, "16", 4097):
            with self.subTest(bad_rays=bad_rays):
                with self.assertRaisesRegex(ValueError, "rays"):
                    m.paint("coat", lambda s: np.ones((len(s), 3)), rays=bad_rays)
        for bad_shadow in (-0.1, 1.01, 2.0):
            with self.subTest(bad_shadow=bad_shadow):
                with self.assertRaisesRegex(ValueError, "shadow"):
                    m.paint("coat", lambda s: np.ones((len(s), 3)), shadow=bad_shadow)
        # Upper boundary shadow=1.0 and numpy integer rays succeed cleanly.
        m.paint("coat", lambda s: np.ones((len(s), 3)), size=64, shadow=1.0, rays=np.int64(16))
        m._paint(bin_path=BINARY)
        _, rgb_full_shadow = self.decode_png(base64.b64decode(m._materials[0]["paint"]["png"]))
        self.assertGreaterEqual(int(rgb_full_shadow.min()), 0)
        self.assertLessEqual(int(rgb_full_shadow.max()), 255)

        real_run = sdk._run_cli_json
        cmds = []

        def spy_run(cmd, failed_ok=False):
            cmds.append(list(cmd))
            return real_run(cmd, failed_ok=failed_ok)

        def last_shade_rays():
            idx = cmds[-1].index("--shade")
            self.assertEqual(cmds[-1][idx + 1], "coat")
            return cmds[-1][idx + 2]

        with patch.object(sdk, "_run_cli_json", side_effect=spy_run):
            # (a) shadow=0 with default rays=None passes 0 rays and guards s.shade (including in block mode).
            m.paint("coat", lambda s: np.repeat(s.shade[:, None], 3, axis=1), size=128, shadow=0)
            with patch.object(sdk, "_PAINT_BLOCK", 1 << 10):
                with self.assertRaisesRegex(ValueError, "rays=64"):
                    m._paint(bin_path=BINARY)
            self.assertEqual(last_shade_rays(), "0")

            # shadow=0.5 with explicit rays=0 passes 0 rays, does not darken RGB, and guards s.shade.
            m.paint("coat", lambda s: np.full((len(s), 3), (0.8, 0.4, 0.2)), size=64, shadow=0.5, rays=0)
            m._paint(bin_path=BINARY)
            self.assertEqual(last_shade_rays(), "0")
            _, rgb_zero = self.decode_png(base64.b64decode(m._materials[0]["paint"]["png"]))
            self.assertTrue(np.all(rgb_zero == np.array([204, 102, 51], dtype=np.uint8)))
            m.paint("coat", lambda s: np.repeat(s.shade[:, None], 3, axis=1), size=64, shadow=0.5, rays=0)
            with self.assertRaisesRegex(ValueError, "rays=64"):
                m._paint(bin_path=BINARY)

            # (b) shadow=0 with explicit rays=16 passes 16 rays, exposes non-zero s.shade, and leaves RGB undarkened.
            shade_max = [0.0]

            def read_shade_exact_rgb(s):
                shade_max[0] = max(shade_max[0], float(s.shade.max()))
                return np.full((len(s), 3), (0.8, 0.4, 0.2))

            m.paint("coat", read_shade_exact_rgb, size=128, shadow=0, rays=16)
            m._paint(bin_path=BINARY)
            self.assertEqual(last_shade_rays(), "16")
            self.assertGreater(shade_max[0], 0.2)
            _, rgb_unshaded = self.decode_png(base64.b64decode(m._materials[0]["paint"]["png"]))
            self.assertTrue(np.all(rgb_unshaded == np.array([204, 102, 51], dtype=np.uint8)))

            # (c) shadow=0.5 with default rays=None passes 64 rays, computes s.shade, and darkens RGB.
            shade_max_default = [0.0]

            def read_shade_default(s):
                shade_max_default[0] = max(shade_max_default[0], float(s.shade.max()))
                return np.full((len(s), 3), (0.8, 0.4, 0.2))

            m.paint("coat", read_shade_default, size=128, shadow=0.5)
            m._paint(bin_path=BINARY)
            self.assertEqual(last_shade_rays(), "64")
            self.assertGreater(shade_max_default[0], 0.2)
            _, rgb_shaded = self.decode_png(base64.b64decode(m._materials[0]["paint"]["png"]))
            self.assertGreater(int(rgb_shaded[:, :, 0].max()) - int(rgb_shaded[:, :, 0].min()), 20)
            self.assertLess(int(rgb_shaded[:, :, 0].min()), 160)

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


class GauntletFixTests(unittest.TestCase):
    def test_plant_and_ik_schema_options(self):
        m = sdk.Model("PlantIk")
        steel = m.material("steel")
        root = m.joint("Root", (0, 500, 0), kind="free")
        hip = root.joint("Hip.L", (80, 0, 0), limits_deg=(-90, 90))
        knee = hip.joint("Knee.L", (0, -200, 0), limits_deg=(0, 120))
        ankle = knee.joint("Ankle.L", (0, -200, 0), limits_deg=(-45, 45))
        ankle.box("Foot.L", (0, -50, 0), (80, 100, 140), steel).socket("ground", (0, -50, 0))
        root.group("Hand.R", (-100, 100, 50)).socket("grip")
        m.rig(root="Root")
        clip = m.clip("step", duration=1.0, fps=30, loop=False)
        clip.key(0.0, {"Hip.L": -10, "Knee.L": 20}).key(1.0, {"Hip.L": 0, "Knee.L": 0})
        clip.plant("Foot.L", window=(0.0, 0.5), ik_tip="Ankle.L",
                   pole=(0, 0, 1), lock_yaw=False, ramp_frames=3.0)
        clip.ik("Ankle.L", [
            {"t": 0.0, "target_node": "Hand.R/grip", "rot_deg": (0, 0, 0), "pole": (0, 0, 1)},
            (0.5, (80, 100, 20), (0, 0, 0), (0, 0, 1)),
        ], windows=[(0.0, 0.5)], ramp_s=0.05)
        doc = json.loads(m.to_json())
        contact = doc["clips"][0]["contacts"][0]
        self.assertEqual(contact["pole"], {"x": 0.0, "y": 0.0, "z": 1.0})
        self.assertIs(contact["lock_yaw"], False)
        self.assertEqual(contact["ramp_frames"], 3.0)
        ik_spec = doc["clips"][0]["ik"][0]
        self.assertEqual(ik_spec["windows"], [{"from": 0.0, "to": 0.5}])
        self.assertEqual(ik_spec["ramp_s"], 0.05)
        self.assertEqual(ik_spec["targets"][0]["target_node"], "Hand.R/grip")
        self.assertNotIn("pos", ik_spec["targets"][0])
        self.assertEqual(ik_spec["targets"][0]["pole"], {"x": 0.0, "y": 0.0, "z": 1.0})
        # Phase 0 document.blood accepts the full updated ContactSpec / IkSpec schema.
        res = m.validate(bin_path=BINARY)
        self.assertTrue(res["ok"], res)

    def test_lathe_polygon_and_validation(self):
        m = sdk.Model("Lathe")
        mat = m.material("clay")
        closed_poly = sdk.polygon([(10, 0), (20, 10), (15, 30)], closed=True)
        n1 = m.lathe("VaseClosed", (0, 0, 0), closed_poly, mat)
        g1 = n1._data["geometry"]
        self.assertFalse(g1["cap_ends"])
        self.assertEqual(g1["points"][0], g1["points"][-1])
        self.assertEqual(len(g1["points"]), 4)

        n2 = m.lathe("VaseCap", (50, 0, 0), closed_poly, mat, cap_ends=True)
        self.assertTrue(n2._data["geometry"]["cap_ends"])

        open_poly = sdk.polygon([(10, 0), (20, 10), (15, 30)], closed=False)
        n3 = m.lathe("VaseOpen", (100, 0, 0), open_poly, mat)
        self.assertTrue(n3._data["geometry"]["cap_ends"])
        self.assertEqual(len(n3._data["geometry"]["points"]), 3)

        self.assertTrue(m.validate(bin_path=BINARY)["ok"])
        with self.assertRaises(ValueError):
            m.lathe("BadProf", (0, 0, 0), sdk.circle(10), mat)
        with self.assertRaises(ValueError):
            m.lathe("NegR", (0, 0, 0), [(-5, 0), (10, 20)], mat)
        with self.assertRaises(ValueError):
            m.lathe("NegPoly", (0, 0, 0), sdk.polygon([(-1, 0), (10, 10), (5, 20)]), mat)

    def test_audit_defaults_and_pair_expansion(self):
        m = sdk.Model("Audit")
        mat = m.material("steel")
        a1 = m.box("Arm.L", (0, 50, 0), (20, 100, 20), mat)
        a2 = m.box("Arm.R", (50, 50, 0), (20, 100, 20), mat)
        t1 = m.box("Torso", (25, 50, 0), (30, 100, 30), mat)
        self.assertIsNone(m.to_dict()["audit"]["max_penetration"])
        m.audit_config(require_floor_contact=False, expected_components=3)
        self.assertIs(m.to_dict()["audit"]["require_floor_contact"], False)
        self.assertEqual(m.to_dict()["audit"]["expected_components"], 3)
        m.allow_hidden(a1).allow_hidden("Arm.R")
        self.assertEqual(m.to_dict()["audit"]["allow_hidden"], ["Arm.L", "Arm.R"])
        m.allow_intersection([a1, a2], [t1, "Torso"], 2.5)
        m.allow_intersection("Arm.*", "Torso*", 3.0)
        m.expect_contact(a1, t1, 1.0, clip="walk", windows=[(0.0, 0.4)])
        m.expect_clearance(a2, t1, 5.0, clip="walk", windows=[(0.5, 0.9)])
        pairs = m.to_dict()["audit"]["pair_expectations"]
        self.assertEqual(len(pairs), 7)
        self.assertEqual((pairs[4]["a"], pairs[4]["b"]), ("Arm.*", "Torso*"))
        self.assertEqual(pairs[5]["clip"], "walk")
        self.assertEqual(pairs[5]["windows"], [{"from": 0.0, "to": 0.4}])
        self.assertEqual(pairs[6]["kind"], "clearance")
        m.sweep_config(mode="clips")
        self.assertEqual(m.to_dict()["audit"]["sweep"]["mode"], "clips")
        self.assertIsNone(m.to_dict()["audit"]["sweep"]["max_delta_penetration_mm"])
        with self.assertRaises(ValueError):
            m.sweep_config(mode="invalid")

    def test_joint_drivers_and_material_opacity(self):
        m = sdk.Model("Drive")
        glass = m.material("glass", "#88CCFF", opacity=0.35, alpha_mode="blend", alpha_cutoff=0.4)
        root = m.joint("Root", kind="fixed")
        j1 = root.joint("Finger1.L", (0, 100, 0), limits_deg=(0, 90))
        j2 = j1.joint("Finger2.L", (0, 30, 0), limits_deg=(0, 90))
        j3 = j2.joint("Finger3.L", (0, 30, 0), limits_deg=(0, 90))
        j4 = j3.joint("Finger4.L", (0, 30, 0), limits_deg=(0, 90))
        j4.box("Tip", (0, 15, 0), (10, 30, 10), glass)
        m.rig(root="Root")
        m.drive(j2, j1, 0.8, offset=2.0)
        m.drive("Finger3.L", {"Finger1.L": 0.5, "Finger2.L": 0.5})
        m.drive("Finger4.L", [("Finger1.L", 0.25)])
        drivers = m.to_dict()["rig"]["drivers"]
        self.assertEqual(len(drivers), 3)
        self.assertEqual(drivers[0], {"joint": "Finger2.L", "terms": [{"source": "Finger1.L", "ratio": 0.8}], "offset": 2.0})
        self.assertEqual(len(drivers[1]["terms"]), 2)
        mat_dict = m.to_dict()["materials"][0]
        self.assertEqual((mat_dict["opacity"], mat_dict["alpha_mode"], mat_dict["alpha_cutoff"]), (0.35, "blend", 0.4))
        res = m.validate(bin_path=BINARY)
        self.assertTrue(res["ok"], res)
        # Duplicate driver on same follower must be rejected by native validation.
        m.drive("Finger4.L", [("Finger2.L", 0.25)])
        self.assertFalse(m.validate(bin_path=BINARY)["ok"])
        with self.assertRaises(ValueError):
            m.material("bad_op", opacity=1.5)
        with self.assertRaises(ValueError):
            m.material("bad_mode", alpha_mode="translucent")
        with self.assertRaises(ValueError):
            m.material("bad_cut", alpha_cutoff=-0.1)

    def test_fit_limits_safety_and_lock_unused(self):
        m = sdk.Model("FitSafety")
        root = m.joint("Root", (0, 400, 0), kind="fixed")
        knee = root.joint("Knee", (0, -100, 0), limits_deg=(0, 41))
        ankle = knee.joint("Ankle", (0, -100, 0), limits_deg=(-30, 30))
        idle_j = root.joint("Antenna", (0, 50, 0), limits_deg=(-25, 25))
        m.rig(root="Root")
        clip = m.clip("bend", duration=1.0, fps=30)
        clip.key(0.0, {"Knee": 0, "Ankle": 0}).key(0.5, {"Knee": 40, "Ankle": -10}).key(1.0, {"Knee": 0, "Ankle": 0})
        # Default margin_deg=0.0 tightens exactly to [0, 40] and [-10, 0]; Antenna stays [-25, 25].
        m.fit_limits(bin_path=BINARY)
        self.assertEqual((knee._data["joint"]["min_deg"], knee._data["joint"]["max_deg"]), (0.0, 40.0))
        self.assertEqual((ankle._data["joint"]["min_deg"], ankle._data["joint"]["max_deg"]), (-10.0, 0.0))
        self.assertEqual((idle_j._data["joint"]["min_deg"], idle_j._data["joint"]["max_deg"]), (-25.0, 25.0))
        # Reset knee hard limit to (0, 41) and fit with margin_deg=5: must NOT widen past 41 or push 0 below 0!
        knee._data["joint"]["min_deg"], knee._data["joint"]["max_deg"] = 0.0, 41.0
        m.fit_limits(margin_deg=5.0, joints=["Knee"], bin_path=BINARY)
        self.assertEqual((knee._data["joint"]["min_deg"], knee._data["joint"]["max_deg"]), (0.0, 41.0))
        # lock_unused=True locks Antenna to (0, 0).
        m.fit_limits(lock_unused=True, bin_path=BINARY)
        self.assertEqual((idle_j._data["joint"]["min_deg"], idle_j._data["joint"]["max_deg"]), (0.0, 0.0))
        # Respect joints filter even when widen=True (pose_limits violation on Knee must NOT mutate Ankle).
        knee._data["joint"]["max_deg"] = 10.0
        ankle._data["joint"]["min_deg"], ankle._data["joint"]["max_deg"] = -30.0, 30.0
        m.fit_limits(margin_deg=2.0, joints=["Knee"], bin_path=BINARY)
        self.assertGreaterEqual(knee._data["joint"]["max_deg"], 40.0)
        self.assertEqual((ankle._data["joint"]["min_deg"], ankle._data["joint"]["max_deg"]), (-30.0, 30.0))

    def test_fail_fast_validation_and_compact_json(self):
        m = sdk.Model("Valid")
        mat = m.material("steel")
        with self.assertRaises(ValueError):
            sdk._vec2((float("nan"), 0.0))
        with self.assertRaises(ValueError):
            sdk._vec3((0.0, float("inf"), 0.0))
        with self.assertRaisesRegex(ValueError, r"BadMesh.*vertex 1"):
            m.mesh("BadMesh", [(0, 0, 0), (1, float("nan"), 0), (0, 1, 0)], [[0, 1, 2]], mat)
        with self.assertRaises(ValueError):
            m.tube("T", [(0, 0, 0), (0, 10, 0)], 2, mat, cap="bevel")
        with self.assertRaises(ValueError):
            m.tube("T2", [(0, 0, 0), (0, 10, 0)], 2, mat, scales=[1.0])
        with self.assertRaises(ValueError):
            m.tube("T3", [(0, 0, 0), (0, 10, 0)], 2, mat, scales=[1.0, -0.5])
        with self.assertRaises(ValueError):
            m.cyl("C", (0, 0, 0), 5, 10, mat, axis="w")
        with self.assertRaises(ValueError):
            m.extrude("E", (0, 0, 0), sdk.circle(5), 10, mat, depth_segs=0)
        n = m.box("B", (0, 0, 0), (10, 10, 10), mat)
        with self.assertRaises(ValueError):
            n.mirror(axis="q")
        with self.assertRaises(ValueError):
            n.bend(axis="y", bend_axis="y", angle_deg=30)
        with self.assertRaises(ValueError):
            m.box("UnknownMat", (0, 0, 0), (10, 10, 10), "missing_mat")
        with self.assertRaises(ValueError):
            m.prototype("BadProto", {"kind": "prism"})
        with self.assertRaises(ValueError):
            m.instance("BadInst", "no_such_proto")
        m.prototype("GoodProto", {"kind": "box", "size": {"x": 10, "y": 10, "z": 10}}, material=mat)
        m.instance("GoodInst", "GoodProto")
        with self.assertRaises(ValueError):
            m.pose("bad", {"J": {"scale": 2.0}})
        with self.assertRaises(ValueError):
            n.skin(["Root"], max_influences=0)
        with self.assertRaises(ValueError):
            n.skin(["Root"], max_influences=5)
        n.skin_transfer(["B"], rigid=True)
        self.assertTrue(n._data["skin"]["rigid"])
        e = m.extrude("Ext", (0, 0, 0), sdk.circle(5), 10, mat, depth_segs=4)
        self.assertEqual(e._data["geometry"]["depth_segs"], 4)
        # Compact JSON by default on save() and to_json(), plus allow_nan=False.
        with tempfile.TemporaryDirectory() as tmp:
            p = m.save(Path(tmp) / "compact.json")
            raw = p.read_text(encoding="utf-8")
            self.assertNotIn("\n", raw)
            p2 = m.save(Path(tmp) / "pretty.json", indent=2)
            self.assertIn("\n", p2.read_text(encoding="utf-8"))
        m._nodes[0]["pos"]["x"] = float("nan")
        with self.assertRaises(ValueError):
            m.to_json()

    def test_new_cli_flags_and_paint_sweep_colors(self):
        m = sdk.Model("Flags")
        mat = m.material("coat")
        m.box("Box", (0, 50, 0), (100, 100, 100), mat)
        m.box("Ignore", (0, 150, 0), (20, 20, 20), mat)
        captured = []

        def fake_cli(cmd, failed_ok=False):
            captured.append((cmd, failed_ok))
            if cmd[1] == "sweep":
                out_dir = Path(cmd[cmd.index("--out-dir") + 1])
                (out_dir / "sweep.json").write_text('{"passed":true}')
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp, patch.object(sdk, "_run_cli_json", side_effect=fake_cli):
            m.weights("Box", source_vertex=3, bin_path=BINARY)
            self.assertIn("--source-vertex", captured[-1][0])
            self.assertEqual(captured[-1][0][captured[-1][0].index("--source-vertex") + 1], "3")
            with self.assertRaises(ValueError):
                m.weights("Box", vertex=0, source_vertex=0, bin_path=BINARY)

            m.filmstrip(Path(tmp) / "f.png", clip="walk", azimuth=45, elevation=20,
                        times=[0.1, 0.5, 0.9], t_start=0.0, t_end=1.0,
                        backdrop_color="#202428", exposure=1.2, sun_azimuth=30, sun_elevation=60,
                        bin_path=BINARY)
            f_cmd = captured[-1][0]
            for flag, val in [("--azimuth", "45.0"), ("--elevation", "20.0"), ("--times", "0.1,0.5,0.9"),
                              ("--from", "0.0"), ("--to", "1.0"), ("--backdrop", "#202428"),
                              ("--exposure", "1.2"), ("--sun-azimuth", "30.0"), ("--sun-elevation", "60.0")]:
                self.assertEqual(f_cmd[f_cmd.index(flag) + 1], val)
            self.assertNotIn("--frames", f_cmd)

            m.render(Path(tmp) / "r.png", backdrop_color=(0.0, 0.5, 1.0), exposure=0.9,
                     sun_azimuth=15, sun_elevation=45, bin_path=BINARY)
            r_cmd = captured[-1][0]
            self.assertEqual(r_cmd[r_cmd.index("--backdrop") + 1], "#0080FF")

            m.frames(Path(tmp) / "seq", "walk", exposure=1.1, sun_azimuth=10, sun_elevation=50, bin_path=BINARY)
            seq_cmd = captured[-1][0]
            self.assertEqual(seq_cmd[seq_cmd.index("--exposure") + 1], "1.1")

            m.sweep(Path(tmp) / "sw", clips_only=True, bin_path=BINARY)
            self.assertIn("--clips-only", captured[-1][0])

            m.build(Path(tmp) / "b1", views=[], sheet=False, sweep="clips",
                    backdrop_color="#112233", bin_path=BINARY)
            self.assertIn("--sweep-clips", captured[-1][0])
            self.assertNotIn("--sweep", captured[-1][0])
            self.assertNotIn("\n", (Path(tmp) / "b1" / "model.json").read_text(encoding="utf-8"))

            m.build(Path(tmp) / "b2", views=[], sheet=False, sweep="full", bin_path=BINARY)
            self.assertIn("--sweep", captured[-1][0])
            with self.assertRaises(ValueError):
                m.build(Path(tmp) / "b3", sweep="bogus", bin_path=BINARY)

            # Paint shadow_exclude / shadow_self_only + sweep passes colors=True when painters exist.
            m.paint("coat", lambda s: [[1, 1, 1]], shadow_exclude=["Ignore"], shadow_self_only=True)
            plain_paint = m._plain_dict()["materials"][0]["paint"]
            self.assertEqual(plain_paint["shadow_exclude"], ["Ignore"])
            self.assertIs(plain_paint["shadow_self_only"], True)
            with patch.object(m, "_paint") as mock_paint:
                m.sweep(Path(tmp) / "sw2", render_worst=False, bin_path=BINARY)
                mock_paint.assert_called_once()


@unittest.skipUnless(np, "run with: uv run --with numpy")
class NumpyGauntletTests(unittest.TestCase):
    def test_plate_discontinuity_perf_gaps_and_transform(self):
        m = sdk.Model("Step")
        mat = m.material("a")
        step_fn = lambda p: p[:, 2] - np.where(p[:, 0] > 0.0, 15.0, 0.0)
        t0 = time.perf_counter()
        node = m.plate("Step", step_fn, sdk.rrect(100, 60, 10), -2, 3, mat,
                       at=(10, 20, 30), rot_deg=(0, 15, 0), scale=(1, 1, 1))
        dt = time.perf_counter() - t0
        g = node._data["geometry"]
        self.assertLess(len(g["positions"]), 1500)
        self.assertLess(dt, 0.25)
        self.assertEqual(node._data["pos"], {"x": 10.0, "y": 20.0, "z": 30.0})
        self.assertEqual(node._data["rot_deg"], {"x": 0.0, "y": 15.0, "z": 0.0})

        sphere = lambda p: np.linalg.norm(p, axis=1) - 30.0
        gap_node = m.plate("Gap", sphere, sdk.rrect(80, 40, 8), -2, 2, mat, allow_gaps=True)
        g_gap = gap_node._data["geometry"]
        self.assertGreater(len(g_gap["faces"]), 0)
        pts = np.array([[p[k] for k in "xyz"] for p in g_gap["positions"]])
        self.assertTrue(np.all(np.isfinite(pts)))
        self.assertTrue(m.validate(bin_path=BINARY)["ok"])

    def test_hose_two_segment_bow_and_guards(self):
        m = sdk.Model("Hose2")
        mat = m.material("rubber")
        root = m.joint("Root", kind="fixed")
        top = root.joint("Top", (0, 200, 0), kind="fixed")
        bot = root.joint("Bot", (0, 0, 0), kind="fixed")
        hose = m.hose("Line", "Top", "Bot", 8.0, mat,
                      start_tangent=(0, -1, 0), end_tangent=(0, -1, 0),
                      slack=0.15, helpers=20, bow=(0, 0, -1))
        skin = hose._data["skin"]
        self.assertEqual(skin["hose_driver"]["bow"], {"x": 0.0, "y": 0.0, "z": -1.0})
        # Midpoint should bow toward -Z (the requested bow direction).
        path = np.array([[p[k] for k in "xyz"] for p in hose._data["geometry"]["path"]])
        self.assertLess(path[len(path) // 2, 2], -10.0)
        # Guard rigid_start_len / rigid_end_len when helpers=20 so first helper is not swallowed.
        total_len = float(np.sum(np.linalg.norm(np.diff(path, axis=0), axis=1)))
        self.assertLess(skin["rigid_start_len"], 8.0)
        self.assertLess(skin["rigid_start_len"], 0.55 * total_len / 21.0)
        self.assertEqual(skin["rigid_start_len"], skin["rigid_end_len"])
        self.assertTrue(m.validate(bin_path=BINARY)["ok"])
        # Guard gap == 0
        dup = root.joint("Dup", (0, 200, 0), kind="fixed")
        with self.assertRaisesRegex(ValueError, "coincide"):
            m.hose("Zero", "Top", "Dup", 4.0, mat, start_tangent=(0, -1, 0), end_tangent=(0, -1, 0))

    def test_perlin_value_noise_c2_and_range(self):
        rng = np.random.default_rng(42)
        pts = rng.uniform(-50, 50, size=(2000, 3))
        vals = sdk.value_noise(pts, size=7.0, seed=5)
        self.assertEqual(vals.shape, (2000,))
        self.assertGreaterEqual(float(vals.min()), 0.0)
        self.assertLessEqual(float(vals.max()), 1.0)
        self.assertAlmostEqual(float(vals.mean()), 0.5, delta=0.05)
        # Deterministic with same seed, distinct with different seed.
        np.testing.assert_array_equal(vals, sdk.value_noise(pts, size=7.0, seed=5))
        self.assertFalse(np.allclose(vals, sdk.value_noise(pts, size=7.0, seed=6)))
        # C2 continuity across integer cell boundary x = 1.0.
        eps = 1e-4
        line = np.array([[1.0 + k * eps, 0.37, -0.61] for k in (-2, -1, 0, 1, 2)])
        v = sdk.value_noise(line, size=1.0, seed=1)
        d2_left = (v[0] - 2 * v[1] + v[2]) / (eps * eps)
        d2_right = (v[2] - 2 * v[3] + v[4]) / (eps * eps)
        self.assertAlmostEqual(float(d2_left), float(d2_right), delta=0.1)


class EndToEndGauntletTests(unittest.TestCase):
    def test_fine_mesh_sphere_overlap_repro_finding_1(self):
        # Repro: two 60 mm diameter (r=30 mm) spheres overlapping by 27 mm with ~3.9 mm edges.
        m = sdk.Model("FineOverlap")
        mat = m.material("clay")
        root = m.joint("Root", (0, 0, 0), kind="fixed")
        ja = root.joint("JointA", (0, 30, 0), limits_deg=(-45, 45))
        jb = root.joint("JointB", (33, 30, 0), limits_deg=(-45, 45))
        ja.sphere("A", (0, 0, 0), 30, mat, lat_segs=24, lon_segs=48)
        jb.sphere("B", (0, 0, 0), 30, mat, lat_segs=24, lon_segs=48)
        m.rig(root="Root")
        m.audit_config(max_penetration=5.0)
        rep = m.audit(bin_path=BINARY)
        for key in ("pairs", "links", "components", "mesh_health"):
            self.assertIn(key, rep)
        self.assertFalse(rep["passed"])
        self.assertEqual(len(rep["pairs"]), 1)
        self.assertGreater(rep["pairs"][0]["penetration_depth_mm"], 25.0)

    def test_multiturn_loop_spin_and_probe_endpoint_findings_2_20(self):
        m = sdk.Model("Spin")
        mat = m.material("steel")
        root = m.joint("Root", (0, 100, 0), kind="fixed")
        hub = root.joint("Hub", (0, 0, 0), axis=(0, 0, 1), limits_deg=(-3600, 3600))
        hub.box("Blade", (50, 0, 0), (100, 10, 10), mat).socket("tip", (50, 0, 0))
        m.rig(root="Root")
        spin = m.clip("spin", duration=4.0, fps=30, loop=True, interp="linear")
        for i, deg in enumerate([0, 90, 180, 270, 360]):
            spin.key(float(i), {"Hub": deg})
        half = m.clip("half", duration=1.0, fps=30, loop=False, interp="linear")
        half.key(0.0, {"Hub": 0}).key(1.0, {"Hub": 90})
        res = m.validate(bin_path=BINARY)
        self.assertTrue(res["ok"], res)
        # At t=3.5 s, 315 deg around +Z puts +X blade tip at (+cos45, -sin45) -> x > 0, y < 0.1.
        p_spin = m.probe("spin", "Blade/tip", fps=4, bin_path=BINARY)
        at_35 = [s for s in p_spin["frames"] if abs(s["time"] - 3.5) < 1e-3]
        self.assertTrue(at_35)
        pos = at_35[0]["actual_m"]
        self.assertGreater(pos["x"], 0.05)
        self.assertLess(pos["y"], 0.05)
        # Non-looping probe must include final t=1.0 s and accept bare joint/node name.
        p_half = m.probe("half", "Blade", fps=10, bin_path=BINARY)
        self.assertAlmostEqual(p_half["frames"][-1]["time"], 1.0, places=4)

    def test_gear_driver_oscillate_and_clips_only_sweep_findings_10_14_20(self):
        m = sdk.Model("Gears")
        mat = m.material("steel")
        root = m.joint("Root", (0, 50, 0), kind="fixed")
        root.box("Base", (0, -40, 0), (200, 20, 60), mat)
        g1 = root.joint("GearA", (-30, 10, 0), axis=(0, 0, 1), limits_deg=(-360, 360))
        g1.cyl("WheelA", (0, 0, 0), 20, 10, mat, axis="z")
        g2 = root.joint("GearB", (30, 10, 0), axis=(0, 0, 1), limits_deg=(-1080, 1080))
        g2.cyl("WheelB", (0, 0, 0), 20, 10, mat, axis="z")
        m.rig(root="Root")
        m.drive(g2, g1, 3.0)
        c = m.clip("turn", duration=2.0, fps=30, loop=True)
        c.oscillate("GearA", 30.0, cycles=1.0)
        c.oscillate("GearA", 15.0, cycles=1.0)
        res = m.validate(bin_path=BINARY)
        self.assertTrue(res["ok"], res)
        with tempfile.TemporaryDirectory() as tmp:
            sw = m.sweep(Path(tmp), clips_only=True, bin_path=BINARY)
            self.assertEqual(sw["sweep_mode"], "clips")
            self.assertTrue(sw["passed"], sw)
            fs_path = Path(tmp) / "strip.png"
            m.filmstrip(fs_path, clip="turn", times=[0.0, 0.5, 1.0], azimuth=45, elevation=20,
                        backdrop_color="#223344", exposure=1.1, sun_azimuth=30, sun_elevation=50,
                        bin_path=BINARY)
            self.assertTrue(fs_path.exists() and fs_path.stat().st_size > 100)

    def test_small_gear_extrude_and_closed_lathe_findings_4_7_9_22(self):
        m = sdk.Model("GearLathe")
        mat = m.material("brass")
        pts = []
        for i in range(48):
            ang = 2.0 * math.pi * i / 48.0
            r = 21.5 if i % 2 == 0 else 18.5
            pts.append((r * math.cos(ang), r * math.sin(ang)))
        m.extrude("Gear", (0, 21.5, 0), sdk.polygon(pts), 4.0, mat, axis="z", depth_segs=3)
        ring = sdk.polygon([(20, 10), (20, 30), (30, 30), (30, 10)], closed=True)
        g = m.group("Floating")
        g.lathe("Ring", (80, 0, 0), ring, mat)
        m.audit_config(require_floor_contact=False)
        m.allow_detached(g)
        rep = m.audit(bin_path=BINARY)
        self.assertTrue(rep["passed"], rep)
        self.assertEqual(rep["mesh_health"], [])
        compact = m.to_json()
        indented = m.to_json(indent=2)
        self.assertLess(len(compact), len(indented))
        self.assertEqual(json.loads(compact), json.loads(indented))


if __name__ == "__main__":
    unittest.main()
