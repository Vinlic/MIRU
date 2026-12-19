"""Unit tests for TTS pacing helpers (silence trim / tempo normalisation).

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import shutil
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, tts  # noqa: E402


def tone(seconds: float, sr: int = 24000, freq: float = 220.0, amp: float = 0.3) -> np.ndarray:
    t = np.arange(int(sr * seconds), dtype=np.float32) / sr
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


class PacingHelperTests(unittest.TestCase):
    def test_trim_and_shorten_removes_edges_and_long_dead_pause(self) -> None:
        sr = 24000
        audio = np.concatenate(
            [
                np.zeros(int(sr * 0.4), dtype=np.float32),
                tone(0.5, sr),
                np.zeros(int(sr * 0.9), dtype=np.float32),
                tone(0.5, sr),
                np.zeros(int(sr * 0.5), dtype=np.float32),
            ]
        )
        out = tts._trim_and_shorten(audio, sr)
        dur = out.size / sr
        # Original 2.8 s: edges trimmed and the 0.9 s gap capped to ~0.22 s.
        self.assertLess(dur, 2.0)
        self.assertGreater(dur, 1.0)
        self.assertGreater(float(np.max(np.abs(out))), 0.2)

    def test_expected_seconds_and_factor(self) -> None:
        sr = 24000
        normal = tts._pacing_expected_seconds("我等你好久了。", "")
        slow_style = tts._pacing_expected_seconds("我等你好久了。", "请用温柔的语气，语速稍慢")
        self.assertGreater(normal, 0.5)
        self.assertGreater(slow_style, normal)
        audio = tone(3.0, sr)
        self.assertGreater(tts._pacing_factor(audio, sr, "我等你好久了。", ""), 1.5)

    @unittest.skipUnless(shutil.which("ffmpeg") or config.FFMPEG_BIN, "ffmpeg not available")
    def test_apply_atempo_shortens_without_empty_output(self) -> None:
        sr = 24000
        audio = tone(2.0, sr)
        out = tts._apply_atempo(audio, sr, 1.5)
        self.assertGreater(out.size, 0)
        self.assertAlmostEqual(out.size / sr, 2.0 / 1.5, delta=0.15)


if __name__ == "__main__":
    unittest.main()
