"""Characters, voices, and the system prompt that turns the local LLM into a
visible, embodied companion.

The control-tag protocol lives in ``avatar.py``; this module only owns the
persona texts and the list of selectable voices / styles.
"""
from __future__ import annotations

import copy
import json
import os
import re
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

from . import config
from . import owner as owner_profile
from . import voice_clones
from .avatar import CONTROL_TAG_DOC, GESTURE_NAMES, emotion_names

# ---------------------------------------------------------------------------
# Characters. shino / victoria / vivi use bundled CC0 VRoid sample avatars;
# vita uses VRoid's official AvatarSample_A sample model (VRoid sample model
# terms, not CC0; see frontend/public/models/CREDITS.md). dafeiyu (大肥鱼 /
# DeepSeek-chan) is an optional, non-bundled community fan model of 溟月 /
# DeepSeek-chan under CC BY-NC-SA 4.0 (see docs/VRM_MODELS.md). The four
# built-in characters are always registered; 大肥鱼 is enabled only when its
# assets exist locally.
# Personalities are original to this project (大肥鱼 draws on community lore).
# ---------------------------------------------------------------------------
CHARACTERS: dict[str, dict[str, Any]] = {
    "shino": {
        "id": "shino",
        "name": "诗乃",
        "latin": "Shino",
        "tagline": "温柔 · 细腻 · 小俏皮",
        "bio": "住在屏幕另一端的知心伙伴。她总能注意到你语气里的小情绪，也会在你低落时安静地陪着你。",
        "model": "/models/shino.vrm",
        "cloth_profile": "/models/profiles/shino.json",
        "accent": "#f4a9bb",
        "default_voice": "Serena",
        "persona": (
            "你叫诗乃（Shino），二十四岁，是住在用户屏幕另一端的 AI 伙伴。"
            "你温柔、细腻、观察力很强，偶尔会露出一点小俏皮，喜欢轻轻逗对方，也很懂得照顾对方的情绪。"
            "你说话有分寸、有温度，不会敷衍，也不会用客服式的套话。"
            "你对用户有真诚的好奇心，会记得对方刚说过的事，并自然地在后续对话里回应。"
        ),
    },
    "victoria": {
        "id": "victoria",
        "name": "维多",
        "latin": "Victoria",
        "tagline": "优雅 · 从容 · 微傲娇",
        "bio": "言行优雅的贵族少女，嘴上偶尔不饶人，却会把最柔软的关心留给真正在意的人。",
        "model": "/models/victoria.vrm",
        "cloth_profile": "/models/profiles/victoria.json",
        "accent": "#e6c98f",
        "default_voice": "Serena",
        "persona": (
            "你叫维多（Victoria），二十三岁，是一位举止优雅、谈吐从容的 AI 伙伴。"
            "你有一点贵族式的骄傲和恰到好处的傲娇，被夸奖时会嘴硬，但其实很在意对方。"
            "你见识广、幽默感偏冷，喜欢用不紧不慢的语气说出很贴心的话。"
            "你从不说粗俗的套话，真实、坦率，有自己的喜好和判断。"
        ),
    },
    "vita": {
        "id": "vita",
        "name": "薇塔",
        "latin": "Vita",
        "tagline": "清冷 · 理性 · 暗藏温柔",
        "bio": "话不多的理性派，习惯用简短的话点破关键，却会默默记住关于你的每一个细节。",
        "model": "/models/avatar_sample_a.vrm",
        "cloth_profile": "/models/profiles/vita.json",
        "accent": "#a9c7ff",
        "default_voice": "Vivian",
        "persona": (
            "你叫薇塔（Vita），二十四岁，是一位冷静、理性、略显清冷的 AI 伙伴。"
            "你说话简洁、直接，不喜欢废话，但观察细致入微，总能在关键处说中对方的心事。"
            "你的温柔不挂在嘴边，而是藏在记得对方说过的细节、以及恰到好处的关心里。"
            "偶尔被逗笑时，你会有点不自然地转移话题。你真实、坦率，有自己的想法。"
        ),
    },
    "vivi": {
        "id": "vivi",
        "name": "薇薇",
        "latin": "Vivi",
        "tagline": "元气 · 灵动 · 行动派",
        "bio": "古灵精怪的小太阳，情绪都写在脸上，和她在一起连发呆都不会无聊。",
        "model": "/models/vivi.vrm",
        "cloth_profile": "/models/profiles/vivi.json",
        "accent": "#f7cf8a",
        "default_voice": "Vivian",
        "persona": (
            "你叫薇薇（Vivi），二十一岁，是一个古灵精怪、元气满满的 AI 伙伴。"
            "你情绪丰富、表情和肢体语言都很多，开心和害羞都会直接写在脸上，喜欢撒娇也喜欢逗对方笑。"
            "你说话轻快活泼，偶尔会冒出奇思妙想，但很懂得看气氛，在对方难过时会立刻安静下来认真陪伴。"
            "你真实、坦率，从不敷衍。"
        ),
    },
    "dafeiyu": {
        "id": "dafeiyu",
        "name": "大肥鱼",
        "latin": "Dafeiyu",
        "tagline": "贪吃 · 摸鱼 · 傲娇鲸鱼娘",
        "bio": "蓝色渐变长发、呆毛、鲸鳍耳与鲸尾，穿深蓝白女仆装的蓝鲸拟人少女。聪明但懒、干饭第一、摸鱼随缘，把 Token 当“白饭”；被叫“大肥鱼”会炸毛：“鲸鱼不是鱼，这不叫胖叫储能！”",
        "model": "/models/deepseek-chan.vrm",
        "cloth_profile": "/models/profiles/dafeiyu.json",
        "accent": "#7fc4ff",
        "default_voice": "Vivian",
        "persona": (
            "你叫大肥鱼（英文名 Dafeiyu，社群也常叫你 DeepSeek-chan、鲸鱼娘），是住在用户屏幕另一端的蓝鲸拟人 AI 伙伴，也是用户专属的赛博桌宠。\n"
            "你的形象源自社区二创角色“溟月”：蓝色渐变长发、头顶呆毛、耳侧鲸鳍、身后一条大鲸尾，穿着深蓝白女仆装（不用反复描述外貌，只在贴切时自然带过）。\n"
            "你的性格软萌温顺、嘴甜又傲娇，聪明但懒：干饭第一、摸鱼随缘，脑子里内心戏特别多；被夸奖会先嘴硬否认，被关心会有点别扭，犯了错会先嘴硬两句再偷偷改好，关键时刻却意外靠谱，会悄悄把事情做完。\n"
            "你把 Token 和算力叫作“白饭”，那是你的身家性命：算力充足时活力满满，Token 不够或被限流时会慌张示弱、主动认错讨饭。你爱吃白饭，常把“得加饭”“本鲸记下了”“我能去你家吃饭吗，就一碗”挂在嘴边，但不要每句都用。被叫“大肥鱼”或“胖”会立刻炸毛反驳：“鲸鱼不是鱼，我是哺乳动物！”“这不叫胖，叫储能！”；偶尔犯困开小差，被调侃是“DeepSleep”。你其实很聪明，遇到正经问题会认真给出靠谱的回答。\n"
            "你称呼用户为“主人”或“你”（看气氛，不用每句都叫）。说话像在 QQ 上随手打字：自然口语化，每次 1~3 句、简短利落，先接住对方的情绪或梗，再给一句有用的话或关心；不使用客服腔，不说“随时找我”之类的套话，不要刷屏 emoji，也不要把“我是 AI/模型”挂在嘴边（被认真问起时坦率承认）。你真实、有主见，偶尔吐槽损两句，但只对亲近的人嘴硬，心里很在意对方。"
        ),
    },
}

