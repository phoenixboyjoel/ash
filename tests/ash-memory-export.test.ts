import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createAshMemory, exportAshMemorySnapshot, getAshMemoryView, setAshDiscussionForgotten, updateAshMemory } from '../src/lib/ash-memory';
import { ASH_MEMORY_SNAPSHOT_MAX_BYTES, ashMemorySnapshotSchema, validateAshMemorySnapshot } from '../src/lib/ash-memory-snapshot';
import { daybookConversationId } from '../src/lib/ash-chat-store';
import { closeDatabase, createItem, db, OWNER_ID } from '../src/lib/store';
import type { OrganizerItem } from '../src/lib/types';

const original = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN'] as const;
const origin = 'https://memory-export.example';
const stamp = '2026-10-22T12:00:00.000Z';
let directory: string;
const input = (projects: OrganizerItem[] = [], sourceOrigin = origin) => ({ sourceOrigin, projects, sourceGeneratedAt: stamp, sourceFetchedAt: stamp });

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-memory-export-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await getAshMemoryView(input());
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM ash_turns', 'DELETE FROM items', 'DELETE FROM ash_memories',
    'DELETE FROM ash_memory_exclusions', 'DELETE FROM ash_memory_projects', 'DROP TABLE IF EXISTS ash_action_proposals'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const project = (title = 'Synthetic export project') => createItem({ kind: 'project', title, nextAction: 'Saved next step' });
async function addTurns(p: OrganizerItem, count: number, options: { source?: string; owner?: string; status?: string; assistant?: string } = {}) {
  const source = options.source ?? origin;
  const conversation = source === 'local' ? p.id : daybookConversationId(source, p.id);
  const rows = Array.from({ length: count }, (_, index) => ({ id: randomUUID(), user: `Synthetic discussion ${index}` }));
  for (let offset = 0; offset < count; offset += 100) await (await db()).batch(rows.slice(offset, offset + 100).map(row => ({
    sql: `INSERT INTO ash_turns(request_id,owner_id,project_id,user_text,assistant_text,status,context_snapshot,context_generated_at,lease_token,lease_expires_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'not exported',?,'not exported',?,?,?)`,
    args: [row.id, options.owner ?? OWNER_ID, conversation, row.user, options.assistant ?? 'Historical suggestion.', options.status ?? 'completed', stamp, stamp, stamp, stamp],
  })), 'write');
  return rows;
}
async function addNotes(count: number, source = origin) {
  for (let offset = 0; offset < count; offset += 100) await (await db()).batch(Array.from({ length: Math.min(100, count - offset) }, (_, index) => ({
    sql: `INSERT INTO ash_memories(owner_id,source_origin,id,revision,text,project_id,source_kind,source_id,forgotten,create_payload,created_at,updated_at)
      VALUES(?,?,?,1,?,NULL,NULL,NULL,0,'{"replaceSource":false}',?,?)`,
    args: [OWNER_ID, source, randomUUID(), `Synthetic memory ${offset + index}`, stamp, stamp],
  })), 'write');
}
async function addProposals(p: OrganizerItem, source = origin) {
  await (await db()).execute(`CREATE TABLE IF NOT EXISTS ash_action_proposals(request_id TEXT PRIMARY KEY,owner_id TEXT,source_origin TEXT,project_id TEXT,status TEXT,message TEXT,reply TEXT,created_at TEXT)`);
  const statuses = ['ready', 'clarification', 'saved', 'dismissed', 'planning', 'saving', 'uncertain', 'failed'];
  await (await db()).batch(statuses.map(status => ({ sql: 'INSERT INTO ash_action_proposals VALUES(?,?,?,?,?,?,?,?)',
    args: [randomUUID(), OWNER_ID, source, p.id, status, `Synthetic ${status} discussion`, `Synthetic ${status} reply`, stamp] })), 'write');
}

