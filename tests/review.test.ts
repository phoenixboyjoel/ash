import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { signSession } from '../src/lib/auth';
import { closeDatabase, createItem, execute, getItem, StoreError, updateItem } from '../src/lib/store';
import { reviewItem } from '../src/lib/review';
import { isPendingReview, reviewSource } from '../src/lib/review-view';
import { POST as reviewRoute } from '../src/app/api/review/route';
import type { OrganizerItem } from '../src/lib/types';

const directory = mkdtempSync(join(tmpdir(), 'daybook-review-test-'));
const previousEnv = { ...process.env };
const now = Date.parse('2031-04-03T18:00:00Z');
before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: `file:${join(directory, 'review.db').replaceAll('\\', '/')}`, APP_URL: 'https://organizer.example.test', SESSION_SECRET: 'only-for-review-tests-a-long-random-session-secret' });
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)', ['owner', 'unused-test-hash', 1, new Date(now).toISOString()]);
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const note = (input: Record<string, unknown> = {}) => createItem({ kind: 'note', title: 'Old message to review', body: 'Received on 2020-01-03. Meet Tuesday?', rawText: 'Received on 2020-01-03. Meet Tuesday?', source: 'gmail', ...input });
const review = (item: OrganizerItem, action: string, extra: Record<string, unknown> = {}) => reviewItem({ id: item.id, expectedUpdatedAt: item.updatedAt, action, ...extra }, 'owner', now);
function signedRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://organizer.example.test/api/review', { method: 'POST', headers: { Cookie: `organizer_session=${signSession('owner', 1)}`, Origin: 'https://organizer.example.test', 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

test('keeping a legacy capture marks review without changing raw text, source, dates or editable content', async () => {
  const original = await note();
  assert.equal(original.reviewedAt, undefined);
  assert.equal(isPendingReview(original, '2031-04-03'), true);
  const kept = await review(original, 'keep');
  assert.equal(kept.reviewedAt, new Date(now).toISOString());
  assert.equal(isPendingReview(kept, '2031-04-03'), false);
  assert.deepEqual({ ...kept, reviewedAt: undefined, updatedAt: original.updatedAt }, { ...original, reviewedAt: undefined });
  assert.equal(kept.dueDate, null); assert.equal(kept.scheduledAt, null);
  closeDatabase();
  assert.deepEqual(await getItem(kept.id), kept);
});

test('deferring resurfaces on the selected day and never shifts a deadline or appointment', async () => {
  const original = await note({ dueDate: '2031-04-04', scheduledAt: '2031-04-04T12:00:00-07:00' });
  const deferred = await review(original, 'defer', { deferUntil: '2031-04-08' });
  assert.equal(deferred.dueDate, original.dueDate); assert.equal(deferred.scheduledAt, original.scheduledAt);
  assert.equal(deferred.reviewedAt, undefined); assert.equal(deferred.rawText, original.rawText);
  assert.equal(isPendingReview(deferred, '2031-04-07'), false);
  assert.equal(isPendingReview(deferred, '2031-04-08'), true);
  const resurfaced = await review(deferred, 'resurface');
  assert.equal(resurfaced.deferUntil, null); assert.equal(resurfaced.dueDate, original.dueDate);
  for (const invalid of ['2031-04-03', '2031-04-02', '2031-02-30']) await assert.rejects(review(resurfaced, 'defer', { deferUntil: invalid }));
});

test('archiving preserves the capture and atomic undo restores its previous status and review state', async () => {
  const original = await note({ status: 'waiting', dueDate: '2031-04-04', deferUntil: '2031-04-05' });
  const kept = await review(original, 'keep');
  const archived = await review(kept, 'archive');
  assert.equal(archived.status, 'archived'); assert.equal(archived.rawText, kept.rawText); assert.equal(archived.source, 'gmail');
  const restored = await review(archived, 'undo');
  assert.deepEqual({ ...restored, updatedAt: kept.updatedAt }, kept);
  await assert.rejects(review(archived, 'undo'), (error: unknown) => error instanceof StoreError && error.status === 409);
  const archivedAgain = await review(restored, 'archive');
  await assert.rejects(reviewItem({ id: archivedAgain.id, expectedUpdatedAt: archivedAgain.updatedAt, action: 'undo' }, 'owner', now + 601_000), /no longer be undone/);
});

test('undo cannot erase edits made after archiving, and completed legacy notes can still be archived', async () => {
  const original = await note({ status: 'done' });
  const archived = await review(original, 'archive');
  const edited = await updateItem(original.id, { body: 'Changed after archive', expectedUpdatedAt: archived.updatedAt });
  await assert.rejects(review(archived, 'undo'), (error: unknown) => error instanceof StoreError && error.status === 409);
  await assert.rejects(review(edited, 'undo'), /no longer be undone/);
  assert.equal((await getItem(original.id))?.body, 'Changed after archive');
});