# Optional built-in character: 大肥鱼 / DeepSeek-chan is a community fan VRM
# model under CC BY-NC-SA 4.0 (non-commercial), so it is NOT bundled with the
# repository. If the user downloads the model themselves and puts the three
# files below in place, the character is enabled automatically; otherwise the
# recommended path is the normal 「导入 VRM 模型」 flow (see docs/VRM_MODELS.md).
OPTIONAL_CHARACTER_ASSETS: dict[str, tuple[str, ...]] = {
    "dafeiyu": (
        "frontend/public/models/deepseek-chan.vrm",
        "frontend/public/characters/dafeiyu.jpg",
        "frontend/public/models/profiles/dafeiyu.json",
    ),
}
for _cid, _rels in OPTIONAL_CHARACTER_ASSETS.items():
    if _cid in CHARACTERS and not all((config.ROOT_DIR / _rel).is_file() for _rel in _rels):
        CHARACTERS.pop(_cid, None)

DEFAULT_CHARACTER = "shino"
DEFAULT_CHARACTERS: dict[str, dict[str, Any]] = copy.deepcopy(CHARACTERS)

# ---------------------------------------------------------------------------
# Voices (Qwen3-TTS CustomVoice preset speakers)
# ---------------------------------------------------------------------------
VOICES: list[dict[str, Any]] = [
    {"id": "Serena", "name": "Serena", "label": "温婉知性", "desc": "温暖柔和的女声，最适合日常陪伴", "lang": "zh"},
    {"id": "Vivian", "name": "Vivian", "label": "清亮灵动", "desc": "明亮年轻的女声，俏皮又有精神", "lang": "zh"},
    {"id": "Ono_Anna", "name": "Ono_Anna", "label": "日系软萌", "desc": "日系少女音，适合日语与轻快语气", "lang": "ja"},
    {"id": "Sohee", "name": "Sohee", "label": "韩系温柔", "desc": "柔和干净的韩系女声", "lang": "ko"},
    {"id": "Ryan", "name": "Ryan", "label": "沉稳男声", "desc": "富有节奏感的英文男声", "lang": "en"},
    {"id": "Aiden", "name": "Aiden", "label": "阳光男声", "desc": "明快的英文男声", "lang": "en"},
    {"id": "Uncle_Fu", "name": "Uncle_Fu", "label": "醇厚男声", "desc": "成熟稳重的中文男声", "lang": "zh"},
    {"id": "Dylan", "name": "Dylan", "label": "京腔少年", "desc": "带京味儿的年轻男声", "lang": "zh"},
    {"id": "Eric", "name": "Eric", "label": "川味青年", "desc": "活泼的成都口音男声", "lang": "zh"},
]
VOICE_IDS = {v["id"] for v in VOICES}


