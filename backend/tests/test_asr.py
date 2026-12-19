"""Unit tests for ASR hotword prompt-echo detection."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np  # noqa: E402

from app.asr import (  # noqa: E402
    analyze_audio_activity,
    build_zh_hotwords,
    has_speech_activity,
    is_hotword_hallucination,
    is_prompt_echo,
)

HOTWORDS = build_zh_hotwords("诗乃")


class PromptEchoTests(unittest.TestCase):
    def test_full_hotword_list_is_echo(self) -> None:
        samples = [
            "诗乃、维多、薇塔、薇薇、大肥鱼、Qwen4、Whisper、Qwen3、MIRU、PPT、HR。",
            "诗乃, 维多, 薇塔, 薇薇, 大肥鱼, Qwen4, Whisper, Qwen3, MIRU, PPT, HR.",
            "热词：诗乃、维多、薇塔、薇薇、大肥鱼、Qwen4、Whisper、Qwen3、MIRU、PPT、HR。",
            "诗乃、诗乃、维多、薇塔、薇薇、大肥鱼、Qwen4、Whisper、PPT、HR。",
            "诗乃 维多 薇塔 薇薇 大肥鱼 Qwen4 Whisper PPT HR",
            "MIRU、Qwen3、HR、PPT、Whisper、Qwen4、大肥鱼、薇薇、薇塔、维多、诗乃",
        ]
        for text in samples:
            self.assertTrue(is_prompt_echo(text, HOTWORDS), text)

    def test_real_speech_is_not_echo(self) -> None:
        samples = [
            "诗乃，你能听见我说话吗？",
            "诗乃",
            "诗乃、维多",
            "大肥鱼，你能听见我说话吗？",
            "我在用 Qwen4 和 Whisper 做语音助手。",
            "把这份 PPT 发给 HR。",
            "维多，帮我把明天的闹钟定在七点半。",
            "",
        ]
        for text in samples:
            self.assertFalse(is_prompt_echo(text, HOTWORDS), text)


def make_tone(seconds: float, amp: float = 0.12, sr: int = 16000) -> np.ndarray:
    t = np.arange(int(seconds * sr), dtype=np.float32) / sr
    return (amp * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def make_quiet_clip(
    total_s: float = 1.0,
    burst_s: float = 0.1,
    burst_amp: float = 0.03,
    floor_amp: float = 0.0002,
    sr: int = 16000,
) -> np.ndarray:
    rng = np.random.default_rng(7)
    total = int(total_s * sr)
    burst = int(burst_s * sr)
    clip = rng.normal(0, floor_amp, total).astype(np.float32)
    clip[-burst:] += rng.normal(0, burst_amp, burst).astype(np.float32)
    return clip


class SpeechActivityTests(unittest.TestCase):
    def test_quiet_clip_is_gated_as_silence(self) -> None:
        rng = np.random.default_rng(3)
        quiet = rng.normal(0, 0.001, 16000).astype(np.float32)
        act = analyze_audio_activity(quiet)
        self.assertFalse(has_speech_activity(act))
        self.assertLess(act["rms"], 0.0045)

    def test_brief_noise_burst_in_silence_is_gated(self) -> None:
        # Mostly silence with a 50 ms noise click: no sustained speech.
        clip = make_quiet_clip(total_s=1.0, burst_s=0.05, burst_amp=0.03)
        act = analyze_audio_activity(clip)
        self.assertFalse(has_speech_activity(act))

    def test_clear_speech_activity_passes(self) -> None:
        clip = np.concatenate(
            [np.zeros(8000, np.float32), make_tone(0.6), np.zeros(4800, np.float32)]
        )
        act = analyze_audio_activity(clip)
        self.assertTrue(has_speech_activity(act))
        self.assertGreater(act["peak_frame"], 0.05)
        self.assertGreater(act["active_ratio"], 0.2)

    def test_long_recording_with_short_utterance_passes(self) -> None:
        # A brief real utterance inside a long mostly-silent manual recording.
        clip = np.concatenate(
            [np.zeros(16000 * 3, np.float32), make_tone(0.3), np.zeros(16000 * 3, np.float32)]
        )
        act = analyze_audio_activity(clip)
        self.assertLess(act["active_ratio"], 0.08)
        self.assertTrue(has_speech_activity(act))

    def test_lone_hotword_on_weak_audio_is_dropped(self) -> None:
        weak = analyze_audio_activity(make_quiet_clip(total_s=1.2, burst_s=0.12, burst_amp=0.018))
        self.assertTrue(is_hotword_hallucination("大肥鱼", HOTWORDS, weak))
        self.assertTrue(is_hotword_hallucination("大肥鱼。", HOTWORDS, weak))
        self.assertTrue(is_hotword_hallucination("诗乃、大肥鱼", HOTWORDS, weak))

    def test_clear_hotword_or_longer_speech_is_kept(self) -> None:
        strong = analyze_audio_activity(make_tone(0.9, amp=0.1))
        self.assertFalse(is_hotword_hallucination("大肥鱼", HOTWORDS, strong))
        weak = analyze_audio_activity(make_quiet_clip(total_s=1.2, burst_s=0.12, burst_amp=0.018))
        self.assertFalse(is_hotword_hallucination("大肥鱼，你能听见我说话吗？", HOTWORDS, weak))
        self.assertFalse(is_hotword_hallucination("今天天气不错", HOTWORDS, weak))


if __name__ == "__main__":
    unittest.main()
