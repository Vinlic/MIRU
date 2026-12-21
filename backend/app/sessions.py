"""Conversation sessions (single-user local app).

Sessions themselves live in memory, while each character's memory (recent
history + long-term summary) is persisted by ``memory_store.MemoryStore`` and
loaded when a session is created or switches to that character.
"""
from __future__ import annotations

import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from . import config
from . import context as context_memory
from .memory_store import MemoryStore
from .persona import (
    CHARACTERS,
    DEFAULT_CHARACTER,
    VOICES,
    is_valid_voice,
    resolve_style,
)

ASR_LANGUAGES = ["auto", "zh", "en", "ja", "ko"]


def _pick_character(character: str | None) -> str:
    return character if character in CHARACTERS else DEFAULT_CHARACTER


def _character_default_voice(character: str) -> str:
    voice = CHARACTERS[_pick_character(character)]["default_voice"]
    if is_valid_voice(voice):
        return voice
    return VOICES[0]["id"]


def _pick_voice(voice: str | None, character: str) -> str:
    if is_valid_voice(voice):
        return str(voice)
    return _character_default_voice(character)


@dataclass
class Session:
    id: str
    character: str
    voice: str
    style: str
    tts_enabled: bool
    vision: bool
    thinking: bool
    realtime: bool
    asr_language: str
    history: list[dict[str, str]] = field(default_factory=list)
    # Long-term memory: rolling structured summary of compacted older turns.
    summary: str = ""
    compacted_messages: int = 0
    compaction_count: int = 0
    summary_updated_at: float = 0.0
    created_at: float = field(default_factory=time.time)
    last_active: float = field(default_factory=time.time)
    turn_id: int = 0
    # Ambient (idle auto-observation) bookkeeping
    ambient_checks: int = 0
    ambient_silent_streak: int = 0
    last_ambient_reply_at: float = 0.0
    last_ambient_text: str = ""
    ambient_fp: Any = None
    ambient_last_eval_at: float = 0.0
    # Recent spoken ambient observation rounds (multimodal content + reply)
    # retained so prior frame images stay in the model context.
    ambient_rounds: list[dict[str, Any]] = field(default_factory=list)
    # Cloth integrity per garment part (keyed by the frontend stage part id)
    # plus tear events waiting to be delivered to the next model turn.
    cloth_parts: dict[str, dict[str, Any]] = field(default_factory=dict)
    cloth_events: list[dict[str, Any]] = field(default_factory=list)
    # Per-character persistent memory backing store. None for in-memory-only
    # sessions (e.g. unit tests): save_memory() becomes a no-op.
    memory_store: MemoryStore | None = field(default=None, repr=False, compare=False)

    def save_memory(self) -> None:
        """Persist this session's history + summary under its character."""
        if self.memory_store is None:
            return
        self.memory_store.save(
            self.character,
            history=self.history,
            summary=self.summary,
            compacted_messages=self.compacted_messages,
            compaction_count=self.compaction_count,
            summary_updated_at=self.summary_updated_at,
        )

    def public(self) -> dict[str, Any]:
        ch = CHARACTERS[self.character]
        return {
            "id": self.id,
            "character": self.character,
            "character_name": ch["name"],
            "character_latin": ch["latin"],
            "model": ch["model"],
            "voice": self.voice,
            "style": self.style,
            "tts_enabled": self.tts_enabled,
            "vision": self.vision,
            "thinking": self.thinking,
            "realtime": self.realtime,
            "asr_language": self.asr_language,
            "turns": len(self.history) // 2 + self.compacted_messages // 2,
            "history_messages": len(self.history),
            "compacted_messages": self.compacted_messages,
            "compaction_count": self.compaction_count,
            "memory_chars": len(self.summary),
            "memory_summary": self.summary,
            "context_tokens_estimate": context_memory.estimate_tokens(self.summary)
            + context_memory.estimate_messages_tokens(self.history),
            "created_at": self.created_at,
            "cloth": self.cloth_public(),
            "cloth_pending_events": len(self.cloth_events),
        }

    # ------------------------------------------------------------------ cloth
    def cloth_public(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for part in self.cloth_parts.values():
            out.append(
                {
                    "key": part.get("key", ""),
                    "label": part.get("label", ""),
                    "role": part.get("role", ""),
                    "fabric": part.get("fabric", ""),
                    "integrity": round(float(part.get("integrity", 1.0)), 4),
                }
            )
        return out

    def reset_cloth(self, parts: Any) -> None:
        """Sync the full garment-part list (freshly loaded model: intact)."""
        self.cloth_parts = {}
        self.cloth_events = []
        if not isinstance(parts, list):
            return
        for raw in parts[:16]:
            if not isinstance(raw, dict):
                continue
            key = str(raw.get("key") or "").strip()[:24]
            if not key:
                continue
            try:
                integrity = float(raw.get("integrity", 1.0))
            except (TypeError, ValueError):
                integrity = 1.0
            integrity = max(0.0, min(1.0, integrity))
            self.cloth_parts[key] = {
                "key": key,
                "label": str(raw.get("label") or raw.get("role") or "布料").strip()[:24],
                "role": str(raw.get("role") or "").strip()[:24],
                "fabric": str(raw.get("fabric") or "").strip()[:24],
                "integrity": integrity,
            }

    def record_cloth_torn(self, events: Any) -> None:
        """Update part integrity after a tear and queue a pending context event."""
        if not isinstance(events, list):
            return
        for raw in events[:16]:
            if not isinstance(raw, dict):
                continue
            key = str(raw.get("key") or "").strip()[:24]
            if not key:
                continue
            try:
                integrity = float(raw.get("integrity"))
            except (TypeError, ValueError):
                continue
            integrity = max(0.0, min(1.0, integrity))
            prev_part = self.cloth_parts.get(key)
            prev = float(prev_part.get("integrity", 1.0)) if prev_part else 1.0
            label = str(
                raw.get("label") or (prev_part or {}).get("label") or raw.get("role") or "布料"
            ).strip()[:24]
            role = str(raw.get("role") or (prev_part or {}).get("role") or "").strip()[:24]
            fabric = str(raw.get("fabric") or (prev_part or {}).get("fabric") or "").strip()[:24]
            if integrity >= prev - 1e-6:
                # No real drop (duplicate / stale report): only remember metadata.
                if prev_part is None:
                    self.cloth_parts[key] = {
                        "key": key,
                        "label": label,
                        "role": role,
                        "fabric": fabric,
                        "integrity": integrity,
                    }
                continue
            from_pct = max(0, min(100, int(round(prev * 100))))
            to_pct = max(0, min(100, int(round(integrity * 100))))
            drop = max(1, from_pct - to_pct)
            if to_pct >= from_pct:
                to_pct = max(0, from_pct - drop)
            self.cloth_parts[key] = {
                "key": key,
                "label": label,
                "role": role,
                "fabric": fabric,
                "integrity": integrity,
            }
            self.cloth_events.append(
                {
                    "key": key,
                    "label": label,
                    "role": role,
                    "fabric": fabric,
                    "from_pct": from_pct,
                    "to_pct": to_pct,
                    "drop": drop,
                }
            )

    def take_cloth_context(self) -> str:
        """Prompt block describing torn cloth. Pending tear events are delivered once."""
        events = list(self.cloth_events)
        if events:
            self.cloth_events.clear()
        parts = list(self.cloth_parts.values())

        def summary() -> str:
            return "、".join(
                f"{p.get('label') or '布料'} {int(round(float(p.get('integrity', 1.0)) * 100))}%"
                for p in parts
            )

        damaged = any(float(p.get("integrity", 1.0)) < 0.995 for p in parts)
        if not events and not damaged:
            return ""
        lines: list[str] = []
        if events:
            lines.append("【衣物状态更新】")
            for ev in events:
                lines.append(
                    f"刚才你的「{ev['label']}」被撕碎了一块：完整度从 {ev['from_pct']}% 降到 {ev['to_pct']}%"
                    f"（相比上次完整度降低 {ev['drop']}%）。"
                )
            s = summary()
            if s:
                lines.append(f"现在你的衣物完整度：{s}。")
            lines.append(
                "请把这当成你自己的衣服真的被撕破了一样自然作出反应（惊讶、心疼、害羞、嗔怪对方或慌忙遮挡等，结合你的性格），"
                "需要时用 <ctrl> 做出相应的表情/姿态/手势；不要无视，也不要假装衣物完好，也不要把完整度数字原样念给用户。"
            )
        else:
            lines.append(
                f"【衣物状态】你的衣物目前并不完好（{summary()}），是之前被撕破留下的状态。"
                "可以自然地记得，但不必每次对话都主动提起。"
            )
        return "\n".join(lines)

    def trim(self) -> None:
        limit = max(4, config.HISTORY_MAX_MESSAGES)
        if len(self.history) > limit:
            self.history = self.history[-limit:]
            while self.history and self.history[0].get("role") != "user":
                self.history.pop(0)

    def context(self) -> list[dict[str, str]]:
        """History slice safe to send back to the LLM (starts with a user turn)."""
        limit = max(2, config.HISTORY_MAX_MESSAGES)
        h = self.history[-limit:]
        while h and h[0].get("role") != "user":
            h = h[1:]
        return h


class SessionStore:
    def __init__(self, memory_store: MemoryStore | None = None) -> None:
        self._sessions: dict[str, Session] = {}
        # WebSocket connections currently attached to each session id.
        self._active: dict[str, int] = {}
        self._lock = threading.Lock()
        self._memory = memory_store

    def _restore_memory(self, session: Session, character_id: str) -> None:
        """Replace the session's memory with the character's persisted memory."""
        session.history = []
        session.summary = ""
        session.compacted_messages = 0
        session.compaction_count = 0
        session.summary_updated_at = 0.0
        if self._memory is None:
            return
        data = self._memory.load(character_id)
        if not data:
            return
        session.history = data["history"]
        session.summary = data["summary"]
        session.compacted_messages = data["compacted_messages"]
        session.compaction_count = data["compaction_count"]
        session.summary_updated_at = data["summary_updated_at"]
        session.trim()

    def forget_character(self, character_id: str) -> None:
        """Delete a character's persisted memory (e.g. when the character is deleted)."""
        if self._memory is not None:
            self._memory.delete(character_id)

    def _sessions_for_character_locked(self, character_id: str) -> list[Session]:
        return [s for s in self._sessions.values() if s.character == character_id]

    def memory_snapshot(self, character_id: str) -> dict[str, Any]:
        """Viewable memory (long-term summary + recent history) for a character.

        Prefers the most recently active live session (its in-memory copy is the
        source of truth) and falls back to the persisted memory file.
        """
        with self._lock:
            live = self._sessions_for_character_locked(character_id)
            session = max(live, key=lambda s: s.last_active) if live else None
            if session is not None:
                history = [{"role": m.get("role", ""), "content": m.get("content", "")} for m in session.history]
                summary = session.summary
                compacted_messages = session.compacted_messages
                compaction_count = session.compaction_count
                summary_updated_at = session.summary_updated_at
            else:
                history = []
                summary = ""
                compacted_messages = 0
                compaction_count = 0
                summary_updated_at = 0.0
        disk = self._memory.load(character_id) if self._memory is not None else None
        if session is None and disk:
            history = list(disk.get("history") or [])
            summary = str(disk.get("summary") or "")
            compacted_messages = int(disk.get("compacted_messages") or 0)
            compaction_count = int(disk.get("compaction_count") or 0)
            summary_updated_at = float(disk.get("summary_updated_at") or 0.0)
        updated_at = float((disk or {}).get("updated_at") or 0.0)
        if updated_at <= 0 and session is not None:
            updated_at = summary_updated_at
        return {
            "character": character_id,
            "summary": summary,
            "history": history,
            "history_messages": len(history),
            "turns": len(history) // 2 + compacted_messages // 2,
            "compacted_messages": compacted_messages,
            "compaction_count": compaction_count,
            "memory_chars": len(summary),
            "context_tokens_estimate": context_memory.estimate_tokens(summary)
            + context_memory.estimate_messages_tokens(history),
            "summary_updated_at": summary_updated_at,
            "updated_at": updated_at,
        }

    def update_character_memory_summary(self, character_id: str, text: str) -> dict[str, Any]:
        """Edit a character's long-term summary (applies to live sessions too)."""
        summary = (text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
        now = time.time()
        with self._lock:
            live = self._sessions_for_character_locked(character_id)
            if live:
                for s in live:
                    s.summary = summary
                    s.summary_updated_at = now if summary else 0.0
                    if not summary:
                        s.compacted_messages = 0
                        s.compaction_count = 0
                # The most recently active session is the canonical copy on disk.
                primary = max(live, key=lambda s: s.last_active)
                primary.save_memory()
            elif self._memory is not None:
                data = self._memory.load(character_id) or {}
                self._memory.save(
                    character_id,
                    history=list(data.get("history") or []),
                    summary=summary,
                    compacted_messages=0 if not summary else int(data.get("compacted_messages") or 0),
                    compaction_count=0 if not summary else int(data.get("compaction_count") or 0),
                    summary_updated_at=now if summary else 0.0,
                )
        return self.memory_snapshot(character_id)

    def clear_character_memory(self, character_id: str) -> dict[str, Any]:
        """Wipe everything a character remembers (live sessions + file)."""
        with self._lock:
            for s in self._sessions_for_character_locked(character_id):
                s.history.clear()
                s.summary = ""
                s.compacted_messages = 0
                s.compaction_count = 0
                s.summary_updated_at = 0.0
            if self._memory is not None:
                self._memory.delete(character_id)
        return self.memory_snapshot(character_id)

    def create(self, data: dict[str, Any] | None = None) -> Session:
        data = data or {}
        character = _pick_character(data.get("character"))
        style = resolve_style(data.get("style"))
        lang = data.get("asr_language") or config.ASR_DEFAULT_LANGUAGE
        if lang not in ASR_LANGUAGES:
            lang = "auto"
        session = Session(
            id=uuid.uuid4().hex[:16],
            character=character,
            voice=_pick_voice(data.get("voice"), character),
            style=style,
            tts_enabled=bool(data.get("tts_enabled", True)),
            vision=bool(data.get("vision", False)),
            thinking=bool(data.get("thinking", config.LLM_THINKING_DEFAULT)),
            realtime=bool(data.get("realtime", config.AMBIENT_REALTIME_DEFAULT)),
            asr_language=lang,
            memory_store=self._memory,
        )
        self._restore_memory(session, character)
        with self._lock:
            self._prune_locked()
            self._sessions[session.id] = session
        return session

    def get(self, session_id: str) -> Session | None:
        with self._lock:
            return self._sessions.get(session_id)

    def mark_active(self, session_id: str, active: bool) -> None:
        """Track whether a session currently has a connected WebSocket."""
        with self._lock:
            count = self._active.get(session_id, 0)
            if active:
                self._active[session_id] = count + 1
            elif count <= 1:
                self._active.pop(session_id, None)
            else:
                self._active[session_id] = count - 1

    def character_in_use(self, character_id: str) -> bool:
        """True if a *connected* session currently has this character selected."""
        with self._lock:
            return any(
                self._active.get(sid, 0) > 0 and s.character == character_id
                for sid, s in self._sessions.items()
            )

    def get_or_create(self, session_id: str) -> Session:
        with self._lock:
            s = self._sessions.get(session_id)
            if s:
                return s
            s = Session(
                id=session_id,
                character=DEFAULT_CHARACTER,
                voice=CHARACTERS[DEFAULT_CHARACTER]["default_voice"],
                style="auto",
                tts_enabled=True,
                vision=False,
                thinking=config.LLM_THINKING_DEFAULT,
                realtime=config.AMBIENT_REALTIME_DEFAULT,
                asr_language=config.ASR_DEFAULT_LANGUAGE if config.ASR_DEFAULT_LANGUAGE in ASR_LANGUAGES else "zh",
                memory_store=self._memory,
            )
            self._restore_memory(s, s.character)
            self._sessions[session_id] = s
            return s

    def update(self, session_id: str, patch: dict[str, Any]) -> Session | None:
        with self._lock:
            s = self._sessions.get(session_id)
            if not s:
                return None
            if "character" in patch and patch["character"] in CHARACTERS:
                if patch["character"] != s.character:
                    # Flush the old character's memory, then swap in the new
                    # character's own persisted memory.
                    s.save_memory()
                    s.character = patch["character"]
                    self._restore_memory(s, s.character)
                if "voice" not in patch:
                    s.voice = _character_default_voice(s.character)
            if "voice" in patch and is_valid_voice(patch["voice"]):
                s.voice = patch["voice"]
            if "style" in patch:
                s.style = resolve_style(patch["style"])
            if "tts_enabled" in patch:
                s.tts_enabled = bool(patch["tts_enabled"])
            if "vision" in patch:
                s.vision = bool(patch["vision"])
            if "thinking" in patch:
                s.thinking = bool(patch["thinking"])
            if "realtime" in patch:
                s.realtime = bool(patch["realtime"])
            if "asr_language" in patch and patch["asr_language"] in ASR_LANGUAGES:
                s.asr_language = patch["asr_language"]
            s.last_active = time.time()
            return s

    def drop_voice(self, voice_id: str) -> int:
        """Reset sessions using a voice that no longer exists (deleted clone)."""
        fallback: str | None = None
        with self._lock:
            changed = 0
            for s in self._sessions.values():
                if s.voice != voice_id:
                    continue
                s.voice = _character_default_voice(s.character)
                if s.voice == voice_id:
                    if fallback is None:
                        fallback = config.TTS_DEFAULT_VOICE
                        if not is_valid_voice(fallback):
                            fallback = VOICES[0]["id"]
                    s.voice = fallback
                changed += 1
            return changed

    def reset(self, session_id: str) -> Session | None:
        with self._lock:
            s = self._sessions.get(session_id)
            if s:
                s.history.clear()
                s.ambient_checks = 0
                s.ambient_silent_streak = 0
                s.last_ambient_reply_at = 0.0
                s.last_ambient_text = ""
                s.ambient_fp = None
                s.ambient_last_eval_at = 0.0
                s.ambient_rounds = []
                s.summary = ""
                s.compacted_messages = 0
                s.compaction_count = 0
                s.summary_updated_at = 0.0
                # A fresh conversation also wipes this character's saved memory.
                if self._memory is not None:
                    self._memory.delete(s.character)
                s.last_active = time.time()
            return s

    def _prune_locked(self, max_age: float = 6 * 3600.0) -> None:
        now = time.time()
        stale = [k for k, v in self._sessions.items() if now - v.last_active > max_age]
        for k in stale:
            if not self._sessions[k].history or now - self._sessions[k].last_active > max_age:
                self._sessions.pop(k, None)
