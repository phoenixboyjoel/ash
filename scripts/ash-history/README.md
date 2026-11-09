# Local conversation backfill

This is a separate history importer, not the recent-chat catalog publisher and not
the older transcript-to-Inbox-note importer. It preserves visible ChatGPT message
branches as conversations, using the original conversation UUID.

Request an official ChatGPT account export. Keep the downloaded ZIP intact, and
extract it into a local folder. The current CLI accepts a JSON file or a directory
containing `conversations.json` / numbered `conversations*.json` files:

```powershell
node --import tsx scripts/ash-history/import.ts --input 'C:\path\to\extracted-export'
node --import tsx scripts/ash-history/import.ts --input 'C:\path\to\extracted-export' --apply
```

The first command previews; the second imports into the existing personal profile.
Neither starts a model, refresh worker, remote write, task or source-account change.
Preview does not modify records. Apply preserves each exact input file under the
personal database's `history-sources` directory before accepting its conversations.
The source copies remain private, local, and outside the packaged application.
Never print their contents or credentials. OneDrive/redirected destinations are
rejected. Original downloaded ZIP attachment bytes must remain preserved separately.

Imports use bounded byte/count batches. Retry the same inputs after interruption;
exact versions are deduplicated and committed batches remain saved. Source versions
are immutable. Only strictly newer dated versions replace the current pointer;
older versions are retained, and equal/missing-date conflicts are counted rather
than silently choosing one. A rejected record is reported by index and a sanitized
reason, not treated as successful import. Current limits: 256 MiB per JSON file,
100,000 records per file, 100,000 nodes and 32 MiB visible text per conversation;
45 MiB serialized CLI batch. Oversized input needs a separately verified path.

Home joins imported conversations with the existing catalog using exact UUIDs.
Existing source associations, owner stars and folder placements remain intact.
An explicit export `project_id` is mapped only to an existing exact registered
project identity. Titles and `gizmo_id` are never used to guess memberships.
Unmatched chats remain available for browsing/search; membership still requires
verified source evidence. Moving a chat into an ASH folder is independent of its
source-project identity. The importer does not invent new canonical projects.

The installed app must include this feature before imported transcripts can be read
there. Source release/installation status belongs in the verification document below.

## Coverage is not completeness

- All supported visible branches are preserved separately. Hidden reasoning,
  system/developer/tool messages and tool-directed assistant text are excluded from
  the readable archive; original export bytes are preserved unchanged.
- Named attachment references and unsupported-block counts are retained. Attachment
  **contents have not been imported or verified** by this CLI.
- The reader is a static local copy. It does not continue the original live ChatGPT
  conversation, transfer tools/account memory, or automatically acquire later messages.
- No run claims that the account or a project is completely transferred merely
  because every recognized record in one input file imported successfully.
- Missing project mappings, rejected records, older/conflicting versions and source
  omissions need reconciliation against the actual export, starting with OSRS.

See `docs/personal-control-center/conversation-backfill.md` for current verification.
