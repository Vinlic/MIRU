"""3D stage props library and animation sequences.

Users upload generic 3D models (STL / OBJ / GLB / glTF) with a required title
and description. Props can then be placed on the 3D stage ("画面") and the
local model controls them through the ``prop_control`` tool: moving a prop to
a starting coordinate, authoring keyframe animation sequences (e.g. a
back-and-forth loop) and executing them, and later modifying or deleting those
animations.

State lives under ``data/props``:

  - ``library.json`` — uploaded prop metadata (files in ``files/<id>.<ext>``)
  - ``state.json``   — props currently placed on stage + animation sequences

All mutations are persisted so the scene survives backend restarts.
"""
from __future__ import annotations

import json
import logging
import os
import re
import struct
import threading
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from . import config

log = logging.getLogger("miru.props")

PROP_TOOL_NAME = "prop_control"
SUPPORTED_EXTS = (".stl", ".obj", ".glb", ".gltf")
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

MAX_TITLE = 40
MAX_DESCRIPTION = 500
MAX_INSTANCES = 32
MAX_ANIMATIONS = 64
MAX_KEYFRAMES = 32
MAX_ANIMATION_NAME = 60

# World-space ranges for prop transforms. The stage auto-frames props so the
# recommended placement area stays comfortably in view.
POS_RANGES = ((-2.0, 2.0), (-0.5, 2.5), (-1.5, 1.5))
ROT_RANGES = ((-720.0, 720.0), (-720.0, 720.0), (-720.0, 720.0))
SCALE_RANGE = (0.05, 8.0)

# Required model normalization: the frontend scales every prop so its largest
# dimension is 0.6 m, sitting on the ground (bottom at local y=0).
NORMALIZED_SIZE_M = 0.6

_lock = threading.RLock()


class PropError(ValueError):
    """User-facing prop error (HTTP 400 unless a subclass says otherwise)."""

    status = 400


class PropTooLarge(PropError):
    status = 413


class PropNotFound(PropError):
    status = 404


# ---------------------------------------------------------------------------
# Persistence helpers
# ---------------------------------------------------------------------------
def _props_dir() -> Path:
    return config.PROPS_DIR


def _files_dir() -> Path:
    return config.PROP_FILES_DIR


def _library_path() -> Path:
    return _props_dir() / "library.json"


def _state_path() -> Path:
    return _props_dir() / "state.json"


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _read_json(path: Path, default: Any) -> Any:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return default
    return data if isinstance(data, type(default)) else default


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _load_library() -> list[dict[str, Any]]:
    raw = _read_json(_library_path(), [])
    out: list[dict[str, Any]] = []
    for item in raw:
        if isinstance(item, dict) and isinstance(item.get("id"), str) and isinstance(item.get("title"), str):
            out.append(item)
    return out


def _load_state() -> dict[str, Any]:
    raw = _read_json(_state_path(), {})
    if not isinstance(raw, dict):
        return {"instances": [], "animations": []}
    instances = raw.get("instances")
    animations = raw.get("animations")
    return {
        "instances": [i for i in instances if isinstance(i, dict)] if isinstance(instances, list) else [],
        "animations": [a for a in animations if isinstance(a, dict)] if isinstance(animations, list) else [],
    }


def _save_state(state: dict[str, Any]) -> None:
    _write_json(_state_path(), state)


# ---------------------------------------------------------------------------
# Value parsing / clamping
# ---------------------------------------------------------------------------
def _num(value: Any, lo: float, hi: float) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    v = float(value)
    if v != v or v in (float("inf"), float("-inf")):
        return None
    return round(max(lo, min(hi, v)), 4)


def _vec3(value: Any, ranges: tuple[tuple[float, float], ...]) -> list[float] | None:
    if not isinstance(value, (list, tuple)) or len(value) != 3:
        return None
    out: list[float] = []
    for item, (lo, hi) in zip(value, ranges):
        v = _num(item, lo, hi)
        if v is None:
            return None
        out.append(v)
    return out


def _parse_position(value: Any) -> list[float] | None:
    return _vec3(value, POS_RANGES)


def _parse_rotation(value: Any) -> list[float] | None:
    return _vec3(value, ROT_RANGES)


def _parse_scale(value: Any) -> float | None:
    return _num(value, SCALE_RANGE[0], SCALE_RANGE[1])


