"""Python 3 authoring SDK for Bloody's 2D Sprite Author (`bloody.sprite/1`).

Builds canonical `bloody.sprite/1` JSON documents matching `pkg/sprite_author/document.blood`,
provides plain-Python 2D animation and geometry helpers (2-bone IK, FK solver, heel/toe foot
roll, periodic and non-looping damped spring chains, 1D scalar springs, Catmull-Rom spline
and Bézier curve flattening, squash-and-stretch deformations, parametric vertex warps),
invokes the CPU-only `sprite_author_native` CLI for validation, rendering, auditing, packing,
and building, packs batches of independent prop or tile documents into one combined sheet,
and pushes live documents over loopback TCP to `sprite_author_native serve`.

Runs purely on the Python 3 standard library.

Temporary files:
  - Single-document CLI calls (`validate`, `render`, `audit`, `pack`, `build`) pipe JSON
    directly to `sprite_author_native` on stdin (`-`) and create no temporary files.
  - `pack_documents` stages rendered frame PNGs in a temporary subdirectory inside `out_dir`
    by default (or inside `scratch_dir` when provided), so `/tmp` is not required. Any
    caller using Python's `tempfile` module can set `TMPDIR` (or `TEMP` / `TMP` on Windows)
    to redirect temporary directories off `/tmp`.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
from typing import Any, Callable, Literal, Mapping, Sequence, overload


SCHEMA = "bloody.sprite/1"

_PRE_AUDIT_STAGES = frozenset({"usage", "io", "parse", "validate", "cli"})
_SAFE_DOC_NAME_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9_.-]*\Z")
_PACK_DOC_OPTION_KEYS = frozenset(
    {"clip", "frame", "frames", "pivot", "duration_ms", "loop", "facing", "travel_px", "overlays"}
)


def _is_valid_asset_name(name: str) -> bool:
    return isinstance(name, str) and bool(_SAFE_DOC_NAME_RE.match(name)) and ".." not in name


def _run_doc_cli(
    doc_json: str,
    subcmd: str,
    extra_args: Sequence[str] = (),
    bin_path: str | os.PathLike[str] | None = None,
    allow_fail: bool = False,
) -> tuple[int, dict[str, Any]]:
    binary = resolve_binary(bin_path)
    cmd = [str(binary), subcmd, "-", *extra_args]
    proc = subprocess.run(
        cmd,
        input=doc_json,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    data = _parse_cli_output(subcmd, proc)
    if not allow_fail and (proc.returncode != 0 or data.get("ok") is False):
        raise SpriteError(data, stage=str(data.get("stage") or subcmd))
    return proc.returncode, data


class SpriteError(RuntimeError):
    """Structured error raised when `sprite_author_native` fails a command or validation."""

    def __init__(
        self,
        report: dict[str, Any],
        stage: str | None = None,
        message: str | None = None,
    ) -> None:
        self.report: dict[str, Any] = dict(report)
        self.stage: str = str(stage if stage is not None else report.get("stage") or "cli")
        if message is None:
            def _fmt_finding(item: Any) -> str:
                if isinstance(item, dict):
                    chk = item.get("check", "")
                    clip = item.get("clip", "")
                    frame = item.get("frame", -1)
                    loc = f"{clip}#{frame}: " if clip and isinstance(frame, int) and frame >= 0 else (f"{clip}: " if clip else "")
                    msg = item.get("message") or item.get("detail") or json.dumps(item)
                    return f"[{chk}] {loc}{msg}" if chk else f"{loc}{msg}"
                return str(item)

            parts: list[str] = []
            errs = report.get("errors")
            if isinstance(errs, list) and errs:
                parts.extend(_fmt_finding(item) for item in errs)
            if report.get("strict_failed") or not parts:
                audit_warn_findings = report.get("audit_warning_findings")
                if isinstance(audit_warn_findings, list) and audit_warn_findings:
                    parts.extend(_fmt_finding(item) for item in audit_warn_findings)
                val_warns = report.get("warnings")
                if isinstance(val_warns, list) and val_warns:
                    parts.extend(_fmt_finding(item) for item in val_warns)
            if parts:
                detail = "; ".join(parts)
            elif report.get("stderr"):
                detail = str(report["stderr"])
            elif report.get("raw"):
                detail = str(report["raw"])
            elif report.get("audit_passed") is False or report.get("passed") is False:
                detail = "audit failed"
            elif report.get("audit_warnings"):
                detail = f"strict audit failed with {report['audit_warnings']} warning(s)"
            else:
                detail = json.dumps(report)
            message = f"sprite_author {self.stage} failed: {detail}"
        super().__init__(message)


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


def _parse_cli_output(subcmd: str, proc: subprocess.CompletedProcess[str]) -> dict[str, Any]:
    text = proc.stdout.strip()
    if text.startswith("{"):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                if proc.returncode != 0 and "ok" not in parsed and "passed" not in parsed:
                    parsed.setdefault("ok", False)
                return parsed
        except json.JSONDecodeError:
            pass
    err_text = (
        proc.stderr.strip()
        or text
        or f"sprite_author_native {subcmd} exited with status {proc.returncode}"
    )
    return {
        "ok": False,
        "stage": "cli",
        "errors": [err_text],
    }


def _finite(val: float, label: str) -> float:
    f = float(val)
    if not math.isfinite(f):
        raise ValueError(f"{label} must be finite, got {val}")
    return f


# ---------------------------------------------------------------------------
# Plain-Python 2D animation and geometry helpers
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class IkResult:
    """Result of a 2-bone 2D IK solve in canvas coordinates (+X right, +Y down)."""

    joint: tuple[float, float]
    end: tuple[float, float]
    upper_deg: float
    lower_deg: float
    reached: bool


def solve_2bone_ik(
    root: tuple[float, float],
    target: tuple[float, float],
    l1: float,
    l2: float,
    bend_sign: float = 1.0,
) -> IkResult:
    """Solves 2-bone 2D IK in canvas coordinates (+X right, +Y down).

    Angles are world rotations in degrees measured clockwise from +X toward +Y.

    `bend_sign` selects which side of the `root -> target` ray the middle joint bends toward
    in Y-down screen coordinates (for a character facing right):
      - `bend_sign = +1.0`: bends counter-clockwise from `root -> target`. For a downward limb
        (hip to ankle), the knee bends right (forward). For a rightward limb (shoulder to hand),
        the elbow bends up.
      - `bend_sign = -1.0`: bends clockwise from `root -> target`. For a downward limb, the
        joint bends left (backward). For a rightward limb, the elbow bends down.

    `IkResult.reached` is `True` when `target` lies within `[|l1 - l2|, l1 + l2]` (within
    `1e-4`), and `False` when the end effector had to be clamped.
    """
    rx, ry = float(root[0]), float(root[1])
    tx, ty = float(target[0]), float(target[1])
    len1, len2 = float(l1), float(l2)
    dx = tx - rx
    dy = ty - ry
    dist = math.hypot(dx, dy)
    min_reach = abs(len1 - len2)
    max_reach = len1 + len2
    eps = 1e-4
    reached = (min_reach - eps) <= dist <= (max_reach + eps)
    clamped = max(min_reach, min(max_reach, dist))

    base_ang = math.atan2(dy, dx) if dist > 1e-6 else math.pi * 0.5
    if clamped < 1e-6:
        # Degenerate zero-distance fold when l1 == l2 and target == root.
        ang1 = base_ang - bend_sign * (math.pi * 0.5)
        mx = rx + math.cos(ang1) * len1
        my = ry + math.sin(ang1) * len1
        ex, ey = rx, ry
        ang2 = math.atan2(ey - my, ex - mx)
    else:
        denom = 2.0 * len1 * clamped
        cos_a = (len1 * len1 + clamped * clamped - len2 * len2) / denom if denom > 1e-12 else 1.0
        cos_a = max(-1.0, min(1.0, cos_a))
        ang1 = base_ang - bend_sign * math.acos(cos_a)
        mx = rx + math.cos(ang1) * len1
        my = ry + math.sin(ang1) * len1
        if dist > 1e-6:
            ex = rx + (dx / dist) * clamped
            ey = ry + (dy / dist) * clamped
        else:
            ex = rx + math.cos(base_ang) * clamped
            ey = ry + math.sin(base_ang) * clamped
        ang2 = math.atan2(ey - my, ex - mx)

    return IkResult(
        joint=(mx, my),
        end=(ex, ey),
        upper_deg=math.degrees(ang1),
        lower_deg=math.degrees(ang2),
        reached=reached,
    )


def solve_fk(
    bones: Sprite | Sequence[Mapping[str, Any]],
    local_poses: Mapping[str, tuple[float, float, float]] | None = None,
    pinned_world: Mapping[str, tuple[float, float, float]] | None = None,
) -> dict[str, tuple[float, float, float]]:
    """Computes world-space `(x, y, rot_deg)` poses for every bone in a skeleton hierarchy.

    Each bone definition carries its rest world pose (`x`, `y`, `rot_deg`), optional `parent`,
    and identifier (`id`). The rest local offset and rest local rotation of each
    child are derived from its parent's rest world pose.

    `local_poses[bone_name] = (dx, dy, drot_deg)` adds a local translation and rotation delta
    in parent-local space (or world space for root bones) on top of the rest pose.

    `pinned_world[bone_name] = (x, y, rot_deg)` overrides the FK pose of that bone directly in
    world space; children of a pinned bone inherit from its pinned world pose.

    Returns a dict containing every bone name mapped to `(x, y, rot_deg)` in world space.
    """
    bone_list: Sequence[Mapping[str, Any]] = bones._bones if isinstance(bones, Sprite) else bones
    by_name: dict[str, tuple[str, float, float, float]] = {}
    order: list[str] = []
    for raw in bone_list:
        bname = str(raw.get("id") or "")
        if not bname:
            raise ValueError("bone definition missing 'id'")
        if bname in by_name:
            raise ValueError(f"duplicate bone '{bname}'")
        parent = str(raw.get("parent") or "")
        rx = float(raw.get("x", 0.0))
        ry = float(raw.get("y", 0.0))
        rrot = float(raw.get("rot_deg", 0.0))
        by_name[bname] = (parent, rx, ry, rrot)
        order.append(bname)

    locals_map = local_poses or {}
    pinned_map = pinned_world or {}
    for k in locals_map:
        if k not in by_name:
            raise ValueError(f"unknown bone '{k}' in local_poses")
    for k in pinned_map:
        if k not in by_name:
            raise ValueError(f"unknown bone '{k}' in pinned_world")

    solved: dict[str, tuple[float, float, float]] = {}
    visiting: set[str] = set()

    def resolve(bname: str) -> tuple[float, float, float]:
        if bname in solved:
            return solved[bname]
        if bname in visiting:
            raise ValueError(f"cycle detected in bone hierarchy at '{bname}'")
        visiting.add(bname)
        if bname in pinned_map:
            p = pinned_map[bname]
            pose = (float(p[0]), float(p[1]), float(p[2]))
            visiting.remove(bname)
            solved[bname] = pose
            return pose

        parent, rx, ry, rrot = by_name[bname]
        dx, dy, drot = locals_map.get(bname, (0.0, 0.0, 0.0))
        dx_f, dy_f, drot_f = float(dx), float(dy), float(drot)

        if not parent:
            pose = (rx + dx_f, ry + dy_f, rrot + drot_f)
        else:
            if parent not in by_name:
                raise ValueError(f"bone '{bname}' references unknown parent '{parent}'")
            _, prx, pry, prrot = by_name[parent]
            px, py, prot = resolve(parent)

            # Rest offset of child expressed in parent's rest local frame.
            ox = rx - prx
            oy = ry - pry
            rad0 = math.radians(-prrot)
            c0, s0 = math.cos(rad0), math.sin(rad0)
            lx = ox * c0 - oy * s0 + dx_f
            ly = ox * s0 + oy * c0 + dy_f
            lrot = (rrot - prrot) + drot_f

            # Transform local pose into world space using parent's solved pose.
            rad = math.radians(prot)
            c, s = math.cos(rad), math.sin(rad)
            wx = px + lx * c - ly * s
            wy = py + lx * s + ly * c
            wrot = prot + lrot
            pose = (wx, wy, wrot)

        visiting.remove(bname)
        solved[bname] = pose
        return pose

    for bname in order:
        resolve(bname)

    return {bname: solved[bname] for bname in order}


def foot_local_to_world(
    ankle: tuple[float, float],
    pitch_deg: float,
    lx: float,
    ly: float,
) -> tuple[float, float]:
    """Transforms a local foot-frame offset `(lx, ly)` into world-space canvas coordinates.

    In canvas coordinates (+X right, +Y down), computes
    `ankle + R(pitch_deg) * (lx, ly)`, the forward rigid transform inverted by
    `ankle_from_contact`.
    """
    rad = math.radians(float(pitch_deg))
    c, s = math.cos(rad), math.sin(rad)
    lx_f, ly_f = float(lx), float(ly)
    return (float(ankle[0]) + lx_f * c - ly_f * s, float(ankle[1]) + lx_f * s + ly_f * c)


def ankle_from_contact(
    contact_xy: tuple[float, float],
    pitch_deg: float,
    contact_lx: float,
    contact_ly: float,
) -> tuple[float, float]:
    """Solves the world-space ankle position from a planted contact point and foot pitch.

    In canvas coordinates (+X right, +Y down), a local foot contact offset
    `(contact_lx, contact_ly)` transforms to world space as
    `contact = ankle + R(pitch_deg) * (contact_lx, contact_ly)`.
    This function inverts that rigid transform to return `(ankle_x, ankle_y)`.
    """
    rad = math.radians(float(pitch_deg))
    c, s = math.cos(rad), math.sin(rad)
    lx, ly = float(contact_lx), float(contact_ly)
    return (
        float(contact_xy[0]) - (lx * c - ly * s),
        float(contact_xy[1]) - (lx * s + ly * c),
    )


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
    heel_strike_deg: float = -16.0,
    toe_off_deg: float = 22.0,
    heel_frac: float = 0.28,
    toe_frac: float = 0.72,
) -> dict[str, Any]:
    """Computes a rigid heel-strike, flat-stance, toe-off, and swing foot pose over `phase in [0, 1)`.

    In the foot bone's local frame (origin at ankle, +X right, +Y down), the heel socket sits at
    `(-heel_offset, +ankle_height)` and the toe socket sits at `(+toe_offset, +ankle_height)`.
    Both `heel` and `toe` are exact rigid transforms of `(ankle, pitch_deg)` across the entire cycle.

    During stance (`phase <= stance_end`):
      - Stance is centered on `center_x` (`start_x = center_x + travel_px * stance_end * 0.5`).
      - `heel_frac` and `toe_frac` (satisfying `0.0 <= heel_frac <= toe_frac <= 1.0`) split stance
        into heel-strike (`p < stance_end * heel_frac`, pitching from `heel_strike_deg` to `0.0`),
        flat stance (`stance_end * heel_frac <= p <= stance_end * toe_frac`, `pitch_deg == 0.0`),
        and toe-off (`p > stance_end * toe_frac`, pitching from `0.0` to `toe_off_deg`).
      - The planted contact point (`heel`, both, or `toe`) stays at `y == ground_y` and moves
        backward at exact `-travel_px` per cycle with zero slip.
    During swing (`phase > stance_end`):
      - The ankle interpolates smoothly from toe-off to heel-strike with vertical arc `lift_px`,
        and both `heel[1] <= ground_y` and `toe[1] <= ground_y` hold strictly.
    """
    heel_strike_f = _finite(heel_strike_deg, "heel_strike_deg")
    toe_off_f = _finite(toe_off_deg, "toe_off_deg")
    heel_frac_f = _finite(heel_frac, "heel_frac")
    toe_frac_f = _finite(toe_frac, "toe_frac")
    if not (0.0 <= heel_frac_f <= toe_frac_f <= 1.0):
        raise ValueError(
            f"heel_frac and toe_frac must satisfy 0.0 <= heel_frac <= toe_frac <= 1.0, "
            f"got heel_frac={heel_frac}, toe_frac={toe_frac}"
        )

    p = phase % 1.0
    start_x = center_x + travel_px * stance_end * 0.5
    end_x = start_x - travel_px * stance_end

    if p <= stance_end:
        stance_x = start_x - travel_px * p
        heel_phase = stance_end * heel_frac_f
        toe_phase = stance_end * toe_frac_f
        if p < heel_phase:
            u = p / max(heel_phase, 1e-6)
            pitch_deg = heel_strike_f * (1.0 - u)
            heel = (stance_x - heel_offset, ground_y)
            ankle = ankle_from_contact(heel, pitch_deg, -heel_offset, ankle_height)
            toe = foot_local_to_world(ankle, pitch_deg, toe_offset, ankle_height)
            contact = "heel"
        elif p <= toe_phase:
            pitch_deg = 0.0
            heel = (stance_x - heel_offset, ground_y)
            toe = (stance_x + toe_offset, ground_y)
            ankle = (stance_x, ground_y - ankle_height)
            contact = "both"
        else:
            u = (p - toe_phase) / max(stance_end - toe_phase, 1e-6)
            pitch_deg = toe_off_f * u
            toe = (stance_x + toe_offset, ground_y)
            ankle = ankle_from_contact(toe, pitch_deg, toe_offset, ankle_height)
            heel = foot_local_to_world(ankle, pitch_deg, -heel_offset, ankle_height)
            contact = "toe"
    else:
        u = (p - stance_end) / max(1.0 - stance_end, 1e-6)
        s = 0.5 - 0.5 * math.cos(math.pi * u)
        stance_start_pitch = heel_strike_f if (stance_end > 0.0 and heel_frac_f > 0.0) else 0.0
        stance_end_pitch = toe_off_f if (stance_end > 0.0 and toe_frac_f < 1.0) else 0.0
        ankle_toe_off = ankle_from_contact(
            (end_x + toe_offset, ground_y), stance_end_pitch, toe_offset, ankle_height
        )
        ankle_heel_strike = ankle_from_contact(
            (start_x - heel_offset, ground_y), stance_start_pitch, -heel_offset, ankle_height
        )
        ax = ankle_toe_off[0] + (ankle_heel_strike[0] - ankle_toe_off[0]) * s
        ay = ankle_toe_off[1] + (ankle_heel_strike[1] - ankle_toe_off[1]) * s - lift_px * math.sin(math.pi * u)
        pitch_deg = stance_end_pitch * (1.0 - s) + stance_start_pitch * s
        ankle = (ax, ay)
        heel = foot_local_to_world(ankle, pitch_deg, -heel_offset, ankle_height)
        toe = foot_local_to_world(ankle, pitch_deg, toe_offset, ankle_height)
        # Enforce strict non-penetration even for very small lift_px.
        excess = max(heel[1], toe[1]) - ground_y
        if excess > 0.0:
            ankle = (ankle[0], ankle[1] - excess)
            heel = (heel[0], heel[1] - excess)
            toe = (toe[0], toe[1] - excess)
        contact = "none"

    return {
        "ankle": ankle,
        "heel": heel,
        "toe": toe,
        "pitch_deg": pitch_deg,
        "contact": contact,
    }


def _validate_spring_clamps(
    max_bend_deg: float | None,
    floor_y: float | None,
) -> tuple[float | None, float | None]:
    max_bend_rad: float | None = None
    if max_bend_deg is not None:
        mb = float(max_bend_deg)
        if not math.isfinite(mb) or mb < 0.0 or mb > 180.0:
            raise ValueError(f"max_bend_deg must be finite and in [0, 180], got {max_bend_deg}")
        max_bend_rad = math.radians(mb)
    floor_y_f: float | None = None
    if floor_y is not None:
        floor_y_f = float(floor_y)
        if not math.isfinite(floor_y_f):
            raise ValueError(f"floor_y must be finite, got {floor_y}")
    return max_bend_rad, floor_y_f


def _clamp_chain_segment(
    pos: Sequence[tuple[float, float]],
    i: int,
    rx: float,
    ry: float,
    length: float,
    dx0: float,
    dy0: float,
    max_bend_rad: float | None,
    floor_y: float | None,
) -> tuple[float, float]:
    px, py = pos[i - 1]
    rlen = math.hypot(rx, ry)
    if rlen > 1e-12:
        dir_x = rx / rlen
        dir_y = ry / rlen
    else:
        dir_x = dx0
        dir_y = dy0

    ref_x, ref_y = dx0, dy0
    if max_bend_rad is not None:
        if i > 1:
            sx = px - pos[i - 2][0]
            sy = py - pos[i - 2][1]
            slen = math.hypot(sx, sy)
            if slen > 1e-12:
                ref_x, ref_y = sx / slen, sy / slen
        delta = math.atan2(ref_x * dir_y - ref_y * dir_x, ref_x * dir_x + ref_y * dir_y)
        if abs(delta) > max_bend_rad:
            clamped = math.copysign(max_bend_rad, delta)
            c, s = math.cos(clamped), math.sin(clamped)
            dir_x = ref_x * c - ref_y * s
            dir_y = ref_x * s + ref_y * c

    nx = px + dir_x * length
    ny = py + dir_y * length

    if floor_y is not None and ny > floor_y:
        if length <= 1e-12:
            return (px, py)
        s_max = (floor_y - py) / length
        pref_sign = 1.0 if (dir_x > 1e-9 or (abs(dir_x) <= 1e-9 and dx0 > 1e-9)) else -1.0

        # When both bend and floor constraints are active, pick the closest boundary
        # angle on sin(theta) == s_max that remains inside the bend cone.
        if max_bend_rad is not None and s_max >= -1.0:
            ref_angle = math.atan2(ref_y, ref_x)
            des_angle = math.atan2(dir_y, dir_x)
            alpha = math.asin(max(-1.0, min(1.0, s_max)))
            best_theta: float | None = None
            best_key: tuple[float, int] | None = None
            for cand_theta in (alpha, math.pi - alpha):
                d_ref = math.atan2(math.sin(cand_theta - ref_angle), math.cos(cand_theta - ref_angle))
                if abs(d_ref) <= max_bend_rad + 1e-9:
                    d_des = abs(math.atan2(math.sin(cand_theta - des_angle), math.cos(cand_theta - des_angle)))
                    tie = 0 if math.cos(cand_theta) * pref_sign >= 0.0 else 1
                    key = (round(d_des, 12), tie)
                    if best_key is None or key < best_key:
                        best_key = key
                        best_theta = cand_theta
            if best_theta is not None:
                dy_clamped = floor_y - py
                dx_mag = math.sqrt(max(0.0, length * length - dy_clamped * dy_clamped))
                cos_t = math.cos(best_theta)
                sign = pref_sign if abs(cos_t) <= 1e-12 else (1.0 if cos_t > 0.0 else -1.0)
                return (px + sign * dx_mag, floor_y)

        # Fallback when max_bend_rad is unset or no angle in the bend cone can stay above floor_y.
        if abs(floor_y - py) <= length:
            dy_clamped = floor_y - py
            dx_mag = math.sqrt(max(0.0, length * length - dy_clamped * dy_clamped))
            nx = px + pref_sign * dx_mag
            ny = floor_y
        else:
            nx = px
            ny = py - length

    return (nx, ny)


def _step_spring_chain(
    pos: list[tuple[float, float]],
    vel: list[tuple[float, float]],
    lengths: Sequence[float],
    dx0: float,
    dy0: float,
    stiffness: float,
    damping: float,
    gx: float,
    gy: float,
    wx: float,
    wy: float,
    h: float,
    max_bend_rad: float | None = None,
    floor_y: float | None = None,
) -> None:
    inv_h = 1.0 / max(h, 1e-6)
    for i in range(1, len(lengths) + 1):
        old_x, old_y = pos[i]
        vx, vy = vel[i]
        seg_len = float(lengths[i - 1])
        px, py = pos[i - 1]
        tx = px + dx0 * seg_len
        ty = py + dy0 * seg_len
        fx = stiffness * (tx - old_x) - damping * vx + gx + wx
        fy = stiffness * (ty - old_y) - damping * vy + gy + wy
        vx += fx * h
        vy += fy * h
        cand_x = old_x + vx * h
        cand_y = old_y + vy * h
        nx, ny = _clamp_chain_segment(
            pos,
            i,
            cand_x - px,
            cand_y - py,
            seg_len,
            dx0,
            dy0,
            max_bend_rad,
            floor_y,
        )
        pos[i] = (nx, ny)
        vel[i] = ((nx - old_x) * inv_h, (ny - old_y) * inv_h)


@overload
def periodic_spring_chain(
    anchor_fn: Callable[[float], tuple[float, float]],
    lengths: Sequence[float],
    n_frames: int,
    dt: float = 0.08,
    stiffness: float = 8.0,
    damping: float = 2.5,
    gravity: tuple[float, float] = (-90.0, 220.0),
    wind_fn: Callable[[float], tuple[float, float]] | None = None,
    warmup_cycles: int = 8,
    substeps: int = 6,
    max_bend_deg: float | None = None,
    floor_y: float | None = None,
    tol: float = 1e-3,
    max_warmup_cycles: int = 64,
    return_vel: Literal[False] = False,
) -> list[list[tuple[float, float]]]: ...


@overload
def periodic_spring_chain(
    anchor_fn: Callable[[float], tuple[float, float]],
    lengths: Sequence[float],
    n_frames: int,
    dt: float = 0.08,
    stiffness: float = 8.0,
    damping: float = 2.5,
    gravity: tuple[float, float] = (-90.0, 220.0),
    wind_fn: Callable[[float], tuple[float, float]] | None = None,
    warmup_cycles: int = 8,
    substeps: int = 6,
    max_bend_deg: float | None = None,
    floor_y: float | None = None,
    tol: float = 1e-3,
    max_warmup_cycles: int = 64,
    *,
    return_vel: Literal[True],
) -> tuple[list[list[tuple[float, float]]], list[list[tuple[float, float]]]]: ...


def periodic_spring_chain(
    anchor_fn: Callable[[float], tuple[float, float]],
    lengths: Sequence[float],
    n_frames: int,
    dt: float = 0.08,
    stiffness: float = 8.0,
    damping: float = 2.5,
    gravity: tuple[float, float] = (-90.0, 220.0),
    wind_fn: Callable[[float], tuple[float, float]] | None = None,
    warmup_cycles: int = 8,
    substeps: int = 6,
    max_bend_deg: float | None = None,
    floor_y: float | None = None,
    tol: float = 1e-3,
    max_warmup_cycles: int = 64,
    return_vel: bool = False,
) -> list[list[tuple[float, float]]] | tuple[list[list[tuple[float, float]]], list[list[tuple[float, float]]]]:
    """Integrates a damped spring chain over warmup cycles so the returned `n_frames` poses
    wrap smoothly from frame `n_frames - 1` back to frame `0`.

    Evaluates `anchor_fn` and `wind_fn` once per substep of a single period (`n_frames * substeps`
    calls total) and caches the samples across warmup and recording cycles. Always runs at least
    `warmup_cycles` warmup periods; when `max_warmup_cycles > warmup_cycles` and `tol > 0.0`,
    continues warming up until the maximum Euclidean node drift across a full cycle is `<= tol`
    or `max_warmup_cycles` is reached.

    Optional `max_bend_deg` clamps each joint bend angle in `[0, 180]` degrees while
    preserving exact segment lengths. Optional `floor_y` keeps nodes at `y <= floor_y`
    in Y-down canvas coordinates while preserving exact segment lengths. Pass `return_vel=True`
    to return `(poses, velocities)` for smooth handoff into `damped_spring_chain`.
    """
    max_bend_rad, floor_y_f = _validate_spring_clamps(max_bend_deg, floor_y)
    n_frames_i = int(n_frames)
    if n_frames_i <= 0:
        raise ValueError(f"n_frames must be a positive int, got {n_frames}")
    dt_f = float(dt)
    if not math.isfinite(dt_f) or dt_f <= 0.0:
        raise ValueError(f"dt must be finite and > 0, got {dt}")
    tol_f = float(tol)
    if not math.isfinite(tol_f) or tol_f < 0.0:
        raise ValueError(f"tol must be finite and >= 0, got {tol}")
    warmup_i = int(warmup_cycles)
    if warmup_i < 0:
        raise ValueError(f"warmup_cycles must be >= 0, got {warmup_cycles}")
    max_warmup_i = int(max_warmup_cycles)
    if max_warmup_i < 0:
        raise ValueError(f"max_warmup_cycles must be >= 0, got {max_warmup_cycles}")

    substeps_i = max(1, int(substeps))
    period_steps = n_frames_i * substeps_i
    cached_anchors: list[tuple[float, float]] = []
    cached_winds: list[tuple[float, float]] = []
    for s in range(period_steps):
        phase = s / float(period_steps)
        ax, ay = anchor_fn(phase)
        cached_anchors.append((float(ax), float(ay)))
        if wind_fn is not None:
            wx, wy = wind_fn(phase)
            cached_winds.append((float(wx), float(wy)))
        else:
            cached_winds.append((0.0, 0.0))

    ax0, ay0 = cached_anchors[0]
    gx, gy = float(gravity[0]), float(gravity[1])
    glen = math.hypot(gx, gy)
    dx0, dy0 = (gx / glen, gy / glen) if glen > 1e-6 else (0.0, 1.0)
    pos = [(ax0, ay0)]
    vel = [(0.0, 0.0)]
    for idx, length in enumerate(lengths, start=1):
        seg_len = float(length)
        nx, ny = _clamp_chain_segment(
            pos, idx, dx0 * seg_len, dy0 * seg_len, seg_len, dx0, dy0, max_bend_rad, floor_y_f
        )
        pos.append((nx, ny))
        vel.append((0.0, 0.0))

    h = dt_f / float(substeps_i)

    def _run_period(record: bool) -> tuple[list[list[tuple[float, float]]], list[list[tuple[float, float]]]]:
        rec_pos: list[list[tuple[float, float]]] = []
        rec_vel: list[list[tuple[float, float]]] = []
        for s in range(period_steps):
            pos[0] = cached_anchors[s]
            vel[0] = (0.0, 0.0)
            wx, wy = cached_winds[s]
            _step_spring_chain(
                pos,
                vel,
                lengths,
                dx0,
                dy0,
                stiffness,
                damping,
                gx,
                gy,
                wx,
                wy,
                h,
                max_bend_rad=max_bend_rad,
                floor_y=floor_y_f,
            )
            if record and s % substeps_i == 0:
                rec_pos.append(list(pos))
                if return_vel:
                    rec_vel.append(list(vel))
        return rec_pos, rec_vel

    cycle_limit = max(warmup_i, max_warmup_i) if tol_f > 0.0 else warmup_i
    for cycle in range(cycle_limit):
        start_pos = list(pos)
        _run_period(record=False)
        if cycle + 1 >= warmup_i and max_warmup_i > warmup_i and tol_f > 0.0:
            max_delta = max(
                (math.hypot(pos[i][0] - start_pos[i][0], pos[i][1] - start_pos[i][1]) for i in range(1, len(pos))),
                default=0.0,
            )
            if max_delta <= tol_f:
                break

    recorded_pos, recorded_vel = _run_period(record=True)
    if return_vel:
        return recorded_pos, recorded_vel
    return recorded_pos


@overload
def damped_spring_chain(
    anchors: Sequence[tuple[float, float]],
    lengths: Sequence[float],
    dt: float | Sequence[float] = 0.08,
    stiffness: float = 8.0,
    damping: float = 2.5,
    gravity: tuple[float, float] = (-90.0, 220.0),
    wind: tuple[float, float] | Sequence[tuple[float, float]] | Callable[[int], tuple[float, float]] | None = None,
    initial_pose: Sequence[tuple[float, float]] | None = None,
    initial_vel: Sequence[tuple[float, float]] | None = None,
    substeps: int = 6,
    max_bend_deg: float | None = None,
    floor_y: float | None = None,
    return_vel: Literal[False] = False,
) -> list[list[tuple[float, float]]]: ...


@overload
def damped_spring_chain(
    anchors: Sequence[tuple[float, float]],
    lengths: Sequence[float],
    dt: float | Sequence[float] = 0.08,
    stiffness: float = 8.0,
    damping: float = 2.5,
    gravity: tuple[float, float] = (-90.0, 220.0),
    wind: tuple[float, float] | Sequence[tuple[float, float]] | Callable[[int], tuple[float, float]] | None = None,
    initial_pose: Sequence[tuple[float, float]] | None = None,
    initial_vel: Sequence[tuple[float, float]] | None = None,
    substeps: int = 6,
    max_bend_deg: float | None = None,
    floor_y: float | None = None,
    *,
    return_vel: Literal[True],
) -> tuple[list[list[tuple[float, float]]], list[list[tuple[float, float]]]]: ...


def damped_spring_chain(
    anchors: Sequence[tuple[float, float]],
    lengths: Sequence[float],
    dt: float | Sequence[float] = 0.08,
    stiffness: float = 8.0,
    damping: float = 2.5,
    gravity: tuple[float, float] = (-90.0, 220.0),
    wind: tuple[float, float] | Sequence[tuple[float, float]] | Callable[[int], tuple[float, float]] | None = None,
    initial_pose: Sequence[tuple[float, float]] | None = None,
    initial_vel: Sequence[tuple[float, float]] | None = None,
    substeps: int = 6,
    max_bend_deg: float | None = None,
    floor_y: float | None = None,
    return_vel: bool = False,
) -> list[list[tuple[float, float]]] | tuple[list[list[tuple[float, float]]], list[list[tuple[float, float]]]]:
    """Forward-integrates a damped spring chain across non-looping frames.

    Starts frame 0 from `initial_pose` if provided, projecting each segment from `anchors[0]`
    through the exact segment-length, `max_bend_deg`, and `floor_y` clamps, or from the
    gravity-aligned rest pose hanging from `anchors[0]` (clamped by `max_bend_deg` and
    `floor_y` when set). For each subsequent frame, interpolates the anchor and per-frame
    wind linearly from frame `i - 1` to frame `i` across `substeps` substeps and steps the
    spring chain forward. Pass `return_vel=True` to return `(poses, velocities)`.
    """
    max_bend_rad, floor_y_f = _validate_spring_clamps(max_bend_deg, floor_y)
    if isinstance(dt, (str, bytes)):
        raise TypeError("dt must be a float or a sequence of floats, not str or bytes")
    if isinstance(wind, (str, bytes)):
        raise TypeError("wind must be a vector, sequence of vectors, or callable, not str or bytes")
    dt_is_seq = isinstance(dt, Sequence)
    dt_seq: list[float] = []
    dt_scalar = 0.0
    if dt_is_seq:
        if len(dt) == 0:
            raise ValueError("dt sequence must not be empty")
        dt_seq = [float(d) for d in dt]
        if any(not math.isfinite(d) or d <= 0.0 for d in dt_seq):
            raise ValueError("dt sequence values must be finite and > 0")
    else:
        dt_scalar = float(dt)
        if not math.isfinite(dt_scalar) or dt_scalar <= 0.0:
            raise ValueError(f"dt must be finite and > 0, got {dt}")
    if wind is not None and not callable(wind) and len(wind) == 0:
        raise ValueError("wind sequence must not be empty")
    n_frames = len(anchors)
    if n_frames == 0:
        return ([], []) if return_vel else []
    m = len(lengths)
    gx, gy = float(gravity[0]), float(gravity[1])
    glen = math.hypot(gx, gy)
    dx0, dy0 = (gx / glen, gy / glen) if glen > 1e-6 else (0.0, 1.0)

    ax0, ay0 = float(anchors[0][0]), float(anchors[0][1])
    if initial_pose is not None:
        if len(initial_pose) != m + 1:
            raise ValueError(f"initial_pose must have {m + 1} points, got {len(initial_pose)}")
        raw_pos = [(float(p[0]), float(p[1])) for p in initial_pose]
        pos = [(ax0, ay0)]
        for idx, length in enumerate(lengths, start=1):
            vx = raw_pos[idx][0] - pos[idx - 1][0]
            vy = raw_pos[idx][1] - pos[idx - 1][1]
            seg_len = float(length)
            nx, ny = _clamp_chain_segment(
                pos, idx, vx, vy, seg_len, dx0, dy0, max_bend_rad, floor_y_f
            )
            pos.append((nx, ny))
    else:
        pos = [(ax0, ay0)]
        for idx, length in enumerate(lengths, start=1):
            seg_len = float(length)
            nx, ny = _clamp_chain_segment(
                pos, idx, dx0 * seg_len, dy0 * seg_len, seg_len, dx0, dy0, max_bend_rad, floor_y_f
            )
            pos.append((nx, ny))

    if initial_vel is not None:
        if len(initial_vel) != m + 1:
            raise ValueError(f"initial_vel must have {m + 1} vectors, got {len(initial_vel)}")
        vel = [(float(v[0]), float(v[1])) for v in initial_vel]
    else:
        vel = [(0.0, 0.0)] * (m + 1)

    def _wind_at(fi: int) -> tuple[float, float]:
        if wind is None:
            return (0.0, 0.0)
        if callable(wind):
            w = wind(fi)
            return (float(w[0]), float(w[1]))
        if (
            len(wind) == 2
            and isinstance(wind[0], (int, float))
            and isinstance(wind[1], (int, float))
        ):
            return (float(wind[0]), float(wind[1]))
        w = wind[min(fi, len(wind) - 1)]
        return (float(w[0]), float(w[1]))

    substeps_i = max(1, int(substeps))
    recorded: list[list[tuple[float, float]]] = [list(pos)]
    recorded_vel: list[list[tuple[float, float]]] = [list(vel)] if return_vel else []

    for fi in range(1, n_frames):
        frame_dt = dt_seq[min(fi - 1, len(dt_seq) - 1)] if dt_is_seq else dt_scalar
        h = frame_dt / float(substeps_i)
        prev_ax, prev_ay = float(anchors[fi - 1][0]), float(anchors[fi - 1][1])
        next_ax, next_ay = float(anchors[fi][0]), float(anchors[fi][1])
        prev_wx, prev_wy = _wind_at(fi - 1)
        next_wx, next_wy = _wind_at(fi)
        for sub in range(1, substeps_i + 1):
            frac = sub / float(substeps_i)
            pos[0] = (prev_ax + (next_ax - prev_ax) * frac, prev_ay + (next_ay - prev_ay) * frac)
            vel[0] = (0.0, 0.0)
            wx = prev_wx + (next_wx - prev_wx) * frac
            wy = prev_wy + (next_wy - prev_wy) * frac
            _step_spring_chain(
                pos,
                vel,
                lengths,
                dx0,
                dy0,
                stiffness,
                damping,
                gx,
                gy,
                wx,
                wy,
                h,
                max_bend_rad=max_bend_rad,
                floor_y=floor_y_f,
            )
        recorded.append(list(pos))
        if return_vel:
            recorded_vel.append(list(vel))

    if return_vel:
        return recorded, recorded_vel
    return recorded


@overload
def scalar_spring(
    targets: Sequence[float] | Callable[[float], float],
    n_frames: int | None = None,
    dt: float | Sequence[float] = 0.08,
    stiffness: float = 24.0,
    damping: float = 4.5,
    loop: bool = False,
    initial_value: float | None = None,
    initial_vel: float = 0.0,
    warmup_cycles: int = 8,
    substeps: int = 6,
    min_value: float | Sequence[float] | None = None,
    max_value: float | Sequence[float] | None = None,
    tol: float = 1e-4,
    max_warmup_cycles: int = 128,
    return_vel: Literal[False] = False,
) -> list[float]: ...


@overload
def scalar_spring(
    targets: Sequence[float] | Callable[[float], float],
    n_frames: int | None = None,
    dt: float | Sequence[float] = 0.08,
    stiffness: float = 24.0,
    damping: float = 4.5,
    loop: bool = False,
    initial_value: float | None = None,
    initial_vel: float = 0.0,
    warmup_cycles: int = 8,
    substeps: int = 6,
    min_value: float | Sequence[float] | None = None,
    max_value: float | Sequence[float] | None = None,
    tol: float = 1e-4,
    max_warmup_cycles: int = 128,
    *,
    return_vel: Literal[True],
) -> tuple[list[float], list[float]]: ...


def scalar_spring(
    targets: Sequence[float] | Callable[[float], float],
    n_frames: int | None = None,
    dt: float | Sequence[float] = 0.08,
    stiffness: float = 24.0,
    damping: float = 4.5,
    loop: bool = False,
    initial_value: float | None = None,
    initial_vel: float = 0.0,
    warmup_cycles: int = 8,
    substeps: int = 6,
    min_value: float | Sequence[float] | None = None,
    max_value: float | Sequence[float] | None = None,
    tol: float = 1e-4,
    max_warmup_cycles: int = 128,
    return_vel: bool = False,
) -> list[float] | tuple[list[float], list[float]]:
    """Integrates a 1D damped spring following `targets` for secondary motion (bobs, squash lag).

    Uses unconditionally A-stable 2nd-order Crank-Nicolson (trapezoidal) integration.
    `targets` may be a sequence of per-frame target values or a callable `fn(phase)` taking
    normalized phase in `[0, 1)` (requiring `n_frames`). Set `loop=True` to warm up over at
    least `warmup_cycles` periods so frame `n_frames - 1` wraps smoothly back to frame `0`;
    when `max_warmup_cycles > warmup_cycles` and `tol > 0.0`, continues warming up up to
    `max_warmup_cycles` periods until both position drift and period-scaled velocity drift
    across a full period are `<= tol`.

    `dt` may be a positive float or a sequence of per-frame positive floats. When `dt` is a
    sequence, its length must equal `n_frames` when `loop=True`, or equal `n_frames` or
    `n_frames - 1` when `loop=False`. Optional `min_value` and `max_value` accept either a
    scalar float or a per-frame sequence of length `n_frames` (linearly interpolated across
    substeps, wrapping across the loop seam when `loop=True`) to clamp each integration step
    and every returned value. Pass `return_vel=True` to return `(values, velocities)` for
    clip-to-clip velocity handoff via `initial_value` and `initial_vel`.
    """
    if isinstance(dt, (str, bytes)):
        raise TypeError("dt must be a float or a sequence of floats, not str or bytes")
    if isinstance(min_value, (str, bytes)):
        raise TypeError("min_value must be a float or a sequence of floats, not str or bytes")
    if isinstance(max_value, (str, bytes)):
        raise TypeError("max_value must be a float or a sequence of floats, not str or bytes")
    stiffness_f = float(stiffness)
    damping_f = float(damping)
    if not math.isfinite(stiffness_f) or stiffness_f < 0.0:
        raise ValueError(f"stiffness must be finite and >= 0, got {stiffness}")
    if not math.isfinite(damping_f) or damping_f < 0.0:
        raise ValueError(f"damping must be finite and >= 0, got {damping}")
    warmup_i = int(warmup_cycles)
    if warmup_i < 0:
        raise ValueError(f"warmup_cycles must be >= 0, got {warmup_cycles}")
    max_warmup_i = int(max_warmup_cycles)
    if max_warmup_i < 0:
        raise ValueError(f"max_warmup_cycles must be >= 0, got {max_warmup_cycles}")
    tol_f = float(tol)
    if not math.isfinite(tol_f) or tol_f < 0.0:
        raise ValueError(f"tol must be finite and >= 0, got {tol}")

    is_callable = callable(targets)
    if is_callable:
        if n_frames is None or n_frames <= 0:
            raise ValueError("n_frames must be a positive int when targets is callable")
        count = int(n_frames)
        seq: list[float] = []
    else:
        seq = [float(v) for v in targets]
        count = len(seq) if n_frames is None else int(n_frames)
        if count < 0:
            raise ValueError(f"n_frames must be >= 0, got {n_frames}")
        if count > 0 and not seq:
            raise ValueError("targets sequence must not be empty")

    min_is_seq = isinstance(min_value, Sequence)
    max_is_seq = isinstance(max_value, Sequence)
    min_seq: list[float] = []
    max_seq: list[float] = []
    min_scalar: float | None = None
    max_scalar: float | None = None

    if min_is_seq:
        min_seq = [float(v) for v in min_value]
        if len(min_seq) != count:
            raise ValueError(f"min_value sequence length must equal n_frames ({count}), got {len(min_seq)}")
        if any(not math.isfinite(v) for v in min_seq):
            raise ValueError("min_value sequence values must be finite")
    elif min_value is not None:
        min_scalar = float(min_value)
        if not math.isfinite(min_scalar):
            raise ValueError(f"min_value must be finite, got {min_value}")

    if max_is_seq:
        max_seq = [float(v) for v in max_value]
        if len(max_seq) != count:
            raise ValueError(f"max_value sequence length must equal n_frames ({count}), got {len(max_seq)}")
        if any(not math.isfinite(v) for v in max_seq):
            raise ValueError("max_value sequence values must be finite")
    elif max_value is not None:
        max_scalar = float(max_value)
        if not math.isfinite(max_scalar):
            raise ValueError(f"max_value must be finite, got {max_value}")

    if min_value is not None and max_value is not None:
        if count == 0 and not min_is_seq and not max_is_seq:
            assert min_scalar is not None and max_scalar is not None
            if min_scalar > max_scalar:
                raise ValueError(f"min_value ({min_scalar}) must be <= max_value ({max_scalar})")
        else:
            for i in range(count):
                lo_i = min_seq[i] if min_is_seq else min_scalar
                hi_i = max_seq[i] if max_is_seq else max_scalar
                assert lo_i is not None and hi_i is not None
                if lo_i > hi_i:
                    raise ValueError(f"min_value ({lo_i}) must be <= max_value ({hi_i}) at frame {i}")

    if count == 0:
        return ([], []) if return_vel else []

    base_substeps = max(1, int(substeps))
    dt_is_seq = isinstance(dt, Sequence)
    dt_seq: list[float] = []
    dt_scalar = 0.0
    if dt_is_seq:
        dt_seq = [float(d) for d in dt]
        if loop:
            if len(dt_seq) != count:
                raise ValueError(
                    f"dt sequence length must equal n_frames ({count}) when loop=True, got {len(dt_seq)}"
                )
        else:
            if len(dt_seq) not in (count - 1, count):
                raise ValueError(
                    f"dt sequence length must be {count - 1} or {count} when loop=False, got {len(dt_seq)}"
                )
        if any(not math.isfinite(d) or d <= 0.0 for d in dt_seq):
            raise ValueError("dt sequence values must be finite and > 0")
        if not loop:
            dt_seq = dt_seq[: count - 1]
    else:
        dt_scalar = float(dt)
        if not math.isfinite(dt_scalar) or dt_scalar <= 0.0:
            raise ValueError("dt must be finite and > 0")

    max_dt = max(dt_seq, default=0.0) if dt_is_seq else dt_scalar
    omega = math.sqrt(stiffness_f)
    auto_substeps = int(math.ceil(max_dt * max(omega * 4.0, damping_f * 2.0)))
    substeps_i = min(256, max(base_substeps, auto_substeps))

    def _bound_at(seq_vals: list[float], scalar_val: float | None, is_seq: bool, frame_idx: int, frac: float) -> float | None:
        if not is_seq:
            return scalar_val
        i0 = frame_idx % count if loop else min(frame_idx, count - 1)
        i1 = (i0 + 1) % count if loop else min(i0 + 1, count - 1)
        return seq_vals[i0] * (1.0 - frac) + seq_vals[i1] * frac

    def _clamp(val: float, lo: float | None, hi: float | None) -> float:
        if lo is not None and val < lo:
            return lo
        if hi is not None and val > hi:
            return hi
        return val

    def _step(
        x: float,
        v: float,
        tgt_prev: float,
        tgt_next: float,
        h: float,
        lo: float | None,
        hi: float | None,
    ) -> tuple[float, float]:
        # Unconditionally A-stable 2nd-order Crank-Nicolson (trapezoidal rule).
        half_h = 0.5 * h
        a_term = x + half_h * v
        b_term = v + half_h * (stiffness_f * (tgt_prev - x) - damping_f * v + stiffness_f * tgt_next)
        denom = 1.0 + half_h * damping_f + half_h * half_h * stiffness_f
        v = (b_term - half_h * stiffness_f * a_term) / denom
        x = a_term + half_h * v
        if lo is not None and x < lo:
            x = lo
            if v < 0.0:
                v = 0.0
        if hi is not None and x > hi:
            x = hi
            if v > 0.0:
                v = 0.0
        return x, v

    def _target_periodic(frame_pos: float) -> float:
        if is_callable:
            phase = (frame_pos % float(count)) / float(count)
            return float(targets(phase))
        pos_mod = frame_pos % float(count)
        i0 = int(math.floor(pos_mod)) % len(seq)
        i1 = (i0 + 1) % len(seq)
        frac = pos_mod - math.floor(pos_mod)
        return seq[i0] * (1.0 - frac) + seq[i1] * frac

    if loop:
        period_steps = count * substeps_i
        cached_targets = [_target_periodic(s / float(substeps_i)) for s in range(period_steps)]
        x = _clamp(
            float(initial_value) if initial_value is not None else cached_targets[0],
            _bound_at(min_seq, min_scalar, min_is_seq, 0, 0.0),
            _bound_at(max_seq, max_scalar, max_is_seq, 0, 0.0),
        )
        v = float(initial_vel)
        period_dur = sum(dt_seq) if dt_is_seq else dt_scalar * count

        def _run_scalar_period(record: bool) -> tuple[list[float], list[float]]:
            nonlocal x, v
            rec: list[float] = []
            rec_vel: list[float] = []
            for fi in range(count):
                if record:
                    rec.append(
                        _clamp(
                            x,
                            _bound_at(min_seq, min_scalar, min_is_seq, fi, 0.0),
                            _bound_at(max_seq, max_scalar, max_is_seq, fi, 0.0),
                        )
                    )
                    if return_vel:
                        rec_vel.append(v)
                frame_dt = dt_seq[fi] if dt_is_seq else dt_scalar
                h = frame_dt / float(substeps_i)
                base_s = fi * substeps_i
                for sub in range(substeps_i):
                    s_cur = base_s + sub
                    s_next = (s_cur + 1) % period_steps
                    frac_next = (sub + 1) / float(substeps_i)
                    lo = _bound_at(min_seq, min_scalar, min_is_seq, fi, frac_next)
                    hi = _bound_at(max_seq, max_scalar, max_is_seq, fi, frac_next)
                    x, v = _step(x, v, cached_targets[s_cur], cached_targets[s_next], h, lo, hi)
            return rec, rec_vel

        cycle_limit = max(warmup_i, max_warmup_i) if tol_f > 0.0 else warmup_i
        for cycle in range(cycle_limit):
            start_x, start_v = x, v
            _run_scalar_period(record=False)
            if cycle + 1 >= warmup_i and max_warmup_i > warmup_i and tol_f > 0.0:
                if abs(x - start_x) <= tol_f and abs(v - start_v) * period_dur <= tol_f:
                    break
        recorded, recorded_vel = _run_scalar_period(record=True)
        if return_vel:
            return recorded, recorded_vel
        return recorded

    def _target_non_periodic(frame_idx: int, frac: float) -> float:
        if is_callable:
            return float(targets((frame_idx + frac) / float(count)))
        prev_t = seq[min(frame_idx, len(seq) - 1)]
        next_t = seq[min(frame_idx + 1, len(seq) - 1)]
        return prev_t + (next_t - prev_t) * frac

    t0 = _target_non_periodic(0, 0.0)
    x = _clamp(
        float(initial_value) if initial_value is not None else t0,
        _bound_at(min_seq, min_scalar, min_is_seq, 0, 0.0),
        _bound_at(max_seq, max_scalar, max_is_seq, 0, 0.0),
    )
    v = float(initial_vel)
    recorded: list[float] = [x]
    recorded_vel: list[float] = [v] if return_vel else []
    for fi in range(1, count):
        frame_dt = dt_seq[fi - 1] if dt_is_seq else dt_scalar
        h = frame_dt / float(substeps_i)
        tgt_prev = _target_non_periodic(fi - 1, 0.0)
        for sub in range(1, substeps_i + 1):
            frac_next = sub / float(substeps_i)
            tgt_next = _target_non_periodic(fi - 1, frac_next)
            lo = _bound_at(min_seq, min_scalar, min_is_seq, fi - 1, frac_next)
            hi = _bound_at(max_seq, max_scalar, max_is_seq, fi - 1, frac_next)
            x, v = _step(x, v, tgt_prev, tgt_next, h, lo, hi)
            tgt_prev = tgt_next
        recorded.append(
            _clamp(
                x,
                _bound_at(min_seq, min_scalar, min_is_seq, fi, 0.0),
                _bound_at(max_seq, max_scalar, max_is_seq, fi, 0.0),
            )
        )
        if return_vel:
            recorded_vel.append(v)
    if return_vel:
        return recorded, recorded_vel
    return recorded


@overload
def catmull_rom_flatten(
    points: Sequence[tuple[float, float]],
    samples_per_seg: int = 6,
    closed: bool = False,
) -> list[tuple[float, float]]: ...


@overload
def catmull_rom_flatten(
    points: Sequence[tuple[float, float, float]],
    samples_per_seg: int = 6,
    closed: bool = False,
) -> list[tuple[float, float, float]]: ...


def catmull_rom_flatten(
    points: Sequence[tuple[float, float]] | Sequence[tuple[float, float, float]],
    samples_per_seg: int = 6,
    closed: bool = False,
) -> list[Any]:
    """Flattens a Catmull-Rom spline into a dense polyline or stroke point sequence.

    Supports both `(x, y)` 2-tuples and `(x, y, r)` 3-tuples. When 3-tuples are provided,
    the radius `r` is smoothly interpolated along the spline and clamped to `r >= 0.0`.
    """
    n = len(points)
    if n == 0:
        return []
    dim = len(points[0])
    if dim not in (2, 3):
        raise ValueError(f"expected 2-tuples (x, y) or 3-tuples (x, y, r), got length {dim}")
    for idx, p in enumerate(points):
        if len(p) != dim:
            raise ValueError(f"inconsistent point tuple length at index {idx}: expected {dim}, got {len(p)}")

    pts: list[tuple[float, ...]] = [
        (float(p[0]), float(p[1])) if dim == 2 else (float(p[0]), float(p[1]), max(0.0, float(p[2])))
        for p in points
    ]
    if n < 3:
        return pts

    def _eval_axis(a0: float, a1: float, a2: float, a3: float, t: float, t2: float, t3: float) -> float:
        return 0.5 * (
            (2.0 * a1)
            + (-a0 + a2) * t
            + (2.0 * a0 - 5.0 * a1 + 4.0 * a2 - a3) * t2
            + (-a0 + 3.0 * a1 - 3.0 * a2 + a3) * t3
        )

    out: list[tuple[float, ...]] = []
    segs = n if closed else n - 1
    count = max(1, int(samples_per_seg))
    for i in range(segs):
        p0 = pts[(i - 1) % n] if closed else pts[max(0, i - 1)]
        p1 = pts[i % n]
        p2 = pts[(i + 1) % n]
        p3 = pts[(i + 2) % n] if closed else pts[min(n - 1, i + 2)]
        for s in range(count):
            t = s / float(count)
            t2 = t * t
            t3 = t2 * t
            x = _eval_axis(p0[0], p1[0], p2[0], p3[0], t, t2, t3)
            y = _eval_axis(p0[1], p1[1], p2[1], p3[1], t, t2, t3)
            if dim == 2:
                out.append((x, y))
            else:
                r = _eval_axis(p0[2], p1[2], p2[2], p3[2], t, t2, t3)
                out.append((x, y, max(0.0, r)))
    if not closed:
        out.append(pts[-1])
    return out


def bezier_flatten(
    p0: tuple[float, float],
    p1: tuple[float, float],
    p2: tuple[float, float],
    p3: tuple[float, float],
    samples: int = 12,
) -> list[tuple[float, float]]:
    """Evaluates a cubic Bézier curve from `p0` to `p3` at `samples + 1` evenly spaced `t` values."""
    n = max(1, int(samples))
    x0, y0 = float(p0[0]), float(p0[1])
    x1, y1 = float(p1[0]), float(p1[1])
    x2, y2 = float(p2[0]), float(p2[1])
    x3, y3 = float(p3[0]), float(p3[1])
    out: list[tuple[float, float]] = []
    for i in range(n + 1):
        t = i / float(n)
        u = 1.0 - t
        u2 = u * u
        u3 = u2 * u
        t2 = t * t
        t3 = t2 * t
        x = u3 * x0 + 3.0 * u2 * t * x1 + 3.0 * u * t2 * x2 + t3 * x3
        y = u3 * y0 + 3.0 * u2 * t * y1 + 3.0 * u * t2 * y2 + t3 * y3
        out.append((x, y))
    return out


def quad_bezier_flatten(
    p0: tuple[float, float],
    p1: tuple[float, float],
    p2: tuple[float, float],
    samples: int = 8,
) -> list[tuple[float, float]]:
    """Evaluates a quadratic Bézier curve from `p0` to `p2` at `samples + 1` evenly spaced `t` values."""
    n = max(1, int(samples))
    x0, y0 = float(p0[0]), float(p0[1])
    x1, y1 = float(p1[0]), float(p1[1])
    x2, y2 = float(p2[0]), float(p2[1])
    out: list[tuple[float, float]] = []
    for i in range(n + 1):
        t = i / float(n)
        u = 1.0 - t
        u2 = u * u
        t2 = t * t
        x = u2 * x0 + 2.0 * u * t * x1 + t2 * x2
        y = u2 * y0 + 2.0 * u * t * y1 + t2 * y2
        out.append((x, y))
    return out


def bezier_path_flatten(
    start: tuple[float, float],
    segments: Sequence[Sequence[tuple[float, float]]],
    samples_per_seg: int = 10,
    closed: bool = False,
) -> list[tuple[float, float]]:
    """Flattens a chained path of line, quadratic Bézier, and cubic Bézier segments.

    Each entry in `segments` has 1 point `(end,)` for a straight line, 2 points `(c1, end)`
    for a quadratic Bézier, or 3 points `(c1, c2, end)` for a cubic Bézier. Duplicate seam
    points between consecutive segments are removed. When `closed=True` and the final point
    matches `start` within `1e-6`, the closing duplicate is dropped.
    """
    n = max(1, int(samples_per_seg))
    cur = (float(start[0]), float(start[1]))
    out: list[tuple[float, float]] = [cur]
    for idx, seg in enumerate(segments):
        seg_len = len(seg)
        if seg_len == 1:
            end = (float(seg[0][0]), float(seg[0][1]))
            if math.hypot(end[0] - cur[0], end[1] - cur[1]) > 1e-6:
                out.append(end)
            cur = end
        elif seg_len == 2:
            c1 = (float(seg[0][0]), float(seg[0][1]))
            end = (float(seg[1][0]), float(seg[1][1]))
            out.extend(quad_bezier_flatten(cur, c1, end, samples=n)[1:])
            cur = end
        elif seg_len == 3:
            c1 = (float(seg[0][0]), float(seg[0][1]))
            c2 = (float(seg[1][0]), float(seg[1][1]))
            end = (float(seg[2][0]), float(seg[2][1]))
            out.extend(bezier_flatten(cur, c1, c2, end, samples=n)[1:])
            cur = end
        else:
            raise ValueError(
                f"segment {idx} must have 1 (line), 2 (quadratic), or 3 (cubic) points, got {seg_len}"
            )
    if closed and len(out) > 1 and math.hypot(out[-1][0] - out[0][0], out[-1][1] - out[0][1]) <= 1e-6:
        out.pop()
    return out


def squash_stretch(
    points: Sequence[tuple[float, float]],
    anchor: tuple[float, float],
    sx: float,
    sy: float,
    shear_x: float = 0.0,
    rot_deg: float = 0.0,
) -> list[tuple[float, float]]:
    """Applies non-uniform scale, horizontal shear, and clockwise rotation around `anchor`."""
    ax, ay = float(anchor[0]), float(anchor[1])
    sx_f = float(sx)
    sy_f = float(sy)
    sh_f = float(shear_x)
    rad = math.radians(float(rot_deg))
    c, s = math.cos(rad), math.sin(rad)
    out: list[tuple[float, float]] = []
    for p in points:
        dx = float(p[0]) - ax
        dy = float(p[1]) - ay
        lx = dx * sx_f + dy * sh_f
        ly = dy * sy_f
        rx = lx * c - ly * s
        ry = lx * s + ly * c
        out.append((ax + rx, ay + ry))
    return out


def volume_squash(
    points: Sequence[tuple[float, float]],
    anchor: tuple[float, float],
    sy: float,
    shear_x: float = 0.0,
    rot_deg: float = 0.0,
) -> list[tuple[float, float]]:
    """Applies area-preserving squash-and-stretch (`sx = 1 / sy`) around `anchor`."""
    sy_f = float(sy)
    if not math.isfinite(sy_f) or sy_f <= 0.0:
        raise ValueError(f"sy must be finite and > 0, got {sy}")
    return squash_stretch(points, anchor, 1.0 / sy_f, sy_f, shear_x=shear_x, rot_deg=rot_deg)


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
    """Builds a closed ribbon polygon around a polyline with per-node half widths.

    When `half_widths[0] == 0.0` or `half_widths[-1] == 0.0`, emits a single sharp endpoint
    vertex at `chain[0]` or `chain[-1]` without consecutive duplicate vertices.
    """
    if len(half_widths) == 0:
        raise ValueError("half_widths must not be empty")
    n = len(chain)
    if n < 2:
        return list(chain)
    left: list[tuple[float, float]] = []
    right: list[tuple[float, float]] = []
    hw_first = float(half_widths[0])
    hw_last = float(half_widths[min(n - 1, len(half_widths) - 1)])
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
        cx, cy = float(chain[i][0]), float(chain[i][1])
        if hw == 0.0:
            left.append((cx, cy))
            right.append((cx, cy))
        else:
            left.append((cx + nx * hw, cy + ny * hw))
            right.append((cx - nx * hw, cy - ny * hw))
    r_start = 1 if hw_first == 0.0 else 0
    r_end = n - 1 if hw_last == 0.0 else n
    return left + list(reversed(right[r_start:r_end]))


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
    steps_i = int(steps)
    if steps_i < 1:
        raise ValueError(f"steps must be >= 1, got {steps}")
    outer: list[tuple[float, float]] = []
    inner: list[tuple[float, float]] = []
    for i in range(steps_i + 1):
        t = i / float(steps_i)
        ang = math.radians(start_deg + (end_deg - start_deg) * t)
        ca, sa = math.cos(ang), math.sin(ang)
        taper = math.sin(math.pi * t)
        ri = r_outer - (r_outer - r_inner) * taper
        outer.append((cx + ca * r_outer, cy + sa * r_outer))
        inner.append((cx + ca * ri, cy + sa * ri))
    return outer + list(reversed(inner[1:-1]))


# ---------------------------------------------------------------------------
# Typed schema constructors (`bloody.sprite/1`)
# ---------------------------------------------------------------------------


def shape_poly(
    points: Sequence[tuple[float, float]],
    normal: tuple[float, float] | None = None,
) -> dict[str, Any]:
    d: dict[str, Any] = {
        "kind": "poly",
        "points": [
            [round(_finite(p[0], "poly point x"), 3), round(_finite(p[1], "poly point y"), 3)]
            for p in points
        ],
    }
    if normal is not None:
        d["normal"] = [
            round(_finite(normal[0], "poly normal x"), 4),
            round(_finite(normal[1], "poly normal y"), 4),
        ]
    return d


def shape_stroke(points: Sequence[tuple[float, float, float]]) -> dict[str, Any]:
    return {
        "kind": "stroke",
        "stroke_points": [
            [
                round(_finite(p[0], "stroke point x"), 3),
                round(_finite(p[1], "stroke point y"), 3),
                round(_finite(p[2], "stroke point r"), 3),
            ]
            for p in points
        ],
    }


def shape_ellipse(
    center: tuple[float, float],
    radii: tuple[float, float],
    rot_deg: float = 0.0,
) -> dict[str, Any]:
    return {
        "kind": "ellipse",
        "cx": round(_finite(center[0], "ellipse cx"), 3),
        "cy": round(_finite(center[1], "ellipse cy"), 3),
        "rx": round(_finite(radii[0], "ellipse rx"), 3),
        "ry": round(_finite(radii[1], "ellipse ry"), 3),
        "rot_deg": round(_finite(rot_deg, "ellipse rot_deg"), 3),
    }


def shape_stamp(
    at: tuple[float, float],
    rows: Sequence[str],
    legend: dict[str, str] | None = None,
    upright: bool = False,
) -> dict[str, Any]:
    d: dict[str, Any] = {
        "kind": "stamp",
        "x": round(_finite(at[0], "stamp x"), 3),
        "y": round(_finite(at[1], "stamp y"), 3),
        "rows": list(rows),
    }
    if legend:
        d["legend"] = dict(legend)
    if upright:
        d["upright"] = True
    return d


def outline(
    width: float,
    color: str = "",
    miter_limit: float = 0.0,
    group: str = "",
) -> dict[str, Any]:
    """Constructs a part outline spec matching `OutlineSpec`."""
    w = _finite(width, "outline width")
    ml = _finite(miter_limit, "outline miter_limit")
    if ml < 0.0:
        raise ValueError(f"outline miter_limit must be >= 0, got {miter_limit}")
    d: dict[str, Any] = {"width": round(w, 3)}
    if color:
        d["color"] = str(color)
    if ml > 0.0:
        d["miter_limit"] = round(ml, 3)
    if group:
        d["group"] = str(group)
    return d


def shade(lit_depth: float = 0.0, shade_depth: float = 0.0) -> dict[str, Any]:
    """Constructs a part shading spec matching `ShadeSpec`."""
    return {
        "lit_depth": round(_finite(lit_depth, "shade lit_depth"), 3),
        "shade_depth": round(_finite(shade_depth, "shade shade_depth"), 3),
    }


def part_override(
    part: str,
    visible: bool | None = None,
    order: int | None = None,
    material: str = "",
    shape: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Constructs a per-frame part override matching `PartOverride`."""
    d: dict[str, Any] = {"part": str(part)}
    if visible is not None:
        d["visible"] = bool(visible)
    if order is not None:
        d["order"] = int(order)
    if material:
        d["material"] = str(material)
    if shape is not None:
        d["shape"] = copy.deepcopy(shape)
    return d