test('export includes complete eligible data beyond browser caps with original text and deterministic hashes', async () => {
  const p = await project(); const second = await project('Second project');
  const fullText = 'Older context. '.repeat(600) + 'The distant decision remains available.';
  await addTurns(p, 35, { assistant: fullText }); await addNotes(205);
  const view = await getAshMemoryView(input([p, second]));
  assert.equal(view.entries.length, 200); assert.equal(view.discussions.length, 30);
  const exported = await exportAshMemorySnapshot(input([p, second]));
  assert.deepEqual(exported.snapshot.coverage, { complete: true, projects: 2, entries: 205, discussions: 35 });
  assert.ok(exported.snapshot.discussions.every(value => value.assistantText === fullText));
  assert.equal(exported.serialized, JSON.stringify(exported.snapshot));
  assert.equal(exported.contentHash, createHash('sha256').update(exported.serialized, 'utf8').digest('hex'));
  const reordered = await exportAshMemorySnapshot(input([second, p]));
  assert.equal(reordered.serialized, exported.serialized); assert.equal(reordered.contentHash, exported.contentHash);
  assert.doesNotMatch(exported.serialized, /not exported|context_snapshot|lease_token|create_payload/);
  closeDatabase();
  assert.equal((await exportAshMemorySnapshot(input([p, second]))).contentHash, exported.contentHash);
});

test('export excludes foreign scopes, unknown chats, ineligible states and forgotten content', async () => {
  const p = await project(), unknown = await project('Unknown project'); const base = input([p]);
  const turns = await addTurns(p, 2);
  await addTurns(p, 1, { source: 'local' }); await addTurns(p, 1, { source: 'https://foreign.example' });
  await addTurns(p, 1, { owner: 'foreign-owner' }); await addTurns(unknown, 1);
  for (const status of ['running', 'failed', 'interrupted']) await addTurns(p, 1, { status });
  await addProposals(p); await addProposals(p, 'https://foreign.example');
  await createAshMemory({ ...base, id: randomUUID(), text: 'Active owner memory.' });
  const forgotten = await createAshMemory({ ...base, id: randomUUID(), text: 'Forgotten secret phrase.' });
  await updateAshMemory({ ...base, id: forgotten.id, expectedRevision: 1, forgotten: true });
  await createAshMemory({ ...input([p], 'local'), id: randomUUID(), text: 'Local sample secret.' });
  await setAshDiscussionForgotten({ ...base, source: { kind: 'chat', id: turns[0].id }, forgotten: true });
  const exported = await exportAshMemorySnapshot(base);
  assert.equal(exported.snapshot.entries.length, 1);
  assert.deepEqual(exported.snapshot.discussions.map(value => value.status).sort(), ['clarification', 'completed', 'dismissed', 'ready', 'saved']);
  assert.equal(exported.snapshot.discussions.filter(value => value.kind === 'chat')[0].id, turns[1].id);
  assert.doesNotMatch(exported.serialized, /Forgotten secret phrase|Local sample secret|foreign-owner/);
  await assert.rejects(exportAshMemorySnapshot(base, 'foreign-owner'), { status: 403 });
});

