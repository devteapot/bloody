"""End-to-end tests for the Bloody 2D Sprite Author Python SDK and native CLI."""

from __future__ import annotations

import json
import math
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import unittest

from pkg.sprite_author.sdk import bloody_sprite as bs
from pkg.sprite_author.sdk.examples.pixel_knight import build_pixel_knight
from pkg.sprite_author.sdk.examples.vector_knight import build_vector_knight


BINARY = Path(__file__).resolve().parents[3] / "target" / "sprite_author_native"


class TestSpriteSdkHelpers(unittest.TestCase):
    def test_2bone_ik_reaches_target(self) -> None:
        mid, end, a1, a2 = bs.solve_2bone_ik((0.0, 0.0), (10.0, 40.0), 30.0, 25.0, bend_sign=-1.0)
        self.assertAlmostEqual(math.hypot(mid[0], mid[1]), 30.0, places=3)
        self.assertAlmostEqual(math.hypot(end[0] - mid[0], end[1] - mid[1]), 25.0, places=3)
        self.assertAlmostEqual(end[0], 10.0, places=3)
        self.assertAlmostEqual(end[1], 40.0, places=3)

    def test_foot_roll_stays_on_ground_and_matches_travel(self) -> None:
        ground = 224.0
        travel = 64.0
        p0 = bs.foot_roll_pose(128.0, ground, 0.0, travel, 15.0, 8.0, 12.0, 10.0)
        p1 = bs.foot_roll_pose(128.0, ground, 0.125, travel, 15.0, 8.0, 12.0, 10.0)
        p2 = bs.foot_roll_pose(128.0, ground, 0.25, travel, 15.0, 8.0, 12.0, 10.0)
        self.assertAlmostEqual(p0["heel"][1], ground, places=3)
        self.assertAlmostEqual(p1["heel"][1], ground, places=3)
        self.assertAlmostEqual(p2["heel"][1], ground, places=3)
        self.assertAlmostEqual(p2["toe"][1], ground, places=3)
        self.assertAlmostEqual(p0["heel"][0] - p2["heel"][0], travel * 0.25, places=3)

    def test_periodic_spring_chain_wraps_smoothly(self) -> None:
        frames = bs.periodic_spring_chain(
            anchor_fn=lambda p: (50.0, 50.0 + 3.0 * math.sin(2.0 * math.pi * p)),
            lengths=[12.0, 12.0, 12.0],
            n_frames=8,
            dt=0.09,
        )
        self.assertEqual(len(frames), 8)
        seam_dist = math.hypot(frames[-1][-1][0] - frames[0][-1][0], frames[-1][-1][1] - frames[0][-1][1])
        interior_max = max(
            math.hypot(frames[i + 1][-1][0] - frames[i][-1][0], frames[i + 1][-1][1] - frames[i][-1][1])
            for i in range(7)
        )
        self.assertLessEqual(seam_dist, interior_max * 1.5 + 0.5)


class TestReferenceKnightsAndCli(unittest.TestCase):
    def _require_binary(self) -> Path:
        if not BINARY.is_file():
            self.skipTest(f"build {BINARY} first with `blood build sprite_author_native.main -o target/sprite_author_native`")
        return BINARY

    def test_pixel_knight_validates_audits_and_builds_cleanly(self) -> None:
        binary = self._require_binary()
        knight = build_pixel_knight()
        vrep = knight.validate(bin_path=binary)
        self.assertTrue(vrep["ok"], f"validate failed: {vrep}")

        with tempfile.TemporaryDirectory(prefix="bloody_pk_") as tmp:
            out = Path(tmp)
            brep = knight.build(out, overlays=True, audit=True, bin_path=binary)
            self.assertTrue(brep["ok"], f"build failed: {brep}")
            self.assertTrue(brep["audit_passed"])
            for key in ("png", "manifest", "apng", "sheet", "audit"):
                self.assertTrue(Path(brep[key]).is_file(), f"missing {key}: {brep[key]}")
            audit = json.loads(Path(brep["audit"]).read_text(encoding="utf-8"))
            self.assertTrue(audit["passed"], f"audit errors: {audit['errors']}")
            self.assertEqual(audit["errors"], [], f"expected 0 errors, got: {audit['errors']}")

            # Verify APNG signature and acTL chunk
            apng_bytes = Path(brep["apng"]).read_bytes()
            self.assertTrue(apng_bytes.startswith(b"\x89PNG\r\n\x1a\n"))
            self.assertIn(b"acTL", apng_bytes)
            self.assertIn(b"fcTL", apng_bytes)
            self.assertIn(b"fdAT", apng_bytes)

            # Verify manifest schema and filter
            manifest = json.loads(Path(brep["manifest"]).read_text(encoding="utf-8"))
            self.assertEqual(manifest["schema"], "bloody.spritesheet/1")
            self.assertEqual(manifest["filter"], "nearest")
            self.assertEqual([c["name"] for c in manifest["clips"]], ["idle", "walk", "attack"])

    def test_vector_knight_validates_audits_and_builds_cleanly(self) -> None:
        binary = self._require_binary()
        knight = build_vector_knight()
        vrep = knight.validate(bin_path=binary)
        self.assertTrue(vrep["ok"], f"validate failed: {vrep}")

        with tempfile.TemporaryDirectory(prefix="bloody_vk_") as tmp:
            out = Path(tmp)
            brep = knight.build(out, overlays=True, audit=True, bin_path=binary)
            self.assertTrue(brep["ok"], f"build failed: {brep}")
            self.assertTrue(brep["audit_passed"])
            audit = json.loads(Path(brep["audit"]).read_text(encoding="utf-8"))
            self.assertTrue(audit["passed"], f"audit errors: {audit['errors']}")
            self.assertEqual(audit["errors"], [], f"expected 0 errors, got: {audit['errors']}")

            manifest = json.loads(Path(brep["manifest"]).read_text(encoding="utf-8"))
            self.assertEqual(manifest["schema"], "bloody.spritesheet/1")
            self.assertEqual(manifest["filter"], "linear")
            self.assertEqual([c["name"] for c in manifest["clips"]], ["idle", "walk", "attack"])

    def test_audit_exits_1_on_errors_and_honors_allow_exemptions(self) -> None:
        binary = self._require_binary()
        s = bs.Sprite("bad_box", 32, 32, (16, 28), mode="pixel")
        s.palette("c", "#AABBCC")
        s.material("m", base="c")
        s.poly("p", [(10, 10), (22, 10), (22, 24), (10, 24)], "m")
        s.clip("idle").frame(100, boxes=[{"tag": "hit", "x": 12, "y": 12, "w": 0, "h": 0}])
        rep = s.audit(bin_path=binary)
        self.assertFalse(rep["passed"])
        self.assertTrue(any(e["check"] == "boxes" for e in rep["errors"]))

        s.allow("boxes", clip="idle")
        rep2 = s.audit(bin_path=binary)
        self.assertTrue(rep2["passed"])

    def test_live_serve_and_push_live(self) -> None:
        binary = self._require_binary()
        # Find a free loopback port
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        proc = subprocess.Popen(
            [str(binary), "serve", "--port", str(port)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            assert proc.stdout is not None
            line = proc.stdout.readline()
            self.assertIn("bloody_sprite_author_serve:", line)

            knight = build_pixel_knight()
            resp = knight.push_live(port=port)
            self.assertTrue(resp.get("ok"), f"push_live failed: {resp}")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            if proc.stdout is not None:
                proc.stdout.close()
            if proc.stderr is not None:
                proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