def box(tag: str, x: float, y: float, w: float, h: float) -> dict[str, Any]:
    """Constructs a per-frame tagged box.

    `"hit"` and `"hurt"` are the standard box tags. Custom tags such as `"push"` or
    `"grab"` are accepted by the runtime and emit a validation warning.
    """
    return {
        "tag": str(tag),
        "x": round(_finite(x, "box x"), 3),
        "y": round(_finite(y, "box y"), 3),
        "w": round(_finite(w, "box w"), 3),
        "h": round(_finite(h, "box h"), 3),
    }


def socket_override(
    name: str,
    x: float,
    y: float,
    rot_deg: float = 0.0,
) -> dict[str, Any]:
    """Constructs a per-frame world-space socket override."""
    return {
        "name": str(name),
        "x": round(_finite(x, "socket x"), 3),
        "y": round(_finite(y, "socket y"), 3),
        "rot_deg": round(_finite(rot_deg, "socket rot_deg"), 3),
    }


# ---------------------------------------------------------------------------
# Document builder (`bloody.sprite/1`)
# ---------------------------------------------------------------------------


class ClipBuilder:
    def __init__(self, data: dict[str, Any]) -> None:
        self._data = data

    @property
    def name(self) -> str:
        """Returns the clip name."""
        return str(self._data["name"])

    @property
    def frame_count(self) -> int:
        """Returns the number of frames appended to this clip."""
        return len(self._data["frames"])

    def frame(
        self,
        duration_ms: int = 100,
        bones: Mapping[str, tuple[float, float, float]] | Sequence[dict[str, Any]] | None = None,
        overrides: Sequence[dict[str, Any]] | None = None,
        boxes: Sequence[dict[str, Any]] | None = None,
        sockets: Sequence[dict[str, Any]] | None = None,
        events: Sequence[str] | None = None,
    ) -> "ClipBuilder":
        fr: dict[str, Any] = {"duration_ms": int(duration_ms)}
        if bones:
            if isinstance(bones, Mapping):
                fr["bones"] = [
                    {
                        "bone": k,
                        "x": round(_finite(v[0], f"bone '{k}' x"), 3),
                        "y": round(_finite(v[1], f"bone '{k}' y"), 3),
                        "rot_deg": round(_finite(v[2], f"bone '{k}' rot_deg"), 3),
                    }
                    for k, v in bones.items()
                ]
            else:
                fr["bones"] = [
                    {
                        **copy.deepcopy(b),
                        "x": round(_finite(b["x"], f"bone '{b.get('bone', '')}' x"), 3),
                        "y": round(_finite(b["y"], f"bone '{b.get('bone', '')}' y"), 3),
                        "rot_deg": round(_finite(b.get("rot_deg", 0.0), f"bone '{b.get('bone', '')}' rot_deg"), 3),
                    }
                    for b in bones
                ]
        if overrides:
            fr["overrides"] = copy.deepcopy(list(overrides))
        if boxes:
            fr["boxes"] = [
                {
                    "tag": str(b["tag"]),
                    "x": round(_finite(b["x"], "box x"), 3),
                    "y": round(_finite(b["y"], "box y"), 3),
                    "w": round(_finite(b["w"], "box w"), 3),
                    "h": round(_finite(b["h"], "box h"), 3),
                }
                for b in boxes
            ]
        if sockets:
            fr["sockets"] = [
                {
                    "name": str(s["name"]),
                    "x": round(_finite(s["x"], f"socket '{s['name']}' x"), 3),
                    "y": round(_finite(s["y"], f"socket '{s['name']}' y"), 3),
                    "rot_deg": round(_finite(s.get("rot_deg", 0.0), f"socket '{s['name']}' rot_deg"), 3),
                }
                for s in sockets
            ]
        if events is not None:
            if isinstance(events, str):
                raise TypeError("events must be a sequence of event names, not a bare str")
            event_list = [str(e) for e in events]
            if event_list:
                fr["events"] = event_list
        self._data["frames"].append(fr)
        return self

    def contact(
        self,
        socket: str,
        start_frame: int,
        end_frame: int,
        ground_y: float,
        part: str = "",
    ) -> "ClipBuilder":
        entry: dict[str, Any] = {
            "socket": str(socket),
            "start_frame": int(start_frame),
            "end_frame": int(end_frame),
            "ground_y": round(_finite(ground_y, "contact ground_y"), 3),
        }
        if part:
            entry["part"] = str(part)
        self._data["contacts"].append(entry)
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
        fill_pinholes: bool = False,
        max_colors: int | None = None,
    ) -> None:
        self.name = name
        self.width = int(width)
        self.height = int(height)
        self.pivot = (_finite(pivot[0], "pivot x"), _finite(pivot[1], "pivot y"))
        self.mode = mode
        self.supersample = int(supersample) if supersample is not None else (1 if mode == "pixel" else 8)
        self.light_dir = (_finite(light_dir[0], "light_dir x"), _finite(light_dir[1], "light_dir y"))
        self.fill_pinholes = bool(fill_pinholes)
        if max_colors is not None:
            if isinstance(max_colors, bool):
                raise ValueError(f"max_colors must be an int >= 1, got {max_colors!r}")
            max_colors_i = int(max_colors)
            if max_colors_i < 1:
                raise ValueError(f"max_colors must be >= 1, got {max_colors}")
            self.max_colors: int | None = max_colors_i
        else:
            self.max_colors = None
        self._palette: dict[str, str] = {}
        self._materials: list[dict[str, Any]] = []
        self._bones: list[dict[str, Any]] = []
        self._sockets: list[dict[str, Any]] = []
        self._parts: list[dict[str, Any]] = []
        self._clips: list[dict[str, Any]] = []
        self._allow: list[dict[str, Any]] = []

    @property
    def bones(self) -> list[dict[str, Any]]:
        """Returns shallow copies of the sprite's bone definitions (suitable for `solve_fk`)."""
        return [dict(b) for b in self._bones]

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
    ) -> str:
        entry: dict[str, Any] = {
            "id": id,
            "x": round(_finite(at[0], f"bone '{id}' x"), 3),
            "y": round(_finite(at[1], f"bone '{id}' y"), 3),
            "rot_deg": round(_finite(rot_deg, f"bone '{id}' rot_deg"), 3),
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
            "x": round(_finite(at[0], f"socket '{name}' x"), 3),
            "y": round(_finite(at[1], f"socket '{name}' y"), 3),
            "rot_deg": round(_finite(rot_deg, f"socket '{name}' rot_deg"), 3),
        }
        if bone:
            entry["bone"] = bone
        self._sockets.append(entry)
        return name

    def part(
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
        """Adds a part using any shape dict from `shape_poly`, `shape_stroke`, `shape_ellipse`, or `shape_stamp`."""
        p: dict[str, Any] = {
            "id": id,
            "order": int(order),
            "visible": bool(visible),
            "shape": copy.deepcopy(shape),
        }
        if bone:
            p["bone"] = bone
        if clip_to:
            p["clip_to"] = clip_to
        if material:
            p["material"] = material
        if outline:
            p["outline"] = copy.deepcopy(outline)
        if shade:
            p["shade"] = copy.deepcopy(shade)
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
        return self.part(
            id,
            shape_poly(points, normal=normal),
            material,
            bone,
            order,
            clip_to,
            outline,
            shade,
            trim_orphans,
            visible,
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
        return self.part(
            id,
            shape_stroke(points),
            material,
            bone,
            order,
            clip_to,
            outline,
            shade,
            trim_orphans,
            visible,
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
        return self.part(
            id,
            shape_ellipse(center, radii, rot_deg),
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
        clip_to: str = "",
        outline: dict[str, Any] | None = None,
        visible: bool = True,
        upright: bool = False,
    ) -> str:
        return self.part(
            id,
            shape_stamp(at, rows, legend, upright=upright),
            "",
            bone,
            order,
            clip_to=clip_to,
            outline=outline,
            visible=visible,
        )

    def clip(self, name: str, loop: bool = True, facing: str = "right", travel_px: float = 0.0) -> ClipBuilder:
        data: dict[str, Any] = {
            "name": name,
            "loop": bool(loop),
            "facing": facing,
            "travel_px": round(_finite(travel_px, f"clip '{name}' travel_px"), 3),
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
            "materials": copy.deepcopy(self._materials),
            "bones": copy.deepcopy(self._bones),
            "sockets": copy.deepcopy(self._sockets),
            "parts": copy.deepcopy(self._parts),
            "clips": copy.deepcopy(self._clips),
        }
        if self.fill_pinholes:
            doc["fill_pinholes"] = True
        if self.max_colors is not None:
            doc["max_colors"] = self.max_colors
        if self._allow:
            doc["allow"] = copy.deepcopy(self._allow)
        return doc

    def to_json(self, indent: int | None = None, compact: bool = False) -> str:
        if compact:
            return json.dumps(self.to_dict(), indent=None, separators=(",", ":"), allow_nan=False)
        return json.dumps(self.to_dict(), indent=indent, allow_nan=False)

    def save(
        self,
        path: str | os.PathLike[str],
        indent: int | None = 2,
        compact: bool = False,
    ) -> Path:
        out = Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(
            self.to_json(indent=None if compact else indent, compact=compact),
            encoding="utf-8",
        )
        return out

    def _run_cli(
        self,
        subcmd: str,
        extra_args: Sequence[str] = (),
        bin_path: str | os.PathLike[str] | None = None,
        allow_fail: bool = False,
    ) -> tuple[int, dict[str, Any]]:
        return _run_doc_cli(
            self.to_json(compact=True),
            subcmd,
            extra_args=extra_args,
            bin_path=bin_path,
            allow_fail=allow_fail,
        )

    def validate(
        self,
        strict: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Validates the document via the CLI and returns the structured report dict.

        Pass `strict=True` to forward `--strict` to the CLI so warnings also fail validation.
        """
        args: list[str] = ["--strict"] if strict else []
        _, data = self._run_cli("validate", args, bin_path=bin_path, allow_fail=True)
        return data

    def render(
        self,
        out_path: str | os.PathLike[str],
        clip: str = "",
        frame: int = 0,
        overlays: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Renders a single frame to PNG. Raises `SpriteError` on failure."""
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
        strict: bool = False,
        raise_on_fail: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Runs the sprite audit suite and returns the structured `AuditReport` dict.

        Pass `strict=True` to forward `--strict` to the CLI so warnings also fail the audit.
        Pass `raise_on_fail=True` to raise `SpriteError(data, stage="audit")` whenever
        `data["passed"]` is false. Always raises `SpriteError` if execution failed before
        auditing started (such as usage, I/O, parse, or validation errors).
        """
        args: list[str] = []
        if out_path is not None:
            args.extend(["--out", str(out_path)])
        if strict:
            args.append("--strict")
        _, data = self._run_cli("audit", args, bin_path=bin_path, allow_fail=True)
        stage = str(data.get("stage", ""))
        if stage in _PRE_AUDIT_STAGES or "passed" not in data:
            raise SpriteError(data, stage=stage or "cli")
        if raise_on_fail and not data.get("passed"):
            raise SpriteError(data, stage="audit")
        return data

    def pack(
        self,
        out_dir: str | os.PathLike[str],
        name: str | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Packs all frames into an atlas PNG and manifest. Raises `SpriteError` on failure."""
        args = ["--out-dir", str(out_dir)]
        if name:
            args.extend(["--name", name])
        _, data = self._run_cli("pack", args, bin_path=bin_path)
        return data

    def build(
        self,
        out_dir: str | os.PathLike[str],
        sheet_layout: str = "dual",
        audit: bool = True,
        strict: bool = False,
        treadmill: bool = False,
        max_cols: int = 0,
        name: str | None = None,
        keep_sheet: bool = False,
        socket_labels: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Builds atlas PNG, manifest, APNG, contact sheet, and runs audit by default.

        Raises `SpriteError` carrying the structured report if validation, build, or audit
        fails (including when `audit=True` and `audit_passed` is `False`). Pass `audit=False`
        to skip auditing. Pass `strict=True` to forward `--strict` to the CLI and raise
        `SpriteError` if the CLI exits non-zero or reports warnings or errors. Pass
        `treadmill=True` to emit scrolling ground-reference APNGs for clips with non-zero
        `travel_px`. Pass `max_cols > 0` to cap contact-sheet columns per row. Pass `name`
        to override the output filename stem, `keep_sheet=True` to keep the contact sheet
        when an audit fails, and `socket_labels=True` to draw socket name labels on contact
        sheet overlays.
        """
        args = ["--out-dir", str(out_dir), "--sheet-layout", str(sheet_layout)]
        if not audit:
            args.append("--no-audit")
        if strict:
            args.append("--strict")
        if treadmill:
            args.append("--treadmill")
        if max_cols:
            max_cols_i = int(max_cols)
            if max_cols_i <= 0:
                raise ValueError(f"max_cols must be > 0, got {max_cols}")
            args.extend(["--max-cols", str(max_cols_i)])
        if name:
            args.extend(["--name", str(name)])
        if keep_sheet:
            args.append("--keep-sheet")
        if socket_labels:
            args.append("--socket-labels")
        rc, data = self._run_cli("build", args, bin_path=bin_path, allow_fail=True)
        has_warnings = bool(data.get("audit_warnings")) or bool(data.get("warnings"))
        has_errors = bool(data.get("audit_errors")) or bool(data.get("errors"))
        strict_failed = strict and (has_warnings or has_errors)
        if (
            rc != 0
            or data.get("ok") is False
            or (audit and data.get("audit_passed") is False)
            or strict_failed
        ):
            stage = str(
                data.get("stage")
                or (
                    "audit"
                    if (data.get("audit_passed") is False or (audit and strict_failed))
                    else "build"
                )
            )
            raise SpriteError(data, stage=stage)
        return data

    def push_live(
        self,
        port: int = 7745,
        host: str = "127.0.0.1",
        timeout: float = 5.0,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Validates the document locally and pushes it to a running `serve` session over TCP.

        Raises `SpriteError` if validation fails, without sending the RPC.
        """
        report = self.validate(bin_path=bin_path)
        if not report.get("ok"):
            raise SpriteError(report, stage=str(report.get("stage") or "validate"))
        req_id = 1
        max_response_bytes = 1024 * 1024
        payload = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": req_id,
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
        buf = bytearray()
        with socket.create_connection((host, port), timeout=timeout) as sock:
            sock.sendall(payload.encode("utf-8"))
            while True:
                b = sock.recv(4096)
                if not b:
                    break
                buf.extend(b)
                if b"\n" in b:
                    break
                if len(buf) > max_response_bytes:
                    raise SpriteError(
                        {
                            "ok": False,
                            "stage": "rpc",
                            "errors": [f"RPC response exceeded {max_response_bytes} bytes"],
                        },
                        stage="rpc",
                    )
        nl_idx = buf.find(b"\n")
        if nl_idx < 0:
            reason = "empty RPC response (EOF)" if not buf else "unterminated RPC response (missing newline)"
            raise SpriteError({"ok": False, "stage": "rpc", "errors": [reason]}, stage="rpc")
        if nl_idx > max_response_bytes:
            raise SpriteError(
                {
                    "ok": False,
                    "stage": "rpc",
                    "errors": [f"RPC response exceeded {max_response_bytes} bytes"],
                },
                stage="rpc",
            )
        raw_line = bytes(buf[:nl_idx]).decode("utf-8", errors="replace").strip()
        if not raw_line:
            raise SpriteError({"ok": False, "stage": "rpc", "errors": ["empty RPC response line"]}, stage="rpc")
        try:
            resp = json.loads(raw_line)
        except json.JSONDecodeError as exc:
            raise SpriteError(
                {"ok": False, "stage": "rpc", "errors": [f"invalid JSON in RPC response: {exc}"]},
                stage="rpc",
            ) from exc
        if not isinstance(resp, dict):
            raise SpriteError(
                {"ok": False, "stage": "rpc", "errors": ["RPC response must be a JSON object"]},
                stage="rpc",
            )
        resp_id = resp.get("id")
        if isinstance(resp_id, bool) or resp_id != req_id:
            raise SpriteError(
                {
                    "ok": False,
                    "stage": "rpc",
                    "errors": [f"RPC response id mismatch: expected {req_id}, got {resp_id!r}"],
                },
                stage="rpc",
            )
        rpc_err = resp.get("error")
        if rpc_err not in (None, "") or resp.get("ok") is False:
            err_detail = rpc_err if rpc_err not in (None, "") else "RPC returned ok=false"
            raise SpriteError(
                {"ok": False, "stage": "rpc", "errors": [str(err_detail)], "response": resp},
                stage="rpc",
            )
        return resp


def pack_folder(
    frames_dir: str | os.PathLike[str],
    out_dir: str | os.PathLike[str],
    name: str | None = None,
    filter: str | None = None,
    bin_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Packs a directory of transparent PNG frames and optional `timing.json` into a sprite sheet.

    `timing.json` may define sheet-level `name`, `filter`, `duration_ms`, `pivot_x`, `pivot_y`,
    and `clips`, plus an optional `frames` array of `{file, name, pivot_x, pivot_y, duration_ms}`
    objects for per-frame pivots, durations, and explicit frame order. Raises `SpriteError` if
    the CLI exits non-zero or reports `ok == False`.
    """
    binary = resolve_binary(bin_path)
    cmd = [str(binary), "pack", str(frames_dir), "--out-dir", str(out_dir)]
    if name:
        cmd.extend(["--name", name])
    if filter:
        cmd.extend(["--filter", filter])
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", check=False)
    data = _parse_cli_output("pack", proc)
    if proc.returncode != 0 or data.get("ok") is False:
        raise SpriteError(data, stage=str(data.get("stage") or "pack"))
    return data


def _parse_pos_int(val: Any, label: str) -> int:
    if isinstance(val, bool) or not isinstance(val, int) or val <= 0:
        raise ValueError(f"{label} must be a positive int, got {val!r}")
    return val


def _parse_nonneg_int(val: Any, label: str) -> int:
    if isinstance(val, bool) or not isinstance(val, int) or val < 0:
        raise ValueError(f"{label} must be a non-negative int, got {val!r}")
    return val


def _parse_pivot_pair(val: Any, label: str) -> tuple[float, float]:
    if isinstance(val, (str, bytes)) or not isinstance(val, Sequence) or len(val) != 2:
        raise ValueError(f"{label} must be a 2-element (x, y) pair, got {val!r}")
    return (_finite(val[0], f"{label}[0]"), _finite(val[1], f"{label}[1]"))


def pack_documents(
    docs: Mapping[
        str,
        Sprite | Mapping[str, Any] | tuple[Sprite | Mapping[str, Any], Mapping[str, Any] | None],
    ]
    | Sequence[
        tuple[str, Sprite | Mapping[str, Any]]
        | tuple[str, Sprite | Mapping[str, Any], Mapping[str, Any] | None]
    ],
    out_dir: str | os.PathLike[str],
    name: str = "packed_sheet",
    filter: str | None = None,
    duration_ms: int = 100,
    overlays: bool = False,
    scratch_dir: str | os.PathLike[str] | None = None,
    bin_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Renders multiple independent sprite documents and packs them into one spritesheet.

    Designed for environment props, tilesets, pickups, and multi-asset atlases without adding
    a new document schema kind. Each document is rendered via `sprite_author_native render -`
    over stdin and packed through `pack_folder` into a single `<name>.png` atlas and
    `<name>.spritesheet.json` (`bloody.spritesheet/1`) manifest.

    `docs` accepts either:
      - A mapping `{entry_name: sprite}` or `{entry_name: (sprite, options)}`.
      - A sequence of `(entry_name, sprite)` or `(entry_name, sprite, options)` tuples.
    Each `sprite` may be a `Sprite` builder or a raw `bloody.sprite/1` dict.

    Supported keys in `options`:
      - `"clip"`: clip name to render from the document.
      - `"frame"`: single 0-based frame index to render (mutually exclusive with `"frames"`).
      - `"frames"`: sequence of 0-based frame indices to render.
      - `"pivot"`: `(x, y)` pivot override in pixels (defaults to the document's `pivot`).
      - `"duration_ms"`: positive integer frame duration override in milliseconds.
      - `"loop"`: bool override for clip looping.
      - `"facing"`: `"right"` or `"left"` clip facing override.
      - `"travel_px"`: finite float travel distance override.
      - `"overlays"`: bool override for bone and ground overlays on rendered frames.

    When `options` omits `"clip"`, `"frame"`, and `"frames"`:
      - A single-clip document exports its frames under clip name `entry_name`.
      - A multi-clip document exports every clip as `<entry_name>_<clip_name>`.

    When `filter` is `None`, `"nearest"` is selected if every document uses `mode="pixel"`,
    and `"linear"` otherwise.

    Rendered PNGs are staged in a temporary subdirectory inside `out_dir` by default, or
    inside `scratch_dir` when provided, and removed automatically when packing finishes. This
    avoids writing to `/tmp`. Pass `scratch_dir=tempfile.gettempdir()` to stage under `TMPDIR`.
    """
    if not _is_valid_asset_name(name):
        raise ValueError(f"invalid sheet name {name!r}")
    if filter is not None and filter not in ("nearest", "linear"):
        raise ValueError(f"invalid filter {filter!r}: expected 'nearest' or 'linear'")
    default_dur = _parse_pos_int(duration_ms, "duration_ms")
    if isinstance(docs, (str, bytes, Sprite)):
        raise TypeError("docs must be a mapping or sequence of (name, sprite[, options]) items")

    entries: list[tuple[str, Sprite | Mapping[str, Any], Mapping[str, Any] | None]] = []
    if isinstance(docs, Mapping):
        for entry_name, raw_val in docs.items():
            if isinstance(raw_val, tuple):
                if len(raw_val) != 2:
                    raise ValueError(
                        f"mapping entry '{entry_name}' tuple must be (doc, options), got length {len(raw_val)}"
                    )
                entries.append((entry_name, raw_val[0], raw_val[1]))
            else:
                entries.append((entry_name, raw_val, None))
    elif isinstance(docs, Sequence):
        for idx, item in enumerate(docs):
            if not isinstance(item, tuple) or len(item) not in (2, 3):
                raise TypeError(
                    f"docs[{idx}] must be a (name, doc) or (name, doc, options) tuple"
                )
            if len(item) == 2:
                entries.append((item[0], item[1], None))
            else:
                entries.append((item[0], item[1], item[2]))
    else:
        raise TypeError("docs must be a mapping or sequence of (name, sprite[, options]) items")

    if not entries:
        raise ValueError("docs must contain at least one document")

    render_jobs: list[tuple[str, str, int, bool]] = []
    timing_frames: list[dict[str, Any]] = []
    timing_clips: list[dict[str, Any]] = []
    seen_entry_names: set[str] = set()
    seen_clip_names: set[str] = set()
    all_pixel = True

    for entry_name, doc_obj, raw_opts in entries:
        if not _is_valid_asset_name(entry_name):
            raise ValueError(f"invalid entry name {entry_name!r}")
        if entry_name in seen_entry_names:
            raise ValueError(f"duplicate entry name {entry_name!r}")
        seen_entry_names.add(entry_name)

        if isinstance(doc_obj, Sprite):
            doc_dict = doc_obj.to_dict()
            doc_json = doc_obj.to_json(compact=True)
        elif isinstance(doc_obj, Mapping):
            doc_dict = dict(doc_obj)
            doc_json = json.dumps(doc_dict, indent=None, separators=(",", ":"), allow_nan=False)
        else:
            raise TypeError(f"entry '{entry_name}' must be a Sprite or bloody.sprite/1 dict")

        if doc_dict.get("mode", "pixel") != "pixel":
            all_pixel = False

        if raw_opts is None:
            opts: dict[str, Any] = {}
        elif isinstance(raw_opts, Mapping):
            unknown = sorted(set(raw_opts.keys()) - _PACK_DOC_OPTION_KEYS)
            if unknown:
                raise ValueError(f"unknown option(s) for '{entry_name}': {', '.join(unknown)}")
            opts = dict(raw_opts)
        else:
            raise TypeError(f"options for '{entry_name}' must be a mapping or None")

        if "frame" in opts and "frames" in opts:
            raise ValueError(f"entry '{entry_name}' cannot specify both 'frame' and 'frames'")

        raw_clips = doc_dict.get("clips")
        if not isinstance(raw_clips, list) or not raw_clips:
            raise ValueError(f"document '{entry_name}' has no clips")

        if "clip" in opts:
            want_clip = str(opts["clip"])
            matched = next((c for c in raw_clips if isinstance(c, Mapping) and c.get("name") == want_clip), None)
            if matched is None:
                raise ValueError(f"document '{entry_name}' has no clip '{want_clip}'")
            selected_clips: list[tuple[str, Mapping[str, Any]]] = [(entry_name, matched)]
        elif "frame" in opts or "frames" in opts or len(raw_clips) == 1:
            selected_clips = [(entry_name, raw_clips[0])]
        else:
            selected_clips = [
                (f"{entry_name}_{c['name']}", c)
                for c in raw_clips
                if isinstance(c, Mapping) and "name" in c
            ]
            if len(selected_clips) != len(raw_clips):
                raise ValueError(f"document '{entry_name}' contains a clip without a name")

        if "pivot" in opts:
            entry_pivot: tuple[float, float] = _parse_pivot_pair(opts["pivot"], f"'{entry_name}' pivot")
        elif "pivot" in doc_dict:
            entry_pivot = _parse_pivot_pair(doc_dict["pivot"], f"'{entry_name}' document pivot")
        else:
            # Matches SpriteDocument.pivot default in pkg/sprite_author/document.blood.
            entry_pivot = (32.0, 56.0)

        entry_dur_override = (
            _parse_pos_int(opts["duration_ms"], f"'{entry_name}' duration_ms")
            if "duration_ms" in opts
            else None
        )
        entry_overlays = bool(opts["overlays"]) if "overlays" in opts else bool(overlays)

        for out_clip_name, clip_obj in selected_clips:
            if not _is_valid_asset_name(out_clip_name):
                raise ValueError(f"invalid output clip name {out_clip_name!r}")
            if out_clip_name in seen_clip_names:
                raise ValueError(f"duplicate output clip name {out_clip_name!r}")
            seen_clip_names.add(out_clip_name)

            src_clip_name = str(clip_obj.get("name") or "")
            clip_frames = clip_obj.get("frames")
            if not isinstance(clip_frames, list) or not clip_frames:
                raise ValueError(f"clip '{src_clip_name}' in document '{entry_name}' has no frames")

            if "frame" in opts:
                f_idx = _parse_nonneg_int(opts["frame"], f"'{entry_name}' frame")
                if f_idx >= len(clip_frames):
                    raise ValueError(
                        f"frame index {f_idx} out of range for '{entry_name}' clip '{src_clip_name}' "
                        f"(has {len(clip_frames)} frame(s))"
                    )
                frame_indices = [f_idx]
            elif "frames" in opts:
                raw_indices = opts["frames"]
                if isinstance(raw_indices, (str, bytes)) or not isinstance(raw_indices, Sequence) or not raw_indices:
                    raise ValueError(f"'{entry_name}' frames must be a non-empty sequence of frame indices")
                frame_indices = []
                for f_raw in raw_indices:
                    f_idx = _parse_nonneg_int(f_raw, f"'{entry_name}' frames element")
                    if f_idx >= len(clip_frames):
                        raise ValueError(
                            f"frame index {f_idx} out of range for '{entry_name}' clip '{src_clip_name}' "
                            f"(has {len(clip_frames)} frame(s))"
                        )
                    frame_indices.append(f_idx)
            else:
                frame_indices = list(range(len(clip_frames)))

            clip_loop = bool(opts["loop"]) if "loop" in opts else bool(clip_obj.get("loop", True))
            clip_facing = str(opts["facing"]) if "facing" in opts else str(clip_obj.get("facing", "right"))
            if clip_facing not in ("right", "left"):
                raise ValueError(f"invalid facing {clip_facing!r} for '{out_clip_name}': expected 'right' or 'left'")
            clip_travel = (
                _finite(opts["travel_px"], f"'{out_clip_name}' travel_px")
                if "travel_px" in opts
                else _finite(clip_obj.get("travel_px", 0.0), f"'{out_clip_name}' travel_px")
            )

            clip_start = len(timing_frames)
            for local_i, src_frame_idx in enumerate(frame_indices):
                global_i = len(timing_frames)
                frame_obj = clip_frames[src_frame_idx]
                if entry_dur_override is not None:
                    frame_dur = entry_dur_override
                elif isinstance(frame_obj, Mapping) and "duration_ms" in frame_obj:
                    frame_dur = _parse_pos_int(frame_obj["duration_ms"], f"'{out_clip_name}' duration_ms")
                else:
                    frame_dur = default_dur

                frame_name = out_clip_name if len(frame_indices) == 1 else f"{out_clip_name}_{local_i}"
                frame_entry: dict[str, Any] = {
                    "file": f"{global_i:04d}.png",
                    "name": frame_name,
                    "duration_ms": frame_dur,
                }
                if entry_pivot is not None:
                    frame_entry["pivot_x"] = round(entry_pivot[0], 3)
                    frame_entry["pivot_y"] = round(entry_pivot[1], 3)
                timing_frames.append(frame_entry)
                render_jobs.append((doc_json, src_clip_name, src_frame_idx, entry_overlays))

            timing_clips.append(
                {
                    "name": out_clip_name,
                    "start": clip_start,
                    "count": len(frame_indices),
                    "looping": clip_loop,
                    "facing": clip_facing,
                    "travel_px": round(clip_travel, 3),
                }
            )

    resolved_filter = filter if filter is not None else ("nearest" if all_pixel else "linear")
    binary = resolve_binary(bin_path)

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    if scratch_dir is not None:
        stage_parent = Path(scratch_dir)
        stage_parent.mkdir(parents=True, exist_ok=True)
    else:
        stage_parent = out_path

    with tempfile.TemporaryDirectory(prefix=".bloody_sprite_pack_", dir=stage_parent) as stage_str:
        stage_dir = Path(stage_str)
        for idx, (doc_json, src_clip_name, src_frame_idx, use_overlays) in enumerate(render_jobs):
            png_path = stage_dir / f"{idx:04d}.png"
            render_args = ["--out", str(png_path), "--frame", str(src_frame_idx)]
            if src_clip_name:
                render_args.extend(["--clip", src_clip_name])
            if use_overlays:
                render_args.append("--overlays")
            _run_doc_cli(doc_json, "render", extra_args=render_args, bin_path=binary)

        timing_meta = {
            "name": name,
            "filter": resolved_filter,
            "duration_ms": default_dur,
            "frames": timing_frames,
            "clips": timing_clips,
        }
        (stage_dir / "timing.json").write_text(
            json.dumps(timing_meta, indent=None, separators=(",", ":"), allow_nan=False),
            encoding="utf-8",
        )
        packed = pack_folder(stage_dir, out_path, name=name, filter=resolved_filter, bin_path=binary)

    return {
        **packed,
        "frames": len(timing_frames),
        "clips": [c["name"] for c in timing_clips],
    }
