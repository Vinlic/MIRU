"""Unit tests for the avatar control-tag stream parser and sanitizer.

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.avatar import (  # noqa: E402
    CtrlStreamParser,
    clean_for_speech,
    dirty_prefix_decision,
    looks_like_dirty_output,
    salvage_clean_answer,
    sanitize_controls,
    sanitize_display_text,
    split_for_tts,
)


def feed_all(raw: str, size: int) -> tuple[str, list[dict]]:
    p = CtrlStreamParser()
    text, ctrls = "", []
    for i in range(0, len(raw), size):
        t, c = p.feed(raw[i : i + size])
        text += t
        ctrls += c
    t, c = p.flush()
    return text + t, ctrls + c


class ParserTests(unittest.TestCase):
    def test_tagged_control_split_across_chunks(self) -> None:
        raw = (
            '<ctrl>{"emotion":"happy","intensity":0.8,"gaze":[0,0],"head":[5,-3,0],'
            '"left_arm":[40,20,10,60],"gesture":"wave"}</ctrl>\n\n'
            "当然开心啦！今天过得怎么样呀？"
        )
        for size in (1, 2, 3, 5, 7, 999):
            text, ctrls = feed_all(raw, size)
            self.assertEqual(text, "当然开心啦！今天过得怎么样呀？", size)
            self.assertEqual(len(ctrls), 1, size)
            self.assertEqual(ctrls[0]["emotion"], "happy")
            self.assertEqual(ctrls[0]["gesture"], "wave")
            self.assertEqual(ctrls[0]["head"], [5.0, -3.0, 0.0])

    def test_think_block_and_multiple_controls(self) -> None:
        raw = '<think>先想想</think><ctrl>{"emotion":"happy"}</ctrl>你好<ctrl>{"gesture":"wave"}</ctrl>！'
        text, ctrls = feed_all(raw, 3)
        self.assertEqual(text, "你好！")
        self.assertEqual(len(ctrls), 2)

    def test_canonical_controls_mid_reply(self) -> None:
        raw = '<ctrl>{"emotion":"happy"}</ctrl>你好<ctrl>{"gesture":"wave"}</ctrl>！'
        for size in (1, 2, 3, 5, 999):
            text, ctrls = feed_all(raw, size)
            self.assertEqual(text, "你好！", size)
            self.assertEqual(len(ctrls), 2, size)
            self.assertEqual(ctrls[0]["emotion"], "happy")
            self.assertEqual(ctrls[1]["gesture"], "wave")

    def test_tool_call_markup_never_leaks(self) -> None:
        samples = [
            (
                '<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>\n\n你好呀！',
                "你好呀！",
            ),
            (
                '<ctrl>{"emotion":"happy"}</ctrl><tool_call>{"name":"x"}</tool_call>今天开心吗？',
                "今天开心吗？",
            ),
            ("先说一句<tool_call>{}</tool_call>然后继续", "先说一句然后继续"),
            ("<tool_call/>你好", "你好"),
            ("</tool_call>你好", "你好"),
            ("<function_call>{\"a\":1}</function_call>好的", "好的"),
            ('<tool_call>{"name":"x","arguments":{}}', ""),
            (
                "<tool_call>\n就这一条翻来覆去看十几遍？你是不是已经决定了，就想等我夸你眼光好～",
                "就这一条翻来覆去看十几遍？你是不是已经决定了，就想等我夸你眼光好～",
            ),
            ("<tool_call>你好</tool_call>", "你好"),
        ]
        for raw, expected in samples:
            for size in (1, 2, 3, 5, 999):
                text, ctrls = feed_all(raw, size)
                self.assertEqual(text, expected, (raw[:24], size, text))
                self.assertNotIn("tool_call", text.lower(), (raw[:24], size, text))
                for leaked in ("<tool_", "</tool", "function_call", "arguments"):
                    self.assertNotIn(leaked, text.lower(), (raw[:24], size, text))


class DirtyOutputTests(unittest.TestCase):
    SAMPLE = (
        "Ctrl tag: emotion thinking, gesture thinking_chin.\n\n"
        "He's still on the same black tulle skirt page, scrolling through product images "
        "showing different angles/layers of the skirt. Same skirt throughout. I should "
        "comment on staying on this one item — he hasn't bought anything else, just keeps "
        "looking at this skirt. Maybe tease that he's decided on it, or wonder why he's "
        "stuck on one item for so long.\n\nKeep under 45 chars, flirty, natural.<tool_call>\n"
        "就这一条翻来覆去看十几遍？你是不是已经决定了，就想等我夸你眼光好～"
    )

    def test_pasted_sample_detected_and_salvaged(self) -> None:
        self.assertTrue(looks_like_dirty_output(self.SAMPLE))
        salv = salvage_clean_answer(self.SAMPLE)
        self.assertEqual(salv, "就这一条翻来覆去看十几遍？你是不是已经决定了，就想等我夸你眼光好～")
        # The parser strips the stray <tool_call> separator but keeps the answer.
        text, ctrls = feed_all(self.SAMPLE, 3)
        self.assertIn("就这一条翻来覆去看十几遍？", text)
        self.assertNotIn("tool_call", text.lower())

    def test_chinese_decision_leak_detected(self) -> None:
        sample = (
            '画面变化：屏幕分享从多列裙子网格变成单列大图，最后出现"当前"标签。'
            "变化不大，且刚说过话，保持安静。"
        )
        self.assertTrue(looks_like_dirty_output(sample))
        self.assertEqual(dirty_prefix_decision("画面变化："), "dirty")
        self.assertEqual(dirty_prefix_decision("画面变化"), "wait")
        self.assertEqual(dirty_prefix_decision("画面挺好看的"), "clean")
        self.assertFalse(looks_like_dirty_output("保持安静，我在旁边陪着你。"))
        self.assertFalse(looks_like_dirty_output("今天天气真不错呀。"))

    def test_observation_frame_leak_detected(self) -> None:
        sample = (
            "观察画面：虚拟手从 #1 到 #5 一直按在我的胸口/胸前位置，手指陷进来了，"
            "姿势没有明显移动——就是在持续触摸。我侧身站着，一只手挡在胸前，"
            "另一只手摊开，像是在躲又像是在邀请。"
        )
        self.assertTrue(looks_like_dirty_output(sample))
        self.assertTrue(looks_like_dirty_output("虚拟手从 #1 到 #5 一直按在胸前。"))
        self.assertTrue(looks_like_dirty_output("第 1 帧到第 5 帧里手没有动。"))
        with_tag = '<ctrl>{"emotion":"shy","gesture":"blush"}</ctrl>' + sample
        self.assertTrue(looks_like_dirty_output(with_tag))
        self.assertEqual(dirty_prefix_decision("观察画面："), "dirty")
        self.assertEqual(dirty_prefix_decision("观察画面 "), "dirty")
        self.assertEqual(dirty_prefix_decision("观察画面"), "wait")
        self.assertEqual(dirty_prefix_decision("观察画"), "wait")
        self.assertEqual(dirty_prefix_decision("观察画面里你的笑容很好看呀"), "clean")
        self.assertFalse(looks_like_dirty_output("观察画面里你的笑容很好看呀。"))
        self.assertFalse(looks_like_dirty_output("画面挺好看的。"))
        # The meta observation is never displayed or spoken.
        self.assertEqual(sanitize_display_text(sample), "")
        self.assertEqual(sanitize_display_text(with_tag), "")
        self.assertEqual(clean_for_speech(sample), "")
        self.assertEqual(salvage_clean_answer(sample), "")
        self.assertEqual(salvage_clean_answer(with_tag), "")
        self.assertEqual(sanitize_display_text("画面观察：她正挥着手。"), "")
        self.assertEqual(sanitize_display_text("观察画面 虚拟手一直放在胸前。"), "")

    def test_clean_outputs_not_dirty(self) -> None:
        clean = '<ctrl>{"emotion":"thinking","gesture":"thinking_chin"}</ctrl>就这一条翻来覆去看十几遍？'
        self.assertFalse(looks_like_dirty_output(clean))
        self.assertFalse(looks_like_dirty_output("你好呀，今天过得怎么样？"))
        self.assertFalse(looks_like_dirty_output("Sure, let me help you with that."))

    def test_prefix_guard_decisions(self) -> None:
        self.assertEqual(dirty_prefix_decision("The user is"), "dirty")
        self.assertEqual(dirty_prefix_decision("<tool_call>"), "dirty")
        self.assertEqual(dirty_prefix_decision("The weather"), "clean")
        self.assertEqual(dirty_prefix_decision("你好呀"), "clean")
        self.assertEqual(dirty_prefix_decision('<ctrl>{"emotion"'), "clean")
        self.assertEqual(dirty_prefix_decision("The"), "wait")
        self.assertEqual(dirty_prefix_decision("<tool"), "wait")


class SanitizerTests(unittest.TestCase):
    def test_aliases_and_clamping(self) -> None:
        c = sanitize_controls(
            {
                "emotion": "Embarrassed",
                "intensity": 5,
                "gaze": [3, -3],
                "head": "10deg",
                "left_arm": {"lift": 200, "front": 10, "out": -99, "bend": 40},
                "right_arm": [30],
                "hips": [5],
                "gesture": "hello",
                "unknown": "ignored",
            }
        )
        self.assertEqual(c["emotion"], "shy")
        self.assertEqual(c["intensity"], 1.0)
        self.assertEqual(c["gaze"], [1.0, -1.0])
        self.assertEqual(c["head"], [10.0, 0.0, 0.0])
        self.assertEqual(c["left_arm"], [130.0, 10.0, -20.0, 40.0])
        self.assertEqual(c["gesture"], "wave")
        self.assertNotIn("unknown", c)

    def test_skirt_lift_gesture_and_aliases(self) -> None:
        self.assertEqual(sanitize_controls({"gesture": "skirt_lift"}), {"gesture": "skirt_lift"})
        for alias in ("curtsy", "lift_skirt", "提裙", "提裙礼", "撩起裙摆"):
            self.assertEqual(sanitize_controls({"gesture": alias}), {"gesture": "skirt_lift"}, alias)

    def test_invalid_values_dropped(self) -> None:
        self.assertEqual(sanitize_controls({"emotion": "??", "gesture": "moonwalk"}), {})
        self.assertEqual(sanitize_controls("nope"), {})


class SpeechTests(unittest.TestCase):
    def test_split_sentences(self) -> None:
        buf = ""
        chunks: list[str] = []
        for piece in (
            "当然开心啦！一打开屏幕就看到你，",
            "感觉整个人都亮起来了～今天过得怎么样呀？",
            "我很好，",
            "谢谢你。",
        ):
            buf += piece
            got, buf = split_for_tts(buf, 64)
            chunks += got
        self.assertEqual(chunks[0], "当然开心啦！")
        self.assertIn("今天过得怎么样呀？", chunks[1])
        self.assertEqual(chunks[-1], "我很好，谢谢你。")
        self.assertEqual(buf, "")

    def test_clean_for_speech(self) -> None:
        s = clean_for_speech("*眨眨眼，歪头看着你* 嗯……你在想什么呢？😊（轻笑）**重点**")
        self.assertEqual(s, "嗯，你在想什么呢？重点")

    def test_clean_for_speech_ellipsis_and_tildes(self) -> None:
        cases = {
            "……": "",
            "……嗯……其实……我有点累……": "嗯，其实，我有点累。",
            "被你发现啦……谢谢你，我会当真的。": "被你发现啦，谢谢你，我会当真的。",
            "当然开心啦～今天过得怎么样？": "当然开心啦，今天过得怎么样？",
            "好呀～～": "好呀。",
            "——真的吗？！……太好了！！！": "真的吗？太好了！",
            "3.5 公里……大概要走 40 分钟。": "3.5 公里，大概要走 40 分钟。",
            "（轻笑）♪": "",
        }
        for raw, expected in cases.items():
            self.assertEqual(clean_for_speech(raw), expected, raw)

    def test_split_does_not_cut_at_ellipsis(self) -> None:
        chunks, rem = split_for_tts("嗯……其实我今天有点累，不太想说话。", 64)
        self.assertEqual(chunks, ["嗯……其实我今天有点累，不太想说话。"])
        self.assertEqual(rem, "")

    def test_sanitize_display_text(self) -> None:
        self.assertEqual(
            sanitize_display_text("*眨眨眼，歪头看着你*\n\n嗯……你在想什么呢？"),
            "嗯……你在想什么呢？",
        )
        self.assertEqual(
            sanitize_display_text("**当然**开心啦～ *笑* 今天过得怎么样？"),
            "当然开心啦～ 今天过得怎么样？",
        )

    def test_sanitize_display_text_strips_thinking_and_tool_markup(self) -> None:
        self.assertEqual(
            sanitize_display_text('ctrl>{"emotion":"playful","gesture":"none"}\n\n[对话内容]'),
            'ctrl>{"emotion":"playful","gesture":"none"}\n\n[对话内容]',
        )
        self.assertEqual(
            sanitize_display_text("<think>先想想该怎么说</think>你好呀"),
            "你好呀",
        )
        self.assertEqual(
            sanitize_display_text("<think>内部思考</think>\n<tool_call>{\"name\":\"x\"}</tool_call>你好\n<tool_call/>世界"),
            "你好\n世界",
        )
        self.assertEqual(clean_for_speech('<think>内部思考</think><tool_call>{"name":"x"}</tool_call>你好'), "你好")


if __name__ == "__main__":
    unittest.main()
