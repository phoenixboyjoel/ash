# Life organizer
Private single-owner organizer for Joel: capture, tasks, people/deals, projects, and reminders.
Run: npm run dev (localhost:3047). Verify: npm run check; npm test; npm run build.
Never mix personal records into PFS Hub's workspace-shared tables.
Preserve raw captures before AI processing. AI output is a suggestion, never a booked appointment.
Authenticate every record endpoint and validate same-origin browser mutations.
Local SQLite data stays in ignored data/. Hosted use requires durable remote storage.
Refuse production startup without configured authentication and remote database.
Do not silently claim SMS, AI, calendar, or scheduling is active when credentials are missing.
Use delivery records and stable idempotency keys; ambiguous send outcomes must not be blindly retried.
No OneDrive writes. Existing PFS Hub files are reference only.

## Editing and verification workflow
Use direct file edits and CLI commands for ASH implementation, builds, installation and routine verification. Computer control is not a prerequisite for editing or shipping a change. Reserve it for visual or interaction checks that materially need the real interface, and state when those checks were not performed. Prefer automated checks that do not interrupt Joel's mouse or keyboard.

## Shared agent memory
Read `C:\Users\phoen\ASH\AGENTS.md` when work depends on Joel's saved context.
The existing `scripts/ash-memory/cli.ts` and `C:\Users\phoen\ASH\ash-memory.cmd`
provide the common memory interface to local agents. Pass that guide to delegated
workers and verify access when their runtime or working directory differs.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
