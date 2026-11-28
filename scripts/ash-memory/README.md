# ASH local Markdown memory

## Current-store context for external agents — November 17, 2026

`agent-hook.mjs` is the shared local context adapter for Codex and Claude Code.
Unlike Markdown `search`, it calls the current production memory builder through
the registered desktop profile and retains corrections, forgetting, provenance,
organization and bounded relevance. It performs no inference, embedding request,
provider refresh or job. The existing builder can prepare local lookup indexes;
this does not create owner memories or change source records.

```powershell
'{"query":"task topic"}' | node 'Q:/Projects/life-organizer/scripts/ash-memory/agent-hook.mjs' context
```

Hook mode reads lifecycle JSON on stdin and returns `hookSpecificOutput` with
`additionalContext`. SessionStart, SubagentStart and UserPromptSubmit are
configured in both clients' user settings, preserving existing hooks. Codex's
normal exact-definition review/trust remains required. A worker startup payload
may lack the assignment text; the worker can use the same explicit lookup for
its task. Errors return a visible unavailable marker rather than stale recall.

The adapter caps input and output, has a 15-second child timeout and never logs
prompts or memory bodies. Six concurrent production-store readers passed after
fixing the CLI SQLite pool: a connection-local busy timeout now applies to its
single connection rather than leaving other pooled connections unconfigured.
No persistent SQLite journal or app-runtime configuration was changed.

`subscription-guard.mjs` exports the strict subscription policy used by ASH's
managed Claude worker. Its former global UserPromptSubmit registration was
removed on November 18 UTC because probing a separate CLI account cannot
establish the native application's current authentication and blocked Joel's
authorized Claude use. Direct script execution is inert for sessions that cached
the old command; it starts no probe or model call. Its exported policy still
rejects API/cloud overrides and unverified claude.ai authentication at ASH's
worker boundary. The native user setting `forceLoginMethod` remains `claudeai`.
Codex retains `forced_login_method="chatgpt"`. Shared-memory and original studio
hooks remain configured. No API or oversight fallback is authorized.
[Coverage and repair](../../docs/personal-control-center/shared-agent-memory.md).

## Automatic app sync — October 27, 2026

The connected app has an in-process worker, enabled by `ASH_MEMORY_VAULT_SYNC=1` and an absolute `ASH_MEMORY_VAULT_PATH`. It checks every 30 seconds, returns existing knowledge-note body edits after two stable observations at least 30 seconds apart, and exports eligible database updates. It does not automatically import Inbox drafts, apply project/discussion reference edits, interpret file deletion as Forget, or resolve conflicting versions silently. [Behavior, lifecycle and verification](../../docs/personal-control-center/automatic-markdown-memory.md).

Desktop release 0.1.4 is installed with automatic sync enabled. Natural database-to-file export and a settled file edit returning to production memory retrieval passed while the window was closed to the tray; the final vault has 93 projects, 4 memories and 3 discussions. Original protected records and Inbox drafts were unchanged. All 600 application tests, 56 desktop tests, typechecking, normal/desktop builds and the installed package audit passed. No model inference, new Mac outcome or reboot was tested. Ordinary file/memory synchronization no longer requires these CLI commands while the app runs. They remain available for explicit new-note import, snapshot search and troubleshooting. The manual-only behavior and prior verification below describe the original CLI milestone and are retained for historical context.

## Manual CLI baseline

This CLI keeps a readable local vault and explicitly imports owner notes into the same memory used by ASH project chat and Organize with Ash. It uses the existing personal database and connection, and starts no model call, remote refresh, worker, or schedule. It does not require Obsidian; Obsidian and ordinary text editors can open the Markdown folder.

Run from the workspace with Node 24 and installed dependencies:

```powershell
node --import tsx scripts/ash-memory/cli.ts help
node --import tsx scripts/ash-memory/cli.ts status
node --import tsx scripts/ash-memory/cli.ts sync
node --import tsx scripts/ash-memory/cli.ts search "project decision"
```

