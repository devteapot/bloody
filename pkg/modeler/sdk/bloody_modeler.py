"""Python 3 authoring SDK for Bloody's 3D Modeler (`bloody.model/2`).

Builds canonical `bloody.model/2` JSON documents matching `pkg/modeler/document.blood`
field-for-field, invokes the native `modeler_native` CLI for validation, auditing,
headless PBR/diagnostic rendering, contact sheets, and GLB export, and pushes live
documents over loopback TCP to `modeler_native serve` / Bloody Studio.

The SDK runs on the standard library. `field`, `paint` and `skin_field` also need numpy.
Run a script that uses them with `uv run --with numpy script.py`.

Coordinate conventions:
  - Right-handed: +Y up, +Z front, .L on +X, floor at y = 0.
  - Default units: "mm" (unit_scale = 0.001 -> canonical meters).
"""

from __future__ import annotations

import base64
import concurrent.futures
import functools
import hashlib
import json
import math
import os
import pathlib
import re
import shutil
import socket
import subprocess
import tempfile
import warnings
import zlib
from typing import Any, Callable, Iterable, Sequence

__all__ = [
    "X",
    "Y",
    "Z",
    "rrect",
    "rr",
    "circle",
    "ellipse",
    "ngon",
    "stadium",
    "polygon",
    "sdf_sphere",
    "sdf_ellipsoid",
    "sdf_capsule",
    "sdf_cone",
    "sdf_box",
    "sdf_torus",
    "sdf_chain",
    "sdf_paint",
    "blender_to_bloody",
    "send_studio_command",
    "NodeHandle",
    "Model",
    "ClipHandle",
    "hose_driver",
    "outline_distance",
    "smooth_max",
    "smooth_min",
    "skin_sphere",
    "skin_box",
    "skin_capsule",
    "PaintPoints",
    "rgb",
    "smoothstep",
    "value_noise",
    "centerline_gaussian_weights",
    "height_mask_weights",
]

X: str = "x"
Y: str = "y"
Z: str = "z"

Vec2Like = Sequence[float]
Vec3Like = Sequence[float]


# ---------------------------------------------------------------------------
# Coordinate & Vector Helpers
# ---------------------------------------------------------------------------


def _vec2(v: Vec2Like) -> dict[str, float]:
    return {"x": float(v[0]), "y": float(v[1])}


def _vec3(v: Vec3Like) -> dict[str, float]:
    return {"x": float(v[0]), "y": float(v[1]), "z": float(v[2])}


def blender_to_bloody(x: float, y: float, z: float) -> tuple[float, float, float]:
    """Converts Blender (+Z up, -Y front) coordinates to Bloody (+Y up, +Z front)."""
    return (float(x), float(z), -float(y))


def _v_sub(a: Vec3Like, b: Vec3Like) -> tuple[float, float, float]:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _v_dot(a: tuple[float, float, float], b: tuple[float, float, float]) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _v_cross(a: tuple[float, float, float], b: tuple[float, float, float]) -> tuple[float, float, float]:
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def _v_len(v: tuple[float, float, float]) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def _v_norm(v: tuple[float, float, float]) -> tuple[float, float, float]:
    ln = _v_len(v)
    if ln <= 1e-8:
        return (0.0, 1.0, 0.0)
    return (v[0] / ln, v[1] / ln, v[2] / ln)


def _basis_to_euler_deg_yxz(
    right: tuple[float, float, float],
    up_y: tuple[float, float, float],
    fwd: tuple[float, float, float],
) -> tuple[float, float, float]:
    """Decomposes right-handed basis columns [right, up_y, fwd] into (rx, ry, rz) degrees
    matching `spatial.Quat.from_euler(yaw=ry, pitch=rx, roll=rz)` = Ry(ry) * Rx(rx) * Rz(rz).
    """
    m00, m01, m02 = right[0], up_y[0], fwd[0]
    m10, m11, m12 = right[1], up_y[1], fwd[1]
    m20, m21, m22 = right[2], up_y[2], fwd[2]

    sin_x = max(-1.0, min(1.0, -m12))
    rx = math.asin(sin_x)
    cos_x = math.cos(rx)
    if abs(cos_x) > 1e-6:
        ry = math.atan2(m02, m22)
        rz = math.atan2(m10, m11)
    else:
        ry = math.atan2(-m20, m00)
        rz = 0.0
    return (math.degrees(rx), math.degrees(ry), math.degrees(rz))


def _between_transform(
    a: Vec3Like,
    b: Vec3Like,
    up: Vec3Like | None = None,
) -> tuple[tuple[float, float, float], tuple[float, float, float], float]:
    """Computes (pos, rot_deg, length) placing local origin at `a` with local +Y along `b - a`."""
    pa = (float(a[0]), float(a[1]), float(a[2]))
    pb = (float(b[0]), float(b[1]), float(b[2]))
    delta = _v_sub(pb, pa)
    length = _v_len(delta)
    if length <= 1e-6:
        return (pa, (0.0, 0.0, 0.0), 0.0)

    up_y = (delta[0] / length, delta[1] / length, delta[2] / length)
    if up is not None and _v_len((float(up[0]), float(up[1]), float(up[2]))) > 1e-6:
        ref = _v_norm((float(up[0]), float(up[1]), float(up[2])))
    else:
        ref = (0.0, 1.0, 0.0)
    if abs(_v_dot(ref, up_y)) > 0.96:
        ref = (0.0, 0.0, 1.0) if abs(up_y[2]) < 0.9 else (1.0, 0.0, 0.0)

    # Right-handed frame: right x up_y = fwd (det = +1)
    right = _v_norm(_v_cross(up_y, ref))
    fwd = _v_norm(_v_cross(right, up_y))
    rot_deg = _basis_to_euler_deg_yxz(right, up_y, fwd)
    return (pa, rot_deg, length)


# ---------------------------------------------------------------------------
# 2D Profile Builders (`modeler.Profile2D`)
# ---------------------------------------------------------------------------


def rrect(w: float, h: float, r: float, segs: int = 10) -> dict[str, Any]:
    """Rounded rectangle 2D cross-section profile."""
    return {
        "kind": "rrect",
        "w": float(w),
        "h": float(h),
        "radius": float(r),
        "corner_segs": int(segs),
    }


rr = rrect


def circle(r: float, segs: int = 32) -> dict[str, Any]:
    """Circular 2D cross-section profile."""
    return {
        "kind": "circle",
        "radius": float(r),
        "segs": int(segs),
    }


def ellipse(rx: float, ry: float, segs: int = 32) -> dict[str, Any]:
    """Elliptical 2D cross-section profile."""
    return {
        "kind": "ellipse",
        "rx": float(rx),
        "ry": float(ry),
        "segs": int(segs),
    }


def ngon(r: float, sides: int) -> dict[str, Any]:
    """Regular n-gon 2D cross-section profile."""
    return {
        "kind": "ngon",
        "radius": float(r),
        "sides": int(sides),
    }


def stadium(w: float, h: float, segs: int = 16) -> dict[str, Any]:
    """Stadium / capsule 2D cross-section profile."""
    return {
        "kind": "stadium",
        "w": float(w),
        "h": float(h),
        "segs": int(segs),
    }


def polygon(pts: Sequence[Vec2Like], closed: bool = True) -> dict[str, Any]:
    """Arbitrary 2D polygon profile (auto-oriented CCW when closed=True; open polyline when closed=False)."""
    return {
        "kind": "polygon",
        "points": [_vec2(p) for p in pts],
        "closed": bool(closed),
    }


# ---------------------------------------------------------------------------
# SDF Primitive Constructors (`modeler.SdfPrim`)
# ---------------------------------------------------------------------------


def sdf_sphere(
    pos: Vec3Like,
    radius: float,
    blend: float = 0.0,
    op: str = "union",
    mirror_x: bool = False,
    material: str | None = None,
) -> dict[str, Any]:
    """Signed-distance sphere primitive."""
    return {
        "shape": "sphere",
        "op": str(op),
        "blend": float(blend),
        "pos": _vec3(pos),
        "radius": float(radius),
        "mirror_x": bool(mirror_x),
        "material": "" if material is None else str(material),
    }


def sdf_ellipsoid(
    pos: Vec3Like,
    radii: float | Vec3Like,
    blend: float = 0.0,
    op: str = "union",
    mirror_x: bool = False,
    rot_deg: Vec3Like = (0.0, 0.0, 0.0),
    material: str | None = None,
) -> dict[str, Any]:
    """Signed-distance ellipsoid primitive."""
    if isinstance(radii, (int, float)):
        r3 = (float(radii), float(radii), float(radii))
    else:
        r3 = (float(radii[0]), float(radii[1]), float(radii[2]))
    return {
        "shape": "ellipsoid",
        "op": str(op),
        "blend": float(blend),
        "pos": _vec3(pos),
        "rot_deg": _vec3(rot_deg),
        "radii": _vec3(r3),
        "mirror_x": bool(mirror_x),
        "material": "" if material is None else str(material),
    }


def sdf_capsule(
    a: Vec3Like,
    b: Vec3Like,
    radius: float,
    blend: float = 0.0,
    op: str = "union",
    mirror_x: bool = False,
    pos: Vec3Like = (0.0, 0.0, 0.0),
    rot_deg: Vec3Like = (0.0, 0.0, 0.0),
    material: str | None = None,
) -> dict[str, Any]:
    """Signed-distance capsule from point `a` to point `b` with constant radius."""
    return {
        "shape": "capsule",
        "op": str(op),
        "blend": float(blend),
        "pos": _vec3(pos),
        "rot_deg": _vec3(rot_deg),
        "a": _vec3(a),
        "b": _vec3(b),
        "radius": float(radius),
        "mirror_x": bool(mirror_x),
        "material": "" if material is None else str(material),
    }


def sdf_cone(
    a: Vec3Like,
    b: Vec3Like,
    r1: float,
    r2: float,
    blend: float = 0.0,
    op: str = "union",
    mirror_x: bool = False,
    pos: Vec3Like = (0.0, 0.0, 0.0),
    rot_deg: Vec3Like = (0.0, 0.0, 0.0),
    material: str | None = None,
) -> dict[str, Any]:
    """Signed-distance round cone from `a` (radius `r1`) to `b` (radius `r2`)."""
    return {
        "shape": "round_cone",
        "op": str(op),
        "blend": float(blend),
        "pos": _vec3(pos),
        "rot_deg": _vec3(rot_deg),
        "a": _vec3(a),
        "b": _vec3(b),
        "radius": float(r1),
        "radius_b": float(r2),
        "mirror_x": bool(mirror_x),
        "material": "" if material is None else str(material),
    }


def sdf_box(
    pos: Vec3Like,
    half_extents: Vec3Like,
    radius: float = 0.0,
    blend: float = 0.0,
    op: str = "union",
    mirror_x: bool = False,
    rot_deg: Vec3Like = (0.0, 0.0, 0.0),
    material: str | None = None,
) -> dict[str, Any]:
    """Signed-distance rounded box with outer half-extents and corner rounding `radius`."""
    return {
        "shape": "round_box",
        "op": str(op),
        "blend": float(blend),
        "pos": _vec3(pos),
        "rot_deg": _vec3(rot_deg),
        "radii": _vec3(half_extents),
        "radius": float(radius),
        "mirror_x": bool(mirror_x),
        "material": "" if material is None else str(material),
    }


def sdf_torus(
    pos: Vec3Like,
    major_r: float,
    minor_r: float,
    blend: float = 0.0,
    op: str = "union",
    mirror_x: bool = False,
    rot_deg: Vec3Like = (0.0, 0.0, 0.0),
    material: str | None = None,
) -> dict[str, Any]:
    """Signed-distance torus in the XZ plane around +Y."""
    return {
        "shape": "torus",
        "op": str(op),
        "blend": float(blend),
        "pos": _vec3(pos),
        "rot_deg": _vec3(rot_deg),
        "radius": float(major_r),
        "radius_b": float(minor_r),
        "mirror_x": bool(mirror_x),
        "material": "" if material is None else str(material),
    }


def sdf_chain(
    points: Sequence[Vec3Like],
    radii: Sequence[float],
    blend: float = 0.0,
    op: str = "union",
    mirror_x: bool = False,
    pos: Vec3Like = (0.0, 0.0, 0.0),
    rot_deg: Vec3Like = (0.0, 0.0, 0.0),
    material: str | None = None,
) -> dict[str, Any]:
    """Signed-distance Catmull-Rom chain of smooth-joined round cones."""
    return {
        "shape": "chain",
        "op": str(op),
        "blend": float(blend),
        "pos": _vec3(pos),
        "rot_deg": _vec3(rot_deg),
        "points": [_vec3(p) for p in points],
        "point_radii": [float(r) for r in radii],
        "mirror_x": bool(mirror_x),
        "material": "" if material is None else str(material),
    }


def sdf_paint(prim: dict[str, Any], material: str) -> dict[str, Any]:
    """Marks an SDF primitive as `op='paint'` to recolor surface inside its volume without changing geometry."""
    if not material:
        raise ValueError("sdf_paint requires a non-empty material name")
    out = dict(prim)
    out["op"] = "paint"
    out["material"] = str(material)
    return out


def _normalize_loft_section(sec: Any) -> dict[str, Any]:
    """Accepts compact tuples or full dicts and returns a canonical `LoftSection` dict."""
    if isinstance(sec, dict):
        out: dict[str, Any] = {
            "offset": float(sec.get("offset", 0.0)),
            "dx": float(sec.get("dx", 0.0)),
            "dy": float(sec.get("dy", 0.0)),
            "scale_x": float(sec.get("scale_x", 1.0)),
            "scale_y": float(sec.get("scale_y", 1.0)),
            "twist_deg": float(sec.get("twist_deg", 0.0)),
            "profile": dict(sec["profile"]) if "profile" in sec else rrect(1.0, 1.0, 0.1),
        }
        return out
    if isinstance(sec, (tuple, list)):
        n = len(sec)
        if n == 2 and isinstance(sec[1], dict):
            return {
                "offset": float(sec[0]),
                "dx": 0.0,
                "dy": 0.0,
                "scale_x": 1.0,
                "scale_y": 1.0,
                "twist_deg": 0.0,
                "profile": dict(sec[1]),
            }
        if n == 4:
            offset, w, h, r = sec
            return {
                "offset": float(offset),
                "dx": 0.0,
                "dy": 0.0,
                "scale_x": 1.0,
                "scale_y": 1.0,
                "twist_deg": 0.0,
                "profile": rrect(float(w), float(h), float(r)),
            }
        if n == 6:
            offset, w, h, r, dx, dy = sec
            return {
                "offset": float(offset),
                "dx": float(dx),
                "dy": float(dy),
                "scale_x": 1.0,
                "scale_y": 1.0,
                "twist_deg": 0.0,
                "profile": rrect(float(w), float(h), float(r)),
            }
    raise ValueError(
        f"Invalid loft section {sec!r}: expected (offset, profile), (offset, w, h, r), "
        "(offset, w, h, r, dx, dy), or LoftSection dict"
    )


# ---------------------------------------------------------------------------
# Binary Discovery & Live TCP JSON-RPC Helpers
# ---------------------------------------------------------------------------


def _resolve_bin(bin_path: str | os.PathLike[str] | None = None) -> str:
    if bin_path is not None:
        return str(bin_path)
    env_bin = os.environ.get("BLOODY_MODELER_BIN")
    if env_bin and os.path.isfile(env_bin):
        return env_bin
    # Walk up from SDK file and CWD looking for target/modeler_native
    sdk_dir = pathlib.Path(__file__).resolve().parent
    candidates = [
        pathlib.Path.cwd() / "target" / "modeler_native",
        sdk_dir.parent.parent.parent / "target" / "modeler_native",
    ]
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    found = shutil.which("modeler_native")
    if found:
        return found
    raise FileNotFoundError(
        "Could not locate `modeler_native` binary. Build it with "
        "`blood build modeler_native.main -o target/modeler_native` or pass `bin_path=`."
    )


def _run_cli_json(cmd: list[str], failed_ok: bool = False) -> dict[str, Any]:
    """Run a command and return its report. With `failed_ok`, return the report of a failed check too."""
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    stdout = proc.stdout.strip()
    if proc.returncode != 0 and not (failed_ok and stdout):
        msg = proc.stderr.strip() or stdout or f"exit code {proc.returncode}"
        raise RuntimeError(f"modeler_native failed ({proc.returncode}): {msg}")
    if not stdout:
        return {"ok": True}
    # Parse last JSON line in case of extra logs
    last_line = stdout.splitlines()[-1]
    return json.loads(last_line)


def _view_flags(view: str, mode: str, bone: str | None, focus: str | None, overlay: str | None) -> list[str]:
    flags = ["--view", view, "--mode", mode]
    for flag, value in (("--bone", bone), ("--focus", focus), ("--overlay", overlay)):
        if value:
            flags.extend([flag, value])
    return flags


