import { before, beforeEach, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { db, closeDatabase, OWNER_ID } from '../src/lib/store';
import { getAshMemoryView, updateAshMemory, exportAshMemorySnapshot } from '../src/lib/ash-memory';
import { validateAshMacMemorySnapshot, type AshMacMemoryNativeRecord, type AshMacMemorySnapshot } from '../src/lib/ash-mac-memory-schema';
import { applyAshMacMemorySnapshot, getAshMacMemoryView, getAshMacMemoryStats, getAshMacMemoryContextCandidates,
  setAshMacMemoryForgotten, correctAshMacMemory } from '../src/lib/ash-mac-memory-store';

const original = { ...process.env }, envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN'] as const;
const origin = 'https://mac-return.example', installationId = randomUUID(), stamp = '2026-10-22T12:00:00.000Z';
const scope = { sourceOrigin: origin, installationId };
let directory: string;
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-mac-return-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await getAshMemoryView({ sourceOrigin: origin, projects: [] });
  await getAshMacMemoryStats(scope);
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM ash_mac_memory_imports', 'DELETE FROM ash_mac_memory_records',
    'DELETE FROM ash_mac_memory_controls', 'DELETE FROM ash_mac_memory_corrections', 'DELETE FROM ash_memories',
    'DELETE FROM ash_memory_exclusions', 'DELETE FROM ash_memory_projects', 'DELETE FROM ash_turns'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function note(overrides: Partial<AshMacMemoryNativeRecord> = {}): AshMacMemoryNativeRecord {
  return { id: randomUUID(), kind: 'memory_file', title: 'Synthetic studio reference', text: 'The observatory uses blue lanterns.',
    occurredAt: stamp, updatedAt: stamp, outcome: 'saved', sourceLabel: 'Mac memory reference', ...overrides };
}
function snapshot(records: AshMacMemoryNativeRecord[], second = 0, overrides: Partial<AshMacMemorySnapshot> = {}): AshMacMemorySnapshot {
  return { formatVersion: 1, ...scope, generatedAt: new Date(Date.parse(stamp) + second * 1000).toISOString(), complete: true, records,
    coverage: { memoryFiles: records.filter(row => row.kind === 'memory_file').length, backgroundRuns: records.filter(row => row.kind === 'background_run').length }, ...overrides };
}
const view = (extra = {}) => getAshMacMemoryView({ ...scope, ...extra });

test('complete inventories are atomic, canonical, idempotent and reject stale/conflicting versions', async () => {
  const a = note(), b = note();
  const first = await applyAshMacMemorySnapshot(snapshot([a, b]));
  assert.equal(first.changedRecords, 2); assert.equal(first.stats.available, 2);
  const replay = await applyAshMacMemorySnapshot(snapshot([b, a]));
  assert.equal(replay.replayed, true); assert.equal(replay.applied, false);
  await assert.rejects(applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'Conflicting same timestamp' }])), { status: 409 });
  assert.equal((await view()).records.length, 2);
  await applyAshMacMemorySnapshot(snapshot([a, b], 1));
  assert.ok((await view()).records.every(row => row.revision === 1));
  await assert.rejects(applyAshMacMemorySnapshot(snapshot([a], 0)), { status: 409 });
  const changed = await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'The observatory uses green lanterns.' }, b], 2));
  assert.equal(changed.changedRecords, 1);
  assert.equal((await view()).records.find(row => row.id === a.id)!.revision, 2);
  const table = (await (await db()).execute('SELECT COUNT(*) AS count FROM ash_memories')).rows[0];
  assert.equal(Number(table.count), 0, 'raw imports must not become owner notes');
});

test('local suppression survives revisions, missing inventory, reopening and reappearance', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const forgotten = await setAshMacMemoryForgotten({ ...scope, id: a.id, expectedControlRevision: 0, forgotten: true });
  assert.equal(forgotten.controlRevision, 1); assert.equal((await view()).records.length, 0);
  await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'New native version must stay forgotten.' }], 1));
  assert.equal((await view()).records.length, 0);
  const missing = await applyAshMacMemorySnapshot(snapshot([], 2));
  assert.equal(missing.unavailableRecords, 1);
  closeDatabase();
  const unavailable = (await view({ includeForgotten: true, includeUnavailable: true })).records[0];
  assert.equal(unavailable.sourceAvailable, false); assert.equal(unavailable.forgotten, true);
  await setAshMacMemoryForgotten({ ...scope, id: a.id, expectedControlRevision: 1, forgotten: false });
  assert.equal((await view()).records.length, 0, 'restore must not resurrect a missing native source');
  await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'New native version must stay forgotten.' }], 3));
  assert.equal((await view()).records[0].revision, 2);
  assert.equal((await view()).records[0].forgotten, false, 'explicit restore survives reappearance');
});

