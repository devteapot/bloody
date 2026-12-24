"""Run from the repository root after building target/modeler_native."""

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
        # The RPC comparison above runs even on SDK installations without Pillow.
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

    def capture(self, cmd):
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
                            ("--overlay", "skeleton"), ("--cols", "4"), ("--size", "384"), ("--ssaa", "2")]:
            self.assertEqual(self.args[self.args.index(flag) + 1], value)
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


if __name__ == "__main__":
    unittest.main()
