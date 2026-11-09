import { before, beforeEach, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { db, closeDatabase, OWNER_ID } from '../src/lib/store';
import { getAshMemoryView, exportAshMemorySnapshot } from '../src/lib/ash-memory';
import type { AshMacMemoryNativeRecord, AshMacMemorySnapshot } from '../src/lib/ash-mac-memory-schema';
import { applyAshMacMemorySnapshot, getAshMacMemoryView, setAshMacMemoryForgotten } from '../src/lib/ash-mac-memory-store';
import { ASH_CATCHUP_SNOOZE_MS, getAshCatchUpView, changeAshCatchUpReview } from '../src/lib/ash-catchup-store';
import type { AshCatchUpChangeInput, AshCatchUpViewInput } from '../src/lib/ash-catchup-types';

const original = { ...process.env }, envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN'] as const;
const stamp = '2026-10-22T12:00:00.000Z', now = Date.parse(stamp);
const scope = { sourceOrigin: 'https://catchup-test.example', installationId: randomUUID() };
let directory: string;
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-catchup-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await getAshMemoryView({ sourceOrigin: scope.sourceOrigin, projects: [] });
  await getAshCatchUpView(scope, OWNER_ID, now);
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM ash_catchup_reviews', 'DELETE FROM ash_catchup_requests',
    'DELETE FROM ash_mac_memory_imports', 'DELETE FROM ash_mac_memory_records', 'DELETE FROM ash_mac_memory_controls',
    'DELETE FROM ash_mac_memory_corrections', 'DELETE FROM ash_memories', 'DELETE FROM ash_memory_exclusions',
    'DELETE FROM ash_memory_projects', 'DELETE FROM ash_turns'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function note(overrides: Partial<AshMacMemoryNativeRecord> = {}): AshMacMemoryNativeRecord {
  return { id: randomUUID(), kind: 'memory_file', title: 'Synthetic reference', text: 'The observatory uses blue lanterns.',
    occurredAt: stamp, updatedAt: stamp, outcome: 'saved', sourceLabel: 'Mac memory reference', ...overrides };
}
function snapshot(records: AshMacMemoryNativeRecord[], second = 0, extra: Partial<AshMacMemorySnapshot> = {}): AshMacMemorySnapshot {
  return { formatVersion: 1, ...scope, generatedAt: new Date(now + second * 1000).toISOString(), complete: true, records,
    coverage: { memoryFiles: records.filter(row => row.kind === 'memory_file').length,
      backgroundRuns: records.filter(row => row.kind === 'background_run').length }, ...extra };
}
const view = (extra: Partial<AshCatchUpViewInput> = {}, at = now) => getAshCatchUpView({ ...scope, ...extra }, OWNER_ID, at);
function operation(id: string, extra: Partial<AshCatchUpChangeInput> = {}): AshCatchUpChangeInput {
  return { ...scope, id, requestId: randomUUID(), expectedRevision: 1, expectedReviewRevision: 0, action: 'review', ...extra };
}
const change = (input: AshCatchUpChangeInput, at = now) => changeAshCatchUpReview(input, OWNER_ID, at);
const entries = (value: Awaited<ReturnType<typeof view>>) => value.groups.flatMap(group => group.records);

test('initial backlog has accurate category counts, bounded previews and stable source-time pagination', async () => {
  const reports = Array.from({ length: 8 }, (_, index) => note({ kind: 'background_run', outcome: 'succeeded',
    occurredAt: new Date(now + index * 1000).toISOString() }));
  const attention = ['failed', 'cancelled', 'timed_out', 'skipped'].map(outcome => note({ kind: 'background_run', outcome: outcome as 'failed' }));
  const memories = Array.from({ length: 4 }, () => note());
  await applyAshMacMemorySnapshot(snapshot([...reports, ...attention, ...memories]));
  const initial = await view();
  assert.deepEqual(initial.counts, { pending: 16, reviewed: 0, snoozed: 0 });
  assert.deepEqual(initial.groups.map(group => [group.category, group.total, group.records.length, group.more]),
    [['reports', 8, 3, true], ['attention', 4, 3, true], ['memories', 4, 3, true]]);
  assert.ok(entries(initial).every(row => row.reviewRevision === 0 && row.reviewedRevision === null && row.evidence === 'reported_only'));
  const first = (await view({ category: 'reports' })).groups[0];
  assert.equal(first.nextOffset, 6); assert.equal(first.total, 8);
  assert.deepEqual(first.records.map(row => row.id), reports.slice(2).reverse().map(row => row.id));
  const next = (await view({ category: 'reports', offset: first.nextOffset! })).groups[0];
  assert.deepEqual(next.records.map(row => row.id), reports.slice(0, 2).reverse().map(row => row.id));
  assert.equal(next.nextOffset, null); assert.equal(next.more, false);
  const ties = (await view({ category: 'memories' })).groups[0].records;
  assert.deepEqual(ties.map(row => row.id), memories.map(row => row.id).sort());
  await applyAshMacMemorySnapshot(snapshot([...reports, ...attention, ...memories].reverse(), 1));
  assert.deepEqual((await view({ category: 'reports' })).groups[0].records.map(row => row.id), first.records.map(row => row.id));
  assert.equal(Number((await (await db()).execute('SELECT COUNT(*) AS n FROM ash_catchup_reviews')).rows[0].n), 0,
    'Reading an initial backlog does not acknowledge it');
});

test('excerpts stay bounded without splitting Unicode or claiming missing content is complete', async () => {
  const a = note({ text: 'a'.repeat(1199) + '🌟' + 'z'.repeat(100) }), b = note({ text: '🌟'.repeat(800) }), c = note({ text: '🌟' });
  await applyAshMacMemorySnapshot(snapshot([a, b, c]));
  const rows = entries(await view());
  assert.equal(rows.find(row => row.id === a.id)!.text, 'a'.repeat(1199));
  assert.equal(rows.find(row => row.id === b.id)!.text.length, 1200);
  assert.ok(rows.filter(row => row.id !== c.id).every(row => row.shortened));
  assert.equal(rows.find(row => row.id === c.id)!.shortened, false);
});

test('review survives database reopen and unchanged imports; a new source revision returns to pending', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const receipt = await change(operation(a.id));
  assert.equal(receipt.reviewRevision, 1); assert.equal(receipt.reviewedRevision, 1);
  closeDatabase();
  assert.deepEqual((await view()).counts, { pending: 0, reviewed: 1, snoozed: 0 });
  await applyAshMacMemorySnapshot(snapshot([a], 1));
  assert.equal(entries(await view({ filter: 'reviewed' }))[0].revision, 1);
  await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'The observatory now uses amber lanterns.' }], 2));
  const revised = entries(await view())[0];
  assert.equal(revised.revision, 2); assert.equal(revised.reviewedRevision, 1); assert.equal(revised.reviewRevision, 1);
  assert.deepEqual((await view()).counts, { pending: 1, reviewed: 0, snoozed: 0 });
  await change(operation(a.id, { expectedRevision: 2, expectedReviewRevision: 1 }));
  assert.equal((await view()).counts.reviewed, 1);
});

