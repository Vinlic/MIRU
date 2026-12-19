"""Unit tests for the pi-style context compaction / long-term memory summary.

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, context  # noqa: E402
from app.sessions import SessionStore  # noqa: E402

SUMMARY_TEXT = context.SUMMARY_TEMPLATE.replace("(暂无)", "喜欢草莓")


class FakeLLM:
    def __init__(self, reply: str = SUMMARY_TEXT, fail: bool = False) -> None:
        self.reply = reply
        self.fail = fail
        self.calls: list[tuple[list[dict], dict]] = []

    async def stream_chat(self, messages, **overrides):  # type: ignore[override]
        self.calls.append((messages, overrides))
        if self.fail:
            raise RuntimeError("boom")
        mid = max(1, len(self.reply) // 2)
        yield self.reply[:mid]
        yield self.reply[mid:]


def make_history(turns: int) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for i in range(turns):
        out.append({"role": "user", "content": f"用户第 {i} 句：我喜欢的东西是草莓，编号 {i}。"})
        out.append({"role": "assistant", "content": f"助手第 {i} 句：我记住了你说的编号 {i}。"})
    return out


class ContextWindowParseTests(unittest.TestCase):
    def test_parse_context_window_labels(self) -> None:
        self.assertEqual(config._parse_context_tokens("16K"), 16384)
        self.assertEqual(config._parse_context_tokens("64k"), 65536)
        self.assertEqual(config._parse_context_tokens("256K"), 262144)
        self.assertEqual(config._parse_context_tokens("1M"), 1_000_000)
        self.assertEqual(config._parse_context_tokens("1024K"), 1_048_576)
        self.assertEqual(config._parse_context_tokens("65536"), 65536)
        self.assertEqual(config._parse_context_tokens("bogus"), 0)


class ContextHelperTests(unittest.TestCase):
    def test_token_estimate_grows_with_text(self) -> None:
        self.assertGreater(context.estimate_tokens("你好世界" * 10), context.estimate_tokens("你好"))
        self.assertGreater(context.estimate_tokens("hello world " * 10), context.estimate_tokens("hi"))
        self.assertEqual(context.estimate_tokens(""), 0)

    def test_render_transcript_labels(self) -> None:
        rendered = context.render_transcript(
            [
                {"role": "user", "content": "今天好累"},
                {"role": "assistant", "content": "辛苦啦"},
                {"role": "user", "content": "（系统自动观察：用户没有发言）"},
            ]
        )
        self.assertIn("[用户] 今天好累", rendered)
        self.assertIn("[助手] 辛苦啦", rendered)
        self.assertIn("[自动观察]", rendered)

    def test_cut_point_aligns_to_user_and_respects_budget(self) -> None:
        history = make_history(10)  # 20 messages
        cut = context.find_compaction_cut(history, keep_recent_tokens=120, keep_recent_messages=4)
        self.assertGreater(cut, 0)
        self.assertEqual(history[cut]["role"], "user")
        suffix = history[cut:]
        self.assertLessEqual(len(suffix), 4)

    def test_cut_point_token_budget(self) -> None:
        history = make_history(60)  # 120 messages, each ~20-30 tokens
        cut = context.find_compaction_cut(history, keep_recent_tokens=200, keep_recent_messages=999)
        self.assertGreater(cut, 0)
        self.assertEqual(history[cut]["role"], "user")
        self.assertGreater(cut, len(history) - 30)

    def test_summary_prompt_includes_previous_summary(self) -> None:
        messages = context.build_summary_messages(
            "## 用户画像与偏好\n- 喜欢草莓", make_history(2)
        )
        self.assertEqual(messages[0]["role"], "system")
        self.assertIn("<previous-summary>", messages[1]["content"])
        self.assertIn("喜欢草莓", messages[1]["content"])
        self.assertIn("<conversation>", messages[1]["content"])
        self.assertIn("[用户] 用户第 0 句", messages[1]["content"])
        self.assertIn("[助手] 助手第 0 句", messages[1]["content"])

    def test_summary_prompt_block_empty_or_filled(self) -> None:
        self.assertEqual(context.summary_prompt_block(""), "")
        block = context.summary_prompt_block("## 用户画像与偏好\n- 喜欢草莓")
        self.assertIn("长期记忆摘要", block)
        self.assertIn("喜欢草莓", block)


class CompactionTests(unittest.IsolatedAsyncioTestCase):
    async def test_compacts_old_turns_and_keeps_recent(self) -> None:
        store = SessionStore()
        session = store.create()
        session.history = make_history(6)  # 12 messages
        llm = FakeLLM()
        with mock.patch.object(config, "CONTEXT_TRIGGER_TOKENS", 10**9), mock.patch.object(
            config, "CONTEXT_TRIGGER_MESSAGES", 8
        ), mock.patch.object(config, "CONTEXT_KEEP_RECENT_MESSAGES", 4), mock.patch.object(
            config, "CONTEXT_KEEP_RECENT_TOKENS", 10**9
        ):
            changed = await context.maybe_compact(session, llm)
        self.assertTrue(changed)
        self.assertEqual(session.compacted_messages, 8)
        self.assertEqual(session.compaction_count, 1)
        self.assertEqual(len(session.history), 4)
        self.assertEqual(session.history[0]["role"], "user")
        self.assertIn("喜欢草莓", session.summary)
        self.assertEqual(len(llm.calls), 1)
        _messages, overrides = llm.calls[0]
        self.assertEqual(overrides.get("reasoning_effort"), "none")
        self.assertEqual(overrides.get("max_tokens"), config.CONTEXT_SUMMARY_MAX_TOKENS)

    async def test_second_compaction_folds_previous_summary(self) -> None:
        store = SessionStore()
        session = store.create()
        session.history = make_history(6)
        session.summary = "## 用户画像与偏好\n- 旧摘要：喜欢草莓"
        llm = FakeLLM()
        with mock.patch.object(config, "CONTEXT_TRIGGER_TOKENS", 10**9), mock.patch.object(
            config, "CONTEXT_TRIGGER_MESSAGES", 8
        ), mock.patch.object(config, "CONTEXT_KEEP_RECENT_MESSAGES", 4), mock.patch.object(
            config, "CONTEXT_KEEP_RECENT_TOKENS", 10**9
        ):
            self.assertTrue(await context.maybe_compact(session, llm))
        prompt = llm.calls[0][0][1]["content"]
        self.assertIn("<previous-summary>", prompt)
        self.assertIn("旧摘要：喜欢草莓", prompt)

    async def test_no_compaction_below_threshold(self) -> None:
        store = SessionStore()
        session = store.create()
        session.history = make_history(2)
        llm = FakeLLM()
        self.assertFalse(await context.maybe_compact(session, llm))
        self.assertEqual(len(llm.calls), 0)
        self.assertEqual(len(session.history), 4)
        self.assertEqual(session.summary, "")

    async def test_failure_keeps_existing_history_and_summary(self) -> None:
        store = SessionStore()
        session = store.create()
        session.history = make_history(6)
        session.summary = "旧摘要"
        llm = FakeLLM(fail=True)
        with mock.patch.object(config, "CONTEXT_TRIGGER_TOKENS", 10**9), mock.patch.object(
            config, "CONTEXT_TRIGGER_MESSAGES", 8
        ), mock.patch.object(config, "CONTEXT_KEEP_RECENT_MESSAGES", 4), mock.patch.object(
            config, "CONTEXT_KEEP_RECENT_TOKENS", 10**9
        ):
            changed = await context.maybe_compact(session, llm)
        self.assertFalse(changed)
        self.assertEqual(session.summary, "旧摘要")
        self.assertEqual(len(session.history), 12)
        self.assertEqual(session.compacted_messages, 0)

    async def test_hard_limit_drops_oldest_turns_safely(self) -> None:
        store = SessionStore()
        session = store.create()
        session.history = make_history(10)
        with mock.patch.object(config, "HISTORY_MAX_MESSAGES", 4):
            changed = context.enforce_hard_limit(session)
        self.assertTrue(changed)
        self.assertLessEqual(len(session.history), 4)
        self.assertEqual(session.history[0]["role"], "user")

    async def test_public_session_includes_context_stats(self) -> None:
        store = SessionStore()
        session = store.create()
        session.history = make_history(1)
        session.summary = "## 用户画像与偏好\n- 喜欢草莓"
        pub = session.public()
        self.assertEqual(pub["history_messages"], 2)
        self.assertEqual(pub["memory_chars"], len(session.summary))
        self.assertEqual(pub["memory_summary"], session.summary)
        self.assertGreater(pub["context_tokens_estimate"], 0)


if __name__ == "__main__":
    unittest.main()
