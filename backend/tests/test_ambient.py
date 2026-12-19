"""Unit tests for the ambient frame-change score.

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import base64
import io
import sys
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config  # noqa: E402
from app.main import _frame_change_score, _frame_fingerprint  # noqa: E402


def scene(width: int = 1280, height: int = 720) -> np.ndarray:
    arr = np.zeros((height, width, 3), np.float32)
    yy, xx = np.mgrid[0:height, 0:width]
    arr[..., 0] = 90 + xx / width * 70
    arr[..., 1] = 80 + yy / height * 60
    arr[..., 2] = 100 + xx / width * 50
    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    d = ImageDraw.Draw(im)
    d.rectangle([0, int(height * 0.68), width, height], fill=(70, 55, 45))
    d.rectangle([int(width * 0.1), int(height * 0.2), int(width * 0.3), int(height * 0.6)], fill=(140, 110, 90))
    d.ellipse([int(width * 0.55), int(height * 0.3), int(width * 0.7), int(height * 0.6)], fill=(190, 150, 130))
    return np.asarray(im, np.float32)


def fingerprint(arr: np.ndarray, quality: int = 86) -> np.ndarray:
    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=quality)
    url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    fp = _frame_fingerprint(url)
    assert fp is not None
    return np.asarray(fp, np.float32)


class FrameChangeScoreTests(unittest.TestCase):
    def test_identical_frames_score_zero(self) -> None:
        fp = fingerprint(scene())
        self.assertEqual(_frame_change_score(fp, fp.copy()), 0.0)

    def test_camera_noise_is_ignored(self) -> None:
        base = scene()
        prev = fingerprint(base)
        rng = np.random.default_rng(8)
        for sigma in (4.0, 15.0):
            noisy = base + rng.normal(0, sigma, base.shape).astype(np.float32)
            score = _frame_change_score(fingerprint(noisy), prev)
            self.assertLess(score, config.AMBIENT_CHANGE_THRESHOLD, f"sigma={sigma}")

    def test_small_localized_change_triggers(self) -> None:
        # 60x60 px block on 1280x720 = 0.39% of the frame (smaller than a hand).
        base = scene()
        prev = fingerprint(base)
        changed = base.copy()
        changed[300:360, 600:660] = (230, 190, 170)
        score = _frame_change_score(fingerprint(changed), prev)
        self.assertGreaterEqual(score, config.AMBIENT_CHANGE_THRESHOLD)

    def test_tiny_cursor_sized_change_is_ignored(self) -> None:
        base = scene()
        prev = fingerprint(base)
        changed = base.copy()
        changed[300:320, 600:620] = (250, 250, 250)
        score = _frame_change_score(fingerprint(changed), prev)
        self.assertLess(score, config.AMBIENT_CHANGE_THRESHOLD)

    def test_global_brightness_shift(self) -> None:
        base = scene()
        prev = fingerprint(base)
        cur = fingerprint(base * 1.04)
        score = _frame_change_score(cur, prev)
        self.assertGreaterEqual(score, config.AMBIENT_CHANGE_THRESHOLD)


if __name__ == "__main__":
    unittest.main()


class ContactSheetTests(unittest.TestCase):
    def _sheet_url(self, *, cols=3, rows=2, count=5, header=34, cell=64, header_color=(120, 20, 80), last_color=None):
        width = cols * cell
        height = rows * (cell + header)
        im = Image.new("RGB", (width, height), (12, 10, 18))
        d = ImageDraw.Draw(im)
        for i in range(count):
            col, row = i % cols, i // cols
            x0, y0 = col * cell, row * (cell + header)
            d.rectangle([x0, y0, x0 + cell, y0 + header], fill=header_color)
            shade = 50 + i * 25
            color = last_color if (last_color is not None and i == count - 1) else (shade, 60, 90)
            d.rectangle([x0, y0 + header, x0 + cell, y0 + cell + header], fill=color)
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=88)
        return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")

    def test_extracts_one_fingerprint_per_cell(self) -> None:
        from app.main import _sheet_frame_fingerprints

        url = self._sheet_url()
        fps = _sheet_frame_fingerprints(url, cols=3, rows=2, header_px=34, count=5)
        self.assertEqual(len(fps), 5)
        for fp in fps:
            self.assertIsNotNone(fp)
            self.assertEqual(len(fp), 16 * 16 * 3)

    def test_header_changes_do_not_count_as_scene_change(self) -> None:
        from app.main import _frame_change_score, _sheet_frame_fingerprints

        a = _sheet_frame_fingerprints(
            self._sheet_url(header_color=(120, 20, 80)), cols=3, rows=2, header_px=34, count=5
        )
        b = _sheet_frame_fingerprints(
            self._sheet_url(header_color=(20, 120, 200)), cols=3, rows=2, header_px=34, count=5
        )
        for fa, fb in zip(a, b):
            self.assertLess(_frame_change_score(np.asarray(fa, np.float32), np.asarray(fb, np.float32)), config.AMBIENT_CHANGE_THRESHOLD)

    def test_last_cell_change_is_detected(self) -> None:
        from app.main import _frame_change_score, _sheet_frame_fingerprints

        a = _sheet_frame_fingerprints(self._sheet_url(), cols=3, rows=2, header_px=34, count=5)
        b = _sheet_frame_fingerprints(
            self._sheet_url(last_color=(250, 240, 230)), cols=3, rows=2, header_px=34, count=5
        )
        score = max(
            _frame_change_score(np.asarray(fa, np.float32), np.asarray(fb, np.float32))
            for fa, fb in zip(a, b)
        )
        self.assertGreaterEqual(score, config.AMBIENT_CHANGE_THRESHOLD)

    def test_grid_prompt_mentions_numbering_and_sources(self) -> None:
        from app.main import _build_ambient_messages
        from app.sessions import SessionStore

        session = SessionStore().create()
        messages = _build_ambient_messages(
            session,
            ["data:image/jpeg;base64,AA==", "data:image/jpeg;base64,AA=="],
            check_no=1,
            changed=True,
            frame_diff=0.5,
            interval_ms=1000,
            grid={"cols": 3, "rows": 2, "header_px": 34},
            sources=["camera", "screen"],
            frame_count=5,
        )
        system = messages[0]["content"]
        user_text = next(p["text"] for p in messages[-1]["content"] if p.get("type") == "text")
        self.assertIn("#1", system)
        self.assertIn("#编号", user_text)
        self.assertIn("网格拼图", user_text)
        self.assertIn("3×2", user_text)
        self.assertIn("摄像头（用户本人）", user_text)
        self.assertIn("屏幕分享（用户的屏幕内容）", user_text)
        self.assertIn("共 5 帧", user_text)
