"""Tests for stage props (upload / scene / animation tool)."""
from __future__ import annotations

import asyncio
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, main, props  # noqa: E402
from app.sessions import SessionStore  # noqa: E402


def make_binary_stl(triangles: int = 1) -> bytes:
    header = b"test stl".ljust(80, b" ")
    body = struct.pack("<I", triangles) + b"\x00" * (50 * triangles)
    return header + body


class PropsTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.patchers = [
            mock.patch.object(config, "PROPS_DIR", root / "props"),
            mock.patch.object(config, "PROP_FILES_DIR", root / "props" / "files"),
        ]
        for p in self.patchers:
            p.start()

    def tearDown(self) -> None:
        for p in self.patchers:
            p.stop()
        self.tmp.cleanup()

    def add_sample(self, title: str = "小木马", description: str = "一只可以摇摆的玩具") -> dict:
        return props.add_prop("horse.stl", make_binary_stl(2), title, description)

    def place_sample(self, item: dict | None = None) -> dict:
        item = item or self.add_sample()
        inst = {
            "id": "inst-1",
            "prop_id": item["id"],
            "position": [0.7, 0, 0.2],
            "rotation": [0, 0, 0],
            "scale": 1,
            "visible": True,
            "playing": None,
            "play_token": 0,
        }
        props.put_scene({"instances": [inst], "animations": []})
        return inst


class PropsLibraryTests(PropsTestCase):
    def test_upload_requires_title_and_description(self) -> None:
        with self.assertRaises(props.PropError):
            props.add_prop("a.stl", make_binary_stl(), "", "desc")
        with self.assertRaises(props.PropError):
            props.add_prop("a.stl", make_binary_stl(), "title", "  ")
        with self.assertRaises(props.PropError):
            props.add_prop("a.stl", make_binary_stl(), "t" * 41, "desc")
        with self.assertRaises(props.PropError):
            props.add_prop("a.stl", make_binary_stl(), "title", "d" * 501)

    def test_upload_validates_format_and_saves_file(self) -> None:
        with self.assertRaises(props.PropError):
            props.add_prop("a.vrm", make_binary_stl(), "标题", "描述")
        with self.assertRaises(props.PropError):
            props.add_prop("a.stl", b"not an stl", "标题", "描述")
        with self.assertRaises(props.PropError):
            props.add_prop("a.stl", b"", "标题", "描述")
        item = self.add_sample()
        self.assertEqual(item["title"], "小木马")
        self.assertEqual(item["ext"], "stl")
        self.assertEqual(item["url"], f"/prop-files/{item['id']}.stl")
        saved = config.PROP_FILES_DIR / f"{item['id']}.stl"
        self.assertTrue(saved.exists())
        self.assertEqual(len(props.library_view() if hasattr(props, "library_view") else props.catalog()["props"]), 1)
        cat = props.catalog()
        self.assertEqual(cat["props"][0]["id"], item["id"])
        self.assertEqual(cat["instances"], [])
        self.assertEqual(cat["animations"], [])

    def test_obj_and_gltf_validation(self) -> None:
        obj = props.add_prop("m.obj", b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "三角", "一个三角形")
        self.assertEqual(obj["ext"], "obj")
        gltf = json.dumps({"asset": {"version": "2.0"}}).encode("utf-8")
        g = props.add_prop("m.gltf", gltf, "空场景", "glTF 测试")
        self.assertEqual(g["ext"], "gltf")
        with self.assertRaises(props.PropError):
            props.add_prop("m.gltf", b"{}", "坏", "坏")
        glb = b"glTF" + b"\x00" * 16
        item = props.add_prop("m.glb", glb, "GLB", "glb 测试")
        self.assertEqual(item["ext"], "glb")
        with self.assertRaises(props.PropError):
            props.add_prop("m.glb", b"nope", "坏", "坏")

    def test_update_and_delete_prop_cascades(self) -> None:
        item = self.add_sample()
        updated = props.update_prop(item["id"], {"title": "新标题", "description": "新描述"})
        self.assertEqual(updated["title"], "新标题")
        self.place_sample(item)
        props.apply_tool_call(
            {
                "action": "create_animation",
                "prop": "inst-1",
                "name": "往复",
                "duration": 2,
                "loop": True,
                "keyframes": [
                    {"t": 0, "position": [0.7, 0, 0.2]},
                    {"t": 0.5, "position": [1.3, 0, 0.2]},
                    {"t": 1, "position": [0.7, 0, 0.2]},
                ],
            }
        )
        cat = props.delete_prop(item["id"])
        self.assertEqual(cat["props"], [])
        self.assertEqual(cat["instances"], [])
        self.assertEqual(cat["animations"], [])
        self.assertFalse((config.PROP_FILES_DIR / f"{item['id']}.stl").exists())
        with self.assertRaises(props.PropNotFound):
            props.delete_prop(item["id"])