test('snooze uses server time, expires at exactly 24 hours and unchanged sync cannot extend it', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const receipt = await change(operation(a.id, { action: 'snooze' }));
  assert.equal(receipt.snoozedUntil, new Date(now + ASH_CATCHUP_SNOOZE_MS).toISOString());
  assert.deepEqual((await view()).counts, { pending: 0, reviewed: 0, snoozed: 1 });
  closeDatabase();
  await applyAshMacMemorySnapshot(snapshot([a], 1));
  assert.equal(entries(await view({ filter: 'snoozed' }, now + ASH_CATCHUP_SNOOZE_MS - 1))[0].snoozedUntil, receipt.snoozedUntil);
  const expired = await view({}, now + ASH_CATCHUP_SNOOZE_MS);
  assert.deepEqual(expired.counts, { pending: 1, reviewed: 0, snoozed: 0 });
  assert.equal(entries(expired)[0].snoozedUntil, null);
  assert.equal(entries(expired)[0].reviewRevision, 1, 'expiry is calculated without writing control state');
});

test('a new revision bypasses an older snooze and restore clears either decision', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  await change(operation(a.id, { action: 'snooze' }));
  await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'Changed native reference' }], 1));
  assert.equal(entries(await view())[0].snoozedUntil, null);
  await change(operation(a.id, { action: 'review', expectedRevision: 2, expectedReviewRevision: 1 }));
  await change(operation(a.id, { action: 'restore', expectedRevision: 2, expectedReviewRevision: 2 }));
  assert.deepEqual((await view()).counts, { pending: 1, reviewed: 0, snoozed: 0 });
  await change(operation(a.id, { action: 'snooze', expectedRevision: 2, expectedReviewRevision: 3 }));
  await change(operation(a.id, { action: 'restore', expectedRevision: 2, expectedReviewRevision: 4 }));
  const restored = entries(await view())[0];
  assert.equal(restored.reviewRevision, 5); assert.equal(restored.reviewedRevision, null); assert.equal(restored.snoozedUntil, null);
});

