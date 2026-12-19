"""Tests for the tool-calling avatar control channel (`AVATAR_CTRL_MODE=tools`)."""
from __future__ import annotations

import asyncio
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import avatar, config, main, persona  # noqa: E402
from app.llm import LLMClient  # noqa: E402
from app.sessions import SessionStore  # noqa: E402


class AvatarToolDefinitionTests(unittest.TestCase):
    def test_schema_and_silent_variant(self) -> None:
        tool = avatar.avatar_control_tool()
        fn = tool["function"]
        self.assertEqual(tool["type"], "function")
        self.assertEqual(fn["name"], "avatar_control")
        props = fn["parameters"]["properties"]
        self.assertIn("emotion", props)
        self.assertIn("gesture", props)
        self.assertIn("body_pos", props)
        self.assertIn("body_rot", props)
        self.assertIn("left_leg", props)
        self.assertIn("right_leg", props)
        self.assertIn("action", props)
        self.assertIn("keyframes", props)
        self.assertIn("left_grip", props)
        self.assertIn("right_grip", props)
        self.assertIn("left_hand_pos", props)
        self.assertIn("right_hand_pos", props)
        self.assertIn("left_hand_ik", props)
        self.assertIn("pingpong", props)
        self.assertIn("stop_motion", props["action"]["enum"])
        stop_tool = avatar.stop_motion_tool()
        self.assertEqual(stop_tool["function"]["name"], "stop_avatar_motion")
        self.assertEqual(props["emotion"]["enum"], avatar.EMOTIONS)
        self.assertNotIn("silent", props)
        ambient = avatar.avatar_control_tool(allow_silent=True)
        self.assertIn("silent", ambient["function"]["parameters"]["properties"])

    def test_parse_tool_call_arguments(self) -> None:
        silent, ctrl = avatar.parse_avatar_tool_call(
            '{"emotion":"shy","intensity":2,"gesture":"blush","head":[99,-99,0],"silent":false}'
        )
        self.assertFalse(silent)
        assert ctrl is not None
        self.assertEqual(ctrl["emotion"], "shy")
        self.assertEqual(ctrl["intensity"], 1.0)
        self.assertEqual(ctrl["gesture"], "blush")
        self.assertEqual(ctrl["head"], [35.0, -25.0, 0.0])
        silent, ctrl = avatar.parse_avatar_tool_call('{"silent": true}')
        self.assertTrue(silent)
        self.assertIsNone(ctrl)
        self.assertEqual(
            avatar.parse_avatar_tool_call('{"emotion":"happy","gesture":"wave"}')[1],
            {"emotion": "happy", "gesture": "wave"},
        )
        self.assertEqual(avatar.parse_avatar_tool_call("not json"), (False, None))
        self.assertEqual(avatar.parse_avatar_tool_call(""), (False, None))

    def test_llm_payload_includes_tools(self) -> None:
        client = LLMClient("http://127.0.0.1:1/v1", "", "m")
        tool = avatar.avatar_control_tool()
        payload = client._payload(
            [{"role": "user", "content": "hi"}], tools=[tool], tool_choice="auto"
        )
        self.assertEqual(payload["tools"], [tool])
        self.assertEqual(payload["tool_choice"], "auto")
        plain = client._payload([{"role": "user", "content": "hi"}])
        self.assertNotIn("tools", plain)
        self.assertNotIn("tool_choice", plain)


class ToolsPromptTests(unittest.TestCase):
    def test_system_prompt_modes(self) -> None:
        tools_prompt = persona.build_system_prompt("shino", ctrl_mode="tools")
        tags_prompt = persona.build_system_prompt("shino", ctrl_mode="tags")
        self.assertIn("avatar_control", tools_prompt)
        self.assertNotIn("<ctrl>", tools_prompt)
        self.assertIn("<ctrl>", tags_prompt)
        self.assertNotIn("avatar_control", tags_prompt)
        self.assertIn("主人个人设定", tools_prompt)
        self.assertIn("left_hand_pos", tools_prompt)
        self.assertIn("left_grip", tools_prompt)


