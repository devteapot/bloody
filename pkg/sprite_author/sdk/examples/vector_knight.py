"""Reference 256x256 8x-supersampled cel-shaded vector knight built with `bloody_sprite`.

Demonstrates:
  - 256x256 vector mode with 8x supersampling and RGB edge bleed
  - 2-bone 2D IK legs (`solve_2bone_ik`) + heel/toe foot roll (`foot_roll_pose`) with
    separate `heel_f`/`toe_f` and `heel_b`/`toe_b` contact sockets matched to `travel_px=64`
  - Periodic damped spring cape and feathered plume (`periodic_spring_chain` + `catmull_rom_flatten`)
  - Mitered polygon broadsword with rotated flat-facet directional lighting
  - Moving hurtbox and active attack hitboxes
"""

from __future__ import annotations

import math
from pathlib import Path
import sys

if __package__:
    from .. import bloody_sprite as bs
else:
    SDK_DIR = Path(__file__).resolve().parents[1]
    if str(SDK_DIR) not in sys.path:
        sys.path.insert(0, str(SDK_DIR))
    import bloody_sprite as bs


def build_vector_knight() -> bs.Sprite:
    s = bs.Sprite(
        name="vector_knight",
        width=256,
        height=256,
        pivot=(128, 224),
        mode="vector",
        supersample=8,
        light_dir=(-0.6, -0.8),
    )

    s.palette_dict(
        {
            "ink": "#161420",
            "plate_dark": "#475772",
            "plate": "#8CA0BE",
            "plate_lit": "#E2EEFF",
            "gold_dark": "#9E6C1C",
            "gold": "#E6B038",
            "gold_lit": "#FFF0A0",
            "cape_dark": "#5F1426",
            "cape": "#A82038",
            "cape_lit": "#E84C62",
            "leather_dark": "#3A2218",
            "leather": "#6B422E",
            "leather_lit": "#9A6648",
            "blade_dark": "#5A6B84",
            "blade": "#B6C8DF",
            "blade_lit": "#F7FBFF",
            "visor": "#242B3A",
            "slash_lit": "#F5FEFF",
            "slash": "#74D9FF",
        }
    )

    plate = s.material("plate", base="plate", lit="plate_lit", shade="plate_dark", outline="ink")
    gold = s.material("gold", base="gold", lit="gold_lit", shade="gold_dark", outline="ink")
    cape = s.material("cape", base="cape", lit="cape_lit", shade="cape_dark", outline="ink")
    leather = s.material("leather", base="leather", lit="leather_lit", shade="leather_dark", outline="ink")
    blade = s.material("blade", base="blade", lit="blade_lit", shade="blade_dark", outline="ink")
    visor = s.material("visor", base="visor", lit="plate_dark", shade="ink", outline="ink")
    slash_mat = s.material("slash", base="slash", lit="slash_lit", shade="blade_lit", outline="ink")

    l_thigh = 32.0
    l_shin = 28.0
    ground_y = 224.0
    ankle_h = 10.0

    rest_leg_b = bs.solve_2bone_ik((121.0, 160.0), (121.0, ground_y - ankle_h), l_thigh, l_shin, bend_sign=1.0)
    rest_leg_f = bs.solve_2bone_ik((135.0, 160.0), (135.0, ground_y - ankle_h), l_thigh, l_shin, bend_sign=1.0)

    # Skeleton bones (ground line at y = 224)
    s.bone("pelvis", at=(128, 154))
    s.bone("chest", parent="pelvis", at=(128, 132))
    s.bone("head", parent="chest", at=(130, 88))

    s.bone("thigh_b", parent="pelvis", at=(121, 160), rot_deg=rest_leg_b.upper_deg)
    s.bone("shin_b", parent="thigh_b", at=rest_leg_b.joint, rot_deg=rest_leg_b.lower_deg)
    s.bone("foot_b", parent="shin_b", at=rest_leg_b.end)

    s.bone("thigh_f", parent="pelvis", at=(135, 160), rot_deg=rest_leg_f.upper_deg)
    s.bone("shin_f", parent="thigh_f", at=rest_leg_f.joint, rot_deg=rest_leg_f.lower_deg)
    s.bone("foot_f", parent="shin_f", at=rest_leg_f.end)

    s.bone("arm_b", parent="chest", at=(115, 114))
    s.bone("arm_f", parent="chest", at=(142, 114))
    s.bone("hand_f", parent="arm_f", at=(154, 134))
    s.bone("sword", parent="hand_f", at=(158, 136))

    # Separate heel and toe sockets for foot-roll contact verification
    s.socket("heel_f", bone="foot_f", at=(-8, 10))
    s.socket("toe_f", bone="foot_f", at=(12, 10))
    s.socket("heel_b", bone="foot_b", at=(-8, 10))
    s.socket("toe_b", bone="foot_b", at=(12, 10))
    s.socket("sword_tip", bone="sword", at=(68, 0))

    out_body = bs.outline(2.2, "ink")
    out_sharp = bs.outline(2.0, "ink", miter_limit=4.5)
    cel = bs.shade(3.5, 4.5)

    # Flowing cape & feathered plume (overridden per frame from spring chains)
    s.poly("cape", [(116, 110), (92, 146), (76, 198), (104, 206), (120, 164)], cape, order=1, outline=out_body, shade=cel)
    s.poly("plume", [(124, 62), (102, 56), (82, 68), (94, 78), (120, 72)], cape, order=2, outline=out_body, shade=cel)

    boot_poly = [(-10, -4), (6, -4), (14, 2), (14, 6.5), (12, 8), (-8, 8), (-10, 6.5)]

    # Back leg (thigh + shin + greave + articulated boot)
    s.stroke("thigh_b_part", [(0, 0, 8.5), (30, 0, 7.0)], plate, bone="thigh_b", order=3, outline=out_body, shade=cel)
    s.stroke("shin_b_part", [(0, 0, 7.2), (24, 0, 5.8)], plate, bone="shin_b", order=4, outline=out_body, shade=cel)
    s.poly("boot_b", boot_poly, leather, bone="foot_b", order=5, outline=out_sharp, shade=cel)

    # Kite shield on back arm
    s.poly(
        "shield",
        [(-14, -18), (12, -18), (16, 10), (0, 28), (-16, 10)],
        plate,
        bone="arm_b",
        order=6,
        outline=out_sharp,
        shade=cel,
    )
    s.poly("shield_trim", [(-4, -14), (4, -14), (4, 20), (-4, 20)], gold, bone="arm_b", order=7, clip_to="shield")

    # Torso cuirass, waist belt, and crimson tabard
    s.poly(
        "cuirass",
        [(-18, -22), (18, -22), (21, 8), (15, 24), (-15, 24), (-21, 8)],
        plate,
        bone="chest",
        order=8,
        outline=out_body,
        shade=cel,
    )
    s.poly("belt", [(-17, 14), (17, 14), (17, 22), (-17, 22)], gold, bone="chest", order=9, outline=out_body, shade=cel)
    s.poly("tabard", [(-10, 22), (10, 22), (13, 44), (0, 50), (-13, 44)], cape, bone="chest", order=10, outline=out_body, shade=cel)

    # Front leg (2-bone IK thigh + shin + boot)
    s.stroke("thigh_f_part", [(0, 0, 8.8), (30, 0, 7.2)], plate, bone="thigh_f", order=11, outline=out_body, shade=cel)
    s.stroke("shin_f_part", [(0, 0, 7.5), (24, 0, 6.0)], plate, bone="shin_f", order=12, outline=out_body, shade=cel)
    s.poly("boot_f", boot_poly, leather, bone="foot_f", order=13, outline=out_sharp, shade=cel)

    # Helmet, crest, and visor
    s.ellipse("helmet", (0, -4), (20, 21), plate, bone="head", order=14, outline=out_body, shade=cel)
    s.poly("crest", [(-6, -28), (10, -24), (16, -15), (-8, -18)], gold, bone="head", order=15, outline=out_sharp, shade=cel)
    s.poly("visor", [(-2, -10), (20, -8), (18, 4), (-2, 4)], visor, bone="head", order=16, outline=out_body)
    s.poly("visor_eye", [(5, -6), (15, -5), (15, -2), (5, -3)], gold, bone="head", order=17)

    # Front arm & layered pauldron
    s.ellipse("pauldron", (0, -4), (12, 11), gold, bone="arm_f", order=18, outline=out_body, shade=cel)
    s.stroke("arm_f_part", [(0, 0, 7.0), (16, 16, 6.0)], plate, bone="arm_f", order=19, outline=out_body, shade=cel)

    # Broadsword: one outlined full-blade underlay + two unoutlined facets clipped to it
    s.poly(
        "blade_base",
        [(8, -5), (56, -4), (68, 0), (56, 4), (8, 5)],
        blade,
        bone="sword",
        order=20,
        outline=out_sharp,
    )
    s.poly(
        "blade_upper",
        [(8, -5), (56, -4), (68, 0), (8, 0)],
        blade,
        bone="sword",
        order=21,
        clip_to="blade_base",
        normal=(0.0, -1.0),
    )
    s.poly(
        "blade_lower",
        [(8, 0), (68, 0), (56, 4), (8, 5)],
        blade,
        bone="sword",
        order=22,
        clip_to="blade_base",
        normal=(0.0, 1.0),
    )
    s.poly("sword_guard", [(2, -13), (9, -13), (9, 13), (2, 13)], gold, bone="sword", order=23, outline=out_sharp, shade=cel)
    s.poly("sword_grip", [(-12, -4), (3, -4), (3, 4), (-12, 4)], leather, bone="sword", order=24, outline=out_body)
    s.ellipse("sword_pommel", (-14, 0), (4.5, 4.5), gold, bone="sword", order=25, outline=out_body)

    # Crescent slash arc (hidden except active attack frames)
    s.poly(
        "slash_arc",
        bs.crescent_arc(154, 126, 78, 52, -75, 40, steps=18),
        slash_mat,
        order=26,
        outline=out_sharp,
        visible=False,
    )

    def solve_leg(hip: tuple[float, float], ankle: tuple[float, float], pitch_deg: float) -> dict[str, tuple[float, float, float]]:
        res = bs.solve_2bone_ik(hip, ankle, l_thigh, l_shin, bend_sign=1.0)
        return {
            "thigh": (hip[0], hip[1], res.upper_deg),
            "shin": (res.joint[0], res.joint[1], res.lower_deg),
            "foot": (res.end[0], res.end[1], pitch_deg),
        }

    def smooth_ribbon(chain: list[tuple[float, float]], widths: list[float]) -> dict:
        flat = bs.catmull_rom_flatten(chain, samples_per_seg=4)
        n = len(flat)
        interp_w = []
        for idx in range(n):
            t = idx / float(max(1, n - 1)) * (len(widths) - 1)
            k = min(len(widths) - 2, int(t))
            frac = t - k
            interp_w.append(widths[k] * (1.0 - frac) + widths[k + 1] * frac)
        return bs.shape_poly(bs.ribbon_polygon(flat, interp_w))

    # --- Clip 1: idle (6 frames, looping) ---
    n_idle = 6
    idle_cape = bs.periodic_spring_chain(
        anchor_fn=lambda p: (116.0, 112.0 + 3.0 * math.sin(2.0 * math.pi * p)),
        lengths=[24.0, 26.0, 26.0],
        n_frames=n_idle,
        dt=0.12,
        gravity=(-90.0, 240.0),
        wind_fn=lambda p: (-75.0 - 45.0 * math.sin(2.0 * math.pi * p), -15.0 * math.cos(2.0 * math.pi * p)),
    )
    idle_plume = bs.periodic_spring_chain(
        anchor_fn=lambda p: (122.0, 64.0 + 3.0 * math.sin(2.0 * math.pi * p)),
        lengths=[15.0, 14.0, 13.0],
        n_frames=n_idle,
        dt=0.12,
        gravity=(-160.0, 80.0),
        wind_fn=lambda p: (-65.0 * math.sin(2.0 * math.pi * p), 22.0 * math.cos(2.0 * math.pi * p)),
    )
    idle = s.clip("idle", loop=True, facing="right", travel_px=0.0)
    for i in range(n_idle):
        ph = i / float(n_idle)
        bob = 3.0 * math.sin(2.0 * math.pi * ph)
        hip_b = (120.0, 160.0 + bob)
        hip_f = (136.0, 160.0 + bob)
        lb = solve_leg(hip_b, (118.0, ground_y - ankle_h), 0.0)
        lf = solve_leg(hip_f, (138.0, ground_y - ankle_h), 0.0)
        bones = {
            "pelvis": (128.0, 154.0 + bob, 0.0),
            "chest": (128.0, 132.0 + bob, 0.0),
            "head": (130.0, 88.0 + bob, 1.5 * math.sin(2.0 * math.pi * ph)),
            "thigh_b": lb["thigh"],
            "shin_b": lb["shin"],
            "foot_b": lb["foot"],
            "thigh_f": lf["thigh"],
            "shin_f": lf["shin"],
            "foot_f": lf["foot"],
            "arm_b": (115.0, 114.0 + bob, 0.0),
            "arm_f": (142.0, 114.0 + bob, -4.0 + 2.5 * math.sin(2.0 * math.pi * ph)),
            "hand_f": (156.0, 132.0 + bob, 0.0),
            "sword": (158.0, 134.0 + bob, -28.0 + 4.0 * math.sin(2.0 * math.pi * ph)),
        }
        idle.frame(
            duration_ms=120,
            bones=bones,
            overrides=[
                {"part": "cape", "shape": smooth_ribbon(idle_cape[i], [10.0, 14.0, 18.0, 20.0])},
                {"part": "plume", "shape": smooth_ribbon(idle_plume[i], [5.5, 8.5, 6.5, 3.0])},
            ],
            boxes=[{"tag": "hurt", "x": 108, "y": 72 + bob, "w": 42, "h": 146}],
        )
    idle.contact("heel_f", 0, n_idle - 1, ground_y, part="boot_f")
    idle.contact("toe_f", 0, n_idle - 1, ground_y, part="boot_f")
    idle.contact("heel_b", 0, n_idle - 1, ground_y, part="boot_b")
    idle.contact("toe_b", 0, n_idle - 1, ground_y, part="boot_b")

    # --- Clip 2: walk (8 frames, looping, travel_px=64, 2-bone IK + heel/toe foot roll) ---
    n_walk = 8
    travel = 64.0
    walk_cape = bs.periodic_spring_chain(
        anchor_fn=lambda p: (114.0, 110.0 - 4.0 * abs(math.sin(2.0 * math.pi * p))),
        lengths=[25.0, 27.0, 27.0],
        n_frames=n_walk,
        dt=0.09,
        gravity=(-180.0, 190.0),
        wind_fn=lambda p: (-100.0 - 45.0 * math.sin(4.0 * math.pi * p), -25.0 * math.cos(2.0 * math.pi * p)),
    )
    walk_plume = bs.periodic_spring_chain(
        anchor_fn=lambda p: (122.0, 62.0 - 4.0 * abs(math.sin(2.0 * math.pi * p))),
        lengths=[16.0, 15.0, 14.0],
        n_frames=n_walk,
        dt=0.09,
        gravity=(-210.0, 60.0),
        wind_fn=lambda p: (-85.0 * math.sin(4.0 * math.pi * p), 18.0 * math.cos(2.0 * math.pi * p)),
    )
    walk = s.clip("walk", loop=True, facing="right", travel_px=travel)
    for i in range(n_walk):
        ph = i / float(n_walk)
        bob = -4.0 * abs(math.sin(2.0 * math.pi * ph))
        lean = 5.0 + 2.0 * math.sin(2.0 * math.pi * ph)
        pf = bs.foot_roll_pose(
            center_x=130.0,
            ground_y=ground_y,
            phase=ph,
            travel_px=travel,
            lift_px=15.0,
            heel_offset=8.0,
            toe_offset=12.0,
            ankle_height=ankle_h,
            stance_end=0.5,
        )
        pb = bs.foot_roll_pose(
            center_x=126.0,
            ground_y=ground_y,
            phase=(ph + 0.5) % 1.0,
            travel_px=travel,
            lift_px=15.0,
            heel_offset=8.0,
            toe_offset=12.0,
            ankle_height=ankle_h,
            stance_end=0.5,
        )
        hip_f = (133.0, 162.0 + bob)
        hip_b = (123.0, 162.0 + bob)
        lf = solve_leg(hip_f, pf["ankle"], pf["pitch_deg"])
        lb = solve_leg(hip_b, pb["ankle"], pb["pitch_deg"])

        arm_sw = 16.0 * math.sin(2.0 * math.pi * ph)
        bones = {
            "pelvis": (128.0, 156.0 + bob, 0.0),
            "chest": (128.0, 134.0 + bob, lean),
            "head": (132.0, 90.0 + bob, lean * 0.4),
            "thigh_b": lb["thigh"],
            "shin_b": lb["shin"],
            "foot_b": lb["foot"],
            "thigh_f": lf["thigh"],
            "shin_f": lf["shin"],
            "foot_f": lf["foot"],
            "arm_b": (115.0, 114.0 + bob, -arm_sw * 0.6),
            "arm_f": (142.0, 114.0 + bob, arm_sw * 0.5),
            "hand_f": (156.0 + 6.0 * math.sin(2.0 * math.pi * ph), 132.0 + bob, 0.0),
            "sword": (158.0 + 6.0 * math.sin(2.0 * math.pi * ph), 134.0 + bob, -22.0 + arm_sw * 0.5),
        }
        evs = []
        if i == 0:
            evs.append("heel_strike_r")
        elif i == 4:
            evs.append("heel_strike_l")
        walk.frame(
            duration_ms=90,
            bones=bones,
            overrides=[
                {"part": "cape", "shape": smooth_ribbon(walk_cape[i], [10.0, 14.0, 18.0, 21.0])},
                {"part": "plume", "shape": smooth_ribbon(walk_plume[i], [5.5, 8.5, 6.5, 3.0])},
            ],
            boxes=[bs.box("hurt", 108, 72 + bob, 42, 146)],
            events=evs,
        )
    # Front foot: heel planted frames 0..2, toe planted frames 2..4
    walk.contact("heel_f", 0, 2, ground_y, part="boot_f")
    walk.contact("toe_f", 2, 4, ground_y, part="boot_f")
    # Back foot: heel planted frames 4..6, toe planted frames 6..0 (wraps across loop seam)
    walk.contact("heel_b", 4, 6, ground_y, part="boot_b")
    walk.contact("toe_b", 6, 0, ground_y, part="boot_b")

    # --- Clip 3: attack (6 frames, non-looping, rotated blade facet lighting + lunge + hitboxes) ---
    atk_frames = [
        (-8.0, 4.0, -12.0, (132.0, 96.0), -120.0, None, None, ["windup"]),
        (-10.0, 6.0, -16.0, (124.0, 88.0), -145.0, None, None, []),
        (14.0, 6.0, 16.0, (166.0, 114.0), -25.0, (-80, 25), {"tag": "hit", "x": 168, "y": 54, "w": 72, "h": 88}, ["slash_active"]),
        (20.0, 8.0, 20.0, (176.0, 138.0), 40.0, (-45, 60), {"tag": "hit", "x": 170, "y": 82, "w": 74, "h": 92}, ["slash_peak"]),
        (12.0, 4.0, 12.0, (164.0, 146.0), 55.0, None, None, ["follow_through"]),
        (2.0, 0.0, 2.0, (158.0, 136.0), -18.0, None, None, ["recover"]),
    ]
    attack = s.clip("attack", loop=False, facing="right", travel_px=0.0)
    for lx, by, trot, sxy, srot, arc_deg, hbox, evs in atk_frames:
        hip_b = (118.0 + lx * 0.7, 162.0 + by)
        hip_f = (138.0 + lx, 162.0 + by)
        lb = solve_leg(hip_b, (112.0, ground_y - ankle_h), 0.0)
        lf = solve_leg(hip_f, (142.0 + max(0.0, lx * 0.8), ground_y - ankle_h), 0.0)
        cape_chain = [
            (114.0 + lx * 0.7, 112.0 + by),
            (88.0 + lx * 0.2, 138.0 + by),
            (64.0 - lx * 0.4, 170.0 + by),
            (46.0 - lx * 0.6, 196.0 + by),
        ]
        plume_chain = [
            (124.0 + lx * 0.8, 64.0 + by),
            (102.0 + lx * 0.4, 58.0 + by),
            (82.0 - lx * 0.2, 66.0 + by),
            (66.0 - lx * 0.4, 78.0 + by),
        ]
        arm_f_ang = math.degrees(math.atan2(sxy[1] - (114.0 + by), sxy[0] - (144.0 + lx))) - 45.0
        bones = {
            "pelvis": (128.0 + lx, 156.0 + by, 0.0),
            "chest": (128.0 + lx, 134.0 + by, trot),
            "head": (132.0 + lx, 90.0 + by, trot * 0.5),
            "thigh_b": lb["thigh"],
            "shin_b": lb["shin"],
            "foot_b": lb["foot"],
            "thigh_f": lf["thigh"],
            "shin_f": lf["shin"],
            "foot_f": lf["foot"],
            "arm_b": (114.0 + lx * 0.8, 116.0 + by, -18.0 if lx > 0 else 12.0),
            "arm_f": (144.0 + lx, 114.0 + by, arm_f_ang),
            "hand_f": (sxy[0] - 2.0, sxy[1] - 2.0, srot * 0.5),
            "sword": (sxy[0], sxy[1], srot),
        }
        overrides = [
            {"part": "cape", "shape": smooth_ribbon(cape_chain, [10.0, 14.0, 18.0, 20.0])},
            {"part": "plume", "shape": smooth_ribbon(plume_chain, [5.5, 8.5, 6.5, 3.0])},
        ]
        if arc_deg is not None:
            overrides.append(
                {
                    "part": "slash_arc",
                    "visible": True,
                    "shape": bs.shape_poly(
                        bs.crescent_arc(158.0 + lx * 0.6, 126.0, 82.0, 54.0, arc_deg[0], arc_deg[1], steps=18)
                    ),
                }
            )
        else:
            overrides.append({"part": "slash_arc", "visible": False})
        boxes = [{"tag": "hurt", "x": 108 + lx, "y": 74 + by, "w": 42, "h": 144}]
        if hbox is not None:
            boxes.append(hbox)
        attack.frame(duration_ms=80, bones=bones, overrides=overrides, boxes=boxes, events=evs)

    return s


if __name__ == "__main__":
    knight = build_vector_knight()
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("target/vector_knight_out")
    out_dir.mkdir(parents=True, exist_ok=True)
    knight.save(out_dir / "vector_knight.sprite.json")
    rep = knight.build(out_dir, sheet_layout="dual", audit=True)
    print(rep)