test('exact request replay is durable and never reapplies a review after a later restore', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const input = operation(a.id), first = await change(input);
  await change(operation(a.id, { action: 'restore', expectedReviewRevision: 1 }));
  closeDatabase();
  assert.deepEqual(await change(input, now + 1000), { ...first, replayed: true });
  assert.equal(entries(await view())[0].reviewRevision, 2); assert.equal((await view()).counts.pending, 1);
  await assert.rejects(change({ ...input, action: 'snooze' }), { status: 409 });
  await assert.rejects(change({ ...input, expectedReviewRevision: 2 }), { status: 409 });
  await assert.rejects(change({ ...input, installationId: randomUUID() }), { status: 409 });
});

test('both native and review revisions reject stale decisions without writing a receipt', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  await applyAshMacMemorySnapshot(snapshot([{ ...a, text: 'A changed record' }], 1));
  await assert.rejects(change(operation(a.id)), { status: 409 });
  await change(operation(a.id, { expectedRevision: 2 }));
  await assert.rejects(change(operation(a.id, { action: 'restore', expectedRevision: 2 })), { status: 409 });
  assert.equal(Number((await (await db()).execute('SELECT COUNT(*) AS n FROM ash_catchup_requests')).rows[0].n), 1);
  assert.equal((await view()).counts.reviewed, 1);
});

test('competing decisions from the same view cannot silently overwrite one another', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const results = await Promise.allSettled([change(operation(a.id)), change(operation(a.id, { action: 'snooze' }))]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.status, 409);
  const actual = await view();
  assert.equal(actual.counts.reviewed + actual.counts.snoozed, 1);
  assert.equal(Number((await (await db()).execute('SELECT COUNT(*) AS n FROM ash_catchup_requests')).rows[0].n), 1);
});

test('forgotten and unavailable records stay absent from every filter and reject fresh review actions', async () => {
  const forgotten = note(), missing = note(); await applyAshMacMemorySnapshot(snapshot([forgotten, missing]));
  const original = operation(missing.id), receipt = await change(original);
  await change(operation(forgotten.id, { action: 'snooze' }));
  await setAshMacMemoryForgotten({ ...scope, id: forgotten.id, expectedControlRevision: 0, forgotten: true });
  await applyAshMacMemorySnapshot(snapshot([forgotten], 1));
  for (const filter of ['pending', 'reviewed', 'snoozed'] as const) {
    const result = await view({ filter });
    assert.deepEqual(result.counts, { pending: 0, reviewed: 0, snoozed: 0 }); assert.equal(entries(result).length, 0);
  }
  for (const id of [forgotten.id, missing.id, randomUUID()]) await assert.rejects(change(operation(id)), { status: 404 });
  assert.deepEqual(await change(original), { ...receipt, replayed: true }, 'a retry only returns its prior receipt');
  await applyAshMacMemorySnapshot(snapshot([forgotten, missing], 2));
  assert.deepEqual((await view()).counts, { pending: 0, reviewed: 1, snoozed: 0 });
  await setAshMacMemoryForgotten({ ...scope, id: forgotten.id, expectedControlRevision: 1, forgotten: false });
  assert.equal((await view()).counts.snoozed, 1, 'review state is separate from native suppression');
});

