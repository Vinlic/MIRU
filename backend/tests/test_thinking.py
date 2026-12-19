"""Unit tests for per-request thinking parameters and session defaults.

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config  # noqa: E402
from app.llm import LLMClient  # noqa: E402
from app.sessions import SessionStore  # noqa: E402


class ThinkingPayloadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.llm = LLMClient("http://127.0.0.1:1/v1", "", "test-model")
        self.messages = [{"role": "user", "content": "hi"}]

    def test_reasoning_effort_and_budget_are_sent(self) -> None:
        payload = self.llm._payload(
            self.messages, reasoning_effort="low", thinking_budget=160
        )
        self.assertEqual(payload["reasoning_effort"], "low")
        self.assertEqual(payload["thinking_token_budget"], 160)

    def test_thinking_off_sends_none(self) -> None:
        payload = self.llm._payload(self.messages, reasoning_effort="none")
        self.assertEqual(payload["reasoning_effort"], "none")
        self.assertNotIn("thinking_token_budget", payload)

    def test_payload_omits_fields_by_default(self) -> None:
        payload = self.llm._payload(self.messages)
        self.assertNotIn("reasoning_effort", payload)
        self.assertNotIn("thinking_token_budget", payload)


class ThinkingSessionTests(unittest.TestCase):
    def test_session_default_and_toggle(self) -> None:
        store = SessionStore()
        s = store.create()
        self.assertEqual(s.public()["thinking"], config.LLM_THINKING_DEFAULT)
        store.update(s.id, {"thinking": False})
        self.assertFalse(s.public()["thinking"])
        store.update(s.id, {"thinking": True})
        self.assertTrue(s.public()["thinking"])

    def test_session_create_accepts_thinking(self) -> None:
        store = SessionStore()
        s = store.create({"thinking": False})
        self.assertFalse(s.thinking)


if __name__ == "__main__":
    unittest.main()
