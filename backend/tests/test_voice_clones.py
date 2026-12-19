"""Unit tests for cloned voices (reference audio prep, storage, routing).

Run: .venv/bin/python -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import asyncio
import copy
import io
import shutil
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, main, persona, sessions, tts, voice_clones  # noqa: E402


def tone(seconds: float, sr: int = 24000, freq: float = 220.0, amp: float = 0.3) -> np.ndarray:
    t = np.arange(int(sr * seconds), dtype=np.float32) / sr
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def tone_wav(seconds: float) -> bytes:
    return tts._wav_bytes(tone(seconds), 24000)


def silence_wav(seconds: float) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(24000)
        w.writeframes(np.zeros(int(24000 * seconds), dtype="<i2").tobytes())
    return buf.getvalue()


class VoiceCloneTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.clones_backup = copy.deepcopy(voice_clones._clones)
        self.chars_backup = copy.deepcopy(persona.CHARACTERS)
        self.patchers = [
            mock.patch.object(voice_clones, "CLONES_DIR", self.root / "voice-clones"),
            mock.patch.object(persona, "DATA_DIR", self.root),
            mock.patch.object(persona, "CHARACTER_FILE", self.root / "characters.json"),
            mock.patch.object(persona, "CUSTOM_CHARACTER_FILE", self.root / "custom-characters.json"),
            mock.patch.object(persona, "_overrides", {}),
            mock.patch.object(persona, "_custom", {}),
        ]
        for p in self.patchers:
            p.start()
        with voice_clones._lock:
            voice_clones._load_locked()

    def tearDown(self) -> None:
        for p in reversed(self.patchers):
            p.stop()
        with voice_clones._lock:
            voice_clones._clones.clear()
            voice_clones._clones.update(self.clones_backup)
        persona.CHARACTERS.clear()
        persona.CHARACTERS.update(self.chars_backup)
        self.tmp.cleanup()

    def make_clone(self, name: str = "小美", text: str = "你好呀，很高兴认识你。") -> dict:
        wav, duration = voice_clones.prepare_reference_audio(tone_wav(5.0), "ref.wav", "audio/wav")
        return voice_clones.add_clone(
            name=name, text=text, wav_bytes=wav, duration=duration, lang="zh"
        )


@unittest.skipUnless(shutil.which("ffmpeg") or config.FFMPEG_BIN, "ffmpeg not available")
class ReferenceAudioTests(VoiceCloneTestCase):
    def test_prepare_valid_clip_normalises_to_24k_mono(self) -> None:
        wav, duration = voice_clones.prepare_reference_audio(tone_wav(5.0), "sample.wav", "audio/wav")
        self.assertGreater(duration, 4.5)
        self.assertLessEqual(duration, 5.05)
        with wave.open(io.BytesIO(wav), "rb") as w:
            self.assertEqual(w.getnchannels(), 1)
            self.assertEqual(w.getframerate(), 24000)
            self.assertEqual(w.getsampwidth(), 2)

    def test_prepare_rejects_short_silent_long_and_unknown(self) -> None:
        with self.assertRaises(voice_clones.CloneError) as ctx:
            voice_clones.prepare_reference_audio(tone_wav(1.0), "short.wav", "audio/wav")
        self.assertIn("太短", str(ctx.exception))

        with self.assertRaises(voice_clones.CloneError) as ctx:
            voice_clones.prepare_reference_audio(silence_wav(5.0), "quiet.wav", "audio/wav")
        self.assertIn("没有声音", str(ctx.exception))

        with self.assertRaises(voice_clones.CloneError) as ctx:
            voice_clones.prepare_reference_audio(tone_wav(31.0), "long.wav", "audio/wav")
        self.assertIn("太长", str(ctx.exception))

        with self.assertRaises(voice_clones.CloneError) as ctx:
            voice_clones.prepare_reference_audio(b"abc", "notes.txt", "text/plain")
        self.assertIn("不支持的音频格式", str(ctx.exception))

        with self.assertRaises(voice_clones.CloneError):
            voice_clones.prepare_reference_audio(b"", "empty.wav", "audio/wav")


class CloneStorageTests(VoiceCloneTestCase):
    def test_add_list_reload_delete(self) -> None:
        clone = self.make_clone("小美", "你好呀，很高兴认识你。")
        self.assertRegex(clone["id"], voice_clones.CLONE_ID_RE)
        self.assertTrue(voice_clones.is_clone(clone["id"]))
        self.assertEqual(voice_clones.get_clone(clone["id"])["text"], "你好呀，很高兴认识你。")
        self.assertTrue((self.root / "voice-clones" / clone["id"] / "ref.wav").exists())
        self.assertTrue((self.root / "voice-clones" / clone["id"] / "meta.json").exists())

        public = voice_clones.public_voices()
        self.assertEqual(len(public), 1)
        self.assertEqual(public[0]["id"], clone["id"])
        self.assertEqual(public[0]["label"], "克隆音色")
        self.assertTrue(public[0]["cloned"])
        self.assertIn("秒参考音频", public[0]["desc"])

        # Reload from disk.
        with voice_clones._lock:
            voice_clones._load_locked()
        self.assertTrue(voice_clones.is_clone(clone["id"]))
        self.assertEqual(voice_clones.get_clone(clone["id"])["name"], "小美")

        voice_clones.delete_clone(clone["id"])
        self.assertFalse(voice_clones.is_clone(clone["id"]))
        self.assertFalse((self.root / "voice-clones" / clone["id"]).exists())
        with self.assertRaises(KeyError):
            voice_clones.delete_clone(clone["id"])

    def test_add_validation(self) -> None:
        wav, duration = voice_clones.prepare_reference_audio(tone_wav(4.0), "ref.wav", "audio/wav")
        with self.assertRaises(voice_clones.CloneError):
            voice_clones.add_clone(name="", text="你好", wav_bytes=wav, duration=duration)
        with self.assertRaises(voice_clones.CloneError):
            voice_clones.add_clone(name="长" * 17, text="你好", wav_bytes=wav, duration=duration)
        with self.assertRaises(voice_clones.CloneError):
            voice_clones.add_clone(name="小美", text="   ", wav_bytes=wav, duration=duration)
        with self.assertRaises(voice_clones.CloneError):
            voice_clones.add_clone(name="小美", text="字" * 401, wav_bytes=wav, duration=duration)

        with mock.patch.object(voice_clones, "MAX_CLONES", 1):
            self.make_clone("第一个")
            with self.assertRaises(voice_clones.CloneError):
                self.make_clone("第二个")

    def test_unknown_or_malformed_ids_are_ignored(self) -> None:
        self.assertIsNone(voice_clones.get_clone("clone-00000000"))
        self.assertIsNone(voice_clones.get_clone("../evil"))
        self.assertFalse(voice_clones.is_clone("Serena"))
        with self.assertRaises(KeyError):
            voice_clones.ref_audio_path("nope")

    def test_add_clone_guesses_language_when_auto(self) -> None:
        wav, duration = voice_clones.prepare_reference_audio(tone_wav(4.0), "ref.wav", "audio/wav")
        en = voice_clones.add_clone(
            name="English", text="Hello there, nice to meet you.", wav_bytes=wav, duration=duration, lang="auto"
        )
        self.assertEqual(en["lang"], "en")
        ja = voice_clones.add_clone(
            name="日本語", text="こんにちは、はじめまして。", wav_bytes=wav, duration=duration, lang="auto"
        )
        self.assertEqual(ja["lang"], "ja")
        zh = voice_clones.add_clone(
            name="中文", text="你好呀。", wav_bytes=wav, duration=duration, lang="xx"
        )
        self.assertEqual(zh["lang"], "zh")


class CloneIntegrationTests(VoiceCloneTestCase):
    def test_persona_and_sessions_accept_clone_and_drop_on_delete(self) -> None:
        clone = self.make_clone()
        cid = clone["id"]
        self.assertTrue(persona.is_valid_voice(cid))
        self.assertTrue(persona.is_valid_voice("Serena"))
        self.assertFalse(persona.is_valid_voice("clone-ffffffff"))
        self.assertFalse(persona.is_valid_voice(None))

        ids = [v["id"] for v in persona.public_config()["voices"]]
        self.assertIn(cid, ids)
        self.assertIn("Serena", ids)

        store = sessions.SessionStore()
        s = store.create({"character": "shino", "voice": cid})
        self.assertEqual(s.voice, cid)
        # Invalid/unknown voices fall back to the character default.
        self.assertEqual(store.create({"voice": "clone-ffffffff"}).voice, "Serena")
        store.update(s.id, {"voice": "clone-ffffffff"})
        self.assertEqual(s.voice, cid)  # invalid voice ignored

        # Built-in character override can pick the cloned voice.
        persona.update_character("shino", {"default_voice": cid})
        self.assertEqual(persona.CHARACTERS["shino"]["default_voice"], cid)

        # Custom imported character too, including its reset snapshot.
        persona.register_custom_character(
            character_id="custom-deadbeef",
            sha256="abc",
            source_filename="mio.vrm",
            meta={
                "name": "美绪",
                "default_voice": cid,
                "persona": "这是一个用于测试克隆音色引用的导入角色人设。",
            },
            model_url="/user-models/custom-deadbeef.vrm",
            thumb_url="/user-models/custom-deadbeef.jpg",
            cloth_profile_url="/cloth-profiles/custom-deadbeef.json",
        )
        self.assertEqual(persona.CHARACTERS["custom-deadbeef"]["default_voice"], cid)

        self.assertEqual(store.drop_voice(cid), 1)
        self.assertTrue(persona.is_valid_voice(s.voice))
        self.assertEqual(s.voice, persona.VOICES[0]["id"])

        self.assertEqual(persona.drop_voice_references(cid), 2)
        self.assertEqual(persona.CHARACTERS["shino"]["default_voice"], persona.VOICES[0]["id"])
        self.assertEqual(
            persona.CHARACTERS["custom-deadbeef"]["default_voice"], persona.VOICES[0]["id"]
        )
        self.assertEqual(
            persona._custom["custom-deadbeef"]["original"]["default_voice"], persona.VOICES[0]["id"]
        )
        saved = (self.root / "characters.json").read_text(encoding="utf-8")
        self.assertNotIn(cid, saved)

    def test_validate_stored_patch_drops_stale_voice_only(self) -> None:
        clean = persona._validate_stored_patch(
            {"name": "新名字", "default_voice": "clone-ffffffff", "accent": "#aabbcc"}
        )
        self.assertEqual(clean, {"name": "新名字", "accent": "#aabbcc"})
        with self.assertRaises(ValueError):
            persona._validate_stored_patch({"name": "新名字", "accent": "bad"})

    def test_tts_clone_generation_kwargs(self) -> None:
        engine = tts.LocalTTS(Path("/nonexistent"), "repo")
        calls: list[dict] = []

        class FakeModel:
            def generate(self, **kwargs):
                calls.append(kwargs)
                yield SimpleNamespace(
                    audio=np.full(24000, 0.2, dtype=np.float32), sample_rate=24000
                )

        engine.model = FakeModel()
        engine.status = "ready"
        with mock.patch.object(config, "TTS_PACING_NORMALIZE", False):
            clone_result = engine._generate_sync(
                "你好呀。", "", "", 0.5, ref_audio="/tmp/ref.wav", ref_text="参考文字"
            )
            preset_result = engine._generate_sync("你好呀。", "Serena", "温柔的语气", 0.5)
        self.assertEqual(clone_result["wav"][:4], b"RIFF")
        self.assertEqual(preset_result["wav"][:4], b"RIFF")

        clone_call, preset_call = calls[0], calls[1]
        self.assertEqual(clone_call["ref_audio"], "/tmp/ref.wav")
        self.assertEqual(clone_call["ref_text"], "参考文字")
        self.assertNotIn("voice", clone_call)
        self.assertNotIn("instruct", clone_call)
        self.assertEqual(preset_call["voice"], "Serena")
        self.assertEqual(preset_call["instruct"], "温柔的语气")
        self.assertNotIn("ref_audio", preset_call)

    def test_main_routes_clone_voice_to_clone_engine(self) -> None:
        clone = self.make_clone()
        cid = clone["id"]
        ref = self.root / "ref.wav"
        ref.write_bytes(b"RIFF")

        fake_clone_engine = mock.MagicMock()
        fake_clone_engine.synthesize = mock.AsyncMock(return_value={"wav": b"clone-wav"})
        fake_preset_engine = mock.MagicMock()
        fake_preset_engine.synthesize = mock.AsyncMock(return_value={"wav": b"preset-wav"})

        with mock.patch.object(main, "clone_tts", fake_clone_engine), mock.patch.object(
            main, "tts", fake_preset_engine
        ), mock.patch.object(main, "_clone_model_installed", return_value=True), mock.patch.object(
            voice_clones, "ref_audio_path", return_value=ref
        ):
            out = asyncio.run(main._synthesize_speech("你好。", cid, "温柔的语气", 0.4))
            self.assertEqual(out["wav"], b"clone-wav")
            args, kwargs = fake_clone_engine.synthesize.call_args
            self.assertEqual(args, ("你好。", "", "", 0.4))
            self.assertEqual(kwargs["ref_audio"], str(ref))
            self.assertEqual(kwargs["ref_text"], clone["text"])

            preset = asyncio.run(main._synthesize_speech("你好。", "Serena", "温柔的语气", None))
            self.assertEqual(preset["wav"], b"preset-wav")
            fake_preset_engine.synthesize.assert_awaited_once_with(
                "你好。", "Serena", "温柔的语气", None
            )

        with mock.patch.object(main, "_clone_model_installed", return_value=False):
            with self.assertRaises(main.TTSError) as ctx:
                asyncio.run(main._synthesize_speech("你好。", cid, ""))
            self.assertIn("克隆模型", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
