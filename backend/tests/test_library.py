"""Unit tests for the character library (manual VRM import + cloth profiles).

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, library, persona, sessions  # noqa: E402


def make_glb(gltf: dict) -> bytes:
    raw = json.dumps(gltf).encode("utf-8")
    raw += b" " * ((4 - len(raw) % 4) % 4)
    total = 12 + 8 + len(raw)
    return b"glTF" + struct.pack("<II", 2, total) + struct.pack("<II", len(raw), 0x4E4F534A) + raw


VALID_VRM_GLB = make_glb({"asset": {"version": "2.0"}, "extensionsUsed": ["VRMC_vrm"], "extensions": {"VRMC_vrm": {"specVersion": "1.0"}}})
VALID_VRM0_GLB = make_glb({"asset": {"version": "2.0"}, "extensionsUsed": ["VRM"], "extensions": {"VRM": {"specVersion": "0.0"}}})


class FakeUpload:
    def __init__(self, filename: str, data: bytes) -> None:
        self.filename = filename
        self._data = data

    async def read(self, size: int = -1) -> bytes:
        if not self._data:
            return b""
        chunk = self._data[:size]
        self._data = self._data[size:]
        return chunk


def png_data_url() -> str:
    buf = io.BytesIO()
    Image.new("RGB", (64, 70), (180, 120, 160)).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


class LibraryTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.chars_backup = dict(persona.CHARACTERS)
        self.patchers = [
            mock.patch.object(config, "IMPORT_TMP_DIR", root / "imports"),
            mock.patch.object(config, "USER_MODELS_DIR", root / "models"),
            mock.patch.object(config, "CLOTH_PROFILES_DIR", root / "cloth-profiles"),
            mock.patch.object(config, "IMPORT_MAX_MB", 5),
            mock.patch.object(persona, "DATA_DIR", root),
            mock.patch.object(persona, "CUSTOM_CHARACTER_FILE", root / "custom-characters.json"),
            mock.patch.object(persona, "_custom", {}),
        ]
        for p in self.patchers:
            p.start()

    def tearDown(self) -> None:
        for p in reversed(self.patchers):
            p.stop()
        persona.CHARACTERS.clear()
        persona.CHARACTERS.update(self.chars_backup)
        self.tmp.cleanup()

    def upload(self, data: bytes = VALID_VRM_GLB, name: str = "mio.vrm") -> dict:
        return asyncio.run(library.save_upload(FakeUpload(name, data)))  # type: ignore[arg-type]

    def test_inspect_vrm_accepts_vrm0_and_vrm1(self) -> None:
        p1 = Path(self.tmp.name) / "v1.vrm"
        p1.write_bytes(VALID_VRM_GLB)
        self.assertEqual(library.inspect_vrm(p1)["vrm_version"], "1.0")
        p0 = Path(self.tmp.name) / "v0.vrm"
        p0.write_bytes(VALID_VRM0_GLB)
        self.assertEqual(library.inspect_vrm(p0)["vrm_version"], "0.x")
        plain = Path(self.tmp.name) / "plain.glb"
        plain.write_bytes(make_glb({"asset": {"version": "2.0"}}))
        with self.assertRaises(library.LibraryError):
            library.inspect_vrm(plain)
        bad = Path(self.tmp.name) / "bad.vrm"
        bad.write_bytes(b"not a glb file at all")
        with self.assertRaises(library.LibraryError):
            library.inspect_vrm(bad)

    def test_upload_rejects_extension_and_deduplicates(self) -> None:
        with self.assertRaises(library.LibraryError):
            self.upload(name="avatar.glb")
        up = self.upload()
        self.assertEqual(up["filename"], "mio.vrm")
        self.assertEqual(up["vrm_version"], "1.0")
        # Same bytes -> duplicate once a character with that sha exists.
        persona.register_custom_character(
            character_id="custom-" + up["sha256"][:8],
            sha256=up["sha256"],
            source_filename="mio.vrm",
            meta={"name": "小澪"},
            model_url="/user-models/x.vrm",
            thumb_url="/user-models/x.jpg",
            cloth_profile_url="/cloth-profiles/x.json",
        )
        with self.assertRaises(library.DuplicateModel):
            self.upload()

    def test_upload_rejects_non_vrm(self) -> None:
        with self.assertRaises(library.LibraryError) as ctx:
            self.upload(data=make_glb({"asset": {"version": "2.0"}}))
        self.assertIn("VRM", str(ctx.exception))

    def test_upload_size_limit(self) -> None:
        with mock.patch.object(config, "IMPORT_MAX_MB", 1):
            with self.assertRaises(library.UploadTooLarge):
                self.upload(data=b"x" * (1024 * 1024 + 16))

    def test_parse_cloth_verdicts(self) -> None:
        raw = '```json\n{"parts":[{"id":"c1","role":"skirt","cloth":true,"pin":"waist","fabric":"pleated","confidence":0.9},' \
              '{"id":"c2","role":"pants","cloth":true,"pin":"none","fabric":"silk","confidence":2},' \
              '{"id":"c9","role":"skirt","cloth":true,"pin":"waist","confidence":0.9},' \
              '{"id":"c3","role":"weird","cloth":1,"pin":"nope","fabric":"velvet-ish","confidence":"bad"}]}\n```'
        out = library.parse_cloth_verdicts(raw, ["c1", "c2", "c3"])
        self.assertEqual(len(out), 3)
        self.assertEqual(
            out[0],
            {"id": "c1", "role": "skirt", "cloth": True, "pin": "waist", "fabric": "pleated", "confidence": 0.9},
        )
        # Pants are never cloth (fabric dropped); out-of-range confidence is clamped.
        self.assertEqual(out[1]["role"], "pants")
        self.assertFalse(out[1]["cloth"])
        self.assertEqual(out[1]["fabric"], "other")
        self.assertEqual(out[1]["confidence"], 1.0)
        self.assertEqual(out[2]["role"], "other")
        self.assertEqual(out[2]["pin"], "none")
        self.assertTrue(out[2]["cloth"])  # unknown role falls back to "other" (may still be cloth)
        self.assertEqual(out[2]["fabric"], "other")  # unknown fabric value -> other
        # A missing fabric on a cloth part defaults to cotton; "none" also defaults to cotton.
        missing = library.parse_cloth_verdicts(
            '{"parts":[{"id":"c1","role":"skirt","cloth":true,"pin":"waist"},'
            '{"id":"c2","role":"apron","cloth":true,"pin":"waist","fabric":"none"}]}',
            ["c1", "c2"],
        )
        self.assertEqual(missing[0]["fabric"], "cotton")
        self.assertEqual(missing[1]["fabric"], "cotton")
        with self.assertRaises(ValueError):
            library.parse_cloth_verdicts("no json here", ["c1"])
        with self.assertRaises(ValueError):
            library.parse_cloth_verdicts('{"parts": []}', ["c1"])

    def test_analyze_retries_once_then_succeeds(self) -> None:
        calls: list[list[dict]] = []

        class FakeLLM:
            def __init__(self) -> None:
                self.replies = ["not json at all", '{"parts":[{"id":"c1","role":"skirt","cloth":true,"pin":"waist","confidence":0.8}]}']

            async def complete(self, messages, **kwargs):
                calls.append(messages)
                return self.replies.pop(0)

        candidates = [
            {
                "id": "c1",
                "mesh_name": "Clothes",
                "material_name": "Skirt",
                "vertex_count": 900,
                "y_min": 0.2,
                "y_max": 0.6,
                "bones": [{"name": "Hips", "role": "hips", "weight": 0.7}],
            }
        ]
        res = asyncio.run(library.analyze_cloth_with_llm(FakeLLM(), candidates, [], "mio.vrm"))
        self.assertEqual(res["verdicts"][0]["role"], "skirt")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1][-1]["role"], "user")

    def test_analyze_raises_unavailable_when_llm_fails(self) -> None:
        class BrokenLLM:
            async def complete(self, messages, **kwargs):
                raise RuntimeError("connection refused")

        cand = [{"id": "c1", "mesh_name": "x", "material_name": "y"}]
        with self.assertRaises(library.LLMUnavailable):
            asyncio.run(library.analyze_cloth_with_llm(BrokenLLM(), cand, []))

    def test_commit_import_registers_character_and_files(self) -> None:
        up = self.upload()
        cid = "custom-" + up["sha256"][:8]
        profile = {
            "version": 1,
            "source": "vlm",
            "parts": [
                {
                    "id": "c1",
                    "role": "skirt",
                    "cloth": True,
                    "pin": "waist",
                    "fabric": "denim",
                    "confidence": 0.88,
                    "source": "vlm",
                    "mesh_index": 3,
                    "mesh_name": "Clothes",
                    "material_name": "Skirt",
                    "vertex_count": 1200,
                    "vertex_ranges": [[0, 100], [220, 300]],
                    "y_min": 0.2,
                    "y_max": 0.6,
                },
                {
                    "id": "c2",
                    "role": "pants",
                    "cloth": True,  # forced false by sanitizer
                    "pin": "none",
                    "confidence": 0.5,
                    "vertex_ranges": [[0, 10]],
                },
            ],
            "skirt_bones": ["J_Sec_L_SkirtFront"],
        }
        meta = {"name": "小澪", "latin": "Mio", "tagline": "安静", "bio": "测试角色", "persona": "", "default_voice": "Vivian", "accent": "#AABBCC"}
        result = library.commit_import(up["upload_id"], meta, profile, png_data_url())
        ch = result["character"]
        self.assertEqual(ch["id"], cid)
        self.assertTrue(ch["custom"])
        self.assertEqual(ch["model"], f"/user-models/{cid}.vrm")
        self.assertEqual(ch["thumb"], f"/user-models/{cid}.jpg")
        self.assertEqual(ch["cloth_profile"], f"/cloth-profiles/{cid}.json")
        self.assertEqual(ch["accent"], "#aabbcc")
        self.assertEqual(ch["default_voice"], "Vivian")
        self.assertIn("小澪", ch["persona"])  # default persona filled in
        self.assertEqual(result["profile"]["source"], "vlm")
        self.assertEqual(result["profile"]["cloth_parts"], ["c1"])
        self.assertEqual(result["profile"]["parts"][0]["fabric"], "denim")

        self.assertTrue((config.USER_MODELS_DIR / f"{cid}.vrm").exists())
        self.assertTrue((config.USER_MODELS_DIR / f"{cid}.jpg").exists())
        saved = json.loads((config.CLOTH_PROFILES_DIR / f"{cid}.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["character_id"], cid)
        self.assertEqual(saved["sha256"], up["sha256"])
        self.assertEqual(saved["parts"][1]["cloth"], False)
        self.assertEqual(saved["parts"][0]["fabric"], "denim")
        self.assertEqual(saved["parts"][1]["fabric"], "other")
        self.assertEqual(saved["skirt_bones"], ["J_Sec_L_SkirtFront"])
        # Temp upload cleaned up.
        self.assertFalse((config.IMPORT_TMP_DIR / f"{up['upload_id']}.vrm").exists())
        # Registered in persona/config.
        self.assertTrue(persona.is_custom_character(cid))
        ids = [c["id"] for c in persona.public_config()["characters"]]
        self.assertIn(cid, ids)
        # Persisted to custom-characters.json.
        persisted = json.loads(persona.CUSTOM_CHARACTER_FILE.read_text(encoding="utf-8"))
        self.assertIn(cid, persisted)

        # Editing + resetting a custom character keeps the import defaults.
        updated = persona.update_character(cid, {"name": "新名字"})
        self.assertEqual(updated["name"], "新名字")
        self.assertTrue(updated["customized"])
        reset = persona.reset_character(cid)
        self.assertEqual(reset["name"], "小澪")
        self.assertFalse(reset["customized"])

        # Deleting removes registry entries and files.
        library.delete_custom_character(cid)
        self.assertFalse(persona.is_custom_character(cid))
        self.assertFalse((config.USER_MODELS_DIR / f"{cid}.vrm").exists())
        self.assertFalse((config.CLOTH_PROFILES_DIR / f"{cid}.json").exists())

    def test_commit_rejects_bad_thumbnail_and_fields(self) -> None:
        up = self.upload()
        with self.assertRaises(library.LibraryError):
            library.commit_import(up["upload_id"], {"name": ""}, {"parts": []}, png_data_url())
        with self.assertRaises(library.LibraryError):
            library.commit_import(up["upload_id"], {"name": "x"}, {"parts": []}, "data:text/plain;base64,aGVsbG8=")
        with self.assertRaises(library.LibraryError):
            library.commit_import(up["upload_id"], {"name": "x"}, {"nope": 1}, png_data_url())

    def test_session_cloth_integrity_context(self) -> None:
        store = sessions.SessionStore()
        s = store.create({"character": "shino"})
        s.reset_cloth(
            [
                {"key": "0", "label": "半身裙", "role": "skirt", "fabric": "pleated", "integrity": 1},
                {"key": "1", "label": "上衣", "role": "top", "fabric": "cotton", "integrity": 1},
            ]
        )
        self.assertEqual(s.take_cloth_context(), "")
        self.assertEqual(s.public()["cloth_pending_events"], 0)

        s.record_cloth_torn(
            [{"key": "0", "label": "半身裙", "role": "skirt", "fabric": "pleated", "integrity": 0.85}]
        )
        self.assertEqual(s.public()["cloth_pending_events"], 1)
        ctx = s.take_cloth_context()
        self.assertIn("衣物状态更新", ctx)
        self.assertIn("半身裙", ctx)
        self.assertIn("从 100% 降到 85%", ctx)
        self.assertIn("相比上次完整度降低 15%", ctx)
        self.assertIn("上衣 100%", ctx)
        # Event is consumed once; later turns only carry the damaged memory.
        ctx2 = s.take_cloth_context()
        self.assertNotIn("降低", ctx2)
        self.assertIn("半身裙 85%", ctx2)
        self.assertEqual(s.public()["cloth_pending_events"], 0)

        # A second tear compares against the updated integrity (85 -> 70 = 15%).
        s.record_cloth_torn([{"key": "0", "integrity": 0.70}])
        ctx3 = s.take_cloth_context()
        self.assertIn("从 85% 降到 70%", ctx3)
        self.assertIn("降低 15%", ctx3)
        pub = {p["key"]: p for p in s.cloth_public()}
        self.assertAlmostEqual(pub["0"]["integrity"], 0.70)
        self.assertEqual(pub["0"]["label"], "半身裙")

        # Reloading a fresh model resets the state and clears pending events.
        s.record_cloth_torn([{"key": "1", "integrity": 0.5}])
        s.reset_cloth([{"key": "0", "label": "半身裙", "integrity": 1.0}])
        self.assertEqual(s.take_cloth_context(), "")
        self.assertEqual(s.cloth_events, [])

        # Invalid / non-decreasing reports are ignored safely.
        s.record_cloth_torn([{"key": "0", "integrity": 1.0}, {"key": "x", "integrity": "bad"}, "junk"])
        self.assertEqual(s.take_cloth_context(), "")

    def test_character_in_use_only_while_connected(self) -> None:
        store = sessions.SessionStore()
        s = store.create({"character": "shino"})
        self.assertFalse(store.character_in_use("shino"))
        store.mark_active(s.id, True)
        self.assertTrue(store.character_in_use("shino"))
        self.assertFalse(store.character_in_use("victoria"))
        store.mark_active(s.id, True)
        store.mark_active(s.id, False)
        self.assertTrue(store.character_in_use("shino"))  # one connection still open
        store.mark_active(s.id, False)
        self.assertFalse(store.character_in_use("shino"))

    def test_clean_import_fields(self) -> None:
        fields = persona.clean_import_fields({"name": "小澪"})
        self.assertEqual(fields["default_voice"], "Serena")
        self.assertEqual(fields["accent"], "#f4a9bb")
        self.assertIn("小澪", fields["persona"])
        with self.assertRaises(ValueError):
            persona.clean_import_fields({"name": "小澪", "persona": "太短"})
        with self.assertRaises(ValueError):
            persona.clean_import_fields({"name": ""})


if __name__ == "__main__":
    unittest.main()
