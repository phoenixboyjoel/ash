# ASH

Automated Studio Helper is a personal organizer and desktop assistant for running a one-person game studio. It is built for a single owner, not as a multi-user product. A Mac mini serves the app and the shared memory; a Windows desktop app connects to it over the LAN and gives the assistant access to tools on the PC.

This repository is a source snapshot of a working system: the web app, the desktop app, scripts, tests and build configuration. The desktop package is version 0.1.34. The root web package is version 0.1.0.

## What it does

- **Organizer.** Quick capture, tasks, people and deals, projects, reminders, a review queue, a daily briefing and a food journal. Raw captures are kept before any AI processing, and AI output is a suggestion, never a booked appointment.
- **Home and studio views.** Projects and conversations arranged in folders, a game library with shelves, YouTube channel tracking and a funding board with follow-ups.
- **Google and messaging.** Read-only Gmail, Calendar and Drive import with email triage, plus SMS through Twilio. Sends use delivery records and idempotency keys, so an ambiguous send is not blindly retried.
- **An assistant that stays local.** Routine chat can run on a local model on the Mac (Ollama). Specialist work is handed, on explicit request, to the Codex or Claude Code clients already signed in on the PC. The Mac server starts with model API keys cleared, so it uses local inference and those subscription clients, not paid API calls.
- **Shared memory.** Owner-editable memories with corrections, forgetting and provenance. A local hook hands relevant context to Codex and Claude Code sessions without making a model call, and the store syncs to a Markdown vault and to a replica on the Mac.
- **Routines and catch-up.** Scheduled routines that report an outcome, raise alerts or delegate a task, and a catch-up view of reports, things needing attention and new memories.
- **Meetings.** Recording in the desktop app and local transcription with faster-whisper.
- **Command line.** A small `ash-cli` for status, projects, library, folders and collections. It exposes no delete command.

## How it is put together

| Part | Where | Notes |
|---|---|---|
| Web app | `src/` | Next.js 16, React 19, TypeScript, Zod. libSQL for storage: a local SQLite file in development, a remote database when hosted. |
| Desktop app | `desktop/` | Electron 45 for Windows, packaged with electron-builder. |
| Mac and PC services | `scripts/ash-server/` | The Mac core, a PC worker and the supervised SSH link between them. |
| Shared memory | `scripts/ash-memory/`, `scripts/mac-memory/` | The agent context hook, the Markdown store and the Mac replica receiver. |
| Local assistant relay | `scripts/mac-local-assistant/` | Inference stays on the Mac; tools run on the PC. |
| Meetings | `scripts/meetings/` | Transcription of saved audio. |
| CLI | `scripts/ash-cli/` | |
| Tests | `tests/`, `desktop/*.test.cjs` | 125 test files for the web app, plus the desktop suite. |

A few rules the code holds itself to: every record endpoint is authenticated and browser mutations are checked for same origin; production refuses to start without configured authentication and a remote database; and the app does not claim SMS, AI, calendar or scheduling is active when the credentials for it are missing. The PC bridge is TLS-authenticated with no plaintext fallback.

## Development

Install dependencies with `npm ci`. Copy `.env.example` to `.env.local` and supply your own local settings. Run `npm run dev` for the web app at http://127.0.0.1:3047. Use `npm run build`, `npm run check` and `npm test` to verify it. For desktop development, run `npm --prefix desktop ci` and `npm --prefix desktop test`. The Windows packaging command is `npm run desktop:package`.

Two test suites use separate self-signed certificates for a mock Mac gateway and a mock PC worker. On a fresh clone, create an empty `tests/fixtures/ash-lan-tls` directory and run these commands inside it with OpenSSL. The generated pairs are local test files.

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=ash-local-core" -addext "subjectAltName=DNS:ash-local-core" -addext "basicConstraints=critical,CA:TRUE" -keyout gateway.key -out gateway.crt
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=ash-pc-worker" -addext "subjectAltName=DNS:ash-pc-worker" -addext "basicConstraints=critical,CA:TRUE" -keyout worker.key -out worker.crt
```

## What is not in this repository

Source only. Funding notes, operational documents, account credentials, databases, shared memory and machine-specific settings stay on the machines that use them. Running your own copy means supplying your own data, credentials and hosts.

The code is written around one specific setup, so some scripts carry a fixed host name and LAN address and several READMEs under `scripts/` use local Windows paths. Expect to change those.

The repository has no licence file.

Phoenix Feather Studios
