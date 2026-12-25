"""Python 3 authoring SDK for Bloody's 2D Sprite Author (`bloody.sprite/1`).

Builds canonical `bloody.sprite/1` JSON documents matching `pkg/sprite_author/document.blood`,
provides plain-Python 2D animation and geometry helpers (2-bone IK, heel/toe foot roll,
periodic damped spring chains, Catmull-Rom spline flattening, parametric vertex warps),
invokes the CPU-only `sprite_author_native` CLI for validation, rendering, auditing, packing,
and building, and pushes live documents over loopback TCP to `sprite_author_native serve`.

Runs purely on the Python 3 standard library.
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
from typing import Any, Callable, Iterable, Sequence


SCHEMA = "bloody.sprite/1"


def resolve_binary(bin_path: str | os.PathLike[str] | None = None) -> Path:
    if bin_path is not None:
        p = Path(bin_path)
        if p.is_file():
            return p
        raise FileNotFoundError(f"sprite_author_native binary not found at {p}")
    env = os.environ.get("BLOODY_SPRITE_AUTHOR_BIN")
    if env:
        p = Path(env)
        if p.is_file():
            return p
    repo_root = Path(__file__).resolve().parents[3]
    local = repo_root / "target" / "sprite_author_native"
    if local.is_file():
        return local
    found = shutil.which("sprite_author_native")
    if found:
        return Path(found)
    raise FileNotFoundError(
        "sprite_author_native binary not found; build it with "
        "`blood build sprite_author_native.main -o target/sprite_author_native`"
    )


# ---------------------------------------------------------------------------
# Plain-Python 2D animation & geometry helpers
# ---------------------------------------------------------------------------


def solve_2bone_ik(
    root: tuple[float, float],
    target: tuple[float, float],
    l1: float,
    l2: float,
    bend_sign: float = 1.0,
) -> tuple[tuple[float, float], tuple[float, float], float, float]:
    """Solves 2-bone 2D IK in canvas coordinates (+X right, +Y down).

    Returns `(mid_xy, end_xy, upper_deg, lower_deg)` where angles are world rotations in degrees
    measured from +X toward +Y.
    """
    rx, ry = float(root[0]), float(root[1])
    tx, ty = float(target[0]), float(target[1])
    dx = tx - rx
    dy = ty - ry
    dist = math.hypot(dx, dy)
    min_d = abs(l1 - l2) + 1e-4
    max_d = l1 + l2 - 1e-4
    clamped = max(min_d, min(max_d, dist))
    base_ang = math.atan2(dy, dx) if dist > 1e-6 else math.pi * 0.5
    cos_a = (l1 * l1 + clamped * clamped - l2 * l2) / (2.0 * l1 * clamped)
    cos_a = max(-1.0, min(1.0, cos_a))
    ang1 = base_ang - bend_sign * math.acos(cos_a)
    mx = rx + math.cos(ang1) * l1
    my = ry + math.sin(ang1) * l1
    if dist > 1e-6:
        ex = rx + (dx / dist) * clamped
        ey = ry + (dy / dist) * clamped
    else:
        ex = mx + l2
        ey = my
    ang2 = math.atan2(ey - my, ex - mx)
    return (mx, my), (ex, ey), math.degrees(ang1), math.degrees(ang2)


def foot_roll_pose(
    center_x: float,
    ground_y: float,
    phase: float,
    travel_px: float,
    lift_px: float,
    heel_offset: float,
    toe_offset: float,
    ankle_height: float,
    stance_end: float = 0.5,
) -> dict[str, Any]:
    """Computes a foot-roll ankle, heel, and toe pose over normalized phase `p in [0, 1)`.

    During stance (`phase <= stance_end`):
      - `0.00..0.15`: heel strike planted on `ground_y` while toe lowers.
      - `0.15..0.38`: flat foot planted on `ground_y` moving backward at exact `-travel_px` speed.
      - `0.38..0.50`: toe-off with toe planted on `ground_y` while heel lifts.
    During swing (`phase > stance_end`):
      - foot arcs smoothly forward above `ground_y` back to heel-strike position.
    """
    p = phase % 1.0
    # Half-stride travel during stance matches travel_px * phase exactly so planted sockets never slide!
    start_x = center_x + travel_px * 0.25
    if p <= stance_end:
        # Backward progression at exact world-travel rate `-travel_px * p`
        stance_x = start_x - travel_px * p
        heel_phase = stance_end * 0.28
        toe_phase = stance_end * 0.72
        if p < heel_phase:
            u = p / max(heel_phase, 1e-6)
            pitch_deg = -16.0 * (1.0 - u)
            heel = (stance_x - heel_offset, ground_y)
            rad = math.radians(pitch_deg)
            span = heel_offset + toe_offset
            toe = (heel[0] + math.cos(rad) * span, heel[1] + math.sin(rad) * span)
            ankle = (heel[0] + heel_offset * math.cos(rad), heel[1] + heel_offset * math.sin(rad) - ankle_height)
            contact = "heel"
        elif p <= toe_phase:
            pitch_deg = 0.0
            heel = (stance_x - heel_offset, ground_y)
            toe = (stance_x + toe_offset, ground_y)
            ankle = (stance_x, ground_y - ankle_height)
            contact = "both"
        else:
            u = (p - toe_phase) / max(stance_end - toe_phase, 1e-6)
            pitch_deg = 22.0 * u
            toe = (stance_x + toe_offset, ground_y)
            rad = math.radians(pitch_deg)
            span = heel_offset + toe_offset
            heel = (toe[0] - math.cos(rad) * span, toe[1] - math.sin(rad) * span)
            ankle = (toe[0] - toe_offset * math.cos(rad), toe[1] - toe_offset * math.sin(rad) - ankle_height)
            contact = "toe"
    else:
        u = (p - stance_end) / max(1.0 - stance_end, 1e-6)
        s = 0.5 - 0.5 * math.cos(math.pi * u)
        end_x = start_x - travel_px * stance_end
        cx = end_x + (start_x - end_x) * s
        arc_y = ground_y - lift_px * math.sin(math.pi * u)
        pitch_deg = 22.0 * (1.0 - u) - 16.0 * u
        rad = math.radians(pitch_deg)
        ankle = (cx, arc_y - ankle_height)
        heel = (cx - heel_offset * math.cos(rad), arc_y - heel_offset * math.sin(rad))
        toe = (cx + toe_offset * math.cos(rad), arc_y + toe_offset * math.sin(rad))
        contact = "none"

    return {
        "ankle": ankle,
        "heel": heel,
        "toe": toe,
        "pitch_deg": pitch_deg,
        "contact": contact,
    }


def periodic_spring_chain(
    anchor_fn: Callable[[float], tuple[float, float]],
    lengths: Sequence[float],
    n_frames: int,
    dt: float = 0.08,
    stiffness: float = 28.0,
    damping: float = 7.5,
    gravity: tuple[float, float] = (-90.0, 220.0),
    wind_fn: Callable[[float], tuple[float, float]] | None = None,
    warmup_cycles: int = 6,
    substeps: int = 6,
) -> list[list[tuple[float, float]]]:
    """Integrates a damped spring chain over `warmup_cycles` full periods so the returned
    `n_frames` poses wrap smoothly from frame `n_frames - 1` back to frame `0`.
    """
    m = len(lengths)
    ax0, ay0 = anchor_fn(0.0)
    gx, gy = gravity
    glen = math.hypot(gx, gy) or 1.0
    dx0, dy0 = gx / glen, gy / glen
    pos = [(ax0, ay0)]
    vel = [(0.0, 0.0)]
    for length in lengths:
        px, py = pos[-1]
        pos.append((px + dx0 * length, py + dy0 * length))
        vel.append((0.0, 0.0))

    total_steps = (warmup_cycles + 1) * n_frames * substeps
    h = dt / float(substeps)
    recorded: list[list[tuple[float, float]]] = []
    record_start = warmup_cycles * n_frames * substeps

    for step in range(total_steps):
        frame_pos = step / float(substeps)
        phase = (frame_pos % float(n_frames)) / float(n_frames)
        pos[0] = anchor_fn(phase)
        vel[0] = (0.0, 0.0)
        wx, wy = wind_fn(phase) if wind_fn is not None else (0.0, 0.0)

        for i in range(1, m + 1):
            px, py = pos[i]
            vx, vy = vel[i]
            # Target rests along gravity direction from parent
            tx = pos[i - 1][0] + dx0 * lengths[i - 1]
            ty = pos[i - 1][1] + dy0 * lengths[i - 1]
            fx = stiffness * (tx - px) - damping * vx + gx + wx
            fy = stiffness * (ty - py) - damping * vy + gy + wy
            vx += fx * h
            vy += fy * h
            px += vx * h
            py += vy * h
            # Hard length constraint relative to parent
            rx = px - pos[i - 1][0]
            ry = py - pos[i - 1][1]
            rlen = math.hypot(rx, ry) or 1e-6
            nx = pos[i - 1][0] + (rx / rlen) * lengths[i - 1]
            ny = pos[i - 1][1] + (ry / rlen) * lengths[i - 1]
            # Adjust velocity slightly for constraint projection
            vx += (nx - px) / max(h, 1e-4) * 0.25
            vy += (ny - py) / max(h, 1e-4) * 0.25
            pos[i] = (nx, ny)
            vel[i] = (vx, vy)

        if step >= record_start and (step - record_start) % substeps == 0:
            recorded.append(list(pos))

    return recorded[:n_frames]


def catmull_rom_flatten(
    points: Sequence[tuple[float, float]],
    samples_per_seg: int = 6,
    closed: bool = False,
) -> list[tuple[float, float]]:
    """Flattens a Catmull-Rom spline into a dense polyline/polygon."""
    pts = [(float(p[0]), float(p[1])) for p in points]
    n = len(pts)
    if n < 3:
        return pts
    out: list[tuple[float, float]] = []
    segs = n if closed else n - 1
    for i in range(segs):
        p0 = pts[(i - 1) % n] if closed else pts[max(0, i - 1)]
        p1 = pts[i % n]
        p2 = pts[(i + 1) % n]
        p3 = pts[(i + 2) % n] if closed else pts[min(n - 1, i + 2)]
        count = samples_per_seg
        for s in range(count):
            t = s / float(count)
            t2 = t * t
            t3 = t2 * t
            x = 0.5 * (
                (2.0 * p1[0])
                + (-p0[0] + p2[0]) * t
                + (2.0 * p0[0] - 5.0 * p1[0] + 4.0 * p2[0] - p3[0]) * t2
                + (-p0[0] + 3.0 * p1[0] - 3.0 * p2[0] + p3[0]) * t3
            )
            y = 0.5 * (
                (2.0 * p1[1])
                + (-p0[1] + p2[1]) * t
                + (2.0 * p0[1] - 5.0 * p1[1] + 4.0 * p2[1] - p3[1]) * t2
                + (-p0[1] + 3.0 * p1[1] - 3.0 * p2[1] + p3[1]) * t3
            )
            out.append((x, y))
    if not closed:
        out.append(pts[-1])
    return out


def warp_polygon(
    points: Sequence[tuple[float, float]],
    fn: Callable[[float, float, int], tuple[float, float]],
) -> list[tuple[float, float]]:
    """Applies a parametric vertex warp `(x, y, idx) -> (x', y')` to a polygon."""
    return [fn(float(p[0]), float(p[1]), i) for i, p in enumerate(points)]


def ribbon_polygon(
    chain: Sequence[tuple[float, float]],
    half_widths: Sequence[float],
) -> list[tuple[float, float]]:
    """Builds a closed ribbon polygon around a polyline with per-node half widths."""
    n = len(chain)
    if n < 2:
        return list(chain)
    left: list[tuple[float, float]] = []
    right: list[tuple[float, float]] = []
    for i in range(n):
        if i == 0:
            tx = chain[1][0] - chain[0][0]
            ty = chain[1][1] - chain[0][1]
        elif i == n - 1:
            tx = chain[-1][0] - chain[-2][0]
            ty = chain[-1][1] - chain[-2][1]
        else:
            tx = chain[i + 1][0] - chain[i - 1][0]
            ty = chain[i + 1][1] - chain[i - 1][1]
        tl = math.hypot(tx, ty) or 1.0
        nx, ny = -ty / tl, tx / tl
        hw = float(half_widths[min(i, len(half_widths) - 1)])
        left.append((chain[i][0] + nx * hw, chain[i][1] + ny * hw))
        right.append((chain[i][0] - nx * hw, chain[i][1] - ny * hw))
    return left + list(reversed(right))


def crescent_arc(
    cx: float,
    cy: float,
    r_outer: float,
    r_inner: float,
    start_deg: float,
    end_deg: float,
    steps: int = 14,
) -> list[tuple[float, float]]:
    """Builds a tapered crescent slash arc polygon between `start_deg` and `end_deg`."""
    outer: list[tuple[float, float]] = []
    inner: list[tuple[float, float]] = []
    for i in range(steps + 1):
        t = i / float(steps)
        ang = math.radians(start_deg + (end_deg - start_deg) * t)
        ca, sa = math.cos(ang), math.sin(ang)
        taper = math.sin(math.pi * t)
        ri = r_outer - (r_outer - r_inner) * taper
        outer.append((cx + ca * r_outer, cy + sa * r_outer))
        inner.append((cx + ca * ri, cy + sa * ri))
    return outer + list(reversed(inner[1:-1]))


# ---------------------------------------------------------------------------
# Document builder (`bloody.sprite/1`)
# ---------------------------------------------------------------------------


def _shape_poly(points: Sequence[tuple[float, float]], normal: tuple[float, float] | None = None) -> dict[str, Any]:
    d: dict[str, Any] = {
        "kind": "poly",
        "points": [[round(float(p[0]), 3), round(float(p[1]), 3)] for p in points],
    }
    if normal is not None:
        d["normal"] = [round(float(normal[0]), 4), round(float(normal[1]), 4)]
    return d


def _shape_stroke(points: Sequence[tuple[float, float, float]]) -> dict[str, Any]:
    return {
        "kind": "stroke",
        "stroke_points": [[round(float(p[0]), 3), round(float(p[1]), 3), round(float(p[2]), 3)] for p in points],
    }


def _shape_ellipse(
    center: tuple[float, float],
    radii: tuple[float, float],
    rot_deg: float = 0.0,
) -> dict[str, Any]:
    return {
        "kind": "ellipse",
        "cx": round(float(center[0]), 3),
        "cy": round(float(center[1]), 3),
        "rx": round(float(radii[0]), 3),
        "ry": round(float(radii[1]), 3),
        "rot_deg": round(float(rot_deg), 3),
    }


def _shape_stamp(
    at: tuple[float, float],
    rows: Sequence[str],
    legend: dict[str, str] | None = None,
) -> dict[str, Any]:
    d: dict[str, Any] = {
        "kind": "stamp",
        "x": round(float(at[0]), 3),
        "y": round(float(at[1]), 3),
        "rows": list(rows),
    }
    if legend:
        d["legend"] = dict(legend)
    return d


shape_poly = _shape_poly
shape_stroke = _shape_stroke
shape_ellipse = _shape_ellipse
shape_stamp = _shape_stamp


class ClipBuilder:
    def __init__(self, data: dict[str, Any]) -> None:
        self._data = data

    def frame(
        self,
        duration_ms: int = 100,
        bones: dict[str, tuple[float, float, float]] | Sequence[dict[str, Any]] | None = None,
        overrides: Sequence[dict[str, Any]] | None = None,
        boxes: Sequence[dict[str, Any]] | None = None,
        sockets: Sequence[dict[str, Any]] | None = None,
        events: Sequence[str] | None = None,
    ) -> "ClipBuilder":
        fr: dict[str, Any] = {"duration_ms": int(duration_ms)}
        if bones:
            if isinstance(bones, dict):
                fr["bones"] = [
                    {
                        "bone": k,
                        "x": round(float(v[0]), 3),
                        "y": round(float(v[1]), 3),
                        "rot_deg": round(float(v[2]), 3),
                    }
                    for k, v in bones.items()
                ]
            else:
                fr["bones"] = list(bones)
        if overrides:
            fr["overrides"] = list(overrides)
        if boxes:
            fr["boxes"] = [
                {
                    "tag": str(b["tag"]),
                    "x": round(float(b["x"]), 3),
                    "y": round(float(b["y"]), 3),
                    "w": round(float(b["w"]), 3),
                    "h": round(float(b["h"]), 3),
                }
                for b in boxes
            ]
        if sockets:
            fr["sockets"] = [
                {
                    "name": str(s["name"]),
                    "x": round(float(s["x"]), 3),
                    "y": round(float(s["y"]), 3),
                    "rot_deg": round(float(s.get("rot_deg", 0.0)), 3),
                }
                for s in sockets
            ]
        if events:
            fr["events"] = [str(e) for e in events]
        self._data["frames"].append(fr)
        return self

    def contact(self, socket: str, start_frame: int, end_frame: int, ground_y: float) -> "ClipBuilder":
        self._data["contacts"].append(
            {
                "socket": str(socket),
                "start_frame": int(start_frame),
                "end_frame": int(end_frame),
                "ground_y": round(float(ground_y), 3),
            }
        )
        return self


class Sprite:
    def __init__(
        self,
        name: str,
        width: int,
        height: int,
        pivot: tuple[float, float],
        mode: str = "pixel",
        supersample: int | None = None,
        light_dir: tuple[float, float] = (-0.6, -0.8),
    ) -> None:
        self.name = name
        self.width = int(width)
        self.height = int(height)
        self.pivot = (float(pivot[0]), float(pivot[1]))
        self.mode = mode
        self.supersample = int(supersample) if supersample is not None else (1 if mode == "pixel" else 8)
        self.light_dir = (float(light_dir[0]), float(light_dir[1]))
        self._palette: dict[str, str] = {}
        self._materials: list[dict[str, Any]] = []
        self._bones: list[dict[str, Any]] = []
        self._sockets: list[dict[str, Any]] = []
        self._parts: list[dict[str, Any]] = []
        self._clips: list[dict[str, Any]] = []
        self._allow: list[dict[str, Any]] = []

    def palette(self, key: str, hex_color: str) -> str:
        self._palette[key] = hex_color
        return key

    def palette_dict(self, mapping: dict[str, str]) -> "Sprite":
        self._palette.update(mapping)
        return self

    def material(
        self,
        name: str,
        base: str,
        lit: str = "",
        shade: str = "",
        outline: str = "",
    ) -> str:
        entry: dict[str, Any] = {"name": name, "base": base}
        if lit:
            entry["lit"] = lit
        if shade:
            entry["shade"] = shade
        if outline:
            entry["outline"] = outline
        self._materials.append(entry)
        return name

    def bone(
        self,
        id: str,
        parent: str = "",
        at: tuple[float, float] = (0.0, 0.0),
        rot_deg: float = 0.0,
        length: float = 0.0,
    ) -> str:
        entry: dict[str, Any] = {
            "id": id,
            "x": round(float(at[0]), 3),
            "y": round(float(at[1]), 3),
            "rot_deg": round(float(rot_deg), 3),
            "length": round(float(length), 3),
        }
        if parent:
            entry["parent"] = parent
        self._bones.append(entry)
        return id

    def socket(
        self,
        name: str,
        bone: str = "",
        at: tuple[float, float] = (0.0, 0.0),
        rot_deg: float = 0.0,
    ) -> str:
        entry: dict[str, Any] = {
            "name": name,
            "x": round(float(at[0]), 3),
            "y": round(float(at[1]), 3),
            "rot_deg": round(float(rot_deg), 3),
        }
        if bone:
            entry["bone"] = bone
        self._sockets.append(entry)
        return name

    def _add_part(
        self,
        id: str,
        shape: dict[str, Any],
        material: str = "",
        bone: str = "",
        order: int = 0,
        clip_to: str = "",
        outline: dict[str, Any] | None = None,
        shade: dict[str, Any] | None = None,
        trim_orphans: bool = False,
        visible: bool = True,
    ) -> str:
        p: dict[str, Any] = {
            "id": id,
            "order": int(order),
            "visible": bool(visible),
            "shape": shape,
        }
        if bone:
            p["bone"] = bone
        if clip_to:
            p["clip_to"] = clip_to
        if material:
            p["material"] = material
        if outline:
            p["outline"] = dict(outline)
        if shade:
            p["shade"] = dict(shade)
        if trim_orphans:
            p["trim_orphans"] = True
        self._parts.append(p)
        return id

    def poly(
        self,
        id: str,
        points: Sequence[tuple[float, float]],
        material: str,
        bone: str = "",
        order: int = 0,
        clip_to: str = "",
        outline: dict[str, Any] | None = None,
        shade: dict[str, Any] | None = None,
        normal: tuple[float, float] | None = None,
        trim_orphans: bool = False,
        visible: bool = True,
    ) -> str:
        return self._add_part(
            id, _shape_poly(points, normal=normal), material, bone, order, clip_to, outline, shade, trim_orphans, visible
        )

    def stroke(
        self,
        id: str,
        points: Sequence[tuple[float, float, float]],
        material: str,
        bone: str = "",
        order: int = 0,
        clip_to: str = "",
        outline: dict[str, Any] | None = None,
        shade: dict[str, Any] | None = None,
        trim_orphans: bool = False,
        visible: bool = True,
    ) -> str:
        return self._add_part(
            id, _shape_stroke(points), material, bone, order, clip_to, outline, shade, trim_orphans, visible
        )

    def ellipse(
        self,
        id: str,
        center: tuple[float, float],
        radii: tuple[float, float],
        material: str,
        bone: str = "",
        rot_deg: float = 0.0,
        order: int = 0,
        clip_to: str = "",
        outline: dict[str, Any] | None = None,
        shade: dict[str, Any] | None = None,
        trim_orphans: bool = False,
        visible: bool = True,
    ) -> str:
        return self._add_part(
            id,
            _shape_ellipse(center, radii, rot_deg),
            material,
            bone,
            order,
            clip_to,
            outline,
            shade,
            trim_orphans,
            visible,
        )

    def stamp(
        self,
        id: str,
        at: tuple[float, float],
        rows: Sequence[str],
        legend: dict[str, str] | None = None,
        bone: str = "",
        order: int = 0,
        visible: bool = True,
    ) -> str:
        return self._add_part(id, _shape_stamp(at, rows, legend), "", bone, order, visible=visible)

    def clip(self, name: str, loop: bool = True, facing: str = "right", travel_px: float = 0.0) -> ClipBuilder:
        data: dict[str, Any] = {
            "name": name,
            "loop": bool(loop),
            "facing": facing,
            "travel_px": round(float(travel_px), 3),
            "frames": [],
            "contacts": [],
        }
        self._clips.append(data)
        return ClipBuilder(data)

    def allow(self, check: str, clip: str = "", part: str = "") -> "Sprite":
        entry: dict[str, Any] = {"check": check}
        if clip:
            entry["clip"] = clip
        if part:
            entry["part"] = part
        self._allow.append(entry)
        return self

    def to_dict(self) -> dict[str, Any]:
        doc: dict[str, Any] = {
            "schema": SCHEMA,
            "name": self.name,
            "width": self.width,
            "height": self.height,
            "pivot": [round(self.pivot[0], 3), round(self.pivot[1], 3)],
            "mode": self.mode,
            "supersample": self.supersample,
            "light_dir": [round(self.light_dir[0], 4), round(self.light_dir[1], 4)],
            "palette": dict(self._palette),
            "materials": list(self._materials),
            "bones": list(self._bones),
            "sockets": list(self._sockets),
            "parts": list(self._parts),
            "clips": list(self._clips),
        }
        if self._allow:
            doc["allow"] = list(self._allow)
        return doc

    def to_json(self, indent: int | None = None) -> str:
        return json.dumps(self.to_dict(), indent=indent)

    def save(self, path: str | os.PathLike[str], indent: int | None = 2) -> Path:
        out = Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(self.to_json(indent=indent), encoding="utf-8")
        return out

    def _run_cli(
        self,
        subcmd: str,
        extra_args: Sequence[str] = (),
        bin_path: str | os.PathLike[str] | None = None,
        allow_fail: bool = False,
    ) -> tuple[int, dict[str, Any]]:
        binary = resolve_binary(bin_path)
        with tempfile.TemporaryDirectory(prefix="bloody_sprite_") as tmp:
            doc_file = Path(tmp) / f"{self.name}.sprite.json"
            self.save(doc_file, indent=None)
            cmd = [str(binary), subcmd, str(doc_file), *extra_args]
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
            if proc.returncode != 0 and not allow_fail:
                raise RuntimeError(f"sprite_author_native {subcmd} failed ({proc.returncode}): {proc.stderr or proc.stdout}")
            text = proc.stdout.strip()
            data = json.loads(text) if text.startswith("{") else {"raw": text, "stderr": proc.stderr.strip()}
            return proc.returncode, data

    def validate(self, bin_path: str | os.PathLike[str] | None = None) -> dict[str, Any]:
        _, data = self._run_cli("validate", bin_path=bin_path, allow_fail=True)
        return data

    def render(
        self,
        out_path: str | os.PathLike[str],
        clip: str = "",
        frame: int = 0,
        overlays: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        args = ["--out", str(out_path), "--frame", str(frame)]
        if clip:
            args.extend(["--clip", clip])
        if overlays:
            args.append("--overlays")
        _, data = self._run_cli("render", args, bin_path=bin_path)
        return data

    def audit(
        self,
        out_path: str | os.PathLike[str] | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        args: list[str] = []
        if out_path is not None:
            args.extend(["--out", str(out_path)])
        _, data = self._run_cli("audit", args, bin_path=bin_path, allow_fail=True)
        return data

    def pack(
        self,
        out_dir: str | os.PathLike[str],
        name: str | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        args = ["--out-dir", str(out_dir)]
        if name:
            args.extend(["--name", name])
        _, data = self._run_cli("pack", args, bin_path=bin_path)
        return data

    def build(
        self,
        out_dir: str | os.PathLike[str],
        overlays: bool = True,
        audit: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        args = ["--out-dir", str(out_dir)]
        args.append("--overlays" if overlays else "--no-overlays")
        if audit:
            args.append("--audit")
        _, data = self._run_cli("build", args, bin_path=bin_path, allow_fail=audit)
        return data

    def push_live(self, port: int = 7745, host: str = "127.0.0.1", timeout: float = 5.0) -> dict[str, Any]:
        payload = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "studio.plugin_event",
                "params_json": json.dumps(
                    {
                        "plugin_id": "bloody.sprite_author",
                        "event": {
                            "Command": {
                                "command_id": "reload_json",
                                "params_json": self.to_json(),
                            }
                        },
                    }
                ),
            }
        ) + "\n"
        with socket.create_connection((host, port), timeout=timeout) as sock:
            sock.sendall(payload.encode("utf-8"))
            chunks: list[bytes] = []
            while True:
                b = sock.recv(4096)
                if not b:
                    break
                chunks.append(b)
                if b"\n" in b:
                    break
        line = b"".join(chunks).decode("utf-8").splitlines()[0]
        return json.loads(line)


def pack_folder(
    frames_dir: str | os.PathLike[str],
    out_dir: str | os.PathLike[str],
    name: str | None = None,
    filter: str | None = None,
    bin_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Packs a directory of transparent PNG frames + optional `timing.json` into a sprite sheet."""
    binary = resolve_binary(bin_path)
    cmd = [str(binary), "pack", str(frames_dir), "--out-dir", str(out_dir)]
    if name:
        cmd.extend(["--name", name])
    if filter:
        cmd.extend(["--filter", filter])
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"sprite_author_native pack failed ({proc.returncode}): {proc.stderr or proc.stdout}")
    return json.loads(proc.stdout.strip())
