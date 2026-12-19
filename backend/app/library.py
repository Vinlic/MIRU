"""Character library: manually imported VRM avatars + cloth-analysis profiles.

The import pipeline is driven by the frontend (which renders the VRM in a
throwaway WebGL context and reports real progress), with three backend steps:

  1. ``upload``  — receive a .vrm, hash it, dedupe, verify it is a real VRM GLB.
  2. ``analyze`` — the frontend extracts garment candidates from the mesh
                   topology / skin weights and renders previews; the local
                   vision-language model classifies which candidates are
                   free-hanging cloth (skirt / dress / apron / cape / sleeve).
  3. ``commit``  — move the model into ``data/models``, save the thumbnail and
                   the cloth profile JSON, and register the character in
                   ``persona`` so it shows up in the library and sessions.

Everything imported lives under ``data/`` and is served from ``/user-models``
and ``/cloth-profiles``; model files themselves are never modified.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import io
import json
import logging
import os
import re
import struct
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps
from starlette.datastructures import UploadFile

from . import config, persona
from .imaging import ImageError, normalize_image_data_url

log = logging.getLogger("miru.library")

UPLOAD_ID_RE = re.compile(r"^[0-9a-f]{16}$")
DATA_URL_RE = re.compile(r"^data:image/(?:jpeg|jpg|png);base64,(.+)$", re.DOTALL | re.IGNORECASE)

CLOTH_ROLES = (
    "skirt",
    "dress",
    "apron",
    "cape",
    "sleeve",
    "ribbon",
    "top",
    "pants",
    "hair",
    "body",
    "accessory",
    "other",
)
PINS = ("waist", "shoulder", "neck", "arm", "none")
# Fabric feel of a cloth part; the frontend maps each to simulation parameters
# (gravity, damping, anchor softness, stretch / bend stiffness).
FABRICS = (
    "chiffon",
    "lace",
    "silk",
    "knit",
    "cotton",
    "linen",
    "pleated",
    "wool",
    "denim",
    "leather",
    "other",
)
# Roles that are never simulated as free-hanging cloth even if the model says so.
NON_CLOTH_ROLES = ("pants", "hair", "body", "accessory")
MAX_CANDIDATES = 24
MAX_IMAGES = 4
IMPORT_TTL_SECONDS = 2 * 3600.0

ROLE_LABELS = {
    "hips": "髋部",
    "spine": "脊柱",
    "chest": "胸部",
    "upperchest": "上胸",
    "neck": "颈部",
    "head": "头部",
    "leftshoulder": "左肩",
    "rightshoulder": "右肩",
    "leftupperarm": "左上臂",
    "rightupperarm": "右上臂",
    "leftlowerarm": "左前臂",
    "rightlowerarm": "右前臂",
    "lefthand": "左手",
    "righthand": "右手",
    "leftupperleg": "左大腿",
    "rightupperleg": "右大腿",
    "leftlowerleg": "左小腿",
    "rightlowerleg": "右小腿",
    "leftfoot": "左脚",
    "rightfoot": "右脚",
    "lefttoes": "左脚趾",
    "righttoes": "右脚趾",
    "other": "其他骨骼",
}


class LibraryError(ValueError):
    """User-facing import/library error (HTTP 400 unless a subclass says otherwise)."""

    status = 400


class UploadTooLarge(LibraryError):
    status = 413


class DuplicateModel(LibraryError):
    status = 409


class LLMUnavailable(RuntimeError):
    """The local vision model failed or its output could not be parsed."""


# ---------------------------------------------------------------------------
# Uploads
# ---------------------------------------------------------------------------
def _tmp_paths(upload_id: str) -> tuple[Path, Path]:
    return (
        config.IMPORT_TMP_DIR / f"{upload_id}.vrm",
        config.IMPORT_TMP_DIR / f"{upload_id}.json",
    )


def cleanup_stale_imports(max_age: float = IMPORT_TTL_SECONDS) -> None:
    directory = config.IMPORT_TMP_DIR
    if not directory.exists():
        return
    cutoff = time.time() - max_age
    for p in directory.iterdir():
        try:
            if p.is_file() and p.stat().st_mtime < cutoff:
                p.unlink()
        except OSError:
            pass


def read_upload_meta(upload_id: str) -> dict[str, Any]:
    if not isinstance(upload_id, str) or not UPLOAD_ID_RE.fullmatch(upload_id):
        raise LibraryError("上传编号无效")
    vrm_path, sidecar = _tmp_paths(upload_id)
    if not vrm_path.exists() or not sidecar.exists():
        raise LibraryError("上传已过期或不存在，请重新导入")
    try:
        meta = json.loads(sidecar.read_text(encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        raise LibraryError("上传记录损坏，请重新导入") from e
    if not isinstance(meta, dict):
        raise LibraryError("上传记录损坏，请重新导入")
    meta["upload_id"] = upload_id
    return meta


def inspect_vrm(path: Path) -> dict[str, Any]:
    """Cheaply validate a GLB container and check it carries a VRM extension."""
    size = path.stat().st_size
    with path.open("rb") as f:
        header = f.read(12)
        if len(header) < 12 or header[:4] != b"glTF":
            raise LibraryError("文件不是有效的 GLB / VRM 模型（缺少 glTF 文件头）")
        version, _declared_len = struct.unpack_from("<II", header, 4)
        if version != 2:
            raise LibraryError("只支持 glTF 2.0 格式的 VRM 模型")
        chunk_head = f.read(8)
        if len(chunk_head) < 8:
            raise LibraryError("模型文件不完整")
        chunk_len, chunk_type = struct.unpack("<II", chunk_head)
        if chunk_type != 0x4E4F534A or chunk_len <= 0 or chunk_len > 64 * 1024 * 1024 or chunk_len > size:
            raise LibraryError("模型文件不是有效的 GLB / VRM")
        raw = f.read(chunk_len)
    try:
        gltf = json.loads(raw.decode("utf-8"))
    except Exception as e:  # noqa: BLE001
        raise LibraryError("模型文件不是有效的 GLB / VRM（JSON 解析失败）") from e
    if not isinstance(gltf, dict):
        raise LibraryError("模型文件不是有效的 VRM")
    extensions = gltf.get("extensions")
    ext_keys = set(extensions.keys()) if isinstance(extensions, dict) else set()
    used = set(gltf.get("extensionsUsed") or [])
    found = {"VRM", "VRMC_vrm"} & (ext_keys | used)
    if not found:
        raise LibraryError("这个 GLB 不是 VRM 模型（缺少 VRM / VRMC_vrm 扩展）")
    return {
        "vrm_version": "1.0" if "VRMC_vrm" in found else "0.x",
        "mesh_count": len(gltf.get("meshes") or []),
        "material_count": len(gltf.get("materials") or []),
    }


async def save_upload(upload: UploadFile) -> dict[str, Any]:
    """Stream an uploaded .vrm to the temp dir, hashing + validating it."""
    cleanup_stale_imports()
    config.IMPORT_TMP_DIR.mkdir(parents=True, exist_ok=True)
    filename = os.path.basename(upload.filename or "avatar.vrm").strip() or "avatar.vrm"
    if not filename.lower().endswith(".vrm"):
        raise LibraryError("只支持 .vrm 格式的模型文件")

    upload_id = uuid.uuid4().hex[:16]
    vrm_path, sidecar = _tmp_paths(upload_id)
    max_bytes = max(1, int(config.IMPORT_MAX_MB)) * 1024 * 1024
    digest = hashlib.sha256()
    size = 0
    try:
        with vrm_path.open("wb") as out:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > max_bytes:
                    raise UploadTooLarge(f"模型文件太大（上限 {config.IMPORT_MAX_MB} MB）")
                digest.update(chunk)
                out.write(chunk)
        if size == 0:
            raise LibraryError("模型文件是空的")
        sha256 = digest.hexdigest()
        existing = persona.find_custom_by_sha(sha256)
        if existing:
            name = persona.CHARACTERS[existing]["name"]
            raise DuplicateModel(f"这个模型已经导入过了（角色「{name}」）")
        info = await asyncio.to_thread(inspect_vrm, vrm_path)
        meta = {
            "upload_id": upload_id,
            "filename": filename,
            "size": size,
            "sha256": sha256,
            "created_at": time.time(),
            **info,
        }
        sidecar.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        return meta
    except BaseException:
        for p in (vrm_path, sidecar):
            try:
                p.unlink()
            except OSError:
                pass
        raise


# ---------------------------------------------------------------------------
# Cloth-region analysis (local VLM)
# ---------------------------------------------------------------------------
CLOTH_ANALYZE_SYSTEM = """你是一名 3D 角色服装分析助手。用户会给出从一个 VRM 模型里自动提取的若干「候选部件」，并附上一张编号对照图：图中每一格左上角有 #编号，对应候选部件的 id；浅灰色是角色整体轮廓，彩色高亮部分就是该候选部件。

