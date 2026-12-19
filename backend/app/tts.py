"""Local text-to-speech with Qwen3-TTS (MLX 8-bit) through mlx-audio.

Qwen3-TTS 1.7B CustomVoice runs fully on Apple Silicon, streams, and accepts a
natural-language style instruction, which is what gives the avatar an
emotion-matched voice. Audio is returned as 24 kHz mono 16-bit WAV bytes.
"""
from __future__ import annotations

import asyncio
import io
import math
import re
import subprocess
import threading
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np

from . import config


class TTSError(RuntimeError):
    pass


def _wav_bytes(audio: np.ndarray, sample_rate: int) -> bytes:
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    if audio.size == 0:
        raise TTSError("TTS 生成了空音频")
    audio = np.nan_to_num(audio, nan=0.0, posinf=0.0, neginf=0.0)
    peak = float(np.max(np.abs(audio)))
    if peak > 1e-5:
        audio = audio * (0.92 / peak)
    fade = min(int(sample_rate * 0.008), audio.size // 2)
    if fade > 0:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        audio[:fade] *= ramp
        audio[-fade:] *= ramp[::-1]
    pcm = np.clip(audio * 32767.0, -32768, 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
_WORD_RE = re.compile(r"[A-Za-z0-9]+")
_SLOW_STYLE_HINTS = ("稍慢", "慵懒", "轻缓", "迟疑")


def _active_mask(audio: np.ndarray, sr: int, win_s: float = 0.02) -> tuple[np.ndarray, int]:
    win = max(1, int(sr * win_s))
    if audio.size < win:
        return np.ones(1, dtype=bool), win
    frames = audio[: (audio.size // win) * win].reshape(-1, win)
    rms = np.sqrt(np.mean(frames.astype(np.float32) ** 2, axis=1))
    peak = float(rms.max()) if rms.size else 0.0
    threshold = max(0.015, peak * 0.05)
    return rms >= threshold, win


def _trim_and_shorten(audio: np.ndarray, sr: int) -> np.ndarray:
    """Trim leading/trailing near-silence and cap long internal dead pauses."""
    active, win = _active_mask(audio, sr)
    idx = np.where(active)[0]
    if idx.size == 0:
        return audio
    pad = int(sr * 0.035)
    start = max(0, int(idx[0] * win) - pad)
    end = min(audio.size, int((idx[-1] + 1) * win) + pad)
    data = audio[start:end]
    if data.size < win * 4:
        return data
    active, win = _active_mask(data, sr)
    max_pause = 0.36 * sr
    keep_pause = 0.24 * sr
    segments: list[tuple[int, int]] = []
    last = 0
    i = 0
    n = active.size
    while i < n:
        if active[i]:
            i += 1
            continue
        j = i
        while j < n and not active[j]:
            j += 1
        gap = (j - i) * win
        if gap > max_pause:
            segments.append((last, int(i * win + keep_pause / 2)))
            last = int(j * win - (keep_pause - keep_pause / 2))
        i = j
    segments.append((last, data.size))
    if len(segments) == 1:
        return data
    parts: list[np.ndarray] = []
    for k, (s, e) in enumerate(segments):
        seg = data[s:e]
        if k > 0 and parts:
            xf = min(int(sr * 0.006), seg.size // 4, parts[-1].size // 4)
            if xf > 0:
                prev = parts[-1]
                ramp = np.linspace(0.0, 1.0, xf, dtype=np.float32)
                parts[-1] = prev[:-xf]
                head = seg[:xf]
                seg = seg[xf:]
                parts.append((prev[-xf:] * (1 - ramp) + head * ramp).astype(np.float32))
        parts.append(seg)
    return np.concatenate(parts) if parts else data


def _pacing_expected_seconds(text: str, instruct: str) -> float:
    rate = config.TTS_TARGET_RATE * max(0.5, config.TTS_SPEED)
    if any(k in (instruct or "") for k in _SLOW_STYLE_HINTS):
        rate *= 0.9
    cjk = len(_CJK_RE.findall(text))
    words = len(_WORD_RE.findall(text))
    commas = len(re.findall(r"[，,、：:；;]", text))
    stops = len(re.findall(r"[。！？!?]", text))
    # Include typical punctuation pauses so chunks with commas/stops are not
    # sped up just to compensate for their own pauses.
    expected = cjk / max(1.0, rate) + words / 2.4 + commas * 0.10 + stops * 0.16
    return max(0.55, expected)


def _pacing_factor(audio: np.ndarray, sr: int, text: str, instruct: str) -> float:
    expected = _pacing_expected_seconds(text, instruct)
    return (audio.size / float(sr or 24000)) / expected


def _apply_atempo(audio: np.ndarray, sr: int, tempo: float) -> np.ndarray:
    if abs(tempo - 1.0) < 0.02 or audio.size == 0:
        return audio
    ffmpeg = config.FFMPEG_BIN
    if not ffmpeg:
        return audio
    cmd = [
        ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "f32le",
        "-ar",
        str(sr),
        "-ac",
        "1",
        "-i",
        "pipe:0",
        "-filter:a",
        f"atempo={tempo:.3f}",
        "-f",
        "f32le",
        "-ar",
        str(sr),
        "-ac",
        "1",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(
            cmd,
            input=np.ascontiguousarray(audio, dtype=np.float32).tobytes(),
            capture_output=True,
            timeout=15,
        )
        if proc.returncode != 0 or len(proc.stdout) < 4:
            return audio
        out = np.frombuffer(proc.stdout, dtype=np.float32).copy()
        return out if out.size else audio
    except Exception:  # noqa: BLE001
        return audio


def _normalize_pacing(audio: np.ndarray, sr: int, text: str, instruct: str) -> np.ndarray:
    """Trim pauses and gently tempo-adjust one chunk toward the target pace."""
    if not config.TTS_PACING_NORMALIZE:
        return audio
    trimmed = _trim_and_shorten(audio, sr)
    factor = _pacing_factor(trimmed, sr, text, instruct)
    tempo = 1.0
    if factor > 1.12:
        tempo = min(config.TTS_MAX_TEMPO, factor)
    elif factor < 0.82:
        tempo = max(0.72, factor)
    return _apply_atempo(trimmed, sr, tempo)


class LocalTTS:
    def __init__(self, model_path: Path, repo_id: str) -> None:
        self.model_path = Path(model_path)
        self.repo_id = repo_id
        self.status = "idle"  # idle | loading | ready | error
        self.error: str | None = None
        self.model: Any = None
        self.sample_rate: int = 24000
        self.voices: list[str] = []
        self.lock = threading.Lock()
        self.warm_ms: float | None = None

    @property
    def ref(self) -> str:
        if (self.model_path / "config.json").exists():
            return str(self.model_path)
        return self.repo_id

    def _load_sync(self) -> None:
        if self.model is not None:
            return
        self.status = "loading"
        started = time.perf_counter()
        try:
            from mlx_audio.tts.utils import load_model

            model = load_model(Path(self.ref))
            self.model = model
            try:
                self.voices = list(model.get_supported_speakers())
            except Exception:  # noqa: BLE001
                self.voices = []
            self.sample_rate = int(getattr(model, "sample_rate", 24000) or 24000)
            self._load_elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
            self.status = "ready"
            self.error = None
        except Exception as e:  # noqa: BLE001
            self.status = "error"
            self.error = str(e)
            raise TTSError(f"TTS 模型加载失败: {e}") from e

    def _generate_once(
        self,
        text: str,
        voice: str,
        instruct: str,
        temperature: float,
        ref_audio: str | None = None,
        ref_text: str | None = None,
    ) -> tuple[np.ndarray, int]:
        if ref_audio:
            # Qwen3-TTS Base voice cloning (ICL): reference clip + transcript.
            # The Base model rejects both `voice` and `instruct`.
            kwargs: dict[str, Any] = {
                "text": text,
                "lang_code": "auto",
                "stream": False,
                "verbose": False,
                "temperature": temperature,
                "ref_audio": ref_audio,
                "ref_text": ref_text or "",
            }
        else:
            kwargs = {
                "text": text,
                "voice": voice or config.TTS_DEFAULT_VOICE,
                "lang_code": "auto",
                "stream": False,
                "verbose": False,
                "temperature": temperature,
            }
            if instruct:
                kwargs["instruct"] = instruct
        results = list(self.model.generate(**kwargs))
        chunks: list[np.ndarray] = []
        sample_rate = self.sample_rate
        for r in results:
            sr = getattr(r, "sample_rate", None)
            if sr:
                sample_rate = int(sr)
            audio = getattr(r, "audio", None)
            if audio is not None:
                chunks.append(np.asarray(audio, dtype=np.float32).reshape(-1))
        if not chunks:
            raise TTSError("TTS 没有返回音频")
        audio = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
        return audio, sample_rate or 24000

    def _generate_sync(
        self,
        text: str,
        voice: str,
        instruct: str = "",
        temperature: float | None = None,
        ref_audio: str | None = None,
        ref_text: str | None = None,
    ) -> dict[str, Any]:
        with self.lock:
            self._load_sync()
            assert self.model is not None
            started = time.perf_counter()
            if ref_audio:
                # Cloning ignores voice/instruct (Base model rejects them).
                voice = ""
                instruct = ""
            else:
                voice = voice or config.TTS_DEFAULT_VOICE
            base_temp = config.TTS_TEMPERATURE if temperature is None else temperature
            # Qwen3-TTS occasionally draws out a chunk with long pauses/drawn
            # syllables. Synthesize, trim/shorten pauses, and if a chunk is still
            # far slower than the target pace, retry once at a slightly lower
            # temperature and keep whichever is closer to the target pace.
            best: tuple[np.ndarray, int, np.ndarray, float] | None = None
            attempts = 2 if config.TTS_PACING_NORMALIZE else 1
            for attempt in range(attempts):
                temp = base_temp if attempt == 0 else max(0.55, base_temp - 0.25)
                audio, sample_rate = self._generate_once(
                    text, voice, instruct, temp, ref_audio=ref_audio, ref_text=ref_text
                )
                trimmed = _trim_and_shorten(audio, sample_rate)
                factor = _pacing_factor(trimmed, sample_rate, text, instruct)
                candidate = (audio, sample_rate, trimmed, factor)
                # Penalise candidates that are too fast to normalise back safely
                # (tempo is clamped at 0.72), so a retry never picks a rushed take
                # over a slower-but-normalisable one.
                score = abs(math.log(max(factor, 0.72)))
                best_score = (
                    abs(math.log(max(best[3], 0.72))) if best is not None else float("inf")
                )
                if best is None or score < best_score:
                    best = candidate
                if factor <= config.TTS_SLOW_RETRY_FACTOR:
                    break
            assert best is not None
            audio, sample_rate, trimmed, factor = best
            if config.TTS_PACING_NORMALIZE:
                tempo = 1.0
                if factor > 1.12:
                    tempo = min(config.TTS_MAX_TEMPO, factor)
                elif factor < 0.82:
                    tempo = max(0.72, factor)
                audio = _apply_atempo(trimmed, sample_rate, tempo)
                # Keep a short natural breath/stop pause at the end of each chunk
                # so concatenated sentences don't feel rushed.
                audio = np.concatenate(
                    [audio, np.zeros(int(sample_rate * 0.16), dtype=np.float32)]
                )
            elapsed = time.perf_counter() - started
            duration = audio.size / float(sample_rate or 24000)
            wav = _wav_bytes(audio, sample_rate or 24000)
            return {
                "wav": wav,
                "sample_rate": sample_rate or 24000,
                "duration": round(duration, 2),
                "elapsed_ms": round(elapsed * 1000, 1),
                "rtf": round(elapsed / max(duration, 0.01), 3),
                "text": text,
                "voice": voice,
                "instruct": instruct,
            }

    def _warm_sync(self) -> None:
        if self.status == "ready" and self.warm_ms is not None:
            return
        started = time.perf_counter()
        try:
            self._generate_sync("你好呀。", config.TTS_DEFAULT_VOICE, "用自然温柔的语气说")
            self.warm_ms = round((time.perf_counter() - started) * 1000, 1)
            self.status = "ready"
            self.error = None
        except Exception as e:  # noqa: BLE001
            self.status = "error"
            self.error = str(e)

    async def warmup(self) -> None:
        await asyncio.to_thread(self._warm_sync)

    def _preload_sync(self) -> None:
        with self.lock:
            self._load_sync()

    async def preload(self) -> None:
        """Load the model weights without generating (background warm-up)."""
        try:
            await asyncio.to_thread(self._preload_sync)
        except Exception as e:  # noqa: BLE001 - status/error already recorded
            if self.status != "error":
                self.status = "error"
                self.error = str(e)

    async def synthesize(
        self,
        text: str,
        voice: str,
        instruct: str = "",
        temperature: float | None = None,
        ref_audio: str | None = None,
        ref_text: str | None = None,
    ) -> dict[str, Any]:
        text = re.sub(r"\s+", " ", text).strip()
        if not text:
            raise TTSError("文本为空")
        return await asyncio.to_thread(
            self._generate_sync, text, voice, instruct, temperature, ref_audio, ref_text
        )