The default vault is `%USERPROFILE%\ASH\Memory`, outside OneDrive. The CLI loads the existing workspace `data/ash-personal/environment.mjs` named `personalEnv` export in memory. It refuses missing/remote databases and validates the SQLite owner schema read-only before opening ASH storage. It never creates a replacement owner database. Settings and credentials are not copied into the vault or printed.

`--vault DIRECTORY` and `--environment MODULE.mjs` select an explicit local vault and existing trusted ASH profile. An environment module is executable configuration; choose only your existing ASH profile. Paths under OneDrive, network shares, linked/redirected ancestors, and managed path traversal are refused.

## Save a new note

Write a plain `.md` file under `00-Inbox` (or another explicitly chosen local folder), with no frontmatter and 1–2,000 characters:

```powershell
node --import tsx scripts/ash-memory/cli.ts remember --file "$env:USERPROFILE\ASH\Memory\00-Inbox\working-style.md"
```

Add `--project UUID` to limit the note to an existing saved project. Without it, the memory is available across the connected source. The exact source and canonical input file path determine a stable identity: retrying the same file/body does not create duplicates. Editing an already imported input file is rejected; edit its generated `30-Knowledge` note and apply it instead. Moving/copying an input file creates a different identity, so do not use renamed copies as retries.

## Apply an edit

In `30-Knowledge`, edit only the note body below its metadata. Then apply its exact relative filename:

```powershell
node --import tsx scripts/ash-memory/cli.ts apply "30-Knowledge/00000000-0000-4000-8000-000000000000.md"
```

Replace the example with the actual file. Saving Markdown alone does not change ASH recall. `apply` verifies the tracked file, source, current active memory, and revision. A concurrent ASH edit conflicts; forgetting a note cannot be undone by applying an old file. Apply does not change the project association or grant action permissions. Projects and discussions are exported references and cannot be applied as owner facts.

A saved DB change followed by a failed Markdown update returns exit code **2**, with `saved:true` and `vaultUpdated:false`. The change is already in ASH. Keep the edited note, resolve an unrelated conflicting file if necessary, and retry the same command. Exact body/project/revision matching allows completion without applying the change twice. Exit **1** means the operation could not be confirmed or was refused; exit **0** confirms the reported result. No failed publication rolls back a confirmed memory save.

## What is stored and recalled

- `00-Inbox`: untouched drafts, never silently imported or indexed.
- `10-Projects`: current saved project metadata and historical catalog caveats.
- `30-Knowledge`: active owner memories, with IDs, revisions, and source attribution.
- `80-Discussions`: eligible saved ASH discussions, with suggestions/proposals distinguished from saved actions.
- `70-Meta`: manifest and integrity metadata; do not edit.

`sync` exports the complete eligible supported snapshot or fails. It preserves edited or untracked files instead of overwriting them. Forgetting removes an unchanged managed copy at the next successful sync; handwritten copies elsewhere remain on disk. A stale or conflicting vault never restores forgotten data into recall.

`search` intentionally prints matching private excerpts for the local user, bounded to 30 results and a 200-character query. It searches the saved Markdown snapshot; it may be older than the live database. Run `sync` to reflect recent changes. It is not proof that an old record is still eligible for model recall. Other commands print sanitized status/counts only.

Imported notes participate in the existing production memory retrieval and normal Mac publication pipeline. This CLI does not force Mac sync or prove that a later background job used the note. Recall remains relevance-based and bounded; writing a large vault does not send the entire vault into every prompt. Raw Mac reports, credentials, email contents, hidden reasoning, and full official ChatGPT history are not newly exported.

There is no automatic file watcher or refresh schedule in this first version. Run `sync` to refresh the readable copy; use explicit `remember`/`apply` to change memory. This folder is inspectable memory, not a complete backup of all ASH data.

## Verification

`tests/ash-memory-cli.test.ts` uses temporary synthetic owner databases and modules. It covers Markdown import through production recall, exact retry identity, explicit revisioned application, forgotten/stale rejection, post-commit publication failure and recovery, sanitized output, missing/remote DB refusal, note validation, and absence of network/worker starts.