请判断每个候选部件里，哪些是需要布料模拟的柔软垂挂 / 飘动服装（裙子、连衣裙、围裙、披风、斗篷、宽袖、细长飘带/蝴蝶结飘尾等），并为每个候选标注角色类型、固定点以及**布料材质/质感**（它会决定运行时布料的弹性、垂坠感和重量）。

只输出一个合法的 JSON 对象，不要输出任何解释、Markdown 或代码块，格式如下：
{"parts":[{"id":"c1","role":"skirt","cloth":true,"pin":"waist","fabric":"cotton","confidence":0.9}]}

规则：
- role 只能是 skirt(半身裙) / dress(连衣裙) / apron(围裙) / cape(披风斗篷) / sleeve(袖子) / ribbon(飘带/蝴蝶结长尾/丝带等细长装饰布料) / top(上衣) / pants(裤子) / hair(头发) / body(身体皮肤) / accessory(饰品配件) / other 之一。
- cloth=true 表示“属于服装布料、需要布料模拟的部件”：**上衣/衬衫/背心/外套等上衣本体（role=top）也属于布料，应 cloth=true**（运行时从肩颈处悬挂并模拟，可被拖动/撕碎）；除裙子/裙摆/连衣裙/围裙/披风斗篷/宽袖外，**细长、会飘动的缎带/飘带/蝴蝶结长尾**（即使材质名是 accessories 也算，role=ribbon，pin=none）也为 cloth=true。裤子、头发、身体皮肤、鞋子、项链/耳饰/小蝴蝶结结头等硬质小饰品一律 cloth=false。
- pin 表示该部件最固定的位置：裙子/围裙通常 waist，连衣裙 waist 或 shoulder，上衣/外套 shoulder，披风 shoulder 或 neck，袖子 arm，飘带 ribbon 用 none（根部顶部会自动固定），其余 none。
- fabric 仅对 cloth=true 的部件有意义，只能是：
  chiffon(雪纺/薄纱/欧根纱：轻薄半透明、最飘逸) /
  lace(蕾丝：轻盈镂空) /
  silk(丝绸/缎面：顺滑、垂坠、有光泽) /
  knit(针织/毛衣：柔软有弹性) /
  cotton(棉布/衬衫布/女仆围裙：常见中等厚度) /
  linen(亚麻：干爽垂坠、褶皱自然) /
  pleated(百褶裙/制服裙：有压褶、挺括) /
  wool(毛呢/大衣：厚实挺括) /
  denim(牛仔布：厚硬、少飘动) /
  leather(皮革：最厚最硬) /
  other(无法判断) 之一；
  cloth=false 时 fabric 写 "none"。