test('same IDs in other origins or installations have independent review state and owners are enforced', async () => {
  const a = note(), otherMac = { ...scope, installationId: randomUUID() }, otherOrigin = { ...scope, sourceOrigin: 'https://other-catchup.example' };
  await applyAshMacMemorySnapshot(snapshot([a]));
  await applyAshMacMemorySnapshot(snapshot([a], 0, otherMac));
  await applyAshMacMemorySnapshot(snapshot([a], 0, otherOrigin));
  const input = operation(a.id); await change(input);
  for (const selected of [otherMac, otherOrigin]) {
    assert.deepEqual((await view(selected)).counts, { pending: 1, reviewed: 0, snoozed: 0 });
    assert.equal(entries(await view(selected))[0].reviewRevision, 0);
  }
  await change({ ...input, ...otherOrigin, action: 'snooze' });
  assert.equal((await view(otherOrigin)).counts.snoozed, 1, 'request IDs are scoped by origin');
  assert.equal((await view()).counts.reviewed, 1);
  await assert.rejects(getAshCatchUpView(scope, 'another-owner', now), { status: 403 });
  await assert.rejects(changeAshCatchUpReview(operation(a.id), 'another-owner', now), { status: 403 });
});

test('review controls never change native records, suppression, owner facts, conversations or forward exports', async () => {
  const a = note(); await applyAshMacMemorySnapshot(snapshot([a]));
  const tables = ['ash_mac_memory_records', 'ash_mac_memory_controls', 'ash_mac_memory_imports', 'ash_mac_memory_corrections',
    'ash_memories', 'ash_memory_exclusions', 'ash_memory_projects', 'ash_conversations', 'ash_turns', 'items'];
  const dump = async () => Promise.all(tables.map(async table => (await (await db()).execute(`SELECT * FROM ${table}`)).rows));
  const before = await dump();
  const exportInput = { sourceOrigin: scope.sourceOrigin, projects: [], sourceGeneratedAt: stamp, sourceFetchedAt: stamp };
  const exported = await exportAshMemorySnapshot(exportInput);
  await view(); await change(operation(a.id)); await change(operation(a.id, { expectedReviewRevision: 1, action: 'snooze' }));
  assert.deepEqual(await dump(), before);
  assert.equal((await getAshMacMemoryView(scope)).records.length, 1, 'native memory stays usable after review');
  assert.equal((await exportAshMemorySnapshot(exportInput)).serialized, exported.serialized);
});

test('invalid scopes, revisions, dates and pagination fail before creating review decisions', async () => {
  await assert.rejects(view({ sourceOrigin: 'http://catchup-test.example' }));
  await assert.rejects(view({ offset: 1 }), { status: 400 });
  await assert.rejects(view({ category: 'memories', offset: -1 }));
  await assert.rejects(view({}, Number.NaN));
  await assert.rejects(change(operation(randomUUID(), { expectedRevision: 0 })));
  await assert.rejects(change(operation(randomUUID(), { expectedReviewRevision: -1 })));
  await assert.rejects(change(operation(randomUUID(), { requestId: 'invalid' })));
  assert.equal(Number((await (await db()).execute('SELECT COUNT(*) AS n FROM ash_catchup_requests')).rows[0].n), 0);
});
