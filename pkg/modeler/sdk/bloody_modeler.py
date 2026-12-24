"""Zero-dependency Python 3 authoring SDK for Bloody's 3D Modeler (`bloody.model/2`).

Builds canonical `bloody.model/2` JSON documents matching `pkg/modeler/document.blood`
field-for-field, invokes the native `modeler_native` CLI for validation, auditing,
headless PBR/diagnostic rendering, contact sheets, and GLB export, and pushes live
documents over loopback TCP to `modeler_native serve` / Bloody Studio.

Coordinate conventions:
  - Right-handed: +Y up, +Z front, .L on +X, floor at y = 0.
  - Default units: "mm" (unit_scale = 0.001 -> canonical meters).
"""

from __future__ import annotations

import json
import math
import os
import pathlib
import shutil
import socket
import subprocess
import tempfile
import warnings
from typing import Any, Iterable, Sequence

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
    "Clip",
    "hose_driver",
    "skin_sphere",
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


def _v_sub(a: tuple[float, float, float], b: tuple[float, float, float]) -> tuple[float, float, float]:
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


def _run_cli_json(cmd: list[str]) -> dict[str, Any]:
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    stdout = proc.stdout.strip()
    if proc.returncode != 0:
        msg = proc.stderr.strip() or stdout or f"exit code {proc.returncode}"
        raise RuntimeError(f"modeler_native failed ({proc.returncode}): {msg}")
    if not stdout:
        return {"ok": True}
    # Parse last JSON line in case of extra logs
    last_line = stdout.splitlines()[-1]
    return json.loads(last_line)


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
# Shared Builder Mixin (Model & NodeHandle)
# ---------------------------------------------------------------------------


def _joint_spec(
    kind: str = "hinge", axis: Vec3Like = (1, 0, 0),
    limits_deg: tuple[float, float] = (-90, 90), *, swing_deg: float = 45,
    twist_deg: tuple[float, float] = (-30, 30), twist_axis: Vec3Like = (0, -1, 0),
    limits: tuple[float, float] = (0, 0), length: float = 0, deform: bool = True,
) -> dict[str, Any]:
    if kind not in {"fixed", "hinge", "ball", "slide", "free"}:
        raise ValueError(f"Unknown joint kind {kind!r}")
    return {
        "kind": kind, "axis": _vec3(axis),
        "min_deg": float(limits_deg[0]), "max_deg": float(limits_deg[1]),
        "swing_deg": float(swing_deg), "twist_axis": _vec3(twist_axis),
        "twist_min_deg": float(twist_deg[0]), "twist_max_deg": float(twist_deg[1]),
        "min": float(limits[0]), "max": float(limits[1]),
        "length": float(length), "deform": bool(deform),
    }


def hose_driver(start_node: str, end_node: str, start_tangent: Vec3Like, end_tangent: Vec3Like,
                helpers: Sequence[str], helper_anchors: Sequence[float]) -> dict[str, Any]:
    if len(helpers) != len(helper_anchors):
        raise ValueError("Supply one anchor per hose helper")
    return {"start_node": start_node, "end_node": end_node, "start_tangent": _vec3(start_tangent),
            "end_tangent": _vec3(end_tangent), "helpers": list(helpers), "helper_anchors": list(helper_anchors)}


def skin_sphere(bone: str, pos: Vec3Like, radii: Vec3Like, falloff: float = 0) -> dict[str, Any]:
    return {"shape": "sphere", "bone": bone, "pos": _vec3(pos), "radii": _vec3(radii), "falloff": falloff}