class MotionToolTests(unittest.TestCase):
    def test_action_presets(self) -> None:
        from app import motion

        for name in ("lie_down", "lie_down_right", "sit_down", "kneel", "crouch", "stand_up", "stretch", "spin", "hop", "dance"):
            m = motion.parse_avatar_motion_call(json.dumps({"action": name}))
            self.assertIsNotNone(m, name)
            assert m is not None
            self.assertGreaterEqual(len(m["keyframes"]), 2, name)
            self.assertGreater(m["duration"], 0.3, name)
        lie = motion.parse_avatar_motion_call(json.dumps({"action": "lie_down"}))
        assert lie is not None
        self.assertTrue(lie["hold"])
        last = lie["keyframes"][-1]
        self.assertEqual(last["body_rot"], [0.0, 0.0, 90.0])
        self.assertAlmostEqual(last["body_pos"][1], -0.7)
        self.assertEqual(motion.parse_avatar_motion_call(json.dumps({"action": "躺下"}))["label"], "躺下")
        self.assertEqual(motion.parse_avatar_motion_call(json.dumps({"action": "spin"}))["hold"], False)
        self.assertTrue(motion.parse_avatar_motion_call(json.dumps({"action": "dance"}))["loop"])
        self.assertEqual(motion.parse_avatar_motion_call(json.dumps({"action": "lie_down", "duration": 5}))["duration"], 5.0)
        stop_m = motion.parse_avatar_motion_call(json.dumps({"action": "stop_motion"}))
        self.assertTrue(stop_m["stop"])
        self.assertEqual(stop_m["keyframes"], [])
        self.assertTrue(motion.parse_avatar_motion_call(json.dumps({"action": "删除动画"}))["stop"])
        ping = motion.parse_avatar_motion_call(
            json.dumps(
                {
                    "duration": 2,
                    "pingpong": True,
                    "keyframes": [
                        {"t": 0, "body_pos": [-0.1, 0, 0]},
                        {"t": 1, "body_pos": [0.1, 0, 0]},
                    ],
                }
            )
        )
        self.assertTrue(ping["pingpong"])
        self.assertTrue(ping["loop"])
        self.assertFalse(ping["hold"])

    def test_custom_keyframes_normalized_and_clamped(self) -> None:
        from app import motion

        args = json.dumps(
            {
                "duration": 3,
                "hold": False,
                "keyframes": [
                    {"t": 0},
                    {"t": 0.5, "body_rot": [0, 0, 200], "left_leg": [200, 9, 30, 0]},
                    {"t": 1, "body_rot": [0, 0, 90], "body_pos": [0, -0.7, 0], "right_arm": [120, 10, 20, 30]},
                ],
            }
        )
        m = motion.parse_avatar_motion_call(args)
        assert m is not None
        self.assertEqual(m["duration"], 3.0)
        self.assertFalse(m["hold"])
        kfs = m["keyframes"]
        self.assertEqual(len(kfs), 3)
        self.assertEqual(kfs[1]["body_rot"], [0.0, 0.0, 100.0])
        self.assertEqual(kfs[1]["left_leg"], [125.0, 9.0, 30.0, 0.0])
        self.assertEqual(kfs[2]["body_pos"], [0.0, -0.7, 0.0])
        # Missing t values get evenly spaced; loop clears hold.
        looped = motion.parse_avatar_motion_call(
            json.dumps({"loop": True, "keyframes": [{"body_pos": [0, 0, 0]}, {"body_pos": [0, 0.1, 0]}]})
        )
        assert looped is not None
        self.assertTrue(looped["loop"])
        self.assertFalse(looped["hold"])
        self.assertEqual([k["t"] for k in looped["keyframes"]], [0.0, 1.0])
        self.assertIsNone(motion.parse_avatar_motion_call(json.dumps({"keyframes": [{"t": 0}]})))
        self.assertIsNone(motion.parse_avatar_motion_call(json.dumps({"action": "unknown"})))

    def test_body_control_fields(self) -> None:
        ctrl = avatar.sanitize_controls(
            {
                "body_pos": [9, -9, 0.2],
                "body_rot": [720, -200, 90],
                "left_leg": [999, -99, 999, -99],
                "right_leg": [10, 10, 20, 0],
            }
        )
        self.assertEqual(ctrl["body_pos"], [1.5, -1.1, 0.2])
        self.assertEqual(ctrl["body_rot"], [360.0, -100.0, 90.0])
        self.assertEqual(ctrl["left_leg"], [125.0, -15.0, 145.0, -45.0])
        self.assertEqual(ctrl["right_leg"], [10.0, 10.0, 20.0, 0.0])

    def test_grip_and_hand_ik_fields(self) -> None:
        ctrl = avatar.sanitize_controls(
            {
                "left_grip": 2,
                "right_grip": -1,
                "left_hand_pos": [9, 9, 9],
                "right_hand_pos": [-0.07, 0.19, 0.28],
                "right_hand_ik": 0.5,
            }
        )
        self.assertEqual(ctrl["left_grip"], 1.0)
        self.assertEqual(ctrl["right_grip"], 0.0)
        self.assertEqual(ctrl["left_hand_pos"], [0.75, 0.9, 0.8])
        self.assertEqual(ctrl["left_hand_ik"], 1.0)
        self.assertEqual(ctrl["right_hand_pos"], [-0.07, 0.19, 0.28])
        self.assertEqual(ctrl["right_hand_ik"], 0.5)
        # Keyframes carry the same hand channels and turn IK on automatically.
        from app import motion

        m = motion.parse_avatar_motion_call(json.dumps({
            "duration": 1.5,
            "keyframes": [
                {"t": 0},
                {"t": 1, "left_hand_pos": [0.07, 0.19, 0.28], "right_hand_pos": [-0.07, 0.19, 0.28],
                 "left_grip": 0.6, "right_grip": 0.6},
            ],
        }))
        assert m is not None
        last = m["keyframes"][-1]
        self.assertEqual(last["left_hand_pos"], [0.07, 0.19, 0.28])
        self.assertEqual(last["left_hand_ik"], 1.0)
        self.assertEqual(last["right_hand_ik"], 1.0)
        self.assertEqual(last["left_grip"], 0.6)