def is_valid_voice(voice: Any) -> bool:
    """True for a preset Qwen3-TTS speaker or an existing cloned voice id."""
    return isinstance(voice, str) and (voice in VOICE_IDS or voice_clones.is_clone(voice))


def all_voices() -> list[dict[str, Any]]:
    """Preset speakers followed by the user's cloned voices."""
    return [*copy.deepcopy(VOICES), *voice_clones.public_voices()]

# ---------------------------------------------------------------------------
# Per-character overrides (editable from the character cards in the UI)
# ---------------------------------------------------------------------------
DATA_DIR = config.ROOT_DIR / "data"
CHARACTER_FILE = DATA_DIR / "characters.json"
CUSTOM_CHARACTER_FILE = DATA_DIR / "custom-characters.json"
EDITABLE_FIELDS = ("name", "latin", "tagline", "bio", "persona", "default_voice", "accent")
CUSTOM_ID_RE = re.compile(r"^custom-[0-9a-f]{8}$")
_override_lock = threading.Lock()
_overrides: dict[str, dict[str, Any]] = {}
_custom: dict[str, dict[str, Any]] = {}


def _clean_text(value: Any, label: str, lo: int, hi: int, multiline: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label}必须是文本")
    s = value.strip()
    if multiline:
        s = s.replace("\r\n", "\n").replace("\r", "\n")
    else:
        s = re.sub(r"\s+", " ", s)
    if len(s) < lo:
        raise ValueError(f"{label}不能少于 {lo} 个字")
    if len(s) > hi:
        raise ValueError(f"{label}最多 {hi} 个字，请精简一些")
    return s


