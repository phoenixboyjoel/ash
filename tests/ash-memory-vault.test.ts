import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir, rm, symlink, link, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { publishAshMemoryVault, searchAshMemoryVault, readAshMemoryVaultNote, acknowledgeAshMemoryVaultNote, inspectAshMemoryVault } from '../src/lib/ash-memory-vault';
import type { AshMemorySnapshot } from '../src/lib/ash-memory-snapshot';

const directories: string[] = [];
const date = '2026-10-27T12:00:00.000Z';
const sourceOrigin = 'https://vault.example.test';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
async function directory() { const path = await mkdtemp(join(tmpdir(), 'ash-memory-vault-')); directories.push(path); return path; }
function snapshot(): AshMemorySnapshot {
  const projectId = randomUUID();
  return { formatVersion: 1, sourceOrigin, sourceSnapshot: { generatedAt: date, fetchedAt: date },
    projects: [{ id: projectId, title: 'Synthetic project', status: 'someday', nextAction: 'Review the previous prototype.', updatedAt: date,
      catalog: { needsReview: true, summary: 'Historical source described a copper puzzle.', sourceUpdatedAt: null, observedAt: date, sourceMissing: false } }],
    entries: [{ id: randomUUID(), text: 'Prefer one concrete next step.', projectId, revision: 1, createdAt: date, updatedAt: date, source: null, isCorrection: false }],
    discussions: [{ id: randomUUID(), kind: 'chat', projectId, projectTitle: 'Synthetic project', userText: 'What can I do next?',
      assistantText: 'Consider testing the copper puzzle.', createdAt: date, status: 'completed' }],
    coverage: { complete: true, projects: 1, entries: 1, discussions: 1 } };
}
const noteFile = (value: AshMemorySnapshot) => `30-Knowledge/${value.entries[0].id}.md`;

function withFolders(value = snapshot()): AshMemorySnapshot {
  const parent = randomUUID(), child = randomUUID();
  return { ...value, organization: { revision: 1, updatedAt: date,
    folders: [{ id: parent, name: 'Parked collection', parentId: null, position: 0, disposition: 'on_hold' },
      { id: child, name: 'Synthetic channel', parentId: parent, position: 0, disposition: 'normal' }],
    projects: [{ projectId: value.projects[0].id, parentId: child, position: 0, title: value.projects[0].title, available: true }],
    conversations: [{ id: 'a'.repeat(64), title: 'Standalone channel chat', parentId: child, position: 1, source: 'codex', available: true, updatedAt: null }],
    coverage: { complete: true, folders: 2, projects: 1, conversations: 1 } } };
}

test('archive exports retain knowledge and history with explicit inherited archived markers', async () => {
  const root = await directory(), value = withFolders();
  const archive = { id: randomUUID(), name: 'Archive', parentId: null, position: 0, disposition: 'archived' as const };
  value.organization!.folders[0].parentId = archive.id;
  value.organization!.folders.unshift(archive); value.organization!.coverage.folders++;
  await publishAshMemoryVault(root, value);
  const projectText = await readFile(join(root, '10-Projects', value.projects[0].id + '.md'), 'utf8');
  assert.match(projectText, /Archived through folder placement: true/);
  assert.match(projectText, /On hold through folder placement: true/);
  assert.match(projectText, /Status: someday/);
  const folderText = await readFile(join(root, '20-Folders', value.organization!.folders[2].id + '.md'), 'utf8');
  assert.match(folderText, /Archived including parent folders: true/);
  assert.match(folderText, /Standalone channel chat/);
  assert.match(await readFile(join(root, noteFile(value)), 'utf8'), /Prefer one concrete next step/);
  assert.ok((await searchAshMemoryVault(root, 'copper')).length > 0);
});

