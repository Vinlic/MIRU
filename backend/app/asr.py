"""Local speech-to-text.

Default engine: Qwen3-ASR (MLX, 0.6B 8-bit) — strong Mandarin accuracy, built-in
punctuation, 30 languages + 22 Chinese dialects, native hotword/context biasing.

Legacy engine: Whisper large-v3-turbo via mlx-whisper (set ``ASR_ENGINE=whisper``).

In both cases the browser recording is decoded to 16 kHz mono PCM by ffmpeg.
"""
from __future__ import annotations

import asyncio
import os
import re
import subprocess
import tempfile
import threading
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np

from . import config


class ASRError(RuntimeError):
    pass


# Language codes accepted by Qwen3-ASR (passing "zh" forces Chinese; None = auto detect).
QWEN_LANG_MAP: dict[str, str] = {
    "zh": "zh",
    "chinese": "zh",
    "zh-cn": "zh",
    "zh_cn": "zh",
    "zh-tw": "zh",
    "zh_tw": "zh",
    "en": "en",
    "english": "en",
    "ja": "ja",
    "japanese": "ja",
    "ko": "ko",
    "korean": "ko",
    "yue": "yue",
    "cantonese": "yue",
}

DETECTED_LANG_TO_CODE: dict[str, str] = {
    "Chinese": "zh",
    "Cantonese": "yue",
    "English": "en",
    "Japanese": "ja",
    "Korean": "ko",
}

# Character names from persona (kept local to avoid import cycles at module load).
BASE_CHARACTER_NAMES = ["诗乃", "维多", "薇塔", "薇薇", "大肥鱼"]
BASE_APP_TERMS = ["Qwen4", "Whisper", "Qwen3", "MIRU", "PPT", "HR"]

# ---- legacy Whisper prompts -------------------------------------------------
ZH_PROMPT_TEMPLATE = "以下是用户和 AI 伙伴{hint}的普通话日常对话，请使用简体中文转写。"
LANG_PROMPTS: dict[str, str] = {
    "zh": "以下是用户和 AI 伙伴（诗乃、维多、薇塔、薇薇、大肥鱼）的普通话日常对话，请使用简体中文转写，保留自然的标点。",
    "en": "The following is an English conversation. Transcribe it verbatim.",
    "ja": "以下は日本語の会話です。自然な日本語で書き起こしてください。",
    "ko": "다음은 한국어 대화입니다. 자연스럽게 받아 적어 주세요.",
}

# Whisper occasionally hallucinates these on silence / background noise.
HALLUCINATION_PATTERNS = (
    "谢谢观看",
    "感谢观看",
    "谢谢收看",
    "请不吝点赞",
    "订阅",
    "字幕由",
    "字幕提供",
    "明镜",
    "amara",
    "thanks for watching",
    "thank you for watching",
    "subtitles by",
    "please subscribe",
)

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
}


def build_zh_hotwords(hint: str = "") -> list[str]:
    """Hotword list for Chinese context biasing (active character first)."""
    hint = re.sub(r"\s+", "", hint or "")[:12]
    raw: list[str] = []
    if hint:
        raw.append(hint)
    raw.extend(BASE_CHARACTER_NAMES)
    raw.extend(BASE_APP_TERMS)
    raw.extend(config.ASR_HOTWORDS)
    out: list[str] = []
    seen: set[str] = set()
    for w in raw:
        w = w.strip()
        if not w:
            continue
        key = w.lower()
        if key not in seen:
            seen.add(key)
            out.append(w)
    return out


ECHO_PREFIX_RE = re.compile(
    r"^(?:热词|关键词|专有名词|上下文|词汇|hot\s*words?|key\s*words?|vocabulary|terms?)[：:\s\-]*",
    re.IGNORECASE,
)


def _plain(text: str) -> str:
    return re.sub(r"[^0-9a-z\u4e00-\u9fff]", "", (text or "").lower())


