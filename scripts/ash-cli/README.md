# ASH local CLI

Installed with ASH 0.1.27. In PowerShell:

```powershell
$ash = "$env:LOCALAPPDATA\Programs\ash-desktop\ash-cli.exe"
& $ash help
& $ash status
& $ash projects --query "Shonen"
& $ash channels
& $ash library
& $ash favorite PROJECT_ID on
& $ash collection create "Special attention"
& $ash collection add COLLECTION_ID PROJECT_ID
& $ash folder create "Ideas"
& $ash activity
```

Use actual IDs returned by `projects`, `library` and `folders`. Names with spaces must be quoted. `collection remove COLLECTION_ID PROJECT_ID` removes a membership, never a project. No deletion command is exposed.

The launcher is deliberately not added to PATH. Its executable and script are fixed; arguments are passed directly to bundled Node, without a shell. Node startup injection variables are removed. Existing Windows owner profile `~/.ash-desktop/desktop-profile.json` is validated, including existing local database and owner identity. No new credentials, authorization grants, HTTP command endpoint or listener are created. CLI access has the same OS-user/local-file trust boundary as the existing memory CLI. Do not share the workspace profile or database.

Supported writes are favorites, collection creation/renaming/membership, and folder creation/renaming. Existing ASH revision checks, validation, owner/source scoping and mutation receipts are reused. Channel candidates and their saved status can be read. Channel account changes, publishing, source refresh, remote project editing, chat/model calls, arbitrary shell/SQL and settings/authentication changes are not supported.

Every command except help/activity records a durable local lifecycle. Standard output uses JSON Lines with `progress`, `result` and `error` records; profile/startup failures use stderr. Exit codes: 0 success, 1 rejected, 2 uncertain. Results can contain requested private workspace data; public activity omits arguments, project bodies, profile locations and credentials. Activity is shown for the connected workspace and requires existing app authentication.

Open ASH → Activity. It polls the existing authenticated endpoint once per second while visible, keeps the last read if unavailable, and labels its last check. Fast operations may finish between polls; their accepted/read-or-save/completed timeline remains visible. Successful CLI changes notify the Home and library views to refresh. History is retained across restarts and is available when the app next opens if commands were run while closed. The UI shows the newest 100 commands.

Project data remains the cached Daybook source copy: `status`, `projects` and `channels` include source timestamps and stale state. This CLI does not replace or refresh the hosted source, and local metadata is not device sync.

## Safe retries

For automation, supply a stable `--request-id UUID` to a mutation. Exact repeats return the original receipt; reusing it for different arguments is rejected. Optionally supply `--expect-revision N` from `library` or `folders` to enforce the revision observed by the caller. Concurrent edits cause a rejection rather than overwriting later changes.

An interrupted process can leave a running receipt. After 60 seconds the app labels it Needs checking. Use `ash-cli retry REQUEST_ID` for a prepared mutation with an uncertain outcome; it replays the exact original request, allowing the existing idempotent service receipt to confirm a committed change without applying it twice. It does not invent a new request or merge stale revisions. A fresh running command cannot be retried, and rejected commands require a new explicit command after checking the error. Read-only commands can simply be run again. If profile/database validation fails, nothing is created to replace it.

## Development

`scripts/desktop/stage.mjs` bundles `main.ts` using existing esbuild and compiles the fixed C# launcher using the installed Windows .NET Framework compiler. Existing backend dependencies are used. `verify-package.mjs` checks staged/package hash parity, launcher help with hostile inherited NODE_OPTIONS, native database resolution and absence of known secrets. Fixture coverage is in `tests/ash-cli.test.ts`. No test needs external services or real project changes.
