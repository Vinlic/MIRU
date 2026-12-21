"""Unit tests for realtime ambient mode (bypass silence, mandatory reply prompt).

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config  # noqa: E402
from app.main import (  # noqa: E402
    AMBIENT_STORE_USER,
    REALTIME_FALLBACK_LINES,
    _ambient_history_messages,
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


class AmbientHistoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = SessionStore()

    def test_recent_three_rounds_images_restored(self) -> None:
        session = self.store.create({"realtime": True})
        for i in range(5):
            session.history.append({"role": "user", "content": AMBIENT_STORE_USER})
            session.history.append({"role": "assistant", "content": f"reply {i}"})
        rounds = [
            {
                "content": [
                    {"type": "text", "text": f"round {i}"},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,IMG{i}"}},
                ],
                "text": f"reply {i}",
            }
            for i in range(2, 5)
        ]
        session.ambient_rounds = rounds
        ctx = _ambient_history_messages(session)
        user_msgs = [m for m in ctx if m["role"] == "user"]
        self.assertEqual(len(user_msgs), 5)
        # The two oldest keep their text-only placeholder.
        self.assertEqual(user_msgs[0]["content"], AMBIENT_STORE_USER)
        self.assertEqual(user_msgs[1]["content"], AMBIENT_STORE_USER)
        # The last three carry their original multimodal frame content.
        for msg, i in zip(user_msgs[2:], range(2, 5)):
            self.assertIsInstance(msg["content"], list)
            self.assertEqual(msg["content"][0]["text"], f"round {i}")
            self.assertIn(f"IMG{i}", msg["content"][1]["image_url"]["url"])
        assistants = [m["content"] for m in ctx if m["role"] == "assistant"]
        self.assertEqual(assistants, [f"reply {i}" for i in range(5)])

    def test_build_ambient_messages_keeps_history_images(self) -> None:
        session = self.store.create({"realtime": True})
        prior = [
            {"type": "text", "text": "previous observation"},
            {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,OLD"}},
        ]
        session.history.append({"role": "user", "content": AMBIENT_STORE_USER})
        session.history.append({"role": "assistant", "content": "之前的回答"})
        session.ambient_rounds = [{"content": prior, "text": "之前的回答"}]
        messages = _build_ambient_messages(
            session,
            ["data:image/jpeg;base64,NEW"],
            2,
            changed=True,
            frame_diff=0.5,
            realtime=True,
            ctrl_mode="tools",
        )
        history_users = [
            m for m in messages[:-1]
            if m.get("role") == "user" and isinstance(m.get("content"), list)
        ]
        self.assertEqual(len(history_users), 1)
        self.assertIn("OLD", history_users[0]["content"][1]["image_url"]["url"])
        current_content = messages[-1]["content"]
        current_text = next(p["text"] for p in current_content if p.get("type") == "text")
        self.assertIn("最近 1 轮", current_text)
        self.assertIn("NEW", current_content[1]["image_url"]["url"])

    def test_history_rounds_respects_config_and_reset_clears(self) -> None:
        session = self.store.create({"realtime": True})
        session.history.append({"role": "user", "content": AMBIENT_STORE_USER})
        session.history.append({"role": "assistant", "content": "a"})
        session.ambient_rounds = [{"content": [{"type": "text", "text": "old"}]}]
        session.reset_cloth([])
        self.store.reset(session.id)
        self.assertEqual(session.ambient_rounds, [])
        self.assertGreater(config.AMBIENT_HISTORY_ROUNDS, 0)
        self.assertGreaterEqual(config.AMBIENT_REPLY_PAUSE_SECONDS, 0)


if __name__ == "__main__":
    unittest.main()
