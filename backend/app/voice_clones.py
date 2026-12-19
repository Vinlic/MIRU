"""User-cloned voices built from a short reference recording.

Qwen3-TTS Base clones a voice zero-shot from a reference clip + its transcript
(ICL: ``ref_audio`` + ``ref_text``). Each cloned voice is stored locally under
``data/voice-clones/<id>/`` with the normalised 24 kHz mono reference WAV and a
small ``meta.json`` (name, transcript, language, duration).
"""
from __future__ import annotations

import copy
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import wave
from pathlib import Path
from typing import Any

import numpy as np

from . import config
from .tts import _trim_and_shorten, _wav_bytes

CLONES_DIR = config.VOICE_CLONES_DIR
CLONE_ID_RE = re.compile(r"^clone-[0-9a-f]{8}$")
NAME_MAX = 16
TEXT_MAX = 400
MIN_DURATION = 2.0
MAX_DURATION = 30.0
MAX_CLONES = 20
SILENCE_RMS = 0.003
SUPPORTED_LANGS = ("zh", "en", "ja", "ko", "yue", "auto")

AUDIO_EXTS = (".wav", ".mp3", ".m4a", ".mp4", ".webm", ".ogg", ".flac", ".aac")
CONTENT_TYPE_EXT = {
    "audio/webm": ".webm",
    "video/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/mp4": ".m4a",
    "video/mp4": ".mp4",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
    "audio/aac": ".aac",
    "audio/flac": ".flac",
    "audio/x-flac": ".flac",
    "audio/x-m4a": ".m4a",
    "audio/m4a": ".m4a",
}

_lock = threading.Lock()
_clones: dict[str, dict[str, Any]] = {}