class PropsSceneTests(PropsTestCase):
    def test_put_scene_clamps_and_filters(self) -> None:
        item = self.add_sample()
        out = props.put_scene(
            {
                "instances": [
                    {
                        "id": "inst-1",
                        "prop_id": item["id"],
                        "position": [99, -99, 0.2],
                        "rotation": [0, 9999, 0],
                        "scale": 999,
                        "playing": "anim-missing",
                        "play_token": 3,
                    },
                    {"id": "inst-unknown", "prop_id": "prop-nope", "position": [0, 0, 0]},
                ],
                "animations": [
                    {
                        "id": "anim-1",
                        "name": "测试",
                        "prop": "inst-1",
                        "duration": 999,
                        "loop": True,
                        "keyframes": [
                            {"t": 1, "position": [0, 0, 0], "scale": 99},
                            {"t": -1, "position": [-99, 99, 0], "rotation": [0, 0, 0]},
                        ],
                    },
                    {"id": "anim-orphan", "name": "x", "prop": "inst-none", "keyframes": [{"t": 0, "scale": 1}]},
                ],
            }
        )
        self.assertEqual(len(out["instances"]), 1)
        inst = out["instances"][0]
        self.assertEqual(inst["position"], [2.0, -0.5, 0.2])
        self.assertEqual(inst["rotation"], [0.0, 720.0, 0.0])
        self.assertEqual(inst["scale"], 8.0)
        self.assertIsNone(inst["playing"])
        self.assertEqual(len(out["animations"]), 1)
        anim = out["animations"][0]
        self.assertEqual(anim["duration"], 60.0)
        self.assertEqual([k["t"] for k in anim["keyframes"]], [0.0, 1.0])
        self.assertEqual(anim["keyframes"][0]["position"], [-2.0, 2.5, 0.0])
        self.assertEqual(anim["keyframes"][1]["scale"], 8.0)

    def test_scene_persists_across_reads(self) -> None:
        item = self.add_sample()
        self.place_sample(item)
        view = props.scene_view()
        self.assertEqual(view["instances"][0]["title"], "小木马")
        self.assertEqual(view["instances"][0]["url"], item["url"])
        self.assertTrue(props.has_scene())


