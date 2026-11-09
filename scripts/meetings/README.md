# Local meeting transcription

`transcribe.py` transcribes an already saved, audio-only WebM (or WAV) using a
local faster-whisper model. It does not record the microphone, computer audio,
or screen. The source file is opened read-only and preserved on failure.

Run with absolute paths from any working directory:

```powershell
& 'Q:\Projects\clipwork\.media-venv\Scripts\python.exe' `
  'Q:\Projects\life-organizer\scripts\meetings\transcribe.py' `
  --model 'Q:\Projects\clipwork\runtime\whisper-small.en' `
  --input 'Q:\Projects\life-organizer\data\meetings\example.webm' `
  --output 'Q:\Projects\life-organizer\data\meetings\example-transcript.json'
```

Use the existing environment and model read-only; no installation or download
is needed. The app can configure the interpreter and model directory with
`ASH_MEETING_PYTHON` and `ASH_MEETING_MODEL`. The output directory must already
exist, and the output file must be new. A retry uses a fresh output filename.
Publication is atomic and refuses to replace an existing file. Owner recordings
are configured in `Q:\PFS-Media\ASH\Meetings`; isolated test outputs use ignored
`data/` on Q:. Never use OneDrive or the public directory.

The model directory must contain `model.bin`, `config.json`, and
`tokenizer.json`. The wrapper sets process-local offline flags and passes
`local_files_only=True`; model names and remote URLs are not accepted. Decode
uses PyAV's bundled FFmpeg libraries, CPU inference uses int8 and at most eight
threads, and transcription is English with voice activity detection enabled.
Previous segment text is not used as a prompt. There is no speaker detection or
claim of transcription accuracy.

The decoder rejects video, zero/multiple audio streams, and more than two hours
of decoded audio. WebM and WAV are selected by file signatures, so a saved WAV
named `audio.webm` is accepted. Only these explicit containers are accepted; a
playlist cannot cause remote fetches. The result contains finite, ordered timestamps
bounded by the decoded duration:

```json
{
  "schemaVersion": 1,
  "language": "en",
  "durationSeconds": 4.25,
  "segments": [{"start": 0.2, "end": 3.9, "text": "Example transcript."}]
}
```

Exit zero means the complete JSON output was published. Standard output contains
only `segmentCount` and `durationSeconds`. Failure exits 2 and standard error
contains only `{"error":"code"}`; dependency logs, input paths, transcript
text, and tracebacks are suppressed. Codes distinguish missing local resources,
invalid paths, unsupported media, video, duration limits, decoding/inference
failure, invalid model timestamps, and publication failure. Silence may correctly
produce an empty `segments` array.

Run focused checks without loading the speech model:

```powershell
& 'Q:\Projects\clipwork\.media-venv\Scripts\python.exe' `
  'Q:\Projects\life-organizer\tests\meeting-transcriber.test.py'
```

The integration verification uses a synthetic Windows SAPI voice saved directly
to WAV, then encoded to an audio-only WebM with PyAV. No playback or capture is
involved. Ignored fixture/output files belong in
`data/ash-meeting-verification/`. A synthetic result verifies the local decode,
inference, and JSON path; it does not verify a live call, desktop audio routing,
multiple speakers, or accuracy on a real meeting.