test('folder references preserve grouping, chat titles and inherited hold without changing project status', async () => {
  const root = await directory(), value = withFolders();
  value.organization!.projects[0].projectId = value.organization!.projects[0].projectId.toUpperCase();
  value.organization!.projects[0].parentId = value.organization!.projects[0].parentId!.toUpperCase();
  value.organization!.conversations[0].parentId = value.organization!.conversations[0].parentId.toUpperCase();
  value.organization!.folders[1].parentId = value.organization!.folders[1].parentId!.toUpperCase();
  await publishAshMemoryVault(root, value);
  const child = value.organization!.folders[1];
  const folderText = await readFile(join(root, '20-Folders', child.id + '.md'), 'utf8');
  assert.match(folderText, /Home \/ Parked collection \/ Synthetic channel/);
  assert.match(folderText, /On hold including parent folders: true/);
  assert.match(folderText, /Standalone channel chat/);
  assert.match(folderText, /kind: "folder"/);
  const projectText = await readFile(join(root, '10-Projects', value.projects[0].id + '.md'), 'utf8');
  assert.match(projectText, /Status: someday/);
  assert.match(projectText, /On hold through folder placement: true/);
  assert.ok((await searchAshMemoryVault(root, 'Standalone channel')).some(record => record.kind === 'folder'));
  assert.equal((await publishAshMemoryVault(root, value)).written, 0);
});

test('folder moves and removal refresh managed references; missing organization cannot erase them', async () => {
  const root = await directory(), value = withFolders(), organization = value.organization!;
  await publishAshMemoryVault(root, value);
  const unsupported = { ...value }; delete unsupported.organization;
  await assert.rejects(publishAshMemoryVault(root, unsupported), /organization is unavailable/);
  const stale = structuredClone(value); stale.organization!.revision = 0; stale.organization!.folders = [];
  stale.organization!.projects[0].parentId = null; stale.organization!.conversations = [];
  stale.organization!.coverage = { complete: true, folders: 0, projects: 1, conversations: 0 };
  await assert.rejects(publishAshMemoryVault(root, stale), /revision cannot move backwards/);
  organization.revision++;
  organization.folders[1].parentId = null;
  organization.folders[1].position = 1;
  organization.folders[1].name = 'Returned channel';
  await publishAshMemoryVault(root, value);
  const projectText = await readFile(join(root, '10-Projects', value.projects[0].id + '.md'), 'utf8');
  assert.match(projectText, /Home \/ Returned channel/);
  assert.match(projectText, /On hold through folder placement: false/);
  organization.revision++; organization.folders = []; organization.projects[0].parentId = null; organization.conversations = [];
  organization.coverage = { complete: true, folders: 0, projects: 1, conversations: 0 };
  assert.equal((await publishAshMemoryVault(root, value)).removed, 2);
  assert.equal((await searchAshMemoryVault(root, 'Standalone channel')).length, 0);
  await assert.rejects(publishAshMemoryVault(root, unsupported), /organization is unavailable/);
});

