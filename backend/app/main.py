"""MIRU backend: FastAPI gateway between the 3D frontend, the local Splash
vision-language model, local Qwen3-ASR and local Qwen3-TTS."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import re
import sys
import time
import uuid
from contextlib import asynccontextmanager, suppress
from datetime import datetime
from typing import Any, AsyncIterator, Awaitable, Callable

from fastapi import FastAPI, File, Form, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
import numpy as np
from PIL import Image
from pydantic import BaseModel, Field

from . import config
from . import context as memory
from . import library
from . import owner as owner_profile
from . import props
from . import voice_clones
from .memory_store import MemoryStore
from .asr import ASRError, LocalASR, build_zh_hotwords
from .avatar import (
    AVATAR_TOOL_NAME,
    STOP_MOTION_TOOL_NAME,
    CtrlStreamParser,
    avatar_control_tool,
    stop_motion_tool,
    clean_for_speech,
    dirty_prefix_decision,
    looks_like_dirty_output,
    merge_controls,
    parse_avatar_tool_call,
    salvage_clean_answer,
    sanitize_display_text,
    split_for_tts,
)
from .imaging import ImageError, normalize_image_data_url
from .llm import LLMClient, LLMError
from .motion import parse_avatar_motion_call, stop_motion_payload
from .persona import (
    CHARACTERS,
    VOICE_IDS,
    build_system_prompt,
    drop_voice_references,
    effective_character,
    is_custom_character,
    is_valid_voice,
    public_config,
    reset_character,
    resolve_style,
    time_context_line,
    tts_instruct,
    update_character,
)
from .sessions import ASR_LANGUAGES, Session, SessionStore
from .tts import LocalTTS, TTSError

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("miru")

llm = LLMClient(config.LLM_BASE_URL, config.LLM_API_KEY, config.LLM_MODEL)
if config.ASR_ENGINE == "whisper":
    asr = LocalASR(config.WHISPER_MODEL_PATH, config.WHISPER_REPO_ID, engine="whisper")
else:
    asr = LocalASR(config.ASR_MODEL_PATH, config.ASR_REPO_ID, engine="qwen3")
tts = LocalTTS(config.TTS_MODEL_PATH, config.TTS_REPO_ID)
# Qwen3-TTS Base model used only for cloned voices; loaded lazily so the
# default preset-voice experience stays light.
clone_tts = LocalTTS(config.TTS_CLONE_MODEL_PATH, config.TTS_CLONE_REPO_ID)
sessions = SessionStore(memory_store=MemoryStore(config.MEMORY_DIR))

VERSION = "1.0.0"

# ---------------------------------------------------------------------------
# Voice cloning (Qwen3-TTS Base reference cloning) & speech routing
# ---------------------------------------------------------------------------
_clone_preload_task: asyncio.Task[Any] | None = None
_clone_install_task: asyncio.Task[Any] | None = None
_clone_install_error: str | None = None
CLONE_MODEL_LOG = config.ROOT_DIR / "logs" / "dl-tts-base.log"


def _clone_model_installed() -> bool:
    root = config.TTS_CLONE_MODEL_PATH
    return (
        (root / "config.json").exists()
        and (root / "model.safetensors").exists()
        and (root / "speech_tokenizer" / "model.safetensors").exists()
    )


def _preload_clone_model() -> None:
    """Start loading the Base clone model in the background if a clone is used."""
    global _clone_preload_task
    if not _clone_model_installed() or clone_tts.model is not None:
        return
    if _clone_preload_task is not None and not _clone_preload_task.done():
        return
    _clone_preload_task = asyncio.create_task(clone_tts.preload())


def _clone_model_status() -> dict[str, Any]:
    installed = _clone_model_installed()
    downloading = _clone_install_task is not None and not _clone_install_task.done()
    progress = 100.0 if installed else 0.0
    stage = ""
    if downloading:
        try:
            tail = CLONE_MODEL_LOG.read_text(encoding="utf-8", errors="ignore")[-8000:]
            for line in reversed([p for p in re.split(r"[\r\n]+", tail) if p.strip()]):
                m = re.search(r"(\d+(?:\.\d+)?)%", line)
                if m:
                    progress = float(m.group(1))
                    fm = re.search(r"([\w.\-]+):\s", line)
                    if fm:
                        stage = fm.group(1)
                    break
        except OSError:
            pass
    status = (
        "installed"
        if installed
        else "downloading"
        if downloading
        else "error"
        if _clone_install_error
        else "idle"
    )
    return {
        "status": status,
        "installed": installed,
        "downloading": downloading,
        "progress": round(progress, 1),
        "stage": stage,
        "error": _clone_install_error,
        "model": config.TTS_CLONE_REPO_ID,
        "path": str(config.TTS_CLONE_MODEL_PATH),
        "size_mb": 3100,
    }


async def _run_clone_model_install() -> None:
    global _clone_install_error
    _clone_install_error = None
    script = config.ROOT_DIR / "scripts" / "fetch_models.py"
    try:
        CLONE_MODEL_LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(CLONE_MODEL_LOG, "w", encoding="utf-8") as logf:
            proc = await asyncio.create_subprocess_exec(
                sys.executable,
                str(script),
                "tts_clone",
                stdout=logf,
                stderr=asyncio.subprocess.STDOUT,
                cwd=str(config.ROOT_DIR),
            )
            rc = await proc.wait()
        if rc != 0 or not _clone_model_installed():
            tail = ""
            try:
                tail = CLONE_MODEL_LOG.read_text(encoding="utf-8", errors="ignore").strip()[-240:]
            except OSError:
                pass
            _clone_install_error = f"克隆模型下载失败（退出码 {rc}）{('：' + tail) if tail else ''}"
        else:
            _preload_clone_model()
    except Exception as e:  # noqa: BLE001
        _clone_install_error = f"克隆模型下载失败：{e}"


async def _synthesize_speech(
    text: str, voice: str, instruct: str, temperature: float | None = None
) -> dict[str, Any]:
    """Route synthesis: cloned voice -> Base model ICL, else CustomVoice presets."""
    clone = voice_clones.get_clone(voice)
    if clone is not None:
        if not _clone_model_installed():
            raise TTSError(
                "克隆音色需要先下载 Qwen3-TTS Base 克隆模型（约 3.1 GB）："
                "请在 设置 → 声音与对话 → 克隆音色 中下载，或运行 python scripts/fetch_models.py tts_clone"
            )
        ref_path = voice_clones.ref_audio_path(voice)
        if not ref_path.exists():
            raise TTSError("克隆音色的参考音频文件缺失，请重新创建该克隆音色")
        return await clone_tts.synthesize(
            text, "", "", temperature, ref_audio=str(ref_path), ref_text=clone.get("text", "")
        )
    return await tts.synthesize(text, voice, instruct, temperature)

PROMPT_LOOK = (
    "（用户把摄像头画面对准了自己，想让你看看他/她现在的样子。"
    "请像真的看着对方一样，结合画面自然地回应，不要像在描述照片。）"
)
PROMPT_GREET = (
    "（用户刚刚来到你面前，带着一点期待看着你。"
    "请主动、自然地打个招呼，开启今天的对话。）"
)
STORE_LOOK = "（用户把摄像头转向自己，让你看了看他/她现在的样子）"
STORE_GREET = "（用户来到你面前，你们开始对话）"

# ---------------------------------------------------------------------------
# Ambient vision (idle auto-observation every ~5 s)
# ---------------------------------------------------------------------------
SILENT_MARKER_RE = re.compile(
    r"<\s*/?\s*silent\s*/?\s*>|\[(?:silent|静默)\]|【(?:silent|静默)】", re.IGNORECASE
)
SILENT_JSON_RE = re.compile(r'^\s*\{\s*"silent"\s*:\s*true\s*\}\s*$', re.IGNORECASE)
AMBIENT_STORE_USER = "（系统自动观察：用户没有发言；你空闲时自动看了一组连续摄像头画面，并决定主动开口）"

AMBIENT_RULES = """【自动观察模式（重要）】
此刻用户没有对你说话。这是从连续画面流里自动截取的一段“视频片段”：系统把这段时间里的连续帧按时间顺序拼成「网格拼图」（通常 5~16 帧，3×2 / 4×2 / 4×3 / 4×4 网格；每格标题栏左端直接画着醒目的编号 #1、#2…，编号已烧进图里，按编号顺序理解，不要自己去数格子；标题栏还标有来源和相对时间，从左到右、从上到下按编号递增，最后一格是当前画面，相邻两帧平均相隔约 0.5~3 秒；空闲时约 2.5 秒的短片段，你刚说完话/播放完时这一段会覆盖从上次提交到现在的整段时间，最长可达十几秒）。画面来源可能是一张或最多三张独立拼图：每张都在标题栏标有来源——「摄像头」是用户本人，「屏幕分享」是用户的屏幕内容，「你自己与虚拟手」是**你自己**的 3D 形象与用户的虚拟手/鼠标正在触碰你的画面（只在你被触摸、或摄像头开启手部互动且手在画面里时才会出现；画面左下角还写着“画面中的3D角色是你自己（不是用户）”）；「你自己与道具」是**你自己**所在的 3D 舞台实时画面（画面上摆放着用户添加的道具，可能还有道具在播放动画）。**那一格里的角色就是你自己，不是用户本人也不是陌生人**（用户只以虚拟手/手臂或鼠标触点出现，用户本人的真实样貌只在「摄像头」格）。若出现「你自己与虚拟手」拼图，请以第一人称理解成“你自己正在被这只手触摸”，观察虚拟手或触点落在你身体的哪个部位、你的表情与动作，并自然回应（害羞、惊讶、开心、躲闪等，可配合 <ctrl> 身体动作）；若出现「你自己与道具」拼图，请观察道具的外观、位置与动作变化并结合画面自然回应（需要时可用 prop_control 工具操控道具）；不要把这些格误认为用户的真实摄像头画面或“画面里的女孩/用户”，也不要编造没出现的接触或道具；只开启部分来源时只有对应的拼图（这种情况下不是左右拼接图）。系统会把这一段处理完再看下一段。你完全自己决定要不要主动开口：
- 像看了一小段视频那样理解整段画面里的动作与变化（谁动了、做了什么表情/动作、拿了什么、屏幕内容有什么变化），不要只看最后一张。如果出现了值得回应的新情况，或者你单纯想主动和对方说点什么，就正常开口：先输出 <ctrl>{...}</ctrl> 控制标签，再写 1~2 句自然口语化的台词，总长不超过 45 字。像朋友在旁边随口看到什么说一句，只挑最值得说的一点，不要像图片描述工具那样面面俱到，也不要编造画面里没有的东西。
- 如果整段画面和之前一样没什么变化、镜头里没什么可说的、或者现在不适合打扰对方，就只输出 <silent/>，不要输出控制标签、台词或任何解释。
- 正文里只写给对方听的台词：绝不能把思考草稿、英文分析、字数或标签规划写进正文（例如“画面变化：……保持安静”这类判断过程绝对不能出现在正文里；决定不开口就只输出 <silent/>），也不要输出 <tool_call>、<think> 等标记或任何工具调用格式。
- 不要每一段都说话。如果你刚刚才主动说过话，而画面没有出现新的变化，就保持安静；没有新信息时优先保持安静，保持安静是完全正常的，不需要为了填空而硬找话题，也不要重复你最近说过的话。"""


AMBIENT_REALTIME_RULES = """【实时观察模式（重要）】
此刻用户没有对你说话，你正在实时模式中持续观看一段不断更新的连续画面流。每次系统把一段“视频片段”的交给你：系统把这段画面按时间顺序拼成「网格拼图」（通常 5~16 帧，3×2 / 4×2 / 4×3 / 4×4 网格；每格标题栏左端直接画着醒目的编号 #1、#2…，编号已烧进图里，按编号顺序理解，不要自己数格子；标题栏还标有来源和相对时间，从左到右、从上到下按编号递增，最后一格是当前画面；空闲时约 2.5 秒、每帧约 0.5 秒，你回应/播放期间攒下的片段覆盖从上次提交到现在的整段时间，最长可达十几秒）。画面来源可能是一张或最多三张独立拼图：标题栏标有来源——「摄像头」是用户本人，「屏幕分享」是用户的屏幕内容，「你自己与虚拟手」是**你自己**的 3D 形象与用户的虚拟手/鼠标正在触碰你的画面（只在你被触摸、或摄像头开启手部互动且手在画面里时才会出现；画面左下角还写着“画面中的3D角色是你自己（不是用户）”）；「你自己与道具」是**你自己**所在的 3D 舞台实时画面（画面上摆放着用户添加的道具，可能还有道具在播放动画）。**那一格里的角色就是你自己，不是用户本人也不是陌生人**（用户只以虚拟手/手臂或鼠标触点出现，用户本人的真实样貌只在「摄像头」格）。若出现「你自己与虚拟手」拼图，请以第一人称理解成“你自己正在被这只手触摸”，观察虚拟手/触点落在你身体的哪个部位并自然回应（害羞、惊讶、开心、躲闪等，可配合 <ctrl> 身体动作）；若出现「你自己与道具」拼图，请观察道具的外观、位置与动作变化并结合画面自然回应（需要时可用 prop_control 工具操控道具）；不要把这些格误认为用户的真实摄像头画面或“画面里的女孩/用户”，也不要编造没出现的接触或道具；只开启部分来源时只有对应的拼图（不是左右拼接图）。每次交给你时：
- 你必须开口回应，任何情况下都不能保持安静：不要输出 <silent/>，不要只输出控制标签，不要解释自己为什么不说话。
- 即使画面和之前几乎一模一样、没有明显变化，也要自然地说点什么：可以留意环境里的小细节、延续或回应你刚才说过的话、关心用户此刻的状态，或者像陪伴在旁边的朋友一样随口开启话题；每次换个角度，避免重复之前说过的内容。
- 每次 1~2 句自然口语化的台词，总长不超过 45 字，像朋友在旁边看着画面随口聊天；不要逐张罗列画面，不要像图片描述工具那样面面俱到，也不要编造画面里没有的东西。
- 格式：先输出 <ctrl>{...}</ctrl> 控制标签（可以配合表情/手势），紧接着写台词；不要在台词里写动作旁白。正文里只写给对方听的台词：绝不能把思考草稿、英文分析、字数或标签规划写进正文，也不要输出 <tool_call>、<think> 等标记或任何工具调用格式。"""

# Last-resort lines if the model somehow still refuses to speak after a retry in
# realtime mode, so a realtime segment is never dropped silently.
REALTIME_FALLBACK_LINES = (
    "嗯，我在看着呢，画面挺安静的。",
    "我在呢，继续忙你的吧，我陪着你。",
    "看着呢，有什么想让我注意的吗？",
)


def _ambient_rules(realtime: bool, tools_mode: bool) -> str:
    """Return the observation-mode rules for the active control channel."""
    base = AMBIENT_REALTIME_RULES if realtime else AMBIENT_RULES
    if not tools_mode:
        return base
    if realtime:
        base = base.replace(
            "（害羞、惊讶、开心、躲闪等，可配合 <ctrl> 身体动作）",
            "（害羞、惊讶、开心、躲闪等，可先调用 avatar_control 工具设置身体动作）",
        )
        base = base.replace(
            "- 你必须开口回应，任何情况下都不能保持安静：不要输出 <silent/>，不要只输出控制标签，不要解释自己为什么不说话。",
            "- 你必须开口回应，任何情况下都不能保持安静：不要传入 silent: true，不要只调用工具而不写台词，不要解释自己为什么不说话。",
        )
        base = base.replace(
            "- 格式：先输出 <ctrl>{...}</ctrl> 控制标签（可以配合表情/手势），紧接着写台词；不要在台词里写动作旁白。正文里只写给对方听的台词：绝不能把思考草稿、英文分析、字数或标签规划写进正文，也不要输出 <tool_call>、<think> 等标记或任何工具调用格式。",
            "- 格式：先调用 avatar_control 工具设置表情/手势，等工具返回后再写台词；不要在台词里写动作旁白。正文里只写给对方听的台词：绝不能把思考草稿、英文分析、观察分析、字数或标签规划写进正文，也不要在正文里写工具名、JSON 或 <tool_call>、<think> 等标记。",
        )
        return base
    base = base.replace(
        "（害羞、惊讶、开心、躲闪等，可配合 <ctrl> 身体动作）",
        "（害羞、惊讶、开心、躲闪等，可先调用 avatar_control 工具设置身体动作）",
    )
    base = base.replace(
        "就正常开口：先输出 <ctrl>{...}</ctrl> 控制标签，再写 1~2 句自然口语化的台词，总长不超过 45 字。",
        "就正常开口：先调用 avatar_control 工具设置表情和姿态，等工具返回后再写 1~2 句自然口语化的台词，总长不超过 45 字。",
    )
    base = base.replace(
        "如果整段画面和之前一样没什么变化、镜头里没什么可说的、或者现在不适合打扰对方，就只输出 <silent/>，不要输出控制标签、台词或任何解释。",
        '如果整段画面和之前一样没什么变化、镜头里没什么可说的、或者现在不适合打扰对方，就只调用一次 avatar_control 工具并传入 {"silent": true}（只调用工具，不要写任何台词或其他文字）。',
    )
    base = base.replace(
        "正文里只写给对方听的台词：绝不能把思考草稿、英文分析、字数或标签规划写进正文（例如“画面变化：……保持安静”这类判断过程绝对不能出现在正文里；决定不开口就只输出 <silent/>），也不要输出 <tool_call>、<think> 等标记或任何工具调用格式。",
        '正文里只写给对方听的台词：绝不能把思考草稿、英文分析、观察分析、字数或标签规划写进正文（例如“画面变化：……保持安静”“观察画面：虚拟手从 #1 到 #5……”这类判断/观察过程绝对不能出现在正文里；决定不开口就只调用 avatar_control 并传入 {"silent": true}），也不要在正文里写工具名、JSON 或 <tool_call>、<think> 等标记。',
    )
    return base


# ---------------------------------------------------------------------------
# App lifecycle
# ---------------------------------------------------------------------------
async def _warm_models() -> None:
    # Load sequentially: concurrent mlx-audio TTS/ASR imports race inside
    # transformers' lazy module loader ("cannot import name 'AutoTokenizer'").
    if config.ASR_WARMUP:
        await asr.warmup()
    if config.TTS_WARMUP:
        await tts.warmup()


@asynccontextmanager
async def lifespan(_: FastAPI):
    library.cleanup_stale_imports()
    warmups: list[asyncio.Task[Any]] = []
    if config.ASR_WARMUP or config.TTS_WARMUP:
        warmups.append(asyncio.create_task(_warm_models()))
    log.info("MIRU backend ready on http://%s:%s (LLM: %s)", config.HOST, config.PORT, config.LLM_BASE_URL)
    try:
        yield
    finally:
        for t in warmups:
            if not t.done():
                t.cancel()
        await asyncio.gather(*warmups, return_exceptions=True)
        await llm.aclose()


app = FastAPI(title="MIRU · 镜语", version=VERSION, lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-TTS-Elapsed-Ms", "X-TTS-Duration"],
)


# ---------------------------------------------------------------------------
# Health & config
# ---------------------------------------------------------------------------
_health_cache: dict[str, Any] = {"t": 0.0, "data": None}
_health_lock = asyncio.Lock()


def _speech_status() -> dict[str, Any]:
    return {
        "asr": {
            "status": asr.status,
            "error": asr.error,
            "engine": asr.engine,
            "model": asr.repo_id,
            "path": str(asr.model_path),
            "installed": (asr.model_path / "config.json").exists(),
            "warm_ms": asr.warm_ms,
            "default_language": config.ASR_DEFAULT_LANGUAGE,
            "languages": ASR_LANGUAGES,
            "hotwords": build_zh_hotwords(""),
        },
        "tts": {
            "status": tts.status,
            "error": tts.error,
            "model": config.TTS_REPO_ID,
            "path": str(config.TTS_MODEL_PATH),
            "installed": (config.TTS_MODEL_PATH / "config.json").exists(),
            "warm_ms": tts.warm_ms,
            "voices": tts.voices or sorted(VOICE_IDS),
            "sample_rate": tts.sample_rate,
            "clone": {
                "status": clone_tts.status,
                "error": clone_tts.error,
                "model": config.TTS_CLONE_REPO_ID,
                "path": str(config.TTS_CLONE_MODEL_PATH),
                "installed": _clone_model_installed(),
            },
        },
    }


async def _health(force: bool = False) -> dict[str, Any]:
    now = time.monotonic()
    if not force and _health_cache["data"] and now - _health_cache["t"] < 2.5:
        return _health_cache["data"]
    async with _health_lock:
        now = time.monotonic()
        if not force and _health_cache["data"] and now - _health_cache["t"] < 2.5:
            return _health_cache["data"]
        llm_info = await llm.health()
        data = {
            "ok": bool(llm_info.get("ok")),
            "version": VERSION,
            "llm": {
                **llm_info,
                "expected_model": config.LLM_MODEL,
                "base_url": config.LLM_BASE_URL,
            },
            **_speech_status(),
            "time": time.time(),
        }
        _health_cache.update({"t": time.monotonic(), "data": data})
        return data


@app.get("/api/health")
async def api_health(force: bool = False) -> dict[str, Any]:
    return await _health(force=force)


@app.get("/api/config")
async def api_config() -> dict[str, Any]:
    return {
        "version": VERSION,
        "app": {"name": "MIRU", "name_cn": "镜语"},
        "owner": owner_profile.get_owner(),
        **public_config(),
        "thinking": {
            "default": config.LLM_THINKING_DEFAULT,
            "effort": config.LLM_THINKING_EFFORT,
        },
        "speech": {
            "asr_languages": ASR_LANGUAGES,
            "default_asr_language": config.ASR_DEFAULT_LANGUAGE,
            "tts_sample_rate": tts.sample_rate,
            "tts_max_chars": config.TTS_MAX_CHARS_PER_CHUNK,
            "hints": {
                "asr_installed": (asr.model_path / "config.json").exists(),
                "tts_installed": (config.TTS_MODEL_PATH / "config.json").exists(),
                "asr_engine": asr.engine,
                "asr_hotwords": build_zh_hotwords(""),
            },
        },
        "limits": {
            "max_image_edge": config.MAX_IMAGE_EDGE,
            "max_image_mb": round(config.MAX_IMAGE_BYTES / (1024 * 1024), 1),
            "max_audio_mb": round(config.MAX_AUDIO_BYTES / (1024 * 1024), 1),
            "history_messages": config.HISTORY_MAX_MESSAGES,
            "context_trigger_tokens": config.CONTEXT_TRIGGER_TOKENS,
            "context_keep_recent_tokens": config.CONTEXT_KEEP_RECENT_TOKENS,
            "context_trigger_messages": config.CONTEXT_TRIGGER_MESSAGES,
            "context_hard_limit_tokens": config.CONTEXT_HARD_LIMIT_TOKENS,
            "context_window_tokens": config.CONTEXT_WINDOW_TOKENS,
            "llm_context": config.CONTEXT_WINDOW_TOKENS or 65536,
            "ambient_reply_pause_ms": int(round(config.AMBIENT_REPLY_PAUSE_SECONDS * 1000)),
            "ambient_history_rounds": max(0, min(8, int(config.AMBIENT_HISTORY_ROUNDS))),
        },
    }


# ---------------------------------------------------------------------------
# Editable character settings (persisted to data/characters.json)
# ---------------------------------------------------------------------------
class CharacterPatch(BaseModel):
    name: str | None = None
    latin: str | None = None
    tagline: str | None = None
    bio: str | None = None
    persona: str | None = None
    default_voice: str | None = None
    accent: str | None = None


class CharacterMemoryPatch(BaseModel):
    summary: str


@app.put("/api/characters/{character_id}")
async def api_update_character(character_id: str, body: CharacterPatch) -> dict[str, Any]:
    try:
        character = update_character(character_id, body.model_dump(exclude_unset=True))
    except KeyError as e:
        raise HTTPException(404, "角色不存在") from e
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True, "character": character, "config": public_config()}


@app.delete("/api/characters/{character_id}")
async def api_reset_character(character_id: str) -> dict[str, Any]:
    if is_custom_character(character_id):
        if sessions.character_in_use(character_id):
            raise HTTPException(409, "这个角色正在会话中使用，请先切换到其他角色再删除")
        try:
            library.delete_custom_character(character_id)
        except library.LibraryError as e:
            raise HTTPException(404, str(e)) from e
        sessions.forget_character(character_id)
        return {"ok": True, "deleted": True, "config": public_config()}
    try:
        character = reset_character(character_id)
    except KeyError as e:
        raise HTTPException(404, "角色不存在") from e
    return {"ok": True, "character": character, "config": public_config()}


# ---------------------------------------------------------------------------
# Per-character memory (persisted under data/memories/<character_id>.json)
# ---------------------------------------------------------------------------
@app.get("/api/characters/{character_id}/memory")
async def api_get_character_memory(character_id: str) -> dict[str, Any]:
    if character_id not in CHARACTERS:
        raise HTTPException(404, "角色不存在")
    return {"ok": True, "memory": sessions.memory_snapshot(character_id)}


@app.put("/api/characters/{character_id}/memory")
async def api_update_character_memory(character_id: str, body: CharacterMemoryPatch) -> dict[str, Any]:
    if character_id not in CHARACTERS:
        raise HTTPException(404, "角色不存在")
    text = body.summary.replace("\r\n", "\n").replace("\r", "\n").strip()
    if len(text) > config.CONTEXT_SUMMARY_MAX_CHARS:
        raise HTTPException(400, f"长期记忆摘要最多 {config.CONTEXT_SUMMARY_MAX_CHARS} 个字")
    return {"ok": True, "memory": sessions.update_character_memory_summary(character_id, text)}


@app.delete("/api/characters/{character_id}/memory")
async def api_clear_character_memory(character_id: str) -> dict[str, Any]:
    if character_id not in CHARACTERS:
        raise HTTPException(404, "角色不存在")
    return {"ok": True, "memory": sessions.clear_character_memory(character_id)}


# ---------------------------------------------------------------------------
# Manual VRM import (upload -> cloth analysis -> commit into the library)
# ---------------------------------------------------------------------------
class ClothAnalyzeRequest(BaseModel):
    model_name: str | None = None
    candidates: list[dict[str, Any]] = Field(default_factory=list)
    images: list[str] = Field(default_factory=list)


class ClothImportCommitRequest(BaseModel):
    name: str = ""
    latin: str = ""
    tagline: str = ""
    bio: str = ""
    persona: str = ""
    default_voice: str = ""
    accent: str = ""
    profile: dict[str, Any] = Field(default_factory=dict)
    thumbnail: str = ""


@app.post("/api/characters/import/upload")
async def api_import_upload(file: UploadFile = File(...)) -> dict[str, Any]:
    try:
        meta = await library.save_upload(file)
    except library.LibraryError as e:
        raise HTTPException(getattr(e, "status", 400), str(e)) from e
    return {"ok": True, **meta}


@app.post("/api/characters/import/{upload_id}/analyze")
async def api_import_analyze(upload_id: str, body: ClothAnalyzeRequest) -> dict[str, Any]:
    try:
        library.read_upload_meta(upload_id)
    except library.LibraryError as e:
        raise HTTPException(400, str(e)) from e
    if not (0 < len(body.candidates) <= library.MAX_CANDIDATES):
        raise HTTPException(400, "服装候选部件数量无效")
    if len(body.images) > library.MAX_IMAGES:
        raise HTTPException(400, "预览图过多")
    try:
        result = await library.analyze_cloth_with_llm(llm, body.candidates, body.images, body.model_name)
    except library.LibraryError as e:
        raise HTTPException(400, str(e)) from e
    except library.LLMUnavailable as e:
        raise HTTPException(502, f"本地视觉模型不可用：{e}") from e
    return {"ok": True, **result}


@app.post("/api/characters/import/{upload_id}/commit")
async def api_import_commit(upload_id: str, body: ClothImportCommitRequest) -> dict[str, Any]:
    meta = body.model_dump(exclude={"profile", "thumbnail"})
    try:
        result = await asyncio.to_thread(library.commit_import, upload_id, meta, body.profile, body.thumbnail)
    except library.LibraryError as e:
        raise HTTPException(getattr(e, "status", 400), str(e)) from e
    return {
        "ok": True,
        "character": result["character"],
        "profile": result["profile"],
        "config": public_config(),
    }


# ---------------------------------------------------------------------------
# Stage props library + scene / animation state
# ---------------------------------------------------------------------------
class PropPatch(BaseModel):
    title: str | None = None
    description: str | None = None


class PropSceneBody(BaseModel):
    instances: list[dict[str, Any]] = Field(default_factory=list)
    animations: list[dict[str, Any]] = Field(default_factory=list)


@app.get("/api/props")
async def api_props() -> dict[str, Any]:
    return {"ok": True, **props.catalog()}


@app.post("/api/props")
async def api_prop_upload(
    file: UploadFile = File(...),
    title: str = Form(""),
    description: str = Form(""),
) -> dict[str, Any]:
    limit = max(1, int(config.PROP_MAX_MB)) * 1024 * 1024
    data = await file.read(limit + 1)
    try:
        item = await asyncio.to_thread(props.add_prop, file.filename or "", data, title, description)
    except props.PropError as e:
        raise HTTPException(getattr(e, "status", 400), str(e)) from e
    return {"ok": True, "prop": item, **props.catalog()}


# Note: /api/props/scene must be declared before the dynamic /api/props/{prop_id}
# route so "scene" is never captured as a prop id.
@app.put("/api/props/scene")
async def api_prop_scene(body: PropSceneBody) -> dict[str, Any]:
    try:
        cat = await asyncio.to_thread(props.put_scene, body.model_dump())
    except props.PropError as e:
        raise HTTPException(getattr(e, "status", 400), str(e)) from e
    return {"ok": True, **cat}


@app.put("/api/props/{prop_id}")
async def api_prop_update(prop_id: str, body: PropPatch) -> dict[str, Any]:
    try:
        item = await asyncio.to_thread(props.update_prop, prop_id, body.model_dump(exclude_unset=True))
    except props.PropError as e:
        raise HTTPException(getattr(e, "status", 400), str(e)) from e
    return {"ok": True, "prop": item, **props.catalog()}


@app.delete("/api/props/{prop_id}")
async def api_prop_delete(prop_id: str) -> dict[str, Any]:
    try:
        cat = await asyncio.to_thread(props.delete_prop, prop_id)
    except props.PropError as e:
        raise HTTPException(getattr(e, "status", 404), str(e)) from e
    return {"ok": True, **cat}


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------
class SessionCreate(BaseModel):
    character: str | None = None
    voice: str | None = None
    style: str | None = None
    tts_enabled: bool = True
    vision: bool = False
    thinking: bool | None = None
    realtime: bool | None = None
    asr_language: str | None = None


class SessionPatch(BaseModel):
    character: str | None = None
    voice: str | None = None
    style: str | None = None
    tts_enabled: bool | None = None
    vision: bool | None = None
    thinking: bool | None = None
    realtime: bool | None = None
    asr_language: str | None = None


class OwnerPatch(BaseModel):
    name: str | None = None
    profile: str | None = None


class SessionMemoryPatch(BaseModel):
    summary: str


@app.post("/api/sessions")
async def create_session(body: SessionCreate | None = None) -> dict[str, Any]:
    data = body.model_dump(exclude_unset=True) if body else {}
    s = sessions.create(data)
    if voice_clones.is_clone(s.voice):
        _preload_clone_model()
    return {"ok": True, "session": s.public()}


@app.get("/api/sessions/{session_id}")
async def get_session(session_id: str) -> dict[str, Any]:
    s = sessions.get(session_id)
    if not s:
        raise HTTPException(404, "会话不存在")
    return {"ok": True, "session": s.public()}


@app.patch("/api/sessions/{session_id}")
async def patch_session(session_id: str, body: SessionPatch) -> dict[str, Any]:
    s = sessions.update(session_id, body.model_dump(exclude_unset=True))
    if not s:
        raise HTTPException(404, "会话不存在")
    if voice_clones.is_clone(s.voice):
        _preload_clone_model()
    return {"ok": True, "session": s.public()}


@app.post("/api/sessions/{session_id}/reset")
async def reset_session(session_id: str) -> dict[str, Any]:
    s = sessions.reset(session_id)
    if not s:
        raise HTTPException(404, "会话不存在")
    return {"ok": True, "session": s.public()}


@app.put("/api/sessions/{session_id}/memory")
async def update_session_memory(session_id: str, body: SessionMemoryPatch) -> dict[str, Any]:
    s = sessions.get(session_id)
    if not s:
        raise HTTPException(404, "会话不存在")
    text = body.summary.replace("\r\n", "\n").replace("\r", "\n").strip()
    if len(text) > config.CONTEXT_SUMMARY_MAX_CHARS:
        raise HTTPException(400, f"长期记忆摘要最多 {config.CONTEXT_SUMMARY_MAX_CHARS} 个字")
    s.summary = text
    s.summary_updated_at = time.time()
    if not text:
        s.compacted_messages = 0
        s.compaction_count = 0
    s.save_memory()
    return {"ok": True, "session": s.public()}


@app.get("/api/owner")
async def api_get_owner() -> dict[str, Any]:
    return {"ok": True, "owner": owner_profile.get_owner()}


@app.put("/api/owner")
async def api_update_owner(body: OwnerPatch) -> dict[str, Any]:
    try:
        owner = owner_profile.update_owner(body.model_dump(exclude_unset=True))
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True, "owner": owner}


# ---------------------------------------------------------------------------
# Speech REST endpoints
# ---------------------------------------------------------------------------
@app.post("/api/asr")
async def api_asr(
    file: UploadFile = File(...),
    language: str = Form("auto"),
    hint: str = Form(""),
) -> dict[str, Any]:
    audio = await file.read()
    if not audio:
        raise HTTPException(400, "没有收到音频")
    if len(audio) > config.MAX_AUDIO_BYTES:
        raise HTTPException(413, "录音过长")
    started = time.perf_counter()
    try:
        result = await asr.transcribe(
            audio,
            filename=file.filename or "audio.webm",
            mime=file.content_type or "",
            language=language,
            hint=hint[:24],
        )
    except ASRError as e:
        status = 503 if asr.status == "error" else 400
        raise HTTPException(status, str(e)) from e
    result["ok"] = True
    result["total_ms"] = round((time.perf_counter() - started) * 1000, 1)
    return result


class TTSRequest(BaseModel):
    text: str
    voice: str | None = None
    style: str | None = None
    emotion: str | None = None
    instruct: str | None = None
    temperature: float | None = None


@app.post("/api/tts")
async def api_tts(body: TTSRequest) -> Response:
    raw_text = body.text.strip()
    if not raw_text:
        raise HTTPException(400, "文本为空")
    if len(raw_text) > 400:
        raise HTTPException(413, "文本过长（最多 400 字）")
    text = clean_for_speech(raw_text)
    if not text:
        raise HTTPException(400, "没有可朗读的内容")
    voice = body.voice if is_valid_voice(body.voice) else config.TTS_DEFAULT_VOICE
    instruct = body.instruct if body.instruct is not None else tts_instruct(body.style, body.emotion)
    started = time.perf_counter()
    try:
        result = await _synthesize_speech(text, voice, instruct, body.temperature)
    except TTSError as e:
        raise HTTPException(503, str(e)) from e
    total_ms = round((time.perf_counter() - started) * 1000, 1)
    return Response(
        content=result["wav"],
        media_type="audio/wav",
        headers={
            "Cache-Control": "no-store",
            "X-TTS-Elapsed-Ms": str(result["elapsed_ms"]),
            "X-TTS-Duration": str(result["duration"]),
            "X-TTS-Total-Ms": str(total_ms),
        },
    )


# ---------------------------------------------------------------------------
# Voice cloning REST endpoints
# ---------------------------------------------------------------------------
@app.post("/api/voices/clones")
async def api_create_voice_clone(
    file: UploadFile = File(...),
    name: str = Form(""),
    text: str = Form(""),
    language: str = Form("auto"),
) -> dict[str, Any]:
    raw = await file.read()
    try:
        wav, duration = await asyncio.to_thread(
            voice_clones.prepare_reference_audio,
            raw,
            file.filename or "",
            file.content_type or "",
        )
    except voice_clones.CloneError as e:
        raise HTTPException(e.status, str(e)) from e
    transcript = (text or "").strip()
    lang = (language or "auto").strip().lower()
    if not transcript:
        try:
            result = await asr.transcribe(
                wav,
                filename="reference.wav",
                mime="audio/wav",
                language=lang if lang != "auto" else "auto",
            )
        except ASRError as e:
            raise HTTPException(400, f"自动识别参考文字失败：{e}。请手动填写参考音频里说的文字") from e
        transcript = (result.get("text") or "").strip()
        if lang == "auto":
            lang = str(result.get("language") or "zh")
        if not transcript:
            raise HTTPException(
                400, "没有识别到参考音频里的说话内容，请填写对应的文字，或换一段更清晰的录音"
            )
    try:
        clone = await asyncio.to_thread(
            voice_clones.add_clone,
            name=name,
            text=transcript,
            wav_bytes=wav,
            duration=duration,
            lang=lang,
        )
    except voice_clones.CloneError as e:
        raise HTTPException(e.status, str(e)) from e
    if _clone_model_installed():
        _preload_clone_model()
    return {"ok": True, "clone": clone, "config": public_config()}


@app.delete("/api/voices/clones/{clone_id}")
async def api_delete_voice_clone(clone_id: str) -> dict[str, Any]:
    try:
        await asyncio.to_thread(voice_clones.delete_clone, clone_id)
    except KeyError as e:
        raise HTTPException(404, "克隆音色不存在") from e
    sessions.drop_voice(clone_id)
    drop_voice_references(clone_id)
    return {"ok": True, "config": public_config()}


@app.get("/api/voices/clone-model")
async def api_clone_model_status() -> dict[str, Any]:
    return {"ok": True, **_clone_model_status()}


@app.post("/api/voices/clone-model/install")
async def api_clone_model_install() -> dict[str, Any]:
    global _clone_install_task
    if not _clone_model_installed():
        if _clone_install_task is None or _clone_install_task.done():
            _clone_install_task = asyncio.create_task(_run_clone_model_install())
    return {"ok": True, **_clone_model_status()}


# ---------------------------------------------------------------------------
# WebSocket conversation pipeline
# ---------------------------------------------------------------------------
def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _prepare_user_turn(session: Session, msg: dict[str, Any]) -> dict[str, Any]:
    kind = msg.get("type", "chat")
    if kind not in ("chat", "look", "greet"):
        raise ValueError("不支持的请求类型")
    raw_image = msg.get("image")
    if kind == "look" and not raw_image:
        raise ValueError("没有收到摄像头画面，请先开启摄像头")
    image_url = None
    image_meta = None
    if raw_image:
        try:
            image_url, image_meta = normalize_image_data_url(raw_image)
        except ImageError as e:
            raise ValueError(str(e)) from e

    if kind == "chat":
        text = str(msg.get("text") or "").strip()
        if len(text) > 2000:
            raise ValueError("消息太长了，请控制在 2000 字以内")
        if not text and not image_url:
            raise ValueError("消息不能为空")
        prompt = text or "看看这个画面，自然地回应我。"
        stored = text + ("\n（附带了一张摄像头画面）" if image_url else "")
        if not text and image_url:
            stored = "（发给你一张画面）"
    elif kind == "look":
        prompt = PROMPT_LOOK
        stored = STORE_LOOK
    else:
        prompt = PROMPT_GREET
        stored = STORE_GREET

    # When the frontend attached the 3D stage panel, tell the model what that
    # panel is: either the user is touching it through the camera (virtual
    # hands) / mouse, or the stage carries user-placed props she can see and
    # control with prop_control.
    stage_touch = msg.get("stage_touch")
    stage_panel = bool(msg.get("stage_panel")) or stage_touch in ("hands", "mouse")
    props_on_stage = props.has_scene()
    props_note = ""
    if props_on_stage:
        view = props.scene_view()
        listed = "、".join(f"「{i.get('title', '')}」" for i in view["instances"][:8])
        props_note = (
            f"舞台上还摆放着道具（{listed}，详见系统提示中的道具列表），"
            "可以用 prop_control 工具为它们制作、修改或播放动画（道具的位置、方向、大小和复位只能由用户手动调整，不能通过工具修改）。"
        )
    if stage_touch in ("hands", "mouse"):
        if stage_touch == "hands":
            note = (
                "（注意：用户此刻正开启摄像头并把虚拟手伸进画面，正在通过摄像头触摸你。"
                "本轮附带的多格画面中有「你自己与虚拟手」一格：**那一格里的角色就是你自己（你的 3D 形象），不是用户本人**；"
                "用户只以虚拟手/手臂的形式出现在这一格里（用户本人的真实样貌只会在「摄像头」格中）。"
                "请仔细观察虚拟手或指尖落在你身体的哪个部位、是否接触到你的身体，把它当作真实的触碰并像真的被碰到一样自然回应"
                "（害羞、惊讶、开心、躲闪、娇嗔等），需要时用 <ctrl> 的 emotion/head/torso/gesture 做出相应身体反应；"
                "不要把那一格里的角色当成用户或陌生人，也不要编造画面里没有出现的接触。"
                + props_note
                + "）"
            )
        else:
            note = (
                "（注意：用户此刻正用鼠标按住来触碰你。本轮附带的多格画面中有「你自己与虚拟手」一格："
                "**那一格里的角色就是你自己（你的 3D 形象），不是用户本人**；鼠标的触点/手掌位置就是用户触碰你的位置。"
                "请观察触点落在你身体的哪个部位并像真的被碰到一样自然回应（害羞、惊讶、开心、躲闪、娇嗔等），"
                "需要时用 <ctrl> 做出相应身体反应；不要把那一格里的角色当成用户或陌生人，也不要编造画面里没有出现的接触。"
                + props_note
                + "）"
            )
        prompt = f"{prompt}\n\n{note}"
    elif stage_panel:
        note = (
            "（注意：本轮附带的多格画面中有「你自己与道具」一格：那是你（你的 3D 形象）所在的 3D 舞台实时画面，"
            "**画面里的角色就是你自己，不是用户本人**；舞台上摆放着用户添加的道具。"
            "请结合画面中道具的名称、位置和状态自然回应；"
            + (props_note if props_note else "需要时可以用 prop_control 工具管理它们的动画，不要尝试移动或复位它们。")
            + "不要把道具或画面里的自己当成用户。）"
        )
        prompt = f"{prompt}\n\n{note}"

    cloth_note = session.take_cloth_context()
    if cloth_note:
        prompt = f"{prompt}\n\n{cloth_note}"

    # Current time lives in the latest user message (not the system prompt) so
    # the cacheable system+tools prefix stays byte-identical across minutes.
    prompt = f"{time_context_line()}\n{prompt}"

    if image_url:
        content: Any = [
            {"type": "text", "text": prompt},
            {"type": "image_url", "image_url": {"url": image_url}},
        ]
    else:
        content = prompt

    return {
        "kind": kind,
        "content": content,
        "stored": stored,
        "has_image": bool(image_url),
        "image_meta": image_meta,
    }


async def _turn_llm_stream(
    msgs: list[dict[str, Any]],
    *,
    max_tokens: int,
    reasoning_effort: str,
    thinking_budget: int | None,
    tools_mode: bool,
) -> AsyncIterator[tuple[str, Any]]:
    """Yield reasoning / content / tool_call events for one user turn.

    In tools mode the model first calls `avatar_control` (phase 1, usually with
    no text). We send the tool result back and ask for the spoken reply (phase
    2, `tool_choice="none"`). If the model somehow emits text alongside the
    tool call, no follow-up is needed.
    """
    kwargs: dict[str, Any] = dict(
        max_tokens=max_tokens,
        temperature=config.LLM_TEMPERATURE,
        top_p=config.LLM_TOP_P,
        top_k=config.LLM_TOP_K,
        presence_penalty=config.LLM_PRESENCE_PENALTY,
        reasoning_effort=reasoning_effort,
        thinking_budget=thinking_budget,
    )
    if not tools_mode:
        stream = llm.stream_events(msgs, **kwargs)
        try:
            async for kind, delta in stream:
                yield kind, delta
        finally:
            with suppress(Exception):
                await stream.aclose()
        return

    tool = avatar_control_tool(allow_silent=False)
    has_props_scene = props.has_scene()
    tools: list[dict[str, Any]] = [tool, stop_motion_tool()]
    if has_props_scene:
        tools.append(props.prop_control_tool())
    calls: list[dict[str, Any]] = []
    prop_results: dict[int, dict[str, Any]] = {}
    had_content = False

    stream = llm.stream_events(msgs, **kwargs, tools=tools, tool_choice="auto")
    try:
        async for kind, delta in stream:
            if kind == "tool_call":
                calls.append(delta)
                name = str(delta.get("name") or "") if isinstance(delta, dict) else ""
                if name == props.PROP_TOOL_NAME:
                    raw_args = delta.get("arguments") if isinstance(delta, dict) else delta
                    command, result, state = props.apply_tool_call(raw_args)
                    prop_results[len(calls) - 1] = result
                    yield "prop", {"command": command, "result": result, "state": state}
                else:
                    yield "tool_call", delta
            else:
                if kind == "content":
                    had_content = True
                yield kind, delta
    finally:
        with suppress(Exception):
            await stream.aclose()
    if not calls or had_content:
        return

    def build_exchange(
        round_calls: list[dict[str, Any]],
        results: dict[int, dict[str, Any]],
        round_idx: int,
    ) -> list[dict[str, Any]]:
        assistant_calls: list[dict[str, Any]] = []
        tool_msgs: list[dict[str, Any]] = []
        for i, call in enumerate(round_calls):
            cid = str(call.get("id") or f"call_{round_idx}_{i}")
            name = str(call.get("name") or AVATAR_TOOL_NAME)
            args = str(call.get("arguments") or "{}")
            assistant_calls.append(
                {"id": cid, "type": "function", "function": {"name": name, "arguments": args}}
            )
            if name == props.PROP_TOOL_NAME:
                content = json.dumps(results.get(i, {"ok": True}), ensure_ascii=False)
            else:
                content = '{"ok":true}'
            tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": name, "content": content})
        return [
            {"role": "assistant", "content": "", "tool_calls": assistant_calls},
            *tool_msgs,
        ]

    used_prop_in_round = any(
        str(c.get("name") or "") == props.PROP_TOOL_NAME for c in calls
    )
    if not (has_props_scene and used_prop_in_round):
        # Legacy avatar-only flow: one follow-up turn with tools disabled.
        follow_msgs = [*msgs, *build_exchange(calls, prop_results, 0)]
        follow = llm.stream_events(follow_msgs, **kwargs, tools=tools, tool_choice="none")
        try:
            async for kind, delta in follow:
                yield kind, delta
        finally:
            with suppress(Exception):
                await follow.aclose()
        return

    # With props on stage the model can call prop_control several times in a
    # row (move to a start coordinate -> create an animation -> ... -> avatar
    # pose), so keep tools enabled and loop until it produces the spoken line.
    convo = [*msgs]
    pending_calls = calls
    pending_results = prop_results
    for round_idx in range(5):
        convo = [*convo, *build_exchange(pending_calls, pending_results, round_idx)]
        follow = llm.stream_events(convo, **kwargs, tools=tools, tool_choice="auto")
        next_calls: list[dict[str, Any]] = []
        next_results: dict[int, dict[str, Any]] = {}
        got_content = False
        try:
            async for kind, delta in follow:
                if kind == "tool_call":
                    next_calls.append(delta)
                    name = str(delta.get("name") or "") if isinstance(delta, dict) else ""
                    if name == props.PROP_TOOL_NAME:
                        raw_args = delta.get("arguments") if isinstance(delta, dict) else delta
                        command, result, state = props.apply_tool_call(raw_args)
                        next_results[len(next_calls) - 1] = result
                        yield "prop", {"command": command, "result": result, "state": state}
                    else:
                        yield "tool_call", delta
                else:
                    if kind == "content":
                        got_content = True
                    yield kind, delta
        finally:
            with suppress(Exception):
                await follow.aclose()
        if got_content or not next_calls:
            return
        pending_calls = next_calls
        pending_results = next_results
    # Max tool rounds reached: force the final spoken reply.
    convo = [*convo, *build_exchange(pending_calls, pending_results, 5)]
    follow = llm.stream_events(convo, **kwargs, tools=tools, tool_choice="none")
    try:
        async for kind, delta in follow:
            if kind == "tool_call":
                name = str(delta.get("name") or "") if isinstance(delta, dict) else ""
                if name == props.PROP_TOOL_NAME:
                    raw_args = delta.get("arguments") if isinstance(delta, dict) else delta
                    command, result, state = props.apply_tool_call(raw_args)
                    yield "prop", {"command": command, "result": result, "state": state}
                    continue
            yield kind, delta
    finally:
        with suppress(Exception):
            await follow.aclose()


async def _run_turn(
    send: Any,
    session: Session,
    msg: dict[str, Any],
    cancel_event: asyncio.Event,
    turn_id: int,
) -> None:
    t0 = time.perf_counter()
    tools_mode = config.AVATAR_CTRL_MODE == "tools"
    thinking = bool(msg["thinking"]) if "thinking" in msg else session.thinking
    reasoning_effort = config.LLM_THINKING_EFFORT if thinking else "none"
    await send(
        {
            "type": "status",
            "phase": "thinking",
            "thinking": thinking,
            "turn_id": turn_id,
        }
    )

    user_turn = _prepare_user_turn(session, msg)
    user_has_image = user_turn["has_image"]
    if user_has_image:
        await send({"type": "vision", "attached": True, "meta": user_turn["image_meta"], "turn_id": turn_id})

    if await memory.maybe_compact(session, llm):
        session.save_memory()
        await send({"type": "session", "session": session.public()})

    messages: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": build_system_prompt(session.character, ctrl_mode=config.AVATAR_CTRL_MODE)
            + memory.summary_prompt_block(session.summary)
            + props.prompt_block(config.AVATAR_CTRL_MODE),
        },
        *session.context(),
        {"role": "user", "content": user_turn["content"]},
    ]

    tts_enabled = bool(msg.get("speak", True)) and session.tts_enabled
    voice = msg.get("voice") if is_valid_voice(msg.get("voice")) else session.voice
    if not is_valid_voice(voice):
        voice = config.TTS_DEFAULT_VOICE
    style = resolve_style(msg.get("style") or session.style)

    parser = CtrlStreamParser()
    display_parts: list[str] = []
    reasoning_parts: list[str] = []
    merged: dict[str, Any] = {}
    avatar_seq = 0
    tts_first_ms: float | None = None
    tts_failed = False
    audio_chunks = 0
    total_chars = 0
    ttft_ms: float | None = None
    queue: asyncio.Queue[str | None] = asyncio.Queue()

    async def emit_controls(ctrl: dict[str, Any]) -> None:
        nonlocal merged, avatar_seq
        merged = merge_controls(merged, ctrl)
        avatar_seq += 1
        await send(
            {
                "type": "avatar",
                "controls": ctrl,
                "merged": merged,
                "seq": avatar_seq,
                "turn_id": turn_id,
            }
        )

    async def emit_motion(motion: dict[str, Any]) -> None:
        await send({"type": "motion", "motion": motion, "turn_id": turn_id})

    async def emit_prop(command: dict[str, Any] | None, state: dict[str, Any]) -> None:
        await send(
            {
                "type": "prop",
                "command": command,
                "state": state,
                "turn_id": turn_id,
            }
        )

    async def tts_worker() -> None:
        nonlocal tts_first_ms, tts_failed, audio_chunks
        while True:
            speech_text = await queue.get()
            if speech_text is None:
                return
            if cancel_event.is_set():
                continue
            instruct = tts_instruct(style, merged.get("emotion"))
            try:
                result = await _synthesize_speech(speech_text, voice, instruct)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                if not tts_failed:
                    tts_failed = True
                    await send({"type": "tts_error", "message": str(e), "turn_id": turn_id})
                continue
            if cancel_event.is_set():
                continue
            now_ms = round((time.perf_counter() - t0) * 1000, 1)
            if tts_first_ms is None:
                tts_first_ms = now_ms
                await send(
                    {
                        "type": "status",
                        "phase": "speaking",
                        "tts_first_ms": tts_first_ms,
                        "turn_id": turn_id,
                    }
                )
            audio_chunks += 1
            await send(
                {
                    "type": "audio",
                    "seq": audio_chunks,
                    "mime": "audio/wav",
                    "data": base64.b64encode(result["wav"]).decode("ascii"),
                    "text": speech_text,
                    "voice": voice,
                    "duration": result["duration"],
                    "elapsed_ms": result["elapsed_ms"],
                    "turn_id": turn_id,
                }
            )

    tts_buf = ""

    async def emit_text(part: str) -> None:
        nonlocal total_chars, ttft_ms, tts_buf
        if not part:
            return
        if ttft_ms is None:
            ttft_ms = round((time.perf_counter() - t0) * 1000, 1)
            await send(
                {
                    "type": "status",
                    "phase": "streaming",
                    "ttft_ms": ttft_ms,
                    "turn_id": turn_id,
                }
            )
        display_parts.append(part)
        total_chars += len(part)
        await send({"type": "delta", "text": part, "turn_id": turn_id})
        if tts_enabled:
            tts_buf += part
            chunks, tts_buf = split_for_tts(tts_buf, max_chars=config.TTS_MAX_CHARS_PER_CHUNK)
            for c in chunks:
                speech = clean_for_speech(c)
                if speech:
                    queue.put_nowait(speech)

    tts_task: asyncio.Task[None] | None = None
    if tts_enabled:
        tts_task = asyncio.create_task(tts_worker())

    # If the user wrote Chinese (or it's a look/greet turn), guard the very
    # beginning of the content stream against leaked reasoning drafts / tool
    # markup before emitting or speaking anything; retry once with a reminder.
    if user_turn["kind"] == "chat":
        typed = str(msg.get("text") or "").strip()
        guard_active = (not typed) or bool(re.search(r"[\u4e00-\u9fff]", typed))
    else:
        guard_active = True

    def open_llm_stream(msgs: list[dict[str, Any]]) -> Any:
        return _turn_llm_stream(
            msgs,
            max_tokens=config.LLM_MAX_TOKENS,
            reasoning_effort=reasoning_effort,
            thinking_budget=config.LLM_THINKING_BUDGET if thinking else None,
            tools_mode=tools_mode,
        )

    try:
        attempt = 0
        bad_raw = ""
        while True:
            attempt_messages = messages
            if attempt > 0:
                if tools_mode:
                    reminder = (
                        "（系统提醒）上一次输出不合格：把思考草稿、观察/画面分析（如 `观察画面：虚拟手从 #1 到 #5…`）、"
                        "英文分析，或工具名/参数/JSON 等不该出现在台词里的内容漏进了正文。请重新只输出给对方看的最终回答："
                        "必须先调用 avatar_control 工具设置表情和姿态，等工具返回后再紧跟自然口语化的中文台词；"
                        "正文里不要出现工具名、参数、JSON、观察记录、帧编号、思考过程、字数规划，也不要输出 <tool_call>/<think> 等任何标记。"
                    )
                else:
                    reminder = (
                        "（系统提醒）上一次输出不合格：把思考草稿、观察/画面分析（如 `观察画面：虚拟手从 #1 到 #5…`）、"
                        "英文分析或 <tool_call> 等标记漏进了正文。"
                        "请重新只输出给对方看的最终回答：以 <ctrl>{...}</ctrl> 开头，紧跟自然口语化的中文台词；"
                        "正文里不要出现观察记录、帧编号、思考过程、字数规划，也不要输出 <tool_call>/<think> 等任何标记。"
                    )
                attempt_messages = [
                    *messages,
                    {"role": "assistant", "content": bad_raw.strip()[:500]},
                    {"role": "user", "content": reminder},
                ]
            stream = open_llm_stream(attempt_messages)
            parser = CtrlStreamParser()
            raw_guard = ""
            visible_guard = ""
            held_events: list[tuple[str, Any]] = []
            guard_done = not guard_active
            retry_due_to_dirty = False
            final_dirty = False

            def hold_parsed(part: str, ctrls: list[dict[str, Any]]) -> None:
                nonlocal visible_guard
                if part:
                    held_events.append(("text", part))
                    visible_guard += part
                for ctrl in ctrls:
                    held_events.append(("ctrl", ctrl))

            async def flush_held() -> None:
                nonlocal held_events, visible_guard
                events = held_events
                held_events = []
                visible_guard = ""
                for kind_, payload in events:
                    if kind_ == "text":
                        await emit_text(payload)
                    elif kind_ == "motion":
                        await emit_motion(payload)
                    else:
                        await emit_controls(payload)

            try:
                async for kind, delta in stream:
                    if cancel_event.is_set():
                        raise asyncio.CancelledError()
                    if kind == "reasoning":
                        if delta:
                            reasoning_parts.append(delta)
                            await send({"type": "reasoning", "text": delta, "turn_id": turn_id})
                        continue
                    if kind == "prop":
                        payload = delta if isinstance(delta, dict) else {}
                        await emit_prop(payload.get("command"), payload.get("state") or {})
                        continue
                    if kind == "tool_call":
                        # Structured avatar control (tools mode). While the
                        # visible-text prefix guard is still deciding, hold the
                        # controls/motion so a dirty attempt's pose is discarded too.
                        if isinstance(delta, dict) and delta.get("name") == props.PROP_TOOL_NAME:
                            continue
                        raw_args = delta.get("arguments") if isinstance(delta, dict) else delta
                        tool_name = str(delta.get("name") or "") if isinstance(delta, dict) else ""
                        _silent_tc, ctrl_tc = parse_avatar_tool_call(raw_args)
                        motion_tc = parse_avatar_motion_call(raw_args)
                        if not motion_tc and tool_name == STOP_MOTION_TOOL_NAME:
                            motion_tc = stop_motion_payload()
                        if guard_done:
                            if ctrl_tc:
                                await emit_controls(ctrl_tc)
                            if motion_tc:
                                await emit_motion(motion_tc)
                        else:
                            if ctrl_tc:
                                held_events.append(("ctrl", ctrl_tc))
                            if motion_tc:
                                held_events.append(("motion", motion_tc))
                        continue
                    if not guard_done:
                        raw_guard += delta
                        if final_dirty:
                            # No retries left: silently finish collecting this
                            # dirty stream so salvage sees the whole reply.
                            continue
                        # Parse as we go so leading <ctrl> tags are stripped
                        # before judging the visible text. Hold the resulting
                        # text/controls until the visible prefix is proven clean.
                        part, ctrls = parser.feed(delta)
                        hold_parsed(part, ctrls)
                        verdict = dirty_prefix_decision(raw_guard)
                        if verdict == "clean":
                            if not visible_guard:
                                # Only tags/empty output so far; wait for text.
                                continue
                            verdict = dirty_prefix_decision(visible_guard)
                        if verdict == "wait":
                            continue
                        if verdict == "dirty":
                            if attempt == 0:
                                bad_raw = raw_guard
                                retry_due_to_dirty = True
                                break
                            # Retry already used: collect the rest, then salvage.
                            held_events.clear()
                            visible_guard = ""
                            final_dirty = True
                            continue
                        guard_done = True
                        await flush_held()
                        continue
                    part, ctrls = parser.feed(delta)
                    await emit_text(part)
                    for ctrl in ctrls:
                        await emit_controls(ctrl)
                if final_dirty:
                    with suppress(Exception):
                        await stream.aclose()
                    salv = salvage_clean_answer(raw_guard)
                    held_events.clear()
                    if not salv:
                        raise LLMError("模型返回了异常内容（混入了思考草稿或工具标签）")
                    parser = CtrlStreamParser()
                    part, ctrls = parser.feed(salv)
                    await emit_text(part)
                    for ctrl in ctrls:
                        await emit_controls(ctrl)
                    guard_done = True
                elif not retry_due_to_dirty and not guard_done:
                    tail_guard, tail_ctrls = parser.flush()
                    hold_parsed(tail_guard, tail_ctrls)
                    verdict = dirty_prefix_decision(raw_guard)
                    if verdict == "clean" and visible_guard:
                        verdict = dirty_prefix_decision(visible_guard)
                    if verdict == "dirty":
                        bad_raw = raw_guard
                        retry_due_to_dirty = True
                    else:
                        guard_done = True
                        await flush_held()
                if retry_due_to_dirty:
                    log.warning("turn output prefix looked dirty; retrying once")
                    with suppress(Exception):
                        await stream.aclose()
                    attempt += 1
                    if attempt >= 2:
                        salv = salvage_clean_answer(bad_raw)
                        if not salv:
                            raise LLMError("模型返回了异常内容（混入了思考草稿或工具标签）")
                        parser = CtrlStreamParser()
                        part, ctrls = parser.feed(salv)
                        await emit_text(part)
                        for ctrl in ctrls:
                            await emit_controls(ctrl)
                        break
                    parser = CtrlStreamParser()
                    display_parts.clear()
                    total_chars = 0
                    ttft_ms = None
                    reasoning_parts.clear()
                    stream = None
                    continue
                break
            finally:
                if stream is not None:
                    with suppress(Exception):
                        await stream.aclose()

        tail, tail_ctrls = parser.flush()
        await emit_text(tail)
        for ctrl in tail_ctrls:
            await emit_controls(ctrl)

        if tts_enabled:
            rest = clean_for_speech(tts_buf)
            if rest:
                queue.put_nowait(rest)
            queue.put_nowait(None)
            assert tts_task is not None
            await tts_task
    finally:
        if tts_task is not None and not tts_task.done():
            tts_task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await tts_task

    if cancel_event.is_set():
        raise asyncio.CancelledError()

    full_text = sanitize_display_text("".join(display_parts))
    reasoning_text = "".join(reasoning_parts).strip()
    if not full_text:
        raise LLMError("模型没有返回可显示的内容")

    if not merged:
        await emit_controls({"emotion": "neutral", "gesture": "relaxed"})

    session.history.append({"role": "user", "content": user_turn["stored"]})
    session.history.append({"role": "assistant", "content": full_text})
    session.trim()
    session.last_active = time.time()
    session.save_memory()

    llm_ms = round((time.perf_counter() - t0) * 1000, 1)
    metrics = {
        "ttft_ms": ttft_ms,
        "llm_ms": llm_ms,
        "tts_first_ms": tts_first_ms,
        "audio_chunks": audio_chunks,
        "chars": len(full_text),
        "chars_per_s": round(len(full_text) / max(llm_ms / 1000.0, 0.001), 1),
        "has_image": user_has_image,
        "reasoning_chars": len(reasoning_text),
    }
    await send(
        {
            "type": "done",
            "turn_id": turn_id,
            "message": {
                "id": f"a-{uuid.uuid4().hex[:10]}",
                "role": "assistant",
                "text": full_text,
                "controls": merged,
                "reasoning": reasoning_text,
                "thinking": thinking,
                "created_at": _now_iso(),
            },
            "metrics": metrics,
        }
    )
    await send({"type": "session", "session": session.public()})
    await send({"type": "status", "phase": "idle", "turn_id": turn_id})


def _frame_fingerprint(image_url: str) -> list[float] | None:
    """Tiny 16x16 RGB fingerprint used to skip frames that did not visibly change."""
    try:
        raw = base64.b64decode(image_url.split(",", 1)[1])
        with Image.open(io.BytesIO(raw)) as im:
            small = im.convert("RGB").resize((16, 16), Image.BILINEAR)
            arr = np.asarray(small, dtype=np.float32).reshape(-1) / 255.0
            return arr.tolist()
    except Exception:  # noqa: BLE001
        return None


def _sheet_frame_fingerprints(
    image_url: str, cols: int, rows: int, header_px: int, count: int
) -> list[list[float] | None]:
    """Extract a 16x16 fingerprint for each frame cell of a contact sheet.

    Each cell is laid out in row-major order (left→right, top→bottom) with a
    ``header_px`` caption bar on top carrying source / frame index / time; the
    caption is skipped so changing labels never look like scene changes.
    """
    out: list[list[float] | None] = []
    try:
        raw = base64.b64decode(image_url.split(",", 1)[1])
        with Image.open(io.BytesIO(raw)) as im:
            rgb = im.convert("RGB")
            w, h = rgb.size
            cw = w / cols
            ch = h / rows
            hdr = max(0, min(header_px, int(ch) - 2))
            for i in range(count):
                col = i % cols
                row = i // cols
                if row >= rows:
                    out.append(None)
                    continue
                x0 = int(round(col * cw))
                x1 = int(round((col + 1) * cw))
                y0 = int(round(row * ch)) + hdr
                y1 = int(round((row + 1) * ch))
                if x1 - x0 < 1 or y1 - y0 < 1:
                    out.append(None)
                    continue
                crop = rgb.crop((x0, y0, x1, y1)).resize((16, 16), Image.BILINEAR)
                out.append((np.asarray(crop, dtype=np.float32).reshape(-1) / 255.0).tolist())
    except Exception:  # noqa: BLE001
        return []
    return out


def _frame_change_score(cur: np.ndarray, prev: np.ndarray) -> float:
    """Sensitive change score between two 16x16 RGB fingerprints.

    mean alone hides small/localized motion. Weighting high percentiles
    (P95/P99/P99.6) makes a moving hand, a small popup or a local colour change
    register quickly, while camera/JPEG noise (~0.008-0.010 for the max over a
    5-frame segment) stays well below the trigger threshold. The weights sum to
    the same total factor as before, so uniform brightness shifts score the same.
    """
    diff = np.abs(np.asarray(cur, dtype=np.float32) - np.asarray(prev, dtype=np.float32))
    return float(
        diff.mean()
        + 0.4 * np.percentile(diff, 95)
        + 0.4 * np.percentile(diff, 99)
        + 0.2 * np.percentile(diff, 99.6)
    )


def _ambient_history_messages(session: Any) -> list[dict[str, Any]]:
    """History for ambient prompts with recent observation images restored.

    Session history stores ambient rounds as text placeholders; the exact
    multimodal content of the last N spoken ambient rounds is kept in
    ``session.ambient_rounds``. Reinsert it for the matching latest ambient
    history entries so the model can still see recent frames, while leaving
    older entries as text.
    """
    ctx: list[dict[str, Any]] = [dict(m) for m in session.context()]
    keep = max(0, min(8, int(config.AMBIENT_HISTORY_ROUNDS)))
    rounds = getattr(session, "ambient_rounds", None) or []
    if keep <= 0 or not rounds:
        return ctx
    recent = [
        r for r in rounds[-keep:]
        if isinstance(r, dict) and isinstance(r.get("content"), list) and r["content"]
    ]
    if not recent:
        return ctx
    indices = [
        i
        for i, m in enumerate(ctx)
        if m.get("role") == "user"
        and isinstance(m.get("content"), str)
        and m["content"].startswith("（系统自动观察")
    ]
    count = min(len(indices), len(recent))
    for idx, entry in zip(indices[-count:], recent[-count:]):
        ctx[idx] = {"role": "user", "content": entry["content"]}
    return ctx


def _build_ambient_messages(
    session: Session,
    image_urls: list[str],
    check_no: int,
    changed: bool,
    frame_diff: float,
    interval_ms: int = 500,
    realtime: bool = False,
    grid: dict[str, Any] | None = None,
    sources: list[str] | None = None,
    frame_count: int | None = None,
    ctrl_mode: str | None = None,
    stage_touch: str | None = None,
) -> list[dict[str, Any]]:
    mode = (ctrl_mode or config.AVATAR_CTRL_MODE).lower()
    tools_mode = mode == "tools"
    props_here = props.has_scene()
    now = time.time()
    since = (now - session.last_ambient_reply_at) if session.last_ambient_reply_at else None
    interval_s = max(0.1, min(3.0, interval_ms / 1000.0))
    cols = rows = 0
    if isinstance(grid, dict):
        try:
            cols = int(grid.get("cols") or 0)
            rows = int(grid.get("rows") or 0)
        except (TypeError, ValueError):
            cols = rows = 0
    src_list = [str(x) for x in (sources or []) if isinstance(x, str)]
    sheet_mode = bool(
        cols > 0
        and rows > 0
        and frame_count
        and frame_count > 0
        and src_list
        and len(src_list) == len(image_urls)
    )
    n = int(frame_count) if sheet_mode else len(image_urls)
    facts = [f"这是第 {check_no} 次自动观察。", time_context_line()]
    keep_rounds = max(0, min(8, int(config.AMBIENT_HISTORY_ROUNDS)))
    prev_rounds = min(len(getattr(session, "ambient_rounds", None) or []), keep_rounds)
    if prev_rounds > 0:
        facts.append(
            f"对话历史中附有你最近 {prev_rounds} 轮自动观察时看到的原始网格拼图（在前面的历史观察消息里）；"
            "请把它们当作之前的画面记忆，结合历史画面理解场景与动作的连续变化，并与当前这组最新画面比较："
            "不要把已经变化的旧画面当成现在，也不要重复描述旧画面；重点仍然是回应当前这一组最新画面。"
        )
    if sheet_mode:
        facts.append(
            f"这一组来自同一段连续采集画面（约 {n * interval_s:.1f} 秒的视频片段），共 {n} 帧，按时间顺序排列（先等间隔取样，再吸附到最近的明显画面变化，因此相邻两帧平均相隔约 {interval_s:.1f} 秒，个别间隔可能略有差异，具体时间以每格标题栏标注为准），最后一帧是当前画面。"
        )
        source_names = []
        for i, src in enumerate(src_list):
            if src == "camera":
                name = "摄像头（用户本人）"
            elif src == "screen":
                name = "屏幕分享（用户的屏幕内容）"
            elif src == "stage":
                if stage_touch in ("hands", "mouse"):
                    stage_note = "画面中的角色是你自己的 3D 形象，不是用户本人；虚拟手/触点是用户"
                    if props_here:
                        stage_note += "；舞台上的其他物体是道具"
                    name = f"你自己与虚拟手（{stage_note}）"
                elif props_here:
                    name = "你自己与道具（画面中的角色是你自己的 3D 形象，不是用户本人；舞台上摆放着道具）"
                else:
                    name = "你自己与虚拟手（画面中的角色是你自己的 3D 形象，不是用户本人；虚拟手/触点是用户）"
            else:
                name = src
            source_names.append(f"第 {i + 1} 张 = {name}")
        facts.append(
            f"系统把这段画面按时间顺序拼成了 {len(image_urls)} 张 {cols}×{rows} 的「网格拼图」：每格标题栏左端有醒目的 #编号（#1 到 #{n}，编号已直接画进图里），并标有来源与相对时间；按 #编号顺序（从左到右、从上到下）理解，第 #{n} 帧（最后一格）是当前画面，不足的格子留空。"
        )
        facts.append("拼图顺序：" + "；".join(source_names) + "。")
        facts.append(
            "请把每格当作连续视频里的一帧来理解整段动作与变化，不要逐格机械描述，也不要把不同来源的拼图当成同一时刻的左右拼接图。"
        )
        if any(s == "stage" for s in src_list):
            if stage_touch in ("hands", "mouse"):
                facts.append(
                    "这组画面包含「你自己与虚拟手」拼图：画面里的角色就是你自己（你的 3D 形象），不是用户本人；用户此刻正在通过摄像头虚拟手（或鼠标）触碰你。"
                    "请结合该拼图观察虚拟手/触点落在你身体的哪个部位、是否接触到你的身体，把它当作真实的触碰并像真的被碰到一样自然回应"
                    + ("（害羞、惊讶、开心、躲闪、娇嗔等，可调用 avatar_control 工具做出身体反应）" if tools_mode else "（害羞、惊讶、开心、躲闪、娇嗔等，可用 <ctrl> 做出身体反应）")
                    + (
                        "；舞台上摆放着道具，观察道具的状态变化，需要制作/修改/播放动画时可用 prop_control 工具（不能移动或复位道具）。"
                        if props_here
                        else ""
                    )
                    + "；不要把拼图里的角色当成用户或陌生人，具体接触情况以画面为准，不要编造画面里没有出现的接触。"
                )
            elif props_here:
                facts.append(
                    "这组画面包含「你自己与道具」拼图：画面里的角色就是你自己（你的 3D 形象），不是用户本人；那是你所在的 3D 舞台，"
                    "舞台上摆放着用户添加的道具（名称、描述与当前坐标/动画见系统提示中的道具列表）。"
                    "请把每格当作连续视频的帧，观察道具的位置、姿态、大小变化与你的动作，结合实际画面自然回应；"
                    + (
                        "需要制作、修改、播放/停止道具动画时调用 prop_control 工具（道具的位置、方向、大小和复位只能由用户手动调整，不能通过工具修改）。"
                        if tools_mode
                        else ""
                    )
                    + "不要编造画面里没有出现的道具或动作。"
                )
            else:
                facts.append(
                    "这组画面包含「你自己与虚拟手」拼图：画面里的角色就是你自己（你的 3D 形象），不是用户本人；用户此刻正在通过摄像头虚拟手（或鼠标）触碰你。"
                    "请结合该拼图观察虚拟手/触点落在你身体的哪个部位、是否接触到你的身体，把它当作真实的触碰并像真的被碰到一样自然回应"
                    + ("（害羞、惊讶、开心、躲闪、娇嗔等，可调用 avatar_control 工具做出身体反应）" if tools_mode else "（害羞、惊讶、开心、躲闪、娇嗔等，可用 <ctrl> 做出身体反应）")
                    + "；不要把拼图里的角色当成用户或陌生人，具体接触情况以画面为准，不要编造画面里没有出现的接触。"
                )
    else:
        facts.append(
            f"这一组来自同一段连续采集画面（约 {n * interval_s:.1f} 秒的视频片段），共 {n} 张，按时间顺序近似等间隔排列：每张相隔约 {interval_s:.1f} 秒，最后一张是当前画面。"
        )
    if interval_s > 0.75:
        if sheet_mode:
            facts.append(
                "这一组覆盖了上一次观察/回应之后积攒下来的较长一段时间（相邻帧间隔比平时长），请把它们当作这段时间里按顺序发生的变化来理解，最后一格才是当前画面。"
            )
        else:
            facts.append(
                "这一组覆盖了上一次观察/回应之后积攒下来的较长一段时间（相邻两张间隔比平时长），请把它们当作这段时间里按顺序发生的变化来理解，最后一张才是当前画面。"
            )
    if realtime:
        facts.append("现在是实时模式：即使画面和之前一样没有变化，也必须开口回应（绝对不能保持安静）。")
    if changed:
        facts.append(
            "和上一次查看时相比，这组画面里出现了比较明显的变化（动作、位置、物品或环境发生了变化）。"
        )
    else:
        gap = int(max(0, now - session.ambient_last_eval_at)) if session.ambient_last_eval_at else 0
        facts.append(f"这组画面和上一次查看时几乎一样，没有明显变化（已经安静观察了约 {gap} 秒）。")
    if since is not None:
        facts.append(
            f"你上一次在自动观察中主动开口是在约 {int(since)} 秒前，当时说的是：“{session.last_ambient_text}”。"
        )
    else:
        facts.append("你还没有在自动观察中主动开口过。")
    if session.ambient_silent_streak and not realtime:
        facts.append(f"你最近已经连续保持安静 {session.ambient_silent_streak} 次。")
    if since is not None and since < max(12.0, config.AMBIENT_COOLDOWN_SECONDS):
        if realtime:
            facts.append(
                "注意：你刚刚才在实时观察中说过话。请换一个角度或延续刚才的话题，避免重复，但实时模式仍必须开口回应。"
            )
        else:
            if tools_mode:
                facts.append(
                    '注意：你刚刚才在自动观察中说过话。除非画面出现明显的新变化，否则这一轮请保持安静：只调用 avatar_control 并传入 {"silent": true}，不要写台词。'
                )
            else:
                facts.append(
                    "注意：你刚刚才在自动观察中说过话。除非画面出现明显的新变化，否则这一轮请保持安静，只输出 <silent/>。"
                )
    had_cloth_events = bool(session.cloth_events)
    cloth_note = session.take_cloth_context()
    if cloth_note:
        facts.append(cloth_note)
        if had_cloth_events:
            facts.append(
                "注意：刚才发生了衣物被撕碎的新事件，这是值得回应的新变化；请优先考虑主动开口对此作出反应，不要忽略。"
            )
    if realtime:
        if tools_mode:
            closing = "请结合这组连续画面和上下文，先调用 avatar_control 工具设置表情/姿态，等工具返回后开口说一两句（实时模式：必须回复，不能保持安静）。"
        else:
            closing = "请结合这组连续画面和上下文，直接按格式开口说一两句（实时模式：必须回复，不要输出 <silent/>）。"
        rules = _ambient_rules(True, tools_mode)
    else:
        if tools_mode:
            closing = '请结合这组连续画面和上下文自己决定：要开口时先调用 avatar_control 工具设置表情/姿态，等工具返回后说一两句；要安静时只调用 avatar_control 并传入 {"silent": true}。'
        else:
            closing = "请结合这组连续画面和上下文自己决定：按格式主动说一两句，或只输出 <silent/>。"
        rules = _ambient_rules(False, tools_mode)
    user_text = "（自动观察 · 非用户发言）\n" + "\n".join(facts) + "\n\n" + closing
    content: list[dict[str, Any]] = [{"type": "text", "text": user_text}]
    for url in image_urls:
        content.append({"type": "image_url", "image_url": {"url": url}})
    messages: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": build_system_prompt(session.character, ctrl_mode=mode)
            + memory.summary_prompt_block(session.summary)
            + props.prompt_block(mode)
            + "\n\n"
            + rules,
        },
        *_ambient_history_messages(session),
        {"role": "user", "content": content},
    ]
    return messages


async def _collect_ambient_response(
    msgs: list[dict[str, Any]],
    *,
    max_tokens: int,
    reasoning_effort: str,
    thinking_budget: int | None,
    cancel_event: asyncio.Event,
    tools_mode: bool,
    on_prop: Callable[[dict[str, Any] | None, dict[str, Any]], Awaitable[None]] | None = None,
) -> tuple[str, str, dict[str, Any] | None, bool, dict[str, Any] | None]:
    """Collect an ambient decision.

    Returns ``(raw_text, reasoning_text, tool_controls, silent_tool, motion)``.
    In tools mode the model calls `avatar_control` (with ``silent: true`` to
    stay quiet); when it decides to speak, a follow-up request with
    ``tool_choice="none"`` asks for the actual line. Prop tool calls are
    applied immediately and reported through ``on_prop``.
    """
    kwargs: dict[str, Any] = dict(
        max_tokens=max_tokens,
        temperature=config.LLM_TEMPERATURE,
        top_p=config.LLM_TOP_P,
        top_k=config.LLM_TOP_K,
        presence_penalty=config.LLM_PRESENCE_PENALTY,
        reasoning_effort=reasoning_effort,
        thinking_budget=thinking_budget,
    )
    parts: list[str] = []
    reasons: list[str] = []
    if not tools_mode:
        stream = llm.stream_events(msgs, **kwargs)
        try:
            async for kind, delta in stream:
                if cancel_event.is_set():
                    raise asyncio.CancelledError()
                if kind == "reasoning":
                    reasons.append(delta)
                elif kind == "content":
                    parts.append(delta)
        finally:
            with suppress(Exception):
                await stream.aclose()
        if cancel_event.is_set():
            raise asyncio.CancelledError()
        return "".join(parts), "".join(reasons).strip(), None, False, None

    tool = avatar_control_tool(allow_silent=True)
    has_props_scene = props.has_scene()
    tools: list[dict[str, Any]] = [tool, stop_motion_tool()]
    if has_props_scene:
        tools.append(props.prop_control_tool())
    calls: list[dict[str, Any]] = []
    prop_results: dict[int, dict[str, Any]] = {}
    stream = llm.stream_events(msgs, **kwargs, tools=tools, tool_choice="auto")
    try:
        async for kind, delta in stream:
            if cancel_event.is_set():
                raise asyncio.CancelledError()
            if kind == "reasoning":
                reasons.append(delta)
            elif kind == "tool_call":
                if isinstance(delta, dict):
                    calls.append(delta)
                    name = str(delta.get("name") or "")
                    if name == props.PROP_TOOL_NAME:
                        command, result, state = props.apply_tool_call(delta.get("arguments"))
                        prop_results[len(calls) - 1] = result
                        if on_prop is not None:
                            await on_prop(command, state)
            elif kind == "content":
                parts.append(delta)
    finally:
        with suppress(Exception):
            await stream.aclose()
    if cancel_event.is_set():
        raise asyncio.CancelledError()

    merged: dict[str, Any] = {}
    silent_tool = False
    motion: dict[str, Any] | None = None

    def absorb_avatar_calls(round_calls: list[dict[str, Any]]) -> None:
        nonlocal merged, silent_tool, motion
        for call in round_calls:
            if str(call.get("name") or "") == props.PROP_TOOL_NAME:
                continue
            raw_args = call.get("arguments") or ""
            call_silent, ctrl = parse_avatar_tool_call(raw_args)
            if call_silent:
                silent_tool = True
            if ctrl:
                merged = merge_controls(merged, ctrl)
            call_motion = parse_avatar_motion_call(raw_args)
            if not call_motion and str(call.get("name") or "") == STOP_MOTION_TOOL_NAME:
                call_motion = stop_motion_payload()
            if call_motion:
                motion = call_motion

    def build_exchange(
        round_calls: list[dict[str, Any]],
        results: dict[int, dict[str, Any]],
        round_idx: int,
    ) -> list[dict[str, Any]]:
        assistant_calls: list[dict[str, Any]] = []
        tool_msgs: list[dict[str, Any]] = []
        for i, call in enumerate(round_calls):
            cid = str(call.get("id") or f"call_{round_idx}_{i}")
            name = str(call.get("name") or AVATAR_TOOL_NAME)
            args = str(call.get("arguments") or "{}")
            assistant_calls.append(
                {"id": cid, "type": "function", "function": {"name": name, "arguments": args}}
            )
            if name == props.PROP_TOOL_NAME:
                content = json.dumps(results.get(i, {"ok": True}), ensure_ascii=False)
            else:
                content = '{"ok":true}'
            tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": name, "content": content})
        return [
            {"role": "assistant", "content": "", "tool_calls": assistant_calls},
            *tool_msgs,
        ]

    absorb_avatar_calls(calls)
    if silent_tool:
        return "".join(parts), "".join(reasons).strip(), None, True, None

    phase_text = "".join(parts)
    if not calls or phase_text.strip():
        return phase_text, "".join(reasons).strip(), (merged or None), False, motion

    used_prop_in_round = any(
        str(c.get("name") or "") == props.PROP_TOOL_NAME for c in calls
    )
    if not (has_props_scene and used_prop_in_round):
        follow_msgs = [*msgs, *build_exchange(calls, prop_results, 0)]
        follow = llm.stream_events(follow_msgs, **kwargs, tools=tools, tool_choice="none")
        try:
            async for kind, delta in follow:
                if cancel_event.is_set():
                    raise asyncio.CancelledError()
                if kind == "reasoning":
                    reasons.append(delta)
                elif kind == "tool_call":
                    if isinstance(delta, dict) and str(delta.get("name") or "") == props.PROP_TOOL_NAME:
                        command, result, state = props.apply_tool_call(delta.get("arguments"))
                        if on_prop is not None:
                            await on_prop(command, state)
                elif kind == "content":
                    parts.append(delta)
        finally:
            with suppress(Exception):
                await follow.aclose()
        if cancel_event.is_set():
            raise asyncio.CancelledError()
        return "".join(parts), "".join(reasons).strip(), (merged or None), False, motion

    # Props on stage: allow the model to chain prop_control calls before it
    # writes/speaks the ambient line.
    convo = [*msgs]
    pending_calls = calls
    pending_results = prop_results
    for round_idx in range(5):
        convo = [*convo, *build_exchange(pending_calls, pending_results, round_idx)]
        follow = llm.stream_events(convo, **kwargs, tools=tools, tool_choice="auto")
        next_calls: list[dict[str, Any]] = []
        next_results: dict[int, dict[str, Any]] = {}
        round_parts_start = len(parts)
        try:
            async for kind, delta in follow:
                if cancel_event.is_set():
                    raise asyncio.CancelledError()
                if kind == "reasoning":
                    reasons.append(delta)
                elif kind == "tool_call":
                    if isinstance(delta, dict):
                        next_calls.append(delta)
                        name = str(delta.get("name") or "")
                        if name == props.PROP_TOOL_NAME:
                            command, result, state = props.apply_tool_call(delta.get("arguments"))
                            next_results[len(next_calls) - 1] = result
                            if on_prop is not None:
                                await on_prop(command, state)
                elif kind == "content":
                    parts.append(delta)
        finally:
            with suppress(Exception):
                await follow.aclose()
        if cancel_event.is_set():
            raise asyncio.CancelledError()
        absorb_avatar_calls(next_calls)
        if silent_tool:
            return "".join(parts), "".join(reasons).strip(), None, True, None
        if "".join(parts[round_parts_start:]).strip() or not next_calls:
            return "".join(parts), "".join(reasons).strip(), (merged or None), False, motion
        pending_calls = next_calls
        pending_results = next_results
    # Max tool rounds reached: ask once more with tools disabled.
    convo = [*convo, *build_exchange(pending_calls, pending_results, 5)]
    follow = llm.stream_events(convo, **kwargs, tools=tools, tool_choice="none")
    try:
        async for kind, delta in follow:
            if cancel_event.is_set():
                raise asyncio.CancelledError()
            if kind == "reasoning":
                reasons.append(delta)
            elif kind == "content":
                parts.append(delta)
    finally:
        with suppress(Exception):
            await follow.aclose()
    if cancel_event.is_set():
        raise asyncio.CancelledError()
    return "".join(parts), "".join(reasons).strip(), (merged or None), False, motion


def _parse_ambient_output(raw: str) -> tuple[bool, str, dict[str, Any]]:
    """Return (is_silent, display_text, controls) for an ambient decision."""
    if SILENT_JSON_RE.match(raw or ""):
        return True, "", {}
    had_silent = bool(SILENT_MARKER_RE.search(raw or ""))
    cleaned = SILENT_MARKER_RE.sub("", raw or "")
    parser = CtrlStreamParser()
    text, ctrls = parser.feed(cleaned)
    tail, tail_ctrls = parser.flush()
    text += tail
    ctrls += tail_ctrls
    merged: dict[str, Any] = {}
    for ctrl in ctrls:
        merged = merge_controls(merged, ctrl)
    display = sanitize_display_text(text)
    probe = display.strip(" \t\r\n。.!！~～…\"'“”「」()（）")
    if not probe or probe.lower() in ("silent", "none", "静默", "保持安静", "无"):
        return True, "", {}
    if had_silent and len(cleaned.strip()) < 8:
        return True, "", {}
    return False, display, merged


async def _run_ambient(
    send: Any,
    session: Session,
    msg: dict[str, Any],
    cancel_event: asyncio.Event,
    turn_id: int,
    ambient_seq: Any,
) -> None:
    t0 = time.perf_counter()
    tools_mode = config.AVATAR_CTRL_MODE == "tools"
    realtime = bool(msg["realtime"]) if "realtime" in msg else session.realtime
    grid_meta = msg.get("grid") if isinstance(msg.get("grid"), dict) else None
    raw_sources = msg.get("sources") if isinstance(msg.get("sources"), list) else []
    sources = [str(x) for x in raw_sources if isinstance(x, str)]
    try:
        frame_count = int(msg.get("count") or 0)
    except (TypeError, ValueError):
        frame_count = 0
    if frame_count > config.AMBIENT_MAX_FRAMES:
        frame_count = config.AMBIENT_MAX_FRAMES
    raw_list: list[str] = []
    if isinstance(msg.get("images"), list):
        raw_list = [x for x in msg["images"] if isinstance(x, str) and x.strip()]
    elif isinstance(msg.get("image"), str) and msg["image"].strip():
        raw_list = [msg["image"]]
    raw_list = raw_list[: max(1, config.AMBIENT_MAX_FRAMES)]
    if not raw_list:
        await send({"type": "ambient_skip", "ambient_seq": ambient_seq, "reason": "no_image"})
        return
    image_urls: list[str] = []
    for raw in raw_list:
        try:
            image_url, _meta = normalize_image_data_url(raw)
        except ImageError:
            continue
        image_urls.append(image_url)
    if not image_urls:
        await send(
            {
                "type": "ambient_skip",
                "ambient_seq": ambient_seq,
                "reason": "bad_image",
            }
        )
        return

    # Optional hard cooldown (default off). When set, she only considers
    # speaking again after a quiet gap, saving inference on busy scenes.
    now = time.time()
    if (
        not realtime
        and config.AMBIENT_COOLDOWN_SECONDS > 0
        and session.last_ambient_reply_at
        and now - session.last_ambient_reply_at < config.AMBIENT_COOLDOWN_SECONDS
    ):
        remaining = round(config.AMBIENT_COOLDOWN_SECONDS - (now - session.last_ambient_reply_at), 1)
        await send(
            {
                "type": "ambient_skip",
                "ambient_seq": ambient_seq,
                "reason": "cooldown",
                "turn_id": turn_id,
                "next_in": remaining,
            }
        )
        return

    now = time.time()
    # Perceptual change gate across the whole batch: unchanged frames cost no
    # LLM inference (only a periodic heartbeat lets her reconsider).
    cols = rows = header_px = 0
    if grid_meta:
        try:
            cols = int(grid_meta.get("cols") or 0)
            rows = int(grid_meta.get("rows") or 0)
            header_px = max(0, int(grid_meta.get("header_px") or 0))
        except (TypeError, ValueError):
            cols = rows = header_px = 0
    sheet_mode = bool(
        cols > 0
        and rows > 0
        and frame_count > 0
        and sources
        and len(sources) == len(image_urls)
    )
    changed = True
    frame_diff = 1.0
    if sheet_mode:
        fps_map: dict[str, list[list[float] | None]] = {}
        for image_url, src in zip(image_urls, sources):
            fps_map[src] = _sheet_frame_fingerprints(
                image_url, cols, rows, header_px, frame_count
            )
        if any(isinstance(v, list) and any(x is not None for x in v) for v in fps_map.values()):
            prev_map = session.ambient_fp if isinstance(session.ambient_fp, dict) else None
            if prev_map:
                diffs: list[float] = []
                for src, flist in fps_map.items():
                    prev_fp = prev_map.get(src)
                    if not isinstance(prev_fp, list):
                        diffs.append(1.0)
                        continue
                    prev = np.asarray(prev_fp, dtype=np.float32)
                    for fp in flist:
                        if fp is None:
                            continue
                        cur = np.asarray(fp, dtype=np.float32)
                        if cur.shape == prev.shape:
                            diffs.append(_frame_change_score(cur, prev))
                if diffs:
                    frame_diff = max(diffs)
                    changed = frame_diff >= config.AMBIENT_CHANGE_THRESHOLD
                    if (
                        not realtime
                        and not changed
                        and (now - session.ambient_last_eval_at)
                        < config.AMBIENT_HEARTBEAT_SECONDS
                    ):
                        await send(
                            {
                                "type": "ambient_skip",
                                "ambient_seq": ambient_seq,
                                "reason": "unchanged",
                                "diff": round(frame_diff, 4),
                                "frames": frame_count,
                                "turn_id": turn_id,
                            }
                        )
                        return
            new_map: dict[str, list[float]] = {}
            for src, flist in fps_map.items():
                valid_list = [fp for fp in flist if fp is not None]
                if valid_list:
                    new_map[src] = valid_list[-1]
            if new_map:
                session.ambient_fp = new_map
                session.ambient_last_eval_at = now
    else:
        fps = [_frame_fingerprint(u) for u in image_urls]
        valid_fps = [fp for fp in fps if fp is not None]
        if valid_fps and session.ambient_fp is not None and not isinstance(session.ambient_fp, dict):
            prev = np.asarray(session.ambient_fp, dtype=np.float32)
            diffs = []
            for fp in valid_fps:
                cur = np.asarray(fp, dtype=np.float32)
                if prev.shape == cur.shape:
                    diffs.append(_frame_change_score(cur, prev))
            if diffs:
                frame_diff = max(diffs)
                changed = frame_diff >= config.AMBIENT_CHANGE_THRESHOLD
                if (
                    not realtime
                    and not changed
                    and (now - session.ambient_last_eval_at)
                    < config.AMBIENT_HEARTBEAT_SECONDS
                ):
                    await send(
                        {
                            "type": "ambient_skip",
                            "ambient_seq": ambient_seq,
                            "reason": "unchanged",
                            "diff": round(frame_diff, 4),
                            "frames": len(image_urls),
                            "turn_id": turn_id,
                        }
                    )
                    return
        if valid_fps:
            # Remember the newest frame we evaluated; future batches compare to it.
            session.ambient_fp = valid_fps[-1]
            session.ambient_last_eval_at = now

    check_no = session.ambient_checks + 1
    session.ambient_checks = check_no
    try:
        interval_ms = int(msg.get("interval_ms") or 500)
    except (TypeError, ValueError):
        interval_ms = 500
    stage_touch = msg.get("stage_touch") if msg.get("stage_touch") in ("hands", "mouse") else None

    async def emit_prop(command: dict[str, Any] | None, state: dict[str, Any]) -> None:
        await send(
            {
                "type": "prop",
                "command": command,
                "state": state,
                "ambient": True,
                "turn_id": turn_id,
            }
        )

    if await memory.maybe_compact(session, llm):
        session.save_memory()
        await send({"type": "session", "session": session.public()})
    messages = _build_ambient_messages(
        session,
        image_urls,
        check_no,
        changed,
        frame_diff,
        interval_ms,
        realtime=realtime,
        grid=grid_meta if sheet_mode else None,
        sources=sources if sheet_mode else None,
        frame_count=frame_count if sheet_mode else None,
        ctrl_mode=config.AVATAR_CTRL_MODE,
        stage_touch=stage_touch,
    )
    current_content = messages[-1].get("content")
    reasoning_effort = config.LLM_THINKING_EFFORT if session.thinking else "none"

    async def collect(
        msgs: list[dict[str, Any]]
    ) -> tuple[str, str, dict[str, Any] | None, bool, dict[str, Any] | None]:
        return await _collect_ambient_response(
            msgs,
            max_tokens=config.AMBIENT_MAX_TOKENS,
            reasoning_effort=reasoning_effort,
            thinking_budget=config.AMBIENT_THINKING_BUDGET if session.thinking else None,
            cancel_event=cancel_event,
            tools_mode=tools_mode,
            on_prop=emit_prop,
        )

    def interpret(
        res: tuple[str, str, dict[str, Any] | None, bool, dict[str, Any] | None]
    ) -> tuple[bool, str, dict[str, Any], dict[str, Any] | None]:
        raw_text, _reason, tool_ctrl, silent_tool, tool_motion = res
        if tools_mode:
            if silent_tool:
                return True, "", {}, None
            is_sil, txt, text_ctrl = _parse_ambient_output(raw_text)
            return is_sil, txt, merge_controls(text_ctrl, tool_ctrl), tool_motion
        is_sil, txt, ctrl = _parse_ambient_output(raw_text)
        return is_sil, txt, ctrl, None

    res = await collect(messages)
    raw, reasoning_text, _tc, silent_tool, _motion = res
    is_silent, text, controls, motion = interpret(res)
    if not (tools_mode and silent_tool) and (looks_like_dirty_output(raw) or (text and looks_like_dirty_output(text))):
        # Leaked reasoning draft / tool markup (e.g. English planning + <tool_call>):
        # ask once more with an explicit reminder before showing or speaking anything.
        log.warning("ambient output looked dirty (leaked reasoning/tool markup); retrying once")
        if tools_mode:
            dirty_reminder = (
                "（系统提醒）上一次输出不合格：把思考草稿、观察/画面分析（如 `观察画面：虚拟手从 #1 到 #5…`）、"
                "英文分析或工具名/参数/JSON 漏进了正文。请重新处理这次自动观察：若决定开口，先调用 avatar_control 工具设置表情/姿态，"
                "等工具返回后只写 1~2 句自然口语化的中文台词，不超过 45 字（正文不要出现观察记录、帧编号、思考过程、工具名或 JSON）；"
                '若决定保持安静，只调用 avatar_control 并传入 {"silent": true}，不要写任何文字。'
            )
        else:
            dirty_reminder = (
                "（系统提醒）上一次输出不合格：把思考草稿、观察/画面分析（如 `观察画面：虚拟手从 #1 到 #5…`）、"
                "英文分析或 <tool_call> 等标记漏进了正文。"
                "请重新只输出给对方看的正文：以 <ctrl>{...}</ctrl> 开头，紧跟 1~2 句自然口语化的中文台词，"
                "不超过 45 字；正文里不要出现观察记录、帧编号、思考过程、字数规划，也不要输出 <tool_call>/<think> 等任何标记。"
            )
        dirty_retry_messages: list[dict[str, Any]] = [
            *messages,
            {"role": "assistant", "content": raw.strip()[:600]},
            {"role": "user", "content": dirty_reminder},
        ]
        res2 = await collect(dirty_retry_messages)
        raw, reasoning2, _tc, silent_tool, _motion = res2
        if reasoning2:
            reasoning_text = (reasoning_text + "\n" + reasoning2).strip() if reasoning_text else reasoning2
        is_silent, text, controls, motion = interpret(res2)
        if not (tools_mode and silent_tool) and (looks_like_dirty_output(raw) or (text and looks_like_dirty_output(text))):
            salv = salvage_clean_answer(raw)
            log.warning("ambient output still dirty after retry; %s", "salvaged answer" if salv else "skipping")
            if salv:
                is_silent, text, controls, motion = False, salv, {}, None
            elif realtime:
                is_silent, text, controls, motion = False, REALTIME_FALLBACK_LINES[(check_no - 1) % len(REALTIME_FALLBACK_LINES)], {}, None
            else:
                is_silent, text, controls, motion = True, "", {}, None
    if realtime and (is_silent or not text):
        # Realtime mode forbids silence: remind the model once and ask again.
        if tools_mode:
            realtime_reminder = (
                "（实时模式 · 系统提醒）这一段必须开口回复：请先调用 avatar_control 工具设置表情和姿态（不要传入 silent: true），"
                "等工具返回后直接写 1~2 句自然口语化的中文台词，不要保持安静。"
            )
        else:
            realtime_reminder = "（实时模式 · 系统提醒）这一段必须开口回复：请直接输出 <ctrl>{...}</ctrl> 和 1~2 句自然口语化的台词，不要输出 <silent/>，也不要保持安静。"
        retry_messages: list[dict[str, Any]] = [
            *messages,
            {"role": "assistant", "content": raw.strip()[:400] or ("(silent)" if tools_mode else "<silent/>")},
            {"role": "user", "content": realtime_reminder},
        ]
        res2 = await collect(retry_messages)
        raw2, reasoning2, _tc2, _silent2, _motion2 = res2
        if reasoning2:
            reasoning_text = (reasoning_text + "\n" + reasoning2).strip() if reasoning_text else reasoning2
        is_silent, text, controls, motion = interpret(res2)
        if is_silent or not text:
            # Extreme edge case: still guarantee a reply instead of dropping the segment.
            log.warning("realtime ambient: model stayed silent after retry; using fallback line")
            is_silent = False
            text = REALTIME_FALLBACK_LINES[(check_no - 1) % len(REALTIME_FALLBACK_LINES)]
            controls = {}
            motion = None
    decision_ms = round((time.perf_counter() - t0) * 1000, 1)
    if is_silent or not text:
        session.ambient_silent_streak += 1
        await send(
            {
                "type": "ambient_skip",
                "ambient_seq": ambient_seq,
                "reason": "silent",
                "turn_id": turn_id,
                "elapsed_ms": decision_ms,
            }
        )
        return

    # She chose to speak: deliver it through the normal avatar / audio channel.
    session.ambient_silent_streak = 0
    session.last_ambient_reply_at = time.time()
    session.last_ambient_text = text[:120]
    if not controls:
        controls = {"emotion": "relaxed", "gesture": "relaxed"}

    await send(
        {
            "type": "status",
            "phase": "thinking",
            "ambient": True,
            "ambient_seq": ambient_seq,
            "turn_id": turn_id,
            "ambient_check": check_no,
        }
    )
    await send(
        {
            "type": "avatar",
            "controls": controls,
            "merged": controls,
            "seq": 1,
            "ambient": True,
            "turn_id": turn_id,
        }
    )
    if motion:
        await send({"type": "motion", "motion": motion, "ambient": True, "turn_id": turn_id})
    await send({"type": "delta", "text": text, "ambient": True, "turn_id": turn_id})

    voice = session.voice if is_valid_voice(session.voice) else config.TTS_DEFAULT_VOICE
    tts_first_ms: float | None = None
    audio_chunks = 0
    if session.tts_enabled:
        # Ambient replies are short: synthesize the whole line in one pass
        # (within the normal chunk limit) so the voice, timbre and speaking
        # pace stay consistent across the reply; only longer replies fall back
        # to sentence-clause chunking.
        cleaned_whole = clean_for_speech(text)
        if cleaned_whole and len(cleaned_whole) <= config.TTS_MAX_CHARS_PER_CHUNK:
            chunks = [text]
        else:
            chunks, remainder = split_for_tts(text, max_chars=config.TTS_MAX_CHARS_PER_CHUNK)
            if remainder.strip():
                chunks.append(remainder)
        instruct = tts_instruct(session.style, controls.get("emotion"))
        for raw_chunk in chunks:
            speech_text = clean_for_speech(raw_chunk)
            if not speech_text:
                continue
            if cancel_event.is_set():
                raise asyncio.CancelledError()
            try:
                result = await _synthesize_speech(speech_text, voice, instruct)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                await send({"type": "tts_error", "message": str(e), "turn_id": turn_id})
                break
            if cancel_event.is_set():
                raise asyncio.CancelledError()
            now_ms = round((time.perf_counter() - t0) * 1000, 1)
            if tts_first_ms is None:
                tts_first_ms = now_ms
                await send(
                    {
                        "type": "status",
                        "phase": "speaking",
                        "tts_first_ms": tts_first_ms,
                        "ambient": True,
                        "turn_id": turn_id,
                    }
                )
            audio_chunks += 1
            await send(
                {
                    "type": "audio",
                    "seq": audio_chunks,
                    "mime": "audio/wav",
                    "data": base64.b64encode(result["wav"]).decode("ascii"),
                    "text": speech_text,
                    "voice": voice,
                    "duration": result["duration"],
                    "elapsed_ms": result["elapsed_ms"],
                    "ambient": True,
                    "turn_id": turn_id,
                }
            )

    if cancel_event.is_set():
        raise asyncio.CancelledError()

    session.history.append({"role": "user", "content": AMBIENT_STORE_USER})
    session.history.append({"role": "assistant", "content": text})
    session.trim()
    keep_rounds = max(0, min(8, int(config.AMBIENT_HISTORY_ROUNDS)))
    if keep_rounds > 0 and isinstance(current_content, list) and current_content:
        recent_rounds = list(getattr(session, "ambient_rounds", None) or [])
        recent_rounds.append({"content": current_content, "text": text, "at": time.time()})
        session.ambient_rounds = recent_rounds[-keep_rounds:]
    elif keep_rounds <= 0:
        session.ambient_rounds = []
    session.last_active = time.time()
    session.save_memory()

    llm_ms = round((time.perf_counter() - t0) * 1000, 1)
    metrics = {
        "ttft_ms": llm_ms,
        "llm_ms": llm_ms,
        "tts_first_ms": tts_first_ms,
        "audio_chunks": audio_chunks,
        "chars": len(text),
        "chars_per_s": round(len(text) / max(llm_ms / 1000.0, 0.001), 1),
        "has_image": True,
        "ambient": True,
        "decision_ms": decision_ms,
        "reasoning_chars": len(reasoning_text),
    }
    await send(
        {
            "type": "done",
            "turn_id": turn_id,
            "ambient": True,
            "message": {
                "id": f"a-{uuid.uuid4().hex[:10]}",
                "role": "assistant",
                "text": text,
                "controls": controls,
                "ambient": True,
                "reasoning": reasoning_text,
                "created_at": _now_iso(),
            },
            "metrics": metrics,
        }
    )
    await send({"type": "session", "session": session.public()})
    await send({"type": "status", "phase": "idle", "ambient": True, "turn_id": turn_id})


async def _run_ambient_safe(
    send: Any,
    session: Session,
    msg: dict[str, Any],
    cancel_event: asyncio.Event,
    turn_id: int,
    ambient_seq: Any,
) -> None:
    try:
        await _run_ambient(send, session, msg, cancel_event, turn_id, ambient_seq)
    except asyncio.CancelledError:
        cancel_event.set()
        raise
    except Exception as e:  # noqa: BLE001
        if cancel_event.is_set():
            return
        log.debug("ambient check %s failed: %s", turn_id, e)
        await send(
            {
                "type": "ambient_skip",
                "ambient_seq": ambient_seq,
                "reason": "error",
                "detail": str(e)[:160],
            }
        )


async def _run_turn_safe(
    send: Any,
    session: Session,
    msg: dict[str, Any],
    cancel_event: asyncio.Event,
    turn_id: int,
) -> None:
    try:
        await _run_turn(send, session, msg, cancel_event, turn_id)
    except asyncio.CancelledError:
        cancel_event.set()
        raise
    except Exception as e:  # noqa: BLE001
        if cancel_event.is_set():
            return
        log.warning("turn %s failed: %s", turn_id, e)
        message = str(e) if isinstance(e, (LLMError, ValueError, TTSError)) else f"服务内部错误: {e}"
        await send({"type": "error", "message": message, "turn_id": turn_id})
        await send({"type": "status", "phase": "idle", "turn_id": turn_id})


@app.websocket("/api/ws/{session_id}")
async def ws_chat(ws: WebSocket, session_id: str) -> None:
    session = sessions.get_or_create(session_id)
    await ws.accept()
    sessions.mark_active(session_id, True)
    send_lock = asyncio.Lock()
    state = {"closed": False}

    async def send(obj: dict[str, Any]) -> None:
        if state["closed"]:
            return
        try:
            async with send_lock:
                await ws.send_json(obj)
        except Exception:  # noqa: BLE001
            state["closed"] = True

    await send({"type": "hello", "session": session.public(), "version": VERSION})
    active: asyncio.Task[None] | None = None
    active_kind: str | None = None
    cancel_event = asyncio.Event()

    async def cancel_active() -> tuple[bool, str | None]:
        nonlocal active, active_kind
        kind = active_kind
        if active and not active.done():
            cancel_event.set()
            active.cancel()
            await asyncio.gather(active, return_exceptions=True)
            active = None
            active_kind = None
            return True, kind
        active = None
        active_kind = None
        return False, kind

    try:
        while True:
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                await send({"type": "error", "message": "消息格式无效"})
                continue
            if not isinstance(msg, dict):
                continue
            mtype = msg.get("type")
            if mtype in ("chat", "look", "greet"):
                await cancel_active()
                session.turn_id += 1
                cancel_event = asyncio.Event()
                active_kind = "turn"
                active = asyncio.create_task(
                    _run_turn_safe(send, session, msg, cancel_event, session.turn_id)
                )
            elif mtype == "ambient":
                aseq = msg.get("seq")
                batch = msg.get("images")
                has_images = bool(msg.get("image")) or (
                    isinstance(batch, list)
                    and any(isinstance(x, str) and x.strip() for x in batch)
                )
                if not has_images:
                    await send({"type": "ambient_skip", "ambient_seq": aseq, "reason": "no_image"})
                elif active and not active.done():
                    # A previous ambient task may have just sent `done` +
                    # `status idle` and still be returning; wait briefly so the
                    # client's overlapped follow-up request is not dropped as busy.
                    if active_kind == "ambient":
                        with suppress(Exception):
                            await asyncio.wait_for(asyncio.shield(active), timeout=0.2)
                    if active and not active.done():
                        # Strictly serial: never run an ambient check on top of another turn.
                        await send({"type": "ambient_skip", "ambient_seq": aseq, "reason": "busy"})
                    else:
                        session.turn_id += 1
                        cancel_event = asyncio.Event()
                        active_kind = "ambient"
                        active = asyncio.create_task(
                            _run_ambient_safe(send, session, msg, cancel_event, session.turn_id, aseq)
                        )
                else:
                    session.turn_id += 1
                    cancel_event = asyncio.Event()
                    active_kind = "ambient"
                    active = asyncio.create_task(
                        _run_ambient_safe(send, session, msg, cancel_event, session.turn_id, aseq)
                    )
            elif mtype == "cancel_ambient":
                if active and not active.done() and active_kind == "ambient":
                    await cancel_active()
                    await send(
                        {
                            "type": "ambient_skip",
                            "ambient_seq": msg.get("ambient_seq"),
                            "reason": "cancelled",
                        }
                    )
            elif mtype == "interrupt":
                was_active, _kind = await cancel_active()
                await send({"type": "interrupted", "was_active": was_active})
                if was_active:
                    await send({"type": "status", "phase": "idle"})
            elif mtype == "update":
                patch = {
                    k: msg[k]
                    for k in (
                        "character",
                        "voice",
                        "style",
                        "tts_enabled",
                        "vision",
                        "thinking",
                        "realtime",
                        "asr_language",
                    )
                    if k in msg
                }
                updated = sessions.update(session.id, patch)
                if updated:
                    if voice_clones.is_clone(updated.voice):
                        _preload_clone_model()
                    await send({"type": "session", "session": updated.public()})
            elif mtype == "cloth_reset":
                session.reset_cloth(msg.get("parts"))
            elif mtype == "cloth_torn":
                session.record_cloth_torn(msg.get("events"))
            elif mtype == "ping":
                await send({"type": "pong", "t": time.time()})
            else:
                await send({"type": "error", "message": f"未知的消息类型: {mtype}"})
    except WebSocketDisconnect:
        pass
    except Exception as e:  # noqa: BLE001
        log.debug("websocket closed: %s", e)
    finally:
        state["closed"] = True
        sessions.mark_active(session_id, False)
        await cancel_active()


# ---------------------------------------------------------------------------
# Imported character assets (models, thumbnails, cloth profiles).
# ---------------------------------------------------------------------------
config.USER_MODELS_DIR.mkdir(parents=True, exist_ok=True)
config.CLOTH_PROFILES_DIR.mkdir(parents=True, exist_ok=True)
config.IMPORT_TMP_DIR.mkdir(parents=True, exist_ok=True)
config.PROP_FILES_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/user-models", StaticFiles(directory=str(config.USER_MODELS_DIR)), name="user-models")
app.mount("/cloth-profiles", StaticFiles(directory=str(config.CLOTH_PROFILES_DIR)), name="cloth-profiles")
app.mount("/prop-files", StaticFiles(directory=str(config.PROP_FILES_DIR)), name="prop-files")

# ---------------------------------------------------------------------------
# Serve the production frontend if it has been built.
# ---------------------------------------------------------------------------
if (config.FRONTEND_DIST / "index.html").exists():
    app.mount("/", StaticFiles(directory=str(config.FRONTEND_DIST), html=True), name="frontend")
else:

    @app.get("/")
    async def root() -> dict[str, Any]:
        return {
            "name": "MIRU · 镜语",
            "api": "/api",
            "docs": "/docs",
            "hint": "前端开发服务器默认运行在 http://127.0.0.1:5173",
        }
