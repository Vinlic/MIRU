"""Runtime configuration for the MIRU backend.

Everything is overridable through environment variables so the app can be
pointed at a different Splash port, model directory, or TTS voice without
touching code.
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[2]


def _env(name: str, default: str) -> str:
    value = os.environ.get(name)
    return value if value not in (None, "") else default


def _env_int(name: str, default: int) -> int:
    try:
        return int(_env(name, str(default)))
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    try:
        return float(_env(name, str(default)))
    except ValueError:
        return default


# ---------------------------------------------------------------- HTTP server
HOST = _env("MIRU_HOST", "127.0.0.1")
PORT = _env_int("MIRU_PORT", 8788)
FRONTEND_DIST = ROOT_DIR / "frontend" / "dist"

# ---------------------------------------------------------------- LLM (Splash)
LLM_BASE_URL = _env("LLM_BASE_URL", "http://127.0.0.1:8090/v1").rstrip("/")
LLM_API_KEY = _env("LLM_API_KEY", "local")
LLM_MODEL = _env("LLM_MODEL", "OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF")
# With thinking enabled, max_tokens covers both reasoning and the visible answer.
LLM_MAX_TOKENS = _env_int("LLM_MAX_TOKENS", 900)
LLM_TEMPERATURE = _env_float("LLM_TEMPERATURE", 0.75)
LLM_TOP_P = _env_float("LLM_TOP_P", 0.85)
LLM_TOP_K = _env_int("LLM_TOP_K", 20)
LLM_PRESENCE_PENALTY = _env_float("LLM_PRESENCE_PENALTY", 1.1)
# Avatar control channel:
#   "tools" — expose the OpenAI tool `avatar_control` (structured tool_calls)
#             and ask the model to call it before speaking.
#   "tags"  — legacy inline <ctrl>{...}</ctrl> tags in the model text.
# Switch back any time with AVATAR_CTRL_MODE=tags and restart the backend.
AVATAR_CTRL_MODE = _env("AVATAR_CTRL_MODE", "tools").strip().lower()
if AVATAR_CTRL_MODE not in ("tools", "tags"):
    AVATAR_CTRL_MODE = "tools"
LLM_CONNECT_TIMEOUT = _env_float("LLM_CONNECT_TIMEOUT", 5.0)
LLM_READ_TIMEOUT = _env_float("LLM_READ_TIMEOUT", 180.0)
# Thinking / reasoning: enabled by default; the UI toggle switches it per request
# (reasoning_effort = "none" when off, or LLM_THINKING_EFFORT when on). Splash
# must run without --reasoning-effort (start-model.sh handles that).
LLM_THINKING_DEFAULT = _env("LLM_THINKING_DEFAULT", "1").strip().lower() not in (
    "0",
    "false",
    "off",
    "no",
)
_THINKING_EFFORTS = ("minimal", "low", "medium", "high", "xhigh", "max")
LLM_THINKING_EFFORT = _env("LLM_THINKING_EFFORT", "low").strip().lower()
if LLM_THINKING_EFFORT not in _THINKING_EFFORTS:
    LLM_THINKING_EFFORT = "low"
# Per-request cap on reasoning tokens (Splash "thinking_token_budget"); -1 = no
# cap. Keeps replies snappy on long reasoning and stops proactive checks from
# over-thinking a 5-frame clip.
LLM_THINKING_BUDGET = _env_int("LLM_THINKING_BUDGET", 512)
# 64 tokens is enough for a short "what should I say" decision without making
# every proactive / realtime segment slow.
AMBIENT_THINKING_BUDGET = _env_int("AMBIENT_THINKING_BUDGET", 64)

# Hard safety cap on stored history messages (user + assistant). Long before
# reaching this, older turns are compacted into a long-term memory summary.
HISTORY_MAX_MESSAGES = _env_int("HISTORY_MAX_MESSAGES", 1000)
# Pi-style context compaction: when history + summary exceeds the trigger,
# older turns are folded into a structured summary (incrementally updated with
# the previous summary) while roughly CONTEXT_KEEP_RECENT_TOKENS stay verbatim.
CONTEXT_COMPACTION_ENABLED = _env("CONTEXT_COMPACTION_ENABLED", "1").strip().lower() not in (
    "0",
    "false",
    "off",
    "no",
)
def _parse_context_tokens(raw: str) -> int:
    """Parse ``256K`` / ``1M`` / ``65536`` style context sizes into tokens.

    Matches Splash ``--max-context`` semantics: K = 1024, M = 1,000,000
    (model/Splash ceiling is 1048576 tokens; exact values like ``1024K`` or
    ``1048576`` can be passed as well).
    """
    s = (raw or "").strip().upper().replace("_", "")
    if not s:
        return 0
    mult = 1
    if s.endswith("K"):
        mult = 1024
        s = s[:-1].strip()
    elif s.endswith("M"):
        mult = 1_000_000
        s = s[:-1].strip()
    try:
        return int(float(s) * mult)
    except (TypeError, ValueError):
        return 0


def _context_window_from_runtime() -> int:
    """Selected model context window (tokens), or 0 when unknown.

    Priority: ``MIRU_CONTEXT_WINDOW`` (passed by MIRU.app) -> ``SPLASH_CTX``
    -> ``runtime/sp_context`` (written by scripts/start-model.sh).
    """
    raw = os.environ.get("MIRU_CONTEXT_WINDOW") or os.environ.get("SPLASH_CTX") or ""
    if not raw:
        try:
            raw = (ROOT_DIR / "runtime" / "sp_context").read_text(encoding="utf-8").strip()
        except OSError:
            raw = ""
    return _parse_context_tokens(raw)


# Selected model context window. 0 means no explicit selection (legacy
# defaults below apply). The launcher / start-model.sh write this so the
# compaction budgets scale with the window the user chose.
CONTEXT_WINDOW_TOKENS = _context_window_from_runtime()
if CONTEXT_WINDOW_TOKENS >= 8192:
    # Scale compaction budgets to the selected model window:
    # compact at ~50% of the window, keep ~35% verbatim, hard cap at ~80%.
    _CTX_TRIGGER_DEFAULT = max(4000, int(CONTEXT_WINDOW_TOKENS * 0.50))
    _CTX_KEEP_DEFAULT = max(2000, int(CONTEXT_WINDOW_TOKENS * 0.35))
    _CTX_HARD_DEFAULT = max(6000, int(CONTEXT_WINDOW_TOKENS * 0.80))
else:
    _CTX_TRIGGER_DEFAULT = 12000
    _CTX_KEEP_DEFAULT = 8000
    _CTX_HARD_DEFAULT = 42000

CONTEXT_TRIGGER_TOKENS = _env_int("CONTEXT_TRIGGER_TOKENS", _CTX_TRIGGER_DEFAULT)
CONTEXT_KEEP_RECENT_TOKENS = _env_int("CONTEXT_KEEP_RECENT_TOKENS", _CTX_KEEP_DEFAULT)
if CONTEXT_KEEP_RECENT_TOKENS >= CONTEXT_TRIGGER_TOKENS:
    CONTEXT_KEEP_RECENT_TOKENS = max(1000, CONTEXT_TRIGGER_TOKENS - 1000)
# Also compact when there are many very short messages (count safety net).
CONTEXT_TRIGGER_MESSAGES = _env_int("CONTEXT_TRIGGER_MESSAGES", 240)
CONTEXT_KEEP_RECENT_MESSAGES = _env_int("CONTEXT_KEEP_RECENT_MESSAGES", 160)
CONTEXT_SUMMARY_MAX_TOKENS = _env_int("CONTEXT_SUMMARY_MAX_TOKENS", 700)
CONTEXT_SUMMARY_MAX_CHARS = _env_int("CONTEXT_SUMMARY_MAX_CHARS", 4000)
# Last-resort drop threshold if compaction is disabled or fails.
CONTEXT_HARD_LIMIT_TOKENS = _env_int("CONTEXT_HARD_LIMIT_TOKENS", _CTX_HARD_DEFAULT)

# ---------------------------------------------------------------- ambient vision
# While idle the frontend sends ~2.5 s segments; the model decides whether to
# stay silent or speak. Requests are strictly serialized. max_tokens covers
# optional thinking tokens plus the short decision.
AMBIENT_MAX_TOKENS = _env_int("AMBIENT_MAX_TOKENS", 420)
# Optional hard gap after she speaks proactively before she may speak again.
# 0 disables it: pacing comes from the serial capture → decide → reply loop.
AMBIENT_COOLDOWN_SECONDS = _env_float("AMBIENT_COOLDOWN_SECONDS", 0.0)
# Perceptual change score needed to invoke the vision model again. The score
# combines mean + 95th/99th percentile absolute RGB difference on a 16x16
# thumbnail, so small / localized movements (a hand, a facial expression) count
# much more than before. Unchanged frames are skipped without any inference.
AMBIENT_CHANGE_THRESHOLD = _env_float("AMBIENT_CHANGE_THRESHOLD", 0.026)
# Even on a static scene, let her reconsider once in a while.
AMBIENT_HEARTBEAT_SECONDS = _env_float("AMBIENT_HEARTBEAT_SECONDS", 60.0)
# Upper bound of frames represented in one ambient contact-sheet batch (the
# frontend buffers frames between replies and tiles up to 16 snapped frames
# into 1-2 grid images; total pixels stay bounded via adaptive tile width).
AMBIENT_MAX_FRAMES = _env_int("AMBIENT_MAX_FRAMES", 16)
# Pacing: after an ambient reply completes, keep observing this many seconds
# before sending the next ambient request (natural pause between utterances).
AMBIENT_REPLY_PAUSE_SECONDS = _env_float("AMBIENT_REPLY_PAUSE_SECONDS", 3.5)
# Keep the original frame images of the last N spoken ambient rounds in the
# model context so it can compare current frames with recent visual history.
AMBIENT_HISTORY_ROUNDS = _env_int("AMBIENT_HISTORY_ROUNDS", 3)
# Realtime mode default for brand-new sessions (the UI toggle overrides per session).
AMBIENT_REALTIME_DEFAULT = _env("AMBIENT_REALTIME_DEFAULT", "0").strip().lower() in (
    "1",
    "true",
    "on",
    "yes",
)

# ---------------------------------------------------------------- Local ASR
# Engine: "qwen3" (Qwen3-ASR, default, much better Chinese) or "whisper" (legacy fallback).
ASR_ENGINE = _env("ASR_ENGINE", "qwen3").strip().lower()
ASR_MODEL_PATH = Path(
    _env("ASR_MODEL_PATH", str(ROOT_DIR / "models" / "asr-qwen3-0.6b-8bit"))
)
ASR_REPO_ID = _env("ASR_REPO_ID", "mlx-community/Qwen3-ASR-0.6B-8bit")
# Optional extra hotwords (names, product terms, jargon), separated by comma / 、
ASR_HOTWORDS = [
    w.strip()
    for w in os.environ.get("ASR_HOTWORDS", "").replace("，", ",").replace("、", ",").split(",")
    if w.strip()
]
WHISPER_MODEL_PATH = Path(
    _env("WHISPER_MODEL_PATH", str(ROOT_DIR / "models" / "asr-whisper-turbo"))
)
WHISPER_REPO_ID = _env("WHISPER_REPO_ID", "mlx-community/whisper-large-v3-turbo")
ASR_DEFAULT_LANGUAGE = _env("ASR_DEFAULT_LANGUAGE", "zh")
ASR_WARMUP = _env("ASR_WARMUP", "1") not in ("0", "false", "off")
# Clips quieter than this RMS (0..1, ~-47 dBFS) are treated as silence.
ASR_SILENCE_RMS = _env_float("ASR_SILENCE_RMS", 0.0045)
# Speech-activity gate: require at least one voiced 20 ms frame and a minimum
# fraction of active frames, so a brief noise spike in a mostly silent clip is
# not sent to the model at all.
ASR_MIN_PEAK_RMS = _env_float("ASR_MIN_PEAK_RMS", 0.012)
ASR_MIN_ACTIVE_RATIO = _env_float("ASR_MIN_ACTIVE_RATIO", 0.08)
# Hotword-only hallucination guard: if the transcript is just 1-2 hotwords
# (e.g. a character name) and the audio evidence is weak, treat it as silence.
ASR_HALLUCINATION_MAX_RMS = _env_float("ASR_HALLUCINATION_MAX_RMS", 0.014)
ASR_HALLUCINATION_MIN_PEAK = _env_float("ASR_HALLUCINATION_MIN_PEAK", 0.024)
ASR_HALLUCINATION_MIN_ACTIVE_RATIO = _env_float("ASR_HALLUCINATION_MIN_ACTIVE_RATIO", 0.16)
ASR_HALLUCINATION_BURST_PEAK = _env_float("ASR_HALLUCINATION_BURST_PEAK", 0.05)

# ---------------------------------------------------------------- Local TTS
TTS_MODEL_PATH = Path(
    _env("TTS_MODEL_PATH", str(ROOT_DIR / "models" / "tts-qwen3-1.7b-8bit"))
)
TTS_REPO_ID = _env("TTS_REPO_ID", "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit")
TTS_DEFAULT_VOICE = _env("TTS_DEFAULT_VOICE", "Serena")
TTS_DEFAULT_STYLE = _env("TTS_DEFAULT_STYLE", "auto")
TTS_WARMUP = _env("TTS_WARMUP", "1") not in ("0", "false", "off")
TTS_TEMPERATURE = _env_float("TTS_TEMPERATURE", 0.9)
TTS_MAX_CHARS_PER_CHUNK = _env_int("TTS_MAX_CHARS_PER_CHUNK", 64)
# Speaking pace normalisation: Qwen3-TTS sampling can occasionally stretch a
# chunk (long pauses / drawled syllables). Audio chunks are trimmed/silence-
# compressed, then gently tempo-adjusted (ffmpeg atempo, pitch preserved) to a
# consistent target rate. TTS_SPEED scales the target rate (>1 = faster).
TTS_SPEED = _env_float("TTS_SPEED", 1.0)
TTS_TARGET_RATE = _env_float("TTS_TARGET_RATE", 4.8)
TTS_PACING_NORMALIZE = _env("TTS_PACING_NORMALIZE", "1").strip().lower() not in (
    "0",
    "false",
    "off",
    "no",
)
TTS_MAX_TEMPO = _env_float("TTS_MAX_TEMPO", 1.45)
TTS_SLOW_RETRY_FACTOR = _env_float("TTS_SLOW_RETRY_FACTOR", 1.45)

# ---------------------------------------------------------------- voice cloning
# Qwen3-TTS Base supports zero-shot voice cloning from a reference clip +
# transcript (ref_audio/ref_text). The CustomVoice model above cannot clone, so
# cloned voices load this second model lazily on first use.
TTS_CLONE_MODEL_PATH = Path(
    _env("TTS_CLONE_MODEL_PATH", str(ROOT_DIR / "models" / "tts-qwen3-1.7b-base-8bit"))
)
TTS_CLONE_REPO_ID = _env("TTS_CLONE_REPO_ID", "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit")
# Reference clips for cloned voices are stored under data/voice-clones/<id>/.
VOICE_CLONES_DIR = Path(_env("VOICE_CLONES_DIR", str(ROOT_DIR / "data" / "voice-clones")))
VOICE_CLONE_MAX_MB = _env_int("VOICE_CLONE_MAX_MB", 20)

# ---------------------------------------------------------------- misc
FFMPEG_BIN = _env("FFMPEG_BIN", shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg")
MAX_IMAGE_EDGE = _env_int("MAX_IMAGE_EDGE", 1280)
MAX_IMAGE_BYTES = _env_int("MAX_IMAGE_BYTES", 8 * 1024 * 1024)
MAX_AUDIO_BYTES = _env_int("MAX_AUDIO_BYTES", 25 * 1024 * 1024)

# ---------------------------------------------------------------- character library
DATA_DIR = ROOT_DIR / "data"
# Per-character persistent conversation memory (history + long-term summary),
# one JSON file per character: data/memories/<character_id>.json.
MEMORY_DIR = Path(_env("MIRU_MEMORY_DIR", str(DATA_DIR / "memories")))
# Imported VRM models + their rendered thumbnails (served at /user-models).
USER_MODELS_DIR = DATA_DIR / "models"
# Cloth-analysis profiles generated at import time (served at /cloth-profiles).
CLOTH_PROFILES_DIR = DATA_DIR / "cloth-profiles"
# Temporary uploads while an import is in progress (cleaned up on commit/expiry).
IMPORT_TMP_DIR = DATA_DIR / "imports"
IMPORT_MAX_MB = _env_int("IMPORT_MAX_MB", 300)
IMPORT_ANALYZE_MAX_TOKENS = _env_int("IMPORT_ANALYZE_MAX_TOKENS", 900)
IMPORT_THUMB_MAX_BYTES = _env_int("IMPORT_THUMB_MAX_BYTES", 4 * 1024 * 1024)

# ---------------------------------------------------------------- stage props
# Uploaded generic 3D models (STL / OBJ / GLB / glTF) + scene/animation state.
PROPS_DIR = DATA_DIR / "props"
PROP_FILES_DIR = PROPS_DIR / "files"
PROP_MAX_MB = _env_int("PROP_MAX_MB", 100)