class PropsToolTests(PropsTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.item = self.add_sample()
        self.place_sample(self.item)

    def make_anim(self, **extra):
        args = {
            "action": "create_animation",
            "prop": "inst-1",
            "name": "左右往复",
            "duration": 2.4,
            "loop": True,
            "keyframes": [
                {"t": 0, "position": [0.7, 0, 0.2]},
                {"t": 0.5, "position": [1.3, 0, 0.2]},
                {"t": 1, "position": [0.7, 0, 0.2]},
            ],
        }
        args.update(extra)
        return args

    def test_model_cannot_move_rotate_scale_or_reset_prop(self) -> None:
        before = props.scene_view()["instances"][0]
        for args in [
            {"action": "set_transform", "prop": "inst-1", "position": [1, 0.5, 0.1]},
            {"action": "set_transform", "prop": "inst-1", "rotation": [0, 90, 0]},
            {"action": "set_transform", "prop": "inst-1", "scale": 1.5},
            {"action": "reset", "prop": "inst-1"},
            {"action": "reset_prop", "prop": "inst-1"},
            {"action": "move", "prop": "inst-1", "position": [0, 0, 0]},
        ]:
            cmd, res, scene = props.apply_tool_call(args)
            self.assertFalse(res["ok"], args)
            self.assertIsNone(cmd)
            self.assertIn("只负责动画", res["error"])
            inst = scene["instances"][0]
            self.assertEqual(inst["position"], before["position"])
            self.assertEqual(inst["rotation"], before["rotation"])
            self.assertEqual(inst["scale"], before["scale"])
        # Animation creation still resolves a prop by title and uses its current position.
        cmd, res, scene = props.apply_tool_call(
            {
                "action": "create_animation",
                "prop": "小木马",
                "name": "原地摇摆",
                "duration": 2,
                "loop": True,
                "keyframes": [
                    {"t": 0, "position": before["position"]},
                    {"t": 0.5, "position": [before["position"][0] + 0.3, before["position"][1], before["position"][2]]},
                    {"t": 1, "position": before["position"]},
                ],
            }
        )
        self.assertTrue(res["ok"])
        self.assertEqual(cmd["action"], "create_animation")
        self.assertEqual(scene["instances"][0]["position"], before["position"])

    def test_create_play_update_delete_animation(self) -> None:
        cmd, res, scene = props.apply_tool_call(self.make_anim())
        self.assertTrue(res["ok"])
        self.assertTrue(cmd["play"])
        self.assertEqual(cmd["action"], "create_animation")
        anim = scene["animations"][0]
        self.assertEqual(anim["name"], "左右往复")
        self.assertTrue(anim["loop"])
        self.assertEqual(anim["duration"], 2.4)
        self.assertEqual(scene["instances"][0]["playing"], anim["id"])
        self.assertEqual(scene["instances"][0]["play_token"], 1)
        aid = anim["id"]

        # play again bumps token so the frontend restarts playback
        cmd, res, scene = props.apply_tool_call({"action": "play_animation", "animation": "左右往复"})
        self.assertTrue(res["ok"])
        self.assertEqual(scene["instances"][0]["play_token"], 2)

        # update animation by id: rename, change loop/duration/keyframes
        cmd, res, scene = props.apply_tool_call(
            {
                "action": "update_animation",
                "animation": aid,
                "name": "上下往复",
                "loop": False,
                "duration": 3,
                "keyframes": [
                    {"t": 0, "position": [0.7, 0, 0.2]},
                    {"t": 1, "position": [0.7, 0.8, 0.2]},
                ],
            }
        )
        self.assertTrue(res["ok"])
        updated = scene["animations"][0]
        self.assertEqual(updated["name"], "上下往复")
        self.assertFalse(updated["loop"])
        self.assertEqual(updated["duration"], 3.0)
        self.assertEqual(len(updated["keyframes"]), 2)
        self.assertEqual(scene["instances"][0]["play_token"], 3)

        # list reports props and animations
        _, listed, _ = props.apply_tool_call({"action": "list"})
        self.assertTrue(listed["ok"])
        self.assertEqual(listed["props"][0]["id"], "inst-1")
        self.assertEqual(listed["animations"][0]["name"], "上下往复")

        # stop clears playing
        _, res, scene = props.apply_tool_call({"action": "stop_animation", "prop": "inst-1"})
        self.assertTrue(res["ok"])
        self.assertIsNone(scene["instances"][0]["playing"])

        # delete removes the animation
        cmd, res, scene = props.apply_tool_call({"action": "delete_animation", "animation": aid})
        self.assertTrue(res["ok"])
        self.assertEqual(scene["animations"], [])
        self.assertEqual(cmd["animation_id"], aid)
        _, err, _ = props.apply_tool_call({"action": "delete_animation", "animation": aid})
        self.assertFalse(err["ok"])

    def test_create_animation_validation_and_auto_play_false(self) -> None:
        _, err, _ = props.apply_tool_call({"action": "create_animation", "prop": "inst-1", "keyframes": []})
        self.assertFalse(err["ok"])
        _, err2, _ = props.apply_tool_call(
            {"action": "create_animation", "prop": "inst-1", "keyframes": [{"t": 0}]}
        )
        self.assertFalse(err2["ok"])
        cmd, res, scene = props.apply_tool_call(self.make_anim(auto_play=False, name=""))
        self.assertTrue(res["ok"])
        self.assertFalse(cmd["play"])
        self.assertIsNone(scene["instances"][0]["playing"])
        self.assertEqual(scene["animations"][0]["name"], "动画 1")
        _, err3, _ = props.apply_tool_call({"action": "bogus"})
        self.assertFalse(err3["ok"])

    def test_prompt_block_and_tool_schema(self) -> None:
        block = props.prompt_block("tools")
        self.assertIn("【3D 舞台上的道具】", block)
        self.assertIn("小木马", block)
        self.assertIn("一只可以摇摆的玩具", block)
        self.assertIn("prop_control", block)
        self.assertIn("create_animation", block)
        self.assertNotIn("set_transform", block)
        self.assertIn("位置 [0.7, 0, 0.2]", block)
        self.assertIn("由用户在舞台上手动摆放", block)
        tool = props.prop_control_tool()
        fn = tool["function"]
        self.assertEqual(fn["name"], "prop_control")
        props_schema = fn["parameters"]["properties"]
        enum = props_schema["action"]["enum"]
        self.assertNotIn("set_transform", enum)
        self.assertIn("create_animation", enum)
        self.assertIn("update_animation", enum)
        self.assertIn("delete_animation", enum)
        self.assertIn("play_animation", enum)
        self.assertIn("stop_animation", enum)
        self.assertIn("list", enum)
        self.assertNotIn("position", props_schema)
        self.assertNotIn("rotation", props_schema)
        self.assertNotIn("scale", props_schema)
        items = props_schema["keyframes"]["items"]["properties"]
        self.assertIn("position", items)
        self.assertIn("rotation", items)
        self.assertIn("scale", items)
        self.assertIn("小木马", fn["description"])
        self.assertIn("不能修改道具本身的位置", fn["description"])
        self.assertIn("当前位置", fn["description"])

    def test_prompt_block_empty_without_scene(self) -> None:
        props.put_scene({"instances": [], "animations": []})
        self.assertEqual(props.prompt_block("tools"), "")
        self.assertFalse(props.has_scene())


class PropsTurnIntegrationTests(PropsTestCase):
    def setUp(self) -> None:
        super().setUp()
        self._orig_mode = config.AVATAR_CTRL_MODE
        config.AVATAR_CTRL_MODE = "tools"
        # Use an in-memory-only session store so tests never touch real memories.
        self._orig_sessions = main.sessions
        main.sessions = SessionStore()
        self.item = self.add_sample()
        self.place_sample(self.item)

    def tearDown(self) -> None:
        config.AVATAR_CTRL_MODE = self._orig_mode
        main.sessions = self._orig_sessions
        super().tearDown()

    def test_turn_prop_tool_call_reaches_frontend_and_prompt(self) -> None:
        calls: list[dict] = []

        async def fake_stream(msgs, **kwargs):
            calls.append({"msgs": msgs, "kwargs": kwargs})
            names = [t["function"]["name"] for t in kwargs.get("tools") or []]
            self.assertIn("avatar_control", names)
            self.assertIn("prop_control", names)
            if msgs[-1].get("role") == "tool":
                self.assertEqual(msgs[-1]["name"], "prop_control")
                data = json.loads(msgs[-1]["content"])
                self.assertTrue(data["ok"])
                self.assertEqual(data["animation"]["name"], "往复")
                yield ("content", "看，小木马来回动起来啦～")
            else:
                yield (
                    "tool_call",
                    {
                        "id": "call_p",
                        "name": "prop_control",
                        "arguments": json.dumps(
                            {
                                "action": "create_animation",
                                "prop": "inst-1",
                                "name": "往复",
                                "duration": 2,
                                "loop": True,
                                "keyframes": [
                                    {"t": 0, "position": [0.7, 0, 0.2]},
                                    {"t": 0.5, "position": [1.3, 0, 0.2]},
                                    {"t": 1, "position": [0.7, 0, 0.2]},
                                ],
                            }
                        ),
                    },
                )

        store = main.sessions
        session = store.create({"tts_enabled": False, "thinking": False, "realtime": False})
        events: list[dict] = []

        async def fake_send(ev: dict) -> None:
            events.append(ev)

        orig = main.llm.stream_events
        main.llm.stream_events = fake_stream  # type: ignore[method-assign]
        try:
            asyncio.run(
                main._run_turn(
                    fake_send,
                    session,
                    {"type": "chat", "text": "让小木马左右来回动起来", "speak": False, "stage_panel": True},
                    asyncio.Event(),
                    1,
                )
            )
        finally:
            main.llm.stream_events = orig  # type: ignore[method-assign]

        system = calls[0]["msgs"][0]["content"]
        self.assertIn("【3D 舞台上的道具】", system)
        self.assertIn("小木马", system)
        user_content = calls[0]["msgs"][-1]["content"]
        prompt_text = user_content if isinstance(user_content, str) else "".join(
            p.get("text", "") for p in user_content if isinstance(p, dict)
        )
        self.assertIn("你自己与道具", prompt_text)
        prop_events = [e for e in events if e.get("type") == "prop"]
        self.assertEqual(len(prop_events), 1)
        state = prop_events[0]["state"]
        self.assertEqual(len(state["animations"]), 1)
        self.assertEqual(state["instances"][0]["playing"], state["animations"][0]["id"])
        deltas = "".join(e["text"] for e in events if e.get("type") == "delta")
        self.assertIn("小木马", deltas)
        self.assertTrue(any(e.get("type") == "done" for e in events))


    def test_turn_chains_multiple_prop_and_avatar_tool_rounds(self) -> None:
        rounds = {"n": 0}

        async def fake_stream(msgs, **kwargs):
            rounds["n"] += 1
            last = msgs[-1].get("role")
            if rounds["n"] == 1:
                assert last != "tool"
                yield (
                    "tool_call",
                    {
                        "id": "c1",
                        "name": "prop_control",
                        "arguments": json.dumps(
                            {
                                "action": "create_animation",
                                "prop": "inst-1",
                                "name": "往复",
                                "duration": 2,
                                "loop": True,
                                "keyframes": [
                                    {"t": 0, "position": [0.7, 0, 0.2]},
                                    {"t": 0.5, "position": [1.1, 0, 0.2]},
                                    {"t": 1, "position": [0.7, 0, 0.2]},
                                ],
                            }
                        ),
                    },
                )
            elif rounds["n"] == 2:
                assert last == "tool" and "animation" in msgs[-1]["content"]
                yield (
                    "tool_call",
                    {
                        "id": "c2",
                        "name": "prop_control",
                        "arguments": json.dumps(
                            {
                                "action": "update_animation",
                                "animation": "往复",
                                "duration": 3,
                                "loop": False,
                            }
                        ),
                    },
                )
            elif rounds["n"] == 3:
                assert last == "tool" and "animation" in msgs[-1]["content"]
                yield (
                    "tool_call",
                    {
                        "id": "c3",
                        "name": "avatar_control",
                        "arguments": json.dumps({"emotion": "happy", "gesture": "wave"}),
                    },
                )
            else:
                assert last == "tool"
                yield ("content", "好啦，积木开始来回摆动啦～")

        session = main.sessions.create({"tts_enabled": False, "thinking": False, "realtime": False})
        events: list[dict] = []

        async def fake_send(ev: dict) -> None:
            events.append(ev)

        orig = main.llm.stream_events
        main.llm.stream_events = fake_stream  # type: ignore[method-assign]
        try:
            asyncio.run(
                main._run_turn(
                    fake_send,
                    session,
                    {"type": "chat", "text": "做个来回动画再调短一点并播放", "speak": False},
                    asyncio.Event(),
                    2,
                )
            )
        finally:
            main.llm.stream_events = orig  # type: ignore[method-assign]

        prop_events = [e for e in events if e.get("type") == "prop"]
        self.assertEqual(len(prop_events), 2)
        self.assertEqual(prop_events[0]["command"]["action"], "create_animation")
        self.assertEqual(prop_events[1]["command"]["action"], "update_animation")
        final_state = prop_events[1]["state"]
        # The prop's base position is untouched; only the animation changed.
        self.assertEqual(final_state["instances"][0]["position"], [0.7, 0, 0.2])
        self.assertEqual(final_state["animations"][0]["duration"], 3.0)
        self.assertFalse(final_state["animations"][0]["loop"])
        self.assertEqual(final_state["instances"][0]["playing"], final_state["animations"][0]["id"])
        controls = [e for e in events if e.get("type") == "avatar"]
        self.assertTrue(any(e["controls"].get("emotion") == "happy" for e in controls))
        deltas = "".join(e["text"] for e in events if e.get("type") == "delta")
        self.assertIn("积木", deltas)


if __name__ == "__main__":
    unittest.main()