test('forget exact retry is safe while intervening restore cannot be overwritten', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const operation = { ...scope, id: a.id, expectedControlRevision: 0, forgotten: true };
  const first = await setAshMacMemoryForgotten(operation);
  assert.deepEqual(await setAshMacMemoryForgotten(operation), first);
  await setAshMacMemoryForgotten({ ...scope, id: a.id, expectedControlRevision: 1, forgotten: false });
  await assert.rejects(setAshMacMemoryForgotten(operation), { status: 409 });
  assert.equal((await view()).records[0].forgotten, false);
});

test('corrections are owner notes with durable provenance, and raw sources stay out of forward export', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const correction = { ...scope, id: a.id, requestId: randomUUID(), expectedRevision: 1, expectedControlRevision: 0,
    text: 'Owner correction: the observatory now uses amber lanterns.' };
  const saved = await correctAshMacMemory(correction);
  assert.equal(saved.memoryId, correction.requestId);
  assert.equal((await view()).records.length, 0);
  const ownerNotes = await getAshMemoryView({ sourceOrigin: origin, projects: [] });
  assert.equal(ownerNotes.entries[0].text, correction.text); assert.equal(ownerNotes.entries[0].source, null);
  const provenance = (await view({ includeForgotten: true })).records[0];
  assert.equal(provenance.correctionId, saved.memoryId); assert.equal(provenance.forgotten, true);
  const exported = await exportAshMemorySnapshot({ sourceOrigin: origin, projects: [], sourceGeneratedAt: stamp, sourceFetchedAt: stamp });
  assert.match(exported.serialized, /Owner correction/); assert.doesNotMatch(exported.serialized, /uses blue lanterns/);
  assert.equal(exported.snapshot.entries[0].isCorrection, false); // Ordinary v1-compatible owner fact, provenance remains local.
  await updateAshMemory({ sourceOrigin: origin, projects: [], id: saved.memoryId, expectedRevision: 1, text: 'Owner edited correction.' });
  await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'Native source changed again.' }], 1));
  assert.equal((await getAshMemoryView({ sourceOrigin: origin, projects: [] })).entries[0].text, 'Owner edited correction.');
  assert.equal((await view()).records.length, 0);
  await updateAshMemory({ sourceOrigin: origin, projects: [], id: saved.memoryId, expectedRevision: 2, forgotten: true });
  assert.equal((await view()).records.length, 0, 'forgetting the correction must not unsuppress the native source');
});

test('correction retries never reapply suppression or overwrite owner edits; stale changes and collisions fail atomically', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const operation = { ...scope, id: a.id, requestId: randomUUID(), expectedRevision: 1, expectedControlRevision: 0, text: 'Corrected fact.' };
  await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'New revision.' }], 1));
  await assert.rejects(correctAshMacMemory(operation), { status: 409 });
  assert.equal((await getAshMemoryView({ sourceOrigin: origin, projects: [] })).entries.length, 0);
  const current = { ...operation, expectedRevision: 2 };
  const saved = await correctAshMacMemory(current);
  await setAshMacMemoryForgotten({ ...scope, id: a.id, expectedControlRevision: 1, forgotten: false });
  const retried = await correctAshMacMemory(current);
  assert.equal(retried.memoryId, saved.memoryId); assert.equal(retried.replayed, true);
  assert.equal((await view()).records[0].forgotten, false);
  await assert.rejects(correctAshMacMemory({ ...current, text: 'Changed retry payload.' }), { status: 409 });
  assert.equal((await getAshMemoryView({ sourceOrigin: origin, projects: [] })).entries.length, 1);
  await applyAshMacMemorySnapshot(snapshot([], 2));
  await assert.rejects(correctAshMacMemory({ ...operation, requestId: randomUUID(), expectedRevision: 2, expectedControlRevision: 2 }), { status: 409 });
});

test('source origins, installations and owners are isolated and source type cannot be rebound', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const foreign = { ...scope, installationId: randomUUID() };
  await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'Other installation reference.' }], 0, foreign));
  assert.doesNotMatch(JSON.stringify(await view()), /Other installation/);
  assert.equal((await getAshMacMemoryView(foreign)).records[0].text, 'Other installation reference.');
  assert.equal((await getAshMacMemoryView({ ...scope, sourceOrigin: 'https://other.example' })).records.length, 0);
  await assert.rejects(getAshMacMemoryView(scope, 'stranger'), { status: 403 });
  await assert.rejects(applyAshMacMemorySnapshot(snapshot([a]), 'stranger'), { status: 403 });
  await assert.rejects(setAshMacMemoryForgotten({ ...scope, id: randomUUID(), expectedControlRevision: 0, forgotten: true }), { status: 404 });
  await assert.rejects(applyAshMacMemorySnapshot(snapshot([{ ...a, kind: 'background_run', outcome: 'succeeded' }], 1)), { status: 409 });
  assert.equal((await view()).records[0].kind, 'memory_file');
});