class ToolsTurnTests(unittest.TestCase):
    def setUp(self) -> None:
        self._orig_mode = config.AVATAR_CTRL_MODE
        config.AVATAR_CTRL_MODE = "tools"

    def tearDown(self) -> None:
        config.AVATAR_CTRL_MODE = self._orig_mode

    def _run_turn(self, fake_stream, text: str = "你好呀"):
        store = SessionStore()
        session = store.create({"tts_enabled": False, "thinking": False, "realtime": False})
        events: list[dict] = []
        attempts: list[list[dict]] = []

        async def fake_send(ev: dict) -> None:
            events.append(ev)

        orig = main.llm.stream_events
        main.llm.stream_events = fake_stream  # type: ignore[method-assign]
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
        return events, session

    def test_tool_call_then_text(self) -> None:
        calls: list[dict] = []

        async def fake_stream(msgs, **kwargs):
            calls.append({"msgs": msgs, "kwargs": kwargs})
            if kwargs.get("tools") and kwargs.get("tool_choice") != "none":
                self.assertEqual(kwargs["tool_choice"], "auto")
                yield ("tool_call", {
                    "id": "call_1",
                    "name": "avatar_control",
                    "arguments": '{"emotion":"shy","gesture":"blush","intensity":0.8}',
                })
            elif kwargs.get("tool_choice") == "none":
                self.assertEqual(msgs[-1]["role"], "tool")
                self.assertEqual(msgs[-1]["tool_call_id"], "call_1")
                yield ("content", "别遮啦，让我看看你嘛～")
            else:
                raise AssertionError("unexpected non-tool call")

        events, session = self._run_turn(fake_stream)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["kwargs"]["tool_choice"], "auto")
        self.assertEqual(calls[1]["kwargs"]["tool_choice"], "none")
        deltas = "".join(e["text"] for e in events if e["type"] == "delta")
        self.assertEqual(deltas, "别遮啦，让我看看你嘛～")
        controls = [e["controls"] for e in events if e["type"] == "avatar"]
        self.assertEqual(len(controls), 1)
        self.assertEqual(controls[0]["emotion"], "shy")
        self.assertEqual(controls[0]["gesture"], "blush")
        done = next(e for e in events if e["type"] == "done")
        self.assertEqual(done["message"]["text"], "别遮啦，让我看看你嘛～")
        self.assertEqual(session.history[-1]["content"], "别遮啦，让我看看你嘛～")

    def test_tool_call_emits_motion_event_before_text(self) -> None:
        async def fake_stream(msgs, **kwargs):
            if kwargs.get("tool_choice") == "auto":
                yield ("tool_call", {
                    "id": "call_m",
                    "name": "avatar_control",
                    "arguments": '{"emotion":"happy","action":"lie_down","gesture":"relaxed"}',
                })
            else:
                yield ("content", "我躺下啦～")

        events, _session = self._run_turn(fake_stream)
        kinds = [e["type"] for e in events if e["type"] in ("avatar", "motion", "delta")]
        self.assertEqual(kinds, ["avatar", "motion", "delta"])
        motion = next(e["motion"] for e in events if e["type"] == "motion")
        self.assertEqual(motion["label"], "躺下")
        self.assertTrue(motion["hold"])
        self.assertEqual(motion["keyframes"][-1]["body_rot"], [0.0, 0.0, 90.0])
        self.assertEqual(next(e["controls"] for e in events if e["type"] == "avatar")["emotion"], "happy")

    def test_stop_motion_tool_emits_stop_payload(self) -> None:
        seen_tools: list[str] = []

        async def fake_stream(msgs, **kwargs):
            if kwargs.get("tool_choice") == "auto":
                names = [t["function"]["name"] for t in kwargs.get("tools", [])]
                seen_tools.extend(names)
                self.assertIn("stop_avatar_motion", names)
                yield ("tool_call", {
                    "id": "call_stop",
                    "name": "stop_avatar_motion",
                    "arguments": "{}",
                })
            else:
                yield ("content", "好啦，停下来了～")

        events, _session = self._run_turn(fake_stream)
        self.assertIn("stop_avatar_motion", seen_tools)
        motion = next(e["motion"] for e in events if e["type"] == "motion")
        self.assertTrue(motion["stop"])
        self.assertEqual(motion["label"], "停止动画")
        self.assertEqual("".join(e["text"] for e in events if e["type"] == "delta"), "好啦，停下来了～")

    def test_dirty_followup_is_retried_with_tool_prompt(self) -> None:
        calls: list[dict] = []
        dirty = "观察画面：虚拟手从 #1 到 #5 一直按在胸前。"

        async def fake_stream(msgs, **kwargs):
            calls.append({"msgs": msgs, "kwargs": kwargs})
            if kwargs.get("tool_choice") == "auto":
                yield ("tool_call", {
                    "id": f"call_{len(calls)}",
                    "name": "avatar_control",
                    "arguments": '{"emotion":"playful","gesture":"wave"}',
                })
            else:
                if len(calls) <= 2:
                    yield ("content", dirty)
                else:
                    yield ("content", "别遮啦，让我看看你嘛～")

        events, _session = self._run_turn(fake_stream)
        self.assertEqual(len(calls), 4)
        reminder = calls[2]["msgs"][-1]["content"]
        self.assertIn("avatar_control", reminder)
        self.assertIn("观察画面", reminder)
        # Dirty attempt's tool controls must not reach the frontend.
        controls = [e["controls"] for e in events if e["type"] == "avatar"]
        self.assertEqual([c["emotion"] for c in controls], ["playful"])
        deltas = "".join(e["text"] for e in events if e["type"] == "delta")
        self.assertNotIn("观察画面", deltas)
        self.assertEqual(deltas, "别遮啦，让我看看你嘛～")