def _encode_video(directory: pathlib.Path, frames: list[pathlib.Path], fps: int, video: str) -> str:
    ffmpeg = shutil.which("ffmpeg") or shutil.which("/opt/homebrew/bin/ffmpeg")
    if not ffmpeg:
        raise FileNotFoundError("Install ffmpeg to encode video. The PNG frames are in " + str(directory))
    # Infer the native sequence prefix, padding and starting number. Limit the
    # input to this run, even if an earlier render left extra frames behind.
    match = re.fullmatch(r"(.*?)([0-9]+)", min(frames).stem) if frames else None
    if not match:
        raise RuntimeError(f"No numbered PNG sequence found in {directory}")
    prefix, digits = match.groups()
    start = int(digits)
    pattern = directory / f"{prefix}%0{len(digits)}d.png"
    output = directory / f"animation.{video}"
    codec = (["-c:v", "libx264", "-pix_fmt", "yuv420p"] if video == "mp4"
             else ["-c:v", "libwebp_anim", "-loop", "0"])
    subprocess.run([ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-framerate", str(fps),
                    "-start_number", str(start), "-i", str(pattern), "-frames:v", str(len(frames)),
                    *codec, str(output)], check=True)
    return str(output)


def send_studio_command(
    command_id: str,
    params_json: str = "{}",
    *,
    plugin_id: str = "bloody.modeler",
    port: int = 7744,
    host: str = "127.0.0.1",
    timeout: float = 5.0,
) -> dict[str, Any]:
    """Sends a `studio.plugin_event` Command over loopback TCP to `modeler_native serve`."""
    envelope = {
        "plugin_id": plugin_id,
        "event": {
            "Command": {
                "command_id": command_id,
                "params_json": params_json,
            }
        },
        "tick": 0,
    }
    req = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "studio.plugin_event",
        "params_json": json.dumps(envelope, separators=(",", ":")),
        "auth_token": "",
    }
    payload = (json.dumps(req, separators=(",", ":")) + "\n").encode("utf-8")
    with socket.create_connection((host, int(port)), timeout=timeout) as sock:
        sock.sendall(payload)
        buf = bytearray()
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf.extend(chunk)
            if b"\n" in chunk:
                break
    line = buf.decode("utf-8").strip().splitlines()[0]
    return json.loads(line)


# ---------------------------------------------------------------------------
# Rigging, skin weights and clips
# ---------------------------------------------------------------------------


def _swing_ranges(swing_deg: float | dict[str, float], twist_axis: Vec3Like, axis: Vec3Like) -> tuple[Vec3Like, Any, Any]:
    """Return the first swing axis and the lowest and highest angle around the two swing axes."""
    if not isinstance(swing_deg, dict):
        cone = float(swing_deg)
        return axis, (-cone, -cone), (cone, cone)
    letters = sorted({key[1:] for key in swing_deg})
    if len(letters) != 2 or not set(letters) <= set("xyz") or set(swing_deg) != {s + a for a in letters for s in "+-"}:
        raise ValueError('swing_deg needs both sides of two axes, such as {"+x": 40, "-x": 5, "+z": 60, "-z": 30}')
    if any(not 0 <= float(value) < 180 for value in swing_deg.values()):
        raise ValueError("Each swing_deg side needs an angle from 0 up to 180")
    bone = _v_norm(twist_axis)
    sides = []
    for letter in letters:
        unit = tuple(float(letter == a) for a in "xyz")
        flat = _v_sub(unit, tuple(_v_dot(unit, bone) * c for c in bone))
        if _v_len(flat) < 0.3:
            raise ValueError(f"The bone points along {letter}, so it cannot tilt that way. Use the other two axes in swing_deg")
        sides.append(_v_norm(flat))
    if abs(_v_dot(*sides)) > 0.35:
        raise ValueError(f"Tilts toward {letters[0]} and {letters[1]} nearly coincide for this twist_axis. Use another pair of axes")
    # A turn around bone x side tilts the bone toward that side. The second swing axis is bone x first axis.
    first = _v_cross(bone, sides[0])
    a, b = letters
    high, low = ("+", "-") if _v_dot(sides[1], first) > 0 else ("-", "+")
    return (first, (-float(swing_deg["-" + a]), -float(swing_deg[low + b])),
            (float(swing_deg["+" + a]), float(swing_deg[high + b])))


def _joint_spec(
    kind: str = "hinge", axis: Vec3Like = (1, 0, 0),
    limits_deg: tuple[float, float] = (-90, 90), *, swing_deg: float | dict[str, float] = 45,
    twist_deg: tuple[float, float] = (-30, 30), twist_axis: Vec3Like = (0, -1, 0),
    slide_limits: tuple[float, float] = (0, 0), length: float = 0, deform: bool = True,
) -> dict[str, Any]:
    if kind not in {"fixed", "hinge", "ball", "slide", "free"}:
        raise ValueError(f"Unknown joint kind {kind!r}")
    if kind == "ball":
        axis, swing_min, swing_max = _swing_ranges(swing_deg, twist_axis, axis)
    else:
        swing_min = swing_max = (0, 0)
    return {
        "kind": kind, "axis": _vec3(axis),
        "min_deg": float(limits_deg[0]), "max_deg": float(limits_deg[1]),
        "swing_min_deg": _vec2(swing_min), "swing_max_deg": _vec2(swing_max), "twist_axis": _vec3(twist_axis),
        "twist_min_deg": float(twist_deg[0]), "twist_max_deg": float(twist_deg[1]),
        "min": float(slide_limits[0]), "max": float(slide_limits[1]),
        "length": float(length), "deform": bool(deform),
    }


def hose_driver(
    start_node: str, end_node: str, start_tangent: Vec3Like, end_tangent: Vec3Like,
    helpers: Sequence[str], helper_anchors: Sequence[float] | None = None, slack: float = 0.0,
) -> dict[str, Any]:
    """Place helper joints at fractions of the posed hose length.

    The hose keeps its rest length in every pose. `slack` makes it longer than the default curve by that share.
    """
    if helper_anchors is None:
        helper_anchors = [(i + 1) / (len(helpers) + 1) for i in range(len(helpers))]
    if not helpers or len(helpers) != len(helper_anchors):
        raise ValueError("Supply at least one hose helper and one anchor per helper")
    return {"start_node": start_node, "end_node": end_node, "start_tangent": _vec3(start_tangent),
            "end_tangent": _vec3(end_tangent), "helpers": list(helpers), "helper_anchors": list(helper_anchors),
            "slack": float(slack)}


def skin_sphere(bone: str, pos: Vec3Like, radii: float | Vec3Like, falloff: float = 0) -> dict[str, Any]:
    if isinstance(radii, (int, float)):
        radii = (radii, radii, radii)
    return {"shape": "sphere", "bone": bone, "pos": _vec3(pos), "radii": _vec3(radii), "falloff": falloff}


def skin_box(bone: str, pos: Vec3Like, radii: Vec3Like, falloff: float = 0) -> dict[str, Any]:
    """The radii are world-rest half extents."""
    return {"shape": "box", "bone": bone, "pos": _vec3(pos), "radii": _vec3(radii), "falloff": falloff}


def skin_capsule(bone: str, a: Vec3Like, b: Vec3Like, radius: float, falloff: float = 0) -> dict[str, Any]:
    return {"shape": "capsule", "bone": bone, "pos": _vec3(a), "b": _vec3(b),
            "radii": _vec3((radius, radius, radius)), "falloff": falloff}


def centerline_gaussian_weights(
    vertices: Iterable[Vec3Like], centerline_pts: Sequence[Vec3Like],
    bone_anchors: Sequence[float], sigma: float,
) -> tuple[list[list[int]], list[list[float]]]:
    """Project onto a polyline. Anchors and sigma are fractions of its total length."""
    if not math.isfinite(sigma) or sigma <= 0:
        raise ValueError("sigma must be positive and finite")
    if not bone_anchors or any(not 0 <= t <= 1 for t in bone_anchors):
        raise ValueError("Supply a normalized anchor per bone")
    segments = []
    total = 0.0
    for a, b in zip(centerline_pts, centerline_pts[1:]):
        delta = _v_sub(b, a)
        length = _v_len(delta)
        if length:
            segments.append((a, delta, length, total))
            total += length
    if not total:
        raise ValueError("The centerline must have nonzero length")

    joints, weights = [], []
    for vertex in vertices:
        best = math.inf
        t = 0.0
        for start, delta, length, prefix in segments:
            v = _v_sub(vertex, start)
            u = min(1.0, max(0.0, _v_dot(v, delta) / (length * length)))
            dist_sq = sum((v[k] - u * delta[k]) ** 2 for k in range(3))
            if dist_sq < best:
                best = dist_sq
                t = (prefix + u * length) / total

        distances = [(t - anchor) ** 2 for anchor in bone_anchors]
        indices = sorted(range(len(distances)), key=distances.__getitem__)[:4]
        # Shift the nearest Gaussian to a unit peak to avoid underflow.
        peak = distances[indices[0]]
        row = [math.exp(-0.5 * (distances[i] - peak) / sigma / sigma) for i in indices]
        norm = sum(row)
        joints.append(indices + [0] * (4 - len(indices)))
        weights.append([w / norm for w in row] + [0.0] * (4 - len(row)))
    return joints, weights


def height_mask_weights(
    vertices: Iterable[Vec3Like], bone_low: int, bone_high: int, y_low: float, y_high: float,
) -> tuple[list[list[int]], list[list[float]]]:
    """Blend two indices into the skin bone list linearly between the two heights."""
    if y_high <= y_low:
        raise ValueError("y_high must exceed y_low")
    joints, weights = [], []
    for vertex in vertices:
        t = min(1.0, max(0.0, (vertex[1] - y_low) / (y_high - y_low)))
        joints.append([bone_low, bone_high, 0, 0])
        weights.append([1.0 - t, t, 0.0, 0.0])
    return joints, weights


class ClipHandle:
    """Author sparse keys or a time-ordered sequence of solved frames."""

    def __init__(self, model: "Model", data: dict[str, Any]) -> None:
        self._model = model
        self._data = data

    def key(self, t: float, joints: dict[str, Any] | None = None, pose: str = "",
            ease: str = "") -> "ClipHandle":
        if self._data["baked_frames"]:
            raise ValueError("Cannot mix sparse keys and baked frames")
        self._data["keys"].append(
            {"t": float(t), "joints": self._model._joint_values(joints or {}), "pose": pose, "ease": ease})
        return self

    def baked_frame(self, t: float, joints: dict[str, Any]) -> "ClipHandle":
        if self._data["keys"]:
            raise ValueError("Cannot mix sparse keys and baked frames")
        frames = self._data["baked_frames"]
        if (not frames and t != 0) or (frames and t <= frames[-1]["t"]) or t > self._data["duration"]:
            raise ValueError("Baked frames must start at zero and advance in time up to the clip duration")
        frames.append({"t": float(t), "joints": self._model._joint_values(joints)})
        return self

    def oscillate(
        self, joint: str, amp: float | Vec3Like, phase: float = 0.0, cycles: int = 1,
        chain: Sequence[str] | None = None, lag: float = 0.0,
    ) -> "ClipHandle":
        """Sample a sine every quarter period. Phase is in turns and lag is in seconds."""
        if not isinstance(cycles, int) or cycles < 1:
            raise ValueError("cycles must be a positive integer")
        period = self._data["duration"] / cycles
        names = [joint, *(chain or ())]
        for quarter in range(4 * cycles + 1):
            values = {}
            for i, name in enumerate(names):
                scale = math.sin(math.tau * ((quarter % 4) / 4 + phase - i * lag / period))
                values[name] = amp * scale if isinstance(amp, (int, float)) else [v * scale for v in amp]
            self.key(self._data["duration"] * quarter / (4 * cycles), values, ease="spline")
        return self

    def root_motion(self, delta: Vec3Like, yaw_deg: float = 0, bake: bool = False) -> "ClipHandle":
        self._data.update(root_motion=_vec3(delta), root_yaw_deg=yaw_deg, bake_root_motion=bake)
        return self

    def mirror_cycle(self) -> "ClipHandle":
        self._data["mirror_cycle"] = True
        return self

    def plant(
        self, node: str, socket: str = "ground", window: tuple[float, float] | None = None,
        ik_tip: str = "", heel_socket: str = "", toe_socket: str = "", floor_y: float = 0.0,
        flat_foot: bool = True, lock: bool = True, sole_nodes: list[str] | None = None,
    ) -> "ClipHandle":
        self._data.setdefault("contacts", []).append({
            "node": node, "socket": socket, "ik_tip": ik_tip, "heel_socket": heel_socket,
            "toe_socket": toe_socket, "floor_y": floor_y, "flat_foot": flat_foot, "lock": lock,
            "sole_nodes": list(sole_nodes or []),
            "windows": [] if window is None else [{"from": window[0], "to": window[1]}]})
        return self

    def ik(
        self, tip: str, targets: Sequence[tuple[float, Vec3Like] | tuple[float, Vec3Like, Vec3Like]],
        kind: str = "two_bone", chain: int = 2, pole: Vec3Like = (0, 0, 1), weight: float = 1.0,
    ) -> "ClipHandle":
        """Move joint or socket `tip` through world positions. Each target is `(time, position)` or
        `(time, position, rot_deg)`. The rotation turns a tip joint away from its rest pose in world axes,
        so `(0, 0, 0)` keeps a foot level. Targets join in straight lines."""
        self._data.setdefault("ik", []).append({
            "tip": tip, "kind": kind, "chain": chain, "weight": weight, "pole": _vec3(pole),
            "targets": [{"t": t, "pos": _vec3(p), **({"rot_deg": _vec3(turn[0])} if turn else {})} for t, p, *turn in targets]})
        return self


