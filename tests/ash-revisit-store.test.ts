import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { db, closeDatabase, createItem, OWNER_ID, StoreError } from '../src/lib/store';
import { createAshMemory } from '../src/lib/ash-memory';
import { ASH_REVISIT_SNOOZE_MS, listAshRevisitControls, changeAshRevisitControl } from '../src/lib/ash-revisit-store';
import { revisitKey, type RevisitChange } from '../src/lib/ash-revisit-types';

const original = { ...process.env }, envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'NODE_ENV'] as const;
const origin = 'https://revisit-test.example', otherOrigin = 'https://other-revisit.example';
const now = Date.parse('2026-10-22T12:00:00.000Z'), fingerprint = 'a'.repeat(64);
let directory: string;
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-revisit-'));
  Object.assign(process.env, { DATABASE_URL: `file:${join(directory, 'test.db').replaceAll('\\', '/')}`, NODE_ENV: 'development' });
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await listAshRevisitControls(origin);
});
beforeEach(async () => { await (await db()).batch(['DELETE FROM ash_revisit_controls', 'DELETE FROM ash_revisit_requests', 'DELETE FROM items'], 'write'); });
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (original[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: original[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function operation(extra: Partial<RevisitChange> = {}): RevisitChange {
  return { sourceOrigin: origin, target: { kind: 'project', id: randomUUID() }, expectedFingerprint: fingerprint,
    expectedRevision: 0, requestId: randomUUID(), action: 'review', ...extra };
}
const accept = async () => {};
const change = (input: RevisitChange, at = now) => changeAshRevisitControl(input, accept, OWNER_ID, at);
const requestCount = async () => Number((await (await db()).execute('SELECT COUNT(*) AS n FROM ash_revisit_requests')).rows[0].n);
const current = async () => (await listAshRevisitControls(origin))[0];

test('reads leave an initial source empty; reviewed attention persists after reopening storage', async () => {
  assert.deepEqual(await listAshRevisitControls(origin), []);
  assert.equal(await requestCount(), 0);
  const input = operation(), first = await change(input);
  assert.deepEqual(first, { key: revisitKey(input.target), control: { key: revisitKey(input.target), revision: 1,
    thresholdDays: 14, snoozedUntil: null, dismissed: false, lastReviewedAt: new Date(now).toISOString() }, action: 'review', replayed: false });
  closeDatabase();
  assert.deepEqual(await current(), first.control);
  assert.deepEqual(await change(input, now + 10_000), { ...first, replayed: true });
  assert.equal((await current()).lastReviewedAt, first.control.lastReviewedAt);
});

test('snooze lasts exactly seven server days and does not erase previous reviewed attention', async () => {
  const input = operation(), reviewed = await change(input);
  const snooze = await change({ ...input, requestId: randomUUID(), expectedRevision: 1, action: 'snooze' }, now + 1_000);
  assert.equal(snooze.control.snoozedUntil, new Date(now + 1_000 + ASH_REVISIT_SNOOZE_MS).toISOString());
  assert.equal(snooze.control.lastReviewedAt, reviewed.control.lastReviewedAt);
  closeDatabase();
  assert.deepEqual(await current(), snooze.control, 'Reading never extends a snooze');
  assert.equal((await current()).thresholdDays, 14);
});

test('dismissal clears snooze and restore clears attention decisions while preserving chosen cadence', async () => {
  const input = operation({ action: 'cadence', thresholdDays: 30 });
  await change(input);
  await change({ ...input, thresholdDays: undefined, action: 'snooze', expectedRevision: 1, requestId: randomUUID() });
  const dismissed = await change({ ...input, thresholdDays: undefined, action: 'dismiss', expectedRevision: 2, requestId: randomUUID() });
  assert.equal(dismissed.control.dismissed, true); assert.equal(dismissed.control.snoozedUntil, null);
  const restored = await change({ ...input, thresholdDays: undefined, action: 'restore', expectedRevision: 3, requestId: randomUUID() });
  assert.deepEqual(restored.control, { key: revisitKey(input.target), revision: 4, thresholdDays: 30, snoozedUntil: null, dismissed: false, lastReviewedAt: null });
});

test('cadence changes neither acknowledge a new project nor clear an existing decision', async () => {
  const input = operation({ action: 'cadence', thresholdDays: 7 });
  const first = await change(input);
  assert.equal(first.control.lastReviewedAt, null); assert.equal(first.control.dismissed, false);
  const dismissed = await change({ ...input, thresholdDays: undefined, action: 'dismiss', expectedRevision: 1, requestId: randomUUID() });
  const adjusted = await change({ ...input, thresholdDays: 60, expectedRevision: 2, requestId: randomUUID() });
  assert.equal(adjusted.control.dismissed, dismissed.control.dismissed);
  assert.equal(adjusted.control.snoozedUntil, dismissed.control.snoozedUntil);
  assert.equal(adjusted.control.lastReviewedAt, null); assert.equal(adjusted.control.thresholdDays, 60);
});

test('a durable exact retry does not validate again or reapply an old decision after restore', async () => {
  const input = operation(); let validations = 0;
  const first = await changeAshRevisitControl(input, async () => { validations++; }, OWNER_ID, now);
  await change({ ...input, action: 'restore', expectedRevision: 1, requestId: randomUUID() }); closeDatabase();
  const replayed = await changeAshRevisitControl(input, async () => { validations++; throw new StoreError('Source is now unavailable.', 404); }, OWNER_ID, now + 1000);
  assert.deepEqual(replayed, { ...first, replayed: true }); assert.equal(validations, 1);
  assert.equal((await current()).lastReviewedAt, null); assert.equal((await current()).revision, 2);
  assert.equal(await requestCount(), 2);
});

test('request identity includes source, target, installation, revision, fingerprint and cadence', async () => {
  const input = operation({ target: { kind: 'mac_project_note', id: randomUUID(), installationId: randomUUID() }, action: 'cadence', thresholdDays: 14 });
  await change(input); let validations = 0;
  const changes: Partial<RevisitChange>[] = [{ sourceOrigin: otherOrigin }, { expectedRevision: 1 }, { expectedFingerprint: 'b'.repeat(64) },
    { target: { ...input.target, id: randomUUID() } }, { target: { ...input.target, installationId: randomUUID() } },
    { thresholdDays: 30 }, { action: 'review', thresholdDays: undefined }];
  for (const patch of changes) await assert.rejects(changeAshRevisitControl({ ...input, ...patch }, async () => { validations++; }, OWNER_ID, now), { status: 409 });
  assert.equal(validations, 0); assert.equal(await requestCount(), 1);
  assert.deepEqual(await listAshRevisitControls(otherOrigin), []);
});

test('matching IDs in different sources or Mac installations retain separate controls', async () => {
  const input = operation({ action: 'dismiss' }); await change(input);
  await change({ ...input, sourceOrigin: otherOrigin, requestId: randomUUID(), action: 'cadence', thresholdDays: 60 });
  const native = operation({ target: { kind: 'mac_project_note', id: input.target.id, installationId: randomUUID() }, action: 'snooze' });
  await change(native);
  await change({ ...native, requestId: randomUUID(), target: { ...native.target, installationId: randomUUID() }, action: 'review' });
  const controls = await listAshRevisitControls(origin);
  assert.equal(controls.length, 3); assert.equal(new Set(controls.map(row => row.key)).size, 3);
  assert.equal(controls.find(row => row.key === revisitKey(input.target))!.dismissed, true);
  assert.equal((await listAshRevisitControls(otherOrigin))[0].thresholdDays, 60);
});

test('stale and concurrent decisions cannot overwrite a newer preference', async () => {
  const input = operation(); await change(input);
  await assert.rejects(change({ ...input, action: 'dismiss', requestId: randomUUID() }), { status: 409 });
  const second = { ...input, expectedRevision: 1, requestId: randomUUID() };
  const results = await Promise.allSettled([change({ ...second, action: 'snooze' }), change({ ...second, requestId: randomUUID(), action: 'dismiss' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejection = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejection.reason.status, 409); assert.equal((await current()).revision, 2); assert.equal(await requestCount(), 2);
});

test('simultaneous identical requests create one receipt and apply the decision once', async () => {
  const input = operation();
  const [first, second] = await Promise.all([change(input), change(input)]);
  assert.equal(first.control.revision, 1); assert.deepEqual(first.control, second.control);
  assert.equal(Number(first.replayed) + Number(second.replayed), 1); assert.equal(await requestCount(), 1);
});

test('a concurrent committed receipt wins when a duplicate lookup later finds a changed source', async () => {
  const input = operation();
  let begin!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const delayed = changeAshRevisitControl(input, async () => { begin(); await gate; throw new StoreError('Source changed meanwhile.', 409); }, OWNER_ID, now);
  await started;
  const accepted = await change(input);
  finish();
  assert.deepEqual(await delayed, { ...accepted, replayed: true });
  assert.equal(await requestCount(), 1); assert.equal((await current()).revision, 1);
});

test('validation can read controls, rejects changed sources without a receipt, and leaves a retry possible', async () => {
  const input = operation();
  await assert.rejects(changeAshRevisitControl(input, async () => {
    assert.deepEqual(await listAshRevisitControls(origin), []);
    throw new StoreError('Source changed.', 409);
  }, OWNER_ID, now), { status: 409 });
  assert.deepEqual(await listAshRevisitControls(origin), []); assert.equal(await requestCount(), 0);
  assert.equal((await change(input)).replayed, false);
});

test('strict validation rejects unsupported scopes, hidden fields and client-selected times before private reads', async () => {
  let validations = 0;
  const invalid: unknown[] = [
    operation({ sourceOrigin: 'http://revisit-test.example' }), operation({ sourceOrigin: 'https://owner:secret@revisit-test.example' }),
    operation({ sourceOrigin: `${origin}/` }), operation({ sourceOrigin: `${origin}?other=1` }),
    operation({ target: { kind: 'project', id: randomUUID(), installationId: randomUUID() } }),
    operation({ target: { kind: 'mac_project_note', id: randomUUID() } }), operation({ expectedFingerprint: 'wrong' }),
    operation({ expectedRevision: -1 }), operation({ action: 'cadence' }), operation({ thresholdDays: 14 }),
    { ...operation({ action: 'cadence' }), thresholdDays: 10 }, { ...operation(), snoozedUntil: '2099-01-01' },
    { ...operation(), owner: 'other' }, { ...operation(), action: 'delete' },
  ];
  for (const value of invalid) await assert.rejects(changeAshRevisitControl(value as RevisitChange, async () => { validations++; }, OWNER_ID, now));
  await assert.rejects(changeAshRevisitControl(operation(), async () => { validations++; }, 'other', now), { status: 403 });
  await assert.rejects(listAshRevisitControls(origin, 'other'), { status: 403 });
  assert.equal(validations, 0); assert.equal(await requestCount(), 0);
});

test('review controls preserve saved project facts, raw notes, owner memory and chat history', async () => {
  const project = await createItem({ kind: 'project', title: 'Synthetic study', rawText: 'Keep this original capture.', nextAction: 'Sketch the first room.' });
  await createAshMemory({ sourceOrigin: origin, projects: [project], id: randomUUID(), text: 'Use blue lanterns.', projectId: project.id });
  const client = await db();
  await client.execute({ sql: `INSERT INTO ash_turns(request_id,owner_id,project_id,user_text,assistant_text,status,context_snapshot,context_generated_at,lease_token,lease_expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,'completed',?,?,?,?,?,?)`, args: [randomUUID(), OWNER_ID, project.id, 'Synthetic question', 'Synthetic answer', '{}', new Date(now).toISOString(), randomUUID(), new Date(now).toISOString(), new Date(now).toISOString(), new Date(now).toISOString()] });
  const readFacts = async () => Promise.all(['items', 'ash_memories', 'ash_turns'].map(async table => (await client.execute(`SELECT * FROM ${table} ORDER BY rowid`)).rows));
  const beforeFacts = await readFacts();
  const input = operation({ target: { kind: 'project', id: project.id } });
  for (const [index, action] of (['review', 'snooze', 'dismiss', 'restore'] as const).entries()) await change({ ...input, expectedRevision: index, requestId: randomUUID(), action });
  assert.deepEqual(await readFacts(), beforeFacts);
});
