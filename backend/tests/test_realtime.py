"""Unit tests for realtime ambient mode (bypass silence, mandatory reply prompt).

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.main import (  # noqa: E402
    REALTIME_FALLBACK_LINES,
    _build_ambient_messages,
)
from app.sessions import SessionStore  # noqa: E402

DUMMY_IMAGE = "data:image/jpeg;base64,AA=="


def _texts(messages: list[dict]) -> tuple[str, str]:
    system = messages[0]["content"]
    content = messages[-1]["content"]
    user_text = next(part["text"] for part in content if part.get("type") == "text")
    return system, user_text


class RealtimePromptTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = SessionStore()

    def test_realtime_prompt_forbids_silence(self) -> None:
        session = self.store.create({"realtime": True})
        messages = _build_ambient_messages(
            session, [DUMMY_IMAGE] * 2, 1, changed=False, frame_diff=0.0, realtime=True, ctrl_mode="tags"
        )
        system, user_text = _texts(messages)
        self.assertIn("实时观察模式", system)
        self.assertIn("必须开口回应", system)
        self.assertIn("不要输出 <silent/>", system)
        self.assertIn("现在是实时模式", user_text)
        self.assertIn("必须回复", user_text)
        self.assertNotIn("或只输出 <silent/>", user_text)
        self.assertNotIn("请保持安静", user_text)

    def test_normal_prompt_allows_silence(self) -> None:
        session = self.store.create({"realtime": False})
        messages = _build_ambient_messages(
            session, [DUMMY_IMAGE] * 2, 1, changed=False, frame_diff=0.0, realtime=False, ctrl_mode="tags"
        )
        system, user_text = _texts(messages)
        self.assertIn("自动观察模式", system)
        self.assertNotIn("实时观察模式", system)
        self.assertIn("或只输出 <silent/>", user_text)
        self.assertNotIn("现在是实时模式", user_text)

    def test_tools_prompts_use_avatar_control_tool(self) -> None:
        session = self.store.create({"realtime": True})
        messages = _build_ambient_messages(
            session, [DUMMY_IMAGE] * 2, 1, changed=True, frame_diff=0.5, realtime=True, ctrl_mode="tools"
        )
        system, user_text = _texts(messages)
        self.assertIn("avatar_control", system)
        self.assertIn("avatar_control", user_text)
        self.assertNotIn("<ctrl>", system)
        self.assertNotIn("<silent/>", system)
        self.assertNotIn("<ctrl>", user_text)
        self.assertNotIn("<silent/>", user_text)
        self.assertIn("不能保持安静", system)
        self.assertIn("实时模式", user_text)

    def test_tools_non_realtime_prompt_offers_silent_tool(self) -> None:
        session = self.store.create({"realtime": False})
        messages = _build_ambient_messages(
            session, [DUMMY_IMAGE] * 2, 1, changed=False, frame_diff=0.0, realtime=False, ctrl_mode="tools"
        )
        system, user_text = _texts(messages)
        self.assertIn("avatar_control", system)
        self.assertIn("silent", system)
        self.assertIn("avatar_control", user_text)
        self.assertIn("silent", user_text)
        self.assertNotIn("<ctrl>", system)
        self.assertNotIn("<silent/>", system)
        self.assertNotIn("<silent/>", user_text)

    def test_fallback_lines_exist(self) -> None:
        self.assertGreaterEqual(len(REALTIME_FALLBACK_LINES), 2)
        self.assertTrue(all(line.strip() for line in REALTIME_FALLBACK_LINES))


class RealtimeSessionTests(unittest.TestCase):
    def test_session_default_and_toggle(self) -> None:
        store = SessionStore()
        session = store.create()
        self.assertFalse(session.public()["realtime"])
        store.update(session.id, {"realtime": True})
        self.assertTrue(session.public()["realtime"])
        store.update(session.id, {"realtime": False})
        self.assertFalse(session.public()["realtime"])
        self.assertFalse(store.create({"realtime": False}).public()["realtime"])


if __name__ == "__main__":
    unittest.main()