class CloneError(ValueError):
    """Validation / processing error carrying an HTTP status hint."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


# ---------------------------------------------------------------------------
# Persistence
# ---------------------------------------------------------------------------
def _clean_name(value: Any) -> str:
    if not isinstance(value, str):
        raise CloneError(400, "音色名称必须是文本")
    s = re.sub(r"\s+", " ", value).strip()
    if not s:
        raise CloneError(400, "请给这个音色起个名字")
    if len(s) > NAME_MAX:
        raise CloneError(400, f"音色名称最多 {NAME_MAX} 个字")
    return s


def _clean_text(value: Any) -> str:
    if not isinstance(value, str):
        raise CloneError(400, "参考音频对应的文字必须是文本")
    s = value.replace("\r\n", "\n").replace("\r", "\n")
    s = re.sub(r"[ \t]+", " ", s).strip()
    if not s:
        raise CloneError(400, "缺少参考音频对应的文字，请填写音频里说的内容")
    if len(s) > TEXT_MAX:
        raise CloneError(400, f"参考音频对应的文字最多 {TEXT_MAX} 个字，请选更短的片段")
    return s


def _guess_lang(text: str) -> str:
    """Cheap script-based language guess for the voice badge when none given."""
    if re.search(r"[\u3040-\u30ff]", text):
        return "ja"
    if re.search(r"[\uac00-\ud7af]", text):
        return "ko"
    if re.search(r"[\u4e00-\u9fff]", text):
        return "zh"
    if re.search(r"[A-Za-z]", text):
        return "en"
    return "zh"


def _load_locked() -> None:
    _clones.clear()
    try:
        dirs = sorted(p for p in CLONES_DIR.iterdir() if p.is_dir())
    except FileNotFoundError:
        return
    except OSError:
        return
    records: list[dict[str, Any]] = []
    for d in dirs:
        cid = d.name
        if not CLONE_ID_RE.fullmatch(cid):
            continue
        meta_path = d / "meta.json"
        if not meta_path.exists() or not (d / "ref.wav").exists():
            continue
        try:
            raw = json.loads(meta_path.read_text(encoding="utf-8"))
            name = _clean_name(raw.get("name", ""))
            text = _clean_text(raw.get("text", ""))
            duration = max(0.0, float(raw.get("duration", 0.0)))
            lang = str(raw.get("lang") or "zh")
            if lang not in SUPPORTED_LANGS or lang == "auto":
                lang = "zh"
            created_at = float(raw.get("created_at", 0.0))
        except (OSError, ValueError, TypeError):
            continue
        records.append(
            {
                "id": cid,
                "name": name,
                "text": text,
                "lang": lang,
                "duration": round(duration, 2),
                "created_at": created_at,
            }
        )
    records.sort(key=lambda m: (m["created_at"], m["id"]))
    for rec in records:
        _clones[rec["id"]] = rec


_load_locked()


def public_voices() -> list[dict[str, Any]]:
    """Cloned voices in the same shape as persona.VOICES (for the frontend)."""
    with _lock:
        records = sorted(_clones.values(), key=lambda m: (m.get("created_at", 0.0), m["id"]))
        return [
            {
                "id": m["id"],
                "name": m["name"],
                "label": "克隆音色",
                "desc": f"克隆自 {float(m.get('duration', 0.0)):.1f} 秒参考音频",
                "lang": m.get("lang", "zh"),
                "cloned": True,
                "duration": float(m.get("duration", 0.0)),
                "created_at": m.get("created_at", 0.0),
            }
            for m in records
        ]


def get_clone(clone_id: str | None) -> dict[str, Any] | None:
    if not isinstance(clone_id, str) or not CLONE_ID_RE.fullmatch(clone_id):
        return None
    with _lock:
        rec = _clones.get(clone_id)
        return copy.deepcopy(rec) if rec else None


def is_clone(voice_id: Any) -> bool:
    return get_clone(voice_id) is not None


def ref_audio_path(clone_id: str) -> Path:
    if not CLONE_ID_RE.fullmatch(clone_id):
        raise KeyError(clone_id)
    return CLONES_DIR / clone_id / "ref.wav"


# ---------------------------------------------------------------------------
# Reference audio preparation
# ---------------------------------------------------------------------------
def _resolve_ext(filename: str, content_type: str) -> str:
    ext = Path(filename or "").suffix.lower()
    if ext in AUDIO_EXTS:
        return ext
    mime = (content_type or "").split(";")[0].strip().lower()
    ext = CONTENT_TYPE_EXT.get(mime, "")
    if ext:
        return ext
    raise CloneError(400, "不支持的音频格式，请上传 wav / mp3 / m4a / webm / ogg / flac")


def _read_wav(path: str) -> np.ndarray:
    with wave.open(path, "rb") as w:
        frames = w.getnframes()
        raw = w.readframes(frames)
    if not raw:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def prepare_reference_audio(raw: bytes, filename: str = "", content_type: str = "") -> tuple[bytes, float]:
    """Decode/normalise an uploaded reference clip to 24 kHz mono WAV.

    Returns ``(wav_bytes, duration_seconds)``; raises :class:`CloneError` with
    a user-facing message when the clip is unusable.
    """
    if not raw:
        raise CloneError(400, "没有收到参考音频")
    max_bytes = config.VOICE_CLONE_MAX_MB * 1024 * 1024
    if len(raw) > max_bytes:
        raise CloneError(413, f"参考音频文件太大（最多 {config.VOICE_CLONE_MAX_MB} MB）")
    ext = _resolve_ext(filename, content_type)
    ffmpeg = config.FFMPEG_BIN
    if not ffmpeg or not Path(ffmpeg).exists():
        raise CloneError(503, "找不到 ffmpeg，请先安装：brew install ffmpeg")

    tmp_in = tmp_wav = None
    try:
        with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as f:
            f.write(raw)
            tmp_in = f.name
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
            tmp_wav = f.name
        cmd = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            tmp_in,
            "-vn",
            "-ac",
            "1",
            "-ar",
            "24000",
            "-c:a",
            "pcm_s16le",
            tmp_wav,
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        if proc.returncode != 0:
            raise CloneError(400, f"音频解码失败：{(proc.stderr or '').strip()[:160]}")
        audio = _read_wav(tmp_wav)
    except CloneError:
        raise
    except subprocess.TimeoutExpired as e:
        raise CloneError(400, "音频解码超时，请换一个更短的片段") from e
    except Exception as e:  # noqa: BLE001
        raise CloneError(400, f"音频处理失败：{e}") from e
    finally:
        for p in (tmp_in, tmp_wav):
            if p:
                try:
                    os.unlink(p)
                except OSError:
                    pass

    if audio.size < 2400:
        raise CloneError(400, "参考音频太短了，请录制 3~30 秒清晰的说话声（推荐 5~15 秒）")
    trimmed = _trim_and_shorten(audio, 24000)
    duration = trimmed.size / 24000.0
    if duration < MIN_DURATION:
        raise CloneError(400, "参考音频太短了，请录制 3~30 秒清晰的说话声（推荐 5~15 秒）")
    if duration > MAX_DURATION:
        raise CloneError(400, "参考音频太长了，请控制在 30 秒以内（推荐 5~15 秒）")
    rms = float(np.sqrt(np.mean(trimmed * trimmed))) if trimmed.size else 0.0
    if rms < SILENCE_RMS:
        raise CloneError(400, "参考音频几乎没有声音，请换一段清晰的说话录音")
    return _wav_bytes(trimmed, 24000), round(duration, 2)


# ---------------------------------------------------------------------------
# Create / delete
# ---------------------------------------------------------------------------
def add_clone(
    *,
    name: Any,
    text: Any,
    wav_bytes: bytes,
    duration: float,
    lang: str = "zh",
) -> dict[str, Any]:
    clean_name = _clean_name(name)
    clean_text = _clean_text(text)
    clean_lang = lang if lang in SUPPORTED_LANGS else "auto"
    if clean_lang == "auto":
        clean_lang = _guess_lang(clean_text)
    if not wav_bytes:
        raise CloneError(400, "缺少参考音频")
    with _lock:
        if len(_clones) >= MAX_CLONES:
            raise CloneError(400, f"最多保留 {MAX_CLONES} 个克隆音色，请先删除不用的")
        cid = "clone-" + uuid.uuid4().hex[:8]
        while cid in _clones:
            cid = "clone-" + uuid.uuid4().hex[:8]
        meta = {
            "id": cid,
            "name": clean_name,
            "text": clean_text,
            "lang": clean_lang,
            "duration": round(float(duration), 2),
            "created_at": time.time(),
        }
        d = CLONES_DIR / cid
        try:
            d.mkdir(parents=True, exist_ok=False)
            (d / "ref.wav").write_bytes(wav_bytes)
            tmp = d / "meta.json.tmp"
            tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.replace(tmp, d / "meta.json")
        except Exception as e:  # noqa: BLE001
            shutil.rmtree(d, ignore_errors=True)
            raise CloneError(500, f"保存克隆音色失败：{e}") from e
        _clones[cid] = meta
        return copy.deepcopy(meta)


def delete_clone(clone_id: str) -> dict[str, Any]:
    if not isinstance(clone_id, str) or not CLONE_ID_RE.fullmatch(clone_id):
        raise KeyError(clone_id)
    with _lock:
        meta = _clones.pop(clone_id, None)
        if meta is None:
            raise KeyError(clone_id)
        shutil.rmtree(CLONES_DIR / clone_id, ignore_errors=True)
        return copy.deepcopy(meta)