def is_prompt_echo(text: str, hotwords: list[str]) -> bool:
    """Detect Qwen3-ASR echoing its hotword context when the audio is only
    noise / echo. Non-speech audio above the RMS gate can make the model copy
    the prompt back ("诗乃、维多、薇塔、薇薇、Qwen4…"); such output is not a
    transcription and must be discarded."""
    if not text:
        return False
    raw = text.strip()
    had_prefix = False
    for _ in range(2):
        m = ECHO_PREFIX_RE.match(raw)
        if not m:
            break
        raw = raw[m.end() :]
        had_prefix = True
    terms = sorted(
        {_plain(w) for w in hotwords if _plain(w)},
        key=len,
        reverse=True,
    )
    norm = _plain(raw)
    if not norm or not terms:
        return False
    # Greedy prefix cover: is the whole output just hotwords back to back?
    remaining = norm
    hits: list[str] = []
    for _ in range(80):
        if not remaining:
            break
        for t in terms:
            if remaining.startswith(t):
                remaining = remaining[len(t) :]
                hits.append(t)
                break
        else:
            break
    if not remaining and hits:
        distinct = len(set(hits))
        if had_prefix or distinct >= 3 or len(hits) >= 4:
            return True
    # Other orderings / tiny connector leftovers ("A、B 和 C"):
    residue = norm
    present = 0
    for t in terms:
        if t in residue:
            present += 1
            residue = residue.replace(t, "")
    if present >= 3 and len(residue) <= 2:
        return True
    return False


