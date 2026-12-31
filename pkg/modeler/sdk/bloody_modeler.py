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

Temporary files:
  - CLI helpers stage intermediate files through Python's `tempfile` module. Set `TMPDIR`
    (or `TEMP` / `TMP` on Windows) to redirect temporary directories off `/tmp` when `/tmp`
    is full or restricted.
"""

from __future__ import annotations

import base64
import concurrent.futures
import functools
import hashlib
import json
import math
import operator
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


_VALID_AXES = {"x", "y", "z"}
_VALID_TUBE_CAPS = {"flat", "round", "point"}
_VALID_ALPHA_MODES = {"opaque", "mask", "blend"}
_VALID_GEOMETRY_KINDS = {
    "box", "sphere", "ellipsoid", "cylinder", "torus", "loft",
    "slab", "rim", "lathe", "tube", "sweep", "sdf", "extrude", "mesh",
}
_JOINT_VALUE_KEYS = {"deg", "rot_deg", "offset"}


def _finite_float(v: Any, label: str = "value") -> float:
    f = float(v)
    if not math.isfinite(f):
        raise ValueError(f"{label} must be finite, got {v!r}")
    return f


def _check_axis(axis: str, context: str = "axis") -> str:
    if not isinstance(axis, str) or axis.lower() not in _VALID_AXES:
        raise ValueError(f"{context}: invalid axis {axis!r}, expected 'x', 'y', or 'z'")
    return axis.lower()


def _vec2(v: Vec2Like, label: str = "vec2") -> dict[str, float]:
    if len(v) != 2:
        raise ValueError(f"{label} must have 2 elements, got {len(v)}")
    return {"x": _finite_float(v[0], f"{label}.x"), "y": _finite_float(v[1], f"{label}.y")}


def _vec3(v: Vec3Like, label: str = "vec3") -> dict[str, float]:
    if len(v) != 3:
        raise ValueError(f"{label} must have 3 elements, got {len(v)}")
    return {
        "x": _finite_float(v[0], f"{label}.x"),
        "y": _finite_float(v[1], f"{label}.y"),
        "z": _finite_float(v[2], f"{label}.z"),
    }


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

    right = _v_norm(_v_cross(up_y, ref))
    fwd = _v_norm(_v_cross(right, up_y))
    rot_deg = _basis_to_euler_deg_yxz(right, up_y, fwd)
    return (pa, rot_deg, length)


def rrect(w: float, h: float, r: float, segs: int = 10) -> dict[str, Any]:
    return {
        "kind": "rrect",
        "w": _finite_float(w, "rrect.w"),
        "h": _finite_float(h, "rrect.h"),
        "radius": _finite_float(r, "rrect.r"),
        "corner_segs": int(segs),
    }


rr = rrect


def circle(r: float, segs: int = 32) -> dict[str, Any]:
    return {
        "kind": "circle",
        "radius": _finite_float(r, "circle.r"),
        "segs": int(segs),
    }


def ellipse(rx: float, ry: float, segs: int = 32) -> dict[str, Any]:
    return {
        "kind": "ellipse",
        "rx": _finite_float(rx, "ellipse.rx"),
        "ry": _finite_float(ry, "ellipse.ry"),
        "segs": int(segs),
    }


def ngon(r: float, sides: int) -> dict[str, Any]:
    return {
        "kind": "ngon",
        "radius": _finite_float(r, "ngon.r"),
        "sides": int(sides),
    }


def stadium(w: float, h: float, segs: int = 16) -> dict[str, Any]:
    return {
        "kind": "stadium",
        "w": _finite_float(w, "stadium.w"),
        "h": _finite_float(h, "stadium.h"),
        "segs": int(segs),
    }


def polygon(pts: Sequence[Vec2Like], closed: bool = True) -> dict[str, Any]:
    """Arbitrary 2D polygon profile (auto-oriented CCW when closed=True; open polyline when closed=False)."""
    return {
        "kind": "polygon",
        "points": [_vec2(p) for p in pts],
        "closed": bool(closed),
    }


def sdf_sphere(
    pos: Vec3Like,
    radius: float,
    blend: float = 0.0,
    op: str = "union",
    mirror_x: bool = False,
    material: str | None = None,
) -> dict[str, Any]:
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


def _resolve_bin(bin_path: str | os.PathLike[str] | None = None) -> str:
    if bin_path is not None:
        return str(bin_path)
    env_bin = os.environ.get("BLOODY_MODELER_BIN")
    if env_bin and os.path.isfile(env_bin):
        return env_bin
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
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    stdout = proc.stdout.strip()
    if proc.returncode != 0 and not (failed_ok and stdout):
        msg = proc.stderr.strip() or stdout or f"exit code {proc.returncode}"
        raise RuntimeError(f"modeler_native failed ({proc.returncode}): {msg}")
    if not stdout:
        return {"ok": True}
    last_line = stdout.splitlines()[-1]
    return json.loads(last_line)


def _view_flags(view: str, mode: str, bone: str | None, focus: str | None, overlay: str | None) -> list[str]:
    flags = ["--view", view, "--mode", mode]
    for flag, value in (("--bone", bone), ("--focus", focus), ("--overlay", overlay)):
        if value:
            flags.extend([flag, value])
    return flags


def _lighting_flags(
    backdrop_color: str | Vec3Like | None = None,
    exposure: float | None = None,
    sun_azimuth: float | None = None,
    sun_elevation: float | None = None,
) -> list[str]:
    flags: list[str] = []
    if backdrop_color is not None:
        if isinstance(backdrop_color, str):
            flags.extend(["--backdrop", backdrop_color])
        else:
            v = _vec3(backdrop_color, "backdrop_color")
            r, g, b = v["x"], v["y"], v["z"]
            if not (0.0 <= r <= 1.0 and 0.0 <= g <= 1.0 and 0.0 <= b <= 1.0):
                raise ValueError("backdrop_color RGB components must be in [0, 1]")
            hx = f"#{int(round(r * 255)):02X}{int(round(g * 255)):02X}{int(round(b * 255)):02X}"
            flags.extend(["--backdrop", hx])
    if exposure is not None:
        ev = _finite_float(exposure, "exposure")
        if ev <= 0.0:
            raise ValueError("exposure must be positive")
        flags.extend(["--exposure", str(ev)])
    if sun_azimuth is not None:
        flags.extend(["--sun-azimuth", str(_finite_float(sun_azimuth, "sun_azimuth"))])
    if sun_elevation is not None:
        flags.extend(["--sun-elevation", str(_finite_float(sun_elevation, "sun_elevation"))])
    return flags


def _encode_video(directory: pathlib.Path, frames: list[pathlib.Path], fps: int, video: str) -> str:
    ffmpeg = shutil.which("ffmpeg") or shutil.which("/opt/homebrew/bin/ffmpeg")
    if not ffmpeg:
        raise FileNotFoundError("Install ffmpeg to encode video. The PNG frames are in " + str(directory))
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
        "params_json": json.dumps(envelope, separators=(",", ":"), allow_nan=False),
        "auth_token": "",
    }
    payload = (json.dumps(req, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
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


def _swing_ranges(swing_deg: float | dict[str, float], twist_axis: Vec3Like, axis: Vec3Like) -> tuple[Vec3Like, Any, Any]:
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
    bow: Vec3Like | None = None,
) -> dict[str, Any]:
    """Place helper joints at fractions of the posed hose length.

    The hose keeps its rest length in every pose. `slack` makes it longer than the default curve by that share.
    """
    if helper_anchors is None:
        helper_anchors = [(i + 1) / (len(helpers) + 1) for i in range(len(helpers))]
    if not helpers or len(helpers) != len(helper_anchors):
        raise ValueError("Supply at least one hose helper and one anchor per helper")
    spec: dict[str, Any] = {
        "start_node": start_node, "end_node": end_node,
        "start_tangent": _vec3(start_tangent, "start_tangent"),
        "end_tangent": _vec3(end_tangent, "end_tangent"),
        "helpers": list(helpers),
        "helper_anchors": [_finite_float(a, "helper_anchor") for a in helper_anchors],
        "slack": _finite_float(slack, "slack"),
    }
    if bow is not None:
        b = _vec3(bow, "bow")
        if b["x"] * b["x"] + b["y"] * b["y"] + b["z"] * b["z"] <= 1e-16:
            raise ValueError("bow must be a non-zero vector")
        spec["bow"] = b
    return spec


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
            {"t": _finite_float(t, "t"), "joints": self._model._joint_values(joints or {}), "pose": pose, "ease": ease})
        return self

    def baked_frame(
        self,
        t: float,
        joints: dict[str, Any] | None = None,
        *,
        pose: str = "",
    ) -> "ClipHandle":
        if self._data["keys"]:
            raise ValueError("Cannot mix sparse keys and baked frames")
        tf = _finite_float(t, "t")
        frames = self._data["baked_frames"]
        if (not frames and tf != 0) or (frames and tf <= frames[-1]["t"]) or tf > self._data["duration"]:
            raise ValueError("Baked frames must start at zero and advance in time up to the clip duration")
        frames.append({"t": tf, "joints": self._model._joint_values(joints or {}), "pose": str(pose)})
        return self

    def oscillate(
        self,
        joint: str,
        amp: float | Vec3Like | dict[str, Any] | None = None,
        *,
        cycles: float = 1.0,
        phase: float = 0.0,
        offset: float | Vec3Like | None = None,
        bias: float | Vec3Like | dict[str, Any] | None = None,
        window: tuple[float, float] | None = None,
        chain: Sequence[str] | None = None,
        lag: float = 0.0,
    ) -> "ClipHandle":
        """Add native sinusoidal oscillation layer(s) evaluated per sample in joint space."""
        cyc = _finite_float(cycles, "cycles")
        if cyc <= 0.0:
            raise ValueError("cycles must be positive")
        ph = _finite_float(phase, "phase")
        lag_s = _finite_float(lag, "lag")
        win_spec: dict[str, float] | None = None
        if window is not None:
            if len(window) != 2:
                raise ValueError("window must be a (from, to) pair")
            win_spec = {
                "from": _finite_float(window[0], "window[0]"),
                "to": _finite_float(window[1], "window[1]"),
            }
        slides = {n["id"] for n in self._model._nodes if n.get("joint", {}).get("kind") == "slide"}
        duration = float(self._data["duration"])
        names = [str(getattr(joint, "id", joint)), *(str(getattr(c, "id", c)) for c in (chain or ()))]
        osc_list = self._data.setdefault("oscillations", [])
        for i, name in enumerate(names):
            entry: dict[str, Any] = {
                "joint": name,
                "cycles": cyc,
                "phase": ph - i * lag_s * cyc / duration,
            }
            is_slide = name in slides
            if amp is not None:
                if isinstance(amp, dict):
                    unknown = set(amp) - _JOINT_VALUE_KEYS
                    if unknown:
                        raise ValueError(f"oscillate amp has unknown key(s) {sorted(unknown)}")
                    if "deg" in amp:
                        entry["deg"] = _finite_float(amp["deg"], "amp.deg")
                    if "rot_deg" in amp:
                        entry["rot_deg"] = _vec3(amp["rot_deg"], "amp.rot_deg")
                    if "offset" in amp:
                        entry["offset"] = _vec3(amp["offset"], "amp.offset")
                elif isinstance(amp, (int, float)) and not isinstance(amp, bool):
                    val = _finite_float(amp, "amp")
                    if is_slide:
                        entry["offset"] = _vec3((val, 0.0, 0.0), "amp")
                    else:
                        entry["deg"] = val
                else:
                    entry["rot_deg"] = _vec3(amp, "amp")
            if offset is not None:
                if isinstance(offset, (int, float)) and not isinstance(offset, bool):
                    val = _finite_float(offset, "offset")
                    if is_slide:
                        entry["offset"] = _vec3((val, 0.0, 0.0), "offset")
                    else:
                        entry["bias_deg"] = val
                else:
                    entry["offset"] = _vec3(offset, "offset")
            if bias is not None:
                if isinstance(bias, dict):
                    unknown = set(bias) - _JOINT_VALUE_KEYS
                    if unknown:
                        raise ValueError(f"oscillate bias has unknown key(s) {sorted(unknown)}")
                    if "deg" in bias:
                        entry["bias_deg"] = _finite_float(bias["deg"], "bias.deg")
                    if "rot_deg" in bias:
                        entry["bias_rot_deg"] = _vec3(bias["rot_deg"], "bias.rot_deg")
                    if "offset" in bias:
                        entry["bias_offset"] = _vec3(bias["offset"], "bias.offset")
                elif isinstance(bias, (int, float)) and not isinstance(bias, bool):
                    val = _finite_float(bias, "bias")
                    if is_slide:
                        entry["bias_offset"] = _vec3((val, 0.0, 0.0), "bias")
                    else:
                        entry["bias_deg"] = val
                else:
                    entry["bias_rot_deg"] = _vec3(bias, "bias")
            if win_spec is not None:
                entry["window"] = dict(win_spec)
            osc_list.append(entry)
        return self

    def root_motion(self, delta: Vec3Like, yaw_deg: float = 0, bake: bool = False) -> "ClipHandle":
        self._data.update(
            root_motion=_vec3(delta, "root_motion"),
            root_yaw_deg=_finite_float(yaw_deg, "yaw_deg"),
            bake_root_motion=bool(bake),
        )
        return self

    def mirror_cycle(self) -> "ClipHandle":
        self._data["mirror_cycle"] = True
        return self

    def plant(
        self, node: str, socket: str = "ground", window: tuple[float, float] | None = None,
        ik_tip: str = "", heel_socket: str = "", toe_socket: str = "", floor_y: float = 0.0,
        flat_foot: bool = True, lock: bool = True, sole_nodes: list[str] | None = None,
        pole: Vec3Like | None = None, lock_yaw: bool = True, ramp_frames: float | None = None,
    ) -> "ClipHandle":
        spec: dict[str, Any] = {
            "node": node, "socket": socket, "ik_tip": ik_tip, "heel_socket": heel_socket,
            "toe_socket": toe_socket, "floor_y": _finite_float(floor_y, "floor_y"),
            "flat_foot": bool(flat_foot), "lock": bool(lock), "lock_yaw": bool(lock_yaw),
            "sole_nodes": list(sole_nodes or []),
            "windows": [] if window is None else [
                {"from": _finite_float(window[0], "window[0]"), "to": _finite_float(window[1], "window[1]")}
            ],
        }
        if pole is not None:
            spec["pole"] = _vec3(pole, "pole")
        if ramp_frames is not None:
            rf = _finite_float(ramp_frames, "ramp_frames")
            if rf < 0.0:
                raise ValueError("ramp_frames must not be negative")
            spec["ramp_frames"] = rf
        self._data.setdefault("contacts", []).append(spec)
        return self

    def ik(
        self,
        tip: str,
        targets: Sequence[Any],
        kind: str = "two_bone",
        chain: int | None = None,
        pole: Vec3Like | None = None,
        weight: float = 1.0,
        *,
        windows: Sequence[tuple[float, float]] | None = None,
        ramp_s: float = 0.0,
    ) -> "ClipHandle":
        """Move joint or socket `tip` through world positions or node/socket targets.

        Each target is `(time, pos_or_node)`, `(time, pos_or_node, rot_deg)`,
        `(time, pos_or_node, rot_deg, pole)`, or a dict with `t` and `pos`/`target_node`
        plus optional `rot_deg` and `pole`.
        """
        if kind not in {"two_bone", "fabrik", "aim"}:
            raise ValueError(f"Unknown IK kind {kind!r}: expected 'two_bone', 'fabrik', or 'aim'")
        if chain is None:
            if kind == "two_bone":
                eff_chain = 2
            elif kind == "aim":
                eff_chain = 1
            else:
                raise ValueError("IK kind 'fabrik' requires an explicit `chain` length")
        else:
            eff_chain = int(chain)
            if eff_chain < 1:
                raise ValueError("IK `chain` must be at least 1")
        w_val = _finite_float(weight, "weight")
        ramp_val = _finite_float(ramp_s, "ramp_s")
        if ramp_val < 0.0:
            raise ValueError("ramp_s must not be negative")

        norm_targets: list[dict[str, Any]] = []
        allowed_target_keys = {"t", "pos", "target_node", "rot_deg", "pole"}
        for item in targets:
            if isinstance(item, dict):
                unknown = set(item) - allowed_target_keys
                if unknown:
                    raise ValueError(f"IK target has unknown key(s) {sorted(unknown)}")
                if "t" not in item:
                    raise ValueError("IK target dict requires 't'")
                tk: dict[str, Any] = {"t": _finite_float(item["t"], "target.t")}
                if item.get("target_node"):
                    tk["target_node"] = str(getattr(item["target_node"], "id", item["target_node"]))
                elif "pos" in item:
                    p = item["pos"]
                    if isinstance(p, (str, NodeHandle)):
                        tk["target_node"] = p.id if isinstance(p, NodeHandle) else p
                    else:
                        tk["pos"] = _vec3(p, "target.pos")
                else:
                    raise ValueError("IK target dict requires 'pos' or 'target_node'")
                if item.get("rot_deg") is not None:
                    tk["rot_deg"] = _vec3(item["rot_deg"], "target.rot_deg")
                if item.get("pole") is not None:
                    tk["pole"] = _vec3(item["pole"], "target.pole")
                norm_targets.append(tk)
            else:
                if not isinstance(item, (tuple, list)) or not 2 <= len(item) <= 4:
                    raise ValueError(f"Invalid IK target {item!r}: expected 2..4 tuple or dict")
                t_val = _finite_float(item[0], "target.t")
                p = item[1]
                tk = {"t": t_val}
                if isinstance(p, (str, NodeHandle)):
                    tk["target_node"] = p.id if isinstance(p, NodeHandle) else p
                else:
                    tk["pos"] = _vec3(p, "target.pos")
                if len(item) >= 3 and item[2] is not None:
                    tk["rot_deg"] = _vec3(item[2], "target.rot_deg")
                if len(item) == 4 and item[3] is not None:
                    tk["pole"] = _vec3(item[3], "target.pole")
                norm_targets.append(tk)

        spec: dict[str, Any] = {
            "tip": tip,
            "kind": kind,
            "chain": eff_chain,
            "weight": w_val,
            "targets": norm_targets,
        }
        if pole is not None:
            spec["pole"] = _vec3(pole, "pole")
        if windows is not None:
            spec["windows"] = [
                {"from": _finite_float(a, "window.from"), "to": _finite_float(b, "window.to")}
                for a, b in windows
            ]
        if ramp_val != 0.0:
            spec["ramp_s"] = ramp_val
        self._data.setdefault("ik", []).append(spec)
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
        proto_name = str(prototype)
        if not any(p["id"] == proto_name for p in self._model._prototypes):
            raise ValueError(f"instance {id!r}: unknown prototype {proto_name!r}")
        mat_name = self._model._check_material(material, f"instance {id!r}")
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "pos": _vec3(at, f"instance {id!r}.at"),
            "rot_deg": _vec3(rot_deg, f"instance {id!r}.rot_deg"),
            "scale": _vec3(scale, f"instance {id!r}.scale"),
            "prototype": proto_name,
        }
        if mat_name:
            node["material"] = mat_name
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
        mat_name = self._model._check_material(material, f"node {id!r}")
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "pos": _vec3(at, f"node {id!r}.at"),
            "rot_deg": _vec3(rot_deg, f"node {id!r}.rot_deg"),
            "scale": _vec3(scale, f"node {id!r}.scale"),
            "material": mat_name,
            "geometry": geometry,
            "smooth": bool(smooth),
            "auto_smooth_deg": _finite_float(auto_smooth_deg, "auto_smooth_deg"),
            "visible": bool(visible),
        }
        if role:
            node["role"] = str(role)
        if side:
            node["side"] = str(side)
        self._model._check_small_emissive_warning(str(id), mat_name, geometry, scale)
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
            "size": _vec3(size, f"box {id!r}.size"),
            "bevel": _finite_float(bevel, f"box {id!r}.bevel"),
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
            "radius": _finite_float(radius, f"cyl {id!r}.radius"),
            "radius_top": _finite_float(radius_top, f"cyl {id!r}.radius_top"),
            "length": _finite_float(length, f"cyl {id!r}.length"),
            "axis": _check_axis(axis, f"cyl {id!r}"),
            "segs": int(segs),
            "bevel": _finite_float(bevel, f"cyl {id!r}.bevel"),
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
            "radius": _finite_float(radius_bottom, f"cone {id!r}.radius_bottom"),
            "radius_top": _finite_float(radius_top, f"cone {id!r}.radius_top"),
            "length": _finite_float(length, f"cone {id!r}.length"),
            "axis": _check_axis(axis, f"cone {id!r}"),
            "segs": int(segs),
            "bevel": _finite_float(bevel, f"cone {id!r}.bevel"),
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
        mat_name = self._model._check_material(material, f"rod {id!r}")
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "has_span": True,
            "span_from": _vec3(p, f"rod {id!r}.p"),
            "span_to": _vec3(q, f"rod {id!r}.q"),
            "span_up": _vec3(up_hint, f"rod {id!r}.up_hint"),
            "material": mat_name,
            "geometry": {
                "kind": "cylinder",
                "radius": _finite_float(radius, f"rod {id!r}.radius"),
                "radius_top": -1.0,
                "axis": "y",
                "segs": int(segs),
                "bevel": _finite_float(bevel, f"rod {id!r}.bevel"),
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
            "major_r": _finite_float(major_r, f"torus {id!r}.major_r"),
            "minor_r": _finite_float(minor_r, f"torus {id!r}.minor_r"),
            "axis": _check_axis(axis, f"torus {id!r}"),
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
            "w": _finite_float(w, f"slab {id!r}.w"),
            "h": _finite_float(h, f"slab {id!r}.h"),
            "radius": _finite_float(r, f"slab {id!r}.r"),
            "depth": _finite_float(depth, f"slab {id!r}.depth"),
            "axis": _check_axis(axis, f"slab {id!r}"),
            "bevel": _finite_float(bevel, f"slab {id!r}.bevel"),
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
            "w": _finite_float(w, f"rim {id!r}.w"),
            "h": _finite_float(h, f"rim {id!r}.h"),
            "radius": _finite_float(r, f"rim {id!r}.r"),
            "wall": _finite_float(wall, f"rim {id!r}.wall"),
            "depth": _finite_float(depth, f"rim {id!r}.depth"),
            "axis": _check_axis(axis, f"rim {id!r}"),
            "bevel": _finite_float(bevel, f"rim {id!r}.bevel"),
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
            "axis": _check_axis(axis, f"loft {id!r}"),
            "sections": [_normalize_loft_section(s) for s in sections],
            "closed_loop": bool(closed_loop),
            "cap_bevel": _finite_float(cap_bevel, f"loft {id!r}.cap_bevel"),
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
        points: Sequence[Vec2Like] | dict[str, Any],
        material: str,
        axis: str = "y",
        segs: int = 32,
        angle_deg: float = 360.0,
        cap_ends: bool | None = None,
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        *,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        if isinstance(points, dict):
            kind = points.get("kind")
            if kind != "polygon":
                raise ValueError(
                    f"lathe {id!r} only accepts a point sequence or polygon() profile, got {kind!r}"
                )
            raw_pts = points.get("points", [])
            pts = [
                _vec2((p["x"], p["y"]) if isinstance(p, dict) else p, f"lathe {id!r}.points[{i}]")
                for i, p in enumerate(raw_pts)
            ]
            closed = bool(points.get("closed", True))
            if closed:
                if len(pts) >= 2 and (pts[0]["x"] != pts[-1]["x"] or pts[0]["y"] != pts[-1]["y"]):
                    pts.append(dict(pts[0]))
                eff_cap_ends = False if cap_ends is None else bool(cap_ends)
            else:
                eff_cap_ends = True if cap_ends is None else bool(cap_ends)
        else:
            pts = [_vec2(p, f"lathe {id!r}.points[{i}]") for i, p in enumerate(points)]
            eff_cap_ends = True if cap_ends is None else bool(cap_ends)
        if len(pts) < 2:
            raise ValueError(f"lathe {id!r} requires at least 2 profile points")
        for i, pt in enumerate(pts):
            if pt["x"] < 0.0:
                raise ValueError(f"lathe {id!r}: points[{i}] has negative radius r={pt['x']}")
        geom = {
            "kind": "lathe",
            "axis": _check_axis(axis, f"lathe {id!r}"),
            "points": pts,
            "segs": int(segs),
            "angle_deg": _finite_float(angle_deg, f"lathe {id!r}.angle_deg"),
            "cap_ends": eff_cap_ends,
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
        if cap not in _VALID_TUBE_CAPS:
            raise ValueError(f"tube {id!r}: invalid cap {cap!r}, expected 'flat', 'round', or 'point'")
        path_pts = [_vec3(p, f"tube {id!r}.path[{i}]") for i, p in enumerate(path)]
        scale_list: list[float] = []
        if scales is not None:
            scale_list = [_finite_float(s, f"tube {id!r}.scales[{i}]") for i, s in enumerate(scales)]
            if len(scale_list) != len(path_pts):
                raise ValueError(
                    f"tube {id!r}: scales length ({len(scale_list)}) must match path length ({len(path_pts)})"
                )
            for i, s in enumerate(scale_list):
                if s <= 0.0:
                    raise ValueError(f"tube {id!r}: scales[{i}] must be positive, got {s!r}")
        rad_val = _finite_float(radius, f"tube {id!r}.radius")
        prof = dict(profile) if profile is not None else circle(rad_val, segs=segs)
        mat_bands: list[dict[str, Any]] = []
        if bands is not None:
            for i, b in enumerate(bands):
                if isinstance(b, dict):
                    ft = _finite_float(b["from_t"], f"tube {id!r}.bands[{i}].from_t")
                    bm = self._model._check_material(str(b["material"]), f"tube {id!r}.bands[{i}]")
                else:
                    ft = _finite_float(b[0], f"tube {id!r}.bands[{i}].from_t")
                    bm = self._model._check_material(str(b[1]), f"tube {id!r}.bands[{i}]")
                mat_bands.append({"from_t": ft, "material": bm})
        geom = {
            "kind": "tube" if profile is None else "sweep",
            "path": path_pts,
            "path_scale": scale_list,
            "cap_style": str(cap),
            "material_bands": mat_bands,
            "radius": rad_val,
            "segs": int(segs),
            "profile": prof,
            "path_segs_per_span": int(segs_per_span),
            "smooth_spline": bool(smooth_spline),
            "cap_ends": bool(cap_ends),
            "up_hint": _vec3(up_hint if up_hint is not None else (0.0, 1.0, 0.0), f"tube {id!r}.up_hint"),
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
        prim_list = [dict(p) for p in prims]
        for i, p in enumerate(prim_list):
            if p.get("material"):
                self._model._check_material(p["material"], f"sdf {id!r}.prims[{i}]")
        geom = {
            "kind": "sdf",
            "voxel": 0.0 if voxel is None else _finite_float(voxel, f"sdf {id!r}.voxel"),
            "sdf": prim_list,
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
        depth_segs: int = 1,
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        if int(depth_segs) < 1:
            raise ValueError(f"extrude {id!r}: depth_segs must be at least 1, got {depth_segs!r}")
        geom = {
            "kind": "extrude",
            "profile": dict(profile),
            "depth": _finite_float(depth, f"extrude {id!r}.depth"),
            "depth_segs": int(depth_segs),
            "axis": _check_axis(axis, f"extrude {id!r}"),
            "bevel": _finite_float(bevel, f"extrude {id!r}.bevel"),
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
        pos_list: list[dict[str, float]] = []
        for vi, p in enumerate(positions):
            pos_list.append(_vec3(p, f"mesh {id!r} vertex {vi}"))
        geom: dict[str, Any] = {
            "kind": "mesh",
            "positions": pos_list,
            "faces": [[int(idx) for idx in f] for f in faces],
            "smooth": bool(smooth),
            "auto_smooth_deg": _finite_float(auto_smooth_deg, f"mesh {id!r}.auto_smooth_deg"),
        }
        if angle_normals:
            geom["angle_normals"] = True
        if face_materials is not None:
            names = [self._model._check_material(str(n), f"mesh {id!r}.face_materials") for n in face_materials]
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
        allow_gaps: bool = False,
        at: Vec3Like = (0.0, 0.0, 0.0),
        rot_deg: Vec3Like = (0.0, 0.0, 0.0),
        scale: Vec3Like = (1.0, 1.0, 1.0),
        auto_smooth_deg: float = 38.0,
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        """Lay a plate or a frame on a curved surface.

        `fn` is the distance function of the surface, as for `field`. `outline` is a profile such as
        `rrect(80, 40, 10)`. It is projected along `axis`, one of x, y, z, -x, -y and -z, which points away from
        the surface toward the viewer. The profile `(u, v)` axes match `axis_basis`: `(-Z, +Y)` for `x`,
        `(+X, -Z)` for `y`, and `(+X, +Y)` for `z`. `center` moves it in that plane. `bottom` and `top` are
        heights over the surface, and negative values lie inside. The top follows the surface and has a rounded
        edge of width `bevel`.

        `frame=(inner, outer)` makes a ring that covers the outline from `inner` inside it to `outer` outside it.
        The points along the outline adapt to the curve of the surface. Set `spacing` for an even distance between
        them. The outermost surface along `axis` counts. Set `reach` to start the search closer to the node origin,
        below a part that hides the surface. Set `allow_gaps=True` to omit faces whose rays miss the surface.
        """
        np = _numpy()
        axis_norm = str(axis).lower() if isinstance(axis, str) else ""
        side = -1.0 if axis_norm.startswith("-") else 1.0
        base_axis = axis_norm[1:] if axis_norm.startswith("-") else axis_norm
        basis_map = {
            "x": (2, -1.0, 1, 1.0, 0),
            "y": (0, 1.0, 2, -1.0, 1),
            "z": (0, 1.0, 1, 1.0, 2),
        }
        if base_axis not in basis_map:
            raise ValueError(f"Plate {id!r} has axis {axis!r}. Use x, y, z, -x, -y or -z")
        top_f = _finite_float(top, f"plate {id!r}.top")
        bottom_f = _finite_float(bottom, f"plate {id!r}.bottom")
        if not top_f > bottom_f:
            raise ValueError(f"Plate {id!r} needs top above bottom")
        across, u_sign, along, v_sign, w = basis_map[base_axis]
        rough = _outline_points(outline, math.inf)
        size = float(np.abs(rough).max())
        error = size / 300.0
        c2 = _vec2(center, f"plate {id!r}.center")
        middle = np.array([c2["x"], c2["y"]], dtype=np.float64)
        far = 4.0 * (size + float(np.abs(middle).max()))
        if reach is None:
            probe = np.zeros((len(rough), 3), dtype=np.float64)
            uv_probe = rough + middle
            probe[:, across] = u_sign * uv_probe[:, 0]
            probe[:, along] = v_sign * uv_probe[:, 1]
            for _ in range(8):
                probe[:, w] = side * far
                if np.all(np.asarray(fn(probe.copy()), dtype=np.float64) > max(top_f, 0.0)):
                    break
                far *= 2.0
        else:
            far = _finite_float(reach, f"plate {id!r}.reach")

        steps = np.linspace(far, -far, 241)

        def lift(points: Any, height: float) -> tuple[Any, Any]:
            n = len(points)
            if n == 0:
                return np.zeros((0, 3), dtype=np.float64), np.zeros(0, dtype=bool)
            uv = points + middle
            base_xy = np.zeros((n, 3), dtype=np.float64)
            base_xy[:, across] = u_sign * uv[:, 0]
            base_xy[:, along] = v_sign * uv[:, 1]

            chunk_steps = max(1, min(len(steps), 65536 // max(n, 1)))
            values = np.empty((len(steps), n), dtype=np.float64)
            for s0 in range(0, len(steps), chunk_steps):
                sl = steps[s0:s0 + chunk_steps]
                k = len(sl)
                batch = np.broadcast_to(base_xy[None, :, :], (k, n, 3)).copy()
                batch[:, :, w] = (side * sl)[:, None]
                values[s0:s0 + k] = np.asarray(fn(batch.reshape(k * n, 3)), dtype=np.float64).reshape(k, n) - height

            hit = np.argmax(values < 0.0, axis=0)
            valid = hit > 0
            if not np.all(valid) and not allow_gaps:
                u, v = uv[np.flatnonzero(~valid)[0]]
                raise ValueError(
                    f"Plate {id!r} leaves the surface at {float(u):.1f}, {float(v):.1f} seen along {axis}. "
                    "Shrink or move the outline."
                )
            place = base_xy.copy()
            idx_valid = np.flatnonzero(valid)
            if len(idx_valid) > 0:
                sub = base_xy[idx_valid].copy()
                out = steps[hit[idx_valid] - 1].copy()
                into = steps[hit[idx_valid]].copy()
                for _ in range(28):
                    half = 0.5 * (out + into)
                    sub[:, w] = side * half
                    deep = np.asarray(fn(sub), dtype=np.float64) < height
                    out = np.where(deep, out, half)
                    into = np.where(deep, half, into)
                place[idx_valid, w] = side * into
            return place, valid

        def edge_deviation(a: Any, b: Any, on_a: Any, val_a: Any, on_b: Any, val_b: Any) -> tuple[Any, Any]:
            duv = np.linalg.norm(b - a, axis=1)
            err = np.zeros(len(a), dtype=np.float64)
            dw = np.abs(on_b[:, w] - on_a[:, w])
            both = val_a & val_b
            if np.any(both):
                idx = np.flatnonzero(both)
                a_v, b_v = a[idx], b[idx]
                oa_v, ob_v = on_a[idx], on_b[idx]
                mids = np.concatenate([a_v + (b_v - a_v) * k for k in (0.25, 0.5, 0.75)], axis=0)
                lifted, v_mid = lift(mids, top_f)
                m_cnt = len(idx)
                max_e = np.zeros(m_cnt, dtype=np.float64)
                for ci, k in enumerate((0.25, 0.5, 0.75)):
                    seg_l = lifted[ci * m_cnt:(ci + 1) * m_cnt]
                    seg_v = v_mid[ci * m_cnt:(ci + 1) * m_cnt]
                    interp = oa_v + (ob_v - oa_v) * k
                    d = np.linalg.norm(seg_l - interp, axis=1)
                    max_e = np.where(seg_v, np.maximum(max_e, d), max_e)
                err[idx] = max_e
            steep = (dw > 2.0 * np.maximum(duv, 1e-12)) | (err > 1.5 * np.maximum(duv, 1e-12))
            return err, steep

        if spacing is not None:
            base = _outline_points(outline, _finite_float(spacing, f"plate {id!r}.spacing"), 0.0)
        else:
            base = _outline_points(outline, size, error / 4.0)
            min_edge = size / 48.0
            disc_edge = size / 10.0
            for _ in range(6):
                on_b, val_b = lift(base, top_f)
                nxt = np.roll(base, -1, axis=0)
                on_n, val_n = np.roll(on_b, -1, axis=0), np.roll(val_b, -1)
                duv = np.linalg.norm(nxt - base, axis=1)
                err, steep = edge_deviation(base, nxt, on_b, val_b, on_n, val_n)
                need = (err > error) & (duv > min_edge) & (~(steep & (duv <= disc_edge)))
                if not np.any(need) or len(base) >= 192:
                    break
                new_pts = []
                for i in range(len(base)):
                    new_pts.append(base[i])
                    if need[i]:
                        new_pts.append(0.5 * (base[i] + nxt[i]))
                base = np.asarray(new_pts, dtype=np.float64)

        positions_list, valid_list, loops, count = [], [], [], 0

        def add(points: Any, owner: Any, height: float) -> None:
            nonlocal count
            pts3, val = lift(points, height)
            positions_list.append(pts3)
            valid_list.append(val)
            loops.append(owner + count)
            count += len(points)

        def ring(grow: float, height: float) -> None:
            add(*_offset_outline(base, grow), height)

        bevel_f = min(_finite_float(bevel, f"plate {id!r}.bevel"), (top_f - bottom_f) * 0.8)
        turn = np.radians([0, 30, 60, 90])
        if frame is not None:
            inner, outer = (_finite_float(f, f"plate {id!r}.frame") for f in frame)
            bevel_f = min(bevel_f, (inner + outer) * 0.45)
            ring(-inner, bottom_f)
            ring(outer, bottom_f)
            for q in turn:
                ring(outer - bevel_f + bevel_f * math.cos(q), top_f - bevel_f + bevel_f * math.sin(q))
            for q in turn[::-1]:
                ring(-inner + bevel_f - bevel_f * math.cos(q), top_f - bevel_f + bevel_f * math.sin(q))
            loops.append(loops[0])
        else:
            last, owner = _offset_outline(base, -bevel_f)
            heart = _outline_heart(last, id)
            ring(0.0, bottom_f)
            for q in turn:
                ring(bevel_f * (math.cos(q) - 1.0), top_f - bevel_f + bevel_f * math.sin(q))
            copies = 1
            disc_spoke = size / 8.0
            min_spoke = size / 48.0
            while copies < 16 and len(base) * (copies + 7) < 1350:
                spokes = [heart + (last - heart) * k for k in np.linspace(1.0, 0.0, copies + 1)]
                stacked = np.concatenate(spokes, axis=0)
                lifted_all, valid_all = lift(stacked, top_f)
                m_ring = len(last)
                a_pts, b_pts = stacked[:-m_ring], stacked[m_ring:]
                on_a, val_a = lifted_all[:-m_ring], valid_all[:-m_ring]
                on_b, val_b = lifted_all[m_ring:], valid_all[m_ring:]
                duv = np.linalg.norm(b_pts - a_pts, axis=1)
                err, steep = edge_deviation(a_pts, b_pts, on_a, val_a, on_b, val_b)
                need = (err > error) & (duv > min_spoke) & (~(steep & (duv <= disc_spoke)))
                if not np.any(need):
                    break
                copies *= 2
            for k in range(1, copies):
                add(heart + (last - heart) * (1.0 - k / copies), owner, top_f)
            for height in (bottom_f, top_f):
                add(heart[None], np.zeros(len(base), dtype=int), height)
            loops.insert(0, loops.pop(-2))

        positions = np.concatenate(positions_list)
        valid_verts = np.concatenate(valid_list)
        all_valid = bool(np.all(valid_verts))
        faces = []
        for low, high in zip(loops, loops[1:]):
            for quad in zip(low, np.roll(low, -1), np.roll(high, -1), high):
                face = [int(v) for k, v in enumerate(quad) if v != quad[k - 1]]
                if len(set(face)) > 2 and (all_valid or all(valid_verts[v] for v in face)):
                    faces.append(face)
        if not faces:
            raise ValueError(f"Plate {id!r} missed the surface completely along {axis}")
        if not all_valid:
            used = np.unique([v for f in faces for v in f])
            remap = np.full(len(positions), -1, dtype=int)
            remap[used] = np.arange(len(used))
            positions = positions[used]
            faces = [[int(remap[v]) for v in f] for f in faces]
            axis_vec = np.zeros(3, dtype=np.float64)
            axis_vec[w] = side
            # Flip if the majority of outward-facing top faces point opposite the projection axis.
            normal_sum = 0.0
            for f in faces:
                nrm = np.cross(positions[f[1]] - positions[f[0]], positions[f[2]] - positions[f[0]])
                normal_sum += float(np.dot(nrm, axis_vec))
            if normal_sum < 0.0:
                faces = [f[::-1] for f in faces]
        else:
            shifted = positions - positions.mean(axis=0)
            volume = sum(
                np.dot(shifted[f[0]], np.cross(shifted[f[k]], shifted[f[k + 1]]))
                for f in faces for k in range(1, len(f) - 1)
            )
            if volume < 0:
                faces = [f[::-1] for f in faces]
        return self.mesh(
            id, positions.tolist(), faces, material,
            at=at, rot_deg=rot_deg, scale=scale,
            auto_smooth_deg=auto_smooth_deg,
            parent=parent, name=name, role=role,
        )


class NodeHandle(_BuilderMixin):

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
            "axis": _check_axis(axis, f"mirror on {self.id!r}"),
            "weld": bool(weld),
            "weld_eps": _finite_float(eps, "weld_eps"),
        })

    def array_linear(self, count: int, offset: Vec3Like) -> "NodeHandle":
        return self._push_mod({
            "kind": "array_linear",
            "count": int(count),
            "offset": _vec3(offset, f"array_linear on {self.id!r}.offset"),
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
            "axis": _check_axis(axis, f"array_radial on {self.id!r}"),
            "radius": _finite_float(radius, "radius"),
            "angle_deg": _finite_float(angle_deg, "angle_deg"),
            "start_deg": _finite_float(start_deg, "start_deg"),
        })

    def subdiv(self, levels: int = 1) -> "NodeHandle":
        return self._push_mod({
            "kind": "subdiv",
            "levels": int(levels),
        })

    def solidify(self, thickness: float) -> "NodeHandle":
        return self._push_mod({
            "kind": "solidify",
            "thickness": _finite_float(thickness, "thickness"),
        })

    def taper(self, axis: str = "y", factor: float = 0.5) -> "NodeHandle":
        return self._push_mod({
            "kind": "taper",
            "axis": _check_axis(axis, f"taper on {self.id!r}"),
            "factor": _finite_float(factor, "factor"),
        })

    def bend(self, axis: str = "y", bend_axis: str = "x", angle_deg: float = 45.0) -> "NodeHandle":
        ax = _check_axis(axis, f"bend on {self.id!r}.axis")
        bax = _check_axis(bend_axis, f"bend on {self.id!r}.bend_axis")
        if bax == ax:
            raise ValueError(f"bend on {self.id!r}: bend_axis {bend_axis!r} must differ from axis {axis!r}")
        return self._push_mod({
            "kind": "bend",
            "axis": ax,
            "bend_axis": bax,
            "angle_deg": _finite_float(angle_deg, "angle_deg"),
        })

    def twist(self, axis: str = "y", angle_deg: float = 45.0) -> "NodeHandle":
        return self._push_mod({
            "kind": "twist",
            "axis": _check_axis(axis, f"twist on {self.id!r}"),
            "angle_deg": _finite_float(angle_deg, "angle_deg"),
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
        if not isinstance(max_influences, int) or isinstance(max_influences, bool) or not 1 <= max_influences <= 4:
            raise ValueError(f"max_influences must be an integer between 1 and 4, got {max_influences!r}")
        return self._set_skin(mode, bones, blend=_finite_float(blend, "blend"), smooth_iters=int(smooth_iters),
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
                              explicit_weights=[dict(zip("xyzw", (_finite_float(v, "weight") for v in row))) for row in weights])

    def skin_path(
        self, bones: Sequence[str], *, blend: float = 0.25, path_points: Sequence[Vec3Like] = (),
        anchors: Sequence[float] = (), rigid_start_len: float = 0, rigid_end_len: float = 0,
        hose_driver: dict[str, Any] | None = None,
    ) -> "NodeHandle":
        if anchors and len(anchors) != len(bones):
            raise ValueError("Supply one anchor per path bone")
        return self._set_skin("path", bones, blend=_finite_float(blend, "blend"),
                              path_points=[_vec3(p, "path_points") for p in path_points],
                              anchors=[_finite_float(a, "anchor") for a in anchors],
                              rigid_start_len=_finite_float(rigid_start_len, "rigid_start_len"),
                              rigid_end_len=_finite_float(rigid_end_len, "rigid_end_len"),
                              hose_driver=hose_driver)

    def skin_transfer(
        self, hosts: Sequence[str], *, max_dist: float = 0, normal_min_dot: float = -1,
        rigid: bool = False, regions: Sequence[dict[str, Any]] = (),
    ) -> "NodeHandle":
        return self._set_skin("transfer", **{"from": list(hosts)},
                              max_transfer_dist=_finite_float(max_dist, "max_dist"),
                              transfer_normal_min_dot=_finite_float(normal_min_dot, "normal_min_dot"),
                              rigid=bool(rigid), regions=list(regions))

    def bind(self, bone_id: str) -> "NodeHandle":
        self._data.pop("skin", None)
        self._data["bind_bone"] = bone_id
        return self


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
    t = _numpy().clip((x - low) / (high - low), 0, 1)
    return t * t * (3 - 2 * t)


def value_noise(points: Any, size: float = 1.0, seed: int = 0) -> Any:
    """Return C2 Perlin gradient noise in [0, 1]. `size` is the width of one noise cell in model units."""
    np = _numpy()
    cell_size = _finite_float(size, "size")
    if cell_size <= 0.0:
        raise ValueError("size must be positive")
    q = np.asarray(points, dtype=np.float64) / cell_size
    cell = np.floor(q).astype(np.int64)
    f = q - cell
    u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0)
    grads = np.array([
        (1.0, 1.0, 0.0), (-1.0, 1.0, 0.0), (1.0, -1.0, 0.0), (-1.0, -1.0, 0.0),
        (1.0, 0.0, 1.0), (-1.0, 0.0, 1.0), (1.0, 0.0, -1.0), (-1.0, 0.0, -1.0),
        (0.0, 1.0, 1.0), (0.0, -1.0, 1.0), (0.0, 1.0, -1.0), (0.0, -1.0, -1.0),
    ], dtype=np.float64)
    seed_u = np.uint64((int(seed) & 0xFFFFFFFF) * 7919 + 1)
    out = np.zeros(len(q), dtype=np.float64)
    for corner in range(8):
        d = np.array([corner & 1, (corner >> 1) & 1, (corner >> 2) & 1], dtype=np.int64)
        c = (cell + d).astype(np.uint64)
        h = (c[:, 0] * np.uint64(0x9E3779B97F4A7C15)) ^ (c[:, 1] * np.uint64(0xC2B2AE3D27D4EB4F))
        h = (h ^ (c[:, 2] * np.uint64(0x165667B19E3779F9)) ^ seed_u) * np.uint64(0xD6E8FEB86659FD93)
        h ^= h >> np.uint64(32)
        h *= np.uint64(0x94D049BB133111EB)
        h ^= h >> np.uint64(31)
        g = grads[(h % np.uint64(12)).astype(np.intp)]
        rel = f - d.astype(np.float64)
        dot = g[:, 0] * rel[:, 0] + g[:, 1] * rel[:, 1] + g[:, 2] * rel[:, 2]
        weight = np.prod(np.where(d == 1, u, 1.0 - u), axis=1)
        out += weight * dot
    return np.clip(0.5 + 0.5 * out, 0.0, 1.0)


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
    np = _numpy()
    kind = outline["kind"]

    def arc_segments(radius: float, given: float) -> int:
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
    np = _numpy()
    corners, owner, left = points.copy(), np.arange(len(points)), abs(float(amount))
    outward = 1.0 if amount > 0 else -1.0
    while left > 0 and len(corners) > 2:
        edge = np.roll(corners, -1, axis=0) - corners
        length = np.maximum(np.linalg.norm(edge, axis=1, keepdims=True), 1e-300)
        normal = np.stack([edge[:, 1], -edge[:, 0]], axis=1) / length
        move = np.roll(normal, 1, axis=0) + normal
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
        t = va / (va - vb)
        row = np.arange(len(start))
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
        out = np.repeat(base[:, None], 4, axis=1)
        row = np.arange(len(base))
        for k, (du, dv) in enumerate(ring):
            out[row, k, (axis + 1) % 3] -= du
            out[row, k, (axis + 2) % 3] -= dv
        return out

    def bends(cell: Any, slope: Any) -> Any:
        flat, turn = np.ravel_multi_index(tuple(cell.T), cells), unit(slope)
        mean = unit(np.stack([np.bincount(flat, turn[:, k], case.size) for k in range(3)], axis=1))
        out = counts[0, case] > 1
        out.ravel()[flat[np.sum(turn * mean[flat], axis=1) < math.cos(math.radians(20))]] = True
        return out

    def widen(marked: Any) -> Any:
        near = np.zeros(np.array(cells) + 2, dtype=bool)
        for step in np.ndindex(3, 3, 3):
            near[tuple((np.argwhere(marked) + step).T)] = True
        return near[1:-1, 1:-1, 1:-1]

    def overlooked() -> Any:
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
            trimmed = True
            split = split & bends(owner[owner_split], np.repeat(small_slopes[:, None], 4, axis=1)[owner_split])
            continue

        more = np.zeros(cells, dtype=bool)
        whole = owner[~owner_split]
        more[tuple(whole.T)] = counts[0, case[tuple(whole.T)]] != 1
        active = np.argwhere((case > 0) & (case < 255) & ~split)
        tiny = np.argwhere((small > 0) & (small < 255))
        tiny_at = parts[tiny[:, 0]] * detail + tiny[:, 1:]
        lookup = np.full(cells, -1, dtype=np.int64)
        lookup[tuple(active.T)] = np.arange(len(active))
        tiny_lookup = np.full(small.shape, -1, dtype=np.int64)
        tiny_lookup[tuple(tiny.T)] = np.arange(len(tiny))

        def tiny_index(at: Any) -> Any:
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
    offset = np.sum(normal * (point - origin[target] - center[target]), axis=1, keepdims=True)
    strength, axes = np.linalg.eigh(total(normal[:, :, None] * normal[:, None, :]))
    inverse = np.where(strength > 0.1 * strength[:, 2:3], 1 / np.maximum(strength, 1e-12), 0)
    shift = np.einsum("nij,nj,nkj,nk->ni", axes, inverse, axes, total(normal * offset))
    single = number[home] == 1
    length = np.linalg.norm(shift, axis=1, keepdims=True)
    shift = np.where(single[:, None], shift, shift * np.minimum(1, side * 0.1 / np.maximum(length, 1e-12)))
    vertices = origin + np.clip(center + shift, -side * 0.05, side * 1.05)
    place = np.concatenate([active, tiny_at // detail])[home]
    smooth = single & np.all((place > 0) & (place < np.array(cells) - 1), axis=1)
    smooth &= np.linalg.norm(total(normal), axis=1) > 0.95 * number_of
    mean = total(slope_at)[smooth] / number_of[smooth, None]
    step_back = sample(vertices[smooth])[:, None] * mean / np.maximum(np.sum(mean ** 2, axis=1, keepdims=True), 1e-6)
    vertices[smooth] -= np.clip(step_back, -side[smooth] * 0.25, side[smooth] * 0.25)
    return vertices, quads, triangles


def _torn_vertices(quads: Any, triangles: Any, count: int) -> Any:
    np = _numpy()
    before = np.concatenate([np.roll(f, 1, axis=1).ravel() for f in (quads, triangles)])
    here = np.concatenate([f.ravel() for f in (quads, triangles)])
    after = np.concatenate([np.roll(f, -1, axis=1).ravel() for f in (quads, triangles)])
    out, order = np.unique(here * count + after, return_index=True)
    into, back = np.unique(here * count + before, return_index=True)
    if len(out) != len(here) or len(into) != len(here) or np.any(out != into):
        both = np.concatenate([np.setxor1d(out, into), *[k[1:][k[1:] == k[:-1]] for k in
                               (np.sort(here * count + after), np.sort(here * count + before))]])
        return np.unique(np.concatenate([both // count, both % count]))
    following = back[np.searchsorted(into, here * count + after)]
    label, hop = np.arange(len(here)), following
    while np.any(label != label[following]):
        label, hop = np.minimum(label, label[hop]), hop[hop]
    return np.flatnonzero(np.bincount(here[label == np.arange(len(here))], minlength=count) > 1)


class PaintPoints:
    """Surface points for a paint function. All arrays have one row per picture point."""

    def __init__(self, material: str, nodes: list[str], node: Any, pos: Any, normal: Any, shade: Any,
                 corners: Any, weights: Any, sources: Any, source_counts: list[int],
                 has_shade: bool = True) -> None:
        self.material = material
        self.nodes = nodes
        #: World rest position in model units, shape (N, 3).
        self.pos = pos
        #: Unit surface direction, shape (N, 3).
        self.normal = normal
        self._shade = shade
        self._has_shade = bool(has_shade)
        self._node = node
        self._corners = corners
        self._weights = weights
        self._sources = sources
        self._source_counts = source_counts

    @property
    def shade(self) -> Any:
        """Share of the sky hidden by nearby surfaces, 0 to 1, shape (N,)."""
        if not self._has_shade:
            raise ValueError(
                f"s.shade is unavailable for material {self.material!r} when effective rays == 0. "
                "Pass rays=64 (or positive shadow) to paint()."
            )
        return self._shade

    def __len__(self) -> int:
        return len(self.pos)

    def on(self, *nodes: Any) -> Any:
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


_PAINT_BLOCK = 1 << 17
_MAX_SHADE_RAYS = 4096


_PAINT_DICT_KEYS = frozenset({"color", "roughness", "metallic", "height"})


def _paint_colors(
    entry: dict[str, Any],
    table: list[Any],
    painter: dict[str, Any],
    pool: Any,
    material_spec: dict[str, Any],
    pixels_per_unit: float = 1.0,
) -> tuple[Any, Any | None, Any | None, Any | None]:
    np = _numpy()
    tris, b, c, shade, faces, positions, normals, owners, sources = table
    n = len(tris)
    mat_name = entry["material"]
    has_shade = painter["rays"] > 0

    def validate_channel(raw: Any, channel: str, count: int, *, clip_unit: bool = True) -> Any:
        raw_arr = np.asarray(raw)
        if raw_arr.dtype.kind not in ("i", "u", "f"):
            raise ValueError(
                f"The paint function for {mat_name!r} must return real numeric 1D values for {channel!r}, "
                f"got dtype {raw_arr.dtype}"
            )
        arr = np.asarray(raw_arr, dtype=np.float64)
        if arr.ndim != 1 or arr.shape != (count,) or not np.all(np.isfinite(arr)):
            raise ValueError(
                f"The paint function for {mat_name!r} must return finite 1D values for {channel!r} "
                f"with shape ({count},). It returned shape {arr.shape}"
            )
        return np.clip(arr, 0.0, 1.0) if clip_unit else arr

    def paint(rows: Any) -> tuple[Any, Any, dict[str, Any], frozenset[Any] | None]:
        corners = faces[tris[rows]]
        wb, wc = b[rows].astype(np.float64), c[rows].astype(np.float64)
        weights = np.stack([1 - wb - wc, wb, wc], axis=1)
        normal = np.einsum("ij,ijk->ik", weights, normals[corners])
        normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-9)
        s = PaintPoints(mat_name, entry["nodes"], owners[corners[:, 0]],
                        np.einsum("ij,ijk->ik", weights, positions[corners]), normal,
                        shade[rows].astype(np.float64), corners, weights, sources, entry["node_vertices"],
                        has_shade=has_shade)
        result = painter["fn"](s)
        extra_channels: dict[str, Any] = {}
        keys: frozenset[Any] | None = None
        if isinstance(result, dict):
            keys = frozenset(result.keys())
            unknown = sorted(keys - _PAINT_DICT_KEYS, key=repr)
            if unknown:
                bad = ", ".join(repr(k) for k in unknown)
                raise ValueError(
                    f"The paint function for {mat_name!r} returned unknown key(s) {bad}. "
                    "Valid keys are 'color', 'roughness', 'metallic', 'height'"
                )
            if "color" not in result:
                raise ValueError(
                    f"The paint function for {mat_name!r} returned a dict without required key 'color'"
                )
            raw_color = result["color"]
            for channel, clip_unit in (("roughness", True), ("metallic", True), ("height", False)):
                if channel in result:
                    extra_channels[channel] = validate_channel(
                        result[channel], channel, len(s), clip_unit=clip_unit
                    )
        else:
            raw_color = result

        raw_color_arr = np.asarray(raw_color)
        if raw_color_arr.dtype.kind not in ("i", "u", "f"):
            raise ValueError(
                f"The paint function for {mat_name!r} must return real numeric colours, "
                f"got dtype {raw_color_arr.dtype}"
            )
        color = np.asarray(raw_color_arr, dtype=np.float64)
        if color.ndim != 2 or color.shape[0] != len(s) or color.shape[1] not in (3, 4) or not np.all(np.isfinite(color)):
            raise ValueError(
                f"The paint function for {mat_name!r} must return finite colours with shape "
                f"({len(s)}, 3) or ({len(s)}, 4). It returned shape {color.shape}"
            )
        if color.shape[1] == 4 and material_spec["alpha_mode"] == "opaque":
            raise ValueError(
                f"The paint function for {mat_name!r} returned 4-channel RGBA colours, "
                f"but material {mat_name!r} has alpha_mode='opaque'. "
                "Set alpha_mode='mask' or alpha_mode='blend' on the material"
            )
        color = np.clip(color, 0.0, 1.0)
        shaded = color.copy()
        if painter["shadow"] > 0 and has_shade:
            shaded[:, :3] = np.clip(shaded[:, :3] * (1 - painter["shadow"] * s._shade)[:, None], 0.0, 1.0)
        return color, shaded, extra_channels, keys

    if n > _PAINT_BLOCK:
        picks = np.linspace(0, n - 1, 4096).astype(np.int64)
        try:
            probe_color, _, probe_extra, probe_keys = paint(picks)
            probe_channels = probe_color.shape[1]
            blocks = list(pool.map(paint, [slice(at, at + _PAINT_BLOCK) for at in range(0, n, _PAINT_BLOCK)]))
            if all(b_keys == probe_keys and b_color.shape[1] == probe_channels for b_color, _, _, b_keys in blocks):
                blk_ids = picks // _PAINT_BLOCK
                blk_offs = picks % _PAINT_BLOCK

                def gather_picks(arrays: list[Any]) -> Any:
                    out = np.empty((len(picks), *arrays[0].shape[1:]), dtype=arrays[0].dtype)
                    for bi, arr in enumerate(arrays):
                        mask = blk_ids == bi
                        if np.any(mask):
                            out[mask] = arr[blk_offs[mask]]
                    return out

                with np.errstate(all="ignore"):
                    color_diff = float(np.abs(gather_picks([b_color for b_color, _, _, _ in blocks]) - probe_color).max())
                    ok = np.isfinite(color_diff) and color_diff < 1e-6
                    height_scale = max(float(pixels_per_unit), 1e-12)
                    for channel, probe_val in probe_extra.items():
                        if not ok:
                            break
                        sampled = gather_picks([b_extra[channel] for _, _, b_extra, _ in blocks])
                        diff = float(np.abs(sampled - probe_val).max())
                        ok = np.isfinite(diff) and (
                            (diff * height_scale < 1e-6) if channel == "height" else (diff < 1e-6)
                        )
                if ok:
                    merged_extra = {
                        channel: np.concatenate([b_extra[channel] for _, _, b_extra, _ in blocks])
                        for channel in probe_extra
                    }
                    return (
                        np.concatenate([b_shaded for _, b_shaded, _, _ in blocks]),
                        merged_extra.get("roughness"),
                        merged_extra.get("metallic"),
                        merged_extra.get("height"),
                    )
        except Exception:
            pass
    _, shaded, extra, _ = paint(slice(0, n))
    return shaded, extra.get("roughness"), extra.get("metallic"), extra.get("height")


def _bake_paint_normals(
    size: int,
    texels: Any,
    solid_count: int,
    tris: Any,
    wb: Any,
    wc: Any,
    faces: Any,
    positions: Any,
    normals: Any,
    uvs: Any,
    height: Any,
) -> Any:
    np = _numpy()
    normal_pixels = np.empty((size, size, 3), dtype=np.uint8)
    normal_pixels[:, :, 0] = 128
    normal_pixels[:, :, 1] = 128
    normal_pixels[:, :, 2] = 255
    solid_n = min(int(solid_count), len(texels))
    if solid_n <= 0:
        return normal_pixels

    solid_mask = np.zeros((size, size), dtype=bool)
    grid_h = np.zeros((size, size), dtype=np.float64)
    solid_texels = texels[:solid_n]
    solid_sx = (solid_texels % size).astype(np.int64)
    solid_sy = (solid_texels // size).astype(np.int64)
    solid_mask[solid_sy, solid_sx] = True
    grid_h[solid_sy, solid_sx] = np.asarray(height[:solid_n], dtype=np.float64)

    chunk = max(int(_PAINT_BLOCK), 1)
    for start in range(0, solid_n, chunk):
        end = min(start + chunk, solid_n)
        sl = slice(start, end)
        sx = solid_sx[sl]
        sy = solid_sy[sl]
        h_c = np.asarray(height[sl], dtype=np.float64)

        sx_l = np.maximum(sx - 1, 0)
        sx_r = np.minimum(sx + 1, size - 1)
        has_l = (sx > 0) & solid_mask[sy, sx_l]
        has_r = (sx + 1 < size) & solid_mask[sy, sx_r]
        h_l = grid_h[sy, sx_l]
        h_r = grid_h[sy, sx_r]

        sy_u = np.maximum(sy - 1, 0)
        sy_d = np.minimum(sy + 1, size - 1)
        has_u = (sy > 0) & solid_mask[sy_u, sx]
        has_d = (sy + 1 < size) & solid_mask[sy_d, sx]
        h_u = grid_h[sy_u, sx]
        h_d = grid_h[sy_d, sx]

        with np.errstate(all="ignore"):
            dh_dx = np.where(
                has_l & has_r,
                0.5 * (h_r - h_l),
                np.where(has_r, h_r - h_c, np.where(has_l, h_c - h_l, 0.0)),
            )
            dh_dy = np.where(
                has_u & has_d,
                0.5 * (h_d - h_u),
                np.where(has_d, h_d - h_c, np.where(has_u, h_c - h_u, 0.0)),
            )

            corners = faces[tris[sl]]
            p0 = positions[corners[:, 0]].astype(np.float64)
            p1 = positions[corners[:, 1]].astype(np.float64)
            p2 = positions[corners[:, 2]].astype(np.float64)
            uv0 = uvs[corners[:, 0]].astype(np.float64)
            uv1 = uvs[corners[:, 1]].astype(np.float64)
            uv2 = uvs[corners[:, 2]].astype(np.float64)
            e1 = p1 - p0
            e2 = p2 - p0
            d1 = uv1 - uv0
            d2 = uv2 - uv0

            wb_s = wb[sl].astype(np.float64)
            wc_s = wc[sl].astype(np.float64)
            wa_s = 1.0 - wb_s - wc_s
            n = (
                wa_s[:, None] * normals[corners[:, 0]].astype(np.float64)
                + wb_s[:, None] * normals[corners[:, 1]].astype(np.float64)
                + wc_s[:, None] * normals[corners[:, 2]].astype(np.float64)
            )
            n_len = np.linalg.norm(n, axis=1)
            n = n / np.maximum(n_len, 1e-12)[:, None]

            e2xn = np.cross(e2, n)
            nxe1 = np.cross(n, e1)
            det = np.einsum("ij,ij->i", e1, e2xn)
            e_scale = np.linalg.norm(e1, axis=1) * np.linalg.norm(e2, axis=1)
            valid = (n_len >= 1e-12) & np.isfinite(det) & (np.abs(det) > 1e-12 * np.maximum(e_scale, 1e-30))
            safe_det = np.where(valid, det, 1.0)[:, None]
            gu = (d1[:, 0:1] * e2xn + d2[:, 0:1] * nxe1) / safe_det
            gv = (d1[:, 1:2] * e2xn + d2[:, 1:2] * nxe1) / safe_det
            g_scale = np.maximum(np.linalg.norm(gu, axis=1), np.linalg.norm(gv, axis=1))
            valid &= np.isfinite(g_scale)

            raw_sx = -g_scale * dh_dx
            raw_sy = g_scale * dh_dy
            valid &= np.isfinite(raw_sx) & np.isfinite(raw_sy)
            sx_n = np.where(valid, raw_sx, 0.0)
            sy_n = np.where(valid, raw_sy, 0.0)
            peak = np.maximum(np.maximum(np.abs(sx_n), np.abs(sy_n)), 1.0)
            ux = sx_n / peak
            uy = sy_n / peak
            uz = 1.0 / peak
            inv_len = 1.0 / np.sqrt(ux * ux + uy * uy + uz * uz)
            nx = ux * inv_len
            ny = uy * inv_len
            nz = uz * inv_len

            r_u8 = np.floor(np.clip(nx * 0.5 + 0.5, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
            g_u8 = np.floor(np.clip(ny * 0.5 + 0.5, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
            b_u8 = np.maximum(
                np.floor(np.clip(nz * 0.5 + 0.5, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8),
                np.uint8(128),
            )
        normal_pixels[sy, sx, 0] = r_u8
        normal_pixels[sy, sx, 1] = g_u8
        normal_pixels[sy, sx, 2] = b_u8

    total_n = len(texels)
    for start in range(solid_n, total_n, chunk):
        end = min(start + chunk, total_n)
        sl = slice(start, end)
        rest_corners = faces[tris[sl]]
        wb_r = wb[sl].astype(np.float64)
        wc_r = wc[sl].astype(np.float64)
        wa_r = 1.0 - wb_r - wc_r
        uv_rest = (
            wa_r[:, None] * uvs[rest_corners[:, 0]].astype(np.float64)
            + wb_r[:, None] * uvs[rest_corners[:, 1]].astype(np.float64)
            + wc_r[:, None] * uvs[rest_corners[:, 2]].astype(np.float64)
        )
        cx = np.clip(np.floor(uv_rest[:, 0]).astype(np.int64), 0, size - 1)
        cy = np.clip(np.floor(uv_rest[:, 1]).astype(np.int64), 0, size - 1)
        matched = np.zeros(len(cx), dtype=bool)
        src_x = np.zeros(len(cx), dtype=np.int64)
        src_y = np.zeros(len(cx), dtype=np.int64)
        for dx, dy in (
            (0, 0), (1, 0), (-1, 0), (0, 1), (0, -1),
            (1, 1), (-1, 1), (1, -1), (-1, -1),
        ):
            missing = ~matched
            if not np.any(missing):
                break
            nx_i = cx[missing] + dx
            ny_i = cy[missing] + dy
            in_bounds = (nx_i >= 0) & (nx_i < size) & (ny_i >= 0) & (ny_i < size)
            hit = np.zeros(len(nx_i), dtype=bool)
            if np.any(in_bounds):
                hit[in_bounds] = solid_mask[ny_i[in_bounds], nx_i[in_bounds]]
            if np.any(hit):
                miss_idx = np.flatnonzero(missing)[hit]
                matched[miss_idx] = True
                src_x[miss_idx] = nx_i[hit]
                src_y[miss_idx] = ny_i[hit]
        if np.any(matched):
            rest_texels = texels[sl][matched]
            rx = (rest_texels % size).astype(np.int64)
            ry = (rest_texels // size).astype(np.int64)
            normal_pixels[ry, rx] = normal_pixels[src_y[matched], src_x[matched]]

    return normal_pixels


def _encode_png(pixels: Any) -> bytes:
    np = _numpy()
    if pixels.ndim != 3 or pixels.shape[2] not in (3, 4):
        raise ValueError(f"PNG pixels must have shape (H, W, 3) or (H, W, 4), got {pixels.shape}")
    height, width, channels = pixels.shape
    color_type = 2 if channels == 3 else 6
    delta = pixels.copy()
    delta[1:] = pixels[1:] - pixels[:-1]
    rows = np.concatenate([np.full((height, 1), 2, dtype=np.uint8), delta.reshape(height, -1)], axis=1)

    def chunk(kind: bytes, data: bytes) -> bytes:
        return len(data).to_bytes(4, "big") + kind + data + zlib.crc32(kind + data).to_bytes(4, "big")

    header = width.to_bytes(4, "big") + height.to_bytes(4, "big") + bytes([8, color_type, 0, 0, 0])
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows.tobytes(), 6)) + chunk(b"IEND", b"")


class Model(_BuilderMixin):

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
            "max_penetration": None,
            "allow_coplanar": False,
            "coplanar_min_area": 4.0,
            "target_height": float(target_height_m) * unit_mult if target_height_m > 0.0 else 0.0,
            "height_tol": 0.05 * unit_mult,
            "contact_tolerance": 0.001 * unit_mult,
            "pair_expectations": [],
            "floating_allowed": [],
            "allow_hidden": [],
        }

    def _check_material(self, material: str, context: str) -> str:
        name = str(material)
        if name and not any(m["name"] == name for m in self._materials):
            raise ValueError(f"{context}: unknown material {name!r}")
        return name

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
        opacity: float = 1.0,
        alpha_mode: str = "opaque",
        alpha_cutoff: float = 0.5,
    ) -> str:
        op = _finite_float(opacity, f"material {name!r}.opacity")
        if not 0.0 <= op <= 1.0:
            raise ValueError(f"material {name!r}: opacity must be in [0, 1], got {op}")
        am = str(alpha_mode)
        if am not in _VALID_ALPHA_MODES:
            raise ValueError(
                f"material {name!r}: invalid alpha_mode {alpha_mode!r}, expected 'opaque', 'mask', or 'blend'"
            )
        ac = _finite_float(alpha_cutoff, f"material {name!r}.alpha_cutoff")
        if not 0.0 <= ac <= 1.0:
            raise ValueError(f"material {name!r}: alpha_cutoff must be in [0, 1], got {ac}")
        self._materials.append({
            "name": str(name),
            "base_hex": str(color),
            "metallic": _finite_float(metallic, f"material {name!r}.metallic"),
            "roughness": _finite_float(roughness, f"material {name!r}.roughness"),
            "clearcoat": _finite_float(clearcoat, f"material {name!r}.clearcoat"),
            "clearcoat_roughness": _finite_float(clearcoat_roughness, f"material {name!r}.clearcoat_roughness"),
            "emissive_hex": str(emissive),
            "emissive_strength": _finite_float(emissive_strength, f"material {name!r}.emissive_strength"),
            "opacity": op,
            "alpha_mode": am,
            "alpha_cutoff": ac,
            "double_sided": bool(double_sided),
        })
        return str(name)

    def paint(
        self, material: str, fn: Callable[[PaintPoints], Any], *, size: int = 2048,
        shadow: float = 0.5, shadow_reach: float | None = None, rays: int | None = None,
        shadow_exclude: Sequence[Any] | None = None, shadow_self_only: bool = False,
    ) -> "Model":
        """Colour every mesh that uses `material` with a numpy function of position.

        The engine unwraps the finished meshes into one picture of `size` by `size` pixels. `fn` receives a
        `PaintPoints` and returns sRGB colours in [0, 1] with shape (N, 3), straight sRGBA colours with
        shape (N, 4) for materials with `alpha_mode="mask"` or `"blend"`, or a dict with required `"color"`
        ((N, 3) or (N, 4)) and optional 1D arrays of shape (N,) for linear `"roughness"` and `"metallic"` in
        [0, 1] and unclamped `"height"` in model units (positive raises the surface). When `"height"` is
        present, the SDK bakes a linear RGB8 `normal_png` in Bloody's PBR tangent frame. Omitting `"height"`
        emits no normal map. Large pictures call `fn` from several threads with blocks of points. Creases
        and contact areas darken RGB by up to `shadow` and leave alpha, roughness, metallic, and height
        unchanged. `shadow_reach` is the longest shadow distance in model units. The default is 12 percent
        of the model diagonal. `rays` sets the ambient-occlusion ray count per texel. When `rays` is `None`,
        the SDK casts 64 rays if `shadow > 0` and 0 rays if `shadow == 0`. Reading `s.shade` requires a
        positive ray count, so pass `rays=64` when `shadow=0`. Painting runs when the model is saved, drawn,
        exported, or pushed, and again after a mesh or material changes.
        """
        entry = next((m for m in self._materials if m["name"] == material), None)
        if entry is None:
            raise KeyError(material)
        shadow_val = _finite_float(shadow, "shadow")
        if not 0.0 <= shadow_val <= 1.0:
            raise ValueError(f"shadow must be in [0, 1], got {shadow!r}")
        if rays is None:
            effective_rays = 64 if shadow_val > 0.0 else 0
        else:
            if isinstance(rays, bool):
                raise ValueError(f"rays must be an integer in [0, {_MAX_SHADE_RAYS}], got {rays!r}")
            try:
                effective_rays = operator.index(rays)
            except TypeError as exc:
                raise ValueError(f"rays must be an integer in [0, {_MAX_SHADE_RAYS}], got {rays!r}") from exc
            if not 0 <= effective_rays <= _MAX_SHADE_RAYS:
                raise ValueError(f"rays must be in [0, {_MAX_SHADE_RAYS}], got {rays!r}")
        exclude = [str(getattr(n, "id", n)) for n in (shadow_exclude or ())]
        paint_spec: dict[str, Any] = {"size": int(size)}
        if exclude:
            paint_spec["shadow_exclude"] = exclude
        if shadow_self_only:
            paint_spec["shadow_self_only"] = True
        entry["paint"] = paint_spec
        self._painters[material] = {
            "fn": fn,
            "shadow": shadow_val,
            "reach": None if shadow_reach is None else _finite_float(shadow_reach, "shadow_reach"),
            "rays": effective_rays,
            "shadow_exclude": exclude,
            "shadow_self_only": bool(shadow_self_only),
        }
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
        if not isinstance(geometry, dict) or geometry.get("kind") not in _VALID_GEOMETRY_KINDS:
            kind = geometry.get("kind") if isinstance(geometry, dict) else type(geometry).__name__
            raise ValueError(f"prototype {name!r}: invalid geometry kind {kind!r}")
        mat_name = self._check_material(material or "", f"prototype {name!r}")
        spec: dict[str, Any] = {
            "id": str(name),
            "geometry": dict(geometry),
            "modifiers": [dict(m) for m in (modifiers or [])],
            "material": mat_name,
            "smooth": bool(smooth),
            "auto_smooth_deg": _finite_float(auto_smooth_deg, f"prototype {name!r}.auto_smooth_deg"),
        }
        self._prototypes.append(spec)
        return str(name)

    def audit_config(
        self, *, floor_tol: float | None = None, max_penetration: float | None = None,
        contact_tolerance: float | None = None, target_height: float | None = None,
        height_tol: float | None = None, allow_coplanar: bool | None = None,
        coplanar_min_area: float | None = None,
        require_floor_contact: bool | None = None,
        expected_components: int | None = None,
    ) -> "Model":
        """Set audit distances in model units and coplanar area in square millimeters."""
        for key, value in {
            "floor_tol": floor_tol, "max_penetration": max_penetration,
            "contact_tolerance": contact_tolerance, "target_height": target_height,
            "height_tol": height_tol, "coplanar_min_area": coplanar_min_area,
        }.items():
            if value is not None:
                self._audit[key] = _finite_float(value, key)
        if allow_coplanar is not None:
            self._audit["allow_coplanar"] = bool(allow_coplanar)
        if require_floor_contact is not None:
            self._audit["require_floor_contact"] = bool(require_floor_contact)
        if expected_components is not None:
            ec = int(expected_components)
            if ec < 0:
                raise ValueError("expected_components must not be negative")
            self._audit["expected_components"] = ec
        return self

    def _pair(
        self, a: Any, b: Any, kind: str, distance: float, *,
        clip: str = "", windows: Sequence[tuple[float, float]] | None = None,
    ) -> "Model":
        entry: dict[str, Any] = {
            "a": str(getattr(a, "id", a)),
            "b": str(getattr(b, "id", b)),
            "kind": kind,
            "distance": _finite_float(distance, "distance"),
        }
        if clip:
            entry["clip"] = str(clip)
        if windows is not None:
            entry["windows"] = [
                {"from": _finite_float(w[0], "window.from"), "to": _finite_float(w[1], "window.to")}
                for w in windows
            ]
        self._audit["pair_expectations"].append(entry)
        return self

    def expect_contact(
        self, a: Any, b: Any, max_gap: float | None = None, *,
        clip: str = "", windows: Sequence[tuple[float, float]] | None = None,
    ) -> "Model":
        gap = self._audit["contact_tolerance"] if max_gap is None else _finite_float(max_gap, "max_gap")
        return self._pair(a, b, "contact", gap, clip=clip, windows=windows)

    def expect_clearance(
        self, a: Any, b: Any, min_gap: float, *,
        clip: str = "", windows: Sequence[tuple[float, float]] | None = None,
    ) -> "Model":
        return self._pair(a, b, "clearance", _finite_float(min_gap, "min_gap"), clip=clip, windows=windows)

    def allow_intersection(
        self, a: Any, b: Any, max_depth: float, visible_mm2: float = 0.0, *,
        clip: str = "", windows: Sequence[tuple[float, float]] | None = None,
    ) -> "Model":
        """Approve an overlap of up to `max_depth` at rest, in model units.

        `a` and `b` may each be a node handle, node ID, glob pattern, or a sequence of them.
        Parts on the same joint or on neighbouring joints need no approval for an overlap at rest. Use this for
        parts further apart, or for parts that only meet in motion. The two parts may also slide deeper into
        each other in motion, as long as it stays out of sight. The sweep fails when a clip pushes a visible
        patch of one part into the other. Fix that first. Pass `visible_mm2` only for a patch you have looked
        at and want, such as an elbow pressing into a cuff.
        """
        depth = _finite_float(max_depth, "max_depth")
        vis = _finite_float(visible_mm2, "visible_mm2")
        if depth <= 0.0 or vis < 0.0:
            raise ValueError("max_depth must be above zero and visible_mm2 must not be negative")

        def expand(item: Any) -> list[str]:
            if isinstance(item, (str, bytes)) or isinstance(item, NodeHandle):
                return [str(getattr(item, "id", item))]
            if isinstance(item, Iterable):
                out = [str(getattr(x, "id", x)) for x in item]
                if not out:
                    raise ValueError("allow_intersection requires at least one node ID or pattern")
                return out
            return [str(getattr(item, "id", item))]

        for na in expand(a):
            for nb in expand(b):
                self._pair(na, nb, "seated", depth, clip=clip, windows=windows)
                if vis:
                    self._audit["pair_expectations"][-1]["visible_mm2"] = vis
        return self

    def allow_detached(self, a: Any) -> "Model":
        self._audit["floating_allowed"].append(str(getattr(a, "id", a)))
        return self

    def allow_hidden(self, node_id: Any) -> "Model":
        self._audit["allow_hidden"].append(str(getattr(node_id, "id", node_id)))
        return self

    def sweep_config(
        self, *, enabled: bool = True, mode: str = "full", pose_samples: int = 16, seed: int = 1,
        combined_scale: float = 0.7, max_delta_penetration_mm: float | None = None, proxy_tris: int = 20000,
        clip_fps_divisor: int = 2, slide_tol_mm: float = 2, stretch_max: float = 1.6, stretch_min: float = 0.6,
    ) -> "Model":
        if mode not in ("full", "clips"):
            raise ValueError(f"sweep_config: mode must be 'full' or 'clips', got {mode!r}")
        max_dp = None if max_delta_penetration_mm is None else _finite_float(
            max_delta_penetration_mm, "max_delta_penetration_mm"
        )
        self._audit["sweep"] = {
            "enabled": bool(enabled),
            "mode": str(mode),
            "pose_samples": int(pose_samples),
            "seed": int(seed),
            "combined_scale": _finite_float(combined_scale, "combined_scale"),
            "max_delta_penetration_mm": max_dp,
            "proxy_tris": int(proxy_tris),
            "clip_fps_divisor": int(clip_fps_divisor),
            "slide_tol_mm": _finite_float(slide_tol_mm, "slide_tol_mm"),
            "stretch_max": _finite_float(stretch_max, "stretch_max"),
            "stretch_min": _finite_float(stretch_min, "stretch_min"),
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
            "rod_anchor": rod_anchor, "axis": _vec3(axis, "piston.axis")})
        return self

    def drive(
        self,
        joint: Any,
        source_or_terms: Any,
        ratio: float = 1.0,
        *,
        offset: float = 0.0,
    ) -> "Model":
        """Couple a hinge or slide joint linearly to one or more source joints.

        `source_or_terms` may be a single joint ID/handle (weighted by `ratio`), a dict
        `{source: ratio}`, or a sequence of `(source, ratio)` tuples or `{"source", "ratio"}` dicts.
        Evaluated as `follower = offset + sum(term.ratio * source_value)`.
        """
        joint_id = str(getattr(joint, "id", joint))
        if not joint_id:
            raise ValueError("drive requires a non-empty joint ID")
        terms: list[dict[str, Any]] = []
        if isinstance(source_or_terms, (str, NodeHandle)):
            src = str(getattr(source_or_terms, "id", source_or_terms))
            if not src:
                raise ValueError("drive requires a non-empty source joint ID")
            terms.append({"source": src, "ratio": _finite_float(ratio, "drive.ratio")})
        elif isinstance(source_or_terms, dict):
            for k, v in source_or_terms.items():
                src = str(getattr(k, "id", k))
                if not src:
                    raise ValueError("drive requires non-empty source joint IDs")
                terms.append({"source": src, "ratio": _finite_float(v, f"drive.{src}.ratio")})
        elif isinstance(source_or_terms, Iterable):
            for item in source_or_terms:
                if isinstance(item, dict):
                    src = str(getattr(item["source"], "id", item["source"]))
                    r = _finite_float(item.get("ratio", 1.0), f"drive.{src}.ratio")
                else:
                    src = str(getattr(item[0], "id", item[0]))
                    r = _finite_float(item[1], f"drive.{src}.ratio")
                if not src:
                    raise ValueError("drive requires non-empty source joint IDs")
                terms.append({"source": src, "ratio": r})
        else:
            raise ValueError(f"Invalid drive terms {source_or_terms!r}")
        if not terms:
            raise ValueError("drive requires at least one source term")
        self._rig.setdefault("drivers", []).append({
            "joint": joint_id,
            "terms": terms,
            "offset": _finite_float(offset, "drive.offset"),
        })
        return self

    def _fitting(self, name: str) -> tuple[NodeHandle, NodeHandle]:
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

    def hose(
        self, id: str, start: str, end: str, radius: float, material: str, *,
        start_tangent: Vec3Like, end_tangent: Vec3Like, slack: float = 0.0,
        helpers: int = 4, segs: int = 18, fittings: str | None = None,
        bow: Vec3Like | None = None,
    ) -> NodeHandle:
        """Hang a flexible hose between two fittings on joints, and drive it in every pose.

        `start` and `end` name a node or a socket, such as `"Chest/feed"`. Both tangents point along the hose from
        start to end, in the coordinates of their fitting. The hose bows between them using a two-segment cubic
        Hermite centerline and keeps its length when the fittings move. `slack` makes it longer than the default
        curve by that share, so that it does not stretch when the fittings part. `bow` optionally sets the world
        transverse bow direction. `fittings` names a material for a collar at each end. The method adds `helpers`
        joints.
        """
        np = _numpy()
        if helpers < 1:
            raise ValueError(f"Hose {id!r} needs at least one helper joint")
        rad_f = _finite_float(radius, f"hose {id!r}.radius")
        if rad_f <= 0.0:
            raise ValueError(f"Hose {id!r} radius must be positive")
        slack_f = _finite_float(slack, f"hose {id!r}.slack")
        self._check_material(material, f"hose {id!r}")
        if fittings is not None:
            self._check_material(fittings, f"hose {id!r}.fittings")
        st = _vec3(start_tangent, f"hose {id!r}.start_tangent")
        et = _vec3(end_tangent, f"hose {id!r}.end_tangent")
        st_arr = np.array([st["x"], st["y"], st["z"]], dtype=np.float64)
        et_arr = np.array([et["x"], et["y"], et["z"]], dtype=np.float64)
        if np.linalg.norm(st_arr) <= 1e-8:
            raise ValueError(f"Hose {id!r} has a degenerate start_tangent at fitting {start!r}")
        if np.linalg.norm(et_arr) <= 1e-8:
            raise ValueError(f"Hose {id!r} has a degenerate end_tangent at fitting {end!r}")
        bow_arr = None
        if bow is not None:
            bv = _vec3(bow, f"hose {id!r}.bow")
            bow_arr = np.array([bv["x"], bv["y"], bv["z"]], dtype=np.float64)
            if np.linalg.norm(bow_arr) <= 1e-8:
                raise ValueError(f"Hose {id!r} bow must be non-zero")

        first, first_joint = self._fitting(start)
        last, last_joint = self._fitting(end)
        joint_world, a, b = (self.world_matrix(name) for name in (first_joint.id, start, end))
        A = a[:3, 3].astype(np.float64)
        B = b[:3, 3].astype(np.float64)
        delta = B - A
        gap = float(np.linalg.norm(delta))
        if not np.isfinite(gap) or gap <= 1e-8:
            raise ValueError(f"Hose {id!r} fittings {start!r} and {end!r} coincide (zero distance)")
        C = delta / gap

        t0_raw = a[:3, :3] @ st_arr
        t1_raw = b[:3, :3] @ et_arr
        t0_len, t1_len = float(np.linalg.norm(t0_raw)), float(np.linalg.norm(t1_raw))
        if not np.all(np.isfinite(t0_raw)) or t0_len <= 1e-8:
            raise ValueError(f"Hose {id!r} has a degenerate transformed start_tangent at fitting {start!r}")
        if not np.all(np.isfinite(t1_raw)) or t1_len <= 1e-8:
            raise ValueError(f"Hose {id!r} has a degenerate transformed end_tangent at fitting {end!r}")
        T0 = t0_raw / t0_len
        T1 = t1_raw / t1_len

        def perp(v: Any, axis_v: Any) -> Any:
            return v - float(np.dot(v, axis_v)) * axis_v

        N = None
        if bow_arr is not None:
            p = perp(bow_arr, C)
            ln = float(np.linalg.norm(p))
            N = p / ln if ln > 1e-6 else bow_arr / float(np.linalg.norm(bow_arr))
        if N is None:
            for cand in (
                perp(T0 - T1, C),
                np.cross(C, T0 + T1),
                perp(np.array([0.0, -1.0, 0.0]), C),
                perp(np.array([1.0, 0.0, 0.0]), C),
                perp(np.array([0.0, 0.0, 1.0]), C),
            ):
                ln = float(np.linalg.norm(cand))
                if ln > 1e-5:
                    N = cand / ln
                    break

        tm_raw = C - 0.25 * (T0 + T1)
        tm_len = float(np.linalg.norm(tm_raw))
        Tm = tm_raw / tm_len if tm_len > 1e-6 else C

        u = np.linspace(0.0, 1.0, 33)[:, None]
        h01 = u * u * (3.0 - 2.0 * u)
        h10 = u * (1.0 - u) ** 2
        h11 = -u * u * (1.0 - u)
        mid_ab = 0.5 * (A + B)

        def sample_curve(h_val: float, m_val: float) -> tuple[Any, Any]:
            M = mid_ab + h_val * N
            seg1 = A + (M - A) * h01 + (m_val * T0) * h10 + (m_val * Tm) * h11
            seg2 = M + (B - M) * h01 + (m_val * Tm) * h10 + (m_val * T1) * h11
            pts = np.concatenate([seg1, seg2[1:]], axis=0)
            arc = np.concatenate([[0.0], np.cumsum(np.linalg.norm(np.diff(pts, axis=0), axis=1))])
            return pts, arc

        def arc_len(h_val: float, m_val: float) -> float:
            return float(sample_curve(h_val, m_val)[1][-1])

        base_len = arc_len(0.0, 0.5 * gap)
        L = base_len * (1.0 + max(slack_f, 0.0))
        m_val = 0.5 * L

        phi = 0.5 * (math.sqrt(5.0) - 1.0)
        ga, gb = -0.5 * L, 0.5 * L
        gc = gb - phi * (gb - ga)
        gd = ga + phi * (gb - ga)
        fc, fd = arc_len(gc, m_val), arc_len(gd, m_val)
        for _ in range(20):
            if fc < fd:
                gb, gd, fd = gd, gc, fc
                gc = gb - phi * (gb - ga)
                fc = arc_len(gc, m_val)
            else:
                ga, gc, fc = gc, gd, fd
                gd = ga + phi * (gb - ga)
                fd = arc_len(gd, m_val)
        h_min = 0.5 * (ga + gb)
        min_len = arc_len(h_min, m_val)

        if min_len > L:
            if arc_len(h_min, 0.0) > L:
                h_min = 0.0
            m_lo, m_hi = 0.0, m_val
            for _ in range(20):
                m_mid = 0.5 * (m_lo + m_hi)
                if arc_len(h_min, m_mid) <= L:
                    m_lo = m_mid
                else:
                    m_hi = m_mid
            m_val = m_lo
            min_len = arc_len(h_min, m_val)

        if min_len >= L:
            h_sol = h_min
        else:
            lo = h_min
            step = max(0.25 * L, 1e-4)
            hi = lo + step
            for _ in range(16):
                if arc_len(hi, m_val) >= L:
                    break
                lo = hi
                step *= 2.0
                hi = lo + step
            for _ in range(24):
                mid = 0.5 * (lo + hi)
                if arc_len(mid, m_val) < L:
                    lo = mid
                else:
                    hi = mid
            h_sol = 0.5 * (lo + hi)

        points, along = sample_curve(h_sol, m_val)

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
        tube = self.tube(id, path, rad_f, material, segs=segs, segs_per_span=2)
        rigid_len = min(rad_f, 0.5 * float(along[-1]) / (helpers + 1))
        tube.skin_path([first_joint.id, *names, last_joint.id], anchors=[0, *anchors, 1], blend=1.0,
                       rigid_start_len=rigid_len, rigid_end_len=rigid_len,
                       hose_driver=hose_driver(start, end, start_tangent, end_tangent, names, anchors, slack_f, bow=bow))
        if fittings is not None:
            for node, name, tangent, label in ((first, start, st_arr, "Start"), (last, end, et_arr, "End")):
                socket_name = name.partition("/")[2]
                sockets = [k for k in node._data.get("sockets", []) if k["name"] == socket_name]
                holder = node.group(f"{stem}{label}{suffix}")
                if sockets:
                    holder._data.update({k: sockets[0][k] for k in ("pos", "rot_deg", "scale")})
                ray = tangent / np.linalg.norm(tangent) * rad_f * 1.3
                holder.rod(f"{stem}{label}Collar{suffix}", tuple((-ray).tolist()), tuple(ray.tolist()), rad_f * 1.4, fittings,
                           bevel=rad_f * 0.2)
        return tube

    def _joint_values(self, values: dict[str, Any]) -> list[dict[str, Any]]:
        slides = {n["id"] for n in self._nodes if n.get("joint", {}).get("kind") == "slide"}
        result = []
        for name, value in values.items():
            if isinstance(value, dict):
                unknown = set(value) - _JOINT_VALUE_KEYS
                if unknown:
                    raise ValueError(
                        f"Joint {name!r} has unknown field(s) {sorted(unknown)}; "
                        f"expected keys in {sorted(_JOINT_VALUE_KEYS)}"
                    )
                fields = dict(value)
                if "deg" in fields:
                    fields["deg"] = _finite_float(fields["deg"], f"joint {name!r}.deg")
            elif isinstance(value, (int, float)) and not isinstance(value, bool):
                val = _finite_float(value, f"joint {name!r}")
                fields = {"offset": (val, 0.0, 0.0)} if name in slides else {"deg": val}
            else:
                fields = {"rot_deg": value}
            for key in ("rot_deg", "offset"):
                if key in fields:
                    raw = fields[key]
                    if isinstance(raw, dict):
                        fields[key] = _vec3((raw["x"], raw["y"], raw["z"]), f"joint {name!r}.{key}")
                    else:
                        fields[key] = _vec3(raw, f"joint {name!r}.{key}")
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

    def _paint(self, bin_path: str | os.PathLike[str] | None = None) -> None:
        if not self._painters:
            return
        shapes = {**self._plain_dict(), "poses": [], "clips": [], "rig": {}, "audit": {},
                  "nodes": [{k: v for k, v in n.items() if k != "skin"} for n in self._nodes]}
        text = json.dumps(shapes, separators=(",", ":"), allow_nan=False)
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
                    cmd.extend(["--shade", name, str(painter["rays"]), str((painter["reach"] or 0) * unit)])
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
                uvs = take(v, "<f4", 2)
                solid_count = int(entry["solid_count"])
                pixels_per_unit = float(entry["texels_per_m"]) * unit
                target = next(m for m in self._materials if m["name"] == entry["material"])
                color, roughness, metallic, height = _paint_colors(
                    entry, table, self._painters[entry["material"]], pool, target, pixels_per_unit
                )
                size = entry["size"]
                channels = color.shape[1]
                pixels = np.empty((size * size, channels), dtype=np.uint8)
                if channels == 3:
                    pixels[:] = np.round(color.mean(axis=0) * 255).astype(np.uint8)
                else:
                    pixels[:, :3] = np.round(color[:, :3].mean(axis=0) * 255).astype(np.uint8)
                    pixels[:, 3] = 0
                pixels[texels] = np.round(color * 255).astype(np.uint8)
                color_png = pool.submit(_encode_png, pixels.reshape(size, size, channels))
                mr_png = None
                if roughness is not None or metallic is not None:
                    if roughness is None:
                        roughness = np.full(n, np.clip(float(target["roughness"]), 0.0, 1.0), dtype=np.float64)
                    if metallic is None:
                        metallic = np.full(n, np.clip(float(target["metallic"]), 0.0, 1.0), dtype=np.float64)
                    mr_pixels = np.empty((size * size, 3), dtype=np.uint8)
                    mr_pixels[:, 0] = 255
                    mr_pixels[:, 1] = np.round(roughness.mean() * 255).astype(np.uint8)
                    mr_pixels[:, 2] = np.round(metallic.mean() * 255).astype(np.uint8)
                    mr_pixels[texels, 1] = np.round(roughness * 255).astype(np.uint8)
                    mr_pixels[texels, 2] = np.round(metallic * 255).astype(np.uint8)
                    mr_png = pool.submit(_encode_png, mr_pixels.reshape(size, size, 3))
                normal_png = None
                if height is not None:
                    tris, wb, wc, _, faces, positions, normals, _, _ = table
                    normal_pixels = _bake_paint_normals(
                        size, texels, solid_count, tris, wb, wc, faces, positions, normals, uvs, height
                    )
                    normal_png = pool.submit(_encode_png, normal_pixels)
                encoding.append((entry, target, color_png, mr_png, normal_png))
                self.paint_info[entry["material"]] = {
                    "size": size, "charts": entry["charts"], "coverage": round(n / size ** 2, 3),
                    "pixels_per_unit": round(pixels_per_unit, 3), "nodes": entry["nodes"]}
            for entry, target, color_png, mr_png, normal_png in encoding:
                painter_cfg = self._painters[entry["material"]]
                paint_spec: dict[str, Any] = {
                    "size": entry["size"],
                    "layout": entry["layout"],
                    "png": base64.b64encode(color_png.result()).decode(),
                }
                if mr_png is not None:
                    paint_spec["metallic_roughness_png"] = base64.b64encode(mr_png.result()).decode()
                if normal_png is not None:
                    paint_spec["normal_png"] = base64.b64encode(normal_png.result()).decode()
                if painter_cfg["shadow_exclude"]:
                    paint_spec["shadow_exclude"] = list(painter_cfg["shadow_exclude"])
                if painter_cfg["shadow_self_only"]:
                    paint_spec["shadow_self_only"] = True
                target["paint"] = paint_spec
        self._painted_key = key

    def _vertices(self, ids: Sequence[str], bin_path: str | os.PathLike[str] | None = None) -> dict[str, dict[str, Any]]:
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
            path.write_text(json.dumps(doc, separators=(",", ":"), allow_nan=False), encoding="utf-8")
            result = _run_cli_json([binary, "vertices", str(path), *(a for i in ids for a in ("--node", i))])
        return {entry["node"]: entry for entry in result["nodes"]}

    def _plain_dict(self) -> dict[str, Any]:
        doc = self.to_dict()

        def plain_paint(p: dict[str, Any]) -> dict[str, Any]:
            out: dict[str, Any] = {"size": p["size"]}
            if p.get("shadow_exclude"):
                out["shadow_exclude"] = list(p["shadow_exclude"])
            if p.get("shadow_self_only"):
                out["shadow_self_only"] = True
            return out

        doc["materials"] = [
            {**m, "paint": plain_paint(m["paint"])} if "paint" in m else m
            for m in self._materials
        ]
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
            return json.dumps(self.to_dict(), separators=(",", ":"), allow_nan=False)
        return json.dumps(self.to_dict(), indent=indent, allow_nan=False)

    def save(self, path: str | os.PathLike[str], indent: int | None = None, *,
             bin_path: str | os.PathLike[str] | None = None) -> pathlib.Path:
        out = pathlib.Path(path)
        out.unlink(missing_ok=True)
        self._paint(bin_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(self.to_json(indent=indent), encoding="utf-8")
        return out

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
                doc.write_text(json.dumps(self._plain_dict(), separators=(",", ":"), allow_nan=False), encoding="utf-8")
            return _run_cli_json([binary, command, str(doc), *args], failed_ok)

    def validate(self, bin_path: str | os.PathLike[str] | None = None) -> dict[str, Any]:
        return self._cli("validate", bin_path=bin_path, failed_ok=True)

    def rig_info(self, bin_path: str | os.PathLike[str] | None = None) -> dict[str, Any]:
        return self._cli("rig-info", bin_path=bin_path)

    def fit_limits(
        self, margin_deg: float = 0.0, joints: Sequence[str] | None = None, *,
        lock_unused: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, str]:
        """Set each joint's limits to the range that the poses and clips use, plus `margin_deg` on moved sides.

        Call it after the last clip. It covers splines, IK and foot plants between the keys. Joints that no
        pose or clip moves keep their limits unless `lock_unused=True`, and joints left out of `joints` are
        never modified. Authored hard limits are never widened unless fixing a `pose_limits` violation, and an
        unused `0` boundary is never pushed past `0`. Slides get no margin.
        """
        margin = _finite_float(margin_deg, "margin_deg")
        if margin < 0.0:
            raise ValueError("margin_deg must not be negative")
        specs = {n["id"]: n["joint"] for n in self._nodes if n.get("joint")}
        allowed = None if joints is None else set(joints)
        unknown = (allowed or set()) - set(specs)
        if unknown:
            raise ValueError(f"Unknown joints {sorted(unknown)}")
        selected = set(specs) if joints is None else set(joints)
        authored = {
            jid: {
                **spec,
                "swing_min_deg": dict(spec["swing_min_deg"]),
                "swing_max_deg": dict(spec["swing_max_deg"]),
            }
            for jid, spec in specs.items()
        }
        used: list[dict[str, Any]] = []
        info: dict[str, Any] = {}
        for last in (False, False, True):
            info = self._cli("rig-info", bin_path=bin_path, failed_ok=True)
            errors = [i for i in info["issues"] if i["severity"] == "error" and not i["passed"]]
            unfixable = [
                i for i in errors
                if i["name"] != "pose_limits"
                or i["detail"].partition(" leaves its limits ")[0] not in selected
            ]
            widen = bool(errors) and not unfixable
            if unfixable or (errors and last):
                raise RuntimeError("Fix these before fitting limits: " + " ".join(i["detail"] for i in (unfixable or errors)))
            used = [fit for fit in info["used"] if fit["joint"] in selected]
            for fit in used:
                jid = fit["joint"]
                self._fit_joint(specs[jid], authored[jid], fit, margin, widen)
            if not widen:
                break
        if lock_unused:
            moved = {fit["joint"] for fit in info.get("used", [])}
            for jid in selected - moved:
                spec = specs[jid]
                kind = spec.get("kind")
                if kind == "hinge":
                    spec["min_deg"] = 0.0
                    spec["max_deg"] = 0.0
                elif kind == "slide":
                    spec["min"] = 0.0
                    spec["max"] = 0.0
                elif kind == "ball":
                    spec["swing_min_deg"] = {"x": 0.0, "y": 0.0}
                    spec["swing_max_deg"] = {"x": 0.0, "y": 0.0}
                    spec["twist_min_deg"] = 0.0
                    spec["twist_max_deg"] = 0.0
        return {fit["joint"]: fit["arguments"] for fit in used}

    @staticmethod
    def _fit_joint(
        spec: dict[str, Any], authored: dict[str, Any], fit: dict[str, Any], margin: float, widen: bool,
    ) -> None:
        def fit_low(raw: float, authored_low: float, cur_low: float, cap: float, use_margin: bool) -> float:
            target = (raw - margin) if (use_margin and raw < 0.0) else raw
            target = max(target, -cap)
            if widen:
                return float(min(target, cur_low)) if raw < authored_low else float(cur_low)
            hard = min(authored_low, cur_low)
            return float(max(target, hard))

        def fit_high(raw: float, authored_high: float, cur_high: float, cap: float, use_margin: bool) -> float:
            target = (raw + margin) if (use_margin and raw > 0.0) else raw
            target = min(target, cap)
            if widen:
                return float(max(target, cur_high)) if raw > authored_high else float(cur_high)
            hard = max(authored_high, cur_high)
            return float(min(target, hard))

        if fit["kind"] == "slide":
            spec["min"] = fit_low(float(fit["min"]), float(authored["min"]), float(spec["min"]), math.inf, False)
            spec["max"] = fit_high(float(fit["max"]), float(authored["max"]), float(spec["max"]), math.inf, False)
        elif fit["kind"] == "hinge":
            spec["min_deg"] = fit_low(float(fit["min"]), float(authored["min_deg"]), float(spec["min_deg"]), math.inf, True)
            spec["max_deg"] = fit_high(float(fit["max"]), float(authored["max_deg"]), float(spec["max_deg"]), math.inf, True)
        else:
            spec["twist_min_deg"] = fit_low(
                float(fit["twist_min_deg"]), float(authored["twist_min_deg"]), float(spec["twist_min_deg"]), 180.0, True
            )
            spec["twist_max_deg"] = fit_high(
                float(fit["twist_max_deg"]), float(authored["twist_max_deg"]), float(spec["twist_max_deg"]), 180.0, True
            )
            spec["swing_min_deg"] = {
                k: fit_low(
                    -abs(float(fit["swing_min_deg"][k])),
                    float(authored["swing_min_deg"][k]),
                    float(spec["swing_min_deg"][k]),
                    179.0,
                    True,
                )
                for k in "xy"
            }
            spec["swing_max_deg"] = {
                k: fit_high(
                    abs(float(fit["swing_max_deg"][k])),
                    float(authored["swing_max_deg"][k]),
                    float(spec["swing_max_deg"][k]),
                    179.0,
                    True,
                )
                for k in "xy"
            }

    def weights(
        self, node: str, summary: bool = True, vertex: int | None = None, *,
        source_vertex: int | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        if vertex is not None and source_vertex is not None:
            raise ValueError("Specify either vertex or source_vertex, not both")
        args = ["--node", node]
        if vertex is not None:
            args.extend(["--vertex", str(int(vertex))])
        elif source_vertex is not None:
            args.extend(["--source-vertex", str(int(source_vertex))])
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
        render_worst: bool = False, *, clips_only: bool = False,
        bin_path: str | os.PathLike[str] | None = None,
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
        if clips_only:
            args.append("--clips-only")
        self._cli("sweep", args, bin_path, colors=bool(self._painters), failed_ok=True)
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
        ssaa: int = 1, cyclorama: bool = True,
        backdrop_color: str | Vec3Like | None = None, exposure: float | None = None,
        sun_azimuth: float | None = None, sun_elevation: float | None = None,
        bin_path: str | os.PathLike[str] | None = None,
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
            args.extend(["--clip", clip, "--time", str(_finite_float(time, "time"))])
        if azimuth is not None:
            args.extend(["--azimuth", str(_finite_float(azimuth, "azimuth"))])
        if elevation is not None:
            args.extend(["--elevation", str(_finite_float(elevation, "elevation"))])
        if not cyclorama:
            args.append("--no-cyclorama")
        args.extend(_lighting_flags(backdrop_color, exposure, sun_azimuth, sun_elevation))
        return self._cli("render", args, bin_path, colors=mode == "pbr")

    def filmstrip(
        self, out: str | os.PathLike[str], clip: str | None = None, poses: Sequence[str] | None = None,
        frames: int = 8, cols: int = 4, view: str = "side", mode: str = "pbr", bone: str | None = None,
        focus: str | None = None, travel: bool = False, overlay: str | None = None,
        size: int | str | None = None, ssaa: int = 2, *, cycles: int = 1, header: bool = False,
        azimuth: float | None = None, elevation: float | None = None,
        times: Sequence[float] | str | None = None,
        t_start: float | None = None, t_end: float | None = None,
        backdrop_color: str | Vec3Like | None = None, exposure: float | None = None,
        sun_azimuth: float | None = None, sun_elevation: float | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        if bool(clip) == bool(poses):
            raise ValueError("Supply either a clip or a list of poses")
        args = ["--out", str(out), "--cols", str(cols), "--ssaa", str(ssaa),
                *_view_flags(view, mode, bone, focus, overlay)]
        if size is not None:
            args.extend(["--size", str(size)])
        if clip:
            args.extend(["--clip", clip])
            if times is not None:
                if isinstance(times, str):
                    args.extend(["--times", times])
                else:
                    args.extend(["--times", ",".join(str(_finite_float(t, "times")) for t in times)])
            else:
                args.extend(["--frames", str(frames)])
            if cycles != 1:
                args.extend(["--cycles", str(cycles)])
            if t_start is not None:
                args.extend(["--from", str(_finite_float(t_start, "t_start"))])
            if t_end is not None:
                args.extend(["--to", str(_finite_float(t_end, "t_end"))])
        elif poses:
            args.extend(["--poses", ",".join(poses)])
        if azimuth is not None:
            args.extend(["--azimuth", str(_finite_float(azimuth, "azimuth"))])
        if elevation is not None:
            args.extend(["--elevation", str(_finite_float(elevation, "elevation"))])
        if travel:
            args.append("--travel")
        if header:
            args.append("--header")
        args.extend(_lighting_flags(backdrop_color, exposure, sun_azimuth, sun_elevation))
        return self._cli("filmstrip", args, bin_path, colors=mode == "pbr")

    def frames(
        self, out_dir: str | os.PathLike[str], clip: str, fps: int = 30, view: str = "front_3q",
        focus: str | None = None, travel: bool = False, cycles: int = 1, video: str | None = None, *,
        mode: str | None = None, bone: str | None = None, overlay: str | None = None,
        width: int | None = None, height: int | None = None, ssaa: int | None = None,
        backdrop_color: str | Vec3Like | None = None, exposure: float | None = None,
        sun_azimuth: float | None = None, sun_elevation: float | None = None,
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
        args.extend(_lighting_flags(backdrop_color, exposure, sun_azimuth, sun_elevation))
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
        sweep: bool | str = False,
        width: int = 960,
        height: int = 1200,
        ssaa: int = 2,
        ortho: bool = True,
        mode: str = "pbr",
        focus: str | None = None,
        others: str = "show",
        cyclorama: bool = True,
        backdrop_color: str | Vec3Like | None = None,
        exposure: float | None = None,
        sun_azimuth: float | None = None,
        sun_elevation: float | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        """Save `model.json` into `out_dir`, then render, audit and export it in one run.

        Set `sweep=True` or `sweep="full"` for a full sweep, or `sweep="clips"` for clips and feet only.
        A failed audit or sweep does not raise. Read `audit_passed` and `sweep_passed`.
        """
        if isinstance(sweep, bool):
            sweep_flag = "--sweep" if sweep else ""
        elif isinstance(sweep, str) and sweep in ("full", "clips"):
            sweep_flag = "--sweep" if sweep == "full" else "--sweep-clips"
        else:
            raise ValueError(f"build: sweep must be bool, 'full', or 'clips', got {sweep!r}")

        binary = _resolve_bin(bin_path)
        out_path = pathlib.Path(out_dir)
        out_path.mkdir(parents=True, exist_ok=True)
        doc_path = out_path / "model.json"
        self.save(doc_path, indent=None, bin_path=bin_path)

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
        if sweep_flag:
            cmd.append(sweep_flag)
        if focus:
            cmd.extend(["--focus", str(focus)])
        if not cyclorama:
            cmd.append("--no-cyclorama")
        cmd.extend(_lighting_flags(backdrop_color, exposure, sun_azimuth, sun_elevation))
        result = _run_cli_json(cmd, failed_ok=audit or bool(sweep_flag))
        if not result["ok"]:
            raise RuntimeError(f"The build failed: {json.dumps(result, allow_nan=False)}")
        return result

    def push_live(
        self,
        port: int = 7744,
        *,
        host: str = "127.0.0.1",
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        self._paint()
        return send_studio_command(
            "load_document",
            self.to_json(indent=None),
            port=port,
            host=host,
            timeout=timeout,
        )
