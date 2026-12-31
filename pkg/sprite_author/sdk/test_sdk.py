"""End-to-end tests for the Bloody 2D Sprite Author Python SDK and native CLI."""

from __future__ import annotations

import json
import math
from pathlib import Path
import socket
import struct
import subprocess
import tempfile
import unittest
from unittest import mock
import zlib

from pkg.sprite_author.sdk import bloody_sprite as bs
from pkg.sprite_author.sdk.examples.pixel_knight import build_pixel_knight
from pkg.sprite_author.sdk.examples.vector_knight import build_vector_knight


BINARY = Path(__file__).resolve().parents[3] / "target" / "sprite_author_native"


def _polygon_area(points: list[tuple[float, float]]) -> float:
    acc = 0.0
    n = len(points)
    for i in range(n):
        x0, y0 = points[i]
        x1, y1 = points[(i + 1) % n]
        acc += x0 * y1 - x1 * y0
    return abs(acc) * 0.5


def _max_joint_bend_deg(
    testcase: unittest.TestCase,
    poses: list[list[tuple[float, float]]],
    lengths: list[float],
    dx0: float,
    dy0: float,
    places: int = 5,
) -> float:
    worst = 0.0
    for pose in poses:
        for i in range(1, len(pose)):
            sx = pose[i][0] - pose[i - 1][0]
            sy = pose[i][1] - pose[i - 1][1]
            slen = math.hypot(sx, sy)
            testcase.assertAlmostEqual(slen, lengths[i - 1], places=places)
            dir_x, dir_y = sx / slen, sy / slen
            if i == 1:
                ref_x, ref_y = dx0, dy0
            else:
                px = pose[i - 1][0] - pose[i - 2][0]
                py = pose[i - 1][1] - pose[i - 2][1]
                plen = math.hypot(px, py)
                ref_x, ref_y = px / plen, py / plen
            delta = abs(
                math.degrees(
                    math.atan2(ref_x * dir_y - ref_y * dir_x, ref_x * dir_x + ref_y * dir_y)
                )
            )
            worst = max(worst, delta)
    return worst


def _parse_png_chunks(data: bytes) -> list[tuple[bytes, bytes]]:
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("not a PNG")
    chunks: list[tuple[bytes, bytes]] = []
    pos = 8
    while pos + 12 <= len(data):
        length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
        payload = data[pos + 8 : pos + 8 + length]
        chunks.append((ctype, payload))
        pos += 12 + length
        if ctype == b"IEND":
            break
    return chunks


def _decode_png_rgba(data: bytes) -> tuple[int, int, int, bytes]:
    chunks = _parse_png_chunks(data)
    ihdr = next(p for t, p in chunks if t == b"IHDR")
    width, height, bit_depth, color_type = struct.unpack(">IIBB", ihdr[:10])
    if bit_depth != 8:
        raise ValueError(f"unsupported bit depth {bit_depth}")
    bpp = {2: 3, 3: 1, 6: 4}[color_type]
    raw = zlib.decompress(b"".join(p for t, p in chunks if t == b"IDAT"))
    stride = width * bpp
    rows: list[bytearray] = []
    pos = 0
    for _ in range(height):
        flt = raw[pos]
        pos += 1
        row = bytearray(raw[pos : pos + stride])
        pos += stride
        prev = rows[-1] if rows else bytearray(stride)
        if flt == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif flt == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif flt == 3:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif flt == 4:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                row[i] = (row[i] + pr) & 0xFF
        elif flt != 0:
            raise ValueError(f"unsupported PNG filter {flt}")
        rows.append(row)

    out = bytearray(width * height * 4)
    if color_type == 6:
        for y, row in enumerate(rows):
            out[y * width * 4 : (y + 1) * width * 4] = row
    elif color_type == 2:
        dst = 0
        for row in rows:
            for x in range(0, stride, 3):
                out[dst : dst + 4] = bytes((row[x], row[x + 1], row[x + 2], 255))
                dst += 4
    elif color_type == 3:
        plte = next(p for t, p in chunks if t == b"PLTE")
        trns = next((p for t, p in chunks if t == b"tRNS"), b"")
        dst = 0
        for row in rows:
            for idx in row:
                rgb = plte[idx * 3 : idx * 3 + 3]
                alpha = trns[idx] if idx < len(trns) else 255
                out[dst : dst + 4] = bytes((rgb[0], rgb[1], rgb[2], alpha))
                dst += 4
    return width, height, color_type, bytes(out)


