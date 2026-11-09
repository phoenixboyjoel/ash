import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeHistoryIntoHome } from '../src/lib/ash-history-home';
import { historyImportBatches } from '../scripts/ash-history/import';
import type { HistoryMetadata } from '../src/lib/ash-history-store';
import type { HistoryConversation } from '../src/lib/ash-history-import';
import type { AshHomeConversation } from '../src/lib/ash-home-types';

const id = '00a75e60-e210-4cc4-bf14-d614859a199a';
const metadata: HistoryMetadata = { id, title: 'Original title', createdAt: null, updatedAt: '2026-01-02T00:00:00.000Z', projectId: null, archived: false, messageCount: 2, warnings: [] };
const chat: AshHomeConversation = { key: `catalog:chatgpt:${id}`, title: 'Current title', summary: 'Saved context', updatedAt: '2026-02-02T00:00:00.000Z', kind: 'catalog', source: 'chatgpt', projectIds: ['owner-project'], starred: true, available: true, url: `https://chatgpt.com/c/${id}`, projectId: null };
test('backfill joins exact conversation identity and retains existing star, newer name, and project membership', () => {
  const result = mergeHistoryIntoHome([chat], [metadata], new Map());
  assert.equal(result.length, 1); assert.equal(result[0].historyId, id);
  assert.equal(result[0].title, chat.title); assert.equal(result[0].updatedAt, chat.updatedAt);
  assert.equal(result[0].starred, true); assert.deepEqual(result[0].projectIds, ['owner-project']);
  assert.equal(chat.historyId, undefined, 'The source catalog object is unchanged');
  const movedSinceExport = mergeHistoryIntoHome([chat], [{ ...metadata, projectId: 'g-p-old' }], new Map([['desktop:chatgpt:g-p-old', ['former-project']]]));
  assert.deepEqual(movedSinceExport[0].projectIds, ['owner-project'], 'An old export cannot add a contradictory former source membership');
});
test('explicit source project identity maps to existing canonical project; title overlap never assigns membership', () => {
  const mappings = new Map([['desktop:chatgpt:g-p-fixture', ['mapped-project']]]);
  const matched = mergeHistoryIntoHome([], [{ ...metadata, projectId: 'g-p-fixture' }], mappings)[0];
  assert.deepEqual(matched.projectIds, ['mapped-project']);
  assert.deepEqual(mergeHistoryIntoHome([], [{ ...metadata, title: 'mapped-project' }], mappings)[0].projectIds, []);
  assert.deepEqual(mergeHistoryIntoHome([], [{ ...metadata, projectId: 'g-p-other' }], mappings)[0].projectIds, []);
});
test('imported source archive state is retained without changing owner folder state or deleting history', () => {
  const result = mergeHistoryIntoHome([], [{ ...metadata, archived: true, warnings: ['Attachment unavailable.'] }], new Map())[0];
  assert.equal(result.sourceArchived, true); assert.equal(result.available, true); assert.equal(result.historyWarnings, 1);
});
test('byte-sized batches cannot repeatedly stall on two otherwise valid large conversations', () => {
  const conversation: HistoryConversation = { version: 1, source: 'chatgpt', id, title: 'Test', createdAt: null, updatedAt: null, projectId: null, archived: null, activeNodeId: 'message', warnings: [], nodes: [{ id: 'message', parentId: null, role: 'user', text: '漢'.repeat(100), attachmentNames: [], unsupportedParts: 0 }] };
  const bytes = Buffer.byteLength(JSON.stringify(conversation));
  const batches = historyImportBatches([conversation, conversation, conversation], bytes + 10);
  assert.deepEqual(batches.map(batch => batch.length), [1, 1, 1]);
  assert.throws(() => historyImportBatches([conversation], bytes - 1), /exceeds/);
  assert.deepEqual(historyImportBatches([]), []);
});