class Clip:
    def __init__(self, model: "Model", data: dict[str, Any]) -> None:
        self._model = model
        self._data = data

    def key(self, t: float, joints: dict[str, Any] | None = None, *, pose: str = "",
            ease: str = "", baked: bool = False) -> "Clip":
        self._data["baked_frames" if baked else "keys"].append(
            {"t": float(t), "joints": self._model._joint_values(joints or {}), "pose": pose, "ease": ease})
        return self

    def root_motion(self, travel: Vec3Like, yaw_deg: float = 0, bake: bool = False) -> "Clip":
        self._data.update(root_motion=_vec3(travel), root_yaw_deg=yaw_deg, bake_root_motion=bake)
        return self

    def mirror_cycle(self) -> "Clip":
        self._data["mirror_cycle"] = True
        return self

    def plant(self, node: str, socket: str, window: tuple[float, float], **options: Any) -> "Clip":
        self._data.setdefault("contacts", []).append({
            "node": node, "socket": socket, "windows": [{"from": window[0], "to": window[1]}], **options})
        return self

    def ik(self, tip: str, targets: Sequence[tuple[float, Vec3Like]],
           pole: Vec3Like = (0, 0, 1), **options: Any) -> "Clip":
        self._data.setdefault("ik", []).append({
            "tip": tip, "pole": _vec3(pole), "targets": [{"t": t, "pos": _vec3(p)} for t, p in targets], **options})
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
        *, name: str | None = None, **options: Any,
    ) -> "NodeHandle":
        node: dict[str, Any] = {
            "id": str(id),
            "name": str(name if name is not None else id),
            "role": "joint",
            "pos": _vec3(at),
            "rot_deg": _vec3(rot_deg),
            "joint": _joint_spec(kind, axis, limits_deg, **options),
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
        scale: Vec3Like = (1.0, 1.0, 1.0),
        parent: str | None = None,
        name: str | None = None,
        role: str = "",
    ) -> "NodeHandle":
        geom = {
            "kind": "mesh",
            "positions": [_vec3(p) for p in positions],
            "faces": [[int(idx) for idx in f] for f in faces],
            "smooth": bool(smooth),
            "auto_smooth_deg": float(auto_smooth_deg),
        }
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

    def skin(self, bones: Sequence[str] = (), *, mode: str = "auto", **options: Any) -> "NodeHandle":
        if mode not in {"auto", "nearest", "path", "transfer", "explicit"}:
            raise ValueError(f"Unknown skin mode {mode!r}")
        self._data["skin"] = {"mode": mode, "bones": list(bones), **options}
        return self

    def skin_explicit(self, bones: Sequence[str], joints: Sequence[Sequence[int]],
                      weights: Sequence[Sequence[float]], **options: Any) -> "NodeHandle":
        if len(joints) != len(weights) or any(len(j) != 4 or len(w) != 4 for j, w in zip(joints, weights)):
            raise ValueError("Supply four joint indices and four weights per vertex")
        return self.skin(bones, mode="explicit", explicit_joints=[list(row) for row in joints],
                         explicit_weights=[dict(zip("xyzw", map(float, row))) for row in weights], **options)

    def skin_path(self, bones: Sequence[str], *, path_points: Sequence[Vec3Like] = (),
                  **options: Any) -> "NodeHandle":
        return self.skin(bones, mode="path", path_points=[_vec3(p) for p in path_points], **options)

    def skin_transfer(self, hosts: Sequence[str], **options: Any) -> "NodeHandle":
        return self.skin(mode="transfer", **{"from": list(hosts)}, **options)

    def hose_driver(self, *args: Any, **kwargs: Any) -> "NodeHandle":
        self._data["skin"]["hose_driver"] = hose_driver(*args, **kwargs)
        return self

    def bind(self, bone_name: str) -> "NodeHandle":
        self._data["bind_bone"] = str(bone_name)
        return self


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
        self._target_height_m: float = float(target_height_m)
        self._sdk_warnings: list[str] = []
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
        if self._target_height_m <= 0.0 or not material_name:
            return
        mat = next((m for m in self._materials if m.get("name") == material_name), None)
        if mat is None:
            return
        strength = float(mat.get("emissive_strength", 0.0))
        if strength <= 2.0:
            return
        ext_m = self._estimate_geom_max_extent_m(geom, scale)
        if 0.0 < ext_m < 0.02 * self._target_height_m:
            msg = (
                f"Part '{node_id}' ({ext_m * 1000.0:.1f} mm, under 2% of target_height_m="
                f"{self._target_height_m} m) uses material '{material_name}' with "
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

    def allow_intersection(self, a: Any, b: Any, max_depth: float = 0.0) -> "Model":
        return self._pair(a, b, "seated", float(max_depth))

    def allow_detached(self, a: Any) -> "Model":
        self._audit["floating_allowed"].append(str(getattr(a, "id", a)))
        return self

    def promote_to_joint(self, id: str, **options: Any) -> NodeHandle:
        for node in self._nodes:
            if node["id"] == id:
                node.update(role="joint", joint=_joint_spec(**options))
                return NodeHandle(self, node)
        raise KeyError(id)

    def rig(self, root: str = "", **options: Any) -> "Model":
        self._rig.update(root=root, **options)
        return self

    def piston(self, sleeve_bone: str, rod_bone: str, sleeve_anchor: str, rod_anchor: str,
               axis: Vec3Like = (0, 1, 0)) -> "Model":
        self._rig.setdefault("pistons", []).append({
            "sleeve_bone": sleeve_bone, "rod_bone": rod_bone, "sleeve_anchor": sleeve_anchor,
            "rod_anchor": rod_anchor, "axis": _vec3(axis)})
        return self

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

    def pose(self, name: str, joints: dict[str, Any], *, base: str = "", mirror: bool = False) -> "Model":
        self._poses.append({"name": name, "joints": self._joint_values(joints), "base": base, "mirror": mirror})
        return self

    def clip(self, name: str, duration: float = 1, fps: int = 60, loop: bool = True, *,
             baked_frames: Sequence[dict[str, Any]] = (), **options: Any) -> Clip:
        if "root_motion" in options:
            options["root_motion"] = _vec3(options["root_motion"])
        data = {"name": name, "duration": duration, "fps": fps, "looping": loop,
                "keys": [], "baked_frames": [], **options}
        for frame in baked_frames:
            row = dict(frame)
            if isinstance(row.get("joints"), dict):
                row["joints"] = self._joint_values(row["joints"])
            data["baked_frames"].append(row)
        self._clips.append(data)
        return Clip(self, data)

    # Serialization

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

    def save(self, path: str | os.PathLike[str], indent: int | None = 2) -> pathlib.Path:
        out = pathlib.Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(self.to_json(indent=indent), encoding="utf-8")
        return out

    # CLI & Studio Execution Helpers

    def validate(self, bin_path: str | os.PathLike[str] | None = None) -> dict[str, Any]:
        binary = _resolve_bin(bin_path)
        with tempfile.TemporaryDirectory(prefix="bloody_modeler_") as tmp:
            doc_path = pathlib.Path(tmp) / "model.json"
            self.save(doc_path, indent=None)
            return _run_cli_json([binary, "validate", str(doc_path)])

    def audit(
        self,
        out_json: str | os.PathLike[str] | None = None,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        binary = _resolve_bin(bin_path)
        with tempfile.TemporaryDirectory(prefix="bloody_modeler_") as tmp:
            doc_path = pathlib.Path(tmp) / "model.json"
            self.save(doc_path, indent=None)
            cmd = [binary, "audit", str(doc_path)]
            if out_json is not None:
                cmd.extend(["--out", str(out_json)])
            return _run_cli_json(cmd)

    def export(
        self,
        out_glb: str | os.PathLike[str],
        verify: bool = True,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        binary = _resolve_bin(bin_path)
        with tempfile.TemporaryDirectory(prefix="bloody_modeler_") as tmp:
            doc_path = pathlib.Path(tmp) / "model.json"
            self.save(doc_path, indent=None)
            cmd = [binary, "export", str(doc_path), "--out", str(out_glb)]
            if verify:
                cmd.append("--verify")
            return _run_cli_json(cmd)

    def render(
        self,
        out_png: str | os.PathLike[str],
        *,
        view: str = "front_3q",
        pose: str = "",
        clip: str = "",
        time: float = 0,
        azimuth: float | None = None,
        elevation: float | None = None,
        focus: str | None = None,
        others: str = "show",
        mode: str = "pbr",
        ortho: bool = False,
        width: int = 800,
        height: int = 600,
        size: int | str | None = None,
        ssaa: int = 1,
        cyclorama: bool = True,
        bin_path: str | os.PathLike[str] | None = None,
    ) -> dict[str, Any]:
        binary = _resolve_bin(bin_path)
        with tempfile.TemporaryDirectory(prefix="bloody_modeler_") as tmp:
            doc_path = pathlib.Path(tmp) / "model.json"
            self.save(doc_path, indent=None)
            cmd = [
                binary,
                "render",
                str(doc_path),
                "--out",
                str(out_png),
                "--view",
                str(view),
                "--mode",
                str(mode),
                "--others",
                str(others),
                "--ssaa",
                str(int(ssaa)),
                "--ortho" if ortho else "--persp",
            ]
            if size is not None:
                cmd.extend(["--size", str(size)])
            else:
                cmd.extend(["--width", str(int(width)), "--height", str(int(height))])
            if pose:
                cmd.extend(["--pose", pose])
            if clip:
                cmd.extend(["--clip", clip, "--time", str(time)])
            if azimuth is not None:
                cmd.extend(["--azimuth", str(float(azimuth))])
            if elevation is not None:
                cmd.extend(["--elevation", str(float(elevation))])
            if focus:
                cmd.extend(["--focus", str(focus)])
            if not cyclorama:
                cmd.append("--no-cyclorama")
            return _run_cli_json(cmd)

    def build(
        self,
        out_dir: str | os.PathLike[str],
        *,
        views: Iterable[str] = ("front_3q", "back_3q", "side", "front"),
        sheet: bool = True,
        export_glb: str | None = None,
        verify: bool = True,
        audit: bool = True,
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
        """Saves `model.json` into `out_dir` and runs one single-session GPU `build`."""
        binary = _resolve_bin(bin_path)
        out_path = pathlib.Path(out_dir)
        out_path.mkdir(parents=True, exist_ok=True)
        doc_path = out_path / "model.json"
        self.save(doc_path, indent=2)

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
        if focus:
            cmd.extend(["--focus", str(focus)])
        if not cyclorama:
            cmd.append("--no-cyclorama")
        return _run_cli_json(cmd)

    def push_live(
        self,
        port: int = 7744,
        *,
        host: str = "127.0.0.1",
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        """Pushes this document to a running `modeler_native serve` instance via JSON-RPC."""
        return send_studio_command(
            "load_document",
            self.to_json(indent=None),
            port=port,
            host=host,
            timeout=timeout,
        )
