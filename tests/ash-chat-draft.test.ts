import assert from 'node:assert/strict';
import test from 'node:test';
import { ashChatDraftKey, parseAshChatDraft, readAshChatDraft, writeAshChatDraft, type AshChatDraftStorage } from '../src/lib/ash-chat-draft';

const pending = { message: 'A real draft', requestId: '01020304-0506-4708-8910-111213141516' };
function storage() { const values = new Map<string, string>(); return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } }; }

test('drafts and ambiguous receipt identities stay with exact source and Home/project scope', () => {
  const store = storage();
  const key = ashChatDraftKey('https://one.example', 'project', 'a');
  assert.equal(writeAshChatDraft(key, { version: 1, draft: 'next idea', pending }, store), true);
  assert.deepEqual(readAshChatDraft(key, store).pending, pending);
  for (const other of [ashChatDraftKey('https://two.example', 'project', 'a'), ashChatDraftKey('https://one.example', 'home'), ashChatDraftKey('https://one.example', 'project', 'b')]) {
    assert.deepEqual(readAshChatDraft(other, store), { version: 1, draft: '', pending: null });
  }
  assert.notEqual(ashChatDraftKey('a:b', 'project', 'c'), ashChatDraftKey('a', 'project', 'b:c'));
});

test('only bounded valid drafts and replay receipts can be restored', () => {
  assert.equal(parseAshChatDraft('null'), null);
  assert.equal(parseAshChatDraft(JSON.stringify({ version: 1, draft: 'x'.repeat(6001), pending: null })), null);
  assert.equal(parseAshChatDraft(JSON.stringify({ version: 1, draft: '', pending: { ...pending, requestId: 'other-source' } })), null);
  assert.equal(parseAshChatDraft(JSON.stringify({ version: 1, draft: '', pending: { ...pending, message: '' } })), null);
  assert.deepEqual(parseAshChatDraft(JSON.stringify({ version: 1, draft: '', pending })), { version: 1, draft: '', pending });
});

test('storage failure is explicit and clearing accepted pending state does not clear another conversation', () => {
  const key = ashChatDraftKey('https://storage.example', 'home');
  const failing: AshChatDraftStorage = { getItem() { throw Error('unavailable'); }, setItem() { throw Error('full'); }, removeItem() { throw Error('unavailable'); } };
  assert.equal(writeAshChatDraft(key, { version: 1, draft: 'kept in this window', pending }, failing), false);
  assert.equal(readAshChatDraft(key, failing).draft, 'kept in this window');
  const store = storage();
  assert.equal(writeAshChatDraft(key, { version: 1, draft: '', pending: null }, store), true);
  assert.equal(readAshChatDraft(key, store).pending, null);
});
