import hashlib
import importlib.util
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import wave

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "meetings" / "transcribe.py"
spec = importlib.util.spec_from_file_location("meeting_transcriber", SCRIPT)
transcriber = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transcriber)


class MeetingTranscriberTests(unittest.TestCase):
    def setUp(self):
        fixtures = ROOT / "data" / "ash-meeting-verification"
        fixtures.mkdir(parents=True, exist_ok=True)
        self.directory = tempfile.TemporaryDirectory(prefix="unit-", dir=fixtures)
        self.root = Path(self.directory.name).resolve()
        self.model = self.root / "model"
        self.model.mkdir()
        for filename in transcriber.REQUIRED_MODEL_FILES:
            (self.model / filename).write_bytes(b"test")

    def tearDown(self):
        self.directory.cleanup()

    def wav(self, seconds=0.25):
        path = self.root / "saved-audio.wav"
        with wave.open(str(path), "wb") as target:
            target.setnchannels(1)
            target.setsampwidth(2)
            target.setframerate(16000)
            target.writeframes(b"\x00\x00" * int(16000 * seconds))
        return path

    def cli(self, *args):
        return subprocess.run(
            [sys.executable, str(SCRIPT), *map(str, args)], cwd=self.root,
            capture_output=True, text=True, timeout=20,
        )

    def test_decodes_saved_wav_without_changing_source(self):
        source = self.wav()
        before = hashlib.sha256(source.read_bytes()).digest()
        audio = transcriber.decode_audio(source)
        self.assertEqual(len(audio), 4000)
        self.assertEqual(str(audio.dtype), "float32")
        self.assertTrue((audio == 0).all())
        self.assertEqual(hashlib.sha256(source.read_bytes()).digest(), before)

    def test_duration_bound_uses_decoded_samples(self):
        with patch.object(transcriber, "MAX_DURATION_SECONDS", 1):
            with self.assertRaisesRegex(transcriber.TranscriptionError, "^audio_too_long$"):
                transcriber.decode_audio(self.wav(1.1))

    def test_wav_named_webm_is_decoded_by_signature(self):
        source = self.wav()
        renamed = source.with_suffix(".webm")
        source.rename(renamed)
        self.assertEqual(len(transcriber.decode_audio(renamed)), 4000)

    def test_empty_audio_is_rejected(self):
        with self.assertRaisesRegex(transcriber.TranscriptionError, "^empty_audio$"):
            transcriber.decode_audio(self.wav(0))

    def test_real_webm_video_stream_is_rejected(self):
        import av
        import numpy as np

        source = self.root / "video.webm"
        with av.open(str(source), "w", format="webm") as target:
            video = target.add_stream("libvpx", rate=1)
            video.width, video.height, video.pix_fmt = 16, 16, "yuv420p"
            frame = av.VideoFrame.from_ndarray(np.zeros((16, 16, 3), dtype=np.uint8), format="rgb24")
            for packet in video.encode(frame):
                target.mux(packet)
            for packet in video.encode():
                target.mux(packet)
        with self.assertRaisesRegex(transcriber.TranscriptionError, "^video_not_allowed$"):
            transcriber.decode_audio(source)

    def test_malformed_media_error_never_prints_input_path(self):
        source = self.root / "private-source-name.webm"
        source.write_bytes(b"\x1a\x45\xdf\xa3private input text")
        result = self.cli("--model", self.model, "--input", source, "--output", self.root / "out.json")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")
        self.assertEqual(json.loads(result.stderr), {"error": "audio_decode_failed"})
        self.assertFalse((self.root / "out.json").exists())
        self.assertEqual(source.read_bytes(), b"\x1a\x45\xdf\xa3private input text")

    def test_invalid_arguments_and_relative_paths_are_sanitized(self):
        bad = self.cli("--unknown", "private argument")
        self.assertEqual(bad.returncode, 2)
        self.assertEqual(json.loads(bad.stderr), {"error": "invalid_arguments"})
        relative = self.cli("--model", "private-relative", "--input", "private.wav", "--output", "out.json")
        self.assertEqual(json.loads(relative.stderr), {"error": "absolute_paths_required"})

    def test_playlist_signature_is_rejected_without_auto_probe(self):
        source = self.root / "playlist.webm"
        source.write_text("#EXTM3U\nhttps://example.invalid/audio\n", encoding="utf-8")
        with self.assertRaisesRegex(transcriber.TranscriptionError, "^unsupported_audio_format$"):
            transcriber.decode_audio(source)

    def test_existing_output_and_model_destinations_are_rejected(self):
        source = self.wav()
        existing = self.root / "existing.json"
        existing.write_text("preserve this record", encoding="utf-8")
        with self.assertRaisesRegex(transcriber.TranscriptionError, "^output_exists$"):
            transcriber.validate_paths(self.model, source, existing)
        with self.assertRaisesRegex(transcriber.TranscriptionError, "^unsafe_output_path$"):
            transcriber.validate_paths(self.model, source, source)
        with self.assertRaisesRegex(transcriber.TranscriptionError, "^unsafe_output_path$"):
            transcriber.validate_paths(self.model, source, self.model / "out.json")
        self.assertEqual(existing.read_text(encoding="utf-8"), "preserve this record")

    def test_publish_is_exclusive_and_cleans_temporary_files(self):
        output = self.root / "out.json"
        document = {"schemaVersion": 1, "language": "en", "durationSeconds": 1, "segments": []}
        transcriber.write_output(output, document)
        self.assertEqual(json.loads(output.read_text(encoding="utf-8")), document)
        with self.assertRaisesRegex(transcriber.TranscriptionError, "^output_exists$"):
            transcriber.write_output(output, {"replace": "must not happen"})
        self.assertEqual(json.loads(output.read_text(encoding="utf-8")), document)
        self.assertEqual(list(self.root.glob(".transcription-*.tmp")), [])

    def test_publish_failure_keeps_previous_record_and_cleans_temporary(self):
        output = self.root / "out.json"
        with patch.object(transcriber.os, "link", side_effect=OSError("private error")):
            with self.assertRaisesRegex(transcriber.TranscriptionError, "^output_write_failed$"):
                transcriber.write_output(output, {"segments": []})
        self.assertFalse(output.exists())
        self.assertEqual(list(self.root.glob(".transcription-*.tmp")), [])

    def test_timestamp_bounds_and_order_are_enforced(self):
        def segment(start, end, text=" speech "):
            return SimpleNamespace(start=start, end=end, text=text)

        result = transcriber.normalize_segments([segment(0, 0.5), segment(0.5, 1.02)], 1)
        self.assertEqual(result[-1]["end"], 1)
        self.assertEqual(result[0]["text"], "speech")
        for bad in [segment(math.nan, 1), segment(0, math.inf), segment(-1, 1),
                    segment(0.8, 0.7), segment(0, 3)]:
            with self.assertRaisesRegex(transcriber.TranscriptionError, "invalid_transcript_timestamps"):
                transcriber.normalize_segments([bad], 1)
        with self.assertRaisesRegex(transcriber.TranscriptionError, "invalid_transcript_timestamps"):
            transcriber.normalize_segments([segment(0, 0.8), segment(0.5, 1)], 1)

    def test_model_configuration_is_offline_cpu_english_with_vad(self):
        import numpy as np

        captured = {}

        class FakeWhisperModel:
            def __init__(self, model_path, **kwargs):
                captured["model"] = kwargs

            def transcribe(self, audio, **kwargs):
                captured["transcribe"] = kwargs
                return iter([SimpleNamespace(start=0, end=0.5, text="synthetic")]), None

        with patch.dict(sys.modules, {"faster_whisper": SimpleNamespace(WhisperModel=FakeWhisperModel)}):
            result = transcriber.transcribe(self.model, np.zeros(16000, dtype=np.float32))
        self.assertTrue(captured["model"]["local_files_only"])
        self.assertEqual(captured["model"]["device"], "cpu")
        self.assertEqual(captured["model"]["compute_type"], "int8")
        self.assertLessEqual(captured["model"]["cpu_threads"], 8)
        self.assertTrue(captured["transcribe"]["vad_filter"])
        self.assertFalse(captured["transcribe"]["condition_on_previous_text"])
        self.assertEqual(captured["transcribe"]["language"], "en")
        self.assertEqual(set(result), {"schemaVersion", "language", "durationSeconds", "segments"})
        self.assertEqual(result["durationSeconds"], 1)


if __name__ == "__main__":
    unittest.main()