- 判断 fabric 时结合材质名、网格名、部件形态与图片外观（光泽、褶皱、厚薄、蓬松度）；
  拿不准时选 cotton，不要编造不在列表里的值。
- 必须为列表里的每个 id 都给出结果；拿不准时降低 confidence。"""

CLOTH_ANALYZE_RETRY = (
    '上面的输出不是合法 JSON。请只输出一个合法 JSON 对象，格式为 '
    '{"parts":[{"id":"c1","role":"skirt","cloth":true,"pin":"waist","fabric":"cotton","confidence":0.9}]}，'
    "不要任何解释或代码块。"
)


def _coerce_float(value: Any, default: float = 0.0) -> float:
    if isinstance(value, bool):
        return default
    try:
        f = float(value)
    except (TypeError, ValueError):
        return default
    if f != f or f in (float("inf"), float("-inf")):
        return default
    return f


def _sanitize_candidates(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        raise LibraryError("缺少服装候选部件数据")
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for i, item in enumerate(raw[:MAX_CANDIDATES]):
        if not isinstance(item, dict):
            continue
        cid = str(item.get("id") or f"c{i + 1}").strip()
        if not cid or cid in seen or len(cid) > 24:
            continue
        seen.add(cid)
        bones_in = item.get("bones")
        bones: list[dict[str, Any]] = []
        if isinstance(bones_in, list):
            for b in bones_in[:6]:
                if not isinstance(b, dict):
                    continue
                bones.append(
                    {
                        "name": str(b.get("name") or "")[:80],
                        "role": str(b.get("role") or "other")[:40],
                        "weight": round(max(0.0, min(1.0, _coerce_float(b.get("weight"), 0.0))), 3),
                    }
                )
        out.append(
            {
                "id": cid,
                "mesh_name": str(item.get("mesh_name") or "")[:120],
                "material_name": str(item.get("material_name") or "")[:120],
                "vertex_count": int(_coerce_float(item.get("vertex_count"), 0.0)),
                "y_min": round(max(0.0, min(1.0, _coerce_float(item.get("y_min"), 0.0))), 4),
                "y_max": round(max(0.0, min(1.0, _coerce_float(item.get("y_max"), 0.0))), 4),
                "width": round(max(0.0, _coerce_float(item.get("width"), 0.0)), 3),
                "height": round(max(0.0, _coerce_float(item.get("height"), 0.0)), 3),
                "depth": round(max(0.0, _coerce_float(item.get("depth"), 0.0)), 3),
                "center_x": round(_coerce_float(item.get("center_x"), 0.0), 3),
                "bones": bones,
                "transparent": bool(item.get("transparent")),
                "double_sided": bool(item.get("double_sided")),
                "color": str(item.get("color") or "#888888")[:16],
            }
        )
    if not out:
        raise LibraryError("没有可用的服装候选部件")
    return out


def _describe_candidate(index: int, c: dict[str, Any]) -> str:
    bones_txt = "、".join(
        f"{b['name']}({ROLE_LABELS.get(b['role'].lower(), b['role'])},{round(b['weight'] * 100)}%)"
        for b in c["bones"]
        if b["name"]
    ) or "无"
    cx = c["center_x"]
    cx_txt = f"{cx:+.2f}m"
    return (
        f"{index}) id={c['id']} 网格名=\"{c['mesh_name']}\" 材质名=\"{c['material_name']}\" "
        f"顶点={c['vertex_count']} 竖直范围={round(c['y_min'] * 100)}%~{round(c['y_max'] * 100)}% "
        f"包围尺寸={c['width']:.2f}×{c['height']:.2f}×{c['depth']:.2f}m 水平偏移={cx_txt} "
        f"主要骨骼={bones_txt} 透明={('是' if c['transparent'] else '否')} "
        f"双面={('是' if c['double_sided'] else '否')} 高亮色={c['color']}"
    )


def _build_analyze_messages(
    candidates: list[dict[str, Any]], image_urls: list[str], model_name: str | None
) -> list[dict[str, Any]]:
    header = "请分析下面这些候选部件（编号对照图已附上）："
    if model_name:
        header = f"模型文件名：{model_name}\n" + header
    lines = [header] + [_describe_candidate(i, c) for i, c in enumerate(candidates, 1)]
    lines.append(
        "请逐个判断并在 JSON 的 parts 数组里给出：id、role、cloth、pin、confidence（0~1）。"
    )
    content: list[dict[str, Any]] = [{"type": "text", "text": "\n".join(lines)}]
    for url in image_urls:
        content.append({"type": "image_url", "image_url": {"url": url}})
    return [
        {"role": "system", "content": CLOTH_ANALYZE_SYSTEM},
        {"role": "user", "content": content},
    ]


def _extract_json_object(raw: str) -> dict[str, Any]:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("模型输出为空")
    s = raw.strip()
    s = re.sub(r"^```(?:json)?\s*", "", s, flags=re.IGNORECASE)
    s = re.sub(r"\s*```$", "", s)
    start = s.find("{")
    end = s.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("模型输出里没有 JSON 对象")
    try:
        data = json.loads(s[start : end + 1])
    except json.JSONDecodeError as e:
        raise ValueError(f"模型输出的 JSON 无法解析: {e}") from e
    if not isinstance(data, dict):
        raise ValueError("模型输出不是 JSON 对象")
    return data


def _clean_fabric(value: Any, cloth: bool) -> str:
    if not cloth:
        return "other"
    fabric = str(value or "").strip().lower()
    if fabric in FABRICS:
        return fabric
    if fabric in ("none", ""):
        return "cotton"
    return "other"


def parse_cloth_verdicts(raw: str, candidate_ids: list[str]) -> list[dict[str, Any]]:
    data = _extract_json_object(raw)
    parts = data.get("parts")
    if not isinstance(parts, list):
        raise ValueError("模型输出的 JSON 缺少 parts 列表")
    wanted = set(candidate_ids)
    seen: set[str] = set()
    verdicts: list[dict[str, Any]] = []
    for item in parts:
        if not isinstance(item, dict):
            continue
        cid = str(item.get("id") or "").strip()
        if cid not in wanted or cid in seen:
            continue
        role = str(item.get("role") or "other").strip().lower()
        if role not in CLOTH_ROLES:
            role = "other"
        pin = str(item.get("pin") or "none").strip().lower()
        if pin not in PINS:
            pin = "none"
        cloth = bool(item.get("cloth"))
        if role in NON_CLOTH_ROLES:
            cloth = False
        confidence = max(0.0, min(1.0, _coerce_float(item.get("confidence"), 0.5)))
        fabric = _clean_fabric(item.get("fabric"), cloth)
        verdicts.append(
            {
                "id": cid,
                "role": role,
                "cloth": cloth,
                "pin": pin,
                "fabric": fabric,
                "confidence": round(confidence, 3),
            }
        )
        seen.add(cid)
    if not verdicts:
        raise ValueError("模型没有返回任何候选部件的判定")
    return verdicts


async def analyze_cloth_with_llm(
    llm: Any,
    candidates_raw: Any,
    images_raw: Any,
    model_name: str | None = None,
) -> dict[str, Any]:
    """Ask the local vision model which garment candidates are cloth parts."""
    started = time.perf_counter()
    candidates = _sanitize_candidates(candidates_raw)
    images = images_raw if isinstance(images_raw, list) else []
    if len(images) > MAX_IMAGES:
        raise LibraryError(f"预览图最多 {MAX_IMAGES} 张")
    image_urls: list[str] = []
    for raw in images:
        try:
            url, _meta = normalize_image_data_url(raw, max_edge=1024)
        except ImageError as e:
            raise LibraryError(f"预览图无效：{e}") from e
        image_urls.append(url)

    messages = _build_analyze_messages(candidates, image_urls, model_name)
    options = {
        "max_tokens": config.IMPORT_ANALYZE_MAX_TOKENS,
        "temperature": 0.1,
        "top_p": 0.9,
        "top_k": 20,
        "reasoning_effort": "none",
        "presence_penalty": 0.0,
    }
    candidate_ids = [c["id"] for c in candidates]
    try:
        raw = await llm.complete(messages, **options)
    except Exception as e:  # noqa: BLE001 - LLMError or transport failure
        raise LLMUnavailable(str(e)) from e

    verdicts: list[dict[str, Any]] | None = None
    try:
        verdicts = parse_cloth_verdicts(raw, candidate_ids)
    except ValueError:
        retry_messages = messages + [
            {"role": "assistant", "content": (raw or "")[:1200]},
            {"role": "user", "content": CLOTH_ANALYZE_RETRY},
        ]
        try:
            raw2 = await llm.complete(retry_messages, **options)
        except Exception as e:  # noqa: BLE001
            raise LLMUnavailable(str(e)) from e
        try:
            verdicts = parse_cloth_verdicts(raw2, candidate_ids)
        except ValueError as e:
            raise LLMUnavailable(f"模型未能返回可用的识别结果（{e}）") from e

    return {
        "verdicts": verdicts,
        "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
    }


# ---------------------------------------------------------------------------
# Commit
# ---------------------------------------------------------------------------
def _sanitize_profile(raw: Any, character_id: str, sha256: str, filename: str) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise LibraryError("布料分析数据格式不正确")
    parts_in = raw.get("parts")
    if not isinstance(parts_in, list) or len(parts_in) > 64:
        raise LibraryError("布料分析数据缺少 parts")

    source = str(raw.get("source") or "heuristic").strip().lower()
    if source not in ("vlm", "heuristic"):
        source = "heuristic"

    parts_out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in parts_in:
        if not isinstance(item, dict):
            continue
        pid = str(item.get("id") or "").strip()
        if not pid or pid in seen or len(pid) > 24:
            continue
        seen.add(pid)

        ranges: list[list[int]] = []
        total = 0
        raw_ranges = item.get("vertex_ranges")
        if isinstance(raw_ranges, list):
            for r in raw_ranges[:4096]:
                if not (isinstance(r, list) and len(r) == 2):
                    continue
                a, b = r
                if isinstance(a, bool) or isinstance(b, bool) or not isinstance(a, int) or not isinstance(b, int):
                    continue
                if a < 0 or b < a or b > 2_000_000:
                    continue
                ranges.append([a, b])
                total += b - a + 1
                if total > 500_000:
                    break

        role = str(item.get("role") or "other").strip().lower()
        if role not in CLOTH_ROLES:
            role = "other"
        pin = str(item.get("pin") or "none").strip().lower()
        if pin not in PINS:
            pin = "none"
        cloth = bool(item.get("cloth"))
        if role in NON_CLOTH_ROLES:
            cloth = False
        confidence = round(max(0.0, min(1.0, _coerce_float(item.get("confidence"), 0.5))), 3)

        fabric = _clean_fabric(item.get("fabric"), cloth)
        part: dict[str, Any] = {
            "id": pid,
            "role": role,
            "cloth": cloth,
            "pin": pin,
            "fabric": fabric,
            "confidence": confidence,
            "source": "vlm" if str(item.get("source")) == "vlm" else "heuristic",
            "mesh_index": item.get("mesh_index") if isinstance(item.get("mesh_index"), int) and not isinstance(item.get("mesh_index"), bool) else None,
            "mesh_name": str(item.get("mesh_name") or "")[:120],
            "material_name": str(item.get("material_name") or "")[:120],
            "vertex_count": item.get("vertex_count") if isinstance(item.get("vertex_count"), int) and not isinstance(item.get("vertex_count"), bool) else total,
            "vertex_ranges": ranges,
        }
        for key in ("y_min", "y_max"):
            value = item.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                part[key] = round(max(0.0, min(1.0, float(value))), 4)
        parts_out.append(part)

    cloth_parts = [p["id"] for p in parts_out if p["cloth"]]
    skirt_bones: list[str] = []
    raw_bones = raw.get("skirt_bones")
    if isinstance(raw_bones, list):
        for b in raw_bones[:64]:
            name = b if isinstance(b, str) else (b.get("name") if isinstance(b, dict) else None)
            if isinstance(name, str) and 0 < len(name) <= 120:
                skirt_bones.append(name)

    profile = {
        "version": 1,
        "character_id": character_id,
        "sha256": sha256,
        "source_file": filename,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "source": source,
        "parts": parts_out,
        "cloth_parts": cloth_parts,
        "skirt_bones": skirt_bones,
    }
    if len(json.dumps(profile, ensure_ascii=False).encode("utf-8")) > 6 * 1024 * 1024:
        raise LibraryError("布料分析数据过大")
    return profile


def _save_thumbnail(data_url: str, dest: Path) -> None:
    match = DATA_URL_RE.match(data_url or "")
    if not match:
        raise LibraryError("角色预览图格式不正确")
    b64 = re.sub(r"\s+", "", match.group(1))
    try:
        raw = base64.b64decode(b64, validate=False)
    except (binascii.Error, ValueError) as e:
        raise LibraryError("角色预览图无法解码") from e
    if not raw or len(raw) > config.IMPORT_THUMB_MAX_BYTES:
        raise LibraryError("角色预览图无效或过大")
    try:
        with Image.open(io.BytesIO(raw)) as im:
            im = ImageOps.exif_transpose(im).convert("RGB")
            w, h = im.size
            if w > 640 or h > 692:
                scale = min(640 / float(w), 692 / float(h))
                im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
            dest.parent.mkdir(parents=True, exist_ok=True)
            im.save(dest, format="JPEG", quality=88, optimize=True)
    except LibraryError:
        raise
    except Exception as e:  # noqa: BLE001
        raise LibraryError(f"角色预览图无法识别：{e}") from e


def _unlink_quiet(*paths: Path) -> None:
    for p in paths:
        try:
            p.unlink()
        except OSError:
            pass


def commit_import(
    upload_id: str,
    meta: dict[str, Any],
    profile_raw: Any,
    thumbnail: str,
) -> dict[str, Any]:
    upload = read_upload_meta(upload_id)
    vrm_src, sidecar = _tmp_paths(upload_id)
    sha256 = str(upload.get("sha256") or "")
    if not sha256 or not vrm_src.exists():
        raise LibraryError("上传已过期或不存在，请重新导入")
    existing = persona.find_custom_by_sha(sha256)
    if existing:
        name = persona.CHARACTERS[existing]["name"]
        raise DuplicateModel(f"这个模型已经导入过了（角色「{name}」）")

    try:
        persona.clean_import_fields(meta)
    except ValueError as e:
        raise LibraryError(str(e)) from e

    character_id = "custom-" + sha256[:8]
    if character_id in persona.CHARACTERS:
        raise DuplicateModel("这个模型已经导入过了")
    profile = _sanitize_profile(profile_raw, character_id, sha256, str(upload.get("filename") or ""))

    config.USER_MODELS_DIR.mkdir(parents=True, exist_ok=True)
    config.CLOTH_PROFILES_DIR.mkdir(parents=True, exist_ok=True)
    vrm_dest = config.USER_MODELS_DIR / f"{character_id}.vrm"
    thumb_dest = config.USER_MODELS_DIR / f"{character_id}.jpg"
    profile_dest = config.CLOTH_PROFILES_DIR / f"{character_id}.json"
    thumb_tmp = thumb_dest.with_suffix(".jpg.tmp")
    profile_tmp = profile_dest.with_suffix(".json.tmp")

    moved = False
    try:
        _save_thumbnail(thumbnail, thumb_tmp)
        profile_tmp.write_text(json.dumps(profile, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(vrm_src, vrm_dest)
        moved = True
        os.replace(thumb_tmp, thumb_dest)
        os.replace(profile_tmp, profile_dest)
        character = persona.register_custom_character(
            character_id=character_id,
            sha256=sha256,
            source_filename=str(upload.get("filename") or ""),
            meta=meta,
            model_url=f"/user-models/{character_id}.vrm",
            thumb_url=f"/user-models/{character_id}.jpg",
            cloth_profile_url=f"/cloth-profiles/{character_id}.json",
        )
    except Exception as e:
        _unlink_quiet(thumb_tmp, profile_tmp, thumb_dest, profile_dest)
        if moved:
            _unlink_quiet(vrm_dest)
        if isinstance(e, LibraryError):
            raise
        if isinstance(e, ValueError):
            raise LibraryError(str(e)) from e
        raise
    _unlink_quiet(sidecar)

    summary = {
        "source": profile["source"],
        "cloth_parts": profile["cloth_parts"],
        "part_count": len(profile["parts"]),
        "parts": [
            {
                "id": p["id"],
                "role": p["role"],
                "cloth": p["cloth"],
                "pin": p["pin"],
                "fabric": p["fabric"],
                "confidence": p["confidence"],
                "source": p["source"],
            }
            for p in profile["parts"]
        ],
        "profile_url": f"/cloth-profiles/{character_id}.json",
    }
    log.info("imported character %s (%s): cloth parts=%s source=%s", character_id, character["name"], summary["cloth_parts"], profile["source"])
    return {"character": character, "profile": summary}


def delete_custom_character(character_id: str) -> dict[str, Any]:
    rec = persona.remove_custom_character(character_id)
    if rec is None:
        raise LibraryError("角色不存在")
    _unlink_quiet(
        config.USER_MODELS_DIR / f"{character_id}.vrm",
        config.USER_MODELS_DIR / f"{character_id}.jpg",
        config.CLOTH_PROFILES_DIR / f"{character_id}.json",
    )
    return rec
