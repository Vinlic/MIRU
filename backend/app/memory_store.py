"""Per-character persistent conversation memory.

Every character keeps an independent memory file under ``data/memories``
(``<character_id>.json``) holding the recent verbatim history plus the
structured long-term summary produced by context compaction. The file is read
when a session is created (or switches to that character) and rewritten after
every change, so each character remembers the user across page refreshes and
backend restarts.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any

from . import config

log = logging.getLogger("miru.memory")

FORMAT_VERSION = 1
# Built-in ids (shino, victoria, ...) and imported ones (custom-xxxxxxxx).
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _clean_int(value: Any, default: int = 0) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    return max(0, n)


def _clean_float(value: Any, default: float = 0.0) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return default
    return n if n >= 0 else default


def _clean_history(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    limit = max(4, config.HISTORY_MAX_MESSAGES)
    out: list[dict[str, str]] = []
    for item in raw[-limit:]:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str) or not content:
            continue
        out.append({"role": role, "content": content})
    return out


def _clean_summary(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    s = value.replace("\r\n", "\n").replace("\r", "\n").strip()
    limit = max(1, config.CONTEXT_SUMMARY_MAX_CHARS)
    return s[:limit]


class MemoryStore:
    """Atomic JSON persistence for per-character conversation memory."""

    def __init__(self, directory: Path | str) -> None:
        self.dir = Path(directory)
        self._lock = threading.Lock()

    def _path(self, character_id: str) -> Path | None:
        cid = str(character_id or "")
        if not _ID_RE.fullmatch(cid):
            return None
        return self.dir / f"{cid}.json"

    def load(self, character_id: str) -> dict[str, Any] | None:
        """Return the saved memory for a character, or None if absent/corrupt."""
        path = self._path(character_id)
        if path is None:
            return None
        with self._lock:
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                return None
            except Exception as e:  # noqa: BLE001 - corrupt file: start fresh
                log.warning("failed to read memory for %s (%s); starting fresh", character_id, e)
                return None
        if not isinstance(raw, dict):
            return None
        return {
            "history": _clean_history(raw.get("history")),
            "summary": _clean_summary(raw.get("summary")),
            "compacted_messages": _clean_int(raw.get("compacted_messages")),
            "compaction_count": _clean_int(raw.get("compaction_count")),
            "summary_updated_at": _clean_float(raw.get("summary_updated_at")),
            "updated_at": _clean_float(raw.get("updated_at")),
        }

    def save(
        self,
        character_id: str,
        *,
        history: list[dict[str, Any]],
        summary: str = "",
        compacted_messages: int = 0,
        compaction_count: int = 0,
        summary_updated_at: float = 0.0,
    ) -> bool:
        """Atomically write the character's memory; delete the file when empty."""
        path = self._path(character_id)
        if path is None:
            return False
        clean_history = _clean_history(history)
        clean_summary = _clean_summary(summary)
        now = time.time()
        with self._lock:
            if not clean_history and not clean_summary:
                try:
                    path.unlink()
                except FileNotFoundError:
                    pass
                except OSError as e:
                    log.warning("failed to clear memory for %s: %s", character_id, e)
                    return False
                return True
            if clean_summary:
                updated_at = float(summary_updated_at) if summary_updated_at else now
            else:
                updated_at = 0.0
            payload = {
                "version": FORMAT_VERSION,
                "character": character_id,
                "updated_at": now,
                "summary_updated_at": updated_at,
                "summary": clean_summary,
                "compacted_messages": _clean_int(compacted_messages),
                "compaction_count": _clean_int(compaction_count),
                "history": clean_history,
            }
            try:
                self.dir.mkdir(parents=True, exist_ok=True)
                tmp = path.with_name(path.name + ".tmp")
                tmp.write_text(
                    json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
                )
                os.replace(tmp, path)
            except Exception as e:  # noqa: BLE001 - never break chat on disk errors
                log.warning("failed to save memory for %s: %s", character_id, e)
                return False
        return True

    def delete(self, character_id: str) -> None:
        path = self._path(character_id)
        if path is None:
            return
        with self._lock:
            try:
                path.unlink()
            except FileNotFoundError:
                pass
            except OSError as e:
                log.warning("failed to delete memory for %s: %s", character_id, e)