def _normalize_keyframes(raw: Any) -> list[dict[str, Any]] | None:
    if not isinstance(raw, list) or not raw:
        return None
    kfs: list[dict[str, Any]] = []
    touched = False
    n = len(raw)
    for i, item in enumerate(raw[:MAX_KEYFRAMES]):
        if not isinstance(item, dict):
            continue
        t_raw = item.get("t", item.get("time"))
        default_t = i / (n - 1) if n > 1 else 1.0
        t = _num(t_raw, 0.0, 1.0)
        if t is None:
            t = round(max(0.0, min(1.0, default_t)), 4)
        kf: dict[str, Any] = {"t": t}
        if item.get("position") is not None:
            pos = _parse_position(item.get("position"))
            if pos is not None:
                kf["position"] = pos
                touched = True
        if item.get("rotation") is not None:
            rot = _parse_rotation(item.get("rotation"))
            if rot is not None:
                kf["rotation"] = rot
                touched = True
        if item.get("scale") is not None:
            sc = _parse_scale(item.get("scale"))
            if sc is not None:
                kf["scale"] = sc
                touched = True
        kfs.append(kf)
    if not touched:
        return None
    kfs.sort(key=lambda k: k["t"])
    return kfs


def _sanitize_instance(raw: Any, props_by_id: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    iid = raw.get("id")
    if not isinstance(iid, str) or not ID_RE.fullmatch(iid):
        return None
    prop_id = raw.get("prop_id")
    if not isinstance(prop_id, str) or prop_id not in props_by_id:
        return None
    position = _parse_position(raw.get("position")) or [0.0, 0.0, 0.2]
    rotation = _parse_rotation(raw.get("rotation")) or [0.0, 0.0, 0.0]
    scale = _parse_scale(raw.get("scale"))
    if scale is None:
        scale = 1.0
    playing = raw.get("playing")
    if not isinstance(playing, str) or not ID_RE.fullmatch(playing):
        playing = None
    pt_raw = raw.get("play_token")
    play_token = 0
    if isinstance(pt_raw, (int, float)) and not isinstance(pt_raw, bool) and pt_raw == pt_raw:
        play_token = max(0, min(1_000_000_000, int(pt_raw)))
    return {
        "id": iid,
        "prop_id": prop_id,
        "position": position,
        "rotation": rotation,
        "scale": scale,
        "visible": raw.get("visible") is not False,
        "playing": playing,
        "play_token": play_token,
    }


def _sanitize_animation(raw: Any, instance_ids: set[str]) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    aid = raw.get("id")
    if not isinstance(aid, str) or not ID_RE.fullmatch(aid):
        return None
    prop = raw.get("prop")
    if not isinstance(prop, str) or prop not in instance_ids:
        return None
    kfs = _normalize_keyframes(raw.get("keyframes"))
    if not kfs:
        return None
    name = str(raw.get("name") or "").strip()[:MAX_ANIMATION_NAME] or "动画"
    duration = _num(raw.get("duration"), 0.2, 60.0)
    if duration is None:
        duration = 2.0
    created = str(raw.get("created_at") or _now_iso())[:40]
    updated = str(raw.get("updated_at") or created)[:40]
    return {
        "id": aid,
        "name": name,
        "prop": prop,
        "duration": round(duration, 2),
        "loop": bool(raw.get("loop")),
        "keyframes": kfs,
        "created_at": created,
        "updated_at": updated,
    }


def _sanitize_scene(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise PropError("场景数据格式不正确")
    library = _load_library()
    props_by_id = {p["id"]: p for p in library}
    raw_instances = raw.get("instances") if isinstance(raw.get("instances"), list) else []
    instances: list[dict[str, Any]] = []
    seen_inst: set[str] = set()
    for item in raw_instances[:MAX_INSTANCES]:
        inst = _sanitize_instance(item, props_by_id)
        if not inst or inst["id"] in seen_inst:
            continue
        seen_inst.add(inst["id"])
        instances.append(inst)
    inst_ids = {i["id"] for i in instances}

    raw_anims = raw.get("animations") if isinstance(raw.get("animations"), list) else []
    animations: list[dict[str, Any]] = []
    seen_anim: set[str] = set()
    for item in raw_anims[:MAX_ANIMATIONS]:
        anim = _sanitize_animation(item, inst_ids)
        if not anim or anim["id"] in seen_anim:
            continue
        seen_anim.add(anim["id"])
        animations.append(anim)
    anim_by_id = {a["id"]: a for a in animations}
    for inst in instances:
        playing = inst.get("playing")
        if playing:
            anim = anim_by_id.get(playing)
            if not anim or anim.get("prop") != inst["id"]:
                inst["playing"] = None
    return {"instances": instances, "animations": animations}


def _enrich(state: dict[str, Any], library: list[dict[str, Any]]) -> dict[str, Any]:
    props_by_id = {p["id"]: p for p in library}
    instances: list[dict[str, Any]] = []
    inst_ids: set[str] = set()
    for inst in state.get("instances", []):
        if not isinstance(inst, dict):
            continue
        iid = inst.get("id")
        if not isinstance(iid, str) or not ID_RE.fullmatch(iid) or iid in inst_ids:
            continue
        prop = props_by_id.get(str(inst.get("prop_id") or ""))
        if not prop:
            continue
        inst_ids.add(iid)
        out = dict(inst)
        out.update(
            {
                "title": prop.get("title", ""),
                "description": prop.get("description", ""),
                "url": prop.get("url", ""),
                "ext": prop.get("ext", ""),
                "filename": prop.get("filename", ""),
            }
        )
        instances.append(out)
    animations: list[dict[str, Any]] = []
    seen_anim: set[str] = set()
    for anim in state.get("animations", []):
        if not isinstance(anim, dict):
            continue
        aid = anim.get("id")
        if not isinstance(aid, str) or not ID_RE.fullmatch(aid) or aid in seen_anim:
            continue
        if anim.get("prop") not in inst_ids:
            continue
        seen_anim.add(aid)
        animations.append(anim)
    return {"instances": instances, "animations": animations}


def scene_view() -> dict[str, Any]:
    with _lock:
        library = _load_library()
        state = _load_state()
        return _enrich(state, library)


def catalog() -> dict[str, Any]:
    with _lock:
        library = _load_library()
        state = _load_state()
        view = _enrich(state, library)
        return {"props": library, **view}


def has_scene() -> bool:
    with _lock:
        library = _load_library()
        state = _load_state()
        return bool(_enrich(state, library)["instances"])


# ---------------------------------------------------------------------------
# Library uploads
# ---------------------------------------------------------------------------
def _validate_model_bytes(ext: str, data: bytes) -> None:
    if ext == ".glb":
        if not data.startswith(b"glTF"):
            raise PropError("文件不是有效的 GLB 模型（缺少 glTF 文件头）")
        return
    if ext == ".gltf":
        try:
            obj = json.loads(data.decode("utf-8"))
        except Exception as e:  # noqa: BLE001
            raise PropError("文件不是有效的 glTF JSON") from e
        if not isinstance(obj, dict) or "asset" not in obj:
            raise PropError("文件不是有效的 glTF 模型")
        return
    if ext == ".stl":
        binary_ok = False
        if len(data) >= 84:
            try:
                tri_count = struct.unpack_from("<I", data, 80)[0]
            except struct.error:
                tri_count = 0
            expected = 84 + 50 * tri_count
            if tri_count > 0 and expected <= len(data) and len(data) - expected <= 2:
                binary_ok = True
        head = data[:4096].lower()
        ascii_ok = b"facet" in head and b"vertex" in head
        if not binary_ok and not ascii_ok:
            raise PropError("文件不是有效的 STL 模型（既不是二进制也不是 ASCII STL）")
        return
    if ext == ".obj":
        sample = data[:1024 * 512].decode("utf-8", "ignore")
        if not re.search(r"^\s*v\s+", sample, re.M) or not re.search(r"^\s*f\s+", sample, re.M):
            raise PropError("文件不是有效的 OBJ 模型（缺少顶点或面数据）")
        return
    raise PropError("不支持的道具模型格式")


def add_prop(filename: str, data: bytes, title: str, description: str) -> dict[str, Any]:
    title = str(title or "").strip()
    description = str(description or "").strip()
    if not title:
        raise PropError("请填写道具标题")
    if len(title) > MAX_TITLE:
        raise PropError(f"道具标题最多 {MAX_TITLE} 个字")
    if not description:
        raise PropError("请填写道具描述")
    if len(description) > MAX_DESCRIPTION:
        raise PropError(f"道具描述最多 {MAX_DESCRIPTION} 个字")

    clean_name = os.path.basename(str(filename or "")).strip() or "model"
    ext = Path(clean_name).suffix.lower()
    if ext not in SUPPORTED_EXTS:
        raise PropError("只支持 STL / OBJ / GLB / glTF 格式的模型文件")
    max_bytes = max(1, int(config.PROP_MAX_MB)) * 1024 * 1024
    if len(data) > max_bytes:
        raise PropTooLarge(f"模型文件太大（上限 {config.PROP_MAX_MB} MB）")
    if not data:
        raise PropError("模型文件是空的")
    _validate_model_bytes(ext, data)

    prop_id = "prop-" + uuid.uuid4().hex[:8]
    ext_no_dot = ext[1:]
    stored_name = f"{prop_id}.{ext_no_dot}"
    item = {
        "id": prop_id,
        "title": title,
        "description": description,
        "filename": clean_name[:160],
        "ext": ext_no_dot,
        "url": f"/prop-files/{stored_name}",
        "size": len(data),
        "created_at": _now_iso(),
    }
    with _lock:
        files_dir = _files_dir()
        files_dir.mkdir(parents=True, exist_ok=True)
        dest = files_dir / stored_name
        tmp = dest.with_name(dest.name + ".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, dest)
        library = _load_library()
        library.append(item)
        _write_json(_library_path(), library)
    log.info("uploaded prop %s (%s, %s, %d bytes)", prop_id, title, ext_no_dot, len(data))
    return dict(item)


def update_prop(prop_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    with _lock:
        library = _load_library()
        item = next((p for p in library if p.get("id") == prop_id), None)
        if not item:
            raise PropNotFound("道具不存在")
        if "title" in patch and patch["title"] is not None:
            title = str(patch["title"]).strip()
            if not title:
                raise PropError("请填写道具标题")
            if len(title) > MAX_TITLE:
                raise PropError(f"道具标题最多 {MAX_TITLE} 个字")
            item["title"] = title
        if "description" in patch and patch["description"] is not None:
            desc = str(patch["description"]).strip()
            if not desc:
                raise PropError("请填写道具描述")
            if len(desc) > MAX_DESCRIPTION:
                raise PropError(f"道具描述最多 {MAX_DESCRIPTION} 个字")
            item["description"] = desc
        _write_json(_library_path(), library)
        return dict(item)


def delete_prop(prop_id: str) -> dict[str, Any]:
    with _lock:
        library = _load_library()
        item = next((p for p in library if p.get("id") == prop_id), None)
        if not item:
            raise PropNotFound("道具不存在")
        library = [p for p in library if p.get("id") != prop_id]
        _write_json(_library_path(), library)
        file_path = _files_dir() / f"{prop_id}.{item.get('ext', '')}"
        try:
            file_path.unlink()
        except OSError:
            pass
        state = _load_state()
        removed_ids = {i.get("id") for i in state["instances"] if i.get("prop_id") == prop_id}
        state["instances"] = [i for i in state["instances"] if i.get("prop_id") != prop_id]
        state["animations"] = [a for a in state["animations"] if a.get("prop") not in removed_ids]
        _save_state(state)
        view = _enrich(state, library)
        return {"props": library, **view}


def put_scene(raw: Any) -> dict[str, Any]:
    with _lock:
        state = _sanitize_scene(raw)
        _save_state(state)
        library = _load_library()
        return {"props": library, **_enrich(state, library)}


# ---------------------------------------------------------------------------
# Model tool: prop_control
# ---------------------------------------------------------------------------
def _parse_args(arguments: Any) -> dict[str, Any] | None:
    if isinstance(arguments, dict):
        return arguments
    if isinstance(arguments, str):
        raw = arguments.strip()
        if not raw:
            return None
        try:
            obj = json.loads(raw)
        except Exception:  # noqa: BLE001
            start = raw.find("{")
            end = raw.rfind("}")
            if start < 0 or end <= start:
                return None
            try:
                obj = json.loads(raw[start : end + 1])
            except Exception:  # noqa: BLE001
                return None
        return obj if isinstance(obj, dict) else None
    return None


def _fmt_num(v: Any) -> str:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return str(v)
    if abs(f - round(f)) < 1e-6:
        return str(int(round(f)))
    return f"{f:.2f}".rstrip("0").rstrip(".")


def _fmt_vec(v: Any) -> str:
    if isinstance(v, (list, tuple)):
        return "[" + ", ".join(_fmt_num(x) for x in v) + "]"
    return _fmt_num(v)


def _props_hint(state: dict[str, Any], library: list[dict[str, Any]]) -> str:
    by_id = {p["id"]: p for p in library}
    parts: list[str] = []
    for inst in state.get("instances", []):
        prop = by_id.get(inst.get("prop_id"))
        title = prop.get("title", "") if prop else ""
        parts.append(f"{inst.get('id')}「{title}」")
    return "、".join(parts) if parts else "（画面里还没有道具）"


def _props_where_hint(state: dict[str, Any], library: list[dict[str, Any]]) -> str:
    by_id = {p["id"]: p for p in library}
    parts: list[str] = []
    for inst in state.get("instances", []):
        prop = by_id.get(inst.get("prop_id")) or {}
        title = prop.get("title", "")
        parts.append(
            f"{inst.get('id')}「{title}」当前位置 {_fmt_vec(inst.get('position'))}，"
            f"旋转 {_fmt_vec(inst.get('rotation'))}，缩放 {_fmt_num(inst.get('scale'))}"
        )
    return "；".join(parts) if parts else "（画面里还没有道具）"


def _anims_hint(state: dict[str, Any]) -> str:
    parts = []
    for a in state.get("animations", []):
        parts.append(f"{a.get('id')}「{a.get('name', '')}」")
    return "、".join(parts) if parts else "（还没有动画序列）"


def _resolve_instance(
    state: dict[str, Any], library: list[dict[str, Any]], key: Any
) -> dict[str, Any] | None:
    if not isinstance(key, str) or not key.strip():
        return None
    k = key.strip()
    for inst in state["instances"]:
        if inst.get("id") == k:
            return inst
    by_prop = [i for i in state["instances"] if i.get("prop_id") == k]
    if len(by_prop) == 1:
        return by_prop[0]
    by_id = {p["id"]: p for p in library}
    low = k.lower()
    exact: list[dict[str, Any]] = []
    for inst in state["instances"]:
        prop = by_id.get(inst.get("prop_id")) or {}
        if str(prop.get("title") or "").strip().lower() == low:
            exact.append(inst)
    if len(exact) == 1:
        return exact[0]
    partial: list[dict[str, Any]] = []
    for inst in state["instances"]:
        prop = by_id.get(inst.get("prop_id")) or {}
        title = str(prop.get("title") or "").strip().lower()
        if low and low in title:
            partial.append(inst)
    if len(partial) == 1:
        return partial[0]
    return None


def _resolve_animation(state: dict[str, Any], key: Any) -> dict[str, Any] | None:
    if not isinstance(key, str) or not key.strip():
        return None
    k = key.strip()
    for a in state["animations"]:
        if a.get("id") == k:
            return a
    low = k.lower()
    exact = [a for a in state["animations"] if str(a.get("name") or "").strip().lower() == low]
    if exact:
        return exact[0]
    partial = [a for a in state["animations"] if low in str(a.get("name") or "").strip().lower()]
    if len(partial) == 1:
        return partial[0]
    return None


def _anim_summary(anim: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": anim.get("id"),
        "name": anim.get("name"),
        "prop": anim.get("prop"),
        "duration": anim.get("duration"),
        "loop": anim.get("loop"),
        "keyframes": anim.get("keyframes"),
    }


def apply_tool_call(arguments: Any) -> tuple[dict[str, Any] | None, dict[str, Any], dict[str, Any]]:
    """Apply one ``prop_control`` tool call.

    Returns ``(command, result, scene)`` where ``command`` is the normalised
    action emitted to the frontend (or None for read-only actions), ``result``
    is the tool result JSON sent back to the model, and ``scene`` is the
    updated ``{"instances", "animations"}`` view.
    """
    obj = _parse_args(arguments)
    if not obj:
        with _lock:
            return None, {"ok": False, "error": "参数不是有效的 JSON 对象"}, scene_view()
    action = str(obj.get("action") or "").strip().lower()
    with _lock:
        library = _load_library()
        state = _load_state()
        by_id = {p["id"]: p for p in library}
        hint_props = _props_hint(state, library)
        hint_anims = _anims_hint(state)

        def fail(msg: str) -> tuple[None, dict[str, Any], dict[str, Any]]:
            return None, {"ok": False, "error": msg}, _enrich(state, library)

        if action == "list":
            result = {
                "ok": True,
                "props": [
                    {
                        "id": inst.get("id"),
                        "title": (by_id.get(inst.get("prop_id")) or {}).get("title", ""),
                        "description": (by_id.get(inst.get("prop_id")) or {}).get("description", ""),
                        "position": inst.get("position"),
                        "rotation": inst.get("rotation"),
                        "scale": inst.get("scale"),
                        "playing": inst.get("playing"),
                    }
                    for inst in state["instances"]
                ],
                "animations": [_anim_summary(a) for a in state["animations"]],
            }
            return None, result, _enrich(state, library)

        if action == "create_animation":
            inst = _resolve_instance(state, library, obj.get("prop"))
            if not inst:
                return fail(f"找不到道具「{obj.get('prop') or ''}」。当前画面中的道具：{hint_props}。")
            if len(state["animations"]) >= MAX_ANIMATIONS:
                return fail(f"动画序列最多 {MAX_ANIMATIONS} 个，请先删除一些旧动画。")
            kfs = _normalize_keyframes(obj.get("keyframes"))
            if not kfs:
                return fail(
                    "keyframes 无效：至少需要 1 帧，且每帧要有 position / rotation / scale 之一"
                    "（例如 [{\"t\":0,\"position\":[0,1,0]},{\"t\":1,\"position\":[1,1,0]}]）。"
                )
            name = str(obj.get("name") or obj.get("animation_name") or "").strip()[:MAX_ANIMATION_NAME]
            if not name:
                name = f"动画 {len(state['animations']) + 1}"
            duration = _num(obj.get("duration"), 0.2, 60.0)
            if duration is None:
                duration = 2.0
            loop = bool(obj.get("loop"))
            auto_play = obj.get("auto_play") is not False
            now = _now_iso()
            anim = {
                "id": "anim-" + uuid.uuid4().hex[:8],
                "name": name,
                "prop": inst["id"],
                "duration": round(duration, 2),
                "loop": loop,
                "keyframes": kfs,
                "created_at": now,
                "updated_at": now,
            }
            state["animations"].append(anim)
            if auto_play:
                inst["playing"] = anim["id"]
                inst["play_token"] = int(inst.get("play_token") or 0) + 1
            _save_state(state)
            command = {"action": "create_animation", "animation": anim, "prop": inst["id"], "play": auto_play}
            result = {
                "ok": True,
                "animation": _anim_summary(anim),
                "playing": auto_play,
            }
            return command, result, _enrich(state, library)

        if action == "update_animation":
            anim = _resolve_animation(state, obj.get("animation"))
            if not anim:
                return fail(f"找不到动画「{obj.get('animation') or ''}」。当前动画序列：{hint_anims}。")
            if "name" in obj and isinstance(obj["name"], str) and obj["name"].strip():
                anim["name"] = obj["name"].strip()[:MAX_ANIMATION_NAME]
            if "prop" in obj and obj["prop"] is not None:
                new_inst = _resolve_instance(state, library, obj.get("prop"))
                if not new_inst:
                    return fail(f"找不到道具「{obj.get('prop') or ''}」。当前画面中的道具：{hint_props}。")
                if new_inst["id"] != anim.get("prop"):
                    old_inst = next((i for i in state["instances"] if i.get("id") == anim.get("prop")), None)
                    if old_inst and old_inst.get("playing") == anim["id"]:
                        old_inst["playing"] = None
                    anim["prop"] = new_inst["id"]
            if "duration" in obj and obj["duration"] is not None:
                duration = _num(obj.get("duration"), 0.2, 60.0)
                if duration is None:
                    return fail("duration 必须是数字（0.2 ~ 60 秒）。")
                anim["duration"] = round(duration, 2)
            if "loop" in obj and obj["loop"] is not None:
                anim["loop"] = bool(obj["loop"])
            if "keyframes" in obj and obj["keyframes"] is not None:
                kfs = _normalize_keyframes(obj.get("keyframes"))
                if not kfs:
                    return fail(
                        "keyframes 无效：至少需要 1 帧，且每帧要有 position / rotation / scale 之一。"
                    )
                anim["keyframes"] = kfs
            anim["updated_at"] = _now_iso()
            target = next((i for i in state["instances"] if i.get("id") == anim.get("prop")), None)
            if target and target.get("playing") == anim["id"]:
                target["play_token"] = int(target.get("play_token") or 0) + 1
            _save_state(state)
            command = {"action": "update_animation", "animation": anim, "prop": anim["prop"]}
            result = {"ok": True, "animation": _anim_summary(anim)}
            return command, result, _enrich(state, library)

        if action == "delete_animation":
            anim = _resolve_animation(state, obj.get("animation"))
            if not anim:
                return fail(f"找不到动画「{obj.get('animation') or ''}」。当前动画序列：{hint_anims}。")
            state["animations"] = [a for a in state["animations"] if a.get("id") != anim["id"]]
            for inst in state["instances"]:
                if inst.get("playing") == anim["id"]:
                    inst["playing"] = None
            _save_state(state)
            command = {"action": "delete_animation", "animation_id": anim["id"], "animation": anim}
            result = {"ok": True, "deleted": _anim_summary(anim)}
            return command, result, _enrich(state, library)

        if action == "play_animation":
            anim = _resolve_animation(state, obj.get("animation"))
            if not anim:
                return fail(f"找不到动画「{obj.get('animation') or ''}」。当前动画序列：{hint_anims}。")
            inst = next((i for i in state["instances"] if i.get("id") == anim.get("prop")), None)
            if not inst:
                return fail("这个动画关联的道具已经不在画面里了。")
            inst["playing"] = anim["id"]
            inst["play_token"] = int(inst.get("play_token") or 0) + 1
            _save_state(state)
            command = {"action": "play_animation", "animation": anim, "prop": inst["id"]}
            result = {"ok": True, "animation": _anim_summary(anim), "prop": inst["id"]}
            return command, result, _enrich(state, library)

        if action == "stop_animation":
            inst = None
            if obj.get("animation") is not None:
                anim = _resolve_animation(state, obj.get("animation"))
                if not anim:
                    return fail(f"找不到动画「{obj.get('animation') or ''}」。当前动画序列：{hint_anims}。")
                inst = next((i for i in state["instances"] if i.get("id") == anim.get("prop")), None)
            if inst is None and obj.get("prop") is not None:
                inst = _resolve_instance(state, library, obj.get("prop"))
                if not inst:
                    return fail(f"找不到道具「{obj.get('prop') or ''}」。当前画面中的道具：{hint_props}。")
            if inst is None:
                return fail("stop_animation 需要提供 prop 或 animation。")
            inst["playing"] = None
            _save_state(state)
            command = {"action": "stop_animation", "prop": inst["id"], "reset": bool(obj.get("reset", True))}
            result = {"ok": True, "prop": inst["id"], "stopped": True}
            return command, result, _enrich(state, library)

        return fail(
            f"未知或不支持的 action「{obj.get('action') or ''}」；prop_control 只负责动画，支持 "
            "create_animation、update_animation、delete_animation、play_animation、stop_animation、list。"
            "道具的位置、方向、大小和复位只能由用户在舞台上手动调整，不能通过工具修改。"
        )


def prompt_block(ctrl_mode: str = "tools") -> str:
    """System-prompt section describing the props currently on stage."""
    with _lock:
        library = _load_library()
        state = _load_state()
        view = _enrich(state, library)
    if not view["instances"]:
        return ""
    by_inst = {i["id"]: i for i in view["instances"]}
    anims_by_id = {a["id"]: a for a in view["animations"]}
    lines: list[str] = []
    lines.append("\n\n【3D 舞台上的道具】")
    lines.append(
        "舞台上当前摆放着以下道具（世界坐标单位米：x 正方向是画面右侧，y 向上，z 正方向朝镜头；"
        "原点是角色脚下地面中心；旋转为度数 [绕X俯仰, 绕Y水平转向, 绕Z侧倾]，缩放为倍率）："
    )
    for inst in view["instances"]:
        playing = anims_by_id.get(inst.get("playing") or "")
        play_txt = f"，正在播放动画「{playing['name']}」" if playing else ""
        lines.append(
            f"- 实例 {inst['id']}「{inst['title']}」：{inst['description']}；"
            f"位置 {_fmt_vec(inst.get('position'))}，旋转 {_fmt_vec(inst.get('rotation'))}，"
            f"缩放 {_fmt_num(inst.get('scale'))}{play_txt}"
        )
    if view["animations"]:
        lines.append("已有动画序列：")
        for anim in view["animations"]:
            target = by_inst.get(anim.get("prop") or "")
            title = target["title"] if target else anim.get("prop")
            lines.append(
                f"- 动画 {anim['id']}「{anim['name']}」作用于 {anim['prop']}（{title}），"
                f"时长 {_fmt_num(anim.get('duration'))} 秒，{'循环播放' if anim.get('loop') else '播放一次'}，"
                f"{len(anim.get('keyframes') or [])} 个关键帧"
            )
    else:
        lines.append("已有动画序列：无")
    if ctrl_mode == "tools":
        lines.append(
            "道具的位置、方向和大小由用户在舞台上手动摆放（可以拖动、旋转、缩放、复位）；"
            "你没有修改道具位置、方向、大小或复位的工具，也绝对不要尝试改动道具本身。"
            "你只能调用 `prop_control` 工具管理这些道具的动画："
            "基于道具当前位置编写关键帧动画并添加为动画序列（action=\"create_animation\"，默认 auto_play=true 立即执行），"
            "修改已有动画（action=\"update_animation\"），删除动画（action=\"delete_animation\"），"
            "播放/停止动画（action=\"play_animation\" / \"stop_animation\"），查看当前列表（action=\"list\"）。"
        )
        lines.append(
            "- 关键帧坐标以道具当前位置为基准：t=0 和 t=1 的关键帧应使用或贴近道具当前位置（见上方列表），"
            "中间帧只在当前位置附近做小幅移动/旋转/缩放，不要写到远处，也不要把道具搬到别处。"
            "格式：[{\"t\":0,\"position\":[x,y,z]},{\"t\":0.5,\"position\":[x2,y,z]},{\"t\":1,\"position\":[x,y,z]}]，"
            "t 取 0~1；每帧可写 position / rotation / scale，未写的通道沿用道具当前位置/旋转/缩放。"
            "例如往复运动：首尾关键帧与当前位置一致、中间帧在当前位置附近偏移，并设 loop=true。"
        )
        lines.append(
            "- 动画位移幅度建议小一点（约 0.1~0.6 米），保持道具始终在舞台取景范围内。"
        )
        lines.append(
            "- 需要连续多步操作时（例如先 create_animation 创建动画并自动播放，再 update_animation 调整参数），"
            "请依次多次调用 prop_control（每次一个 action），等每次工具返回后再进行下一步，全部完成后再写台词。"
        )
        lines.append(
            "- 只有用户要求制作、修改、删除、播放/停止道具动画，或你需要回应画面中的道具时才调用 prop_control；"
            "台词里绝不要提到工具名、参数或 JSON。"
        )
    else:
        lines.append("你可以结合画面里这些道具的位置与状态自然回应。")
    return "\n".join(lines) + "\n"


def prop_control_tool() -> dict[str, Any]:
    """OpenAI-compatible tool schema for stage prop animation sequences."""
    with _lock:
        library = _load_library()
        state = _load_state()
        hint_props = _props_hint(state, library)
        hint_where = _props_where_hint(state, library)
        hint_anims = _anims_hint(state)
    return {
        "type": "function",
        "function": {
            "name": PROP_TOOL_NAME,
            "description": (
                "管理 3D 舞台画面里已摆放道具的动画序列（只负责动画）："
                "基于道具当前位置编写关键帧动画并添加为动画序列（可循环往复）并执行，"
                "以及修改、删除、播放、停止已有动画。"
                "不能修改道具本身的位置、方向、大小，也没有复位道具的功能（这些只能由用户在舞台上手动操作）。"
                f"当前画面中的道具：{hint_props}；位置参考：{hint_where}；当前动画序列：{hint_anims}。"
                "需要多步操作（例如先创建动画、再修改参数、再播放）时可以连续多次调用本工具，"
                "等每次结果返回后再执行下一步，全部完成后再写台词。"
                "只在需要管理道具动画时调用；台词里不要提工具名、参数或 JSON。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "create_animation",
                            "update_animation",
                            "delete_animation",
                            "play_animation",
                            "stop_animation",
                            "list",
                        ],
                        "description": (
                            "create_animation=用关键帧新建动画序列（默认立即播放）；"
                            "update_animation=修改已有动画的名称/时长/循环/关键帧/目标道具；"
                            "delete_animation=删除动画；play_animation=播放已有动画；stop_animation=停止动画；"
                            "list=查看当前道具与动画。本工具不能修改或复位道具的位置/方向/大小。"
                        ),
                    },
                    "prop": {
                        "type": "string",
                        "description": f"道具实例 id 或标题。当前：{hint_props}",
                    },
                    "animation": {
                        "type": "string",
                        "description": f"动画序列 id 或名称（play/stop/update/delete 时使用）。当前：{hint_anims}",
                    },
                    "name": {
                        "type": "string",
                        "description": "动画名称：create_animation 新建时使用，update_animation 时用于改名。",
                    },
                    "duration": {
                        "type": "number",
                        "minimum": 0.2,
                        "maximum": 60,
                        "description": "动画时长（秒），默认 2.0；循环动画每轮时长。",
                    },
                    "loop": {
                        "type": "boolean",
                        "description": "是否循环播放（往复动画设为 true）。",
                    },
                    "keyframes": {
                        "type": "array",
                        "description": (
                            "关键帧列表（1~32 帧，t 为 0~1 的归一化时间）；每帧可写 position / rotation / scale，"
                            "未写的通道沿用道具当前位置/旋转/缩放。位置坐标必须基于道具当前位置（见描述中的位置参考），"
                            "首尾关键帧与当前位置一致或贴近，中间帧在当前位置附近小幅偏移。"
                            "例如道具当前位置为 [x,y,z] 的左右往复：[{\"t\":0,\"position\":[x,y,z]},"
                            "{\"t\":0.5,\"position\":[x+0.4,y,z]},{\"t\":1,\"position\":[x,y,z]}]。"
                        ),
                        "items": {
                            "type": "object",
                            "properties": {
                                "t": {"type": "number", "minimum": 0, "maximum": 1},
                                "position": {
                                    "type": "array",
                                    "items": {"type": "number"},
                                    "minItems": 3,
                                    "maxItems": 3,
                                    "description": "关键帧位置（米，绝对坐标），基于道具当前位置附近小幅偏移。",
                                },
                                "rotation": {
                                    "type": "array",
                                    "items": {"type": "number"},
                                    "minItems": 3,
                                    "maxItems": 3,
                                    "description": "关键帧旋转（度）。",
                                },
                                "scale": {
                                    "type": "number",
                                    "minimum": 0.05,
                                    "maximum": 8,
                                    "description": "关键帧缩放倍率（仅动画过程中变化，不改道具基准大小）。",
                                },
                            },
                        },
                    },
                    "auto_play": {
                        "type": "boolean",
                        "description": "create_animation 创建后是否立即播放，默认 true。",
                    },
                },
                "required": ["action"],
            },
        },
    }
