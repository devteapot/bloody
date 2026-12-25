"""Reference 128x96 indexed-palette pixel-art knight built with `bloody_sprite`.

Demonstrates:
  - 128x96 pixel mode with strict 15-color indexed palette
  - Idle (with eye blink `stamp` override), walk (`travel_px=32`, grounded foot contacts),
    and attack (rotated outlined broadsword, crescent slash arc, moving hurtbox, active hitboxes)
  - Periodic damped spring cape and helmet plume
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


def build_pixel_knight() -> bs.Sprite:
    s = bs.Sprite(
        name="pixel_knight",
        width=128,
        height=96,
        pivot=(64, 84),
        mode="pixel",
        supersample=1,
        light_dir=(-0.6, -0.8),
        max_colors=15,
    )

    s.palette_dict(
        {
            "ink": "#14141F",
            "steel_dark": "#4A566B",
            "steel": "#8393AC",
            "steel_lit": "#CAD6E8",
            "gold_dark": "#9C6B1E",
            "gold": "#E2A832",
            "gold_lit": "#FFE07A",
            "cape_dark": "#6E1826",
            "cape": "#B42738",
            "cape_lit": "#E54B58",
            "leather_dark": "#3F261A",
            "leather": "#6B422B",
            "eye": "#FFF4C2",
            "slash_lit": "#F4FCFF",
            "slash": "#7AD8F5",
        }
    )

    armor = s.material("armor", base="steel", lit="steel_lit", shade="steel_dark", outline="ink")
    gold = s.material("gold", base="gold", lit="gold_lit", shade="gold_dark", outline="ink")
    cape = s.material("cape", base="cape", lit="cape_lit", shade="cape_dark", outline="ink")
    leather = s.material("leather", base="leather", lit="gold_dark", shade="leather_dark", outline="ink")
    slash_mat = s.material("slash", base="slash", lit="slash_lit", shade="steel_lit", outline="ink")

    # Skeleton hierarchy (canvas coords: +X right, +Y down, ground at y=84)
    s.bone("root", at=(64, 62))
    s.bone("torso", parent="root", at=(64, 54))
    s.bone("head", parent="torso", at=(65, 36))
    s.bone("leg_back", parent="root", at=(60, 66))
    s.bone("leg_front", parent="root", at=(68, 66))
    s.bone("foot_back", parent="leg_back", at=(60, 80))
    s.bone("foot_front", parent="leg_front", at=(68, 80))
    s.bone("arm_back", parent="torso", at=(58, 46))
    s.bone("arm_front", parent="torso", at=(71, 46))
    s.bone("sword", parent="arm_front", at=(77, 52))

    s.socket("foot_back_sole", bone="foot_back", at=(0, 4))
    s.socket("foot_front_sole", bone="foot_front", at=(0, 4))
    s.socket("sword_tip", bone="sword", at=(25, 0))

    ink_out = bs.outline(1, "ink")
    shade_1 = bs.shade(1, 1)

    # Flowing cape (overridden per frame by spring chain)
    s.poly(
        "cape",
        [(57, 45), (46, 56), (40, 74), (50, 78), (58, 66), (62, 50)],
        cape,
        order=1,
        outline=ink_out,
        shade=shade_1,
        trim_orphans=True,
    )

    # Helmet plume (overridden per frame by spring chain)
    s.poly(
        "plume",
        [(62, 24), (52, 22), (44, 28), (50, 32), (60, 29)],
        cape,
        order=2,
        outline=ink_out,
        shade=shade_1,
        trim_orphans=True,
    )

    # Back leg & boot (bottom fill at local y=3 so 1px ink outline sits on row 83 = ground_y - 1)
    s.poly("leg_back_part", [(-3, 0), (3, 0), (3, 15), (-3, 15)], armor, bone="leg_back", order=3, outline=ink_out, shade=shade_1)
    s.poly("boot_back", [(-4, -2), (5, -2), (6, 3), (-4, 3)], leather, bone="foot_back", order=4, outline=ink_out, shade=shade_1)

    # Shield (back arm)
    s.poly("shield", [(-6, -6), (5, -6), (6, 6), (0, 12), (-6, 6)], armor, bone="arm_back", order=5, outline=ink_out, shade=shade_1)
    s.ellipse("shield_boss", (0, 1), (3, 4), gold, bone="arm_back", order=6, outline=ink_out)

    # Torso cuirass & belt
    s.poly("torso_plate", [(-8, -10), (8, -10), (9, 8), (6, 13), (-6, 13), (-9, 8)], armor, bone="torso", order=7, outline=ink_out, shade=shade_1)
    s.poly("belt", [(-8, 6), (8, 6), (8, 10), (-8, 10)], gold, bone="torso", order=8, outline=ink_out)
    s.poly("tabard", [(-4, 10), (4, 10), (5, 19), (-5, 19)], cape, bone="torso", order=9, outline=ink_out, shade=shade_1)

    # Front leg & boot
    s.poly("leg_front_part", [(-3, 0), (3, 0), (3, 15), (-3, 15)], armor, bone="leg_front", order=10, outline=ink_out, shade=shade_1)
    s.poly("boot_front", [(-4, -2), (5, -2), (6, 3), (-4, 3)], leather, bone="foot_front", order=11, outline=ink_out, shade=shade_1)

    # Helmet & visor & stamp eyes
    s.ellipse("helmet", (0, -2), (9, 9), armor, bone="head", order=12, outline=ink_out, shade=shade_1)
    s.poly("helmet_crest", [(-2, -12), (4, -11), (6, -7), (-3, -8)], gold, bone="head", order=13, outline=ink_out)
    s.poly("visor_slit", [(-1, -4), (8, -4), (8, 1), (-1, 1)], leather, bone="head", order=14)
    eyes_open = ["E.E", "E.E"]
    eyes_blink = ["...", "I.I"]
    s.stamp("eyes", (1, -3), eyes_open, legend={"E": "eye", "I": "ink"}, bone="head", order=15, upright=True)

    # Front arm & pauldron
    s.ellipse("pauldron", (0, -2), (5, 5), gold, bone="arm_front", order=16, outline=ink_out, shade=shade_1)
    s.poly("arm_front_part", [(-3, 0), (3, 0), (4, 9), (-2, 9)], armor, bone="arm_front", order=17, outline=ink_out, shade=shade_1)

    # Broadsword (attached to sword bone)
    s.poly("sword_blade", [(3, -2), (25, -2), (28, 0), (25, 2), (3, 2)], armor, bone="sword", order=18, outline=ink_out, shade=shade_1, trim_orphans=True)
    s.poly("sword_guard", [(0, -5), (4, -5), (4, 5), (0, 5)], gold, bone="sword", order=19, outline=ink_out)
    s.poly("sword_hilt", [(-5, -2), (1, -2), (1, 2), (-5, 2)], leather, bone="sword", order=20, outline=ink_out)

    # Crescent slash arc (hidden except during attack swing)
    s.poly(
        "slash_arc",
        bs.crescent_arc(76, 48, 32, 20, -65, 35, steps=12),
        slash_mat,
        order=21,
        outline=ink_out,
        visible=False,
        trim_orphans=True,
    )

    def make_cape_poly(chain: list[tuple[float, float]]) -> dict:
        pts = bs.ribbon_polygon(chain, [4.5, 6.0, 7.5, 8.0])
        return bs.shape_poly(pts)

    def make_plume_poly(chain: list[tuple[float, float]]) -> dict:
        pts = bs.ribbon_polygon(chain, [2.5, 3.8, 3.0, 1.8])
        return bs.shape_poly(pts)

    # --- Clip 1: idle (6 frames, looping, blinking eyes) ---
    n_idle = 6
    idle_cape = bs.periodic_spring_chain(
        anchor_fn=lambda p: (58.0, 44.0 + 1.2 * math.sin(2.0 * math.pi * p)),
        lengths=[9.0, 10.0, 10.0],
        n_frames=n_idle,
        dt=0.13,
        gravity=(-60.0, 180.0),
        wind_fn=lambda p: (-45.0 - 25.0 * math.sin(2.0 * math.pi * p), -10.0 * math.cos(2.0 * math.pi * p)),
    )
    idle_plume = bs.periodic_spring_chain(
        anchor_fn=lambda p: (62.0, 26.0 + 1.2 * math.sin(2.0 * math.pi * p)),
        lengths=[6.0, 6.0, 5.5],
        n_frames=n_idle,
        dt=0.13,
        gravity=(-110.0, 70.0),
        wind_fn=lambda p: (-40.0 * math.sin(2.0 * math.pi * p), 18.0 * math.cos(2.0 * math.pi * p)),
    )
    idle = s.clip("idle", loop=True, facing="right", travel_px=0.0)
    for i in range(n_idle):
        ph = i / float(n_idle)
        bob = 1.5 * math.sin(2.0 * math.pi * ph)
        sw_rot = -22.0 + 4.0 * math.sin(2.0 * math.pi * ph)
        bones = {
            "root": (64.0, 62.0 + bob, 0.0),
            "torso": (64.0, 54.0 + bob, 0.0),
            "head": (65.0, 36.0 + bob, 0.0),
            "leg_back": (59.0, 66.0 + bob * 0.4, 0.0),
            "leg_front": (69.0, 66.0 + bob * 0.4, 0.0),
            "foot_back": (59.0, 80.0, 0.0),
            "foot_front": (69.0, 80.0, 0.0),
            "arm_back": (58.0, 47.0 + bob, 0.0),
            "arm_front": (71.0, 46.0 + bob, -4.0 + 2.0 * math.sin(2.0 * math.pi * ph)),
            "sword": (77.0, 54.5 + bob, sw_rot),
        }
        overrides = [
            {"part": "cape", "shape": make_cape_poly(idle_cape[i])},
            {"part": "plume", "shape": make_plume_poly(idle_plume[i])},
        ]
        if i == 4:
            overrides.append(
                bs.part_override("eyes", shape=bs.shape_stamp((1, -3), eyes_blink, {"E": "eye", "I": "ink"}, upright=True))
            )
        idle.frame(
            duration_ms=130,
            bones=bones,
            overrides=overrides,
            boxes=[bs.box("hurt", 55, 30 + bob, 18, 52)],
        )
    idle.contact("foot_front_sole", 0, n_idle - 1, 84.0, part="boot_front")
    idle.contact("foot_back_sole", 0, n_idle - 1, 84.0, part="boot_back")

    # --- Clip 2: walk (8 frames, looping, travel_px=32, grounded contacts) ---
    n_walk = 8
    travel = 32.0
    walk_cape = bs.periodic_spring_chain(
        anchor_fn=lambda p: (58.0, 43.0 + 2.0 * abs(math.sin(2.0 * math.pi * p))),
        lengths=[9.5, 10.5, 10.5],
        n_frames=n_walk,
        dt=0.09,
        gravity=(-120.0, 140.0),
        wind_fn=lambda p: (-60.0 - 30.0 * math.sin(4.0 * math.pi * p), -20.0 * math.cos(2.0 * math.pi * p)),
    )
    walk_plume = bs.periodic_spring_chain(
        anchor_fn=lambda p: (62.0, 25.0 + 2.0 * abs(math.sin(2.0 * math.pi * p))),
        lengths=[6.5, 6.0, 5.5],
        n_frames=n_walk,
        dt=0.09,
        gravity=(-150.0, 50.0),
        wind_fn=lambda p: (-55.0 * math.sin(4.0 * math.pi * p), 14.0 * math.cos(2.0 * math.pi * p)),
    )
    walk = s.clip("walk", loop=True, facing="right", travel_px=travel)
    for i in range(n_walk):
        ph = i / float(n_walk)
        # Front foot stance frames 0..3 (exact -4 px per frame), swing frames 4..7
        if i <= 3:
            ff_x = 70.0 - 4.0 * i
            ff_y = 80.0
        else:
            u = (i - 3) / 5.0
            ff_x = 58.0 + 12.0 * (0.5 - 0.5 * math.cos(math.pi * u))
            ff_y = 80.0 - 6.0 * math.sin(math.pi * u)
        # Back foot stance frames 4..7 (exact -4 px per frame), swing frames 0..3
        if i >= 4:
            fb_x = 70.0 - 4.0 * (i - 4)
            fb_y = 80.0
        else:
            u = (i + 1) / 5.0
            fb_x = 58.0 + 12.0 * (0.5 - 0.5 * math.cos(math.pi * u))
            fb_y = 80.0 - 6.0 * math.sin(math.pi * u)

        bob = -2.0 * abs(math.sin(2.0 * math.pi * ph))
        lean = 4.0 + 2.0 * math.sin(2.0 * math.pi * ph)
        arm_swing = 14.0 * math.sin(2.0 * math.pi * ph)
        hip_f = (65.0, 65.0 + bob)
        hip_b = (63.0, 65.0 + bob)
        ang_f = math.degrees(math.atan2(ff_y - hip_f[1], ff_x - hip_f[0])) - 90.0
        ang_b = math.degrees(math.atan2(fb_y - hip_b[1], fb_x - hip_b[0])) - 90.0
        hand_x = 72.0 + 3.0 * math.sin(2.0 * math.pi * ph)
        hand_y = 52.0 + bob
        bones = {
            "root": (64.0, 61.0 + bob, 0.0),
            "torso": (64.0, 53.0 + bob, lean),
            "head": (66.0, 35.0 + bob, lean * 0.5),
            "leg_back": (hip_b[0], hip_b[1], ang_b),
            "leg_front": (hip_f[0], hip_f[1], ang_f),
            "foot_back": (fb_x, fb_y, 0.0),
            "foot_front": (ff_x, ff_y, 0.0),
            "arm_back": (58.0, 46.0 + bob, -arm_swing * 0.5),
            "arm_front": (71.0, 45.0 + bob, arm_swing * 0.6),
            "sword": (hand_x, hand_y, -18.0 + arm_swing * 0.6),
        }
        evs = []
        if i == 0:
            evs.append("step_r")
        elif i == 4:
            evs.append("step_l")
        walk.frame(
            duration_ms=90,
            bones=bones,
            overrides=[
                {"part": "cape", "shape": make_cape_poly(walk_cape[i])},
                {"part": "plume", "shape": make_plume_poly(walk_plume[i])},
            ],
            boxes=[{"tag": "hurt", "x": 55, "y": 29 + bob, "w": 18, "h": 53}],
            events=evs,
        )
    walk.contact("foot_front_sole", 0, 3, 84.0, part="boot_front")
    walk.contact("foot_back_sole", 4, 7, 84.0, part="boot_back")

    # --- Clip 3: attack (6 frames, non-looping, lunge + rotated sword + crescent slash + active hitboxes) ---
    atk_specs = [
        # (lunge_x, bob_y, torso_rot, sword_xy, sword_rot, slash_arc_range, hit_box, events)
        (-3.0, 1.0, -10.0, (66.0, 39.0), -115.0, None, None, ["windup"]),
        (-4.0, 2.0, -14.0, (63.0, 35.0), -135.0, None, None, []),
        (6.0, 1.5, 14.0, (82.0, 45.0), -18.0, (-80, 25), {"tag": "hit", "x": 82, "y": 20, "w": 32, "h": 38}, ["slash_active"]),
        (9.0, 2.0, 18.0, (85.0, 56.0), 32.0, (-45, 58), {"tag": "hit", "x": 84, "y": 30, "w": 32, "h": 40}, ["slash_peak"]),
        (5.0, 1.0, 10.0, (80.0, 58.0), 42.0, None, None, ["follow_through"]),
        (1.0, 0.0, 2.0, (76.0, 54.0), -12.0, None, None, ["recover"]),
    ]
    attack = s.clip("attack", loop=False, facing="right", travel_px=0.0)
    for idx, (lx, by, trot, sxy, srot, arc_deg, hbox, evs) in enumerate(atk_specs):
        cape_pts = [
            (58.0 + lx * 0.7, 44.0 + by),
            (46.0 + lx * 0.3, 52.0 + by),
            (36.0 - lx * 0.4, 65.0 + by),
            (28.0 - lx * 0.6, 76.0 + by),
        ]
        plume_pts = [
            (62.0 + lx * 0.8, 26.0 + by),
            (53.0 + lx * 0.4, 24.0 + by),
            (45.0 - lx * 0.2, 27.0 + by),
            (38.0 - lx * 0.4, 31.0 + by),
        ]
        arm_f_ang = math.degrees(math.atan2(sxy[1] - (46.0 + by), sxy[0] - (72.0 + lx))) - 90.0
        bones = {
            "root": (64.0 + lx, 62.0 + by, 0.0),
            "torso": (64.0 + lx, 54.0 + by, trot),
            "head": (66.0 + lx, 36.0 + by, trot * 0.5),
            "leg_back": (58.0 + lx * 0.5, 65.0 + by, 14.0 if lx > 0 else -4.0),
            "leg_front": (69.0 + lx, 65.0 + by, -14.0 if lx > 0 else 4.0),
            "foot_back": (56.0, 80.0, 0.0),
            "foot_front": (72.0 + max(0.0, lx * 0.8), 80.0, 0.0),
            "arm_back": (57.0 + lx * 0.8, 47.0 + by, -15.0 if lx > 0 else 10.0),
            "arm_front": (72.0 + lx, 46.0 + by, arm_f_ang),
            "sword": (sxy[0], sxy[1], srot),
        }
        overrides = [
            {"part": "cape", "shape": make_cape_poly(cape_pts)},
            {"part": "plume", "shape": make_plume_poly(plume_pts)},
        ]
        if arc_deg is not None:
            overrides.append(
                {
                    "part": "slash_arc",
                    "visible": True,
                    "shape": bs.shape_poly(bs.crescent_arc(78.0 + lx * 0.6, 48.0, 34.0, 21.0, arc_deg[0], arc_deg[1], steps=12)),
                }
            )
        else:
            overrides.append({"part": "slash_arc", "visible": False})
        boxes = [{"tag": "hurt", "x": 55 + lx, "y": 30 + by, "w": 18, "h": 52}]
        if hbox is not None:
            boxes.append(hbox)
        attack.frame(duration_ms=75, bones=bones, overrides=overrides, boxes=boxes, events=evs)

    return s


if __name__ == "__main__":
    knight = build_pixel_knight()
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("target/pixel_knight_out")
    out_dir.mkdir(parents=True, exist_ok=True)
    knight.save(out_dir / "pixel_knight.sprite.json")
    rep = knight.build(out_dir, sheet_layout="dual", audit=True)
    print(rep)
