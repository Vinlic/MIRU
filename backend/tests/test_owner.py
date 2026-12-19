"""Unit tests for the editable owner profile and prompt injection.

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import owner, persona  # noqa: E402


class OwnerProfileTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.patchers = [
            mock.patch.object(owner, "DATA_DIR", self.dir),
            mock.patch.object(owner, "OWNER_FILE", self.dir / "owner.json"),
            mock.patch.object(owner, "_owner", {"name": "", "profile": ""}),
        ]
        for p in self.patchers:
            p.start()

    def tearDown(self) -> None:
        for p in reversed(self.patchers):
            p.stop()
        self.tmp.cleanup()

    def test_save_load_and_prompt_block(self) -> None:
        out = owner.update_owner({"name": "阿明", "profile": "杭州做设计，养了一只叫年糕的橘猫。"})
        self.assertEqual(out["name"], "阿明")
        saved = json.loads((self.dir / "owner.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["profile"], "杭州做设计，养了一只叫年糕的橘猫。")
        block = owner.prompt_block()
        self.assertIn("最高优先级", block)
        self.assertIn("称呼：阿明", block)
        self.assertIn("年糕", block)
        self.assertIn("一律以这里为准", block)

    def test_clear_removes_file_and_block(self) -> None:
        owner.update_owner({"name": "阿明", "profile": "x"})
        owner.update_owner({"name": "", "profile": ""})
        self.assertEqual(owner.get_owner(), {"name": "", "profile": ""})
        self.assertFalse((self.dir / "owner.json").exists())
        self.assertEqual(owner.prompt_block(), "")

    def test_validation(self) -> None:
        with self.assertRaises(ValueError):
            owner.update_owner({"name": "x" * 30})
        with self.assertRaises(ValueError):
            owner.update_owner({"profile": "x" * 4000})
        with self.assertRaises(ValueError):
            owner.update_owner("bad")

    def test_system_prompt_includes_owner_profile(self) -> None:
        owner.update_owner({"name": "阿明", "profile": "杭州做设计，喜欢冰美式。"})
        prompt = persona.build_system_prompt("shino")
        self.assertIn("主人个人设定（用户本人填写，最高优先级）", prompt)
        self.assertIn("称呼：阿明", prompt)
        self.assertIn("喜欢冰美式", prompt)
        self.assertLess(prompt.index("主人个人设定"), prompt.index("【对话方式】"))

    def test_empty_owner_not_in_prompt(self) -> None:
        prompt = persona.build_system_prompt("shino")
        self.assertNotIn("主人个人设定（用户本人填写", prompt)


if __name__ == "__main__":
    unittest.main()
