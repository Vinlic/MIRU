"""Owner (the user's own) editable profile.

Persisted locally to ``data/owner.json`` and injected into the system prompt
with higher priority than the auto-generated long-term memory summary, so the
companion always keeps a correct, user-authored picture of who they are.
"""
from __future__ import annotations

import json
import os
import re
import threading
from typing import Any

from . import config

DATA_DIR = config.ROOT_DIR / "data"
OWNER_FILE = DATA_DIR / "owner.json"
NAME_MAX = 24
PROFILE_MAX = 3000
_lock = threading.Lock()
_owner: dict[str, str] = {"name": "", "profile": ""}


def _clean_name(value: Any) -> str:
    if not isinstance(value, str):
        raise ValueError("称呼必须是文本")
    s = re.sub(r"\s+", " ", value).strip()
    if len(s) > NAME_MAX:
        raise ValueError(f"称呼最多 {NAME_MAX} 个字")
    return s


def _clean_profile(value: Any) -> str:
    if not isinstance(value, str):
        raise ValueError("个人设定必须是文本")
    s = value.replace("\r\n", "\n").replace("\r", "\n").strip()
    if len(s) > PROFILE_MAX:
        raise ValueError(f"个人设定最多 {PROFILE_MAX} 个字，请精简一些")
    return s


def _load() -> None:
    try:
        raw = json.loads(OWNER_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return
    except Exception:  # noqa: BLE001 - ignore corrupt file
        return
    if not isinstance(raw, dict):
        return
    try:
        _owner["name"] = _clean_name(raw.get("name", ""))
        _owner["profile"] = _clean_profile(raw.get("profile", ""))
    except ValueError:
        pass


def _save_locked() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not _owner["name"] and not _owner["profile"]:
        try:
            OWNER_FILE.unlink()
        except FileNotFoundError:
            pass
        return
    tmp = OWNER_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(_owner, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, OWNER_FILE)


_load()


def get_owner() -> dict[str, str]:
    with _lock:
        return dict(_owner)


def update_owner(patch: Any) -> dict[str, str]:
    if not isinstance(patch, dict):
        raise ValueError("主人设定格式不正确")
    name = _clean_name(patch["name"]) if "name" in patch else _owner["name"]
    profile = _clean_profile(patch["profile"]) if "profile" in patch else _owner["profile"]
    with _lock:
        _owner["name"] = name
        _owner["profile"] = profile
        _save_locked()
        return dict(_owner)


def prompt_block() -> str:
    """System-prompt block for the user-authored owner profile (may be empty)."""
    owner = get_owner()
    name = owner["name"].strip()
    profile = owner["profile"].strip()
    if not name and not profile:
        return ""
    lines = ["【主人个人设定（用户本人填写，最高优先级）】"]
    if name:
        lines.append(f"- 称呼：{name}")
    if profile:
        lines.append("- 个人设定：")
        lines.append(profile)
    lines.append(
        "- 以上是主人自己填写的设定，请始终以此为准来认识和称呼对方。"
        "如果后面的长期记忆摘要、自动观察或旧对话与这里冲突（比如写错了你的名字、偏好或经历），"
        "一律以这里为准，不要自行改写或编造主人的信息。"
    )
    return "\n".join(lines) + "\n\n"
