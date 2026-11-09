import assert from 'node:assert/strict';
import test from 'node:test';
import { clearFolderPending, folderPendingKey, folderRejectionIsDefinitive, readFolderPending, saveFolderPending } from '../src/lib/ash-folder-pending';
import type { AshHomeFolderRequest } from '../src/lib/ash-home-folder-types';

const pending: AshHomeFolderRequest = { sourceOrigin: 'https://example.test', expectedRevision: 4, requestId: 'a8b4949e-37d4-430f-afb0-5b7d18034dd8', command: { type: 'create', id: 'f8b4949e-37d4-430f-afb0-5b7d18034dd8', name: 'Later', parentId: null } };
function memory() { const values = new Map<string, string>(); return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } }; }
test('an uncertain folder create is recovered with exactly the original ids and cannot be replaced', () => {
  const storage = memory(); saveFolderPending(storage, pending);
  assert.deepEqual(readFolderPending(storage, pending.sourceOrigin), pending);
  assert.throws(() => saveFolderPending(storage, { ...pending, requestId: 'd8b4949e-37d4-430f-afb0-5b7d18034dd8' }), /previous/);
  assert.deepEqual(readFolderPending(storage, pending.sourceOrigin), pending);
  saveFolderPending(storage, pending);
  clearFolderPending(storage, pending.sourceOrigin, 'unrelated');
  assert.deepEqual(readFolderPending(storage, pending.sourceOrigin), pending);
  clearFolderPending(storage, pending.sourceOrigin, pending.requestId);
  assert.equal(readFolderPending(storage, pending.sourceOrigin), null);
});
test('source isolation and malformed receipts fail closed without discarding recovery evidence', () => {
  const storage = memory(); saveFolderPending(storage, pending);
  assert.equal(readFolderPending(storage, 'https://other.test'), null);
  storage.setItem(folderPendingKey('https://other.test'), JSON.stringify(pending));
  assert.throws(() => readFolderPending(storage, 'https://other.test'), /matched/);
  assert.ok(storage.getItem(folderPendingKey('https://other.test')));
});
test('a storage failure prevents sending any replacement request', () => {
  const storage = { ...memory(), setItem: () => { throw new Error('Unavailable'); } };
  assert.throws(() => saveFolderPending(storage, pending), /Unavailable/);
  assert.equal(readFolderPending(storage, pending.sourceOrigin), null);
});
test('replay authentication failure preserves the original create receipt even if it already committed', () => {
  const storage = memory(); saveFolderPending(storage, pending);
  for (const status of [0, 400, 401, 403, 404, 409, 422, 500]) {
    if (folderRejectionIsDefinitive(status, true)) clearFolderPending(storage, pending.sourceOrigin, pending.requestId);
    assert.deepEqual(readFolderPending(storage, pending.sourceOrigin), pending);
  }
  assert.equal(folderRejectionIsDefinitive(409, false), true);
  assert.equal(folderRejectionIsDefinitive(401, false), false);
  assert.equal(folderRejectionIsDefinitive(0, false), false);
});

test('archive and restore retain their exact recovery request after reopening', () => {
  for (const type of ['archive', 'restore'] as const) {
    const storage = memory();
    const value: AshHomeFolderRequest = { ...pending, command: { type, entry: { kind: 'project', id: 'f8b4949e-37d4-430f-afb0-5b7d18034dd8' } } };
    saveFolderPending(storage, value);
    assert.deepEqual(readFolderPending(storage, value.sourceOrigin), value);
    assert.throws(() => saveFolderPending(storage, { ...value, requestId: 'd8b4949e-37d4-430f-afb0-5b7d18034dd8' }), /previous/);
    clearFolderPending(storage, value.sourceOrigin, value.requestId);
    assert.equal(readFolderPending(storage, value.sourceOrigin), null);
  }
});