def analyze_audio_activity(pcm: np.ndarray, sample_rate: int = 16000) -> dict[str, float]:
    """Energy-based speech activity features for a mono PCM clip."""
    arr = np.asarray(pcm, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return {
            "rms": 0.0,
            "peak": 0.0,
            "peak_frame": 0.0,
            "noise_floor": 0.0,
            "active_ratio": 0.0,
            "active_ms": 0.0,
            "duration": 0.0,
        }
    rms = float(np.sqrt(np.mean(arr * arr)))
    peak = float(np.max(np.abs(arr)))
    frame_len = max(1, int(sample_rate * 0.02))
    count = arr.size // frame_len
    if count >= 1:
        frames = arr[: count * frame_len].reshape(count, frame_len)
        frame_rms = np.sqrt(np.mean(frames * frames, axis=1))
        active_ms_per_frame = 20.0
    else:
        frame_rms = np.array([rms], dtype=np.float32)
        active_ms_per_frame = arr.size / float(sample_rate) * 1000.0
    noise_floor = float(np.percentile(frame_rms, 10))
    peak_frame = float(np.max(frame_rms))
    threshold = max(0.01, noise_floor * 3.0)
    active = frame_rms >= threshold
    return {
        "rms": rms,
        "peak": peak,
        "peak_frame": peak_frame,
        "noise_floor": noise_floor,
        "active_ratio": float(np.mean(active)),
        "active_ms": float(np.sum(active)) * active_ms_per_frame,
        "duration": arr.size / float(sample_rate),
    }


def has_speech_activity(activity: dict[str, float] | None) -> bool:
    """Whether the clip has enough voiced energy to be worth transcribing."""
    if not activity:
        return False
    if float(activity.get("rms") or 0.0) < config.ASR_SILENCE_RMS:
        return False
    if float(activity.get("peak_frame") or 0.0) < config.ASR_MIN_PEAK_RMS:
        return False
    ratio = float(activity.get("active_ratio") or 0.0)
    active_ms = float(activity.get("active_ms") or 0.0)
    # Very short clips must be mostly speech; long recordings with a short real
    # utterance somewhere inside are still allowed by total active duration.
    if ratio < config.ASR_MIN_ACTIVE_RATIO and active_ms < 100.0:
        return False
    return True


def _hotword_only(text: str, hotwords: list[str], max_hits: int = 2) -> bool:
    """True if the whole transcript is just 1..max_hits hotwords back-to-back."""
    norm = _plain(text)
    if not norm:
        return False
    terms = sorted({_plain(w) for w in hotwords if _plain(w)}, key=len, reverse=True)
    remaining = norm
    hits = 0
    for _ in range(max_hits + 1):
        if not remaining:
            break
        for term in terms:
            if remaining.startswith(term):
                remaining = remaining[len(term) :]
                hits += 1
                break
        else:
            return False
    return not remaining and 1 <= hits <= max_hits


def is_hotword_hallucination(
    text: str,
    hotwords: list[str],
    activity: dict[str, float] | None,
) -> bool:
    """Detect a single-hotword hallucination (e.g. 「大肥鱼」) on weak audio.

    Qwen3-ASR is biased by its hotword list and can emit one character name on
    background noise / silence. Real utterances containing that name are
    normally longer, and a clearly spoken name has strong speech-activity
    features and is kept.
    """
    if not text or not activity or not _hotword_only(text, hotwords, max_hits=2):
        return False
    rms = float(activity.get("rms") or 0.0)
    peak_frame = float(activity.get("peak_frame") or 0.0)
    active_ratio = float(activity.get("active_ratio") or 0.0)
    if rms < config.ASR_HALLUCINATION_MAX_RMS:
        return True
    if peak_frame < config.ASR_HALLUCINATION_MIN_PEAK:
        return True
    if (
        active_ratio < config.ASR_HALLUCINATION_MIN_ACTIVE_RATIO
        and peak_frame < config.ASR_HALLUCINATION_BURST_PEAK
    ):
        return True
    return False


class LocalASR:
    def __init__(
        self,
        model_path: Path,
        repo_id: str,
        engine: str = "qwen3",
    ) -> None:
        self.engine = (engine or "qwen3").strip().lower()
        if self.engine not in ("qwen3", "whisper"):
            self.engine = "qwen3"
        self.model_path = Path(model_path)
        self.repo_id = repo_id
        self.status = "idle"  # idle | loading | ready | error
        self.error: str | None = None
        self.lock = threading.Lock()
        self.warm_ms: float | None = None
        self._qwen_model: Any = None

    @property
    def model_ref(self) -> str:
        if self.model_path.exists() and (self.model_path / "config.json").exists():
            return str(self.model_path)
        return self.repo_id

    # ------------------------------------------------------------------ warmup
    def _warm_qwen(self) -> None:
        from mlx_audio.stt.utils import load_model

        model = load_model(self.model_ref)
        self._qwen_model = model
        # Warm up kernels with a short synthetic tone; the transcript is discarded.
        t = np.linspace(0.0, 1.1, int(16000 * 1.1), endpoint=False, dtype=np.float32)
        tone = (0.04 * np.sin(2.0 * np.pi * 220.0 * t)).astype(np.float32)
        with self.lock:
            try:
                model.generate(tone, language="zh", min_chunk_duration=0.5)
            except Exception:  # noqa: BLE001 - warmup output is irrelevant
                pass

    def _warm_whisper(self) -> None:
        import mlx.core as mx  # noqa: F401
        import mlx_whisper

        with self.lock:
            mlx_whisper.transcribe(
                [0.0] * 1600,
                path_or_hf_repo=self.model_ref,
                language="zh",
                condition_on_previous_text=False,
                temperature=0.0,
                verbose=None,
            )

    def _warm_sync(self) -> None:
        if self.status == "ready":
            return
        self.status = "loading"
        started = time.perf_counter()
        try:
            if not config.FFMPEG_BIN or not Path(config.FFMPEG_BIN).exists():
                raise ASRError("找不到 ffmpeg，请先安装：brew install ffmpeg")
            if self.engine == "qwen3":
                self._warm_qwen()
            else:
                self._warm_whisper()
            self.warm_ms = round((time.perf_counter() - started) * 1000, 1)
            self.status = "ready"
            self.error = None
        except Exception as e:  # noqa: BLE001
            self.status = "error"
            self.error = str(e)

    async def warmup(self) -> None:
        await asyncio.to_thread(self._warm_sync)

    # ------------------------------------------------------------------ audio
    def _convert(self, src: str, dst: str) -> None:
        cmd = [
            config.FFMPEG_BIN,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            src,
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            dst,
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        if proc.returncode != 0:
            raise ASRError(f"音频解码失败: {proc.stderr.strip()[:200]}")

    @staticmethod
    def _read_wav(tmp_wav: str) -> tuple[np.ndarray, float]:
        with wave.open(tmp_wav, "rb") as w:
            frames = w.getnframes()
            rate = w.getframerate() or 16000
            duration = frames / float(rate)
            raw = w.readframes(frames)
        if not raw:
            return np.zeros(0, dtype=np.float32), duration
        pcm = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        return pcm, duration

    def _qwen_generate(
        self,
        audio: Any,
        lang_arg: str | None,
        hint: str,
        activity: dict[str, float] | None = None,
    ) -> tuple[str, str]:
        assert self._qwen_model is not None
        hotwords: list[str] | None = None
        # Context biasing for Chinese (and auto mode, which may be Chinese).
        if lang_arg in (None, "zh"):
            hotwords = build_zh_hotwords(hint)
        with self.lock:
            # mlx-audio folds `hotwords` into the model's system prompt itself;
            # passing an extra hand-written prompt duplicated the list and made
            # prompt-echo on non-speech audio more likely.
            out = self._qwen_model.generate(audio, language=lang_arg, hotwords=hotwords)
        text = (getattr(out, "text", "") or "").strip()
        if text and hotwords and (
            is_prompt_echo(text, hotwords)
            or is_hotword_hallucination(text, hotwords, activity)
        ):
            # Audio had no real speech (noise / echo): never surface the
            # hotword list or a lone character name as a user utterance.
            text = ""
        langs = getattr(out, "language", None)
        detected: str | None = None
        if isinstance(langs, (list, tuple)):
            detected = next((x for x in langs if x), None)
        elif isinstance(langs, str):
            detected = langs or None
        if lang_arg:
            lang_code = (
                lang_arg
                if lang_arg in ("zh", "en", "ja", "ko", "yue")
                else DETECTED_LANG_TO_CODE.get(lang_arg, lang_arg)
            )
        elif detected:
            lang_code = DETECTED_LANG_TO_CODE.get(detected, str(detected).lower())
        else:
            lang_code = "auto"
        return text, lang_code

    # ------------------------------------------------------------------ main
    def _transcribe_sync(
        self,
        audio: bytes,
        filename: str,
        mime: str,
        language: str,
        hint: str = "",
    ) -> dict[str, Any]:
        if not audio:
            raise ASRError("没有收到音频数据")
        if len(audio) > config.MAX_AUDIO_BYTES:
            raise ASRError("录音太长了，请控制在 2 分钟以内")
        if self.status == "error":
            self.status = "idle"  # allow retry after a transient failure
        if self.status != "ready":
            self._warm_sync()
            if self.status != "ready":
                raise ASRError(self.error or "ASR 模型未就绪")

        ext = Path(filename).suffix.lower() if filename else ""
        if ext not in (".webm", ".ogg", ".m4a", ".mp4", ".mp3", ".wav", ".aac", ".flac"):
            ext = CONTENT_TYPE_EXT.get((mime or "").split(";")[0].strip().lower(), ".webm")

        started = time.perf_counter()
        tmp_in = tmp_wav = None
        try:
            with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as f:
                f.write(audio)
                tmp_in = f.name
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
                tmp_wav = f.name
            self._convert(tmp_in, tmp_wav)
            pcm, duration = self._read_wav(tmp_wav)
            if duration < 0.25 or pcm.size == 0:
                raise ASRError("录音太短了")
            activity = analyze_audio_activity(pcm)
            if not has_speech_activity(activity):
                elapsed = round((time.perf_counter() - started) * 1000, 1)
                return {
                    "text": "",
                    "language": "auto",
                    "duration": round(duration, 2),
                    "elapsed_ms": elapsed,
                    "rtf": round((elapsed / 1000) / max(duration, 0.01), 3),
                    "engine": self.engine,
                    "silence": True,
                }

            lang_choice = (language or config.ASR_DEFAULT_LANGUAGE or "auto").strip().lower()
            if lang_choice in ("auto", "", "none"):
                lang_arg: str | None = None
            else:
                norm = QWEN_LANG_MAP.get(lang_choice, lang_choice.split("-")[0])
                lang_arg = norm if norm in ("zh", "en", "ja", "ko", "yue") else None

            if self.engine == "qwen3":
                if self._qwen_model is None:
                    self._warm_sync()
                    if self._qwen_model is None:
                        raise ASRError(self.error or "Qwen3-ASR 模型加载失败")
                text, lang_code = self._qwen_generate(tmp_wav, lang_arg, hint, activity)
            else:
                text, lang_code = self._whisper_generate(tmp_wav, lang_arg, hint)

            elapsed = round((time.perf_counter() - started) * 1000, 1)
            return {
                "text": text,
                "language": lang_code,
                "duration": round(duration, 2),
                "elapsed_ms": elapsed,
                "rtf": round((elapsed / 1000) / max(duration, 0.01), 3),
                "engine": self.engine,
            }
        except ASRError:
            raise
        except Exception as e:  # noqa: BLE001
            raise ASRError(f"语音识别失败: {e}") from e
        finally:
            for p in (tmp_in, tmp_wav):
                if p:
                    try:
                        os.unlink(p)
                    except OSError:
                        pass

    # ------------------------------------------------------------------ legacy Whisper
    def _whisper_generate(
        self, tmp_wav: str, lang_arg: str | None, hint: str
    ) -> tuple[str, str]:
        import mlx_whisper

        prompt: str | None = None
        if lang_arg:
            prompt = LANG_PROMPTS.get(lang_arg)
        if lang_arg == "zh":
            name = re.sub(r"[^\u4e00-\u9fffA-Za-z]", "", hint or "")[:10]
            if name:
                prompt = ZH_PROMPT_TEMPLATE.format(hint=name)
        with self.lock:
            result = mlx_whisper.transcribe(
                tmp_wav,
                path_or_hf_repo=self.model_ref,
                language=lang_arg,
                initial_prompt=prompt,
                condition_on_previous_text=False,
                temperature=(0.0, 0.2, 0.4),
                verbose=None,
                word_timestamps=False,
            )
        text = (result.get("text") or "").strip()
        low = text.lower()
        if text and any(p in low for p in HALLUCINATION_PATTERNS) and len(text) <= 42:
            text = ""
        if text and (lang_arg == "zh" or (lang_arg is None and any("\u4e00" <= c <= "\u9fff" for c in text))):
            text = re.sub(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", "", text)
            for a, b in ((",", "，"), ("?", "？"), ("!", "！"), (":", "："), (";", "；")):
                text = re.sub(r"(?<=[\u4e00-\u9fff])" + re.escape(a), b, text)
            text = re.sub(r"(?<=[\u4e00-\u9fff])\.(?!\d)", "。", text)
        lang_code = lang_arg or result.get("language") or "auto"
        return text, str(lang_code)

    async def transcribe(
        self,
        audio: bytes,
        filename: str = "audio.webm",
        mime: str = "",
        language: str = "zh",
        hint: str = "",
    ) -> dict[str, Any]:
        return await asyncio.to_thread(
            self._transcribe_sync, audio, filename, mime, language, hint
        )