class _BuilderMixin:
    _model: "Model"
    _default_parent: str

    def _add_node(self, node_dict: dict[str, Any], parent: str | None) -> "NodeHandle":
        eff_parent = self._default_parent if parent is None else parent
        if eff_parent:
            node_dict["parent"] = eff_parent
        self._model._nodes.append(node_dict)
        return NodeHandle(self._model, node_dict)

    def group(
        self,
        id: str,
        at: Vec3Like = (0.0, 0.0, 0.0),
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        parent: str | None = None,
        name: str | None = None,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        role: str = "",
    ) -> "NodeHandle":
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "pos": _vec3(at),
            "rot_deg": _vec3(rot_deg),
            "scale": _vec3(scale),
        }
        if role:
            node["role"] = str(role)
        return self._add_node(node, parent)

    def joint(
        self,
        id: str,
        at: Vec3Like = (0.0, 0.0, 0.0),
        parent: str | None = None,
        kind: str = "hinge",
        axis: Vec3Like = (1.0, 0.0, 0.0),
        limits_deg: tuple[float, float] = (-90.0, 90.0),
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        name: str | None = None,
        swing_deg: float | dict[str, float] = 45,
        twist_deg: tuple[float, float] = (-30, 30),
        twist_axis: Vec3Like = (0, -1, 0),
        slide_limits: tuple[float, float] = (0, 0),
        length: float = 0,
        deform: bool = True,
    ) -> "NodeHandle":
        """Add a joint. For a ball joint, `twist_axis` points along the bone and `swing_deg` is the largest
        tilt. Give one angle for a round cone, or the tilt toward each side in the joint's own axes, such as
        `{"+x": 40, "-x": 5, "+z": 60, "-z": 30}` for a leg that hangs along -y.
        """
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "role": "joint",
            "pos": _vec3(at),
            "rot_deg": _vec3(rot_deg),
            "joint": _joint_spec(kind, axis, limits_deg, swing_deg=swing_deg, twist_deg=twist_deg,
                                 twist_axis=twist_axis, slide_limits=slide_limits, length=length, deform=deform),
        }
        return self._add_node(node, parent)

    def between(
        self,
        id: str,
        a: Vec3Like,
        b: Vec3Like,
        parent: str | None = None,
        up: Vec3Like | None = None,
        name: str | None = None,
    ) -> tuple["NodeHandle", float]:
        """Creates a group placed at `a` and oriented with local +Y pointing along `b - a`.
        Returns `(NodeHandle, length)`.
        """
        pos, rot_deg, length = _between_transform(a, b, up=up)
        handle = self.group(id, at=pos, rot_deg=rot_deg, parent=parent, name=name)
        return (handle, length)

    def instance(
        self,
        id: str,
        prototype: str,
        at: Vec3Like = (0.0, 0.0, 0.0),
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        scale: Vec3Like = (1.0, 1.0, 1.0),
        material: str = "",
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "pos": _vec3(at),
            "rot_deg": _vec3(rot_deg),
            "scale": _vec3(scale),
            "prototype": str(prototype),
        }
        if material:
            node["material"] = str(material)
        if role:
            node["role"] = str(role)
        return self._add_node(node, parent)

    def _geom_node(
        self,
        id: str,
        at: Vec3Like,
        geometry: dict[str, Any],
        material: str,
        *,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
        side: str = "",
        smooth: bool = True,
        auto_smooth_deg: float = 35.0,
        visible: bool = True,
    ) -> "NodeHandle":
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "pos": _vec3(at),
            "rot_deg": _vec3(rot_deg),
            "scale": _vec3(scale),
            "material": str(material),
            "geometry": geometry,
            "smooth": bool(smooth),
            "auto_smooth_deg": float(auto_smooth_deg),
            "visible": bool(visible),
        }
        if role:
            node["role"] = str(role)
        if side:
            node["side"] = str(side)
        self._model._check_small_emissive_warning(str(id), str(material), geometry, scale)
        return self._add_node(node, parent)

    def box(
        self,
        id: str,
        at: Vec3Like,
        size: Vec3Like,
        material: str,
        bevel: float = 0.0,
        bevel_segs: int = 3,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
        smooth: bool = True,
    ) -> "NodeHandle":
        geom = {
            "kind": "box",
            "size": _vec3(size),
            "bevel": float(bevel),
            "bevel_segs": int(bevel_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role, smooth=smooth,
        )

    def sphere(
        self,
        id: str,
        at: Vec3Like,
        radii: float | Vec3Like,
        material: str,
        lat_segs: int = 20,
        lon_segs: int = 32,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        if isinstance(radii, (int, float)):
            r3 = (float(radii), float(radii), float(radii))
        else:
            r3 = (float(radii[0]), float(radii[1]), float(radii[2]))
        geom = {
            "kind": "ellipsoid",
            "radii": _vec3(r3),
            "lat_segs": int(lat_segs),
            "lon_segs": int(lon_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def cyl(
        self,
        id: str,
        at: Vec3Like,
        radius: float,
        length: float,
        material: str,
        axis: str = "y",
        bevel: float = 0.0,
        bevel_segs: int = 3,
        segs: int = 32,
        radius_top: float = -1.0,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "cylinder",
            "radius": float(radius),
            "radius_top": float(radius_top),
            "length": float(length),
            "axis": str(axis),
            "segs": int(segs),
            "bevel": float(bevel),
            "bevel_segs": int(bevel_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def cone(
        self,
        id: str,
        at: Vec3Like,
        radius_bottom: float,
        radius_top: float,
        length: float,
        material: str,
        axis: str = "y",
        bevel: float = 0.0,
        segs: int = 32,
        bevel_segs: int = 2,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "cylinder",
            "radius": float(radius_bottom),
            "radius_top": float(radius_top),
            "length": float(length),
            "axis": str(axis),
            "segs": int(segs),
            "bevel": float(bevel),
            "bevel_segs": int(bevel_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def rod(
        self,
        id: str,
        p: Vec3Like,
        q: Vec3Like,
        radius: float,
        material: str,
        bevel: float = 0.0,
        segs: int = 24,
        bevel_segs: int = 2,
        up_hint: Vec3Like = (0.0, 1.0, 0.0),
        *,
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        """Creates a spanned cylinder running directly from point `p` to point `q`."""
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "has_span": True,
            "span_from": _vec3(p),
            "span_to": _vec3(q),
            "span_up": _vec3(up_hint),
            "material": str(material),
            "geometry": {
                "kind": "cylinder",
                "radius": float(radius),
                "radius_top": -1.0,
                "axis": "y",
                "segs": int(segs),
                "bevel": float(bevel),
                "bevel_segs": int(bevel_segs),
            },
        }
        if role:
            node["role"] = str(role)
        return self._add_node(node, parent)

    def torus(
        self,
        id: str,
        at: Vec3Like,
        major_r: float,
        minor_r: float,
        material: str,
        axis: str = "y",
        major_segs: int = 48,
        minor_segs: int = 14,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "torus",
            "major_r": float(major_r),
            "minor_r": float(minor_r),
            "axis": str(axis),
            "major_segs": int(major_segs),
            "minor_segs": int(minor_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def slab(
        self,
        id: str,
        at: Vec3Like,
        w: float,
        h: float,
        r: float,
        depth: float,
        material: str,
        axis: str = "z",
        bevel: float = 0.0,
        bevel_segs: int = 3,
        corner_segs: int = 10,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "slab",
            "w": float(w),
            "h": float(h),
            "radius": float(r),
            "depth": float(depth),
            "axis": str(axis),
            "bevel": float(bevel),
            "bevel_segs": int(bevel_segs),
            "corner_segs": int(corner_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def rim(
        self,
        id: str,
        at: Vec3Like,
        w: float,
        h: float,
        r: float,
        wall: float,
        depth: float,
        material: str,
        axis: str = "z",
        bevel: float = 0.0,
        bevel_segs: int = 3,
        corner_segs: int = 10,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "rim",
            "w": float(w),
            "h": float(h),
            "radius": float(r),
            "wall": float(wall),
            "depth": float(depth),
            "axis": str(axis),
            "bevel": float(bevel),
            "bevel_segs": int(bevel_segs),
            "corner_segs": int(corner_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def loft(
        self,
        id: str,
        at: Vec3Like,
        sections: Sequence[Any],
        material: str,
        axis: str = "y",
        closed_loop: bool = False,
        cap_bevel: float = 0.0,
        cap_bevel_segs: int = 3,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "loft",
            "axis": str(axis),
            "sections": [_normalize_loft_section(s) for s in sections],
            "closed_loop": bool(closed_loop),
            "cap_bevel": float(cap_bevel),
            "cap_bevel_segs": int(cap_bevel_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def lathe(
        self,
        id: str,
        at: Vec3Like,
        points: Sequence[Vec2Like],
        material: str,
        axis: str = "y",
        segs: int = 32,
        angle_deg: float = 360.0,
        cap_ends: bool = True,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "lathe",
            "axis": str(axis),
            "points": [_vec2(p) for p in points],
            "segs": int(segs),
            "angle_deg": float(angle_deg),
            "cap_ends": bool(cap_ends),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def tube(
        self,
        id: str,
        path: Sequence[Vec3Like],
        radius: float,
        material: str,
        profile: dict[str, Any] | None = None,
        segs_per_span: int = 8,
        smooth_spline: bool = True,
        cap_ends: bool = True,
        up_hint: Vec3Like | None = None,
        scales: Sequence[float] | None = None,
        cap: str = "flat",
        bands: Sequence[tuple[float, str] | dict[str, Any]] | None = None,
        *,
        segs: int = 24,
        at: Vec3Like = (0.0, 0.0, 0.0),
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        prof = dict(profile) if profile is not None else circle(radius, segs=segs)
        mat_bands: list[dict[str, Any]] = []
        if bands is not None:
            for b in bands:
                if isinstance(b, dict):
                    mat_bands.append({"from_t": float(b["from_t"]), "material": str(b["material"])})
                else:
                    mat_bands.append({"from_t": float(b[0]), "material": str(b[1])})
        geom = {
            "kind": "tube" if profile is None else "sweep",
            "path": [_vec3(p) for p in path],
            "path_scale": [float(s) for s in scales] if scales is not None else [],
            "cap_style": str(cap),
            "material_bands": mat_bands,
            "radius": float(radius),
            "segs": int(segs),
            "profile": prof,
            "path_segs_per_span": int(segs_per_span),
            "smooth_spline": bool(smooth_spline),
            "cap_ends": bool(cap_ends),
            "up_hint": _vec3(up_hint if up_hint is not None else (0.0, 1.0, 0.0)),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def sdf(
        self,
        id: str,
        prims: Sequence[dict[str, Any]],
        material: str,
        voxel: float | None = 0.0,
        at: Vec3Like = (0.0, 0.0, 0.0),
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        """Creates a smooth watertight all-quad Surface Nets mesh from SDF primitives.

        Supports per-primitive `material=...` overrides and `sdf_paint(prim, material)`
        volumes inside a single closed node with crisp material seams.
        """
        geom = {
            "kind": "sdf",
            "voxel": 0.0 if voxel is None else float(voxel),
            "sdf": [dict(p) for p in prims],
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
            smooth=True, auto_smooth_deg=180.0,
        )

    def extrude(
        self,
        id: str,
        at: Vec3Like,
        profile: dict[str, Any],
        depth: float,
        material: str,
        axis: str = "z",
        bevel: float = 0.0,
        bevel_segs: int = 2,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "extrude",
            "profile": dict(profile),
            "depth": float(depth),
            "axis": str(axis),
            "bevel": float(bevel),
            "bevel_segs": int(bevel_segs),
        }
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg, scale=scale, parent=parent, name=name, role=role,
        )

    def mesh(
        self,
        id: str,
        positions: Sequence[Vec3Like],
        faces: Sequence[Sequence[int]],
        material: str,
        at: Vec3Like = (0.0, 0.0, 0.0),
        smooth: bool = True,
        auto_smooth_deg: float = 29.0,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        face_materials: Sequence[str] | None = None,
        angle_normals: bool = False,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        """Create a mesh from vertices and faces. `face_materials` names one material per face.

        Large faces have the most influence on the shading, which keeps panels flat next to small bevels.
        Set `angle_normals` for a mesh with uneven triangles, such as a scan, so that face size does not count.
        """
        geom: dict[str, Any] = {
            "kind": "mesh",
            "positions": [_vec3(p) for p in positions],
            "faces": [[int(idx) for idx in f] for f in faces],
            "smooth": bool(smooth),
            "auto_smooth_deg": float(auto_smooth_deg),
        }
        if angle_normals:
            geom["angle_normals"] = True
        if face_materials is not None:
            names = [str(n) for n in face_materials]
            if len(names) != len(geom["faces"]):
                raise ValueError(f"Mesh {id!r} has {len(geom['faces'])} faces but {len(names)} face materials")
            slots = {str(material): 0}
            for n in names:
                slots.setdefault(n, len(slots))
            geom["face_materials"] = list(slots)[1:]
            geom["face_slots"] = [slots[n] for n in names]
        return self._geom_node(
            id, at, geom, material,
            rot_deg=rot_deg,
            scale=scale,
            parent=parent,
            name=name,
            role=role,
            smooth=smooth,
            auto_smooth_deg=auto_smooth_deg,
        )

    def field(
        self,
        id: str,
        fn: Callable[[Any], Any],
        lo: Vec3Like,
        hi: Vec3Like,
        voxel: float,
        material: str,
        *,
        keep: Callable[[Any], Any] | None = None,
        face_materials: Callable[[Any], Sequence[str]] | None = None,
        detail: int = 3,
        at: Vec3Like = (0.0, 0.0, 0.0),
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        auto_smooth_deg: float = 50.0,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        """Mesh any distance formula written with numpy.

        `fn` receives points with shape (N, 3) in node space and returns N numbers, negative inside the
        shape. It runs on several threads, so each result must depend only on its own point. `lo` and `hi`
        bound the shape. `voxel` is the sample spacing. Distances may be approximate, but blocks whose
        values lie far from zero are skipped. Hard edges from `numpy.maximum` stay sharp. `keep` receives
        vertices and returns True for those to keep. A face goes when all of its vertices are False, which
        leaves a hole under clothing. `face_materials` receives face centres and returns one material name
        per face.
        """
        np = _numpy()
        vertices, *faces = _mesh_field(fn, lo, hi, float(voxel), id, detail)
        if keep is not None:
            mask = np.asarray(keep(vertices), dtype=bool)
            if mask.shape != (len(vertices),):
                raise ValueError(f"keep for field {id!r} must return one value per vertex")
            faces = [f[mask[f].any(axis=1)] for f in faces]
            used = np.unique(np.concatenate([f.ravel() for f in faces]))
            if not len(used):
                raise ValueError(f"keep for field {id!r} removed every face")
            remap = np.full(len(vertices), -1)
            remap[used] = np.arange(len(used))
            vertices, faces = vertices[used], [remap[f] for f in faces]
        centers = np.concatenate([vertices[f].mean(axis=1) for f in faces])
        names = None if face_materials is None else face_materials(centers)
        return self.mesh(id, vertices.tolist(), [row for f in faces for row in f.tolist()], material, at=at, rot_deg=rot_deg,
                         auto_smooth_deg=auto_smooth_deg, face_materials=names, angle_normals=True, scale=scale,
                         parent=parent, name=name, role=role)

    def plate(
        self,
        id: str,
        fn: Callable[[Any], Any],
        outline: dict[str, Any],
        bottom: float,
        top: float,
        material: str,
        *,
        axis: str = "z",
        center: Vec2Like = (0.0, 0.0),
        frame: tuple[float, float] | None = None,
        bevel: float = 1.5,
        spacing: float | None = None,
        reach: float | None = None,
        auto_smooth_deg: float = 38.0,
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        """Lay a plate or a frame on a curved surface.

        `fn` is the distance function of the surface, as for `field`. `outline` is a profile such as
        `rrect(80, 40, 10)`. It is projected along `axis`, one of x, y, z, -x, -y and -z, which points away from
        the surface toward the viewer. The profile spans x and y for z, z and y for x, and x and z for y.
        `center` moves it in that plane. `bottom` and `top` are heights over the surface, and negative values lie
        inside. The top follows the surface and has a rounded edge of width `bevel`.

        `frame=(inner, outer)` makes a ring that covers the outline from `inner` inside it to `outer` outside it.
        The points along the outline adapt to the curve of the surface. Set `spacing` for an even distance between
        them. The outermost surface along `axis` counts. Set `reach` to start the search closer to the node origin,
        below a part that hides the surface.
        """
        np = _numpy()
        side = -1.0 if axis.startswith("-") else 1.0
        w = {"x": 0, "y": 1, "z": 2}.get(axis.lstrip("-"), -1)
        if w < 0:
            raise ValueError(f"Plate {id!r} has axis {axis!r}. Use x, y, z, -x, -y or -z")
        if not top > bottom:
            raise ValueError(f"Plate {id!r} needs top above bottom")
        across, along = (0 if w == 2 else 2 if w == 0 else 0), (2 if w == 1 else 1)
        rough = _outline_points(outline, math.inf)
        size = float(np.abs(rough).max())
        error = size / 300
        middle = np.array([float(c) for c in _vec2(center).values()])
        far = 4 * (size + float(np.abs(middle).max()))
        if reach is None:
            probe = np.zeros((len(rough), 3))
            probe[:, across], probe[:, along] = (rough + middle).T
            for _ in range(8):
                probe[:, w] = side * far
                if np.all(np.asarray(fn(probe.copy())) > max(top, 0)):
                    break
                far *= 2
        else:
            far = float(reach)

        def lift(points: Any, height: float) -> Any:
            """Move outline points to the outermost place where the surface distance equals `height`."""
            n = len(points)
            place = np.zeros((n, 3))
            place[:, across], place[:, along] = (points + middle).T

            def at(depth: Any) -> Any:
                place[:, w] = side * depth
                return np.asarray(fn(place.copy()), dtype=np.float64) - height

            steps = np.linspace(far, -far, 241)
            row = np.arange(n)
            values = np.stack([at(d) for d in steps])
            hit = np.argmax(values < 0, axis=0)
            if np.any(hit == 0):
                u, v = (points + middle)[np.flatnonzero(hit == 0)[0]]
                raise ValueError(f"Plate {id!r} leaves the surface at {float(u):.1f}, {float(v):.1f} seen along {axis}. "
                                 "Shrink or move the outline.")
            out, into = steps[hit - 1], steps[hit]
            for _ in range(40):
                half = (out + into) / 2
                deep = at(half) < 0
                out, into = np.where(deep, out, half), np.where(deep, half, into)
            place[:, w] = side * into
            return place[row]

        def stray(a: Any, b: Any) -> float:
            """Largest distance between the surface and straight lines from `a` to `b`."""
            on_a, on_b = lift(a, top), lift(b, top)
            return max(float(np.linalg.norm(lift(a + (b - a) * k, top) - on_a - (on_b - on_a) * k, axis=1).max())
                       for k in (0.25, 0.5, 0.75))

        # Halve the spacing until the edges and the spokes of the top follow the curved surface.
        step = float(spacing) if spacing else size
        while not spacing and step > size / 48:
            base = _outline_points(outline, step, error / 4)
            if stray(base, np.roll(base, -1, axis=0)) <= error:
                break
            step /= 2
        base = _outline_points(outline, step, 0.0 if spacing else error / 4)
        positions, loops, count = [], [], 0

        def add(points: Any, owner: Any, height: float) -> None:
            nonlocal count
            positions.append(lift(points, height))
            loops.append(owner + count)
            count += len(points)

        def ring(grow: float, height: float) -> None:
            add(*_offset_outline(base, grow), height)

        bevel = min(float(bevel), (top - bottom) * 0.8)
        turn = np.radians([0, 30, 60, 90])
        if frame is not None:
            inner, outer = (float(f) for f in frame)
            bevel = min(bevel, (inner + outer) * 0.45)
            ring(-inner, bottom)
            ring(outer, bottom)
            for q in turn:
                ring(outer - bevel + bevel * math.cos(q), top - bevel + bevel * math.sin(q))
            for q in turn[::-1]:
                ring(-inner + bevel - bevel * math.cos(q), top - bevel + bevel * math.sin(q))
            loops.append(loops[0])
        else:
            last, owner = _offset_outline(base, -bevel)
            heart = _outline_heart(last, id)
            ring(0, bottom)
            for q in turn:
                ring(bevel * (math.cos(q) - 1), top - bevel + bevel * math.sin(q))
            # Smaller copies of the outline carry the top across the curved surface.
            copies = 1
            while copies < 16:
                spokes = [heart + (last - heart) * k for k in np.linspace(1, 0, copies + 1)]
                if stray(np.concatenate(spokes[:-1]), np.concatenate(spokes[1:])) <= error:
                    break
                copies *= 2
            for k in range(1, copies):
                add(heart + (last - heart) * (1 - k / copies), owner, top)
            for height in (bottom, top):
                add(heart[None], np.zeros(len(base), dtype=int), height)
            loops.insert(0, loops.pop(-2))
        positions = np.concatenate(positions)
        faces = []
        for low, high in zip(loops, loops[1:]):
            for quad in zip(low, np.roll(low, -1), np.roll(high, -1), high):
                face = [int(v) for k, v in enumerate(quad) if v != quad[k - 1]]
                if len(set(face)) > 2:
                    faces.append(face)
        # The projection mirrors some axes, so turn the faces outward by the sign of the volume.
        shifted = positions - positions.mean(axis=0)
        volume = sum(np.dot(shifted[f[0]], np.cross(shifted[f[k]], shifted[f[k + 1]])) for f in faces for k in range(1, len(f) - 1))
        if volume < 0:
            faces = [f[::-1] for f in faces]
        return self.mesh(id, positions.tolist(), faces, material, auto_smooth_deg=auto_smooth_deg,
                         parent=parent, name=name, role=role)


# ---------------------------------------------------------------------------
# NodeHandle (Fluent Modifiers, Sockets, Bone Binding & Child Authoring)
# ---------------------------------------------------------------------------


class NodeHandle(_BuilderMixin):
    """Reference to an authored node supporting child builders and fluent modifiers."""

    def __init__(self, model: "Model", data: dict[str, Any]) -> None:
        self._model = model
        self._data = data
        self._default_parent = str(data["id"])

    @property
    def id(self) -> str:
        return str(self._data["id"])

    def _push_mod(self, mod: dict[str, Any]) -> "NodeHandle":
        self._data.setdefault("modifiers", []).append(mod)
        return self

    def mirror(self, axis: str = "x", weld: bool = True, weld_eps: float | None = None) -> "NodeHandle":
        eps = weld_eps if weld_eps is not None else (0.5 if self._model.units == "mm" else 0.0005)
        return self._push_mod({
            "kind": "mirror",
            "axis": str(axis),
            "weld": bool(weld),
            "weld_eps": float(eps),
        })

    def array_linear(self, count: int, offset: Vec3Like) -> "NodeHandle":
        return self._push_mod({
            "kind": "array_linear",
            "count": int(count),
            "offset": _vec3(offset),
        })

    def array_radial(
        self,
        count: int,
        axis: str = "y",
        radius: float = 0.0,
        angle_deg: float = 360.0,
        start_deg: float = 0.0,
    ) -> "NodeHandle":
        return self._push_mod({
            "kind": "array_radial",
            "count": int(count),
            "axis": str(axis),
            "radius": float(radius),
            "angle_deg": float(angle_deg),
            "start_deg": float(start_deg),
        })

    def subdiv(self, levels: int = 1) -> "NodeHandle":
        return self._push_mod({
            "kind": "subdiv",
            "levels": int(levels),
        })

    def solidify(self, thickness: float) -> "NodeHandle":
        return self._push_mod({
            "kind": "solidify",
            "thickness": float(thickness),
        })

    def taper(self, axis: str = "y", factor: float = 0.5) -> "NodeHandle":
        return self._push_mod({
            "kind": "taper",
            "axis": str(axis),
            "factor": float(factor),
        })

    def bend(self, axis: str = "y", bend_axis: str = "x", angle_deg: float = 45.0) -> "NodeHandle":
        return self._push_mod({
            "kind": "bend",
            "axis": str(axis),
            "bend_axis": str(bend_axis),
            "angle_deg": float(angle_deg),
        })

    def twist(self, axis: str = "y", angle_deg: float = 45.0) -> "NodeHandle":
        return self._push_mod({
            "kind": "twist",
            "axis": str(axis),
            "angle_deg": float(angle_deg),
        })

    def weighted_normals(self, auto_smooth_deg: float = 30.0) -> "NodeHandle":
        return self._push_mod({
            "kind": "weighted_normals",
            "auto_smooth_deg": float(auto_smooth_deg),
        })

    def reduce(self, ratio: float, max_edge: float = 0.0) -> "NodeHandle":
        """Keep about `ratio` of the triangles. Flat areas lose the most, and borders keep their outline.

        `max_edge` limits the length of new edges in model units. Set it on skinned parts so that joints
        keep enough vertices to bend.
        """
        if not 0 < ratio <= 1:
            raise ValueError("ratio is the share of triangles to keep, above 0 and up to 1")
        return self._push_mod({"kind": "reduce", "ratio": float(ratio), "max_edge": float(max_edge)})

    def vertices(self, *, bin_path: str | os.PathLike[str] | None = None) -> list[tuple[float, float, float]]:
        """Return world rest positions after the modifiers added so far, in `skin_explicit` row order."""
        flat = self._model._vertices([self.id], bin_path)[self.id]["positions"]
        return list(zip(flat[0::3], flat[1::3], flat[2::3]))

    def skin_field(
        self, bones: Sequence[str], fn: Callable[[Any], Any], *, smooth_iters: int = 0,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> "NodeHandle":
        """Weight every vertex with a numpy function. Call this after the modifiers.

        `fn` receives world rest positions with shape (N, 3) and returns weights with shape (N, len(bones)).
        Each of the `smooth_iters` passes mixes a vertex evenly with its neighbours along the surface, so
        parts that are close but not connected stay separate. The four largest weights per vertex are kept
        and normalized.
        """
        np = _numpy()
        mesh = self._model._vertices([self.id], bin_path)[self.id]
        points = np.array(mesh["positions"]).reshape(-1, 3)
        weights = np.asarray(fn(points), dtype=np.float64)
        if weights.shape != (len(points), len(bones)):
            raise ValueError(f"Weights for {self.id!r} need shape ({len(points)}, {len(bones)}), got {weights.shape}")
        if not np.all(np.isfinite(weights)) or np.any(weights < 0) or np.any(weights.sum(axis=1) <= 0):
            raise ValueError(f"Weights for {self.id!r} must be finite and not negative, with a positive sum per vertex")
        if smooth_iters > 0:
            weights = _smooth_rows(weights / weights.sum(axis=1, keepdims=True), points, mesh["triangles"], smooth_iters)
        if len(bones) < 4:
            weights = np.pad(weights, ((0, 0), (0, 4 - len(bones))))
        joints = np.argsort(-weights, axis=1, kind="stable")[:, :4]
        top = np.take_along_axis(weights, joints, axis=1)
        top /= top.sum(axis=1, keepdims=True)
        joints[top == 0] = 0
        return self.skin_explicit(bones, joints.tolist(), top.tolist())

    def socket(
        self,
        name: str,
        at: Vec3Like = (0.0, 0.0, 0.0),
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        scale: Vec3Like = (1.0, 1.0, 1.0),
    ) -> "NodeHandle":
        self._data.setdefault("sockets", []).append({
            "name": str(name),
            "pos": _vec3(at),
            "rot_deg": _vec3(rot_deg),
            "scale": _vec3(scale),
        })
        return self

    def _set_skin(self, mode: str, bones: Sequence[str] = (), **fields: Any) -> "NodeHandle":
        self._data.pop("bind_bone", None)
        self._data["skin"] = {"mode": mode, "bones": list(bones), **fields}
        return self

    def skin(
        self, bones: Sequence[str] = (), *, mode: str = "auto", blend: float = 0.25,
        smooth_iters: int = 4, regions: Sequence[dict[str, Any]] = (), max_influences: int = 4,
    ) -> "NodeHandle":
        if mode not in {"auto", "nearest"}:
            raise ValueError("Use auto or nearest here, or call skin_path, skin_transfer or skin_explicit")
        return self._set_skin(mode, bones, blend=blend, smooth_iters=smooth_iters,
                              regions=list(regions), max_influences=max_influences)

    def skin_nearest(self, bones: Sequence[str] = (), **options: Any) -> "NodeHandle":
        return self.skin(bones, mode="nearest", **options)

    def skin_explicit(
        self, bones: Sequence[str], joints: Sequence[Sequence[int]], weights: Sequence[Sequence[float]],
    ) -> "NodeHandle":
        """Supply one row per source vertex or per evaluated vertex in material part order."""
        if len(joints) != len(weights) or any(len(j) != 4 or len(w) != 4 for j, w in zip(joints, weights)):
            raise ValueError("Supply four joint indices and four weights per vertex")
        return self._set_skin("explicit", bones, explicit_joints=[list(row) for row in joints],
                              explicit_weights=[dict(zip("xyzw", map(float, row))) for row in weights])

    def skin_path(
        self, bones: Sequence[str], *, blend: float = 0.25, path_points: Sequence[Vec3Like] = (),
        anchors: Sequence[float] = (), rigid_start_len: float = 0, rigid_end_len: float = 0,
        hose_driver: dict[str, Any] | None = None,
    ) -> "NodeHandle":
        if anchors and len(anchors) != len(bones):
            raise ValueError("Supply one anchor per path bone")
        return self._set_skin("path", bones, blend=blend, path_points=[_vec3(p) for p in path_points],
                              anchors=list(anchors), rigid_start_len=rigid_start_len,
                              rigid_end_len=rigid_end_len, hose_driver=hose_driver)

    def skin_transfer(
        self, hosts: Sequence[str], *, max_dist: float = 0, normal_min_dot: float = -1,
        regions: Sequence[dict[str, Any]] = (),
    ) -> "NodeHandle":
        return self._set_skin("transfer", **{"from": list(hosts)}, max_transfer_dist=max_dist,
                              transfer_normal_min_dot=normal_min_dot, regions=list(regions))

    def bind(self, bone_id: str) -> "NodeHandle":
        self._data.pop("skin", None)
        self._data["bind_bone"] = bone_id
        return self


# ---------------------------------------------------------------------------
# Shape fields and painting (numpy)
# ---------------------------------------------------------------------------


def _numpy() -> Any:
    try:
        import numpy
    except ImportError as error:
        raise ImportError(
            "field, paint and skin_field need numpy. Run the script with: uv run --with numpy script.py"
        ) from error
    return numpy


def rgb(color: str) -> Any:
    """Convert "#RRGGBB" to an sRGB array with three values between 0 and 1."""
    text = color.lstrip("#")
    return _numpy().array([int(text[i:i + 2], 16) / 255 for i in (0, 2, 4)])


def smoothstep(low: Any, high: Any, x: Any) -> Any:
    """Return 0 at or below `low`, 1 at or above `high`, and a smooth ramp between them."""
    t = _numpy().clip((x - low) / (high - low), 0, 1)
    return t * t * (3 - 2 * t)


def value_noise(points: Any, size: float, seed: int = 0) -> Any:
    """Return smooth noise between 0 and 1. `size` is the width of one noise cell in model units."""
    np = _numpy()
    q = np.asarray(points, dtype=np.float64) / size
    cell = np.floor(q).astype(np.int64)
    f = q - cell
    f = f * f * (3 - 2 * f)
    out = np.zeros(len(q))
    for corner in range(8):
        d = np.array([corner & 1, corner >> 1 & 1, corner >> 2 & 1])
        c = (cell + d).astype(np.uint64)
        h = (c[:, 0] * np.uint64(0x9E3779B97F4A7C15)) ^ (c[:, 1] * np.uint64(0xC2B2AE3D27D4EB4F))
        h = (h ^ (c[:, 2] * np.uint64(0x165667B19E3779F9)) ^ np.uint64(seed * 7919 + 1)) * np.uint64(0xD6E8FEB86659FD93)
        h ^= h >> np.uint64(32)
        weight = np.prod(np.where(d == 1, f, 1 - f), axis=1)
        out += weight * ((h & np.uint64(0xFFFFFF)).astype(np.float64) / 0xFFFFFF)
    return out


def smooth_max(a: Any, b: Any, k: float) -> Any:
    """Overlap of two distances with a rounded join of width `k`. Use `smooth_max(a, -b, k)` for a rounded cut."""
    np = _numpy()
    if k <= 0:
        return np.maximum(a, b)
    h = np.clip(0.5 - 0.5 * (b - a) / k, 0, 1)
    return b * (1 - h) + a * h + k * h * (1 - h)


def smooth_min(a: Any, b: Any, k: float) -> Any:
    """Union of two distances with a rounded join of width `k`."""
    return -smooth_max(-a, -b, k)


def _outline_points(outline: dict[str, Any], spacing: float, error: float = 0.0) -> Any:
    """Points along a profile, counterclockwise and at most `spacing` apart, with every corner kept.

    Round parts use the segment count of the profile. With `error` they use as few segments as keep the polygon
    that close to the arc.
    """
    np = _numpy()
    kind = outline["kind"]

    def arc_segments(radius: float, given: float) -> int:
        """Segments for a quarter turn."""
        if error <= 0 or radius <= 0:
            return max(1, math.ceil(given))
        return max(2, math.ceil(math.pi / 4 / math.acos(max(0.0, 1 - error / radius))))

    if kind == "polygon":
        corners = np.array([(p["x"], p["y"]) for p in outline["points"]], dtype=np.float64)
        area = np.sum(corners[:, 0] * np.roll(corners[:, 1], -1) - corners[:, 1] * np.roll(corners[:, 0], -1))
        corners = corners[::-1] if area < 0 else corners
    elif kind in ("circle", "ellipse", "ngon"):
        rx, ry = (outline["rx"], outline["ry"]) if kind == "ellipse" else (outline["radius"], outline["radius"])
        n = outline["sides"] if kind == "ngon" else max(
            4 * arc_segments(max(rx, ry), outline["segs"] / 4), math.ceil(2 * math.pi * max(rx, ry) / spacing))
        t = np.arange(n) * 2 * np.pi / n
        corners = np.stack([rx * np.cos(t), ry * np.sin(t)], axis=1)
    elif kind in ("rrect", "stadium"):
        w, h = outline["w"] / 2, outline["h"] / 2
        r = min(w, h) * 0.998 if kind == "stadium" else min(outline["radius"], w, h)
        n = max(arc_segments(r, outline.get("corner_segs", outline.get("segs", 16) // 4)), math.ceil(r * math.pi / 2 / spacing))
        t = np.linspace(0, np.pi / 2, n + 1) if r > 0 else np.zeros(1)
        corners = np.concatenate([
            np.stack([sx * (w - r) + r * np.cos(t + turn), sy * (h - r) + r * np.sin(t + turn)], axis=1)
            for sx, sy, turn in ((1, 1, 0), (-1, 1, np.pi / 2), (-1, -1, np.pi), (1, -1, 3 * np.pi / 2))])
    else:
        raise ValueError(f"Unknown outline {kind!r}")
    keep = np.linalg.norm(corners - np.roll(corners, 1, axis=0), axis=1) > 1e-9 * np.abs(corners).max()
    corners = corners[keep]
    rows = []
    for a, b in zip(corners, np.roll(corners, -1, axis=0)):
        n = max(1, math.ceil(float(np.linalg.norm(b - a)) / spacing))
        rows.append(a + (b - a) * (np.arange(n) / n)[:, None])
    return np.concatenate(rows)


def _outline_heart(points: Any, name: str) -> Any:
    """The point inside an outline that keeps the largest distance to the line through every edge."""
    np = _numpy()
    edge = np.roll(points, -1, axis=0) - points
    keep = np.linalg.norm(edge, axis=1) > 1e-9 * np.abs(points).max()
    start, edge = points[keep], edge[keep]
    normal = np.stack([-edge[:, 1], edge[:, 0]], axis=1) / np.linalg.norm(edge, axis=1, keepdims=True)
    low, high = points.min(axis=0), points.max(axis=0)
    best = (low + high) / 2
    for _ in range(4):
        spots = np.stack(np.meshgrid(*np.linspace(low, high, 25).T, indexing="ij"), axis=-1).reshape(-1, 2)
        spots = np.concatenate([best[None], spots])
        room = np.min(spots @ normal.T - np.sum(start * normal, axis=1), axis=1)
        best, reach = spots[np.argmax(room)], (high - low) / 12
        low, high = best - reach, best + reach
    if room.max() <= 0:
        raise ValueError(f"No point inside the outline of plate {name!r} sees every edge. Split the outline into "
                         "simpler plates, or cut the shape from a `field` with `outline_distance`")
    return best


def _offset_outline(points: Any, amount: float) -> tuple[Any, Any]:
    """Move a counterclockwise outline outward by `amount`, or inward when it is negative.

    Return the remaining corners and the corner that each input point became. Edges that shrink to nothing on the
    way are merged, so the outline never crosses itself at a sharp or a round corner.
    """
    np = _numpy()
    corners, owner, left = points.copy(), np.arange(len(points)), abs(float(amount))
    outward = 1.0 if amount > 0 else -1.0
    while left > 0 and len(corners) > 2:
        edge = np.roll(corners, -1, axis=0) - corners
        length = np.maximum(np.linalg.norm(edge, axis=1, keepdims=True), 1e-300)
        normal = np.stack([edge[:, 1], -edge[:, 0]], axis=1) / length
        move = np.roll(normal, 1, axis=0) + normal
        # An outward corner sharper than about 40 degrees is blunted. An inward one needs its full travel.
        before = np.roll(normal, 1, axis=0)
        grows = ((before[:, 0] * normal[:, 1] - before[:, 1] * normal[:, 0]) >= 0) == (amount > 0)
        reach = np.sum(move * normal, axis=1)
        move *= (outward / np.maximum(reach, np.where(grows, 0.25, 1e-6)))[:, None]
        shrink = np.sum((move - np.roll(move, -1, axis=0)) * edge, axis=1) / length[:, 0] ** 2
        step = min(left, 1 / max(float(shrink.max()), 1e-300))
        corners = corners + move * step
        left -= step
        gone = shrink * step > 0.9999
        if not gone.any() or gone.all():
            break
        # Each vanished edge joins its end to its start.
        number = np.cumsum(~np.roll(gone, 1)) - 1
        number[number < 0] = number.max()
        corners, owner = corners[~np.roll(gone, 1)], number[owner]
    return corners, owner


def outline_distance(outline: dict[str, Any], u: Any, v: Any) -> Any:
    """Distance to a 2D profile such as `rrect(...)`, negative inside. `u` and `v` are arrays of one shape.

    Use it to cut a recess in a `field`, or to paint a mark with that outline.
    """
    np = _numpy()
    u, v = np.broadcast_arrays(np.asarray(u, dtype=np.float64), np.asarray(v, dtype=np.float64))
    if outline["kind"] == "circle":
        return np.hypot(u, v) - outline["radius"]
    if outline["kind"] in ("rrect", "stadium"):
        w, h = outline["w"] / 2, outline["h"] / 2
        r = min(w, h) if outline["kind"] == "stadium" else min(outline["radius"], w, h)
        a, b = np.abs(u) - w + r, np.abs(v) - h + r
        return np.hypot(np.maximum(a, 0), np.maximum(b, 0)) + np.minimum(np.maximum(a, b), 0) - r
    points = _outline_points(outline, math.inf)
    best = np.full(u.shape, np.inf)
    inside = np.zeros(u.shape, dtype=bool)
    for (ax, ay), (bx, by) in zip(points, np.roll(points, -1, axis=0)):
        dx, dy = bx - ax, by - ay
        t = np.clip(((u - ax) * dx + (v - ay) * dy) / max(dx * dx + dy * dy, 1e-30), 0, 1)
        best = np.minimum(best, np.hypot(u - ax - t * dx, v - ay - t * dy))
        if ay != by:
            inside ^= ((ay > v) != (by > v)) & (u < ax + (v - ay) / dy * dx)
    return np.where(inside, -best, best)


def _smooth_rows(rows: Any, points: Any, triangles: Sequence[int], passes: int) -> Any:
    """Average each row with its neighbours in the mesh. Vertices at the same place count as one."""
    np = _numpy()
    size = max(float(np.ptp(points, axis=0).max()), 1e-12)
    _, first, place = np.unique(np.round(points / size * 1e6), axis=0, return_index=True, return_inverse=True)
    place = place.ravel()
    tris = place[np.asarray(triangles, dtype=np.int64)].reshape(-1, 3)
    edges = np.sort(np.concatenate([tris[:, [0, 1]], tris[:, [1, 2]], tris[:, [2, 0]]]), axis=1)
    edges = np.unique(edges[edges[:, 0] != edges[:, 1]], axis=0)
    ends, others = np.concatenate([edges, edges[:, ::-1]]).T
    degree = np.bincount(ends, minlength=len(first))
    values = rows[first]
    for _ in range(passes):
        total = np.stack([np.bincount(ends, column[others], len(first)) for column in values.T], axis=1)
        values = np.where(degree[:, None] > 0, 0.5 * values + 0.5 * total / np.maximum(degree, 1)[:, None], values)
    return values[place]


def _threads() -> int:
    return min(8, os.cpu_count() or 1)


@functools.lru_cache(maxsize=None)
def _cell_sheets() -> tuple[Any, Any, Any]:
    """Tell which cell edges belong to one surface sheet, for each of the 256 corner sign patterns.

    Corner i sits at (i & 1, i >> 1 & 1, i >> 2 & 1). Edge `axis * 4 + du + 2 * dv` runs along `axis` from the
    corner offset by du and dv on the next two axes. The first array has shape (2, 256, 12) and holds the
    sheet of each edge. The second has shape (2, 256) and holds the sheet count. The third holds the face,
    `axis * 2 + side`, through which one sheet passes twice, or -1. Two cells that meet at such a face would
    share an edge among four quads. They use row 1, which joins the inside corners across the face.
    """
    np = _numpy()
    sheets = np.zeros((2, 256, 12), dtype=np.int64)
    counts = np.zeros((2, 256), dtype=np.int64)
    doubled = np.full(256, -1, dtype=np.int64)
    ring = ((0, 0), (1, 0), (1, 1), (0, 1))

    def edge(a: int, b: int) -> int:
        axis, low = (a ^ b).bit_length() - 1, a & b
        return axis * 4 + (low >> (axis + 1) % 3 & 1) + 2 * (low >> (axis + 2) % 3 & 1)

    for case in range(256):
        for joined in range(2):
            root = list(range(12))
            split_faces = []
            for axis in range(3):
                for side in range(2):
                    face = [side << axis | u << (axis + 1) % 3 | v << (axis + 2) % 3 for u, v in ring]
                    inside = [case >> c & 1 for c in face]
                    cut = [edge(face[k], face[(k + 1) % 4]) for k in range(4) if inside[k] != inside[(k + 1) % 4]]
                    links = [cut] if len(cut) == 2 else []
                    if len(cut) == 4:
                        split_faces.append((axis * 2 + side, cut))
                        links = [(edge(face[k], face[k - 1]), edge(face[k], face[(k + 1) % 4]))
                                 for k in range(4) if inside[k] != joined]
                    for a, b in links:
                        root = [root[b] if r == root[a] else r for r in root]
            used = [e for e in range(12)
                    if (case >> (low := sum((e % 4 >> i & 1) << (e // 4 + 1 + i) % 3 for i in range(2))) & 1)
                    != (case >> (low | 1 << e // 4) & 1)]
            names = sorted({root[e] for e in used})
            for e in used:
                sheets[joined, case, e] = names.index(root[e])
            counts[joined, case] = len(names)
            if not joined:
                for face_id, cut in split_faces:
                    if len({root[e] for e in cut}) == 1:
                        doubled[case] = face_id
    return sheets, counts, doubled


def _mesh_field(fn: Callable[[Any], Any], lo: Vec3Like, hi: Vec3Like, voxel: float, name: str,
                detail: int) -> tuple[Any, Any, Any]:
    """Mesh the zero level of `fn` by dual contouring. Return vertices, outward quads and outward triangles.

    Every edge belongs to exactly two faces. A cell that holds several surface sheets gets one vertex per sheet.
    """
    np = _numpy()
    low, high = np.asarray(lo, dtype=np.float64), np.asarray(hi, dtype=np.float64)
    if voxel <= 0 or np.any(high <= low):
        raise ValueError(f"Field {name!r} needs a positive voxel and lo below hi on every axis")
    shape = np.ceil((high - low) / voxel).astype(int) + 1
    if np.prod(shape.astype(float)) > 60e6:
        raise ValueError(f"Field {name!r} needs {np.prod(shape.astype(float)) / 1e6:.0f} million samples. "
                         "Raise voxel or split the box. The limit is 60 million.")

    def evaluate(points: Any) -> Any:
        values = np.asarray(fn(points), dtype=np.float64)
        if values.shape != (len(points),):
            raise ValueError(f"Field {name!r} must return one number per point, shape ({len(points)},). "
                             f"It returned shape {values.shape}")
        if not np.all(np.isfinite(values)):
            raise ValueError(f"Field {name!r} returned a value that is not finite")
        return values

    with concurrent.futures.ThreadPoolExecutor(_threads()) as pool:
        def sample(points: Any) -> Any:
            blocks = [points[at:at + (1 << 16)] for at in range(0, len(points), 1 << 16)]
            return np.concatenate(list(pool.map(evaluate, blocks))) if blocks else np.zeros(0)

        # Sample the corners of blocks of 8 voxels first. A block is skipped when its corners lie further
        # from the surface than the block can reach, given the steepest change between nearby corners.
        size = 8
        blocks = np.maximum(1, np.ceil((shape - 1) / size).astype(int))
        ticks = [np.minimum(np.arange(n + 1) * size, s - 1) for n, s in zip(blocks, shape)]
        coarse = sample(low + np.stack(np.meshgrid(*ticks, indexing="ij"), axis=-1).reshape(-1, 3) * voxel)
        coarse = coarse.reshape(blocks + 1)
        steep = np.zeros_like(coarse)
        for axis in range(3):
            along = np.moveaxis(steep, axis, 0)
            gap = (np.diff(ticks[axis]) * voxel)[:, None, None]
            change = np.abs(np.diff(np.moveaxis(coarse, axis, 0), axis=0)) / gap
            along[:-1] = np.maximum(along[:-1], change)
            along[1:] = np.maximum(along[1:], change)
        # Neighbouring corners count as well, so a block next to a steep area is sampled.
        for axis in range(3):
            along = np.moveaxis(steep, axis, 0)
            wide = along.copy()
            wide[:-1] = np.maximum(wide[:-1], along[1:])
            wide[1:] = np.maximum(wide[1:], along[:-1])
            along[...] = wide

        def corners(array: Any) -> Any:
            return np.stack([array[x:x + blocks[0], y:y + blocks[1], z:z + blocks[2]]
                             for x in (0, 1) for y in (0, 1) for z in (0, 1)])

        around = corners(coarse)
        reach = np.maximum(1, 1.2 * corners(steep).max(axis=0)) * voxel * size * math.sqrt(3) / 2
        wanted = ~(np.all(around > reach, axis=0) | np.all(around < -reach, axis=0))
        fill = np.where(around[0] < 0, -reach, reach)
        owner = [np.minimum(np.arange(s) // size, n - 1) for s, n in zip(shape, blocks)]
        # A layer of outside samples closes the mesh at the box.
        grid = np.full(shape + 2, float(voxel))
        core = grid[1:-1, 1:-1, 1:-1]
        core[...] = fill[np.ix_(*owner)]
        done = np.zeros_like(wanted)
        while wanted.any():
            chosen = np.flatnonzero(wanted[np.ix_(*owner)])
            for at in range(0, len(chosen), 1 << 22):
                index = np.unravel_index(chosen[at:at + (1 << 22)], tuple(shape))
                core[index] = sample(low + np.stack(index, axis=1) * voxel)
            done |= wanted
            wanted = np.zeros_like(done)
            inside = core < 0
            # A surface that runs into a skipped block means the skip was wrong there.
            for axis in range(3):
                first = np.take(inside, range(0, shape[axis] - 1), axis=axis)
                cut = np.argwhere(first != np.take(inside, range(1, shape[axis]), axis=axis))
                for step in (0, 1):
                    cut[:, axis] += step
                    wanted[tuple(owner[a][cut[:, a]] for a in range(3))] = True
            wanted &= ~done
        inside = grid < 0
        if not inside.any():
            raise ValueError(f"Field {name!r} is positive everywhere in the box. Negative values are inside the shape.")
        touches = any(side.any() for side in (inside[1], inside[-2], inside[:, 1], inside[:, -2], inside[:, :, 1], inside[:, :, -2]))
        if touches:
            warnings.warn(f"Field {name!r} reaches the edge of its box and is cut flat there. Enlarge lo and hi.", stacklevel=3)

        return _contour(sample, grid, low, voxel, 1 if touches else detail)


def _contour(sample: Callable[[Any], Any], grid: Any, low: Any, voxel: float, detail: int) -> tuple[Any, Any]:
    """Dual contouring over grid cells. Cells near a bend are split into `detail` cells per side.

    A split cell and a whole cell share the crossings on their common face, so the mesh has no cracks. Whole
    cells that cannot follow such a crossing are split as well.
    """
    np = _numpy()
    inside = grid < 0
    cells = tuple(n - 1 for n in grid.shape)
    sheets, counts, doubled = _cell_sheets()
    legs = np.array([(1, -1, -1), (-1, -1, 1), (-1, 1, -1), (1, 1, 1)], dtype=np.float64)
    ring = ((1, 1), (0, 1), (0, 0), (1, 0))
    corner = [(i & 1, i >> 1 & 1, i >> 2 & 1) for i in range(8)]
    fine_shape = tuple(n * detail + 1 for n in cells)

    def unit(rows: Any) -> Any:
        return rows / np.maximum(np.linalg.norm(rows, axis=1, keepdims=True), 1e-12)

    def crossings(start: Any, axis: Any, size: Any, va: Any, vb: Any) -> tuple[Any, Any]:
        """Find where the surface crosses edges, and its slope there."""
        t = va / (va - vb)
        row = np.arange(len(start))
        # One correction for formulas that do not grow linearly along the edge.
        point = start.copy()
        point[row, axis] += t * size
        vt = sample(point)
        before = (vt < 0) == (va < 0)
        t = np.where(before, t + (1 - t) * vt / np.where(before & (vt != vb), vt - vb, 1),
                     t * va / np.where(before | (va == vt), 1, va - vt))
        point[row, axis] = start[row, axis] + np.clip(t, 0, 1) * size
        h = np.broadcast_to(np.asarray(size) * 0.02, len(start))[:, None]
        return point, sum(leg * sample(point + leg * h)[:, None] for leg in legs) / (4 * h)

    case = np.zeros(cells, dtype=np.uint8)
    for i, (x, y, z) in enumerate(corner):
        case |= inside[x:x + cells[0], y:y + cells[1], z:z + cells[2]].astype(np.uint8) << i
    edges, edge_axis = [], []
    for axis in range(3):
        first = np.take(inside, range(0, grid.shape[axis] - 1), axis=axis)
        found = np.argwhere(first != np.take(inside, range(1, grid.shape[axis]), axis=axis))
        edges.append(found)
        edge_axis.append(np.full(len(found), axis))
    edges, edge_axis = np.concatenate(edges), np.concatenate(edge_axis)
    ends = edges.copy()
    ends[np.arange(len(edges)), edge_axis] += 1
    va, vb = grid[tuple(edges.T)], grid[tuple(ends.T)]
    points, slopes = crossings(low + (edges - 1) * voxel, edge_axis, voxel, va, vb)

    def around(base: Any, axis: Any) -> Any:
        """The four cells that share each edge, in turning order. Shape (N, 4, 3)."""
        out = np.repeat(base[:, None], 4, axis=1)
        row = np.arange(len(base))
        for k, (du, dv) in enumerate(ring):
            out[row, k, (axis + 1) % 3] -= du
            out[row, k, (axis + 2) % 3] -= dv
        return out

    def bends(cell: Any, slope: Any) -> Any:
        """Mark cells with two surface sheets, or where the surface turns by more than 20 degrees from its mean."""
        flat, turn = np.ravel_multi_index(tuple(cell.T), cells), unit(slope)
        mean = unit(np.stack([np.bincount(flat, turn[:, k], case.size) for k in range(3)], axis=1))
        out = counts[0, case] > 1
        out.ravel()[flat[np.sum(turn * mean[flat], axis=1) < math.cos(math.radians(20))]] = True
        return out

    def widen(marked: Any) -> Any:
        """Marked cells with all their neighbors."""
        near = np.zeros(np.array(cells) + 2, dtype=bool)
        for step in np.ndindex(3, 3, 3):
            near[tuple((np.argwhere(marked) + step).T)] = True
        return near[1:-1, 1:-1, 1:-1]

    def overlooked() -> Any:
        """Mark cells that hold a groove or a rib which passes between the grid points.

        Halfway between the grid points the function should follow the values around it. The search starts at the
        surface and follows each find along its length.
        """
        halves = tuple(2 * n + 1 for n in cells)
        margin = 0.1 * voxel * float(np.median(np.linalg.norm(slopes, axis=1)))
        steps = np.array([step for step in np.ndindex(3, 3, 3) if 1 in step])
        out, seen = np.zeros(cells, dtype=bool), np.zeros(cells, dtype=bool)
        front = (case > 0) & (case < 255)
        while front.any():
            seen |= front
            at = np.argwhere(front)
            keys, where = np.unique(np.ravel_multi_index(tuple((at[:, None] * 2 + steps).reshape(-1, 3).T), halves),
                                    return_inverse=True)
            index = np.stack(np.unravel_index(keys, halves), axis=1)
            low_end, high_end = index // 2, (index + 1) // 2
            expected = sum(grid[tuple(np.where(pick, high_end, low_end).T)] for pick in np.array(corner, dtype=bool)) / 8
            value = sample(low + (index / 2 - 1) * voxel)
            wrong = ((value < 0) != (expected < 0)) & (np.abs(value - expected) > margin)
            found = at[wrong[where.ravel()].reshape(len(at), -1).any(axis=1)]
            fresh = np.zeros(cells, dtype=bool)
            fresh[tuple(found.T)] = True
            out |= fresh
            front = widen(fresh) & ~seen
        return out

    beside = around(edges, edge_axis)
    split = np.zeros(cells, dtype=bool)
    if detail > 1:
        missed = overlooked()
        bent = bends(beside.reshape(-1, 3), np.repeat(slopes, 4, axis=0))
        split = widen(bent | missed) & (case > 0) & (case < 255) | missed

    known_keys, known_values = np.zeros(0, dtype=np.int64), np.zeros(0)
    lattice = np.stack(np.meshgrid(*[np.arange(detail + 1)] * 3, indexing="ij"), axis=-1).reshape(-1, 3)
    trimmed = detail == 1
    while True:
        # Sample the corners of the small cells, and list their edges that the surface crosses.
        parts = np.argwhere(split)
        slot = np.full(cells, -1, dtype=np.int64)
        slot[tuple(parts.T)] = np.arange(len(parts))
        corners = (parts[:, None] * detail + lattice).reshape(-1, 3)
        keys, where = np.unique(np.ravel_multi_index(tuple(corners.T), fine_shape), return_inverse=True)
        missing = np.setdiff1d(keys, known_keys, assume_unique=True)
        index = np.stack(np.unravel_index(missing, fine_shape), axis=1)
        fresh = sample(low + (index / detail - 1) * voxel)
        shared = np.all(index % detail == 0, axis=1)
        fresh[shared] = grid[tuple((index[shared] // detail).T)]
        order = np.argsort(np.concatenate([known_keys, missing]), kind="stable")
        known_keys = np.concatenate([known_keys, missing])[order]
        known_values = np.concatenate([known_values, fresh])[order]
        values = known_values[np.searchsorted(known_keys, keys)][where.ravel()].reshape(len(parts), *[detail + 1] * 3)
        low_side = values < 0
        small = np.zeros((len(parts), detail, detail, detail), dtype=np.uint8)
        for i, (x, y, z) in enumerate(corner):
            small |= low_side[:, x:x + detail, y:y + detail, z:z + detail].astype(np.uint8) << i
        found, found_axis, found_a, found_b = [], [], [], []
        for axis in range(3):
            first = np.take(values, range(detail), axis=axis + 1)
            second = np.take(values, range(1, detail + 1), axis=axis + 1)
            at = np.argwhere((first < 0) != (second < 0))
            found.append(parts[at[:, 0]] * detail + at[:, 1:])
            found_axis.append(np.full(len(at), axis))
            found_a.append(first[tuple(at.T)])
            found_b.append(second[tuple(at.T)])
        small_edges, small_axis = np.concatenate(found), np.concatenate(found_axis)
        _, once = np.unique(np.ravel_multi_index(tuple(small_edges.T), fine_shape) * 3 + small_axis, return_index=True)
        small_edges, small_axis = small_edges[once], small_axis[once]
        small_a, small_b = np.concatenate(found_a)[once], np.concatenate(found_b)[once]
        small_beside = around(small_edges, small_axis)
        owner = small_beside // detail
        owner_split = split[tuple(owner.reshape(-1, 3).T)].reshape(-1, 4)
        small_points, small_slopes = crossings(low + (small_edges / detail - 1) * voxel, small_axis, voxel / detail,
                                               small_a, small_b)
        if not trimmed:
            # Keep the splits that found a bend, and undo the others.
            trimmed = True
            split = split & bends(owner[owner_split], np.repeat(small_slopes[:, None], 4, axis=1)[owner_split])
            continue

        more = np.zeros(cells, dtype=bool)
        # A whole cell must have one surface sheet wherever a small edge next to it crosses the surface.
        whole = owner[~owner_split]
        more[tuple(whole.T)] = counts[0, case[tuple(whole.T)]] != 1
        # Number the vertices: first the whole cells, then the small ones.
        active = np.argwhere((case > 0) & (case < 255) & ~split)
        tiny = np.argwhere((small > 0) & (small < 255))
        tiny_at = parts[tiny[:, 0]] * detail + tiny[:, 1:]
        lookup = np.full(cells, -1, dtype=np.int64)
        lookup[tuple(active.T)] = np.arange(len(active))
        tiny_lookup = np.full(small.shape, -1, dtype=np.int64)
        tiny_lookup[tuple(tiny.T)] = np.arange(len(tiny))

        def tiny_index(at: Any) -> Any:
            """Rows of small cells given by position, or -1 where the cell is whole."""
            home = slot[tuple((at // detail).T)]
            return np.where(home < 0, -1, tiny_lookup[(np.maximum(home, 0), *(at % detail).T)])

        pattern, tiny_pattern = case[tuple(active.T)], small[tuple(tiny.T)]
        joined, tiny_joined = np.zeros(len(active), dtype=np.int64), np.zeros(len(tiny), dtype=np.int64)
        for at, mine, flags, find in ((active, pattern, joined, lambda p: lookup[tuple(p.T)]),
                                      (tiny_at, tiny_pattern, tiny_joined, tiny_index)):
            face = doubled[mine]
            suspects = np.flatnonzero(face >= 0)
            other = at[suspects].copy()
            other[np.arange(len(suspects)), face[suspects] // 2] += face[suspects] % 2 * 2 - 1
            row = find(other)
            flags[suspects] = (row >= 0) & (face[row] == face[suspects] ^ 1)
            if at is tiny_at:
                more[tuple((other[row < 0] // detail).T)] = True
        more &= ~split
        if more.any():
            split |= more
            continue

        number = np.concatenate([counts[joined, pattern], counts[tiny_joined, tiny_pattern]])
        base = np.cumsum(number) - number
        home = np.repeat(np.arange(len(number)), number)
        origin = np.concatenate([low + (active - 1) * voxel, low + (tiny_at / detail - 1) * voxel])[home]
        side = np.concatenate([np.full(len(active), voxel), np.full(len(tiny), voxel / detail)])[home][:, None]
        turned = np.concatenate([joined, tiny_joined])
        patterns = np.concatenate([pattern, tiny_pattern])
        edge_code = np.array([du + 2 * dv for du, dv in ring])

        def corner_vertices(rows: Any, axis: Any) -> Any:
            return base[rows] + sheets[turned[rows], patterns[rows], axis[:, None] * 4 + edge_code]

        plain = ~split[tuple(beside.reshape(-1, 3).T)].reshape(-1, 4).any(axis=1)
        big = corner_vertices(lookup[tuple(beside[plain].reshape(-1, 3).T)].reshape(-1, 4), edge_axis[plain])
        rows = np.where(owner_split, tiny_index(small_beside.reshape(-1, 3)).reshape(-1, 4) + len(active),
                        lookup[tuple(owner.reshape(-1, 3).T)].reshape(-1, 4))
        fine = np.where(owner_split, corner_vertices(rows, small_axis), base[rows])
        faces = np.concatenate([big, fine])
        backwards = np.concatenate([va[plain], small_a]) >= 0
        faces[backwards] = faces[backwards][:, ::-1]
        point, slope_at = np.concatenate([points[plain], small_points]), np.concatenate([slopes[plain], small_slopes])
        # Two small cells beside one whole cell share its vertex, which leaves a triangle.
        again = faces == np.roll(faces, 1, axis=1)
        cut = again.any(axis=1)
        quads, triangles = faces[~cut], faces[cut][~again[cut]].reshape(-1, 3)
        if detail == 1:
            break
        torn = _torn_vertices(quads, triangles, len(home))
        torn = torn[home[torn] < len(active)]
        if not len(torn):
            break
        split[tuple(active[home[torn]].T)] = True

    target, point, slope_at = faces.T.ravel(), np.tile(point, (4, 1)), np.tile(slope_at, (4, 1))

    def total(values: Any) -> Any:
        return np.stack([np.bincount(target, column, len(home)) for column in values.reshape(len(target), -1).T],
                        axis=1).reshape(len(home), *values.shape[1:])

    normal = unit(slope_at)
    number_of = np.bincount(target, minlength=len(home))
    center = total(point - origin[target]) / number_of[:, None]
    # Each vertex minimizes its distance to the tangent planes, which puts it on edges and corners.
    offset = np.sum(normal * (point - origin[target] - center[target]), axis=1, keepdims=True)
    strength, axes = np.linalg.eigh(total(normal[:, :, None] * normal[:, None, :]))
    inverse = np.where(strength > 0.1 * strength[:, 2:3], 1 / np.maximum(strength, 1e-12), 0)
    shift = np.einsum("nij,nj,nkj,nk->ni", axes, inverse, axes, total(normal * offset))
    # Sheets in one cell stay near their own crossings, so that they never touch.
    single = number[home] == 1
    length = np.linalg.norm(shift, axis=1, keepdims=True)
    shift = np.where(single[:, None], shift, shift * np.minimum(1, side * 0.1 / np.maximum(length, 1e-12)))
    vertices = origin + np.clip(center + shift, -side * 0.05, side * 1.05)
    # On smooth areas a Newton step puts the vertex on the function itself.
    place = np.concatenate([active, tiny_at // detail])[home]
    smooth = single & np.all((place > 0) & (place < np.array(cells) - 1), axis=1)
    smooth &= np.linalg.norm(total(normal), axis=1) > 0.95 * number_of
    mean = total(slope_at)[smooth] / number_of[smooth, None]
    step_back = sample(vertices[smooth])[:, None] * mean / np.maximum(np.sum(mean ** 2, axis=1, keepdims=True), 1e-6)
    vertices[smooth] -= np.clip(step_back, -side[smooth] * 0.25, side[smooth] * 0.25)
    return vertices, quads, triangles


def _torn_vertices(quads: Any, triangles: Any, count: int) -> Any:
    """List vertices whose faces do not form one closed fan."""
    np = _numpy()
    before = np.concatenate([np.roll(f, 1, axis=1).ravel() for f in (quads, triangles)])
    here = np.concatenate([f.ravel() for f in (quads, triangles)])
    after = np.concatenate([np.roll(f, -1, axis=1).ravel() for f in (quads, triangles)])
    # In a closed fan the edges that enter a vertex are the edges that leave it, each once.
    out, order = np.unique(here * count + after, return_index=True)
    into, back = np.unique(here * count + before, return_index=True)
    if len(out) != len(here) or len(into) != len(here) or np.any(out != into):
        both = np.concatenate([np.setxor1d(out, into), *[k[1:][k[1:] == k[:-1]] for k in
                               (np.sort(here * count + after), np.sort(here * count + before))]])
        return np.unique(np.concatenate([both // count, both % count]))
    # Walk from face to face around each vertex until every fan carries one label.
    following = back[np.searchsorted(into, here * count + after)]
    label, hop = np.arange(len(here)), following
    while np.any(label != label[following]):
        label, hop = np.minimum(label, label[hop]), hop[hop]
    return np.flatnonzero(np.bincount(here[label == np.arange(len(here))], minlength=count) > 1)


class PaintPoints:
    """Surface points for a paint function. All arrays have one row per picture point."""

    def __init__(self, material: str, nodes: list[str], node: Any, pos: Any, normal: Any, shade: Any,
                 corners: Any, weights: Any, sources: Any, source_counts: list[int]) -> None:
        self.material = material
        self.nodes = nodes
        #: World rest position in model units, shape (N, 3).
        self.pos = pos
        #: Unit surface direction, shape (N, 3).
        self.normal = normal
        #: Share of the sky hidden by nearby surfaces, 0 to 1, shape (N,).
        self.shade = shade
        self._node = node
        self._corners = corners
        self._weights = weights
        self._sources = sources
        self._source_counts = source_counts

    def __len__(self) -> int:
        return len(self.pos)

    def on(self, *nodes: Any) -> Any:
        """Return a mask of the points that lie on the given nodes."""
        np = _numpy()
        ids = [str(getattr(n, "id", n)) for n in nodes]
        for name in ids:
            if name not in self.nodes:
                raise KeyError(f"No visible mesh of {name!r} uses the painted material {self.material!r}. "
                               f"It covers {', '.join(self.nodes)}")
        return np.array([n in ids for n in self.nodes])[self._node]

    def interpolate(self, node: Any, values: Any, outside: float = 0.0) -> Any:
        """Spread one value or row per vertex of `node` over its points. Other points get `outside`.

        The rows follow `node.vertices()`, which is the input order for a mesh without modifiers.
        """
        np = _numpy()
        name = str(getattr(node, "id", node))
        mask = self.on(name)
        data = np.asarray(values, dtype=np.float64)
        expected = self._source_counts[self.nodes.index(name)]
        if len(data) != expected:
            raise ValueError(f"{name!r} has {expected} vertices, but {len(data)} values were supplied")
        out = np.full((len(self), *data.shape[1:]), float(outside))
        rows = data[self._sources[self._corners[mask]]]
        out[mask] = np.einsum("ij,ij...->i...", self._weights[mask], rows)
        return out


#: Points per paint call when a picture is painted on several threads.
_PAINT_BLOCK = 1 << 17


def _paint_colors(entry: dict[str, Any], table: list[Any], painter: dict[str, Any], pool: Any) -> Any:
    """Run a paint function over the points of one picture and darken the result by the baked shadow."""
    np = _numpy()
    tris, b, c, shade, faces, positions, normals, owners, sources = table
    n = len(tris)

    def paint(rows: Any) -> tuple[Any, Any]:
        corners = faces[tris[rows]]
        wb, wc = b[rows].astype(np.float64), c[rows].astype(np.float64)
        weights = np.stack([1 - wb - wc, wb, wc], axis=1)
        normal = np.einsum("ij,ijk->ik", weights, normals[corners])
        normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-9)
        s = PaintPoints(entry["material"], entry["nodes"], owners[corners[:, 0]],
                        np.einsum("ij,ijk->ik", weights, positions[corners]), normal,
                        shade[rows].astype(np.float64), corners, weights, sources, entry["node_vertices"])
        color = np.asarray(painter["fn"](s), dtype=np.float64)
        if color.shape != (len(s), 3) or not np.all(np.isfinite(color)):
            raise ValueError(f"The paint function for {entry['material']!r} must return finite colours "
                             f"with shape ({len(s)}, 3). It returned shape {color.shape}")
        color = np.clip(color, 0, 1)
        return color, color * (1 - painter["shadow"] * s.shade)[:, None]

    if n > _PAINT_BLOCK:
        # Colour a spread sample first. When the blocks agree with it, each point is independent of the others.
        # A function that measures all of its points, or draws random numbers, gets them in one call below.
        picks = np.linspace(0, n - 1, 4096).astype(np.int64)
        try:
            probe = paint(picks)[0]
            blocks = list(pool.map(paint, [slice(at, at + _PAINT_BLOCK) for at in range(0, n, _PAINT_BLOCK)]))
            if np.abs(np.concatenate([plain for plain, _ in blocks])[picks] - probe).max() < 1e-6:
                return np.concatenate([dark for _, dark in blocks])
        except Exception:  # The call below repeats a real error with every point.
            pass
    return paint(slice(0, n))[1]


def _encode_png(pixels: Any) -> bytes:
    np = _numpy()
    height, width, _ = pixels.shape
    # Each row stores the difference from the row above, which compresses smooth pictures well.
    delta = pixels.copy()
    delta[1:] = pixels[1:] - pixels[:-1]
    rows = np.concatenate([np.full((height, 1), 2, dtype=np.uint8), delta.reshape(height, -1)], axis=1)

    def chunk(kind: bytes, data: bytes) -> bytes:
        return len(data).to_bytes(4, "big") + kind + data + zlib.crc32(kind + data).to_bytes(4, "big")

    header = width.to_bytes(4, "big") + height.to_bytes(4, "big") + bytes([8, 2, 0, 0, 0])
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows.tobytes(), 6)) + chunk(b"IEND", b"")


# ---------------------------------------------------------------------------
# Top-Level Model Document Builder
# ---------------------------------------------------------------------------


class Model(_BuilderMixin):
    """Declarative `bloody.model/2` 3D model builder and CLI/Studio driver."""

    def __init__(
        self,
        name: str = "Untitled",
        units: str = "mm",
        target_height_m: float = 0.0,
    ) -> None:
        if units not in ("m", "mm"):
            raise ValueError(f"Unsupported units {units!r}: expected 'mm' or 'm'")
        self._model = self
        self._default_parent = ""
        self.name = str(name)
        self.units = str(units)
        self._materials: list[dict[str, Any]] = []
        self._prototypes: list[dict[str, Any]] = []
        self._nodes: list[dict[str, Any]] = []
        self._rig: dict[str, Any] = {}
        self._poses: list[dict[str, Any]] = []
        self._clips: list[dict[str, Any]] = []
        self._sdk_warnings: list[str] = []
        self._painters: dict[str, dict[str, Any]] = {}
        self._painted_key = ""
        #: Texture facts for each painted material, filled in by the last paint run.
        self.paint_info: dict[str, dict[str, Any]] = {}
        unit_mult = 1000.0 if self.units == "mm" else 1.0
        self._audit: dict[str, Any] = {
            "expected_components": 1,
            "require_floor_contact": True,
            "floor_tol": 0.005 * unit_mult,
            "max_penetration": 0.005 * unit_mult,
            "allow_coplanar": False,
            "coplanar_min_area": 4.0,
            "target_height": float(target_height_m) * unit_mult if target_height_m > 0.0 else 0.0,
            "height_tol": 0.05 * unit_mult,
            "contact_tolerance": 0.001 * unit_mult,
            "pair_expectations": [],
            "floating_allowed": [],
            "allow_hidden": [],
        }

    def _estimate_geom_max_extent_m(self, geom: dict[str, Any], scale: Vec3Like) -> float:
        unit_scale = 0.001 if self.units == "mm" else 1.0
        sx, sy, sz = abs(float(scale[0])), abs(float(scale[1])), abs(float(scale[2]))
        smax = max(sx, sy, sz)
        kind = geom.get("kind", "")
        raw = 0.0
        if kind == "box":
            sz3 = geom.get("size", {})
            raw = max(abs(float(sz3.get("x", 0.0))) * sx, abs(float(sz3.get("y", 0.0))) * sy, abs(float(sz3.get("z", 0.0))) * sz)
        elif kind in ("ellipsoid", "sphere"):
            if "radii" in geom:
                r3 = geom["radii"]
                raw = 2.0 * max(abs(float(r3.get("x", 0.0))) * sx, abs(float(r3.get("y", 0.0))) * sy, abs(float(r3.get("z", 0.0))) * sz)
            else:
                raw = 2.0 * abs(float(geom.get("radius", 0.0))) * smax
        elif kind == "cylinder":
            r = max(abs(float(geom.get("radius", 0.0))), abs(float(geom.get("radius_top", 0.0))))
            raw = max(2.0 * r, abs(float(geom.get("length", 0.0)))) * smax
        elif kind == "torus":
            raw = 2.0 * (abs(float(geom.get("major_r", 0.0))) + abs(float(geom.get("minor_r", 0.0)))) * smax
        elif kind in ("slab", "rim"):
            raw = max(abs(float(geom.get("w", 0.0))), abs(float(geom.get("h", 0.0))), abs(float(geom.get("depth", 0.0)))) * smax
        elif kind == "extrude":
            raw = abs(float(geom.get("depth", 0.0))) * smax
        return raw * unit_scale

    def _check_small_emissive_warning(
        self,
        node_id: str,
        material_name: str,
        geom: dict[str, Any],
        scale: Vec3Like,
    ) -> None:
        target_height_m = self._audit["target_height"] * (0.001 if self.units == "mm" else 1.0)
        if target_height_m <= 0.0 or not material_name:
            return
        mat = next((m for m in self._materials if m.get("name") == material_name), None)
        if mat is None:
            return
        strength = float(mat.get("emissive_strength", 0.0))
        if strength <= 2.0:
            return
        ext_m = self._estimate_geom_max_extent_m(geom, scale)
        if 0.0 < ext_m < 0.02 * target_height_m:
            msg = (
                f"Part '{node_id}' ({ext_m * 1000.0:.1f} mm, under 2% of target_height_m="
                f"{target_height_m} m) uses material '{material_name}' with "
                f"emissive_strength={strength} > 2.0; values above bloom_threshold=1.0 bloom "
                "and may cause halos on small highlights."
            )
            self._sdk_warnings.append(msg)
            warnings.warn(msg, UserWarning, stacklevel=4)

    def material(
        self,
        name: str,
        color: str = "#CCCCCC",
        metallic: float = 0.0,
        roughness: float = 0.5,
        clearcoat: float = 0.0,
        clearcoat_roughness: float = 0.2,
        emissive: str = "#000000",
        emissive_strength: float = 0.0,
        double_sided: bool = False,
    ) -> str:
        """Registers a PBR material and returns its name for direct reuse."""
        self._materials.append({
            "name": str(name),
            "base_hex": str(color),
            "metallic": float(metallic),
            "roughness": float(roughness),
            "clearcoat": float(clearcoat),
            "clearcoat_roughness": float(clearcoat_roughness),
            "emissive_hex": str(emissive),
            "emissive_strength": float(emissive_strength),
            "double_sided": bool(double_sided),
        })
        return str(name)

    def paint(
        self, material: str, fn: Callable[[PaintPoints], Any], *, size: int = 2048,
        shadow: float = 0.5, shadow_reach: float | None = None, rays: int = 64,
    ) -> "Model":
        """Colour every mesh that uses `material` with a numpy function of position.

        The engine unwraps the finished meshes into one picture of `size` by `size` pixels. `fn` receives a
        `PaintPoints` and returns sRGB colours between 0 and 1 with shape (N, 3). Large pictures call it from
        several threads with blocks of points. Creases and contact areas
        then darken by up to `shadow`. `shadow_reach` is the longest shadow distance in model units. The
        default is 12 percent of the model diagonal. Painting runs when the model is saved, drawn, exported
        or pushed, and again after a mesh changes.
        """
        entry = next((m for m in self._materials if m["name"] == material), None)
        if entry is None:
            raise KeyError(material)
        entry["paint"] = {"size": int(size)}
        self._painters[material] = {"fn": fn, "shadow": float(shadow), "reach": shadow_reach, "rays": int(rays)}
        self._painted_key = ""
        return self

    def prototype(
        self,
        name: str,
        geometry: dict[str, Any],
        material: str | None = None,
        modifiers: Sequence[dict[str, Any]] | None = None,
        smooth: bool = True,
        auto_smooth_deg: float = 35.0,
    ) -> str:
        """Registers a reusable instanced geometry prototype and returns its id."""
        spec: dict[str, Any] = {
            "id": str(name),
            "geometry": dict(geometry),
            "modifiers": [dict(m) for m in (modifiers or [])],
            "material": str(material or ""),
            "smooth": bool(smooth),
            "auto_smooth_deg": float(auto_smooth_deg),
        }
        self._prototypes.append(spec)
        return str(name)

    # Audit expectations

    def audit_config(
        self, *, floor_tol: float | None = None, max_penetration: float | None = None,
        contact_tolerance: float | None = None, target_height: float | None = None,
        height_tol: float | None = None, allow_coplanar: bool | None = None,
        coplanar_min_area: float | None = None,
    ) -> "Model":
        """Set audit distances in model units and coplanar area in square millimeters."""
        for key, value in {
            "floor_tol": floor_tol, "max_penetration": max_penetration,
            "contact_tolerance": contact_tolerance, "target_height": target_height,
            "height_tol": height_tol, "coplanar_min_area": coplanar_min_area,
        }.items():
            if value is not None:
                self._audit[key] = float(value)
        if allow_coplanar is not None:
            self._audit["allow_coplanar"] = allow_coplanar
        return self

    def _pair(self, a: Any, b: Any, kind: str, distance: float) -> "Model":
        self._audit["pair_expectations"].append({
            "a": str(getattr(a, "id", a)),
            "b": str(getattr(b, "id", b)),
            "kind": kind,
            "distance": float(distance),
        })
        return self

    def expect_contact(self, a: Any, b: Any, max_gap: float | None = None) -> "Model":
        gap = self._audit["contact_tolerance"] if max_gap is None else float(max_gap)
        return self._pair(a, b, "contact", gap)

    def expect_clearance(self, a: Any, b: Any, min_gap: float) -> "Model":
        return self._pair(a, b, "clearance", float(min_gap))

    def allow_intersection(self, a: Any, b: Any, max_depth: float, visible_mm2: float = 0.0) -> "Model":
        """Approve an overlap of up to `max_depth` at rest, in model units.

        Parts on the same joint or on neighbouring joints need no approval for an overlap at rest. Use this for
        parts further apart, or for parts that only meet in motion. The two parts may also slide deeper into
        each other in motion, as long as it stays out of sight. The sweep fails when a clip pushes a visible
        patch of one part into the other. Fix that first. Pass `visible_mm2` only for a patch you have looked
        at and want, such as an elbow pressing into a cuff.
        """
        if max_depth <= 0 or visible_mm2 < 0:
            raise ValueError("max_depth must be above zero and visible_mm2 must not be negative")
        self._pair(a, b, "seated", float(max_depth))
        if visible_mm2:
            self._audit["pair_expectations"][-1]["visible_mm2"] = float(visible_mm2)
        return self

    def allow_detached(self, a: Any) -> "Model":
        self._audit["floating_allowed"].append(str(getattr(a, "id", a)))
        return self

    def allow_hidden(self, node_id: str) -> "Model":
        self._audit["allow_hidden"].append(node_id)
        return self

    def sweep_config(
        self, *, enabled: bool = True, pose_samples: int = 16, seed: int = 1,
        combined_scale: float = 0.7, max_delta_penetration_mm: float = 5, proxy_tris: int = 20000,
        clip_fps_divisor: int = 2, slide_tol_mm: float = 2, stretch_max: float = 1.6, stretch_min: float = 0.6,
    ) -> "Model":
        self._audit["sweep"] = {
            "enabled": enabled, "pose_samples": pose_samples, "seed": seed, "combined_scale": combined_scale,
            "max_delta_penetration_mm": max_delta_penetration_mm, "proxy_tris": proxy_tris,
            "clip_fps_divisor": clip_fps_divisor, "slide_tol_mm": slide_tol_mm,
            "stretch_max": stretch_max, "stretch_min": stretch_min,
        }
        return self

    def node(self, node_id: str) -> NodeHandle:
        """Return a handle to an existing node or raise KeyError for an unknown id."""
        for node in self._nodes:
            if node["id"] == node_id:
                return NodeHandle(self, node)
        raise KeyError(node_id)

    def promote_to_joint(self, node_id: str, **options: Any) -> NodeHandle:
        node = self.node(node_id)
        node._data.update(role="joint", joint=_joint_spec(**options))
        return node

    def rig(
        self, root: str = "", *, skin_voxel: float = 0, consolidate_rigid: bool = False,
        mirror_suffix_l: str = ".L", mirror_suffix_r: str = ".R", mirror_pairs: Sequence[tuple[str, str]] = (),
    ) -> "Model":
        self._rig.update(root=root, skin_voxel=skin_voxel, consolidate_rigid=consolidate_rigid,
                         mirror_suffix_l=mirror_suffix_l, mirror_suffix_r=mirror_suffix_r,
                         mirror_pairs=[[left, right] for left, right in mirror_pairs])
        return self

    def piston(self, sleeve_bone: str, rod_bone: str, sleeve_anchor: str, rod_anchor: str,
               axis: Vec3Like = (0, 1, 0)) -> "Model":
        self._rig.setdefault("pistons", []).append({
            "sleeve_bone": sleeve_bone, "rod_bone": rod_bone, "sleeve_anchor": sleeve_anchor,
            "rod_anchor": rod_anchor, "axis": _vec3(axis)})
        return self

    def _fitting(self, name: str) -> tuple[NodeHandle, NodeHandle]:
        """Resolve `Node` or `Node/socket`. Return the node and the joint that carries it."""
        node = joint = self.node(name.partition("/")[0])
        while "joint" not in joint._data:
            if not joint._data.get("parent"):
                raise ValueError(f"{node.id!r} has no joint above it. A hose needs a joint at each end")
            joint = self.node(joint._data["parent"])
        return node, joint

    def world_matrix(self, name: str) -> Any:
        """Return the 4x4 matrix that takes the coordinates of `Node` or `Node/socket` to the world at rest."""
        np = _numpy()

        def matrix(data: dict[str, Any]) -> Any:
            """Translation, then turns about y, x and z, then scale."""
            zero, one = {"x": 0, "y": 0, "z": 0}, {"x": 1, "y": 1, "z": 1}
            a, b, c = (math.radians(data.get("rot_deg", zero)[k]) for k in "xyz")
            turn_x = np.array([[1, 0, 0], [0, math.cos(a), -math.sin(a)], [0, math.sin(a), math.cos(a)]])
            turn_y = np.array([[math.cos(b), 0, math.sin(b)], [0, 1, 0], [-math.sin(b), 0, math.cos(b)]])
            turn_z = np.array([[math.cos(c), -math.sin(c), 0], [math.sin(c), math.cos(c), 0], [0, 0, 1]])
            out = np.eye(4)
            out[:3, :3] = turn_y @ turn_x @ turn_z * [data.get("scale", one)[k] for k in "xyz"]
            out[:3, 3] = [data.get("pos", zero)[k] for k in "xyz"]
            return out

        node_id, _, socket_name = name.partition("/")
        data = self.node(node_id)._data
        world = np.eye(4)
        if socket_name:
            found = [k for k in data.get("sockets", []) if k["name"] == socket_name]
            if not found:
                raise KeyError(f"{node_id!r} has no socket {socket_name!r}")
            world = matrix(found[0])
        while data:
            world = matrix(data) @ world
            data = self.node(data["parent"])._data if data.get("parent") else None
        return world

    def hose(self, id: str, start: str, end: str, radius: float, material: str, *, start_tangent: Vec3Like,
             end_tangent: Vec3Like, slack: float = 0.0, helpers: int = 4, segs: int = 18,
             fittings: str | None = None) -> NodeHandle:
        """Hang a flexible hose between two fittings on joints, and drive it in every pose.

        `start` and `end` name a node or a socket, such as `"Chest/feed"`. Both tangents point along the hose from
        start to end, in the coordinates of their fitting. The hose bows between them and keeps its length when the
        fittings move. `slack` makes it longer than the default bow by that share, so that it does not stretch when
        the fittings part. `fittings` names a material for a collar at each end. The method adds `helpers` joints.
        """
        np = _numpy()
        if helpers < 1:
            raise ValueError(f"Hose {id!r} needs at least one helper joint")
        first, first_joint = self._fitting(start)
        last, last_joint = self._fitting(end)
        joint_world, a, b = (self.world_matrix(name) for name in (first_joint.id, start, end))
        directions = [m[:3, :3] @ np.asarray(t, dtype=np.float64) for m, t in ((a, start_tangent), (b, end_tangent))]
        directions = [d / np.linalg.norm(d) for d in directions]
        delta = b[:3, 3] - a[:3, 3]
        gap = float(np.linalg.norm(delta))
        t = np.linspace(0, 1, 65)[:, None]

        def curve(pull: float) -> tuple[Any, Any]:
            points = (a[:3, 3] + delta * (t * t * (3 - 2 * t)) + directions[0] * gap * pull * t * (1 - t) ** 2
                      - directions[1] * gap * pull * t * t * (1 - t))
            return points, np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=1))])

        # The engine finds the bow in the same way. See fitted_curve in rig.blood.
        low, high = 1.0, 2.5 / max(0.4, *(float(d @ delta) / gap for d in directions))
        length = curve(1.0)[1][-1] * (1 + max(slack, 0))
        for _ in range(24 if slack > 0 else 0):
            middle = (low + high) / 2
            low, high = (middle, high) if curve(middle)[1][-1] < length else (low, middle)
        points, along = curve(low)

        def at(share: float) -> Any:
            return np.array([np.interp(share * along[-1], along, points[:, k]) for k in range(3)])

        stem, dot, side = id.rpartition(".")
        stem, suffix = (stem, dot + side) if side in ("L", "R") and stem else (id, "")
        to_joint = np.linalg.inv(joint_world)
        names, anchors = [], [(k + 1) / (helpers + 1) for k in range(helpers)]
        for k, share in enumerate(anchors):
            names.append(f"{stem}{k + 1}{suffix}")
            place = to_joint @ np.append(at(share), 1)
            first_joint.joint(names[-1], tuple(place[:3].tolist()), kind="fixed")
        path = [tuple(at(k / (4 * (helpers + 1))).tolist()) for k in range(4 * (helpers + 1) + 1)]
        tube = self.tube(id, path, radius, material, segs=segs, segs_per_span=2)
        tube.skin_path([first_joint.id, *names, last_joint.id], anchors=[0, *anchors, 1], blend=1.0,
                       rigid_start_len=radius, rigid_end_len=radius,
                       hose_driver=hose_driver(start, end, start_tangent, end_tangent, names, anchors, slack))
        if fittings is not None:
            for node, name, tangent, label in ((first, start, start_tangent, "Start"), (last, end, end_tangent, "End")):
                socket_name = name.partition("/")[2]
                sockets = [k for k in node._data.get("sockets", []) if k["name"] == socket_name]
                holder = node.group(f"{stem}{label}{suffix}")
                if sockets:
                    holder._data.update({k: sockets[0][k] for k in ("pos", "rot_deg", "scale")})
                ray = np.asarray(tangent, dtype=np.float64) / np.linalg.norm(tangent) * radius * 1.3
                holder.rod(f"{stem}{label}Collar{suffix}", tuple((-ray).tolist()), tuple(ray.tolist()), radius * 1.4, fittings,
                           bevel=radius * 0.2)
        return tube

    def _joint_values(self, values: dict[str, Any]) -> list[dict[str, Any]]:
        slides = {n["id"] for n in self._nodes if n.get("joint", {}).get("kind") == "slide"}
        result = []
        for name, value in values.items():
            if isinstance(value, dict):
                fields = dict(value)
            elif isinstance(value, (int, float)):
                fields = {"offset": (value, 0, 0)} if name in slides else {"deg": value}
            else:
                fields = {"rot_deg": value}
            for key in ("rot_deg", "offset"):
                if key in fields and not isinstance(fields[key], dict):
                    fields[key] = _vec3(fields[key])
            result.append({"joint": name, **fields})
        return result

    def pose(self, name: str, joints_dict: dict[str, Any], base: str = "", mirror: bool = False) -> "Model":
        self._poses.append({"name": name, "joints": self._joint_values(joints_dict), "base": base, "mirror": mirror})
        return self

    def clip(self, name: str, duration: float = 1, fps: int = 60, loop: bool = True, *,
             interp: str = "spline") -> ClipHandle:
        if duration <= 0 or fps <= 0:
            raise ValueError("Clip duration and fps must be positive")
        data = {"name": name, "duration": duration, "fps": fps, "looping": loop,
                "interp": interp, "keys": [], "baked_frames": []}
        self._clips.append(data)
        return ClipHandle(self, data)

    # Painting

    def _paint(self, bin_path: str | os.PathLike[str] | None = None) -> None:
        """Paint every registered material unless the meshes are unchanged since the last run."""
        if not self._painters:
            return
        shapes = {**self._plain_dict(), "poses": [], "clips": [], "rig": {}, "audit": {},
                  "nodes": [{k: v for k, v in n.items() if k != "skin"} for n in self._nodes]}
        text = json.dumps(shapes, separators=(",", ":"))
        key = hashlib.sha256(text.encode()).hexdigest()
        if key == self._painted_key:
            return
        np = _numpy()
        binary = _resolve_bin(bin_path)
        unit = 0.001 if self.units == "mm" else 1.0
        with concurrent.futures.ThreadPoolExecutor(_threads()) as pool:
            encoding = []
            with tempfile.TemporaryDirectory(prefix="bloody_modeler_") as tmp:
                doc = pathlib.Path(tmp) / "model.json"
                doc.write_text(text, encoding="utf-8")
                cmd = [binary, "atlas", str(doc), "--out", str(pathlib.Path(tmp) / "atlas.bin")]
                for name, painter in self._painters.items():
                    rays = painter["rays"] if painter["shadow"] > 0 else 0
                    cmd.extend(["--shade", name, str(rays), str((painter["reach"] or 0) * unit)])
                atlas = _run_cli_json(cmd)
                words = np.fromfile(pathlib.Path(tmp) / "atlas.bin", dtype="<u4")
            at = 0

            def take(count: int, dtype: str, width: int = 0) -> Any:
                nonlocal at
                block = words[at:at + count * max(width, 1)].view(dtype)
                at += len(block)
                return block.reshape(-1, width) if width else block

            for entry in atlas["materials"]:
                n, t, v = entry["texels"], entry["triangles"], entry["vertices"]
                texels = take(n, "<u4")
                table = [take(n, "<u4"), take(n, "<f4"), take(n, "<f4"), take(n, "<f4"), take(t, "<u4", 3),
                         take(v, "<f4", 3), take(v, "<f4", 3), take(v, "<u4"), take(v, "<u4")]
                color = _paint_colors(entry, table, self._painters[entry["material"]], pool)
                size = entry["size"]
                pixels = np.empty((size * size, 3), dtype=np.uint8)
                pixels[:] = np.round(color.mean(axis=0) * 255).astype(np.uint8)
                pixels[texels] = np.round(color * 255).astype(np.uint8)
                encoding.append((entry, pool.submit(_encode_png, pixels.reshape(size, size, 3))))
                self.paint_info[entry["material"]] = {
                    "size": size, "charts": entry["charts"], "coverage": round(n / size ** 2, 3),
                    "pixels_per_unit": round(entry["texels_per_m"] * unit, 3), "nodes": entry["nodes"]}
            for entry, png in encoding:
                target = next(m for m in self._materials if m["name"] == entry["material"])
                target["paint"] = {"size": entry["size"], "layout": entry["layout"],
                                   "png": base64.b64encode(png.result()).decode()}
        self._painted_key = key

    def _vertices(self, ids: Sequence[str], bin_path: str | os.PathLike[str] | None = None) -> dict[str, dict[str, Any]]:
        """Evaluate only the named nodes. Other nodes keep their transforms and lose their shapes."""
        wanted = set(ids)
        wanted |= {n["mirror_of"] for n in self._nodes if n["id"] in wanted and n.get("mirror_of")}
        nodes = []
        for node in self._nodes:
            hidden = {"skin"} if node["id"] in wanted else {"skin", "geometry", "prototype", "modifiers"}
            nodes.append({k: v for k, v in node.items() if k not in hidden})
        doc = {**self._plain_dict(), "nodes": nodes, "poses": [], "clips": [], "rig": {}, "audit": {},
               "materials": [{k: v for k, v in m.items() if k != "paint"} for m in self._materials]}
        binary = _resolve_bin(bin_path)
        with tempfile.TemporaryDirectory(prefix="bloody_modeler_") as tmp:
            path = pathlib.Path(tmp) / "model.json"
            path.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
            result = _run_cli_json([binary, "vertices", str(path), *(a for i in ids for a in ("--node", i))])
        return {entry["node"]: entry for entry in result["nodes"]}

    # Serialization

    def _plain_dict(self) -> dict[str, Any]:
        """The document without pictures, for commands that do not draw colours."""
        doc = self.to_dict()
        doc["materials"] = [{**m, "paint": {"size": m["paint"]["size"]}} if "paint" in m else m for m in self._materials]
        return doc

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": 2,
            "rig": self._rig,
            "poses": self._poses,
            "clips": self._clips,
            "name": self.name,
            "units": self.units,
            "materials": self._materials,
            "prototypes": self._prototypes,
            "nodes": self._nodes,
            "audit": self._audit,
        }

    def to_json(self, indent: int | None = None) -> str:
        if indent is None:
            return json.dumps(self.to_dict(), separators=(",", ":"))
        return json.dumps(self.to_dict(), indent=indent)

    def save(self, path: str | os.PathLike[str], indent: int | None = 2, *,
             bin_path: str | os.PathLike[str] | None = None) -> pathlib.Path:
        out = pathlib.Path(path)
        out.unlink(missing_ok=True)
        self._paint(bin_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(self.to_json(indent=indent), encoding="utf-8")
        return out

    # CLI & Studio Execution Helpers

    def _cli(
        self, command: str, args: Sequence[str] = (), bin_path: str | os.PathLike[str] | None = None,
        *, colors: bool = False, failed_ok: bool = False,
    ) -> dict[str, Any]:
        binary = _resolve_bin(bin_path)
        with tempfile.TemporaryDirectory(prefix="bloody_modeler_") as tmp:
            doc = pathlib.Path(tmp) / "model.json"
            if colors:
                self.save(doc, indent=None, bin_path=bin_path)
            else:
                doc.write_text(json.dumps(self._plain_dict(), separators=(",", ":")), encoding="utf-8")
            return _run_cli_json([binary, command, str(doc), *args], failed_ok)

    def validate(self, bin_path: str | os.PathLike[str] | None = None) -> dict[str, Any]:
        return self._cli("validate", bin_path=bin_path)

    def rig_info(self, bin_path: str | os.PathLike[str] | None = None) -> dict[str, Any]:
        return self._cli("rig-info", bin_path=bin_path)

    def fit_limits(
        self, margin_deg: float = 2, joints: Sequence[str] | None = None, *,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, str]:
        """Set each joint's limits to the range that the poses and clips use, plus a margin on every side.

        Call it after the last clip. It covers splines, IK and foot plants between the keys. Joints that no
        pose or clip moves keep their limits, and so do joints left out of `joints`. Slides get no margin.
        Returns the range each joint uses, before the margin, as `joint()` arguments.
        """
        specs = {n["id"]: n["joint"] for n in self._nodes if n.get("joint")}
        unknown = set(joints or ()) - set(specs)
        if unknown:
            raise ValueError(f"Unknown joints {sorted(unknown)}")
        for last in (False, False, True):
            info = self._cli("rig-info", bin_path=bin_path, failed_ok=True)
            errors = [i for i in info["issues"] if i["severity"] == "error" and not i["passed"]]
            # A clip that leaves its limits is not solved yet, so its feet and hands have no samples. Widen first.
            widen = any(i["name"] == "pose_limits" for i in errors)
            if errors and (last or not widen):
                raise RuntimeError("Fix these before fitting limits: " + " ".join(i["detail"] for i in errors))
            used = [fit for fit in info["used"] if joints is None or widen or fit["joint"] in joints]
            for fit in used:
                self._fit_joint(specs[fit["joint"]], fit, margin_deg, widen)
            if not widen:
                break
        return {fit["joint"]: fit["arguments"] for fit in used}

    @staticmethod
    def _fit_joint(spec: dict[str, Any], fit: dict[str, Any], margin: float, widen: bool) -> None:
        def put(key: str, value: float, low: bool, cap: float) -> None:
            value = max(value, -cap) if low else min(value, cap)
            spec[key] = float((min if low else max)(value, spec[key]) if widen else value)

        if fit["kind"] == "slide":
            put("min", fit["min"], True, math.inf)
            put("max", fit["max"], False, math.inf)
        elif fit["kind"] == "hinge":
            put("min_deg", fit["min"] - margin, True, math.inf)
            put("max_deg", fit["max"] + margin, False, math.inf)
        else:
            put("twist_min_deg", fit["twist_min_deg"] - margin, True, 180)
            put("twist_max_deg", fit["twist_max_deg"] + margin, False, 180)
            for name, sign in (("swing_min_deg", -1), ("swing_max_deg", 1)):
                old = spec[name]
                new = {k: sign * min(abs(fit[name][k]) + margin, 179) for k in "xy"}
                spec[name] = {k: (min if sign < 0 else max)(new[k], old[k]) if widen else new[k] for k in "xy"}

    def weights(
        self, node: str, summary: bool = True, vertex: int | None = None, *,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        args = ["--node", node]
        if vertex is not None:
            args.extend(["--vertex", str(vertex)])
        elif summary:
            args.append("--summary")
        return self._cli("weights", args, bin_path)

    def probe(
        self, clip: str, socket: str, *, fps: int | None = None, out: str | os.PathLike[str] | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        args = ["--clip", clip, "--socket", socket]
        if fps is not None:
            args.extend(["--fps", str(fps)])
        if out is not None:
            args.extend(["--out", str(out)])
        return self._cli("probe", args, bin_path)

    def audit(
        self, out_json: str | os.PathLike[str] | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Audit the model. Return the report of a failed audit too: read its `passed` field."""
        args = ["--out", str(out_json)] if out_json is not None else []
        return self._cli("audit", args, bin_path, failed_ok=True)

    def sweep(
        self, out_dir: str | os.PathLike[str], clip: str | None = None, joint: str | None = None,
        render_worst: bool = False, *, bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        directory = pathlib.Path(out_dir)
        directory.mkdir(parents=True, exist_ok=True)
        args = ["--out-dir", str(directory)]
        if clip:
            args.extend(["--clip", clip])
        if joint:
            args.extend(["--joint", joint])
        if render_worst:
            args.append("--render-worst")
        self._cli("sweep", args, bin_path, colors=render_worst, failed_ok=True)
        return json.loads((directory / "sweep.json").read_text(encoding="utf-8"))

    def export(
        self, out_glb: str | os.PathLike[str], verify: bool = True,
        probe_out: str | os.PathLike[str] | None = None, *,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        args = ["--out", str(out_glb)]
        if verify:
            args.append("--verify")
        if probe_out is not None:
            args.extend(["--probe", str(probe_out)])
        return self._cli("export", args, bin_path, colors=True)

    def render(
        self, out: str | os.PathLike[str], *, view: str = "front_3q", pose: str | None = None,
        clip: str | None = None, time: float = 0.0, azimuth: float | None = None,
        elevation: float | None = None, focus: str | None = None, others: str = "show",
        mode: str = "pbr", bone: str | None = None, overlay: str | None = None,
        ortho: bool = False, width: int = 800, height: int = 600, size: int | str | None = None,
        ssaa: int = 1, cyclorama: bool = True, bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        if pose and clip:
            raise ValueError("Choose either a pose or a clip")
        args = ["--out", str(out), *_view_flags(view, mode, bone, focus, overlay),
                "--others", others, "--ssaa", str(ssaa), "--ortho" if ortho else "--persp"]
        if size is not None:
            args.extend(["--size", str(size)])
        else:
            args.extend(["--width", str(width), "--height", str(height)])
        if pose:
            args.extend(["--pose", pose])
        if clip:
            args.extend(["--clip", clip, "--time", str(time)])
        if azimuth is not None:
            args.extend(["--azimuth", str(azimuth)])
        if elevation is not None:
            args.extend(["--elevation", str(elevation)])
        if not cyclorama:
            args.append("--no-cyclorama")
        return self._cli("render", args, bin_path, colors=mode == "pbr")

    def filmstrip(
        self, out: str | os.PathLike[str], clip: str | None = None, poses: Sequence[str] | None = None,
        frames: int = 8, cols: int = 4, view: str = "side", mode: str = "pbr", bone: str | None = None,
        focus: str | None = None, travel: bool = False, overlay: str | None = None,
        size: int | str | None = None, ssaa: int = 2, *, cycles: int = 1, header: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        if bool(clip) == bool(poses):
            raise ValueError("Supply either a clip or a list of poses")
        args = ["--out", str(out), "--cols", str(cols), "--ssaa", str(ssaa),
                *_view_flags(view, mode, bone, focus, overlay)]
        if size is not None:
            args.extend(["--size", str(size)])
        if clip:
            args.extend(["--clip", clip, "--frames", str(frames)])
            if cycles != 1:
                args.extend(["--cycles", str(cycles)])
        elif poses:
            args.extend(["--poses", ",".join(poses)])
        if travel:
            args.append("--travel")
        if header:
            args.append("--header")
        return self._cli("filmstrip", args, bin_path, colors=mode == "pbr")

    def frames(
        self, out_dir: str | os.PathLike[str], clip: str, fps: int = 30, view: str = "front_3q",
        focus: str | None = None, travel: bool = False, cycles: int = 1, video: str | None = None, *,
        mode: str | None = None, bone: str | None = None, overlay: str | None = None,
        width: int | None = None, height: int | None = None, ssaa: int | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        if video not in (None, "mp4", "webp"):
            raise ValueError("video must be mp4 or webp")
        directory = pathlib.Path(out_dir)
        directory.mkdir(parents=True, exist_ok=True)
        args = ["--out-dir", str(directory), "--clip", clip, "--fps", str(fps),
                "--view", view, "--cycles", str(cycles)]
        if focus:
            args.extend(["--focus", focus])
        if travel:
            args.append("--travel")
        for flag, value in (("--mode", mode), ("--bone", bone), ("--overlay", overlay),
                            ("--width", width), ("--height", height), ("--ssaa", ssaa)):
            if value is not None:
                args.extend([flag, str(value)])
        if video:
            previous = {p: p.stat().st_mtime_ns for p in directory.glob("*.png")}
        result = self._cli("frames", args, bin_path, colors=mode in (None, "pbr"))
        if video:
            files = [p for p in directory.glob("*.png") if previous.get(p) != p.stat().st_mtime_ns]
            result["video"] = _encode_video(directory, files, fps, video)
        return result

    def build(
        self,
        out_dir: str | os.PathLike[str],
        *,
        views: Iterable[str] = ("front_3q", "back_3q", "side", "front"),
        sheet: bool = True,
        export_glb: str | None = None,
        verify: bool = True,
        audit: bool = True,
        sweep: bool = False,
        width: int = 960,
        height: int = 1200,
        ssaa: int = 2,
        ortho: bool = True,
        mode: str = "pbr",
        focus: str | None = None,
        others: str = "show",
        cyclorama: bool = True,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Save `model.json` into `out_dir`, then render, audit and export it in one run.

        A failed audit or sweep does not raise. Read `audit_passed` and `sweep_passed`.
        """
        binary = _resolve_bin(bin_path)
        out_path = pathlib.Path(out_dir)
        out_path.mkdir(parents=True, exist_ok=True)
        doc_path = out_path / "model.json"
        self.save(doc_path, indent=2, bin_path=bin_path)

        view_str = ",".join(str(v) for v in views) if views else "none"
        cmd = [
            binary,
            "build",
            str(doc_path),
            "--out-dir",
            str(out_path),
            "--views",
            view_str,
            "--width",
            str(int(width)),
            "--height",
            str(int(height)),
            "--ssaa",
            str(int(ssaa)),
            "--mode",
            str(mode),
            "--others",
            str(others),
            "--ortho" if ortho else "--persp",
        ]
        if sheet:
            cmd.append("--sheet")
        if export_glb:
            cmd.extend(["--export", str(export_glb)])
        if verify:
            cmd.append("--verify")
        if audit:
            cmd.append("--audit")
        if sweep:
            cmd.append("--sweep")
        if focus:
            cmd.extend(["--focus", str(focus)])
        if not cyclorama:
            cmd.append("--no-cyclorama")
        result = _run_cli_json(cmd, failed_ok=audit or sweep)
        if not result["ok"]:
            raise RuntimeError(f"The build failed: {json.dumps(result)}")
        return result

    def push_live(
        self,
        port: int = 7744,
        *,
        host: str = "127.0.0.1",
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        """Pushes this document to a running `modeler_native serve` instance via JSON-RPC."""
        self._paint()
        return send_studio_command(
            "load_document",
            self.to_json(indent=None),
            port=port,
            host=host,
            timeout=timeout,
        )