test('full-text search finds old late facts, context is bounded, and forgotten sources never become candidates', async () => {
  const old = note({ text: 'Background filler. '.repeat(2500) + 'The obsidian compass belongs in the west observatory.', occurredAt: '2025-01-01T00:00:00.000Z' });
  const records = [old, ...Array.from({ length: 105 }, (_, index) => note({ title: `Recent synthetic ${index}`, text: 'Unrelated reference.' }))];
  await applyAshMacMemorySnapshot(snapshot(records));
  const first = await view(); assert.equal(first.records.length, 100); assert.equal(first.more, true);
  assert.equal((await view({ offset: first.nextOffset })).records.length, 6);
  const search = await view({ query: 'obsidian compass' });
  assert.equal(search.records.length, 1); assert.equal(search.records[0].id, old.id); assert.equal(search.records[0].shortened, true);
  assert.match(search.records[0].text, /obsidian compass/); assert.ok(search.records[0].text.length <= 1200);
  const context = await getAshMacMemoryContextCandidates({ ...scope, query: 'obsidian compass' });
  assert.equal(context.records[0].evidence, 'reported_only'); assert.ok(context.records[0].text.length <= 1000);
  await setAshMacMemoryForgotten({ ...scope, id: old.id, expectedControlRevision: 0, forgotten: true });
  assert.equal((await getAshMacMemoryContextCandidates({ ...scope, query: 'obsidian compass' })).records.length, 0);
  assert.equal((await view({ query: 'obsidian compass', includeForgotten: true })).records.length, 1);
  await assert.rejects(view({ limit: 101 }));
});

test('failed and successful attempts stay separate and every imported summary remains a reported claim', async () => {
  const failed = note({ kind: 'background_run', outcome: 'failed', title: 'Synthetic background attempt', text: 'The run did not finish.' });
  const succeeded = note({ kind: 'background_run', outcome: 'succeeded', title: failed.title, text: 'Mac reported completing the review.' });
  await applyAshMacMemorySnapshot(snapshot([failed, succeeded]));
  const records = (await view()).records;
  assert.deepEqual(records.map(row => row.outcome).sort(), ['failed', 'succeeded']);
  assert.ok(records.every(row => row.evidence === 'reported_only'));
  assert.equal((await getAshMacMemoryStats(scope)).backgroundRuns, 2);
});

test('strict schema rejects partial/duplicate/oversized inventories and nonterminal report shapes without changing data', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  for (const invalid of [
    { ...snapshot([a], 1), complete: false }, { ...snapshot([a], 1), unexpected: true },
    { ...snapshot([a], 1), coverage: { memoryFiles: 0, backgroundRuns: 0 } }, snapshot([a, a], 1),
    snapshot([{ ...a, text: '' }], 1), snapshot([{ ...a, text: 'x\0y' }], 1),
    snapshot([{ ...a, kind: 'background_run', outcome: 'saved' }], 1),
    snapshot([{ ...a, kind: 'background_run', outcome: 'succeeded', text: 'x'.repeat(65537) }], 1),
    snapshot(Array.from({ length: 2001 }, () => note()), 1),
    snapshot(Array.from({ length: 21 }, () => note({ text: 'x'.repeat(262144) })), 1),
  ]) await assert.rejects(applyAshMacMemorySnapshot(invalid));
  assert.equal((await view()).records.length, 1);
  assert.equal((await getAshMacMemoryStats(scope)).generatedAt, stamp);
  assert.throws(() => validateAshMacMemorySnapshot({ ...snapshot([a]), sourceOrigin: origin + '/path' }));
});

test('correction initialization and project checks fail before source suppression', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const operation = { ...scope, id: a.id, requestId: randomUUID(), expectedRevision: 1, expectedControlRevision: 0, text: 'Owner statement.' };
  await assert.rejects(correctAshMacMemory({ ...operation, projectId: randomUUID(), projectIds: [] }), { status: 404 });
  await (await db()).execute('DROP TABLE ash_memories');
  await assert.rejects(correctAshMacMemory(operation), { status: 503 });
  assert.equal((await view()).records[0].forgotten, false);
  closeDatabase();
  await getAshMemoryView({ sourceOrigin: origin, projects: [] });
});