class ToolsAmbientTests(unittest.TestCase):
    def setUp(self) -> None:
        self._orig_mode = config.AVATAR_CTRL_MODE
        config.AVATAR_CTRL_MODE = "tools"

    def tearDown(self) -> None:
        config.AVATAR_CTRL_MODE = self._orig_mode

    def test_collect_speak_and_silent(self) -> None:
        async def fake_stream(msgs, **kwargs):
            if kwargs.get("tool_choice") == "auto":
                yield ("tool_call", {
                    "id": "call_1",
                    "name": "avatar_control",
                    "arguments": '{"emotion":"shy","gesture":"blush"}',
                })
            else:
                yield ("content", "别遮啦，让我看看你嘛～")

        orig = main.llm.stream_events
        main.llm.stream_events = fake_stream  # type: ignore[method-assign]
        try:
            raw, reasoning, ctrl, silent, motion = asyncio.run(
                main._collect_ambient_response(
                    [{"role": "user", "content": "x"}],
                    max_tokens=100,
                    reasoning_effort="none",
                    thinking_budget=None,
                    cancel_event=asyncio.Event(),
                    tools_mode=True,
                )
            )
        finally:
            main.llm.stream_events = orig  # type: ignore[method-assign]
        self.assertFalse(silent)
        self.assertEqual(raw, "别遮啦，让我看看你嘛～")
        self.assertEqual(ctrl, {"emotion": "shy", "gesture": "blush"})
        self.assertEqual(reasoning, "")
        self.assertIsNone(motion)

        calls = 0

        async def fake_silent(msgs, **kwargs):
            nonlocal calls
            calls += 1
            yield ("tool_call", {"id": "c", "name": "avatar_control", "arguments": '{"silent": true}'})

        main.llm.stream_events = fake_silent  # type: ignore[method-assign]
        try:
            raw2, _r, ctrl2, silent2, motion2 = asyncio.run(
                main._collect_ambient_response(
                    [{"role": "user", "content": "x"}],
                    max_tokens=100,
                    reasoning_effort="none",
                    thinking_budget=None,
                    cancel_event=asyncio.Event(),
                    tools_mode=True,
                )
            )
        finally:
            main.llm.stream_events = orig  # type: ignore[method-assign]
        self.assertTrue(silent2)
        self.assertEqual(ctrl2, None)
        self.assertEqual(calls, 1)
        self.assertIsNone(motion2)

    def test_collect_returns_motion_from_tool_call(self) -> None:
        async def fake_stream(msgs, **kwargs):
            if kwargs.get("tool_choice") == "auto":
                yield ("tool_call", {
                    "id": "call_m",
                    "name": "avatar_control",
                    "arguments": '{"emotion":"happy","action":"lie_down"}',
                })
            else:
                yield ("content", "我躺下啦～")

        orig = main.llm.stream_events
        main.llm.stream_events = fake_stream  # type: ignore[method-assign]
        try:
            raw, _r, ctrl, silent, motion = asyncio.run(
                main._collect_ambient_response(
                    [{"role": "user", "content": "x"}],
                    max_tokens=100,
                    reasoning_effort="none",
                    thinking_budget=None,
                    cancel_event=asyncio.Event(),
                    tools_mode=True,
                )
            )
        finally:
            main.llm.stream_events = orig  # type: ignore[method-assign]
        self.assertEqual(raw, "我躺下啦～")
        self.assertFalse(silent)
        self.assertEqual(ctrl, {"emotion": "happy"})
        assert motion is not None
        self.assertEqual(motion["label"], "躺下")

    def test_ambient_prompts_and_rules(self) -> None:
        session = SessionStore().create({"realtime": False})
        msgs = main._build_ambient_messages(
            session, ["data:image/jpeg;base64,AA=="], 1, changed=True, frame_diff=0.5, ctrl_mode="tools"
        )
        system = msgs[0]["content"]
        user_text = next(p["text"] for p in msgs[-1]["content"] if p.get("type") == "text")
        self.assertIn("avatar_control", system)
        self.assertIn("silent", system)
        self.assertNotIn("<ctrl>", system)
        self.assertNotIn("<silent/>", system)
        self.assertIn("avatar_control", user_text)
        self.assertNotIn("<silent/>", user_text)


if __name__ == "__main__":
    unittest.main()
