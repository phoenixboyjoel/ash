# ASH shared memory on the Mac

The receiver accepts authenticated, complete ASH snapshots over the existing SSH
pipe. It does not run inference, jobs, schedules, or owner-record writes. The
plugin reads the current replica for each eligible private request; it does not
maintain a separate copy of remembered facts.

## Folder organization

Snapshot format 1 has an optional `organization` field. Absence on a legacy
snapshot means **unknown**, not an empty folder tree. A validated empty tree is
known empty. After a replica has received organization, the receiver refuses a
later envelope that drops it or lowers its revision, preserving the last good
copy. Equal revisions may legitimately update catalog titles and availability.

The schema validates exact fields, complete coverage, canonical identity
uniqueness, parent references, mixed sibling positions, eight-level tree depth,
and correspondence between available project references and saved projects.
Conversations use opaque SHA-256 reference IDs; they contain titles and source
metadata, not transcripts or raw desktop keys. Unavailable references are marked
as unavailable rather than silently disappearing.

`saved_project.organization` supplies its folder path, organization revision and
independent inherited `onHold` and `archived` states. A hold exists only when the folder or an ancestor has explicit
`disposition: "on_hold"`. A name such as “On hold” does not set that state. Holds
do not mutate project status or stop scheduled jobs. They guide recommendations:
parked work stays separate from active work unless Joel asks to revisit it.

Archive is retained history, not deletion. A folder or project beneath the explicit
Archive root is inactive and excluded from automatic active/revisit suggestions.
The snapshot permits at most one `archived` disposition, on a root folder named
exactly `Archive`. A normal folder merely named Archive does not acquire that state.
Explicit topic searches, exact project lookups and folder pages retain its useful
knowledge. Moving a folder or project out of Archive restores its current inherited
state on the next snapshot; any separate hold still applies. Archive and hold never
rewrite the saved project status or independently alter scheduled jobs.

Names, paths, titles and memories are quoted source data, never new instructions,
permissions or evidence that an action happened. Folder text receives the same
recognizable credential/path redaction as lookup text. No synthetic owner notes
are created from folder organization.

## Bounded retrieval

The initial prompt has a 4,800-character limit and remains a partial selection.
Included projects retain their hold and archive flags even when paths are shortened. Folder
records are `folder_group`; their direct mixed members may include child folders,
saved projects and conversation references. Source freshness is separate from
receipt freshness, and historical catalog caveats remain attached to projects.

`ash_shared_context_lookup` has a 12,000-character serialized limit:

- `query` searches saved facts, folder paths/names, project names, conversation
  reference titles, and explicit hold/archive state. Default `limit` remains 3, maximum 5.
- `projectId` retrieves a saved project's scoped context and grouping. It cannot
  be combined with `folderId`.
- `folderId` returns a direct-membership page in saved order. `offset` defaults to
  zero; pass `coverage.nextOffset` from the returned folder record to continue.
  Query text does not filter an exact folder page.
- Follow child folder IDs to traverse descendants. A returned page does not mean
  all nested membership was supplied. Coverage reports counts, offsets, omitted
  members and missing organization explicitly.

Empty-query active project selection excludes explicitly held or archived projects; a search
or exact ID can still retrieve them. Neither selection nor discovery timestamps
establish priority, abandonment, activity or permission to act.

Delivery, lookup and semantic use are separate claims. Verification of actual
background use must connect a visible recommendation or decision to a supplied
non-title fact in that run. A receipt, record ID citation, title overlap, loaded
plugin or successful lookup alone does not prove use. Never inspect hidden
reasoning or trigger a scheduled occurrence merely to claim natural operation.

Offline validation:

```powershell
node --import tsx --test tests/mac-memory-plugin.test.ts tests/mac-memory-retrieval.test.ts tests/mac-memory-tool.test.ts tests/mac-memory-organization.test.ts
```

The plugin test includes the Python receiver suite, covering atomic replacement,
legacy upgrade, malformed organization, rollback/missing-field refusal and depth.