test('editing folder Markdown needs review and cannot become an owner memory', async () => {
  const root = await directory(), value = withFolders();
  await publishAshMemoryVault(root, value);
  const file = '20-Folders/' + value.organization!.folders[0].id + '.md';
  await editBody(root, file, 'Edited local folder reference');
  assert.equal((await inspectAshMemoryVault(root)).changes.find(change => change.file === file)?.state, 'read-only');
  await assert.rejects(readAshMemoryVaultNote(root, file), /only tracked knowledge/);
  await assert.rejects(publishAshMemoryVault(root, value), /edited|changed|integrity/);
});
const manifestFile = (root: string) => join(root, '70-Meta', 'manifest.json');
async function readManifest(root: string) { return JSON.parse(await readFile(manifestFile(root), 'utf8')); }
async function editBody(root: string, file: string, body: string) {
  const path = join(root, file), previous = await readFile(path, 'utf8');
  await writeFile(path, previous.slice(0, previous.indexOf('\n---\n\n') + 6) + body + '\n', 'utf8');
}
after(async () => {
  for (const path of directories) {
    assert.ok(resolve(path).startsWith(resolve(tmpdir()) + sep));
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('publication preserves provenance and catalog caveats in readable Markdown; same snapshot is idempotent', async () => {
  const root = await directory(), value = snapshot();
  const result = await publishAshMemoryVault(root, value);
  assert.deepEqual(result, { projects: 1, memories: 1, discussions: 1, written: 4, removed: 0 });
  const manifest = await readManifest(root);
  assert.equal(manifest.sourceOrigin, sourceOrigin);
  assert.equal(manifest.records.length, 3);
  const knowledge = await readFile(join(root, noteFile(value)), 'utf8');
  assert.match(knowledge, /kind: "knowledge"/);
  assert.match(knowledge, /revision: 1/);
  assert.match(knowledge, /Prefer one concrete next step/);
  const project = await readFile(join(root, `10-Projects/${value.projects[0].id}.md`), 'utf8');
  assert.match(project, /Needs owner review: true/);
  assert.match(project, /Source updated: unknown/);
  assert.match(project, /does not confirm current owner intent/);
  const discussion = await readFile(join(root, `80-Discussions/chat-${value.discussions[0].id}.md`), 'utf8');
  assert.match(discussion, /Owner message/); assert.match(discussion, /Ash response \(suggestion\)/); assert.match(discussion, /status: "completed"/);
  assert.equal((await publishAshMemoryVault(root, value)).written, 0);
  assert.equal((await readdir(root)).includes('.ash-memory-vault.lock'), false);
});

test('owner inbox and untracked notes remain untouched and are never searched', async () => {
  const root = await directory(), value = snapshot();
  await mkdir(join(root, '00-Inbox'));
  await writeFile(join(root, '00-Inbox', 'owner.md'), 'unique inbox needle');
  await mkdir(join(root, '30-Knowledge'));
  await writeFile(join(root, '30-Knowledge', 'untracked.md'), 'unique untracked needle');
  await publishAshMemoryVault(root, value);
  assert.deepEqual(await searchAshMemoryVault(root, 'unique'), []);
  assert.equal(await readFile(join(root, '00-Inbox', 'owner.md'), 'utf8'), 'unique inbox needle');
  assert.equal(await readFile(join(root, '30-Knowledge', 'untracked.md'), 'utf8'), 'unique untracked needle');
});

test('publication rejects untracked filename collisions without adopting or overwriting them', async () => {
  const root = await directory(), value = snapshot();
  await mkdir(join(root, '30-Knowledge'));
  await writeFile(join(root, noteFile(value)), 'Owner draft with colliding UUID');
  await assert.rejects(publishAshMemoryVault(root, value), /untracked file/);
  assert.equal(await readFile(join(root, noteFile(value)), 'utf8'), 'Owner draft with colliding UUID');
  await assert.rejects(readFile(manifestFile(root)), { code: 'ENOENT' });
});

test('all indexed hashes are verified before any search result or overwrite is allowed', async () => {
  const root = await directory(), value = snapshot();
  await publishAshMemoryVault(root, value);
  const oldManifest = await readFile(manifestFile(root), 'utf8');
  await editBody(root, noteFile(value), 'Hand edited important correction');
  await assert.rejects(searchAshMemoryVault(root, 'copper'), /edited or missing managed file/);
  value.projects[0].title = 'Would otherwise change';
  await assert.rejects(publishAshMemoryVault(root, value), /edited or missing managed file/);
  assert.equal(await readFile(manifestFile(root), 'utf8'), oldManifest);
  assert.match(await readFile(join(root, `10-Projects/${value.projects[0].id}.md`), 'utf8'), /Synthetic project/);
  assert.match(await readFile(join(root, noteFile(value)), 'utf8'), /Hand edited important correction/);
});

test('explicit applied-body acknowledgment permits revision publication, while subsequent edits cannot be acknowledged', async () => {
  const root = await directory(), value = snapshot(), file = noteFile(value);
  await publishAshMemoryVault(root, value);
  await editBody(root, file, 'Remember the corrected preference.');
  const read = await readAshMemoryVaultNote(root, file);
  assert.deepEqual({ ...read, hash: undefined }, { id: value.entries[0].id, revision: 1, sourceOrigin, projectId: value.projects[0].id,
    text: 'Remember the corrected preference.', hash: undefined, source: null, isCorrection: false });
  await editBody(root, file, 'Changed after reading.');
  await assert.rejects(acknowledgeAshMemoryVaultNote(root, file, read.hash), /changed after apply/);
  await editBody(root, file, read.text);
  await acknowledgeAshMemoryVaultNote(root, file, read.hash);
  value.entries[0].text = read.text; value.entries[0].revision = 2;
  assert.equal((await publishAshMemoryVault(root, value)).written, 2); // Knowledge file plus its readable README label.
  assert.equal((await readAshMemoryVaultNote(root, file)).revision, 2);
  assert.equal((await searchAshMemoryVault(root, 'corrected preference')).length, 1);
});

test('frontmatter scope, revision and source references cannot be edited or imported from discussions/projects', async () => {
  const root = await directory(), value = snapshot(), file = noteFile(value);
  await publishAshMemoryVault(root, value);
  const original = await readFile(join(root, file), 'utf8');
  for (const changed of [original.replace('revision: 1', 'revision: 9'), original.replace(sourceOrigin, 'https://other.example.test'),
    original.replace(`projectId: "${value.projects[0].id}"`, 'projectId: null'), original.replace('sourceKind: null', 'sourceKind: "chat"')]) {
    await writeFile(join(root, file), changed);
    await assert.rejects(readAshMemoryVaultNote(root, file), /provenance|revision/);
  }
  await writeFile(join(root, file), original);
  for (const invalid of [`10-Projects/${value.projects[0].id}.md`, `80-Discussions/chat-${value.discussions[0].id}.md`, '../outside.md', file.replaceAll('/', '\\')]) {
    await assert.rejects(readAshMemoryVaultNote(root, invalid), /only tracked knowledge/);
  }
});

test('forgotten records are removed only when unchanged; an edited forgotten copy blocks publication', async () => {
  const root = await directory(), value = snapshot(), file = noteFile(value);
  await publishAshMemoryVault(root, value);
  const original = await readFile(join(root, file), 'utf8');
  const forgotten = { ...value, entries: [], discussions: [], coverage: { ...value.coverage, entries: 0, discussions: 0 } };
  await editBody(root, file, 'My unsaved edit');
  await assert.rejects(publishAshMemoryVault(root, forgotten), /edited or missing/);
  assert.equal((await readManifest(root)).records.length, 3);
  await writeFile(join(root, file), original);
  assert.equal((await publishAshMemoryVault(root, forgotten)).removed, 2);
  await assert.rejects(readFile(join(root, file)), { code: 'ENOENT' });
  assert.deepEqual(await searchAshMemoryVault(root, 'concrete'), []);
});

test('source stays fixed; only a newer authoritative revision can reassign a memory project', async () => {
  const root = await directory(), value = snapshot();
  await publishAshMemoryVault(root, value);
  await assert.rejects(publishAshMemoryVault(root, { ...value, sourceOrigin: 'local' }), /source scope/);
  const moved = structuredClone(value); moved.entries[0].projectId = null;
  await assert.rejects(publishAshMemoryVault(root, moved), /project scope/);
  moved.entries[0].revision = 2; await publishAshMemoryVault(root, moved);
  assert.equal((await readAshMemoryVaultNote(root, noteFile(moved))).projectId, null);
  value.entries[0].projectId = null;
  value.entries[0].revision = 1;
  await assert.rejects(publishAshMemoryVault(root, value), /revision cannot move backwards/);
});

test('strict manifest validation rejects paths, unknown fields, duplicate records and source scope mismatch', async () => {
  const root = await directory(), value = snapshot();
  await publishAshMemoryVault(root, value);
  const original = await readManifest(root);
  const cases = [
    { ...original, extra: 'untrusted' },
    { ...original, records: [...original.records, original.records[0]] },
    { ...original, records: [{ ...original.records[0], file: '../outside.md' }] },
    { ...original, records: [{ ...original.records[0], metadata: { ...original.records[0].metadata, sourceOrigin: 'local' } }] },
  ];
  for (const invalid of cases) {
    const text = JSON.stringify(invalid); await writeFile(manifestFile(root), text);
    await assert.rejects(searchAshMemoryVault(root, 'copper'), /invalid manifest/);
    await assert.rejects(publishAshMemoryVault(root, value), /invalid manifest/);
    assert.equal(await readFile(manifestFile(root), 'utf8'), text);
  }
});

test('metadata must match tracked manifest even when a corrupt manifest has a matching content hash', async () => {
  const root = await directory(), value = snapshot(), file = noteFile(value);
  await publishAshMemoryVault(root, value);
  const manifest = await readManifest(root);
  const changed = (await readFile(join(root, file), 'utf8')).replace('revision: 1', 'revision: 2');
  await writeFile(join(root, file), changed);
  manifest.records.find((record: { file: string }) => record.file === file).hash = digest(changed);
  await writeFile(manifestFile(root), JSON.stringify(manifest));
  await assert.rejects(searchAshMemoryVault(root, 'preference'), /metadata does not match/);
});

test('rejects relative, traversal, root-only, network and OneDrive paths before any write', async () => {
  const base = await directory(), value = snapshot();
  const invalid = ['relative-vault', resolve(base, '..') + sep + '..' + sep + 'escape', parseRoot(base), '\\\\server\\share\\vault', join(base, 'OneDrive - Studio', 'Memory')];
  for (const root of invalid) await assert.rejects(publishAshMemoryVault(root, value), /absolute local|unsafe vault root/);
  assert.deepEqual(await readdir(base), []);
});
function parseRoot(path: string) { return process.platform === 'win32' ? path.slice(0, 3) : '/'; }

test('symlink/junction ancestors, managed directories and hardlinked tracked files are refused', async () => {
  const base = await directory(), outside = await directory(), value = snapshot();
  const redirect = join(base, 'redirect');
  await symlink(outside, redirect, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(publishAshMemoryVault(join(redirect, 'Memory'), value), /symlink|redirected/);
  const root = join(base, 'ordinary'); await mkdir(root); await publishAshMemoryVault(root, value);
  await link(join(root, noteFile(value)), join(outside, 'copy.md'));
  await assert.rejects(searchAshMemoryVault(root, 'copper'), /single-link/);
  const other = join(base, 'other'); await mkdir(other);
  await symlink(outside, join(other, '30-Knowledge'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(publishAshMemoryVault(other, snapshot()), /symlink|redirected/);
});

test('existing publisher lock is never removed or stolen', async () => {
  const root = await directory(), value = snapshot(), lock = join(root, '.ash-memory-vault.lock');
  await writeFile(lock, 'Synthetic existing publisher');
  await assert.rejects(publishAshMemoryVault(root, value), /vault is locked/);
  assert.equal(await readFile(lock, 'utf8'), 'Synthetic existing publisher');
});

test('search results and excerpts are bounded; unmatching corrupt files still invalidate all matches', async () => {
  const root = await directory(), value = snapshot();
  value.entries = Array.from({ length: 35 }, () => ({ ...value.entries[0], id: randomUUID(), text: 'searchable ' + 'x'.repeat(1500) }));
  value.coverage.entries = value.entries.length;
  await publishAshMemoryVault(root, value);
  const matches = await searchAshMemoryVault(root, 'searchable');
  assert.equal(matches.length, 30);
  assert.ok(matches.every(item => item.excerpt.length <= 240 && item.kind === 'knowledge'));
  for (const bad of ['', 'a'.repeat(201), 'bad\0query']) await assert.rejects(searchAshMemoryVault(root, bad), /1–200/);
  await writeFile(join(root, `10-Projects/${value.projects[0].id}.md`), 'corrupt unrelated project');
  await assert.rejects(searchAshMemoryVault(root, 'searchable'), /edited or missing/);
});

test('invalid/incomplete snapshots and oversized full histories do not create a vault', async () => {
  const base = await directory(), value = snapshot(), root = join(base, 'Memory');
  await assert.rejects(publishAshMemoryVault(root, { ...value, coverage: { ...value.coverage, entries: 0 } }));
  assert.deepEqual(await readdir(base), []);
  value.discussions = Array.from({ length: 100 }, () => ({ ...value.discussions[0], id: randomUUID(), assistantText: 'x'.repeat(60_000) }));
  value.coverage.discussions = value.discussions.length;
  await assert.rejects(publishAshMemoryVault(root, value), /snapshot exceeds supported size/);
  assert.deepEqual(await readdir(base), []);
});

test('inspection distinguishes a missing manifest from invalid metadata or a missing root', async () => {
  const root = await directory();
  assert.deepEqual(await inspectAshMemoryVault(root), { initialized: false, sourceOrigin: null, changes: [] });
  await assert.rejects(inspectAshMemoryVault(join(root, 'absent')), /vault folder is missing/);
  await mkdir(join(root, '70-Meta'));
  await writeFile(manifestFile(root), '{broken manifest');
  await assert.rejects(inspectAshMemoryVault(root), /invalid manifest/);
  assert.equal(await readFile(manifestFile(root), 'utf8'), '{broken manifest');
});

test('inspection returns exact validated editable hashes and source provenance without importing anything', async () => {
  const root = await directory(), value = snapshot(), file = noteFile(value);
  value.entries[0].source = { kind: 'chat', id: value.discussions[0].id }; value.entries[0].isCorrection = true;
  await publishAshMemoryVault(root, value);
  assert.deepEqual(await inspectAshMemoryVault(root), { initialized: true, sourceOrigin, changes: [] });
  const manifestBefore = await readFile(manifestFile(root), 'utf8');
  await editBody(root, file, '  Corrected body after editing.  ');
  const actual = await readFile(join(root, file), 'utf8');
  const result = await inspectAshMemoryVault(root);
  assert.equal(result.changes.length, 1);
  assert.deepEqual(result.changes[0], { file, kind: 'knowledge', hash: digest(actual),
    expectedHash: JSON.parse(manifestBefore).records.find((record: { file: string }) => record.file === file).hash,
    state: 'editable', note: { id: value.entries[0].id, revision: 1, sourceOrigin, projectId: value.projects[0].id,
      text: 'Corrected body after editing.', hash: digest(actual), source: value.entries[0].source, isCorrection: true } });
  assert.deepEqual(await inspectAshMemoryVault(root), result);
  assert.equal(await readFile(manifestFile(root), 'utf8'), manifestBefore);
  assert.equal(await readFile(join(root, file), 'utf8'), actual);
});

test('inspection reports missing, read-only, provenance and invalid-body conflicts without treating deletion as forgetting', async () => {
  const root = await directory(), value = snapshot();
  value.entries = Array.from({ length: 4 }, () => ({ ...value.entries[0], id: randomUUID() })); value.coverage.entries = 4;
  await publishAshMemoryVault(root, value);
  const files = value.entries.map(entry => `30-Knowledge/${entry.id}.md`);
  await rm(join(root, files[0]));
  await editBody(root, files[1], '  ');
  await editBody(root, files[2], 'a'.repeat(2001));
  const original = await readFile(join(root, files[3]), 'utf8');
  await writeFile(join(root, files[3]), original.replace('revision: 1', 'revision: 2'));
  const project = `10-Projects/${value.projects[0].id}.md`;
  await editBody(root, project, 'Changed read-only project copy');
  await writeFile(join(root, 'README.md'), 'Changed read-only readme');
  const result = await inspectAshMemoryVault(root), states = new Map(result.changes.map(change => [change.file, change]));
  assert.equal(states.size, 6);
  assert.equal(states.get(files[0])?.state, 'missing'); assert.equal(states.get(files[0])?.hash, null);
  assert.equal(states.get(files[1])?.state, 'invalid-body'); assert.equal(states.get(files[2])?.state, 'invalid-body');
  assert.equal(states.get(files[3])?.state, 'provenance'); assert.equal(states.get(project)?.state, 'read-only');
  assert.equal(states.get('README.md')?.state, 'read-only');
  assert.ok(result.changes.every(change => change.note === undefined));
  assert.equal((await readManifest(root)).records.length, 6);
});

test('inspection never reads drafts or untracked notes, including unreadable or linked inbox contents', async () => {
  const root = await directory(), outside = await directory(), value = snapshot();
  await publishAshMemoryVault(root, value);
  await writeFile(join(root, '00-Inbox', 'invalid.md'), Buffer.from([0xff, 0, 0xfe]));
  await writeFile(join(root, '30-Knowledge', 'untracked.md'), 'untracked text');
  await symlink(outside, join(root, '00-Inbox', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await inspectAshMemoryVault(root), { initialized: true, sourceOrigin, changes: [] });
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readFile(join(root, '00-Inbox', 'invalid.md')), Buffer.from([0xff, 0, 0xfe]));
});

test('inspection fails closed on linked tracked files and publisher locks rather than returning partial edits', async () => {
  const root = await directory(), outside = await directory(), value = snapshot(), file = noteFile(value);
  await publishAshMemoryVault(root, value);
  await editBody(root, file, 'Eligible body change');
  const lock = join(root, '.ash-memory-vault.lock'); await writeFile(lock, 'existing publisher');
  await assert.rejects(inspectAshMemoryVault(root), /vault is locked/);
  assert.equal(await readFile(lock, 'utf8'), 'existing publisher'); await rm(lock);
  await link(join(root, file), join(outside, 'linked.md'));
  await assert.rejects(inspectAshMemoryVault(root), /single-link/);
});
