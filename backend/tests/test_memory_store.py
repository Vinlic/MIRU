"""Unit tests for per-character persistent conversation memory.

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.memory_store import MemoryStore  # noqa: E402
from app.sessions import SessionStore  # noqa: E402


def make_history(turns: int, prefix: str = "话题") -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for i in range(turns):
        out.append({"role": "user", "content": f"{prefix} {i}：我叫阿明，养了一只橘猫年糕。"})
        out.append({"role": "assistant", "content": f"记住了，{prefix} {i} 的年糕。"})
    return out


class MemoryStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "memories"
        self.store = MemoryStore(self.dir)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_save_and_load_round_trip(self) -> None:
        history = make_history(2)
        ok = self.store.save(
            "shino",
            history=history,
            summary="## 用户画像与偏好\n- 喜欢草莓",
            compacted_messages=4,
            compaction_count=1,
            summary_updated_at=123.5,
        )
        self.assertTrue(ok)
        saved = json.loads((self.dir / "shino.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["character"], "shino")
        self.assertEqual(saved["compacted_messages"], 4)
        self.assertEqual(len(saved["history"]), 4)
        loaded = self.store.load("shino")
        assert loaded is not None
        self.assertEqual(loaded["history"], history)
        self.assertEqual(loaded["summary"], "## 用户画像与偏好\n- 喜欢草莓")
        self.assertEqual(loaded["compacted_messages"], 4)
        self.assertEqual(loaded["compaction_count"], 1)
        self.assertEqual(loaded["summary_updated_at"], 123.5)
        self.assertGreater(loaded["updated_at"], 0)

    def test_missing_or_corrupt_file_loads_none(self) -> None:
        self.assertIsNone(self.store.load("shino"))
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / "vivi.json").write_text("{not json", encoding="utf-8")
        self.assertIsNone(self.store.load("vivi"))

    def test_load_sanitizes_bad_entries(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / "vivi.json").write_text(
            json.dumps(
                {
                    "history": [
                        {"role": "user", "content": "你好"},
                        {"role": "system", "content": "丢弃"},
                        {"role": "assistant", "content": 123},
                        "junk",
                        {"role": "assistant", "content": "嗨"},
                    ],
                    "summary": 42,
                    "compacted_messages": -3,
                }
            ),
            encoding="utf-8",
        )
        loaded = self.store.load("vivi")
        assert loaded is not None
        self.assertEqual(
            loaded["history"],
            [{"role": "user", "content": "你好"}, {"role": "assistant", "content": "嗨"}],
        )
        self.assertEqual(loaded["summary"], "")
        self.assertEqual(loaded["compacted_messages"], 0)

    def test_invalid_character_id_is_ignored(self) -> None:
        self.assertFalse(self.store.save("../evil", history=make_history(1)))
        self.assertIsNone(self.store.load("../evil"))
        self.assertIsNone(self.store.load("has space"))

    def test_save_empty_memory_removes_file(self) -> None:
        self.store.save("shino", history=make_history(1))
        self.assertTrue((self.dir / "shino.json").exists())
        self.store.save("shino", history=[], summary="")
        self.assertFalse((self.dir / "shino.json").exists())

    def test_delete(self) -> None:
        self.store.save("shino", history=make_history(1))
        self.store.delete("shino")
        self.assertFalse((self.dir / "shino.json").exists())
        self.store.delete("shino")  # idempotent


class PerCharacterSessionMemoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "memories"
        self.memory = MemoryStore(self.dir)
        self.store = SessionStore(memory_store=self.memory)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_each_character_has_independent_persistent_memory(self) -> None:
        shino = self.store.create({"character": "shino"})
        shino.history = make_history(1, "诗乃")
        shino.summary = "## 用户画像与偏好\n- 诗乃记得草莓"
        shino.compacted_messages = 2
        shino.compaction_count = 1
        shino.save_memory()

        vivi = self.store.create({"character": "vivi"})
        # A different character starts with its own (empty) memory.
        self.assertEqual(vivi.history, [])
        self.assertEqual(vivi.summary, "")
        vivi.history = make_history(1, "薇薇")
        vivi.summary = "## 用户画像与偏好\n- 薇薇记得橘子"
        vivi.save_memory()

        # Simulate a backend restart: brand-new store instance, same directory.
        restarted = SessionStore(memory_store=MemoryStore(self.dir))
        shino2 = restarted.create({"character": "shino"})
        vivi2 = restarted.create({"character": "vivi"})
        self.assertEqual(shino2.history, make_history(1, "诗乃"))
        self.assertIn("草莓", shino2.summary)
        self.assertEqual(shino2.compacted_messages, 2)
        self.assertEqual(shino2.public()["turns"], 2)
        self.assertEqual(vivi2.history, make_history(1, "薇薇"))
        self.assertIn("橘子", vivi2.summary)
        self.assertNotIn("草莓", vivi2.summary)

    def test_switching_character_loads_that_characters_memory(self) -> None:
        shino = self.store.create({"character": "shino"})
        shino.history = make_history(1, "诗乃")
        shino.save_memory()

        victoria = self.store.create({"character": "victoria"})
        victoria.history = make_history(1, "维多")
        victoria.save_memory()

        # A session switched to another character swaps in that character's memory.
        switched = self.store.create({"character": "shino"})
        self.assertEqual(switched.history, make_history(1, "诗乃"))
        updated = self.store.update(switched.id, {"character": "victoria"})
        assert updated is not None
        self.assertEqual(updated.character, "victoria")
        self.assertEqual(updated.history, make_history(1, "维多"))

        # And switching back restores the original memory.
        updated = self.store.update(switched.id, {"character": "shino"})
        assert updated is not None
        self.assertEqual(updated.history, make_history(1, "诗乃"))

    def test_reset_clears_only_that_characters_persisted_memory(self) -> None:
        shino = self.store.create({"character": "shino"})
        shino.history = make_history(1, "诗乃")
        shino.summary = "旧摘要"
        shino.save_memory()
        vivi = self.store.create({"character": "vivi"})
        vivi.history = make_history(1, "薇薇")
        vivi.save_memory()

        self.store.reset(shino.id)
        self.assertFalse((self.dir / "shino.json").exists())
        self.assertTrue((self.dir / "vivi.json").exists())
        # A fresh session for the reset character is empty, vivi still remembers.
        self.assertEqual(self.store.create({"character": "shino"}).history, [])
        self.assertEqual(self.store.create({"character": "vivi"}).history, make_history(1, "薇薇"))

    def test_character_memory_snapshot_edit_and_clear(self) -> None:
        session = self.store.create({"character": "shino"})
        session.history = make_history(1, "诗乃")
        session.summary = "## 用户画像与偏好\n- 旧摘要：草莓"
        session.compacted_messages = 4
        session.compaction_count = 1
        session.save_memory()

        snap = self.store.memory_snapshot("shino")
        self.assertEqual(snap["summary"], session.summary)
        self.assertEqual(snap["history"], make_history(1, "诗乃"))
        self.assertEqual(snap["history_messages"], 2)
        self.assertEqual(snap["turns"], 3)
        self.assertEqual(snap["compacted_messages"], 4)
        self.assertEqual(snap["compaction_count"], 1)
        self.assertEqual(snap["memory_chars"], len(session.summary))
        self.assertGreater(snap["context_tokens_estimate"], 0)
        self.assertGreater(snap["updated_at"], 0)

        # Editing the summary applies to the live session and to disk.
        updated = self.store.update_character_memory_summary("shino", "新的摘要")
        self.assertEqual(updated["summary"], "新的摘要")
        self.assertEqual(session.summary, "新的摘要")
        on_disk = self.memory.load("shino")
        assert on_disk is not None
        self.assertEqual(on_disk["summary"], "新的摘要")
        self.assertEqual(on_disk["compacted_messages"], 4)
        self.assertEqual(on_disk["history"], make_history(1, "诗乃"))

        # Clearing removes both recent history and summary (live + file).
        cleared = self.store.clear_character_memory("shino")
        self.assertEqual(cleared["summary"], "")
        self.assertEqual(cleared["history"], [])
        self.assertEqual(cleared["history_messages"], 0)
        self.assertEqual(session.history, [])
        self.assertEqual(session.summary, "")
        self.assertEqual(session.compacted_messages, 0)
        self.assertIsNone(self.memory.load("shino"))

    def test_character_memory_snapshot_reads_disk_without_live_session(self) -> None:
        session = self.store.create({"character": "vivi"})
        session.history = make_history(1, "薇薇")
        session.summary = "薇薇的摘要"
        session.compacted_messages = 2
        session.compaction_count = 1
        session.save_memory()

        fresh = SessionStore(memory_store=MemoryStore(self.dir))
        snap = fresh.memory_snapshot("vivi")
        self.assertEqual(snap["summary"], "薇薇的摘要")
        self.assertEqual(snap["history"], make_history(1, "薇薇"))
        self.assertEqual(snap["compacted_messages"], 2)
        self.assertEqual(snap["compaction_count"], 1)

        # Editing without a live session updates the file and resets counts
        # when the summary is emptied.
        updated = fresh.update_character_memory_summary("vivi", "")
        self.assertEqual(updated["summary"], "")
        self.assertEqual(updated["compacted_messages"], 0)
        self.assertEqual(updated["compaction_count"], 0)
        self.assertEqual(updated["history"], make_history(1, "薇薇"))

    def test_forget_character_and_no_store_session(self) -> None:
        s = self.store.create({"character": "vivi"})
        s.history = make_history(1)
        s.save_memory()
        self.assertTrue((self.dir / "vivi.json").exists())
        self.store.forget_character("vivi")
        self.assertFalse((self.dir / "vivi.json").exists())

        # In-memory-only sessions (no store configured) never touch disk.
        plain = SessionStore().create({"character": "shino"})
        plain.history = make_history(1)
        plain.save_memory()
        self.assertEqual(SessionStore().create({"character": "shino"}).history, [])


class TurnPersistenceTests(unittest.TestCase):
    def test_finished_turn_is_saved_and_reloaded(self) -> None:
        from app import config, main

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        directory = Path(tmp.name) / "memories"
        store = SessionStore(memory_store=MemoryStore(directory))
        session = store.create(
            {"character": "vivi", "tts_enabled": False, "thinking": False, "realtime": False}
        )

        async def fake_stream(msgs, **kwargs):
            yield ("content", "记住啦，你喜欢草莓。")

        async def fake_send(ev: dict) -> None:
            pass

        orig_stream = main.llm.stream_events
        orig_mode = config.AVATAR_CTRL_MODE
        config.AVATAR_CTRL_MODE = "tags"
        main.llm.stream_events = fake_stream  # type: ignore[method-assign]
        try:
            asyncio.run(
                main._run_turn(
                    fake_send,
                    session,
                    {"type": "chat", "text": "我最喜欢草莓了", "speak": False},
                    asyncio.Event(),
                    1,
                )
            )
        finally:
            main.llm.stream_events = orig_stream  # type: ignore[method-assign]
            config.AVATAR_CTRL_MODE = orig_mode

        loaded = MemoryStore(directory).load("vivi")
        assert loaded is not None
        self.assertEqual([m["role"] for m in loaded["history"]], ["user", "assistant"])
        self.assertEqual(loaded["history"][0]["content"], "我最喜欢草莓了")
        self.assertIn("草莓", loaded["history"][1]["content"])

        # A brand-new session for the same character restores the conversation.
        restored = SessionStore(memory_store=MemoryStore(directory)).create({"character": "vivi"})
        self.assertEqual(restored.history, loaded["history"])
        self.assertEqual(restored.public()["history_messages"], 2)

        # Switching the session to another character swaps in that character's
        # (empty) memory, and switching back restores vivi's conversation.
        updated = store.update(session.id, {"character": "shino"})
        assert updated is not None
        self.assertEqual(updated.history, [])
        updated = store.update(session.id, {"character": "vivi"})
        assert updated is not None
        self.assertEqual(updated.history, loaded["history"])


if __name__ == "__main__":
    unittest.main()
