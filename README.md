# ASH

ASH (Automated Studio Helper) is a private, single-owner organizer and desktop assistant. This repository contains a source-only baseline, not a packaged release.

## Baseline scope

This snapshot includes application source, tests, scripts, desktop source and assets, public assets, dependency manifests and lockfiles, configuration, and the blank `.env.example` template. It preserves the copied source bytes. The desktop package metadata is version 0.1.28; the root package metadata is version 0.1.0.

Local credentials, personal databases, captured content, imported conversations, memory records, operational documentation and screenshots, dependencies, caches, generated builds, installers, and previous staging copies are intentionally excluded. Generated Next.js type declarations are recreated by the first development or build run. Existing Git metadata and history are not included or verified. This baseline does not establish that the current source matches any installed ASH build.

## Development

Use a supported Node.js installation and install dependencies with `npm ci`. Copy `.env.example` to `.env.local` and configure local settings. Keep credentials and all personal records out of Git. Run `npm run dev` for the local application on http://127.0.0.1:3047.

Before treating this snapshot as a release, run:

- `npm run build` (generates the Next.js type declarations)
- `npm run check`
- `npm test`
- `npm --prefix desktop ci`
- `npm --prefix desktop test`

Desktop packaging uses `npm run desktop:package` and includes staging and package verification. Review the repository's `AGENTS.md` before making changes.

## Configuration and privacy

Connections and scheduled work are not active merely because their source is present. Configure each integration explicitly. Authentication and durable storage are required for hosted use. The application retains owner-specific defaults, including a studio account identifier and local helper paths; review those before reusing the code on another account or computer.

This initial baseline has not been installed, deployed, or release-tested by the snapshot preparation step. Private repository visibility must be verified before upload. Do not publish the repository publicly without a separate privacy and security review.