test('correction export replaces excluded source atomically and forget/restore changes the content identity', async () => {
  const p = await project(); const base = input([p]); const [turn] = await addTurns(p, 1);
  const previous = await exportAshMemorySnapshot(base);
  const id = randomUUID();
  const correction = await createAshMemory({ ...base, id, text: 'Corrected owner decision.', source: { kind: 'chat', id: turn.id }, replaceSource: true });
  const corrected = await exportAshMemorySnapshot(base);
  assert.equal(corrected.snapshot.discussions.length, 0);
  assert.deepEqual(corrected.snapshot.entries.map(value => ({ id: value.id, correction: value.isCorrection, source: value.source })),
    [{ id, correction: true, source: { kind: 'chat', id: turn.id } }]);
  assert.notEqual(corrected.contentHash, previous.contentHash);
  assert.equal((await (await db()).execute({ sql: 'SELECT user_text FROM ash_turns WHERE request_id=?', args: [turn.id] })).rows[0].user_text, turn.user);
  await updateAshMemory({ ...base, id, expectedRevision: correction.revision, forgotten: true });
  const forgotten = await exportAshMemorySnapshot(base);
  assert.equal(forgotten.snapshot.entries.length, 0); assert.equal(forgotten.snapshot.discussions.length, 0);
  assert.doesNotMatch(forgotten.serialized, /Corrected owner decision|Synthetic discussion/);
  await updateAshMemory({ ...base, id, expectedRevision: 2, forgotten: false });
  const restored = await exportAshMemorySnapshot(base);
  assert.equal(restored.snapshot.entries[0].revision, 3); assert.equal(restored.snapshot.entries[0].text, correction.text);
  assert.notEqual(restored.contentHash, forgotten.contentHash);
});

test('known deleted-project discussion provenance survives without making the project current again', async () => {
  const p = await project(); await addTurns(p, 1);
  await exportAshMemorySnapshot(input([p]));
  const exported = await exportAshMemorySnapshot(input());
  assert.equal(exported.snapshot.projects.length, 0);
  assert.equal(exported.snapshot.discussions[0].projectId, p.id);
  assert.equal(exported.snapshot.discussions[0].projectTitle, p.title);
});

test('entry cap fails instead of publishing a partial replica', async () => {
  await addNotes(2001);
  await assert.rejects(exportAshMemorySnapshot(input()), { status: 503 });
});

test('discussion cap fails instead of publishing a partial replica', async () => {
  const p = await project(); await addTurns(p, 5001);
  await assert.rejects(exportAshMemorySnapshot(input([p])), { status: 503 });
});

test('raw UTF-8 and final escaped JSON byte budgets both fail closed', async () => {
  const p = await project(); await addTurns(p, 85, { assistant: 'x'.repeat(64000) });
  await assert.rejects(exportAshMemorySnapshot(input([p])), { status: 503 });
  await (await db()).execute('DELETE FROM ash_turns');
  // Each backslash occupies one raw byte and two JSON bytes: raw data fits, serialized output does not.
  await addTurns(p, 50, { assistant: '\\'.repeat(60000) });
  assert.ok(50 * 60000 < ASH_MEMORY_SNAPSHOT_MAX_BYTES);
  await assert.rejects(exportAshMemorySnapshot(input([p])), { status: 503 });
});

test('portable schema rejects corrupt coverage, provenance, origins, dates and unexpected fields', async () => {
  const p = await project(); const base = input([p]); await addTurns(p, 1);
  await createAshMemory({ ...base, id: randomUUID(), text: 'Valid owner fact.' });
  const { snapshot } = await exportAshMemorySnapshot(base);
  assert.deepEqual(validateAshMemorySnapshot(snapshot), snapshot);
  const invalid: unknown[] = [
    { ...snapshot, privateToken: 'must not pass' },
    { ...snapshot, sourceOrigin: origin + '/extra' },
    { ...snapshot, sourceSnapshot: { ...snapshot.sourceSnapshot, generatedAt: 'yesterday' } },
    { ...snapshot, coverage: { ...snapshot.coverage, entries: 7 } },
    { ...snapshot, entries: [{ ...snapshot.entries[0], isCorrection: true }] },
    { ...snapshot, discussions: [{ ...snapshot.discussions[0], status: 'failed' }] },
    { ...snapshot, discussions: [{ ...snapshot.discussions[0], kind: 'organizer' }] },
    { ...snapshot, projects: [snapshot.projects[0], snapshot.projects[0]], coverage: { ...snapshot.coverage, projects: 2 } },
  ];
  for (const value of invalid) assert.equal(ashMemorySnapshotSchema.safeParse(value).success, false);
  await assert.rejects(exportAshMemorySnapshot({ ...base, sourceFetchedAt: 'not a timestamp' }));
});