class TestSpriteSdkHelpers(unittest.TestCase):
    def test_2bone_ik_result_reachable_and_clamped(self) -> None:
        res_fwd = bs.solve_2bone_ik((0.0, 0.0), (10.0, 40.0), 30.0, 25.0, bend_sign=1.0)
        self.assertIsInstance(res_fwd, bs.IkResult)
        self.assertTrue(res_fwd.reached)
        self.assertAlmostEqual(math.hypot(res_fwd.joint[0], res_fwd.joint[1]), 30.0, places=3)
        self.assertAlmostEqual(
            math.hypot(res_fwd.end[0] - res_fwd.joint[0], res_fwd.end[1] - res_fwd.joint[1]),
            25.0,
            places=3,
        )
        self.assertAlmostEqual(res_fwd.end[0], 10.0, places=3)
        self.assertAlmostEqual(res_fwd.end[1], 40.0, places=3)
        self.assertAlmostEqual(
            res_fwd.upper_deg,
            math.degrees(math.atan2(res_fwd.joint[1], res_fwd.joint[0])),
            places=3,
        )
        self.assertAlmostEqual(
            res_fwd.lower_deg,
            math.degrees(math.atan2(res_fwd.end[1] - res_fwd.joint[1], res_fwd.end[0] - res_fwd.joint[0])),
            places=3,
        )

        res_back = bs.solve_2bone_ik((0.0, 0.0), (10.0, 40.0), 30.0, 25.0, bend_sign=-1.0)
        self.assertTrue(res_back.reached)
        self.assertGreater(res_fwd.joint[0], res_back.joint[0])

        # Beyond max reach (30 + 25 = 55) -> clamped and reached=False
        res_far = bs.solve_2bone_ik((0.0, 0.0), (0.0, 100.0), 30.0, 25.0, bend_sign=1.0)
        self.assertFalse(res_far.reached)
        self.assertAlmostEqual(math.hypot(res_far.end[0], res_far.end[1]), 55.0, places=3)

        # Closer than min reach (|30 - 25| = 5) -> clamped and reached=False
        res_near = bs.solve_2bone_ik((0.0, 0.0), (0.0, 1.0), 30.0, 25.0, bend_sign=1.0)
        self.assertFalse(res_near.reached)
        self.assertAlmostEqual(math.hypot(res_near.end[0], res_near.end[1]), 5.0, places=3)

    def test_foot_roll_invariants_across_cycle_and_stance_ends(self) -> None:
        ground = 224.0
        travel = 64.0
        center_x = 128.0
        heel_off = 8.0
        toe_off = 12.0
        ankle_h = 10.0

        for stance_end in (0.5, 0.75):
            start_x = center_x + travel * stance_end * 0.5
            heel_phase = stance_end * 0.28
            toe_phase = stance_end * 0.72

            # Symmetric centering: midpoint of stance places ankle directly at center_x
            mid = bs.foot_roll_pose(
                center_x, ground, stance_end * 0.5, travel, 15.0, heel_off, toe_off, ankle_h, stance_end=stance_end
            )
            self.assertEqual(mid["contact"], "both")
            self.assertAlmostEqual(mid["ankle"][0], center_x, places=4)
            self.assertAlmostEqual(mid["pitch_deg"], 0.0, places=4)

            p_start = bs.foot_roll_pose(
                center_x, ground, 0.0, travel, 15.0, heel_off, toe_off, ankle_h, stance_end=stance_end
            )
            p_end = bs.foot_roll_pose(
                center_x, ground, stance_end, travel, 15.0, heel_off, toe_off, ankle_h, stance_end=stance_end
            )
            self.assertAlmostEqual(
                ((p_start["heel"][0] + heel_off) + (p_end["toe"][0] - toe_off)) * 0.5,
                center_x,
                places=4,
            )

            # Check rigid kinematics, zero slip during stance, and non-penetration across [0, 1)
            for lift_px in (15.0, 1.0):
                for step in range(64):
                    ph = step / 64.0
                    pose = bs.foot_roll_pose(
                        center_x, ground, ph, travel, lift_px, heel_off, toe_off, ankle_h, stance_end=stance_end
                    )
                    # Rigid ankle -> heel/toe relationship
                    exp_heel = bs.foot_local_to_world(pose["ankle"], pose["pitch_deg"], -heel_off, ankle_h)
                    exp_toe = bs.foot_local_to_world(pose["ankle"], pose["pitch_deg"], toe_off, ankle_h)
                    self.assertAlmostEqual(pose["heel"][0], exp_heel[0], places=4)
                    self.assertAlmostEqual(pose["heel"][1], exp_heel[1], places=4)
                    self.assertAlmostEqual(pose["toe"][0], exp_toe[0], places=4)
                    self.assertAlmostEqual(pose["toe"][1], exp_toe[1], places=4)

                    # Neither heel nor toe ever sinks below ground_y
                    self.assertLessEqual(pose["heel"][1], ground + 1e-6)
                    self.assertLessEqual(pose["toe"][1], ground + 1e-6)

                    # Zero slip on planted contact points during stance
                    if ph <= stance_end:
                        stance_x = start_x - travel * ph
                        if ph < heel_phase:
                            self.assertEqual(pose["contact"], "heel")
                            self.assertAlmostEqual(pose["heel"][1], ground, places=4)
                            self.assertAlmostEqual(pose["heel"][0], stance_x - heel_off, places=4)
                        elif ph <= toe_phase:
                            self.assertEqual(pose["contact"], "both")
                            self.assertAlmostEqual(pose["heel"][1], ground, places=4)
                            self.assertAlmostEqual(pose["toe"][1], ground, places=4)
                            self.assertAlmostEqual(pose["heel"][0], stance_x - heel_off, places=4)
                            self.assertAlmostEqual(pose["toe"][0], stance_x + toe_off, places=4)
                        else:
                            self.assertEqual(pose["contact"], "toe")
                            self.assertAlmostEqual(pose["toe"][1], ground, places=4)
                            self.assertAlmostEqual(pose["toe"][0], stance_x + toe_off, places=4)

    def test_solve_fk_rest_hierarchy_and_pinned_world(self) -> None:
        s = bs.Sprite("fk_test", 128, 128, (64, 100), mode="vector")
        s.bone("root", at=(10.0, 20.0), rot_deg=0.0)
        s.bone("upper", parent="root", at=(20.0, 20.0), rot_deg=0.0)
        s.bone("lower", parent="upper", at=(40.0, 20.0), rot_deg=0.0)
        s.bone("tip", parent="lower", at=(50.0, 20.0), rot_deg=15.0)

        # Rest pose preservation & returns all bones
        rest = bs.solve_fk(s)
        self.assertEqual(set(rest.keys()), {"root", "upper", "lower", "tip"})
        self.assertAlmostEqual(rest["root"][0], 10.0, places=4)
        self.assertAlmostEqual(rest["upper"][0], 20.0, places=4)
        self.assertAlmostEqual(rest["lower"][0], 40.0, places=4)
        self.assertAlmostEqual(rest["tip"][0], 50.0, places=4)
        self.assertAlmostEqual(rest["tip"][2], 15.0, places=4)

        # Hierarchical rotation propagation (+90 deg clockwise in Y-down maps +X -> +Y)
        rot = bs.solve_fk(s, local_poses={"upper": (0.0, 0.0, 90.0)})
        self.assertEqual(rot["root"], (10.0, 20.0, 0.0))
        self.assertAlmostEqual(rot["upper"][0], 20.0, places=4)
        self.assertAlmostEqual(rot["upper"][1], 20.0, places=4)
        self.assertAlmostEqual(rot["upper"][2], 90.0, places=4)
        self.assertAlmostEqual(rot["lower"][0], 20.0, places=4)
        self.assertAlmostEqual(rot["lower"][1], 40.0, places=4)
        self.assertAlmostEqual(rot["lower"][2], 90.0, places=4)
        self.assertAlmostEqual(rot["tip"][0], 20.0, places=4)
        self.assertAlmostEqual(rot["tip"][1], 50.0, places=4)
        self.assertAlmostEqual(rot["tip"][2], 105.0, places=4)

        # pinned_world overrides parent directly and children follow pinned parent
        pinned = bs.solve_fk(s, pinned_world={"upper": (100.0, 50.0, 90.0)})
        self.assertEqual(pinned["upper"], (100.0, 50.0, 90.0))
        self.assertAlmostEqual(pinned["lower"][0], 100.0, places=4)
        self.assertAlmostEqual(pinned["lower"][1], 70.0, places=4)
        self.assertAlmostEqual(pinned["lower"][2], 90.0, places=4)
        self.assertAlmostEqual(pinned["tip"][0], 100.0, places=4)
        self.assertAlmostEqual(pinned["tip"][1], 80.0, places=4)
        self.assertAlmostEqual(pinned["tip"][2], 105.0, places=4)

        # Vector knight rest skeleton preserves limb lengths under FK thigh rotation
        vk = build_vector_knight()
        vk_fk = bs.solve_fk(vk.bones, local_poses={"thigh_f": (0.0, 0.0, -20.0)})
        self.assertEqual(set(vk_fk.keys()), {b["id"] for b in vk.bones})
        tf, sf, ff = vk_fk["thigh_f"], vk_fk["shin_f"], vk_fk["foot_f"]
        self.assertAlmostEqual(math.hypot(sf[0] - tf[0], sf[1] - tf[1]), 32.0, places=2)
        self.assertAlmostEqual(math.hypot(ff[0] - sf[0], ff[1] - sf[1]), 28.0, places=2)

        # Bones must specify 'id' (legacy 'name' alias is rejected)
        with self.assertRaises(ValueError):
            bs.solve_fk([{"name": "root", "x": 0.0, "y": 0.0, "rot_deg": 0.0}])

    def test_catmull_rom_flatten_2d_and_radii(self) -> None:
        pts2 = [(0.0, 0.0), (10.0, 5.0), (20.0, 0.0), (30.0, 5.0)]
        flat2 = bs.catmull_rom_flatten(pts2, samples_per_seg=4)
        self.assertEqual(len(flat2), 3 * 4 + 1)
        self.assertEqual(flat2[0], (0.0, 0.0))
        self.assertEqual(flat2[-1], (30.0, 5.0))
        self.assertTrue(all(len(p) == 2 for p in flat2))

        pts3 = [(0.0, 0.0, 8.0), (10.0, 4.0, 5.0), (20.0, 0.0, 2.0), (30.0, 4.0, 0.0)]
        flat3 = bs.catmull_rom_flatten(pts3, samples_per_seg=4)
        self.assertEqual(len(flat3), 3 * 4 + 1)
        self.assertTrue(all(len(p) == 3 for p in flat3))
        self.assertAlmostEqual(flat3[0][2], 8.0, places=4)
        self.assertAlmostEqual(flat3[4][2], 5.0, places=4)
        self.assertAlmostEqual(flat3[8][2], 2.0, places=4)
        self.assertAlmostEqual(flat3[-1][2], 0.0, places=4)
        self.assertTrue(all(p[2] >= 0.0 for p in flat3))

        closed3 = bs.catmull_rom_flatten(pts3, samples_per_seg=3, closed=True)
        self.assertEqual(len(closed3), 4 * 3)
        self.assertTrue(all(len(p) == 3 and p[2] >= 0.0 for p in closed3))

    def test_bezier_helpers_and_path_flattening(self) -> None:
        cubic = bs.bezier_flatten((0.0, 0.0), (0.0, 10.0), (10.0, 10.0), (10.0, 0.0), samples=4)
        self.assertEqual(len(cubic), 5)
        self.assertEqual(cubic[0], (0.0, 0.0))
        self.assertEqual(cubic[-1], (10.0, 0.0))
        self.assertAlmostEqual(cubic[2][0], 5.0, places=4)
        self.assertAlmostEqual(cubic[2][1], 7.5, places=4)

        quad = bs.quad_bezier_flatten((0.0, 0.0), (5.0, 10.0), (10.0, 0.0), samples=4)
        self.assertEqual(len(quad), 5)
        self.assertEqual(quad[0], (0.0, 0.0))
        self.assertEqual(quad[-1], (10.0, 0.0))
        self.assertAlmostEqual(quad[2][0], 5.0, places=4)
        self.assertAlmostEqual(quad[2][1], 5.0, places=4)

        # Chained path: line (1 pt) + quad (2 pts) + cubic (3 pts) closing back to start
        segs = [
            [(10.0, 0.0)],
            [(15.0, 5.0), (10.0, 10.0)],
            [(6.0, 12.0), (2.0, 8.0), (0.0, 0.0)],
        ]
        open_path = bs.bezier_path_flatten((0.0, 0.0), segs, samples_per_seg=4, closed=False)
        # 1 start + 1 line end + 4 quad + 4 cubic = 10 points (no duplicate seams)
        self.assertEqual(len(open_path), 10)
        self.assertEqual(open_path[0], (0.0, 0.0))
        self.assertEqual(open_path[1], (10.0, 0.0))
        self.assertEqual(open_path[5], (10.0, 10.0))
        self.assertEqual(open_path[-1], (0.0, 0.0))

        closed_path = bs.bezier_path_flatten((0.0, 0.0), segs, samples_per_seg=4, closed=True)
        # Duplicate closing vertex matching start is dropped
        self.assertEqual(len(closed_path), 9)
        self.assertEqual(closed_path, open_path[:-1])

        for bad_seg in ([], [(1.0, 1.0), (2.0, 2.0), (3.0, 3.0), (4.0, 4.0)]):
            with self.assertRaises(ValueError):
                bs.bezier_path_flatten((0.0, 0.0), [bad_seg])

    def test_squash_stretch_and_volume_squash(self) -> None:
        anchor = (10.0, 20.0)
        poly = [anchor, (20.0, 20.0), (20.0, 30.0), (10.0, 30.0)]
        orig_area = _polygon_area(poly)

        # Anchor invariance, scaling, horizontal shear, and clockwise 90-deg rotation in Y-down
        deformed = bs.squash_stretch(poly, anchor, sx=2.0, sy=0.5, shear_x=1.0, rot_deg=0.0)
        self.assertAlmostEqual(deformed[0][0], anchor[0], places=6)
        self.assertAlmostEqual(deformed[0][1], anchor[1], places=6)
        self.assertAlmostEqual(deformed[1][0], 30.0, places=6)
        self.assertAlmostEqual(deformed[1][1], 20.0, places=6)
        # (10, 30) -> dx=0, dy=10 -> lx=10, ly=5 -> (20, 25)
        self.assertAlmostEqual(deformed[3][0], 20.0, places=6)
        self.assertAlmostEqual(deformed[3][1], 25.0, places=6)

        rotated = bs.squash_stretch([(20.0, 20.0)], anchor, sx=1.0, sy=1.0, rot_deg=90.0)
        self.assertAlmostEqual(rotated[0][0], 10.0, places=5)
        self.assertAlmostEqual(rotated[0][1], 30.0, places=5)

        # Area preservation under volume_squash across squash, stretch, shear, and rotation
        for sy, shear, rot in ((0.6, 0.0, 0.0), (1.4, 0.35, -25.0), (0.8, -0.2, 40.0)):
            vol = bs.volume_squash(poly, anchor, sy=sy, shear_x=shear, rot_deg=rot)
            self.assertAlmostEqual(vol[0][0], anchor[0], places=6)
            self.assertAlmostEqual(vol[0][1], anchor[1], places=6)
            self.assertAlmostEqual(_polygon_area(vol), orig_area, places=4)

        for bad_sy in (0.0, -0.5, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                bs.volume_squash(poly, anchor, sy=bad_sy)

    def test_damped_spring_chain_non_looping(self) -> None:
        anchors = [(0.0, 0.0), (15.0, 0.0), (30.0, 0.0), (30.0, 0.0), (30.0, 0.0), (30.0, 0.0)]
        lengths = [10.0, 12.0]
        chain = bs.damped_spring_chain(
            anchors=anchors,
            lengths=lengths,
            dt=0.08,
            gravity=(0.0, 220.0),
        )
        self.assertEqual(len(chain), len(anchors))
        for fi, pose in enumerate(chain):
            self.assertEqual(len(pose), 3)
            self.assertAlmostEqual(pose[0][0], anchors[fi][0], places=4)
            self.assertAlmostEqual(pose[0][1], anchors[fi][1], places=4)
            self.assertAlmostEqual(math.hypot(pose[1][0] - pose[0][0], pose[1][1] - pose[0][1]), 10.0, places=3)
            self.assertAlmostEqual(math.hypot(pose[2][0] - pose[1][0], pose[2][1] - pose[1][1]), 12.0, places=3)
        # During the rightward lunge (frame 2), the trailing tip lags behind the anchor in X
        self.assertLess(chain[2][2][0], anchors[2][0])

    def test_helper_input_validation_errors(self) -> None:
        anchors = [(0.0, 0.0), (10.0, 0.0)]
        cases: list[tuple[str, type[Exception], object]] = [
            ("damped_spring_chain str dt", TypeError, lambda: bs.damped_spring_chain(anchors, [10.0], dt="0.08")),  # type: ignore[arg-type]
            ("damped_spring_chain bytes dt", TypeError, lambda: bs.damped_spring_chain(anchors, [10.0], dt=b"0.08")),  # type: ignore[arg-type]
            ("damped_spring_chain empty dt", ValueError, lambda: bs.damped_spring_chain(anchors, [10.0], dt=[])),
            ("damped_spring_chain zero dt", ValueError, lambda: bs.damped_spring_chain(anchors, [10.0], dt=0.0)),
            ("damped_spring_chain negative dt", ValueError, lambda: bs.damped_spring_chain(anchors, [10.0], dt=-0.05)),
            ("damped_spring_chain nan dt", ValueError, lambda: bs.damped_spring_chain(anchors, [10.0], dt=float("nan"))),
            ("damped_spring_chain inf dt", ValueError, lambda: bs.damped_spring_chain(anchors, [10.0], dt=float("inf"))),
            ("damped_spring_chain non-positive dt seq", ValueError, lambda: bs.damped_spring_chain(anchors, [10.0], dt=[0.08, 0.0])),
            ("damped_spring_chain non-finite dt seq", ValueError, lambda: bs.damped_spring_chain(anchors, [10.0], dt=[0.08, float("nan")])),
            ("damped_spring_chain str wind", TypeError, lambda: bs.damped_spring_chain(anchors, [10.0], wind="10")),  # type: ignore[arg-type]
            ("damped_spring_chain bytes wind", TypeError, lambda: bs.damped_spring_chain(anchors, [10.0], wind=b"10")),  # type: ignore[arg-type]
            ("damped_spring_chain empty wind", ValueError, lambda: bs.damped_spring_chain(anchors, [10.0], wind=[])),
            ("periodic_spring_chain zero dt", ValueError, lambda: bs.periodic_spring_chain(lambda p: (0.0, 0.0), [10.0], 4, dt=0.0)),
            ("periodic_spring_chain negative dt", ValueError, lambda: bs.periodic_spring_chain(lambda p: (0.0, 0.0), [10.0], 4, dt=-0.1)),
            ("periodic_spring_chain nan dt", ValueError, lambda: bs.periodic_spring_chain(lambda p: (0.0, 0.0), [10.0], 4, dt=float("nan"))),
            ("periodic_spring_chain inf dt", ValueError, lambda: bs.periodic_spring_chain(lambda p: (0.0, 0.0), [10.0], 4, dt=float("inf"))),
            ("ribbon_polygon empty half_widths", ValueError, lambda: bs.ribbon_polygon(anchors, [])),
            ("scalar_spring negative n_frames", ValueError, lambda: bs.scalar_spring([0.0, 1.0], n_frames=-1)),
            ("crescent_arc zero steps", ValueError, lambda: bs.crescent_arc(0.0, 0.0, 20.0, 10.0, 0.0, 90.0, steps=0)),
            ("crescent_arc negative steps", ValueError, lambda: bs.crescent_arc(0.0, 0.0, 20.0, 10.0, 0.0, 90.0, steps=-3)),
        ]
        for label, exc_type, fn in cases:
            with self.subTest(case=label):
                with self.assertRaises(exc_type):
                    fn()  # type: ignore[operator]

    def test_scalar_spring_non_looping_and_looping(self) -> None:
        step_targets = [0.0, 10.0, 10.0, 10.0, 10.0, 10.0, 10.0, 10.0]
        vals = bs.scalar_spring(step_targets, dt=0.1, stiffness=30.0, damping=8.0, loop=False, initial_value=0.0)
        self.assertEqual(len(vals), len(step_targets))
        self.assertAlmostEqual(vals[0], 0.0, places=4)
        self.assertGreater(vals[1], 0.0)
        self.assertLess(vals[1], 10.0)
        self.assertAlmostEqual(vals[-1], 10.0, delta=1.5)

        loop_vals = bs.scalar_spring(
            lambda p: math.sin(2.0 * math.pi * p),
            n_frames=8,
            dt=0.09,
            stiffness=24.0,
            damping=4.5,
            loop=True,
        )
        self.assertEqual(len(loop_vals), 8)
        seam = abs(loop_vals[-1] - loop_vals[0])
        interior_max = max(abs(loop_vals[i + 1] - loop_vals[i]) for i in range(7))
        self.assertLessEqual(seam, interior_max * 1.5 + 0.05)

    def test_typed_constructors_and_bare_string_events(self) -> None:
        self.assertEqual(
            bs.outline(2.0, "ink", miter_limit=4.5, group="armor"),
            {"width": 2.0, "color": "ink", "miter_limit": 4.5, "group": "armor"},
        )
        with self.assertRaises(ValueError):
            bs.outline(1.0, miter_limit=-1.0)
        self.assertEqual(bs.shade(1.5, 2.5), {"lit_depth": 1.5, "shade_depth": 2.5})
        self.assertEqual(
            bs.part_override("blade", visible=False, order=9, material="steel"),
            {"part": "blade", "visible": False, "order": 9, "material": "steel"},
        )
        self.assertEqual(
            bs.box("hit", 10, 20, 30, 40),
            {"tag": "hit", "x": 10.0, "y": 20.0, "w": 30.0, "h": 40.0},
        )
        self.assertEqual(
            bs.socket_override("heel_f", 120.5, 224.0, -16.0),
            {"name": "heel_f", "x": 120.5, "y": 224.0, "rot_deg": -16.0},
        )
        st = bs.shape_stamp((1, -3), ["E.E"], {"E": "eye"}, upright=True)
        self.assertTrue(st["upright"])

        s = bs.Sprite("ev_test", 32, 32, (16, 28))
        clip = s.clip("walk")
        with self.assertRaises(TypeError):
            clip.frame(100, events="step")  # type: ignore[arg-type]
        clip.frame(100, events=["step"])
        self.assertEqual(s.to_dict()["clips"][0]["frames"][0]["events"], ["step"])

        # Removed legacy kwargs are rejected
        with self.assertRaises(TypeError):
            s.bone("root", at=(0, 0), length=10)  # type: ignore[call-arg]
        with self.assertRaises(TypeError):
            bs.shade(1, 1, rim=1)  # type: ignore[call-arg]

    def test_scalar_spring_sequence_dt_clamping_and_validation(self) -> None:
        targets = [0.0, 10.0, 10.0, 10.0, 10.0]
        dt_n_minus_1 = [0.05, 0.1, 0.15, 0.2]
        dt_n = [0.05, 0.1, 0.15, 0.2, 0.2]
        vals_short_dt = bs.scalar_spring(targets, dt=dt_n_minus_1, stiffness=30.0, damping=6.0, loop=False)
        vals_full_dt = bs.scalar_spring(targets, dt=dt_n, stiffness=30.0, damping=6.0, loop=False)
        self.assertEqual(len(vals_short_dt), len(targets))
        self.assertEqual(vals_short_dt, vals_full_dt)

        # 1-frame non-looping spring accepts dt=[] (matching n_frames - 1 intervals)
        self.assertEqual(bs.scalar_spring([1.0], dt=[], loop=False), [1.0])
        self.assertEqual(bs.scalar_spring([1.0], dt=[], loop=False, return_vel=True), ([1.0], [0.0]))
        self.assertEqual(bs.scalar_spring([1.0], dt=[0.08], loop=False), [1.0])

        # Unused trailing dt element in length-n_frames non-looping dt is normalized before max_dt/auto_substeps
        vals_huge_tail = bs.scalar_spring(
            targets, dt=[0.05, 0.1, 0.15, 0.2, 50.0], stiffness=30.0, damping=6.0, loop=False
        )
        self.assertEqual(vals_huge_tail, vals_short_dt)
        with self.assertRaises(ValueError):
            bs.scalar_spring(targets, dt=[0.05, 0.1, 0.15, 0.2, -1.0], loop=False)

        # Larger per-frame dt advances further on the first step
        vals_fast_dt = bs.scalar_spring(targets, dt=[0.2, 0.2, 0.2, 0.2], stiffness=30.0, damping=6.0, loop=False)
        self.assertGreater(vals_fast_dt[1], vals_short_dt[1])

        # Looping spring accepts sequence dt of length n_frames
        loop_dt_vals = bs.scalar_spring(
            lambda p: math.sin(2.0 * math.pi * p),
            n_frames=4,
            dt=[0.06, 0.1, 0.08, 0.12],
            stiffness=24.0,
            damping=4.5,
            loop=True,
        )
        self.assertEqual(len(loop_dt_vals), 4)

        # min_value / max_value clamping on non-looping (including initial_value) and looping springs
        clamped = bs.scalar_spring(
            [0.0, 25.0, 25.0, -25.0, -25.0, -25.0],
            dt=[0.12, 0.12, 0.12, 0.12, 0.12],
            stiffness=40.0,
            damping=2.0,
            loop=False,
            initial_value=-10.0,
            min_value=-5.0,
            max_value=5.0,
        )
        self.assertEqual(clamped[0], -5.0)
        self.assertTrue(all(-5.0 <= v <= 5.0 for v in clamped))
        self.assertEqual(max(clamped), 5.0)
        self.assertEqual(min(clamped), -5.0)

        clamped_loop = bs.scalar_spring(
            lambda p: 10.0 * math.sin(2.0 * math.pi * p),
            n_frames=8,
            dt=[0.08] * 8,
            stiffness=36.0,
            damping=2.0,
            loop=True,
            min_value=-2.0,
            max_value=2.0,
        )
        self.assertEqual(len(clamped_loop), 8)
        self.assertTrue(all(-2.0 <= v <= 2.0 for v in clamped_loop))

        # Mismatched dt sequence lengths and inverted bounds raise ValueError
        with self.assertRaises(ValueError):
            bs.scalar_spring(targets, dt=[0.1, 0.1], loop=False)
        with self.assertRaises(ValueError):
            bs.scalar_spring(targets, dt=[0.1] * 6, loop=False)
        with self.assertRaises(ValueError):
            bs.scalar_spring(lambda p: math.sin(2.0 * math.pi * p), n_frames=4, dt=[0.1, 0.1, 0.1], loop=True)
        with self.assertRaises(ValueError):
            bs.scalar_spring(lambda p: math.sin(2.0 * math.pi * p), n_frames=4, dt=[0.1] * 5, loop=True)
        with self.assertRaises(ValueError):
            bs.scalar_spring(targets, min_value=5.0, max_value=-5.0)
        with self.assertRaises(ValueError):
            bs.scalar_spring(targets, stiffness=-10.0)
        with self.assertRaises(ValueError):
            bs.scalar_spring(targets, damping=-1.0)

        # High stiffness remains finite and converges cleanly even with default substeps=6.
        stiff_vals = bs.scalar_spring(
            [0.0, 10.0, 10.0, 10.0, 10.0],
            dt=0.08,
            stiffness=2500.0,
            damping=80.0,
            loop=False,
            initial_value=0.0,
        )
        self.assertTrue(all(math.isfinite(v) for v in stiff_vals))
        self.assertAlmostEqual(stiff_vals[-1], 10.0, delta=0.5)

        extreme_vals = bs.scalar_spring(
            lambda p: math.sin(2.0 * math.pi * p),
            n_frames=6,
            dt=0.08,
            stiffness=100000.0,
            damping=200.0,
            loop=True,
        )
        self.assertTrue(all(math.isfinite(v) and abs(v) <= 2.0 for v in extreme_vals))

    def test_clip_builder_readonly_properties(self) -> None:
        s = bs.Sprite("clip_props", 32, 32, (16, 28))
        clip = s.clip("run")
        self.assertEqual(clip.name, "run")
        self.assertEqual(clip.frame_count, 0)
        clip.frame(80).frame(90)
        self.assertEqual(clip.frame_count, 2)

        with self.assertRaises(AttributeError):
            clip.name = "walk"  # type: ignore[misc]
        with self.assertRaises(AttributeError):
            clip.frame_count = 5  # type: ignore[misc]

    def test_sprite_save_compact_vs_default_indented(self) -> None:
        s = bs.Sprite("compact_save", 32, 32, (16, 28), mode="pixel")
        s.palette("c", "#AABBCC")
        s.material("m", base="c")
        s.poly("p", [(10, 10), (22, 10), (22, 24), (10, 24)], "m")
        s.clip("idle").frame(100)

        with tempfile.TemporaryDirectory(prefix="bloody_save_") as tmp:
            default_path = s.save(Path(tmp) / "default.sprite.json")
            compact_path = s.save(Path(tmp) / "compact.sprite.json", compact=True)
            default_text = default_path.read_text(encoding="utf-8")
            compact_text = compact_path.read_text(encoding="utf-8")

            self.assertIn("\n", default_text)
            self.assertNotIn("\n", compact_text)
            self.assertLess(len(compact_text), len(default_text))
            self.assertEqual(json.loads(compact_text), json.loads(default_text))
            self.assertEqual(json.loads(compact_text), s.to_dict())

    def test_ankle_from_contact_and_foot_local_to_world_exact_inverse(self) -> None:
        for contact_xy, pitch_deg, lx, ly in (
            ((120.0, 224.0), -16.0, -8.0, 10.0),
            ((140.5, 224.0), 22.0, 12.0, 10.0),
            ((64.0, 100.0), 0.0, -4.0, 6.0),
            ((80.0, 90.0), 90.0, 5.0, 12.0),
        ):
            ankle = bs.ankle_from_contact(contact_xy, pitch_deg, lx, ly)
            recovered = bs.foot_local_to_world(ankle, pitch_deg, lx, ly)
            self.assertAlmostEqual(recovered[0], contact_xy[0], places=6)
            self.assertAlmostEqual(recovered[1], contact_xy[1], places=6)

        # Matches foot_roll_pose during heel-strike, flat-stance, and toe-off
        ground = 224.0
        heel_off = 8.0
        toe_off = 12.0
        ankle_h = 10.0
        for ph in (0.05, 0.25, 0.45):
            pose = bs.foot_roll_pose(128.0, ground, ph, 64.0, 15.0, heel_off, toe_off, ankle_h)
            if pose["contact"] == "heel":
                inv = bs.ankle_from_contact(pose["heel"], pose["pitch_deg"], -heel_off, ankle_h)
            else:
                inv = bs.ankle_from_contact(pose["toe"], pose["pitch_deg"], toe_off, ankle_h)
            self.assertAlmostEqual(inv[0], pose["ankle"][0], places=6)
            self.assertAlmostEqual(inv[1], pose["ankle"][1], places=6)

    def test_foot_roll_pose_custom_angles_windows_and_validation(self) -> None:
        ground = 224.0
        heel_off = 8.0
        toe_off = 12.0
        ankle_h = 10.0

        # Custom heel/toe angles and 0.25..0.75 window hit exact 0.0 deg flat stance
        # at phase = 0.125 (frame 1 of an 8-frame walk with stance_end = 0.5).
        p0 = bs.foot_roll_pose(
            128.0, ground, 0.0, 64.0, 15.0, heel_off, toe_off, ankle_h,
            stance_end=0.5, heel_strike_deg=-24.0, toe_off_deg=30.0, heel_frac=0.25, toe_frac=0.75,
        )
        self.assertEqual(p0["contact"], "heel")
        self.assertAlmostEqual(p0["pitch_deg"], -24.0, places=6)

        p1 = bs.foot_roll_pose(
            128.0, ground, 0.125, 64.0, 15.0, heel_off, toe_off, ankle_h,
            stance_end=0.5, heel_strike_deg=-24.0, toe_off_deg=30.0, heel_frac=0.25, toe_frac=0.75,
        )
        self.assertEqual(p1["contact"], "both")
        self.assertAlmostEqual(p1["pitch_deg"], 0.0, places=6)

        p3 = bs.foot_roll_pose(
            128.0, ground, 0.375, 64.0, 15.0, heel_off, toe_off, ankle_h,
            stance_end=0.5, heel_strike_deg=-24.0, toe_off_deg=30.0, heel_frac=0.25, toe_frac=0.75,
        )
        self.assertEqual(p3["contact"], "both")
        self.assertAlmostEqual(p3["pitch_deg"], 0.0, places=6)

        p4 = bs.foot_roll_pose(
            128.0, ground, 0.5, 64.0, 15.0, heel_off, toe_off, ankle_h,
            stance_end=0.5, heel_strike_deg=-24.0, toe_off_deg=30.0, heel_frac=0.25, toe_frac=0.75,
        )
        self.assertEqual(p4["contact"], "toe")
        self.assertAlmostEqual(p4["pitch_deg"], 30.0, places=6)

        for pose in (p0, p1, p3, p4):
            self.assertAlmostEqual(
                bs.foot_local_to_world(pose["ankle"], pose["pitch_deg"], -heel_off, ankle_h)[0],
                pose["heel"][0],
                places=5,
            )
            self.assertAlmostEqual(
                bs.foot_local_to_world(pose["ankle"], pose["pitch_deg"], toe_off, ankle_h)[1],
                pose["toe"][1],
                places=5,
            )

        # Boundary continuity when heel_frac == 0 or toe_frac == 1 (zero jump at stance_end and loop seam)
        eps = 1e-6
        for hf, tf in ((0.0, 1.0), (0.0, 0.72), (0.28, 1.0), (0.0, 0.0), (1.0, 1.0)):
            with self.subTest(heel_frac=hf, toe_frac=tf):
                p_end = bs.foot_roll_pose(
                    128.0, ground, 0.5, 64.0, 15.0, heel_off, toe_off, ankle_h,
                    stance_end=0.5, heel_strike_deg=-20.0, toe_off_deg=25.0, heel_frac=hf, toe_frac=tf,
                )
                p_after_end = bs.foot_roll_pose(
                    128.0, ground, 0.5 + eps, 64.0, 15.0, heel_off, toe_off, ankle_h,
                    stance_end=0.5, heel_strike_deg=-20.0, toe_off_deg=25.0, heel_frac=hf, toe_frac=tf,
                )
                p_before_zero = bs.foot_roll_pose(
                    128.0, ground, 1.0 - eps, 64.0, 15.0, heel_off, toe_off, ankle_h,
                    stance_end=0.5, heel_strike_deg=-20.0, toe_off_deg=25.0, heel_frac=hf, toe_frac=tf,
                )
                p_zero = bs.foot_roll_pose(
                    128.0, ground, 0.0, 64.0, 15.0, heel_off, toe_off, ankle_h,
                    stance_end=0.5, heel_strike_deg=-20.0, toe_off_deg=25.0, heel_frac=hf, toe_frac=tf,
                )
                self.assertAlmostEqual(p_after_end["pitch_deg"], p_end["pitch_deg"], delta=1e-3)
                self.assertAlmostEqual(p_after_end["ankle"][0], p_end["ankle"][0], delta=1e-3)
                self.assertAlmostEqual(p_after_end["ankle"][1], p_end["ankle"][1], delta=1e-3)
                self.assertAlmostEqual(p_before_zero["pitch_deg"], p_zero["pitch_deg"], delta=1e-3)
                self.assertAlmostEqual(p_before_zero["ankle"][0], p_zero["ankle"][0], delta=1e-3)
                self.assertAlmostEqual(p_before_zero["ankle"][1], p_zero["ankle"][1], delta=1e-3)

        # Invalid fraction ordering, out-of-range fractions, and non-finite args raise ValueError.
        for bad_kwargs in (
            {"heel_frac": 0.8, "toe_frac": 0.2},
            {"heel_frac": -0.1, "toe_frac": 0.5},
            {"heel_frac": 0.2, "toe_frac": 1.1},
            {"heel_strike_deg": float("nan")},
            {"toe_off_deg": float("inf")},
            {"heel_frac": float("nan")},
            {"toe_frac": float("-inf")},
        ):
            with self.assertRaises(ValueError):
                bs.foot_roll_pose(128.0, ground, 0.25, 64.0, 15.0, heel_off, toe_off, ankle_h, **bad_kwargs)

    def test_sprite_part_deep_copy_and_fill_pinholes_serialization(self) -> None:
        default_sprite = bs.Sprite("pinhole_default", 32, 32, (16, 28), mode="pixel")
        self.assertFalse(default_sprite.fill_pinholes)
        self.assertNotIn("fill_pinholes", default_sprite.to_dict())

        explicit_false = bs.Sprite("pinhole_false", 32, 32, (16, 28), mode="pixel", fill_pinholes=False)
        self.assertNotIn("fill_pinholes", explicit_false.to_dict())

        s = bs.Sprite("part_and_pinholes", 32, 32, (16, 28), mode="pixel", fill_pinholes=True)
        self.assertTrue(s.fill_pinholes)
        self.assertTrue(s.to_dict().get("fill_pinholes"))

        poly_shape = bs.shape_poly([(4, 4), (12, 4), (12, 12), (4, 12)])
        stroke_shape = bs.shape_stroke([(4, 16, 1.5), (14, 16, 1.0)])
        ellipse_shape = bs.shape_ellipse((16, 16), (4, 3), rot_deg=15.0)
        stamp_rows = ["AA", "AA"]
        stamp_legend = {"A": "accent"}
        stamp_shape = bs.shape_stamp((20, 8), stamp_rows, stamp_legend, upright=True)
        out_spec = bs.outline(1.0, "ink")
        shade_spec = bs.shade(1.0, 1.0)

        self.assertEqual(
            s.part(
                "p_poly",
                poly_shape,
                material="m",
                bone="root",
                order=1,
                outline=out_spec,
                shade=shade_spec,
                trim_orphans=True,
            ),
            "p_poly",
        )
        self.assertEqual(s.part("p_stroke", stroke_shape, material="m", order=2), "p_stroke")
        self.assertEqual(s.part("p_ellipse", ellipse_shape, material="m", order=3, visible=False), "p_ellipse")
        self.assertEqual(s.part("p_stamp", stamp_shape, order=4, clip_to="p_poly"), "p_stamp")

        ov_shape = bs.shape_poly([(1, 1), (5, 1), (5, 5)])
        ov = bs.part_override("p_poly", shape=ov_shape)
        ov_shape["points"][0][0] = 999.0
        clip = s.clip("idle")
        clip.frame(100, overrides=[ov])

        # Mutating caller inputs (including nested lists/dicts) after adding does not mutate Sprite
        poly_shape["kind"] = "mutated"
        poly_shape["points"][0][0] = 999.0
        poly_shape["points"].append([1.0, 2.0])
        stroke_shape["stroke_points"][0][2] = 99.0
        stamp_rows.append("BB")
        stamp_legend["A"] = "mutated"
        stamp_shape["rows"][0] = "XX"
        stamp_shape["legend"]["A"] = "mutated"
        out_spec["width"] = 99.0
        shade_spec["lit_depth"] = 99.0
        ov["shape"]["points"][0][0] = 888.0

        # Mutating Sprite.to_dict() output does not mutate internal Sprite state
        snapshot = s.to_dict()
        snapshot["parts"][0]["shape"]["points"][0][0] = 777.0
        snapshot["clips"][0]["frames"][0]["overrides"][0]["shape"]["points"][0][0] = 666.0
        snapshot["clips"][0]["frames"].clear()

        doc = s.to_dict()
        parts = {p["id"]: p for p in doc["parts"]}
        self.assertEqual(parts["p_poly"]["shape"]["kind"], "poly")
        self.assertEqual(parts["p_poly"]["shape"]["points"], [[4.0, 4.0], [12.0, 4.0], [12.0, 12.0], [4.0, 12.0]])
        self.assertEqual(parts["p_poly"]["bone"], "root")
        self.assertEqual(parts["p_poly"]["material"], "m")
        self.assertEqual(parts["p_poly"]["outline"], {"width": 1.0, "color": "ink"})
        self.assertEqual(parts["p_poly"]["shade"], {"lit_depth": 1.0, "shade_depth": 1.0})
        self.assertTrue(parts["p_poly"]["trim_orphans"])
        self.assertEqual(parts["p_stroke"]["shape"]["stroke_points"][0][2], 1.5)
        self.assertEqual(parts["p_ellipse"]["shape"]["kind"], "ellipse")
        self.assertFalse(parts["p_ellipse"]["visible"])
        self.assertEqual(parts["p_stamp"]["shape"]["rows"], ["AA", "AA"])
        self.assertEqual(parts["p_stamp"]["shape"]["legend"], {"A": "accent"})
        self.assertEqual(parts["p_stamp"]["clip_to"], "p_poly")
        self.assertNotIn("material", parts["p_stamp"])
        self.assertEqual(
            doc["clips"][0]["frames"][0]["overrides"][0]["shape"]["points"],
            [[1.0, 1.0], [5.0, 1.0], [5.0, 5.0]],
        )

    def test_spring_chains_max_bend_deg_clamping_and_validation(self) -> None:
        lengths = [10.0, 12.0, 14.0]
        gravity = (0.0, 220.0)
        dx0, dy0 = 0.0, 1.0

        # Periodic spring chain: strong wind exceeds 20 deg unclamped, stays <= 20 deg clamped
        wind_fn = lambda p: (650.0 * math.sin(2.0 * math.pi * p), -80.0 * math.cos(2.0 * math.pi * p))
        anchor_fn = lambda p: (50.0 + 8.0 * math.cos(2.0 * math.pi * p), 40.0 + 4.0 * math.sin(2.0 * math.pi * p))

        unclamped_p = bs.periodic_spring_chain(
            anchor_fn, lengths, n_frames=8, dt=0.08, gravity=gravity, wind_fn=wind_fn
        )
        self.assertGreater(_max_joint_bend_deg(self, unclamped_p, lengths, dx0, dy0), 25.0)

        clamped_p = bs.periodic_spring_chain(
            anchor_fn, lengths, n_frames=8, dt=0.08, gravity=gravity, wind_fn=wind_fn, max_bend_deg=20.0
        )
        self.assertEqual(len(clamped_p), 8)
        self.assertLessEqual(_max_joint_bend_deg(self, clamped_p, lengths, dx0, dy0), 20.0 + 1e-6)
        seam_dist = math.hypot(clamped_p[-1][-1][0] - clamped_p[0][-1][0], clamped_p[-1][-1][1] - clamped_p[0][-1][1])
        interior_max = max(
            math.hypot(clamped_p[i + 1][-1][0] - clamped_p[i][-1][0], clamped_p[i + 1][-1][1] - clamped_p[i][-1][1])
            for i in range(7)
        )
        self.assertLessEqual(seam_dist, interior_max * 1.5 + 0.5)

        # Damped spring chain: sharp lunge + strong wind clamped to 15 deg
        anchors = [(20.0, 20.0), (50.0, 20.0), (80.0, 20.0), (80.0, 20.0), (80.0, 20.0)]
        unclamped_d = bs.damped_spring_chain(
            anchors, lengths, dt=0.08, gravity=gravity, wind=(-500.0, 0.0)
        )
        self.assertGreater(_max_joint_bend_deg(self, unclamped_d, lengths, dx0, dy0), 20.0)

        clamped_d = bs.damped_spring_chain(
            anchors, lengths, dt=0.08, gravity=gravity, wind=(-500.0, 0.0), max_bend_deg=15.0
        )
        self.assertEqual(len(clamped_d), len(anchors))
        self.assertLessEqual(_max_joint_bend_deg(self, clamped_d, lengths, dx0, dy0), 15.0 + 1e-6)

        # Boundary values: 0 deg locks chain straight along gravity; 180 deg succeeds
        zero_bend = bs.damped_spring_chain(
            anchors, lengths, dt=0.08, gravity=gravity, wind=(-500.0, 0.0), max_bend_deg=0.0
        )
        self.assertLessEqual(_max_joint_bend_deg(self, zero_bend, lengths, dx0, dy0), 1e-6)
        full_bend = bs.periodic_spring_chain(
            anchor_fn, lengths, n_frames=4, dt=0.08, gravity=gravity, max_bend_deg=180.0
        )
        self.assertEqual(len(full_bend), 4)

        # Invalid max_bend_deg values raise ValueError
        for bad in (-0.1, 180.1, float("nan"), float("inf"), float("-inf")):
            with self.assertRaises(ValueError):
                bs.periodic_spring_chain(anchor_fn, lengths, n_frames=4, max_bend_deg=bad)
            with self.assertRaises(ValueError):
                bs.damped_spring_chain(anchors, lengths, max_bend_deg=bad)
            with self.assertRaises(ValueError):
                bs.damped_spring_chain([], lengths, max_bend_deg=bad)

    def test_spring_chains_floor_y_clamping_and_validation(self) -> None:
        lengths = [15.0, 15.0, 15.0]
        floor_y = 60.0
        gravity = (-60.0, 260.0)

        # Periodic spring chain near floor: unclamped goes below floor_y, clamped stays <= floor_y
        anchor_fn = lambda p: (50.0, 48.0 + 3.0 * math.sin(2.0 * math.pi * p))
        unclamped_p = bs.periodic_spring_chain(anchor_fn, lengths, n_frames=8, dt=0.08, gravity=gravity)
        self.assertTrue(any(pt[1] > floor_y + 10.0 for pose in unclamped_p for pt in pose))

        clamped_p = bs.periodic_spring_chain(
            anchor_fn, lengths, n_frames=8, dt=0.08, gravity=gravity, floor_y=floor_y
        )
        self.assertEqual(len(clamped_p), 8)
        for pose in clamped_p:
            for pt in pose:
                self.assertLessEqual(pt[1], floor_y + 1e-6)
            for i in range(1, len(pose)):
                seg_len = math.hypot(pose[i][0] - pose[i - 1][0], pose[i][1] - pose[i - 1][1])
                self.assertAlmostEqual(seg_len, lengths[i - 1], places=5)

        # Damped spring chain: frame 0 (auto rest pose) and all frames obey floor_y with exact lengths
        anchors = [(50.0, 50.0), (58.0, 52.0), (66.0, 54.0), (66.0, 50.0)]
        clamped_d = bs.damped_spring_chain(
            anchors, lengths, dt=0.08, gravity=gravity, floor_y=floor_y
        )
        self.assertEqual(len(clamped_d), len(anchors))
        for pose in clamped_d:
            for pt in pose:
                self.assertLessEqual(pt[1], floor_y + 1e-6)
            for i in range(1, len(pose)):
                seg_len = math.hypot(pose[i][0] - pose[i - 1][0], pose[i][1] - pose[i - 1][1])
                self.assertAlmostEqual(seg_len, lengths[i - 1], places=5)

        # Anchor already below floor_y: within L reaches floor_y, beyond L points straight up
        below_near = bs.damped_spring_chain([(50.0, 68.0), (50.0, 68.0)], [15.0], gravity=(0.0, 220.0), floor_y=60.0)
        self.assertAlmostEqual(below_near[0][1][1], 60.0, places=5)
        self.assertAlmostEqual(
            math.hypot(below_near[0][1][0] - 50.0, below_near[0][1][1] - 68.0), 15.0, places=5
        )
        below_far = bs.damped_spring_chain([(50.0, 90.0), (50.0, 90.0)], [15.0], gravity=(0.0, 220.0), floor_y=60.0)
        self.assertAlmostEqual(below_far[0][1][0], 50.0, places=5)
        self.assertAlmostEqual(below_far[0][1][1], 75.0, places=5)
        self.assertAlmostEqual(below_far[1][1][0], 50.0, places=5)
        self.assertAlmostEqual(below_far[1][1][1], 75.0, places=5)

        # Non-finite floor_y raises ValueError
        for bad in (float("nan"), float("inf"), float("-inf")):
            with self.assertRaises(ValueError):
                bs.periodic_spring_chain(anchor_fn, lengths, n_frames=4, floor_y=bad)
            with self.assertRaises(ValueError):
                bs.damped_spring_chain(anchors, lengths, floor_y=bad)
            with self.assertRaises(ValueError):
                bs.damped_spring_chain([], lengths, floor_y=bad)

    def test_spring_chains_simultaneous_bend_and_floor_feasibility(self) -> None:
        lengths = [10.0, 10.0]
        gravity = (0.0, 220.0)
        dx0, dy0 = 0.0, 1.0
        floor_y = 10.0
        max_bend_deg = 45.0

        # Seg 1 angled 45 deg right from downward gravity puts joint 1 at (7.071, 7.071).
        # Seg 2 aiming left of vertical gets bend-clamped to 90 deg, then hits floor_y=10.
        # Only the right floor intersection (17.03 deg) lies inside [0, 90] deg; both clamps must hold.
        p1 = (10.0 * math.cos(math.radians(45.0)), 10.0 * math.sin(math.radians(45.0)))
        init_pose = [(0.0, 0.0), p1, (p1[0] - 2.0, p1[1] + 10.0)]
        feasible_d = bs.damped_spring_chain(
            anchors=[(0.0, 0.0), (0.0, 0.0)],
            lengths=lengths,
            dt=0.08,
            gravity=gravity,
            wind=(260.0, 0.0),
            initial_pose=init_pose,
            max_bend_deg=max_bend_deg,
            floor_y=floor_y,
        )
        self.assertLessEqual(_max_joint_bend_deg(self, feasible_d, lengths, dx0, dy0), max_bend_deg + 1e-6)
        self.assertTrue(all(pt[1] <= floor_y + 1e-6 for pose in feasible_d for pt in pose))
        self.assertAlmostEqual(feasible_d[0][2][1], floor_y, places=5)

        # Dynamic periodic motion where unclamped goes below floor_y=10, while clamped satisfies both constraints.
        anchor_fn = lambda p: (3.0 * math.cos(2.0 * math.pi * p), -7.5)
        wind_fn = lambda p: (80.0 * math.sin(2.0 * math.pi * p), 0.0)
        unclamped_p = bs.periodic_spring_chain(
            anchor_fn=anchor_fn,
            lengths=lengths,
            n_frames=8,
            dt=0.08,
            gravity=gravity,
            wind_fn=wind_fn,
            max_bend_deg=max_bend_deg,
        )
        self.assertGreater(max(pt[1] for pose in unclamped_p for pt in pose), floor_y + 2.0)

        dyn_p = bs.periodic_spring_chain(
            anchor_fn=anchor_fn,
            lengths=lengths,
            n_frames=8,
            dt=0.08,
            gravity=gravity,
            wind_fn=wind_fn,
            max_bend_deg=max_bend_deg,
            floor_y=floor_y,
        )
        self.assertLessEqual(_max_joint_bend_deg(self, dyn_p, lengths, dx0, dy0), max_bend_deg + 1e-6)
        self.assertTrue(all(pt[1] <= floor_y + 1e-6 for pose in dyn_p for pt in pose))

        # When no angle inside the bend cone can stay above floor_y, fall back to floor_y with exact lengths.
        infeasible = bs.damped_spring_chain(
            anchors=[(0.0, 0.0), (0.0, 0.0)],
            lengths=lengths,
            dt=0.08,
            gravity=gravity,
            max_bend_deg=max_bend_deg,
            floor_y=floor_y,
        )
        for pose in infeasible:
            for pt in pose:
                self.assertLessEqual(pt[1], floor_y + 1e-6)
            for i in range(1, len(pose)):
                self.assertAlmostEqual(
                    math.hypot(pose[i][0] - pose[i - 1][0], pose[i][1] - pose[i - 1][1]),
                    lengths[i - 1],
                    places=5,
                )

    def test_periodic_spring_chain_convergence_phase_caching_and_return_vel(self) -> None:
        lengths = [12.0, 12.0, 12.0]
        n_frames = 8
        substeps = 6
        dt = 0.09
        anchor_calls = 0
        wind_calls = 0

        def anchor_fn(p: float) -> tuple[float, float]:
            nonlocal anchor_calls
            anchor_calls += 1
            return (50.0, 50.0 + 3.0 * math.sin(2.0 * math.pi * p))

        def wind_fn(p: float) -> tuple[float, float]:
            nonlocal wind_calls
            wind_calls += 1
            return (0.0, 0.0)

        poses, vels = bs.periodic_spring_chain(
            anchor_fn=anchor_fn,
            lengths=lengths,
            n_frames=n_frames,
            dt=dt,
            wind_fn=wind_fn,
            substeps=substeps,
            return_vel=True,
        )
        # Phase caching evaluates anchor_fn and wind_fn exactly once per period substep.
        self.assertEqual(anchor_calls, n_frames * substeps)
        self.assertEqual(wind_calls, n_frames * substeps)
        self.assertEqual(len(poses), n_frames)
        self.assertEqual(len(vels), n_frames)

        # Compare against the fully converged limit cycle (64 fixed warmup cycles) to verify seam jump.
        ref_poses = bs.periodic_spring_chain(
            anchor_fn=lambda p: (50.0, 50.0 + 3.0 * math.sin(2.0 * math.pi * p)),
            lengths=lengths,
            n_frames=n_frames,
            dt=dt,
            warmup_cycles=64,
            max_warmup_cycles=64,
            tol=0.0,
            substeps=substeps,
        )
        seam_dist = math.hypot(poses[-1][-1][0] - poses[0][-1][0], poses[-1][-1][1] - poses[0][-1][1])
        interior_max = max(
            math.hypot(poses[i + 1][-1][0] - poses[i][-1][0], poses[i + 1][-1][1] - poses[i][-1][1])
            for i in range(n_frames - 1)
        )
        self.assertLessEqual(seam_dist, interior_max * 1.5 + 0.5)

        seam_jump = max(
            math.hypot(poses[f][i][0] - ref_poses[f][i][0], poses[f][i][1] - ref_poses[f][i][1])
            for f in range(n_frames)
            for i in range(len(lengths) + 1)
        )
        self.assertLess(seam_jump, 1e-2)

        # Verify default 8-cycle warmup without auto-convergence had larger drift (> 0.05 px).
        unconverged = bs.periodic_spring_chain(
            anchor_fn=lambda p: (50.0, 50.0 + 3.0 * math.sin(2.0 * math.pi * p)),
            lengths=lengths,
            n_frames=n_frames,
            dt=dt,
            warmup_cycles=8,
            max_warmup_cycles=8,
            tol=0.0,
            substeps=substeps,
        )
        old_drift = max(
            math.hypot(unconverged[0][i][0] - ref_poses[0][i][0], unconverged[0][i][1] - ref_poses[0][i][1])
            for i in range(len(lengths) + 1)
        )
        self.assertGreater(old_drift, 0.05)

        # Velocity handoff from periodic_spring_chain into damped_spring_chain.
        anchors = [(50.0, 50.0 + 3.0 * math.sin(2.0 * math.pi * (f / float(n_frames)))) for f in range(4)]
        d_poses, d_vels = bs.damped_spring_chain(
            anchors=anchors,
            lengths=lengths,
            dt=dt,
            initial_pose=poses[0],
            initial_vel=vels[0],
            substeps=substeps,
            return_vel=True,
        )
        self.assertEqual(len(d_poses), 4)
        self.assertEqual(len(d_vels), 4)
        self.assertEqual(d_poses[0], poses[0])
        self.assertEqual(d_vels[0], vels[0])
        # Frame 1 handed off with velocity stays close to periodic frame 1 and preserves segment lengths.
        handoff_err = max(
            math.hypot(d_poses[1][i][0] - poses[1][i][0], d_poses[1][i][1] - poses[1][i][1])
            for i in range(len(lengths) + 1)
        )
        self.assertLess(handoff_err, 0.5)
        for pose in d_poses:
            for i in range(1, len(pose)):
                self.assertAlmostEqual(
                    math.hypot(pose[i][0] - pose[i - 1][0], pose[i][1] - pose[i - 1][1]),
                    lengths[i - 1],
                    places=5,
                )

        # Empty damped_spring_chain honors return_vel.
        self.assertEqual(bs.damped_spring_chain([], lengths, return_vel=True), ([], []))

        # Parameter validation.
        for bad_tol in (-1e-3, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                bs.periodic_spring_chain(anchor_fn, lengths, n_frames=4, tol=bad_tol)
        with self.assertRaises(ValueError):
            bs.periodic_spring_chain(anchor_fn, lengths, n_frames=4, warmup_cycles=-1)
        with self.assertRaises(ValueError):
            bs.periodic_spring_chain(anchor_fn, lengths, n_frames=4, max_warmup_cycles=-1)

    def test_scalar_spring_crank_nicolson_and_per_frame_bounds(self) -> None:
        # Analytical harmonic step response for k=380, c=15, dt=0.08, x0=0, v0=0, target=1.
        k = 380.0
        c = 15.0
        dt = 0.08
        omega_n = math.sqrt(k)
        zeta = c / (2.0 * omega_n)
        omega_d = omega_n * math.sqrt(1.0 - zeta * zeta)
        exact_frames = [
            1.0
            - math.exp(-zeta * omega_n * (i * dt))
            * (math.cos(omega_d * (i * dt)) + (zeta / math.sqrt(1.0 - zeta * zeta)) * math.sin(omega_d * (i * dt)))
            for i in range(12)
        ]
        exact_peak = max(exact_frames)  # ~1.2583

        vals = bs.scalar_spring(
            targets=[1.0] * 12,
            dt=dt,
            stiffness=k,
            damping=c,
            loop=False,
            initial_value=0.0,
            substeps=6,
        )
        self.assertEqual(len(vals), 12)
        self.assertAlmostEqual(max(vals), exact_peak, delta=0.02)
        self.assertGreater(max(vals), 1.24)

        # Per-frame sequence min_value / max_value on non-looping and looping springs.
        min_seq = [-0.5, -1.0, -2.0, -3.0, -1.5, -0.5]
        max_seq = [0.5, 1.5, 2.5, 2.0, 1.0, 0.5]
        non_loop = bs.scalar_spring(
            targets=[0.0, 20.0, 20.0, -20.0, -20.0, 0.0],
            dt=0.1,
            stiffness=80.0,
            damping=4.0,
            loop=False,
            initial_value=2.0,
            min_value=min_seq,
            max_value=max_seq,
        )
        self.assertEqual(len(non_loop), 6)
        self.assertAlmostEqual(non_loop[0], max_seq[0], places=6)
        for i, v in enumerate(non_loop):
            self.assertGreaterEqual(v, min_seq[i] - 1e-9)
            self.assertLessEqual(v, max_seq[i] + 1e-9)

        loop_vals = bs.scalar_spring(
            targets=lambda p: 15.0 * math.sin(2.0 * math.pi * p),
            n_frames=6,
            dt=0.08,
            stiffness=60.0,
            damping=3.0,
            loop=True,
            min_value=min_seq,
            max_value=max_seq,
        )
        self.assertEqual(len(loop_vals), 6)
        for i, v in enumerate(loop_vals):
            self.assertGreaterEqual(v, min_seq[i] - 1e-9)
            self.assertLessEqual(v, max_seq[i] + 1e-9)

        # Validation rejects mismatched lengths, min > max, non-finite values, and str/bytes.
        with self.assertRaises(ValueError):
            bs.scalar_spring([0.0] * 6, min_value=[-1.0] * 5)
        with self.assertRaises(ValueError):
            bs.scalar_spring([0.0] * 6, max_value=[1.0] * 7)
        with self.assertRaises(ValueError):
            bs.scalar_spring([0.0] * 4, min_value=[0.0, 2.0, 0.0, 0.0], max_value=[1.0, 1.0, 1.0, 1.0])
        with self.assertRaises(ValueError):
            bs.scalar_spring([0.0] * 4, min_value=[0.0, float("nan"), 0.0, 0.0])
        with self.assertRaises(TypeError):
            bs.scalar_spring([0.0] * 4, min_value="0123")  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            bs.scalar_spring([0.0] * 4, max_value=b"0123")  # type: ignore[arg-type]

    def test_ribbon_polygon_sharp_endpoints_deduplicated(self) -> None:
        chain = [(0.0, 0.0), (10.0, 0.0), (20.0, 0.0), (30.0, 0.0)]
        both_sharp = bs.ribbon_polygon(chain, [0.0, 4.0, 2.0, 0.0])
        self.assertEqual(len(both_sharp), 6)
        self.assertEqual(len(set(both_sharp)), 6)
        for i in range(len(both_sharp)):
            self.assertNotEqual(both_sharp[i], both_sharp[(i + 1) % len(both_sharp)])
        self.assertEqual(both_sharp[0], (0.0, 0.0))
        self.assertEqual(both_sharp[3], (30.0, 0.0))

        # Winding orientation matches non-zero-width ribbon.
        def _signed_area(pts: list[tuple[float, float]]) -> float:
            return 0.5 * sum(
                pts[i][0] * pts[(i + 1) % len(pts)][1] - pts[(i + 1) % len(pts)][0] * pts[i][1]
                for i in range(len(pts))
            )

        full_ribbon = bs.ribbon_polygon(chain, [1.0, 4.0, 2.0, 1.0])
        self.assertEqual(len(full_ribbon), 8)
        self.assertGreater(_signed_area(both_sharp) * _signed_area(full_ribbon), 0.0)

        tip_only = bs.ribbon_polygon(chain, [3.0, 4.0, 2.0, 0.0])
        self.assertEqual(len(tip_only), 7)
        self.assertEqual(len(set(tip_only)), 7)

        start_only = bs.ribbon_polygon(chain, [0.0, 4.0, 2.0, 3.0])
        self.assertEqual(len(start_only), 7)
        self.assertEqual(len(set(start_only)), 7)

    def test_sprite_max_colors_serialization_and_validation(self) -> None:
        default_sp = bs.Sprite("mc_default", 32, 32, (16, 28), mode="pixel")
        self.assertIsNone(default_sp.max_colors)
        self.assertNotIn("max_colors", default_sp.to_dict())

        capped_sp = bs.Sprite("mc_16", 32, 32, (16, 28), mode="pixel", max_colors=16)
        self.assertEqual(capped_sp.max_colors, 16)
        self.assertEqual(capped_sp.to_dict().get("max_colors"), 16)

        for bad in (0, -1, False, True):
            with self.assertRaises(ValueError):
                bs.Sprite("mc_bad", 32, 32, (16, 28), mode="pixel", max_colors=bad)  # type: ignore[arg-type]

    def test_non_finite_coordinates_rejected_in_constructors_and_to_json(self) -> None:
        for bad in (float("nan"), float("inf"), float("-inf")):
            with self.assertRaises(ValueError):
                bs.shape_poly([(0.0, 0.0), (bad, 1.0), (1.0, 1.0)])
            with self.assertRaises(ValueError):
                bs.shape_poly([(0.0, 0.0), (1.0, 0.0), (1.0, 1.0)], normal=(bad, 1.0))
            with self.assertRaises(ValueError):
                bs.shape_stroke([(0.0, 0.0, bad), (5.0, 0.0, 1.0)])
            with self.assertRaises(ValueError):
                bs.shape_ellipse((bad, 0.0), (4.0, 4.0))
            with self.assertRaises(ValueError):
                bs.shape_stamp((0.0, bad), ["A"])
            with self.assertRaises(ValueError):
                bs.outline(bad, "ink")
            with self.assertRaises(ValueError):
                bs.outline(1.0, "ink", miter_limit=bad)
            with self.assertRaises(ValueError):
                bs.shade(bad, 1.0)
            with self.assertRaises(ValueError):
                bs.box("hit", bad, 0.0, 10.0, 10.0)
            with self.assertRaises(ValueError):
                bs.socket_override("foot", 0.0, bad)
            with self.assertRaises(ValueError):
                bs.Sprite("bad_pivot", 32, 32, (bad, 28.0))
            with self.assertRaises(ValueError):
                bs.Sprite("bad_light", 32, 32, (16.0, 28.0), light_dir=(0.0, bad))

            sp = bs.Sprite("nf_test", 32, 32, (16.0, 28.0))
            with self.assertRaises(ValueError):
                sp.bone("root", at=(bad, 0.0))
            with self.assertRaises(ValueError):
                sp.bone("root", at=(0.0, 0.0), rot_deg=bad)
            with self.assertRaises(ValueError):
                sp.socket("s", at=(0.0, bad))
            with self.assertRaises(ValueError):
                sp.clip("walk", travel_px=bad)

            cl = sp.clip("idle")
            with self.assertRaises(ValueError):
                cl.frame(100, bones={"root": (bad, 0.0, 0.0)})
            with self.assertRaises(ValueError):
                cl.frame(100, bones=[{"bone": "root", "x": 0.0, "y": bad, "rot_deg": 0.0}])
            with self.assertRaises(ValueError):
                cl.frame(100, boxes=[{"tag": "hit", "x": 0.0, "y": 0.0, "w": bad, "h": 4.0}])
            with self.assertRaises(ValueError):
                cl.frame(100, sockets=[{"name": "s", "x": 0.0, "y": 0.0, "rot_deg": bad}])
            with self.assertRaises(ValueError):
                cl.contact("foot", 0, 0, bad)

            # Raw dict injection is still blocked by allow_nan=False in Sprite.to_json().
            raw_sp = bs.Sprite("raw_nan", 32, 32, (16.0, 28.0))
            raw_sp._parts.append({"id": "p", "order": 0, "visible": True, "shape": {"kind": "poly", "points": [[bad, 0.0]]}})
            with self.assertRaises(ValueError):
                raw_sp.to_json()
            with self.assertRaises(ValueError):
                raw_sp.to_json(compact=True)

    def test_scalar_spring_return_vel_handoff_loop_and_oneshot(self) -> None:
        self.assertEqual(bs.scalar_spring([], return_vel=True), ([], []))

        # One-shot velocity handoff matches an uninterrupted integration exactly.
        targets = [0.0, 12.0, 12.0, 12.0, -4.0, -4.0, 6.0, 6.0, 0.0, 0.0]
        full_vals, full_vels = bs.scalar_spring(
            targets, dt=0.08, stiffness=45.0, damping=5.0, loop=False, initial_value=0.0, return_vel=True
        )
        self.assertEqual(len(full_vals), len(targets))
        self.assertEqual(len(full_vels), len(targets))

        vals1, vels1 = bs.scalar_spring(
            targets[:5], dt=0.08, stiffness=45.0, damping=5.0, loop=False, initial_value=0.0, return_vel=True
        )
        vals2, vels2 = bs.scalar_spring(
            targets[4:],
            dt=0.08,
            stiffness=45.0,
            damping=5.0,
            loop=False,
            initial_value=vals1[-1],
            initial_vel=vels1[-1],
            return_vel=True,
        )
        for v_got, v_exp in zip(vals2, full_vals[4:]):
            self.assertAlmostEqual(v_got, v_exp, places=6)
        for vel_got, vel_exp in zip(vels2, full_vels[4:]):
            self.assertAlmostEqual(vel_got, vel_exp, places=6)

        # Looping spring returns velocities that continue smoothly across the loop seam into one-shot.
        n_frames = 8
        fn = lambda p: 10.0 * math.sin(2.0 * math.pi * p)
        loop_vals, loop_vels = bs.scalar_spring(
            fn, n_frames=n_frames, dt=0.08, stiffness=40.0, damping=4.0, loop=True, return_vel=True
        )
        self.assertEqual(len(loop_vals), n_frames)
        self.assertEqual(len(loop_vels), n_frames)
        self.assertGreater(abs(loop_vels[-1]), 1.0)

        cont_targets = [fn(7.0 / n_frames), fn(0.0), fn(1.0 / n_frames)]
        cont_with_vel, cont_vels = bs.scalar_spring(
            cont_targets,
            dt=0.08,
            stiffness=40.0,
            damping=4.0,
            loop=False,
            initial_value=loop_vals[-1],
            initial_vel=loop_vels[-1],
            return_vel=True,
        )
        cont_zero_vel = bs.scalar_spring(
            cont_targets,
            dt=0.08,
            stiffness=40.0,
            damping=4.0,
            loop=False,
            initial_value=loop_vals[-1],
            initial_vel=0.0,
        )
        self.assertEqual(len(cont_vels), 3)
        self.assertAlmostEqual(cont_with_vel[0], loop_vals[-1], places=6)
        self.assertAlmostEqual(cont_vels[0], loop_vels[-1], places=6)
        # Continuing with the loop's ending velocity tracks frame 0 closely (much better than zero velocity).
        err_with_vel = abs(cont_with_vel[1] - loop_vals[0])
        err_zero_vel = abs(cont_zero_vel[1] - loop_vals[0])
        self.assertLess(err_with_vel, 0.25)
        self.assertLess(err_with_vel * 5.0, err_zero_vel)

    def test_scalar_spring_loop_auto_convergence_and_validation(self) -> None:
        targets = [0.0, -4.0, 0.0, 4.0]
        dt = 0.15
        stiffness = 120.0
        damping = 0.5
        period_dur = dt * len(targets)

        vals, vels = bs.scalar_spring(
            targets,
            dt=dt,
            stiffness=stiffness,
            damping=damping,
            loop=True,
            return_vel=True,
        )
        next_vals, next_vels = bs.scalar_spring(
            [*targets, targets[0]],
            dt=dt,
            stiffness=stiffness,
            damping=damping,
            loop=False,
            initial_value=vals[0],
            initial_vel=vels[0],
            return_vel=True,
        )
        self.assertLessEqual(abs(next_vals[-1] - vals[0]), 1e-4)
        self.assertLessEqual(abs(next_vels[-1] - vels[0]) * period_dur, 1e-4)

        # Fixed 8 warmup cycles without auto-convergence fails to settle this lightly damped spring.
        fixed_vals, fixed_vels = bs.scalar_spring(
            targets,
            dt=dt,
            stiffness=stiffness,
            damping=damping,
            loop=True,
            warmup_cycles=8,
            max_warmup_cycles=8,
            tol=0.0,
            return_vel=True,
        )
        fixed_next, _ = bs.scalar_spring(
            [*targets, targets[0]],
            dt=dt,
            stiffness=stiffness,
            damping=damping,
            loop=False,
            initial_value=fixed_vals[0],
            initial_vel=fixed_vels[0],
            return_vel=True,
        )
        self.assertGreater(abs(fixed_next[-1] - fixed_vals[0]), 0.05)

        # Sequence dt also auto-converges across one extra period.
        dt_seq = [0.12, 0.18, 0.12, 0.18]
        seq_vals, seq_vels = bs.scalar_spring(
            targets,
            dt=dt_seq,
            stiffness=stiffness,
            damping=damping,
            loop=True,
            return_vel=True,
        )
        seq_next_vals, seq_next_vels = bs.scalar_spring(
            [*targets, targets[0]],
            dt=dt_seq,
            stiffness=stiffness,
            damping=damping,
            loop=False,
            initial_value=seq_vals[0],
            initial_vel=seq_vels[0],
            return_vel=True,
        )
        self.assertLessEqual(abs(seq_next_vals[-1] - seq_vals[0]), 1e-3)
        self.assertLessEqual(abs(seq_next_vels[-1] - seq_vels[0]) * sum(dt_seq), 1e-3)

        # Parameter validation for warmup_cycles, max_warmup_cycles, and tol.
        with self.assertRaises(ValueError):
            bs.scalar_spring(targets, loop=True, warmup_cycles=-1)
        with self.assertRaises(ValueError):
            bs.scalar_spring(targets, loop=True, max_warmup_cycles=-1)
        for bad_tol in (-1e-4, float("nan"), float("inf"), float("-inf")):
            with self.assertRaises(ValueError):
                bs.scalar_spring(targets, loop=True, tol=bad_tol)

    def test_damped_spring_chain_initial_pose_frame0_lengths_and_clamps(self) -> None:
        lengths = [10.0, 12.0, 14.0]
        gravity = (0.0, 220.0)
        dx0, dy0 = 0.0, 1.0

        # Shifted initial_pose far from anchors[0] with sharp bends and floor violation.
        shifted_pose = [(0.0, 0.0), (15.0, -20.0), (-30.0, 90.0), (120.0, 150.0)]

        # Check exact segment lengths and max_bend_deg on frame 0 when floor is below chain.
        bend_chain = bs.damped_spring_chain(
            anchors=[(50.0, 20.0), (54.0, 20.0)],
            lengths=lengths,
            dt=0.08,
            gravity=gravity,
            initial_pose=shifted_pose,
            max_bend_deg=25.0,
            floor_y=100.0,
        )
        self.assertEqual(bend_chain[0][0], (50.0, 20.0))
        self.assertLessEqual(_max_joint_bend_deg(self, [bend_chain[0]], lengths, dx0, dy0, places=6), 25.0 + 1e-6)
        self.assertTrue(all(pt[1] <= 100.0 + 1e-6 for pt in bend_chain[0]))

        # Check exact segment lengths and floor_y clamp on frame 0 when anchor is close to floor.
        floor_y = 58.0
        floor_chain = bs.damped_spring_chain(
            anchors=[(50.0, 42.0), (54.0, 42.0)],
            lengths=lengths,
            dt=0.08,
            gravity=gravity,
            initial_pose=shifted_pose,
            max_bend_deg=25.0,
            floor_y=floor_y,
        )
        self.assertEqual(floor_chain[0][0], (50.0, 42.0))
        for i in range(1, len(floor_chain[0])):
            seg_len = math.hypot(
                floor_chain[0][i][0] - floor_chain[0][i - 1][0],
                floor_chain[0][i][1] - floor_chain[0][i - 1][1],
            )
            self.assertAlmostEqual(seg_len, lengths[i - 1], delta=1e-6)
        self.assertTrue(all(pt[1] <= floor_y + 1e-6 for pt in floor_chain[0]))

        # An already-valid initial_pose starting at anchors[0] is preserved unchanged on frame 0.
        a0 = (50.0, 20.0)
        ang1 = math.radians(90.0 - 10.0)  # 10 deg from +Y
        ang2 = math.radians(90.0 + 5.0)   # 15 deg bend from seg 1
        ang3 = math.radians(90.0 - 5.0)   # 10 deg bend from seg 2
        p1 = (a0[0] + math.cos(ang1) * lengths[0], a0[1] + math.sin(ang1) * lengths[0])
        p2 = (p1[0] + math.cos(ang2) * lengths[1], p1[1] + math.sin(ang2) * lengths[1])
        p3 = (p2[0] + math.cos(ang3) * lengths[2], p2[1] + math.sin(ang3) * lengths[2])
        valid_pose = [a0, p1, p2, p3]

        preserved = bs.damped_spring_chain(
            anchors=[a0, (55.0, 20.0)],
            lengths=lengths,
            dt=0.08,
            gravity=gravity,
            initial_pose=valid_pose,
            max_bend_deg=25.0,
            floor_y=100.0,
        )
        for got, exp in zip(preserved[0], valid_pose):
            self.assertAlmostEqual(got[0], exp[0], places=12)
            self.assertAlmostEqual(got[1], exp[1], places=12)

    def test_damped_spring_chain_wind_interpolation_from_frame0(self) -> None:
        anchors = [(0.0, 0.0)] * 4
        lengths = [10.0, 12.0]
        gravity = (0.0, 220.0)

        # Constant tuple wind matches constant sequence and callable wind identically.
        const_tuple = bs.damped_spring_chain(
            anchors, lengths, dt=0.08, gravity=gravity, wind=(500.0, 0.0)
        )
        const_seq = bs.damped_spring_chain(
            anchors, lengths, dt=0.08, gravity=gravity, wind=[(500.0, 0.0)] * 4
        )
        const_fn = bs.damped_spring_chain(
            anchors, lengths, dt=0.08, gravity=gravity, wind=lambda _fi: (500.0, 0.0)
        )
        self.assertEqual(const_tuple, const_seq)
        self.assertEqual(const_tuple, const_fn)

        zero_wind = bs.damped_spring_chain(
            anchors, lengths, dt=0.08, gravity=gravity, wind=(0.0, 0.0)
        )

        # Frame-0 wind pulse (wind[0] != 0, wind[1:] == 0) moves the chain on frame 1
        # for both sequence and callable wind, interpolated below full constant wind.
        pulse_seq = bs.damped_spring_chain(
            anchors,
            lengths,
            dt=0.08,
            gravity=gravity,
            wind=[(500.0, 0.0), (0.0, 0.0), (0.0, 0.0), (0.0, 0.0)],
        )
        pulse_fn = bs.damped_spring_chain(
            anchors,
            lengths,
            dt=0.08,
            gravity=gravity,
            wind=lambda fi: (500.0, 0.0) if fi == 0 else (0.0, 0.0),
        )
        self.assertEqual(pulse_seq, pulse_fn)
        self.assertGreater(pulse_seq[1][-1][0], zero_wind[1][-1][0] + 0.1)
        self.assertLess(pulse_seq[1][-1][0], const_tuple[1][-1][0])

        # Ramping up from wind[0] == 0 to wind[1] == 500 stays between zero and constant wind on frame 1.
        ramp_seq = bs.damped_spring_chain(
            anchors,
            lengths,
            dt=0.08,
            gravity=gravity,
            wind=[(0.0, 0.0), (500.0, 0.0), (500.0, 0.0), (500.0, 0.0)],
        )
        self.assertGreater(ramp_seq[1][-1][0], zero_wind[1][-1][0] + 0.1)
        self.assertLess(ramp_seq[1][-1][0], const_tuple[1][-1][0])

        for chain in (const_tuple, pulse_seq, ramp_seq):
            for pose in chain:
                for i in range(1, len(pose)):
                    self.assertAlmostEqual(
                        math.hypot(pose[i][0] - pose[i - 1][0], pose[i][1] - pose[i - 1][1]),
                        lengths[i - 1],
                        places=5,
                    )

    def test_run_cli_pipes_json_over_stdin_without_temp_files(self) -> None:
        fake_proc = subprocess.CompletedProcess(args=[], returncode=0, stdout='{"ok": true}', stderr="")

        for sprite_name in ("hero", "pixel_knight-v1.2", "../bad", "dir/name", ""):
            sp = bs.Sprite(sprite_name, 32, 32, (16.0, 28.0))
            sp.clip("idle").frame(100)
            captured: list[tuple[list[str], str | None]] = []

            def _forbid_tempdir(*_args: object, **_kwargs: object) -> object:
                raise AssertionError("_run_cli must not create a temporary directory")

            def _fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                captured.append((list(cmd), kwargs.get("input")))  # type: ignore[arg-type]
                return fake_proc

            with (
                mock.patch.object(tempfile, "TemporaryDirectory", side_effect=_forbid_tempdir),
                mock.patch.object(bs, "resolve_binary", return_value=Path("/fake/sprite_author_native")),
                mock.patch.object(subprocess, "run", side_effect=_fake_run),
            ):
                sp.validate()
                sp.render("out.png", clip="idle", frame=0)
                sp.pack("out_dir")

            expected_json = sp.to_json(compact=True)
            self.assertEqual(len(captured), 3)
            for cmd, stdin_text in captured:
                self.assertEqual(cmd[2], "-")
                self.assertEqual(stdin_text, expected_json)

    def test_pack_documents_input_validation_errors(self) -> None:
        sp = bs.Sprite("tile", 16, 16, (8.0, 8.0), mode="pixel")
        sp.palette("c", "#447799")
        sp.material("m", base="c")
        sp.poly("p", [(2, 2), (14, 2), (14, 14), (2, 14)], "m")
        sp.clip("idle").frame(100)

        cases: list[tuple[str, type[Exception], object]] = [
            ("empty mapping", ValueError, lambda: bs.pack_documents({}, "out")),
            ("empty sequence", ValueError, lambda: bs.pack_documents([], "out")),
            ("bare Sprite", TypeError, lambda: bs.pack_documents(sp, "out")),  # type: ignore[arg-type]
            ("invalid sheet name", ValueError, lambda: bs.pack_documents({"tile": sp}, "out", name="../bad")),
            ("invalid filter", ValueError, lambda: bs.pack_documents({"tile": sp}, "out", filter="cubic")),
            ("invalid entry name", ValueError, lambda: bs.pack_documents([("../bad", sp)], "out")),
            ("duplicate entry name", ValueError, lambda: bs.pack_documents([("tile", sp), ("tile", sp)], "out")),
            ("unknown option key", ValueError, lambda: bs.pack_documents({"tile": (sp, {"bogus": 1})}, "out")),
            ("frame and frames", ValueError, lambda: bs.pack_documents({"tile": (sp, {"frame": 0, "frames": [0]})}, "out")),
            ("missing clip", ValueError, lambda: bs.pack_documents({"tile": (sp, {"clip": "missing"})}, "out")),
            ("frame out of range", ValueError, lambda: bs.pack_documents({"tile": (sp, {"frame": 3})}, "out")),
            ("invalid facing", ValueError, lambda: bs.pack_documents({"tile": (sp, {"facing": "up"})}, "out")),
            ("zero duration_ms", ValueError, lambda: bs.pack_documents({"tile": (sp, {"duration_ms": 0})}, "out")),
        ]
        for label, exc_type, fn in cases:
            with self.subTest(case=label):
                with self.assertRaises(exc_type):
                    fn()  # type: ignore[operator]

    def test_push_live_rpc_response_hardening(self) -> None:
        sp = bs.Sprite("rpc_test", 32, 32, (16.0, 28.0))
        sp.clip("idle").frame(100)

        def _call_with_chunks(chunks: list[bytes]) -> dict[str, object]:
            pending = list(chunks)

            class _FakeSocket:
                def __enter__(self) -> "_FakeSocket":
                    return self

                def __exit__(self, *_exc: object) -> None:
                    return None

                def sendall(self, _data: bytes) -> None:
                    return None

                def recv(self, _bufsize: int) -> bytes:
                    return pending.pop(0) if pending else b""

            with (
                mock.patch.object(sp, "validate", return_value={"ok": True}),
                mock.patch.object(socket, "create_connection", return_value=_FakeSocket()),
            ):
                return sp.push_live(port=7745)

        # Blood RpcResponse format with empty error string succeeds
        ok_resp = _call_with_chunks([b'{"jsonrpc":"2.0","id":1,"ok":true,"result_json":"{}","error":""}\n'])
        self.assertTrue(ok_resp["ok"])

        # Failure modes must raise SpriteError(stage="rpc")
        bad_cases = [
            ("empty_eof", []),
            ("unterminated", [b'{"jsonrpc":"2.0","id":1,"ok":true}']),
            ("oversized", [b"x" * 4096] * 260),
            ("invalid_json", [b"not-json\n"]),
            ("non_object", [b"[1, 2, 3]\n"]),
            ("wrong_id", [b'{"jsonrpc":"2.0","id":2,"ok":true,"error":""}\n']),
            ("bool_id", [b'{"jsonrpc":"2.0","id":true,"ok":true,"error":""}\n']),
            ("rpc_error_str", [b'{"jsonrpc":"2.0","id":1,"ok":false,"error":"unknown_plugin"}\n']),
            ("rpc_error_obj", [b'{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"bad"}}\n']),
            ("ok_false", [b'{"jsonrpc":"2.0","id":1,"ok":false,"error":""}\n']),
        ]
        for label, chunks in bad_cases:
            with self.subTest(case=label):
                with self.assertRaises(bs.SpriteError) as ctx:
                    _call_with_chunks(chunks)
                self.assertEqual(ctx.exception.stage, "rpc")

    def test_example_knights_package_import_and_palette_budget(self) -> None:
        pk = build_pixel_knight()
        vk = build_vector_knight()
        self.assertIsInstance(pk, bs.Sprite)
        self.assertIsInstance(vk, bs.Sprite)
        self.assertEqual(pk.max_colors, 15)
        self.assertEqual(len(pk.to_dict()["palette"]), 15)

    def test_validate_and_build_forward_cli_flags(self) -> None:
        sp = bs.Sprite("cli_flags", 32, 32, (16.0, 28.0))
        sp.clip("idle").frame(100)

        with mock.patch.object(sp, "_run_cli", return_value=(0, {"ok": True})) as m_run:
            sp.validate()
            m_run.assert_called_with("validate", [], bin_path=None, allow_fail=True)

            sp.validate(strict=True)
            m_run.assert_called_with("validate", ["--strict"], bin_path=None, allow_fail=True)

            sp.build("out_dir")
            m_run.assert_called_with(
                "build",
                ["--out-dir", "out_dir", "--sheet-layout", "dual"],
                bin_path=None,
                allow_fail=True,
            )

            sp.build(
                "out_dir",
                sheet_layout="overlay",
                name="alt_name",
                keep_sheet=True,
                socket_labels=True,
            )
            m_run.assert_called_with(
                "build",
                [
                    "--out-dir",
                    "out_dir",
                    "--sheet-layout",
                    "overlay",
                    "--name",
                    "alt_name",
                    "--keep-sheet",
                    "--socket-labels",
                ],
                bin_path=None,
                allow_fail=True,
            )


class TestReferenceKnightsAndCli(unittest.TestCase):
    def _require_binary(self) -> Path:
        if not BINARY.is_file():
            self.skipTest(f"build {BINARY} first with `blood build sprite_author_native.main -o target/sprite_author_native`")
        return BINARY

    def test_reference_knights_validate_audit_and_build_cleanly(self) -> None:
        binary = self._require_binary()
        cases = (
            ("pixel_knight", build_pixel_knight, "nearest", 3),
            ("vector_knight", build_vector_knight, "linear", None),
        )
        for label, builder, expected_filter, expected_color_type in cases:
            with self.subTest(knight=label):
                knight = builder()
                vrep = knight.validate(bin_path=binary)
                self.assertTrue(vrep["ok"], f"validate failed: {vrep}")
                self.assertEqual(vrep["errors"], [])
                self.assertEqual(vrep["warnings"], [])

                with tempfile.TemporaryDirectory(prefix=f"bloody_{label}_") as tmp:
                    out = Path(tmp)
                    brep = knight.build(out, sheet_layout="dual", audit=True, bin_path=binary)
                    self.assertTrue(brep["ok"], f"build failed: {brep}")
                    self.assertTrue(brep["audit_passed"])
                    self.assertEqual(brep["audit_errors"], 0)
                    self.assertEqual(brep["audit_warnings"], 0)
                    for key in ("png", "manifest", "apng", "sheet", "audit_path"):
                        self.assertTrue(Path(brep[key]).is_file(), f"missing {key}: {brep[key]}")
                    self.assertEqual(len(brep["clip_apngs"]), 3)
                    for clip_apng in brep["clip_apngs"]:
                        self.assertTrue(Path(clip_apng).is_file(), f"missing clip apng: {clip_apng}")

                    audit = json.loads(Path(brep["audit_path"]).read_text(encoding="utf-8"))
                    self.assertTrue(audit["passed"], f"audit errors: {audit['errors']}")
                    self.assertEqual(audit["errors"], [], f"expected 0 errors, got: {audit['errors']}")
                    self.assertEqual(audit["warnings"], [], f"expected 0 warnings, got: {audit['warnings']}")

                    if expected_color_type is not None:
                        png_bytes = Path(brep["png"]).read_bytes()
                        self.assertTrue(png_bytes.startswith(b"\x89PNG\r\n\x1a\n"))
                        _, _, _, color_type = struct.unpack(">IIBB", png_bytes[16:26])
                        self.assertEqual(color_type, expected_color_type)

                        apng_bytes = Path(brep["apng"]).read_bytes()
                        self.assertTrue(apng_bytes.startswith(b"\x89PNG\r\n\x1a\n"))
                        self.assertIn(b"acTL", apng_bytes)
                        self.assertIn(b"fcTL", apng_bytes)
                        self.assertIn(b"fdAT", apng_bytes)

                    manifest = json.loads(Path(brep["manifest"]).read_text(encoding="utf-8"))
                    self.assertEqual(manifest["schema"], "bloody.spritesheet/1")
                    self.assertEqual(manifest["filter"], expected_filter)
                    self.assertEqual([c["name"] for c in manifest["clips"]], ["idle", "walk", "attack"])

    def test_validate_returns_dict_and_cli_methods_raise_sprite_error_on_failure(self) -> None:
        binary = self._require_binary()
        bad = bs.Sprite("bad_doc", 32, 32, (16, 28), mode="pixel")
        bad.palette("c", "#AABBCC")
        bad.poly("p", [(10, 10), (22, 10), (22, 24), (10, 24)], "missing_mat")
        bad.clip("idle").frame(100)

        # validate returns structured dict without raising
        vrep = bad.validate(bin_path=binary)
        self.assertFalse(vrep.get("ok", True))
        self.assertTrue(vrep.get("errors"))

        with tempfile.TemporaryDirectory(prefix="bloody_err_") as tmp:
            out = Path(tmp)
            # Pre-audit validation failure raises SpriteError
            with self.assertRaises(bs.SpriteError) as ctx_audit:
                bad.audit(bin_path=binary)
            self.assertEqual(ctx_audit.exception.stage, "validate")

            with self.assertRaises(bs.SpriteError):
                bad.render(out / "f.png", bin_path=binary)

            with self.assertRaises(bs.SpriteError):
                bad.pack(out, bin_path=binary)

            with self.assertRaises(bs.SpriteError):
                bad.build(out, bin_path=binary)

            with self.assertRaises(bs.SpriteError):
                bs.pack_folder(out / "does_not_exist", out, bin_path=binary)

        # Valid doc that fails audit raises SpriteError during build(audit=True), succeeds with audit=False
        bad_audit = bs.Sprite("bad_audit", 32, 32, (16, 28), mode="pixel")
        bad_audit.palette("c", "#AABBCC")
        bad_audit.material("m", base="c")
        bad_audit.poly("p", [(10, 10), (22, 10), (22, 24), (10, 24)], "m")
        bad_audit.clip("idle").frame(100, boxes=[bs.box("hit", 12, 12, 0, 0)])
        with tempfile.TemporaryDirectory(prefix="bloody_ba_") as tmp:
            out = Path(tmp)
            with self.assertRaises(bs.SpriteError) as ctx_ba:
                bad_audit.build(out, audit=True, bin_path=binary)
            self.assertEqual(ctx_ba.exception.stage, "audit")
            self.assertFalse(ctx_ba.exception.report.get("audit_passed", True))

            ok_rep = bad_audit.build(out, audit=False, bin_path=binary)
            self.assertTrue(ok_rep["ok"])

    def test_audit_exits_1_on_errors_and_honors_allow_exemptions(self) -> None:
        binary = self._require_binary()
        s = bs.Sprite("bad_box", 32, 32, (16, 28), mode="pixel")
        s.palette("c", "#AABBCC")
        s.material("m", base="c")
        s.poly("p", [(10, 10), (22, 10), (22, 24), (10, 24)], "m")
        s.clip("idle").frame(100, boxes=[bs.box("hit", 12, 12, 0, 0)])
        rep = s.audit(bin_path=binary)
        self.assertFalse(rep["passed"])
        self.assertTrue(any(e["check"] == "boxes" for e in rep["errors"]))

        s.allow("boxes", clip="idle")
        rep2 = s.audit(bin_path=binary)
        self.assertTrue(rep2["passed"])

    def test_live_serve_and_push_live(self) -> None:
        binary = self._require_binary()

        # push_live validates locally first and raises SpriteError without touching the network
        bad = bs.Sprite("bad_live", 32, 32, (16, 28), mode="pixel")
        bad.palette("c", "#AABBCC")
        bad.poly("p", [(10, 10), (22, 10), (22, 24), (10, 24)], "missing_mat")
        bad.clip("idle").frame(100)
        with self.assertRaises(bs.SpriteError) as ctx_live:
            bad.push_live(port=1, bin_path=binary)
        self.assertEqual(ctx_live.exception.stage, "validate")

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
            resp = knight.push_live(port=port, bin_path=binary)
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

    def test_stamp_clip_to_and_outline_validate_and_build_cleanly(self) -> None:
        binary = self._require_binary()
        s = bs.Sprite("stamp_clip_outline", 32, 32, (16, 28), mode="pixel")
        s.palette("body", "#446688")
        s.palette("accent", "#DDCC55")
        s.palette("ink", "#111111")
        s.material("body_mat", base="body")
        s.poly("body", [(6, 6), (20, 6), (20, 26), (6, 26)], "body_mat", order=0)
        s.stamp(
            "emblem",
            at=(16, 12),
            rows=["AAAAAA", "AAAAAA", "AAAAAA", "AAAAAA"],
            legend={"A": "accent"},
            order=1,
            clip_to="body",
            outline=bs.outline(1.0, "ink"),
        )
        s.clip("idle").frame(100)

        parts_by_id = {p["id"]: p for p in s.to_dict()["parts"]}
        self.assertEqual(parts_by_id["emblem"]["clip_to"], "body")
        self.assertEqual(parts_by_id["emblem"]["outline"], {"width": 1.0, "color": "ink"})

        vrep = s.validate(bin_path=binary)
        self.assertTrue(vrep["ok"], f"validate failed: {vrep}")
        self.assertEqual(vrep["errors"], [])
        self.assertEqual(vrep["warnings"], [])

        with tempfile.TemporaryDirectory(prefix="bloody_stamp_") as tmp:
            brep = s.build(Path(tmp), audit=True, bin_path=binary)
            self.assertTrue(brep["ok"], f"build failed: {brep}")
            self.assertTrue(brep["audit_passed"])
            self.assertEqual(brep["audit_errors"], 0)
            self.assertEqual(brep["audit_warnings"], 0)
            self.assertTrue(Path(brep["png"]).is_file())

    def test_strict_audit_and_build_fail_on_warnings_and_clean_stale_outputs(self) -> None:
        binary = self._require_binary()

        def _make_sprite(color_hex: str, boxes: list[dict[str, object]] | None = None) -> bs.Sprite:
            sp = bs.Sprite("strict_atlas", 32, 32, (16, 28), mode="pixel")
            sp.palette("c", color_hex)
            sp.material("m", base="c")
            sp.poly("p", [(10, 10), (22, 10), (22, 24), (10, 24)], "m")
            sp.clip("idle").frame(100, boxes=boxes)
            return sp

        clean = _make_sprite("#336699")
        # Non-overlapping hit box produces a boxes warning with 0 audit errors.
        warn_only = _make_sprite("#DD4422", boxes=[bs.box("hit", 2, 2, 4, 4)])
        # Zero-area hit box produces a hard audit error.
        hard_err = _make_sprite("#22DD44", boxes=[bs.box("hit", 12, 12, 0, 0)])

        # Normal audit passes with warnings; CLI audit --strict exits 1 while audit without --strict exits 0.
        normal_rep = warn_only.audit(strict=False, bin_path=binary)
        self.assertTrue(normal_rep["passed"])
        self.assertEqual(normal_rep["errors"], [])
        self.assertTrue(any(w["check"] == "boxes" for w in normal_rep["warnings"]))

        with tempfile.TemporaryDirectory(prefix="bloody_strict_") as tmp:
            tmp_path = Path(tmp)
            warn_doc = warn_only.save(tmp_path / "warn_only.sprite.json", compact=True)
            cli_normal = subprocess.run(
                [str(binary), "audit", str(warn_doc)],
                capture_output=True,
                text=True,
                check=False,
            )
            cli_strict = subprocess.run(
                [str(binary), "audit", str(warn_doc), "--strict"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(cli_normal.returncode, 0)
            self.assertEqual(cli_strict.returncode, 1)

            # Build a clean atlas first, then verify failing builds remove stale outputs while preserving unrelated files.
            out = tmp_path / "out"
            ok_rep = clean.build(out, audit=True, bin_path=binary)
            atlas_path = Path(ok_rep["png"])
            manifest_path = Path(ok_rep["manifest"])
            apng_path = Path(ok_rep["apng"])
            sheet_path = Path(ok_rep["sheet"])
            clip_apng_path = Path(ok_rep["clip_apngs"][0])
            unrelated = out / "other_sprite.png"
            unrelated.write_bytes(b"keep")
            self.assertTrue(atlas_path.is_file())

            with self.assertRaises(bs.SpriteError) as ctx_strict:
                warn_only.build(out, audit=True, strict=True, bin_path=binary)
            self.assertEqual(ctx_strict.exception.stage, "audit")
            self.assertTrue(ctx_strict.exception.report.get("strict_failed"))
            self.assertGreaterEqual(ctx_strict.exception.report.get("audit_warnings", 0), 1)
            self.assertIn("[boxes]", str(ctx_strict.exception))
            for stale in (atlas_path, manifest_path, apng_path, sheet_path, clip_apng_path):
                self.assertFalse(stale.exists(), f"stale build artifact was not removed: {stale}")
            self.assertEqual(unrelated.read_bytes(), b"keep")
            # Written audit.json must also reflect passed == False on strict failure.
            strict_audit_json = json.loads(Path(ctx_strict.exception.report["audit_path"]).read_text(encoding="utf-8"))
            self.assertFalse(strict_audit_json["passed"])

            # Rebuild cleanly, then verify hard audit errors also remove stale build outputs.
            clean.build(out, audit=True, bin_path=binary)
            self.assertTrue(atlas_path.is_file())
            with self.assertRaises(bs.SpriteError) as ctx_err:
                hard_err.build(out, audit=True, bin_path=binary)
            self.assertEqual(ctx_err.exception.stage, "audit")
            self.assertFalse(ctx_err.exception.report.get("audit_passed", True))
            for stale in (atlas_path, manifest_path, apng_path, sheet_path, clip_apng_path):
                self.assertFalse(stale.exists(), f"stale build artifact was not removed on audit error: {stale}")
            self.assertEqual(unrelated.read_bytes(), b"keep")

            # Validation warnings (custom box tag) also fail BOTH audit --strict and build --strict consistently.
            val_warn_only = _make_sprite("#336699", boxes=[bs.box("push", 12, 12, 8, 8)])
            val_audit_normal = val_warn_only.audit(strict=False, bin_path=binary)
            self.assertTrue(val_audit_normal["passed"])
            self.assertTrue(any(w["check"] == "validate" for w in val_audit_normal["warnings"]))
            val_audit_strict = val_warn_only.audit(strict=True, bin_path=binary)
            self.assertFalse(val_audit_strict["passed"])
            with self.assertRaises(bs.SpriteError) as ctx_vstrict:
                val_warn_only.build(out, audit=True, strict=True, bin_path=binary)
            self.assertTrue(ctx_vstrict.exception.report.get("strict_failed"))
            self.assertIn("non-standard tag 'push'", str(ctx_vstrict.exception))
            val_audit_disk = json.loads(Path(ctx_vstrict.exception.report["audit_path"]).read_text(encoding="utf-8"))
            self.assertFalse(val_audit_disk["passed"])
            self.assertTrue(any(w["check"] == "validate" for w in val_audit_disk["warnings"]))

        # SDK audit(strict=True) returns passed=False by default and raises SpriteError with raise_on_fail=True.
        strict_rep = warn_only.audit(strict=True, raise_on_fail=False, bin_path=binary)
        self.assertFalse(strict_rep["passed"])
        with self.assertRaises(bs.SpriteError) as ctx_audit_raise:
            warn_only.audit(strict=True, raise_on_fail=True, bin_path=binary)
        self.assertEqual(ctx_audit_raise.exception.stage, "audit")
        self.assertFalse(ctx_audit_raise.exception.report["passed"])
        self.assertIn("[boxes]", str(ctx_audit_raise.exception))

    def test_fill_pinholes_max_colors_contacts_and_manifest_validate_cli(self) -> None:
        binary = self._require_binary()

        # max_colors rejects palettes exceeding the budget.
        over = bs.Sprite("over_budget", 32, 32, (16, 24), mode="pixel", max_colors=2)
        over.palette("a", "#112233")
        over.palette("b", "#445566")
        over.palette("c", "#778899")
        over.material("m", base="a")
        over.poly("p", [(10, 10), (22, 10), (22, 24), (10, 24)], "m")
        over.clip("idle").frame(100)
        over_vrep = over.validate(bin_path=binary)
        self.assertFalse(over_vrep["ok"])
        self.assertTrue(any("max_colors" in e for e in over_vrep["errors"]))

        def _make_pinhole_sprite(fill_pinholes: bool, max_colors: int | None = None) -> bs.Sprite:
            sp = bs.Sprite(
                "pinhole_cli",
                32,
                32,
                (16, 24),
                mode="pixel",
                fill_pinholes=fill_pinholes,
                max_colors=max_colors,
            )
            sp.palette("A", "#4477AA")
            sp.socket("foot", at=(16, 24))
            # Ring stamp around a 1-px pinhole at (16, 16) resting cleanly on y = 24.
            sp.part(
                "body",
                bs.shape_stamp(
                    (12, 12),
                    [
                        "AAAAAAAA",
                        "AAAAAAAA",
                        "AAAAAAAA",
                        "AAAAAAAA",
                        "AAAA.AAA",
                        "AAAAAAAA",
                        "AAAAAAAA",
                        "AAAAAAAA",
                        "AAAAAAAA",
                        "AAAAAAAA",
                        "AAAAAAAA",
                        "AAAAAAAA",
                    ],
                ),
            )
            cl = sp.clip("idle", loop=True)
            cl.frame(100)
            cl.contact("foot", 0, 0, 24.0, part="body")
            return sp

        # Without fill_pinholes, audit reports structured speck coordinates.
        raw_rep = _make_pinhole_sprite(False).audit(strict=False, bin_path=binary)
        speck_findings = [w for w in raw_rep["warnings"] if w["check"] == "specks"]
        self.assertEqual(len(speck_findings), 1)
        self.assertEqual(
            speck_findings[0]["specks"],
            [{"x": 16, "y": 16, "kind": "pinhole", "size": 1}],
        )

        # With fill_pinholes=True and max_colors=2, build --strict passes, reports strict/pinholes_filled/filled_pinholes,
        # supports --name and --socket-labels, exports clip contacts, and emits a manifest accepted by CLI validate.
        with tempfile.TemporaryDirectory(prefix="bloody_pinhole_cli_") as tmp:
            brep = _make_pinhole_sprite(True, max_colors=2).build(
                Path(tmp),
                audit=True,
                strict=True,
                name="renamed_sprite",
                socket_labels=True,
                bin_path=binary,
            )
            self.assertTrue(brep["ok"])
            self.assertTrue(brep["audit_passed"])
            self.assertEqual(brep["audit_warnings"], 0)
            self.assertEqual(brep["pinholes_filled"], 1)
            self.assertEqual(Path(brep["png"]).name, "renamed_sprite.png")
            audit_disk = json.loads(Path(brep["audit_path"]).read_text(encoding="utf-8"))
            self.assertTrue(audit_disk["passed"])
            self.assertTrue(audit_disk["strict"])
            self.assertEqual(audit_disk["pinholes_filled"], 1)
            self.assertEqual(
                audit_disk["filled_pinholes"],
                [{"clip": "idle", "frame": 0, "x": 16, "y": 16}],
            )
            manifest = json.loads(Path(brep["manifest"]).read_text(encoding="utf-8"))
            self.assertEqual(
                manifest["clips"][0]["contacts"],
                [{"socket": "foot", "part": "body", "start_frame": 0, "end_frame": 0, "ground_y": 24}],
            )

            val_man = subprocess.run(
                [str(binary), "validate", brep["manifest"]],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(val_man.returncode, 0, val_man.stdout + val_man.stderr)
            vdata = json.loads(val_man.stdout)
            self.assertTrue(vdata["ok"])
            self.assertEqual(vdata["schema"], "bloody.spritesheet/1")

            # Failed strict build with keep_sheet=True writes a fresh contact sheet while removing stale atlas.
            with self.assertRaises(bs.SpriteError) as ctx_keep:
                _make_pinhole_sprite(False).build(
                    Path(tmp),
                    audit=True,
                    strict=True,
                    name="renamed_sprite",
                    keep_sheet=True,
                    bin_path=binary,
                )
            self.assertFalse(Path(brep["png"]).exists())
            self.assertTrue(Path(ctx_keep.exception.report["sheet"]).is_file())

        # validate(strict=True) fails on unused palette entry while strict=False passes with a warning.
        unused_pal = _make_pinhole_sprite(True)
        unused_pal.palette("unused_k", "#123456")
        self.assertTrue(unused_pal.validate(strict=False, bin_path=binary)["ok"])
        self.assertFalse(unused_pal.validate(strict=True, bin_path=binary)["ok"])

    def test_stamp_omitted_legend_uses_single_char_palette_keys(self) -> None:
        binary = self._require_binary()
        s = bs.Sprite("stamp_palette_fallback", 32, 32, (16, 28), mode="pixel")
        s.palette("R", "#CC3344")
        s.palette("G", "#33BB55")
        s.palette("ink", "#111111")
        s.stamp(
            "badge",
            at=(12, 12),
            rows=[
                ".RR.",
                "RGG.",
                "RGG.",
                ".RR.",
            ],
            outline=bs.outline(1.0, "ink"),
        )
        s.clip("idle").frame(100)

        # Ensure legend was omitted in the emitted shape dict
        self.assertNotIn("legend", s.to_dict()["parts"][0]["shape"])

        vrep = s.validate(bin_path=binary)
        self.assertTrue(vrep["ok"], f"validate failed: {vrep}")
        self.assertEqual(vrep["errors"], [])
        self.assertEqual(vrep["warnings"], [])

        with tempfile.TemporaryDirectory(prefix="bloody_stamp_noleg_") as tmp:
            brep = s.build(Path(tmp), audit=True, bin_path=binary)
            self.assertTrue(brep["ok"], f"build failed: {brep}")
            self.assertTrue(brep["audit_passed"])
            self.assertTrue(Path(brep["png"]).is_file())

    def test_build_treadmill_indexed_apngs_max_cols_and_clean_sheet_header(self) -> None:
        binary = self._require_binary()

        def _make_two_clip_sprite(mode: str) -> bs.Sprite:
            sp = bs.Sprite(f"feat_{mode}", 64, 64, (32, 56), mode=mode)
            sp.palette("body", "#1122EE")
            sp.palette("trim", "#EE8811")
            sp.material("body_mat", base="body")
            sp.material("trim_mat", base="trim")
            sp.bone("root", at=(32.0, 48.0))
            sp.poly("torso", [(-8, -16), (8, -16), (8, 6), (-8, 6)], "body_mat", bone="root", order=0)
            sp.poly("sash", [(-7, -4), (7, -4), (7, 0), (-7, 0)], "trim_mat", bone="root", order=1)

            idle = sp.clip("idle", loop=True, travel_px=0.0)
            for i in range(2):
                idle.frame(120, bones={"root": (32.0, 48.0 - i, 0.0)})

            walk = sp.clip("walk", loop=True, travel_px=24.0)
            for i in range(6):
                bob = -1.0 if i % 2 == 0 else 0.0
                walk.frame(90, bones={"root": (32.0, 48.0 + bob, 0.0)})
            return sp

        pix = _make_two_clip_sprite("pixel")
        vec = _make_two_clip_sprite("vector")

        with tempfile.TemporaryDirectory(prefix="bloody_treadmill_") as tmp:
            tmp_path = Path(tmp)

            # Invalid max_cols raises ValueError before invoking CLI
            with self.assertRaises(ValueError):
                pix.build(tmp_path / "bad_cols", max_cols=-1, bin_path=binary)

            # Pixel build with clean layout, treadmill=True, and max_cols=4
            pix_clean_dir = tmp_path / "pix_clean"
            brep = pix.build(
                pix_clean_dir,
                sheet_layout="clean",
                audit=True,
                treadmill=True,
                max_cols=4,
                bin_path=binary,
            )
            self.assertTrue(brep["ok"], f"build failed: {brep}")

            # Treadmill APNGs are emitted only for clips with travel_px != 0 (walk, not idle)
            treadmills = brep.get("treadmill_apngs") or []
            self.assertEqual(len(treadmills), 1)
            tm_path = Path(treadmills[0])
            self.assertIn("walk", tm_path.name)
            self.assertTrue(tm_path.is_file())
            tm_chunks = [t for t, _ in _parse_png_chunks(tm_path.read_bytes())]
            self.assertIn(b"acTL", tm_chunks)
            self.assertIn(b"fcTL", tm_chunks)
            self.assertIn(b"fdAT", tm_chunks)

            # Pixel-mode combined and per-clip APNGs use PNG color type 3 (indexed) with PLTE, tRNS, acTL
            for apng_path_str in [brep["apng"], *brep["clip_apngs"]]:
                apng_bytes = Path(apng_path_str).read_bytes()
                chunks = _parse_png_chunks(apng_bytes)
                chunk_types = {t for t, _ in chunks}
                ihdr = next(p for t, p in chunks if t == b"IHDR")
                _, _, _, color_type = struct.unpack(">IIBB", ihdr[:10])
                self.assertEqual(color_type, 3, f"expected indexed APNG for {apng_path_str}")
                self.assertIn(b"PLTE", chunk_types)
                self.assertIn(b"tRNS", chunk_types)
                self.assertIn(b"acTL", chunk_types)

            # Clean pixel sheet header omits overlay legend colors and shows document palette swatches
            cw, ch, _, crgba = _decode_png_rgba(Path(brep["sheet"]).read_bytes())
            header_end = 0
            for y in range(min(ch, 80)):
                off = y * cw * 4
                if (crgba[off], crgba[off + 1], crgba[off + 2]) == (62, 70, 86):
                    header_end = y
                    break
            self.assertGreater(header_end, 10)
            header_colors = {
                (crgba[i], crgba[i + 1], crgba[i + 2])
                for i in range(0, header_end * cw * 4, 4)
            }
            # Document palette swatches present in clean pixel header
            self.assertIn((0x11, 0x22, 0xEE), header_colors)
            self.assertIn((0xEE, 0x88, 0x11), header_colors)
            # Overlay legend swatches absent from clean header
            for overlay_rgb in ((80, 220, 180), (60, 240, 255), (255, 64, 64)):
                self.assertNotIn(overlay_rgb, header_colors)

            # max_cols=4 wraps 6-frame walk clip narrower and taller than default max_cols=0
            pix_wide_dir = tmp_path / "pix_wide"
            brep_wide = pix.build(
                pix_wide_dir,
                sheet_layout="clean",
                audit=False,
                treadmill=False,
                max_cols=0,
                bin_path=binary,
            )
            self.assertEqual(brep_wide.get("treadmill_apngs") or [], [])
            ww, wh, _, _ = _decode_png_rgba(Path(brep_wide["sheet"]).read_bytes())
            self.assertLess(cw, ww)
            self.assertGreater(ch, wh)

            # Clean vector contact sheet has a tighter header than overlay layout
            vec_clean = vec.build(tmp_path / "vec_clean", sheet_layout="clean", audit=False, bin_path=binary)
            vec_overlay = vec.build(tmp_path / "vec_overlay", sheet_layout="overlay", audit=False, bin_path=binary)
            _, vc_h, _, _ = _decode_png_rgba(Path(vec_clean["sheet"]).read_bytes())
            _, vo_h, _, _ = _decode_png_rgba(Path(vec_overlay["sheet"]).read_bytes())
            self.assertLess(vc_h, vo_h)

    def test_pack_documents_combines_props_tiles_and_animated_clips(self) -> None:
        binary = self._require_binary()

        stone = bs.Sprite("stone_tile", 16, 16, (8.0, 8.0), mode="pixel")
        stone.palette("g", "#778899")
        stone.material("m", base="g")
        stone.poly("tile", [(0, 0), (16, 0), (16, 16), (0, 16)], "m")
        stone.clip("idle").frame(100)

        lamp = bs.Sprite("lamp", 16, 24, (8.0, 22.0), mode="pixel")
        lamp.palette("iron", "#333844")
        lamp.palette("glow", "#FFCC44")
        lamp.material("iron_m", base="iron")
        lamp.material("glow_m", base="glow")
        lamp.poly("post", [(6, 4), (10, 4), (10, 22), (6, 22)], "iron_m", order=0)
        lamp.poly("bulb", [(5, 2), (11, 2), (11, 8), (5, 8)], "glow_m", order=1, visible=False)
        lamp.clip("off", loop=False).frame(100)
        lamp.clip("on", loop=True).frame(120, overrides=[bs.part_override("bulb", visible=True)])

        torch = bs.Sprite("torch", 16, 16, (8.0, 14.0), mode="pixel")
        torch.palette("wood", "#885533")
        torch.palette("fire", "#EE6622")
        torch.material("wood_m", base="wood")
        torch.material("fire_m", base="fire")
        torch.bone("flame", at=(8.0, 6.0))
        torch.poly("stick", [(7, 6), (9, 6), (9, 14), (7, 14)], "wood_m", order=0)
        torch.poly("tip", [(-2, -3), (2, -3), (2, 1), (-2, 1)], "fire_m", bone="flame", order=1)
        burn = torch.clip("burn", loop=True)
        for dy, dur in ((0.0, 90), (-1.0, 110), (0.0, 130)):
            burn.frame(dur, bones={"flame": (8.0, 6.0 + dy, 0.0)})

        with tempfile.TemporaryDirectory(prefix="bloody_pack_docs_") as tmp:
            tmp_path = Path(tmp)
            out_dir = tmp_path / "env_out"
            scratch = tmp_path / "custom_scratch"

            # Block TMPDIR to verify neither stdin CLI calls nor pack_documents need /tmp or TMPDIR.
            with mock.patch.dict("os.environ", {"TMPDIR": str(tmp_path / "nonexistent_tmp")}):
                self.assertTrue(stone.validate(bin_path=binary)["ok"])

                res = bs.pack_documents(
                    {
                        "stone": stone,
                        "lamp": lamp,
                        "torch": (torch, {"clip": "burn", "loop": True}),
                        "lamp_icon": (lamp.to_dict(), {"clip": "on", "frame": 0, "pivot": (8.0, 12.0)}),
                    },
                    out_dir=out_dir,
                    name="dungeon_env",
                    bin_path=binary,
                )

            self.assertTrue(res["ok"])
            self.assertEqual(res["frames"], 7)
            self.assertEqual(res["clips"], ["stone", "lamp_off", "lamp_on", "torch", "lamp_icon"])
            self.assertTrue(Path(res["png"]).is_file())
            self.assertTrue(Path(res["manifest"]).is_file())
            # Staging subdirectory under out_dir must be removed automatically.
            self.assertEqual(sorted(p.name for p in out_dir.iterdir()), ["dungeon_env.png", "dungeon_env.spritesheet.json"])

            manifest = json.loads(Path(res["manifest"]).read_text(encoding="utf-8"))
            self.assertEqual(manifest["schema"], "bloody.spritesheet/1")
            self.assertEqual(manifest["name"], "dungeon_env")
            self.assertEqual(manifest["filter"], "nearest")
            self.assertEqual(
                [f["name"] for f in manifest["frames"]],
                ["stone", "lamp_off", "lamp_on", "torch_0", "torch_1", "torch_2", "lamp_icon"],
            )
            self.assertEqual(manifest["frames"][0]["pivot"], {"x": 8, "y": 8})
            self.assertEqual(manifest["frames"][1]["pivot"], {"x": 8, "y": 22})
            self.assertEqual(manifest["frames"][3]["pivot"], {"x": 8, "y": 14})
            self.assertEqual([manifest["frames"][i]["duration_ms"] for i in (3, 4, 5)], [90, 110, 130])
            self.assertEqual(manifest["frames"][6]["pivot"], {"x": 8, "y": 12})

            # Validate emitted manifest + atlas PNG via native CLI.
            val_proc = subprocess.run(
                [str(binary), "validate", res["manifest"]],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(val_proc.returncode, 0, val_proc.stdout + val_proc.stderr)
            self.assertTrue(json.loads(val_proc.stdout)["ok"])

            # Sequence form + explicit scratch_dir also works and cleans up staging dir.
            seq_out = tmp_path / "seq_out"
            seq_res = bs.pack_documents(
                [
                    ("tile_a", stone),
                    ("torch_still", torch, {"frame": 1, "duration_ms": 200}),
                ],
                out_dir=seq_out,
                name="seq_props",
                scratch_dir=scratch,
                bin_path=binary,
            )
            self.assertTrue(seq_res["ok"])
            self.assertEqual(seq_res["clips"], ["tile_a", "torch_still"])
            self.assertEqual(list(scratch.iterdir()), [])
            seq_manifest = json.loads(Path(seq_res["manifest"]).read_text(encoding="utf-8"))
            self.assertEqual(seq_manifest["frames"][1]["duration_ms"], 200)

            # Raw bloody.sprite/1 dict omitting "pivot" gets SpriteDocument's default (32, 56), matching single-doc build.
            raw_no_pivot = stone.to_dict()
            raw_no_pivot.pop("pivot", None)
            raw_no_pivot["width"] = 64
            raw_no_pivot["height"] = 64
            single_dir = tmp_path / "single_raw"
            single_doc_path = tmp_path / "single_raw.sprite.json"
            single_doc_path.write_text(json.dumps(raw_no_pivot), encoding="utf-8")
            build_proc = subprocess.run(
                [str(binary), "build", str(single_doc_path), "--out-dir", str(single_dir)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(build_proc.returncode, 0, build_proc.stdout + build_proc.stderr)
            single_manifest = json.loads((single_dir / "stone_tile.spritesheet.json").read_text(encoding="utf-8"))

            raw_pack_out = tmp_path / "raw_no_pivot_out"
            raw_res = bs.pack_documents(
                {"raw_stone": raw_no_pivot},
                out_dir=raw_pack_out,
                name="raw_default_pivot",
                bin_path=binary,
            )
            self.assertTrue(raw_res["ok"])
            raw_manifest = json.loads(Path(raw_res["manifest"]).read_text(encoding="utf-8"))
            self.assertEqual(raw_manifest["frames"][0]["pivot"], {"x": 32, "y": 56})
            self.assertEqual(raw_manifest["frames"][0]["pivot"], single_manifest["frames"][0]["pivot"])

    def test_subcommand_help_exits_zero(self) -> None:
        binary = self._require_binary()
        for subcmd in ("validate", "render", "audit", "pack", "build", "serve"):
            with self.subTest(subcommand=subcmd):
                proc = subprocess.run(
                    [str(binary), subcmd, "--help"],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, f"{subcmd} --help failed: {proc.stderr}")
                self.assertIn(f"usage: sprite_author_native {subcmd}", proc.stdout)


if __name__ == "__main__":
    unittest.main()
