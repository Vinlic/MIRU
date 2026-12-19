"""Turn-level streaming guard tests for leaked control prefixes."""
from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import main  # noqa: E402
from app.sessions import SessionStore  # noqa: E402


class TurnGuardTests(unittest.TestCase):
    def setUp(self) -> None:
        self._orig_mode = main.config.AVATAR_CTRL_MODE
        main.config.AVATAR_CTRL_MODE = "tags"

    def tearDown(self) -> None:
        main.config.AVATAR_CTRL_MODE = self._orig_mode

    def _run(self, outputs: list[str], text: str = "你好") -> tuple[list[dict], list[list[dict]], str]:
        store = SessionStore()
        session = store.create({"tts_enabled": False, "thinking": False, "realtime": False})
        events: list[dict] = []
        attempts: list[list[dict]] = []

        async def fake_stream_events(msgs, **kwargs):
            attempts.append(msgs)
            raw = outputs[min(len(attempts) - 1, len(outputs) - 1)]
            for i in range(0, len(raw), 3):
                yield ("content", raw[i : i + 3])

        async def fake_send(ev: dict) -> None:
            events.append(ev)

        orig = main.llm.stream_events
        main.llm.stream_events = fake_stream_events  # type: ignore[method-assign]
        try:
            asyncio.run(
                main._run_turn(
                    fake_send,
                    session,
                    {"type": "chat", "text": text, "speak": False},
                    asyncio.Event(),
                    1,
                )
            )
        finally:
            main.llm.stream_events = orig  # type: ignore[method-assign]
        deltas = "".join(e["text"] for e in events if e["type"] == "delta")
        done = next(e for e in events if e["type"] == "done")
        return events, attempts, deltas + "\n<<DONE>>" + done["message"]["text"]

    def test_observation_frame_leak_after_ctrl_tag_is_retried(self) -> None:
        sample = (
            "观察画面：虚拟手从 #1 到 #5 一直按在我的胸口/胸前位置，手指陷进来了，"
            "姿势没有明显移动——就是在持续触摸。我侧身站着，一只手挡在胸前，"
            "另一只手摊开，像是在躲又像是在邀请。"
        )
        dirty = '<ctrl>{"emotion":"playful","gesture":"wave"}</ctrl>' + sample
        clean = '<ctrl>{"emotion":"shy","gesture":"blush"}</ctrl>别遮啦，让我看看你嘛～'
        events, attempts, text = self._run([dirty, clean])
        self.assertEqual(len(attempts), 2)
        self.assertTrue(any("观察画面" in str(m.get("content", "")) for m in attempts[1]))
        self.assertNotIn("观察画面", text)
        self.assertNotIn("#1", text)
        self.assertIn("别遮啦，让我看看你嘛～", text)
        controls = [e["controls"] for e in events if e["type"] == "avatar"]
        self.assertEqual([c.get("emotion") for c in controls], ["shy"])
        deltas = "".join(e["text"] for e in events if e["type"] == "delta")
        self.assertNotIn("观察画面", deltas)

    def test_observation_leak_without_prefix_is_detected_as_dirty(self) -> None:
        from app import main as m

        raw = "虚拟手从 #1 到 #5 一直按在我的胸口/胸前位置，手指陷进来了。"
        self.assertTrue(m.looks_like_dirty_output(raw))
        is_silent, text, _controls = m._parse_ambient_output(
            '<ctrl>{"emotion":"shy","gesture":"blush"}</ctrl>' + raw
        )
        self.assertFalse(text)



if __name__ == "__main__":
    unittest.main()