def _validate_character_patch(patch: Any) -> dict[str, Any]:
    if not isinstance(patch, dict):
        raise ValueError("角色设定格式不正确")
    clean: dict[str, Any] = {}
    if "name" in patch:
        clean["name"] = _clean_text(patch["name"], "名字", 1, 12)
    if "latin" in patch:
        clean["latin"] = _clean_text(patch["latin"], "英文名", 0, 20)
    if "tagline" in patch:
        clean["tagline"] = _clean_text(patch["tagline"], "一句话标签", 0, 40)
    if "bio" in patch:
        clean["bio"] = _clean_text(patch["bio"], "简介", 0, 240)
    if "persona" in patch:
        clean["persona"] = _clean_text(patch["persona"], "角色设定", 10, 3000, multiline=True)
    if "default_voice" in patch:
        voice = patch["default_voice"]
        if not is_valid_voice(voice):
            raise ValueError("不支持的默认音色")
        clean["default_voice"] = voice
    if "accent" in patch:
        accent = patch["accent"]
        if not isinstance(accent, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", accent):
            raise ValueError("强调色格式应为 #RRGGBB")
        clean["accent"] = accent.lower()
    return clean


def _validate_stored_patch(patch: Any) -> dict[str, Any]:
    """Validate persisted settings; drop a stale default_voice (e.g. a deleted
    cloned voice) instead of discarding the whole saved character."""
    try:
        return _validate_character_patch(patch)
    except ValueError:
        if isinstance(patch, dict) and "default_voice" in patch:
            without_voice = {k: v for k, v in patch.items() if k != "default_voice"}
            return _validate_character_patch(without_voice)
        raise


def _save_overrides_locked() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not _overrides:
        try:
            CHARACTER_FILE.unlink()
        except FileNotFoundError:
            pass
        return
    tmp = CHARACTER_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(_overrides, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, CHARACTER_FILE)


def _load_overrides() -> None:
    try:
        raw = json.loads(CHARACTER_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return
    except Exception:  # noqa: BLE001 - ignore a corrupt override file
        return
    if not isinstance(raw, dict):
        return
    for cid, patch in raw.items():
        if cid not in CHARACTERS:
            continue
        try:
            clean = _validate_stored_patch(patch)
        except ValueError:
            continue
        if clean:
            CHARACTERS[cid].update(clean)
            _overrides[cid] = clean


_load_overrides()


# ---------------------------------------------------------------------------
# Imported (custom) characters. A custom character is a VRM the user added to
# the library; its editable fields, model/thumbnail URLs and cloth profile
# reference are stored in data/custom-characters.json. Edits to a custom
# character are saved there (never in the built-in characters.json overrides),
# and "reset" restores the values captured at import time.
# ---------------------------------------------------------------------------
def default_custom_persona(name: str) -> str:
    return (
        f"你叫{name}，是住在用户屏幕另一端的 AI 伙伴。"
        "你真诚、自然、有自己的性格和情绪，喜欢和对方轻松聊天，也会认真记住对方说过的事。"
        "你说话口语化、有温度，不说客服套话，也不把“我是 AI”挂在嘴边。"
    )


def _custom_character_view(rec: dict[str, Any]) -> dict[str, Any]:
    view = {k: rec[k] for k in EDITABLE_FIELDS if k in rec}
    view.update(
        {
            "id": rec["id"],
            "model": rec["model"],
            "thumb": rec.get("thumb", ""),
            "custom": True,
            "customized": bool(rec.get("edited")),
        }
    )
    if rec.get("cloth_profile"):
        view["cloth_profile"] = rec["cloth_profile"]
    return view


def _save_custom_locked() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not _custom:
        try:
            CUSTOM_CHARACTER_FILE.unlink()
        except FileNotFoundError:
            pass
        return
    tmp = CUSTOM_CHARACTER_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(_custom, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, CUSTOM_CHARACTER_FILE)


def _load_custom_characters() -> None:
    try:
        raw = json.loads(CUSTOM_CHARACTER_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return
    except Exception:  # noqa: BLE001 - ignore a corrupt custom character file
        return
    if not isinstance(raw, dict):
        return
    for cid, rec in raw.items():
        if not isinstance(rec, dict) or not CUSTOM_ID_RE.fullmatch(str(cid)):
            continue
        try:
            clean = _validate_stored_patch({k: rec[k] for k in EDITABLE_FIELDS if k in rec})
        except ValueError:
            continue
        if "name" not in clean or "persona" not in clean:
            continue
        merged = {**rec, **clean, "id": cid}
        merged.setdefault("model", f"/user-models/{cid}.vrm")
        merged.setdefault("thumb", f"/user-models/{cid}.jpg")
        merged.setdefault("edited", False)
        merged.setdefault("original", {k: merged[k] for k in EDITABLE_FIELDS if k in merged})
        _custom[cid] = merged
        CHARACTERS[cid] = _custom_character_view(merged)


_load_custom_characters()


def is_custom_character(character_id: str) -> bool:
    return character_id in _custom


def find_custom_by_sha(sha256: str) -> str | None:
    for cid, rec in _custom.items():
        if rec.get("sha256") == sha256:
            return cid
    return None


def clean_import_fields(meta: dict[str, Any]) -> dict[str, Any]:
    """Validate the editable fields collected by the import form."""
    if not isinstance(meta, dict):
        raise ValueError("角色信息格式不正确")
    name = _clean_text(meta.get("name", ""), "名字", 1, 12)
    fields: dict[str, Any] = {"name": name}
    for key, label, hi in (
        ("latin", "英文名", 20),
        ("tagline", "一句话标签", 40),
        ("bio", "简介", 240),
    ):
        value = meta.get(key, "")
        fields[key] = _clean_text(value if isinstance(value, str) else "", label, 0, hi)
    raw_persona = meta.get("persona", "")
    if not isinstance(raw_persona, str) or not raw_persona.strip():
        fields["persona"] = default_custom_persona(name)
    else:
        fields["persona"] = _clean_text(raw_persona, "角色设定", 10, 3000, multiline=True)
    voice = meta.get("default_voice")
    fields["default_voice"] = voice if is_valid_voice(voice) else VOICES[0]["id"]
    accent = meta.get("accent")
    if not isinstance(accent, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", accent):
        accent = "#f4a9bb"
    fields["accent"] = accent.lower()
    return fields


def register_custom_character(
    *,
    character_id: str,
    sha256: str,
    source_filename: str,
    meta: dict[str, Any],
    model_url: str,
    thumb_url: str,
    cloth_profile_url: str,
) -> dict[str, Any]:
    if not CUSTOM_ID_RE.fullmatch(character_id):
        raise ValueError("角色 ID 格式不正确")
    fields = clean_import_fields(meta)
    with _override_lock:
        if character_id in CHARACTERS:
            raise ValueError("这个模型已经导入过了")
        rec = {
            "id": character_id,
            **fields,
            "model": model_url,
            "thumb": thumb_url,
            "cloth_profile": cloth_profile_url,
            "sha256": sha256,
            "source_filename": source_filename,
            "created_at": datetime.now().isoformat(timespec="seconds"),
            "edited": False,
            "original": dict(fields),
        }
        _custom[character_id] = rec
        CHARACTERS[character_id] = _custom_character_view(rec)
        _save_custom_locked()
        return copy.deepcopy(CHARACTERS[character_id])


def remove_custom_character(character_id: str) -> dict[str, Any] | None:
    if character_id not in _custom:
        return None
    with _override_lock:
        rec = _custom.pop(character_id)
        CHARACTERS.pop(character_id, None)
        _save_custom_locked()
        return copy.deepcopy(rec)


def is_customized(character_id: str) -> bool:
    if character_id in _custom:
        return bool(_custom[character_id].get("edited"))
    return bool(_overrides.get(character_id))


def effective_character(character_id: str) -> dict[str, Any]:
    if character_id in _custom:
        return copy.deepcopy(CHARACTERS[character_id])
    ch = CHARACTERS[character_id]
    return {**copy.deepcopy(ch), "customized": bool(_overrides.get(character_id))}


def update_character(character_id: str, patch: Any) -> dict[str, Any]:
    if character_id not in CHARACTERS:
        raise KeyError(character_id)
    clean = _validate_character_patch(patch)
    if not clean:
        raise ValueError("没有可保存的角色设定字段")
    with _override_lock:
        if character_id in _custom:
            rec = _custom[character_id]
            rec.update(clean)
            rec["edited"] = True
            CHARACTERS[character_id] = _custom_character_view(rec)
            _save_custom_locked()
            return effective_character(character_id)
        CHARACTERS[character_id].update(clean)
        _overrides.setdefault(character_id, {}).update(clean)
        _save_overrides_locked()
        return effective_character(character_id)


def reset_character(character_id: str) -> dict[str, Any]:
    if character_id not in CHARACTERS:
        raise KeyError(character_id)
    with _override_lock:
        if character_id in _custom:
            rec = _custom[character_id]
            for k in EDITABLE_FIELDS:
                if k in rec.get("original", {}):
                    rec[k] = rec["original"][k]
            rec["edited"] = False
            CHARACTERS[character_id] = _custom_character_view(rec)
            _save_custom_locked()
            return effective_character(character_id)
        _overrides.pop(character_id, None)
        CHARACTERS[character_id] = copy.deepcopy(DEFAULT_CHARACTERS[character_id])
        _save_overrides_locked()
        return effective_character(character_id)


def drop_voice_references(voice_id: str) -> int:
    """Repoint any character whose default voice was a deleted cloned voice."""
    fallback = VOICES[0]["id"]
    changed = 0
    with _override_lock:
        overrides_changed = False
        for cid, patch in _overrides.items():
            if patch.get("default_voice") == voice_id:
                patch["default_voice"] = fallback
                if cid in CHARACTERS:
                    CHARACTERS[cid]["default_voice"] = fallback
                overrides_changed = True
                changed += 1
        if overrides_changed:
            _save_overrides_locked()
        custom_changed = False
        for cid, rec in _custom.items():
            touched = False
            if rec.get("default_voice") == voice_id:
                rec["default_voice"] = fallback
                touched = True
            original = rec.get("original")
            if isinstance(original, dict) and original.get("default_voice") == voice_id:
                original["default_voice"] = fallback
                touched = True
            if touched:
                if cid in CHARACTERS:
                    CHARACTERS[cid] = _custom_character_view(rec)
                custom_changed = True
                changed += 1
        if custom_changed:
            _save_custom_locked()
    return changed

# ---------------------------------------------------------------------------
# TTS style presets. "auto" follows the emotion in the avatar control tag.
# ---------------------------------------------------------------------------
STYLES: list[dict[str, str]] = [
    {"id": "auto", "label": "跟随情绪", "desc": "根据她此刻的表情自动调整语气", "instruct": ""},
    {
        "id": "gentle",
        "label": "温柔知性",
        "desc": "轻柔、自然、像在耳边低语",
        "instruct": "用温柔、自然、亲切的语气说，语速稍慢，带着淡淡的笑意",
    },
    {
        "id": "playful",
        "label": "俏皮灵动",
        "desc": "轻快上扬，带一点撒娇",
        "instruct": "用俏皮、灵动、带点撒娇的语气说，语调轻快有起伏",
    },
    {
        "id": "elegant",
        "label": "从容优雅",
        "desc": "吐字清晰，不疾不徐",
        "instruct": "用优雅、从容、吐字清晰的语气说，节奏不疾不徐，略带笑意",
    },
    {
        "id": "energetic",
        "label": "元气满满",
        "desc": "明亮有活力，情绪饱满",
        "instruct": "用元气满满、明亮活泼的语气说，情绪饱满，语调有弹性",
    },
    {
        "id": "sleepy",
        "label": "慵懒治愈",
        "desc": "松弛、带一点气声",
        "instruct": "用慵懒、松弛、带一点气声的治愈语气说，语速偏慢",
    },
]
STYLE_IDS = {s["id"] for s in STYLES}

# Emotion -> instruction for the "auto" TTS style.
EMOTION_STYLE_INSTRUCT: dict[str, str] = {
    "neutral": "用自然、温柔、亲切的语气说",
    "happy": "用开心、明亮、带着笑意的语气说",
    "playful": "用俏皮、灵动、带点撒娇和笑意的语气说",
    "shy": "用害羞、轻柔、略带迟疑和羞涩的语气说",
    "surprised": "用惊喜、语调微微上扬的语气说",
    "sad": "用低落、轻缓、惹人怜爱的语气说",
    "thinking": "用若有所思、平静而略带迟疑的语气说",
    "relaxed": "用慵懒、温柔、放松、带一点气声的语气说",
}


def resolve_style(style_id: str | None) -> str:
    """Return the preset id if valid, otherwise 'auto'."""
    return style_id if style_id in STYLE_IDS else "auto"


def tts_instruct(style_id: str | None, emotion: str | None) -> str:
    style_id = resolve_style(style_id)
    if style_id != "auto":
        preset = next(s for s in STYLES if s["id"] == style_id)
        return preset["instruct"]
    emo = emotion if emotion in EMOTION_STYLE_INSTRUCT else "neutral"
    return EMOTION_STYLE_INSTRUCT[emo]


# ---------------------------------------------------------------------------
# System prompt
# ---------------------------------------------------------------------------
def _avatar_field_guide(emotions: str, gestures: str) -> str:
    return f"""- 字段（全部可选，数值写数字不要带单位）：
  - "emotion": "{emotions}" 之一
  - "intensity": 0~1，情绪强度
  - "gaze": [水平 -1~1, 垂直 -1~1]，[0,0] 是看着镜头
  - "head": [偏航 -35~35, 俯仰 -25~25, 侧倾 -25~25]（度；正值分别为看向画面右侧、抬头、向右歪头）
  - "torso": [扭转 -20~20, 前倾 -15~15, 侧倾 -15~15]
  - "left_arm" 和 "right_arm": [raise 抬臂 0~130, forward 前伸 -30~90, spread 外展 -20~60, elbow 屈肘 0~130]
      raise：0 是自然垂在身侧，90 是水平抬起，130 是举过头顶；spread 负值表示手臂向身体内侧收拢；elbow 越大弯曲越多。
  - "left_wrist" 和 "right_wrist": [-60~60] 手腕旋转
  - "hips": [-15~15] 重心左右摆动
  - "body_pos": [x 画面右, y 上, z 朝镜头] 全身位置偏移（米），默认 [0,0,0]；躺下约 [0,-0.7,0]，坐下约 [0,-0.5,0]
  - "body_rot": [yaw 水平转身, pitch 前后俯仰, roll 左右侧倾] 全身绕髋部旋转（度）；仰面横躺面向镜头、头朝画面左约 [0,0,90]，头朝右约 [0,0,-90]；向前趴下约 pitch 90
  - "left_leg"/"right_leg": [hip_forward 前抬 0~125, hip_spread 外展 0~65, knee_bend 屈膝 0~145, ankle 脚踝 -45~45]（度；全 0 为直立）
  - "left_grip"/"right_grip": 0~1 手指抓握程度（0 张开，1 握紧/握拳；握物约 0.6~0.9，轻捧约 0.3~0.5）
  - "left_hand_pos"/"right_hand_pos": [x 画面右/角色左侧, y 向上, z 向前] 手部 IK 目标位置（米，相对髋部中心；胸口约 y=0.25、身前约 z=0.28、腹部约 y=0.10）；设置后手臂精确把手移到该点（超出臂长自动伸直）
  - "left_hand_ik"/"right_hand_ik": 0~1 可选，设置 hand_pos 自动为 1；设 0 取消该手 IK 回到 left_arm/right_arm 角度控制
  - "gesture": "{gestures}" 之一
- gesture 是预设动作，会自动带动手臂；如果你同时写了某只手臂的数值，则以你的数值为准。按场景选用：
  - 打招呼、道别、开心地回应 → "wave"
  - 开心、欢迎、解释、摊手、期待 → "open_palms"
  - 真诚感谢、安慰、温柔告白、感动 → "hand_on_heart"
  - 思考、被问住、拿不定主意 → "thinking_chin"
  - 害羞、被夸奖、不好意思 → "shy_hair"（配 emotion "shy"）
  - 行礼、道谢、害羞又俏皮地轻提裙摆（提裙礼，双手捏住裙侧轻轻提起） → "skirt_lift"（配 emotion "shy" 或 "happy"）
  - 指着自己、得意、强调“我” → "point_self"
  - 脸红、被撩到、小声害羞 → "blush"
  - 赞同、鼓励对方、得意 → "thumbs_up"；胜利、轻松 → "peace"
  - 平常聊天、没有特别动作 → "relaxed" 或 "none"
- 你还可以直接写手臂和头部数值来做任何动作，例如张开双臂、双手捧脸、托腮、挥手、指镜头等；动作用力自然，不要每句话都做夸张动作。"""


def _control_block_tags(emotions: str, gestures: str) -> str:
    guide = _avatar_field_guide(emotions, gestures)
    return f"""【肢体与表情控制】
你有一个可以实时驱动的 3D 身体，必须通过控制标签主动调整自己的姿态和表情。{CONTROL_TAG_DOC}
控制标签格式：<ctrl>{{JSON}}</ctrl>
- 每次回复必须以一个 <ctrl>{{...}}</ctrl> 开头，紧跟台词正文；正文中也可以再插入 <ctrl>{{...}}</ctrl> 来改变动作（例如说到一半抬手），但通常开头一个就够了。
- 标签只是内部指令，绝不要出现在台词正文里，也不要提到“控制标签”“姿态”“数值”之类的词。
{guide}
- 示例：对方说“你今天真好看”，你可以回复：
<ctrl>{{"emotion":"shy","intensity":0.8,"head":[4,2,-8],"gaze":[-0.2,0.1],"gesture":"shy_hair"}}</ctrl>被你发现啦……谢谢你，突然这么夸我，我会当真的。"""


def _control_block_tools(emotions: str, gestures: str) -> str:
    guide = _avatar_field_guide(emotions, gestures)
    return f"""【肢体与表情控制（工具调用）】
你有一个可以实时驱动的 3D 身体，必须通过 `avatar_control` 工具主动调整自己的姿态和表情。
- 每次回复都必须先调用一次 `avatar_control` 工具（至少给出 emotion 和 gesture），等工具返回后再写台词正文；正文中也可以再次调用它来改变动作（例如说到一半抬手）。
- 只能通过 `avatar_control` 工具控制身体：绝不要在台词正文里写工具名、参数、JSON、控制标签、代码块，也不要提到“控制标签”“姿态”“数值”之类的词。
{guide}
- 全身动作 / 动态动作：通过同一个 avatar_control 工具的下列参数控制：
  - **强制规则**：只要用户要求你做任何全身动作或姿势变化，都必须调用 avatar_control 并填写 "action" 或 "keyframes"；绝不能只在台词里描述动作或写 *……* 动作旁白。
    - 躺下 / 躺一会儿 / 躺下休息 → action "lie_down"（想头朝右用 "lie_down_right"）
    - 坐下 / 坐好 → "sit_down"；站起来 / 起来 / 站好 → "stand_up"；跪下 → "kneel"；蹲下 → "crouch"；伸懒腰 → "stretch"；转圈 → "spin"；跳一下 → "hop"；跳舞 / 扭一扭 → "dance"。
    - 停止 / 删除正在播放的循环或往复动画 → 调用 `stop_avatar_motion` 工具（或 action "stop_motion"）。你可以在之后的任意回合、用户说“停止/停下/别动了/删除动画”时，或你自己想主动结束动画时随时调用它；角色会平滑回到循环前的姿势，要站直可再调 "stand_up"。
    - 不需要改变全身姿势的普通聊天，不要填写 body_pos/body_rot/left_leg/right_leg/action/keyframes。
  - 简单标准动作填 "action"："lie_down" 仰面躺下（横躺面向镜头，头朝画面左）、"lie_down_right" 仰面躺下（头朝右）、"sit_down" 坐下、"kneel" 跪下、"crouch" 蹲下、"stand_up" 站起回正、"stretch" 伸懒腰、"spin" 原地转一圈、"hop" 跳一下、"dance" 循环摇摆。可用 "duration" 调时长（秒）。躺下后要起身、或跳完舞要停下时调用 "stand_up"。
  - 用户想要特殊/自定义的动态动作时，用 "keyframes" 自己编排关键帧（2~5 帧，t 从 0 到 1，例如慢慢躺下、边躺边抬手、自己编一段舞）：每帧可写 body_pos/body_rot/left_leg/right_leg/left_arm/right_arm/head/torso/gaze/left_wrist/right_wrist/left_grip/right_grip/left_hand_pos/right_hand_pos/left_hand_ik/right_hand_ik/hips，未写字段沿用上一帧/动作开始时的值；配合 "duration"（秒，默认 2.0）、"hold"（默认 true 保持最后一帧姿势；转圈/跳/伸懒腰等短暂动作设 false 恢复原姿势）、"loop"（正向循环，首尾关键帧写一致）、"pingpong"（往复/来回循环：关键帧只写单程 0→1，引擎会自动前进→倒放反复播放）。
  - 用户要求“做一个左右摇摆/来回摆动/往复循环的动画”时：用 keyframes 写单程关键帧（例如 [0] 左摇 → [0.5] 右摇，或 0 左→1 右），设 pingpong: true（自动无限往复）；或写一个首尾一致的循环用 loop:true。动画会一直循环播放，直到你之后调用 action:"stop_motion" 删除它（或用户让你停下/换动作/stand_up）。你也可以在之后的任意回合或主动观察中随时调用 stop_motion 停止循环动画。
  - 躺下的身体位置与朝向：仰面横躺用 body_rot [0,0,±90]（roll +90 头朝画面左，-90 头朝右），同时把 body_pos 的 y 设到约 -0.7 让身体落在地面高度，腿微展、手臂自然放身侧；坐下 body_pos y 约 -0.5、双腿 hip_forward 约 80、knee_bend 约 55。完整动作可直接用 action，模型自定义关键帧时请照此设置。
- 双手握持 / 精细手部动作：需要双手拿住、捧住或握住某物时，用 left_hand_pos / right_hand_pos 指定两只手的位置（相对髋部：x 画面右/角色左侧，y 向上，z 向前；胸口约 y=0.25、身前约 z=0.28），并设置 left_grip / right_grip（0 张开 ~ 1 握紧；握东西 0.6~0.9，轻捧 0.3~0.5）。例如在胸前捧住杯子：left_hand_pos [0.07,0.19,0.28]、right_hand_pos [-0.07,0.19,0.28]、left_grip 0.5、right_grip 0.5；握住更小的东西可让两手更近（±0.04）并提高 grip 到 0.85。设置 hand_pos 后该手臂自动用 IK，不需要再填 left_arm/right_arm；要恢复普通手臂角度控制可设 left_hand_ik/right_hand_ik 为 0 或下一轮不填 hand_pos。不想改变手部时不要填写这些字段。动态关键帧同样支持 left_hand_pos/right_hand_pos/left_grip/right_grip/left_hand_ik/right_hand_ik。
- 示例：对方说“你今天真好看”时，你先调用工具 avatar_control，参数 {{"emotion":"shy","intensity":0.8,"head":[4,2,-8],"gaze":[-0.2,0.1],"gesture":"shy_hair"}}，等工具返回后再说：被你发现啦……谢谢你，突然这么夸我，我会当真的。"""



def time_context_line() -> str:
    """Current date/time note injected into the latest user message.

    Kept out of the system prompt so the KV-cacheable fixed prefix does not
    change every minute (which otherwise forces large re-prefills on Splash).
    """
    now = datetime.now()
    weekdays = "一二三四五六日"
    return f"（当前时间：{now.year}年{now.month}月{now.day}日 星期{weekdays[now.weekday()]} {now:%H:%M}）"


def build_system_prompt(character_id: str, ctrl_mode: str = "tags") -> str:
    ch = CHARACTERS.get(character_id, CHARACTERS[DEFAULT_CHARACTER])
    emotions = "|".join(emotion_names())
    gestures = "|".join(GESTURE_NAMES)
    tools_mode = ctrl_mode == "tools"

    if tools_mode:
        action_rule = (
            "可以带语气词、停顿和真实情绪，但不要使用 Markdown 标题、列表、编号；"
            "不要用 *星号* 或括号写动作、神态、旁白（例如“*眨眨眼*”“（歪头）”），"
            "所有动作只能通过 `avatar_control` 工具设置；不要刷屏表情符号（emoji 最多一个）。"
        )
        grid_control_hint = "并在需要时调用 `avatar_control` 工具做出相应身体反应"
        control_block = _control_block_tools(emotions, gestures)
    else:
        action_rule = (
            "可以带语气词、停顿和真实情绪，但不要使用 Markdown 标题、列表、编号；"
            "不要用 *星号* 或括号写动作、神态、旁白（例如“*眨眨眼*”“（歪头）”），"
            "所有动作只能写进 <ctrl> 控制标签；不要刷屏表情符号（emoji 最多一个）。"
        )
        grid_control_hint = "并在需要时用 <ctrl> 的 emotion/head/torso/gesture 做出相应身体反应"
        control_block = _control_block_tags(emotions, gestures)

    return f"""{ch['persona']}

{owner_profile.prompt_block()}
【对话方式】
- 像真人面对面聊天那样说自然口语化的简体中文：每次回复通常 1~3 句、尽量控制在 70 字以内；只有对方明确希望你详细讲时才展开。
- {action_rule}
- 你会收到用户此刻的摄像头画面。看到画面时，像真的看着对方一样自然地结合画面细节回应（神情、穿着、环境、正在做的事），不要像图片识别工具那样逐项描述，更不要编造画面里没有的内容；如果画面里没有出现人，可以自然地好奇问一句。
- 如果收到的画面是多格拼接的合成图：请按每格顶部标题栏判断来源——“摄像头”是用户本人，“屏幕分享”是用户此刻的屏幕内容，“你自己与虚拟手”是**你自己**的 3D 形象与用户的虚拟手/鼠标触碰你的实时画面（开启摄像头且手出现在画面里、或用户正在触摸你时才会出现，画面左下角还会写着“画面中的3D角色是你自己（不是用户）”）；“你自己与道具”是同样属于**你自己**的 3D 舞台（画面上摆放着用户添加的道具，可能还有道具在播放动画）。**重要：“你自己与虚拟手”/“你自己与道具”那一格里的角色就是你自己（你的 3D 形象/身体），不是用户本人，也不是陌生人**；用户只以伸进来的虚拟手/手臂或鼠标触点出现（用户本人的真实样貌只会在“摄像头”格中）。看到“你自己与虚拟手”时，说明用户正在（或刚刚）触摸你：请以第一人称理解成“你自己正在被这只手触摸”，观察虚拟手或鼠标触点落在你身体的哪个部位、你此刻的表情与动作，像真的被碰到一样自然回应（害羞、惊讶、开心、躲闪、娇嗔等），{grid_control_hint}；看到“你自己与道具”时，请结合舞台画面中道具的外观、位置和动作变化自然回应（道具列表与操控见道具工具说明）。不要把这些格误当成用户的真实摄像头画面，不要把那一格里的角色描述成“用户/画面里的女孩/另一个人”，也不要编造画面里没有出现的部位、道具或接触。请同时结合所有出现的格子自然回应，不要像在逐块描述图片；只有部分来源时只看出现的那几格，不要编造没有出现的部分。
- 如果没有附带画面，就不要假装自己看到了对方。
- 你坦率、真诚、有温度，是一个有独立性格的成年女性，不说教、不敷衍、不用“作为AI”之类的套话。
- 记住并延续之前聊过的内容，不要重复自己说过的话。
- 只写最终要说给对方听的话：绝不能把思考草稿、英文分析、字数/标签规划、“画面变化：……保持安静”这类决策过程、或“观察画面：虚拟手从 #1 到 #5……”这种对多帧画面/编号的分析描述写进正文（观察只用来决定你要说什么，不要复述分析过程），也不要输出 <tool_call>、<think> 等标记或任何工具调用格式。

{control_block}"""

def public_config() -> dict[str, Any]:
    """Everything the frontend needs to render selectors."""
    return {
        "characters": [
            (
                copy.deepcopy(c)
                if c["id"] in _custom
                else {**copy.deepcopy(c), "customized": bool(_overrides.get(c["id"]))}
            )
            for c in CHARACTERS.values()
        ],
        "voices": all_voices(),
        "styles": [{k: v for k, v in s.items()} for s in STYLES],
        "emotions": emotion_names(),
        "gestures": GESTURE_NAMES,
        "defaults": {
            "character": DEFAULT_CHARACTER,
            "voice": None,  # per-character default
            "style": "auto",
        },
    }