test('simultaneous decisions have one winner and cannot silently overwrite each other', async () => {
  const original = await note();
  const results = await Promise.allSettled([review(original, 'keep'), review(original, 'archive')]);
  const successes = results.filter(result => result.status === 'fulfilled');
  const failures = results.filter(result => result.status === 'rejected');
  assert.equal(successes.length, 1); assert.equal(failures.length, 1);
  assert.ok(failures[0].reason instanceof StoreError); assert.equal(failures[0].reason.status, 409);
  assert.deepEqual(await getItem(original.id), successes[0].value);
});

test('review refuses a stale version after another editor changes the note', async () => {
  const original = await note();
  const edited = await updateItem(original.id, { title: 'New title', dueDate: '2031-04-09' });
  await assert.rejects(review(original, 'keep'), (error: unknown) => error instanceof StoreError && error.status === 409);
  assert.deepEqual(await getItem(original.id), edited);
});

test('conversion through the existing editor stamps review on the server without inferring a date', async () => {
  const original = await note();
  const edited = await updateItem(original.id, { title: 'Edited note', expectedUpdatedAt: original.updatedAt });
  assert.equal(edited.reviewedAt, undefined);
  const task = await updateItem(original.id, { kind: 'task', title: 'Call to confirm', expectedUpdatedAt: edited.updatedAt });
  assert.ok(task.reviewedAt); assert.equal(task.reviewedAt, task.updatedAt);
  assert.equal(task.dueDate, null); assert.equal(task.scheduledAt, null);
  assert.equal(task.rawText, original.rawText); assert.equal(task.source, original.source);
  assert.equal('expectedUpdatedAt' in task, false);
  await assert.rejects(updateItem(original.id, { title: 'Stale edit', expectedUpdatedAt: original.updatedAt }), (error: unknown) => error instanceof StoreError && error.status === 409);
  await assert.rejects(review(task, 'keep'), /already been organized/);
});

test('review metadata, original text and source cannot be forged by public item mutations', async () => {
  const original = await note();
  for (const patch of [{ reviewedAt: null }, { reviewedAt: '2031-01-01T00:00:00Z' }, { rawText: 'Replaced' }, { source: 'app' }]) await assert.rejects(updateItem(original.id, patch));
  await assert.rejects(createItem({ kind: 'note', title: 'Forged state', reviewedAt: new Date(now).toISOString() }));
  await assert.rejects(review(original, 'keep', { reviewedAt: '2031-01-01T00:00:00Z' }));
  await assert.rejects(reviewItem({ id: original.id, action: 'keep', expectedUpdatedAt: original.updatedAt }, 'someone-else'), /Unknown owner/);
  assert.deepEqual(await getItem(original.id), original);
});

test('review API requires authentication, same origin, bounded valid JSON and the current version', async () => {
  const original = await note();
  const payload = { id: original.id, action: 'keep', expectedUpdatedAt: original.updatedAt };
  assert.equal((await reviewRoute(signedRequest(payload, { Cookie: '' }))).status, 401);
  assert.equal((await reviewRoute(signedRequest(payload, { Origin: 'https://elsewhere.example' }))).status, 403);
  assert.equal((await reviewRoute(signedRequest(payload, { 'Content-Type': 'text/plain' }))).status, 415);
  assert.equal((await reviewRoute(signedRequest('x'.repeat(120_001)))).status, 413);
  assert.equal((await reviewRoute(signedRequest('{'))).status, 400);
  assert.equal((await reviewRoute(signedRequest({ id: original.id, action: 'keep' }))).status, 400);
  const response = await reviewRoute(signedRequest(payload));
  assert.equal(response.status, 200); assert.match(response.headers.get('cache-control') || '', /no-store/);
  assert.equal((await response.json()).item.rawText, original.rawText);
  assert.equal((await reviewRoute(signedRequest(payload))).status, 409);
});

test('review selection treats undated legacy captures as pending and keeps source labels readable', async () => {
  const original = await note();
  assert.equal(isPendingReview({ ...original, status: 'someday' }, '2031-04-03'), true);
  assert.equal(isPendingReview({ ...original, status: 'done' }, '2031-04-03'), false);
  assert.equal(isPendingReview({ ...original, status: 'archived' }, '2031-04-03'), false);
  assert.equal(isPendingReview({ ...original, kind: 'task' }, '2031-04-03'), false);
  assert.equal(reviewSource('chatgpt-import'), 'ChatGPT conversation');
  assert.equal(reviewSource('claude-import'), 'Claude conversation');
});
