#!/usr/bin/env python3
"""Transcribe one saved audio-only file with an existing, offline Whisper model."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import logging
import math
import os
from pathlib import Path
import sys
import tempfile

# Shared interpreter dependencies are read-only, including their bytecode cache.
sys.dont_write_bytecode = True

SAMPLE_RATE = 16_000
MAX_DURATION_SECONDS = 7_200
REQUIRED_MODEL_FILES = ("model.bin", "config.json", "tokenizer.json")


class TranscriptionError(Exception):
    """A public error code, never an exception containing source material."""


class SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise TranscriptionError("invalid_arguments")


@contextlib.contextmanager
def quiet_dependencies():
    """Suppress Python and native library messages that can disclose source paths."""
    with open(os.devnull, "w", encoding="utf-8") as sink:
        saved = []
        try:
            for stream, descriptor in ((sys.stdout, 1), (sys.stderr, 2)):
                stream.flush()
                saved.append((descriptor, os.dup(descriptor)))
                os.dup2(sink.fileno(), descriptor)
            with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                yield
        finally:
            for descriptor, duplicate in reversed(saved):
                os.dup2(duplicate, descriptor)
                os.close(duplicate)


def absolute_path(value: str) -> Path:
    path = Path(value)
    if not path.is_absolute():
        raise TranscriptionError("absolute_paths_required")
    return path.resolve()


def validate_paths(model: Path, source: Path, destination: Path) -> None:
    if not model.is_dir() or any(
        not (model / filename).is_file() for filename in REQUIRED_MODEL_FILES
    ):
        raise TranscriptionError("model_unavailable")
    if not source.is_file():
        raise TranscriptionError("input_unavailable")
    if destination == source or destination.is_relative_to(model):
        raise TranscriptionError("unsafe_output_path")
    if any(part.lower() == "onedrive" or part.lower().startswith("onedrive - ")
           for part in destination.parts):
        raise TranscriptionError("unsafe_output_path")
    if destination.exists():
        raise TranscriptionError("output_exists")
    if not destination.parent.is_dir():
        raise TranscriptionError("output_directory_unavailable")


def decode_audio(source: Path):
    """Bound decoding before allocating the float32 array; never decode video."""
    import av
    import numpy as np

    raw = io.BytesIO()
    sample_count = 0
    sample_limit = SAMPLE_RATE * MAX_DURATION_SECONDS
    resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)

    def append(frames):
        nonlocal sample_count
        for frame in frames:
            sample_count += frame.samples
            if sample_count > sample_limit:
                raise TranscriptionError("audio_too_long")
            raw.write(frame.to_ndarray().tobytes())

    try:
        # A local binary handle plus an explicit container format prevents a
        # filename/playlist from being interpreted as a URL or capture device.
        with source.open("rb") as handle:
            header = handle.read(12)
            handle.seek(0)
            if header.startswith(b"\x1a\x45\xdf\xa3"):
                container_format = "matroska"
            elif header.startswith(b"RIFF") and header[8:12] == b"WAVE":
                container_format = "wav"
            else:
                raise TranscriptionError("unsupported_audio_format")
            with av.open(handle, mode="r", format=container_format) as container:
                if container.streams.video:
                    raise TranscriptionError("video_not_allowed")
                if len(container.streams.audio) != 1:
                    raise TranscriptionError("single_audio_stream_required")
                for frame in container.decode(audio=0):
                    # Resampling consecutive frames preserves browser audio
                    # samples despite container timestamp discontinuities.
                    frame.pts = None
                    append(resampler.resample(frame))
                append(resampler.resample(None))
    except TranscriptionError:
        raise
    except Exception:
        raise TranscriptionError("audio_decode_failed") from None
    if sample_count == 0:
        raise TranscriptionError("empty_audio")
    return np.frombuffer(raw.getbuffer(), dtype=np.int16).astype(np.float32) / 32768.0


def normalize_segments(segments, duration: float) -> list[dict]:
    if not math.isfinite(duration) or not 0 < duration <= MAX_DURATION_SECONDS:
        raise TranscriptionError("invalid_audio_duration")
    result = []
    previous_end = 0.0
    for segment in segments:
        start, end = float(segment.start), float(segment.end)
        if (not math.isfinite(start) or not math.isfinite(end)
                or start < 0 or end < start or start < previous_end - 0.02
                or end > duration + 1.0):
            raise TranscriptionError("invalid_transcript_timestamps")
        if not isinstance(segment.text, str):
            raise TranscriptionError("invalid_transcript_text")
        # Whisper rounds time to its timestamp grid. Clamp only that small
        # tolerated rounding to actual decoded audio bounds.
        start = min(duration, max(previous_end, start))
        end = min(duration, max(start, end))
        previous_end = end
        text = segment.text.strip()
        if text:
            result.append({"start": start, "end": end, "text": text})
    return result


def transcribe(model_path: Path, audio) -> dict:
    from faster_whisper import WhisperModel

    duration = len(audio) / SAMPLE_RATE
    try:
        model = WhisperModel(
            str(model_path), device="cpu", compute_type="int8",
            cpu_threads=min(8, os.cpu_count() or 1), num_workers=1,
            local_files_only=True,
        )
        segments, _ = model.transcribe(
            audio, language="en", task="transcribe", beam_size=5,
            vad_filter=True, vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False, word_timestamps=False,
            log_progress=False,
        )
        normalized = normalize_segments(segments, duration)
    except TranscriptionError:
        raise
    except Exception:
        raise TranscriptionError("transcription_failed") from None
    return {
        "schemaVersion": 1, "language": "en", "durationSeconds": duration,
        "segments": normalized,
    }


def write_output(destination: Path, document: dict) -> None:
    # Follows the studio python/fs-atomic-write card's sibling-temp + fsync
    # pattern. An exclusive hard link publishes the complete file atomically
    # without replacing an existing record, including one created concurrently.
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", delete=False,
            dir=destination.parent, prefix=".transcription-", suffix=".tmp",
        ) as handle:
            temporary = Path(handle.name)
            json.dump(document, handle, ensure_ascii=False, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.link(temporary, destination)
    except FileExistsError:
        raise TranscriptionError("output_exists") from None
    except Exception:
        raise TranscriptionError("output_write_failed") from None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def main(argv=None) -> int:
    parser = SafeArgumentParser(prog="transcribe.py", allow_abbrev=False)
    parser.add_argument("--model", required=True)
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    try:
        args = parser.parse_args(argv)
        model = absolute_path(args.model)
        source = absolute_path(args.input)
        destination = absolute_path(args.output)
        validate_paths(model, source, destination)
        # These affect only this child process. No profile or shared env files
        # are edited, and no model/cache download is permitted.
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
        logging.disable(logging.CRITICAL)
        with quiet_dependencies():
            document = transcribe(model, decode_audio(source))
            write_output(destination, document)
        print(json.dumps({
            "segmentCount": len(document["segments"]),
            "durationSeconds": document["durationSeconds"],
        }, allow_nan=False))
        return 0
    except TranscriptionError as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 2
    except Exception:
        print('{"error":"transcription_failed"}', file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
