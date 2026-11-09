import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyBranch, parseHistoryExport } from '../src/lib/ash-history-import';

const id = '00000000-1111-4222-8333-444444444444';
const secondId = '00000000-1111-4222-8333-555555555555';
const message = (role: string, text: string, extra: Record<string, unknown> = {}) => ({ author: { role }, content: { content_type: 'text', parts: [text] }, ...extra });
const exported = (extra: Record<string, unknown> = {}) => ({ id, title: 'An exported conversation', create_time: 0, update_time: 100, current_node: 'answer', mapping: {
  root: { id: 'root', parent: null, message: null },
  question: { id: 'question', parent: 'root', message: message('user', 'Question') },
  answer: { id: 'answer', parent: 'question', message: message('assistant', 'Answer') },
}, ...extra });

test('imports all branches while the reader follows only the selected ancestry', () => {
  const input = exported();
  const result = parseHistoryExport([exported({ mapping: {
    ...input.mapping,
    alternate: { id: 'alternate', parent: 'question', message: message('assistant', 'Alternative answer') },
    followup: { id: 'followup', parent: 'alternate', message: message('user', 'Alternative followup') },
  } })]);
  assert.deepEqual(result.rejected, []);
  assert.equal(result.total, 1);
  const conversation = result.conversations[0];
  assert.equal(conversation.nodes.length, 5);
  assert.deepEqual(historyBranch(conversation).map(node => node.text), ['Question', 'Answer']);
  assert.deepEqual(historyBranch(conversation, 'followup').map(node => node.text), ['Question', 'Alternative answer', 'Alternative followup']);
  assert.equal(conversation.createdAt, '1970-01-01T00:00:00.000Z');
});

test('accepts the array, conversations wrapper and single mapping formats without changing identity', () => {
  const input = exported({ project_id: 'g-p-exact-project_123', is_archived: true });
  for (const format of [[input], { conversations: [input] }, input]) {
    const result = parseHistoryExport(format);
    assert.equal(result.conversations[0].id, id);
    assert.equal(result.conversations[0].projectId, 'g-p-exact-project_123');
    assert.equal(result.conversations[0].archived, true);
  }
  assert.throws(() => parseHistoryExport({ unrelated: [] }), /Unrecognized history export/);
  assert.deepEqual(parseHistoryExport([]), { conversations: [], rejected: [], total: 0 });
});

test('requires a UUID, rejects conflicting or duplicate identities, and never infers project membership', () => {
  const result = parseHistoryExport([
    exported({ id: 'private-invalid-id' }),
    exported({ conversation_id: secondId }),
    exported({ title: 'A project name', gizmo_id: 'g-p-do-not-use' }),
    exported(),
    exported({ id: secondId, project_id: 'https://example.invalid/private' }),
  ]);
  assert.deepEqual(result.rejected.map(item => item.index), [0, 1, 3]);
  assert.equal(result.conversations.length, 2);
  assert.ok(result.conversations.every(conversation => conversation.projectId === null));
  assert.ok(!JSON.stringify(result.rejected).includes('private-invalid-id'));
  assert.match(result.conversations[1].warnings.join(' '), /explicit project identifier is invalid/);
});

test('canonicalizes UUID case and deduplicates case variants while preserving exact project identifiers', () => {
  const uppercase = 'ABCDEFAB-ABCD-4BCD-8BCD-ABCDEFABCDEF';
  const result = parseHistoryExport([
    exported({ id: uppercase, conversation_id: uppercase.toLowerCase(), project_id: 'g-p-CaseSensitiveProject' }),
    exported({ id: uppercase.toLowerCase() }),
  ]);
  assert.equal(result.conversations.length, 1);
  assert.equal(result.conversations[0].id, uppercase.toLowerCase());
  assert.equal(result.conversations[0].projectId, 'g-p-CaseSensitiveProject');
  assert.deepEqual(result.rejected, [{ index: 1, reason: 'Duplicate conversation UUID in this export.' }]);
});

test('UUID validation matches the store for RFC version, variant and nil UUID handling', () => {
  const result = parseHistoryExport([
    exported({ id: '00000000-1111-0222-8333-444444444444' }),
    exported({ id: '00000000-1111-9222-8333-444444444444' }),
    exported({ id: '00000000-1111-4222-7333-444444444444' }),
    exported({ id: '00000000-0000-0000-0000-000000000000' }),
    exported({ id: 'ffffffff-ffff-ffff-ffff-ffffffffffff' }),
  ]);
  assert.deepEqual(result.rejected.map(entry => entry.index), [0, 1, 2]);
  assert.deepEqual(result.conversations.map(conversation => conversation.id), [
    '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff',
  ]);
});

test('hidden and non-visible messages retain structural ancestry but none of their content or attachments', () => {
  const variants = [
    message('system', 'PRIVATE'), message('developer', 'PRIVATE'), message('tool', 'PRIVATE'),
    message('assistant', 'PRIVATE', { channel: 'analysis' }),
    message('assistant', 'PRIVATE', { channel: 'reasoning' }),
    message('assistant', 'PRIVATE', { metadata: { channel: 'analysis' } }),
    message('assistant', 'PRIVATE', { metadata: { is_visually_hidden_from_conversation: true, attachments: [{ name: 'PRIVATE.png' }] } }),
    message('assistant', 'PRIVATE', { recipient: 'browser' }),
    message('assistant', 'PRIVATE', { content: { content_type: 'thoughts', thoughts: [{ text: 'PRIVATE' }] } }),
  ];
  const mapping: Record<string, unknown> = {};
  variants.forEach((value, index) => { mapping[`hidden-${index}`] = { parent: index ? `hidden-${index - 1}` : null, message: value }; });
  mapping.answer = { parent: `hidden-${variants.length - 1}`, message: message('assistant', 'Visible answer') };
  const conversation = parseHistoryExport(exported({ mapping })).conversations[0];
  assert.equal(conversation.nodes.length, variants.length + 1);
  assert.ok(conversation.nodes.slice(0, -1).every(node => node.role === null && !node.text && !node.attachmentNames.length && node.unsupportedParts === 0));
  assert.equal(JSON.stringify(conversation).includes('PRIVATE'), false);
  assert.deepEqual(historyBranch(conversation).map(node => node.text), ['Visible answer']);
});

test('retains Unicode text and named attachment metadata without importing URLs or hidden blocks', () => {
  const text = '😀 漢字\nCafé <script>source text only</script>';
  const conversation = parseHistoryExport(exported({ mapping: {
    answer: { parent: null, message: {
      author: { role: 'user' }, metadata: { attachments: [{ name: 'photo.png', url: 'PRIVATE_URL' }, { file_name: 'notes.md' }] },
      content: { content_type: 'multimodal_text', parts: [text, { type: 'text', text: 'More text' },
        { content_type: 'image_asset_pointer', asset_pointer: 'PRIVATE_URL', metadata: { file_name: 'diagram.png' } },
        { type: 'reasoning', text: 'PRIVATE_REASONING', metadata: { name: 'PRIVATE_NAME' } },
      ] },
    } },
  } })).conversations[0];
  const node = conversation.nodes[0];
  assert.equal(node.text, `${text}\nMore text`);
  assert.deepEqual(node.attachmentNames, ['photo.png', 'notes.md', 'diagram.png']);
  assert.equal(node.unsupportedParts, 3);
  assert.equal(JSON.stringify(conversation).includes('PRIVATE'), false);
  assert.match(conversation.warnings.join(' '), /metadata only/);
});

test('missing parents are explicit and never joined to unrelated nodes or sorted by timestamps', () => {
  const conversation = parseHistoryExport(exported({ mapping: {
    unrelated: { parent: null, message: message('user', 'Unrelated', { create_time: 1 }) },
    answer: { parent: 'not-exported', message: message('assistant', 'Available tail', { create_time: 2 }) },
  } })).conversations[0];
  assert.equal(conversation.nodes[1].parentId, 'not-exported');
  assert.match(conversation.warnings.join(' '), /parent nodes are absent/);
  assert.deepEqual(historyBranch(conversation).map(node => node.text), ['Available tail']);
  assert.deepEqual(historyBranch(conversation, 'unrelated').map(node => node.text), ['Unrelated']);
});

test('missing active branch keeps alternatives available without fabricating a default chronology', () => {
  const input = exported();
  const conversation = parseHistoryExport(exported({ current_node: 'absent', mapping: { ...input.mapping,
    alternate: { parent: 'question', message: message('assistant', 'Alternative') },
  } })).conversations[0];
  assert.equal(conversation.activeNodeId, null);
  assert.deepEqual(historyBranch(conversation), []);
  assert.deepEqual(historyBranch(conversation, 'alternate').map(node => node.text), ['Question', 'Alternative']);
  assert.match(conversation.warnings.join(' '), /active branch is unavailable/);
});

test('a cycle anywhere in the graph rejects only that conversation, including an inactive branch', () => {
  const input = exported();
  const result = parseHistoryExport([exported({ mapping: { ...input.mapping,
    cycleA: { parent: 'cycleB', message: null }, cycleB: { parent: 'cycleA', message: null },
  } }), exported({ id: secondId })]);
  assert.equal(result.conversations.length, 1);
  assert.equal(result.conversations[0].id, secondId);
  assert.deepEqual(result.rejected, [{ index: 0, reason: 'Conversation contains a cyclic message branch.' }]);
});

test('rejects malformed node identities, parents, messages and oversize content without leaking source', () => {
  const badMappings = [
    { a: null }, { a: { id: 'same', parent: null }, b: { id: 'same', parent: null } },
    { a: { parent: 42 } }, { a: { parent: null, message: 'PRIVATE' } },
    { a: { parent: null, message: message('user', 'PRIVATE\0') } },
    { a: { parent: null, message: message('user', 'x'.repeat(8 * 1024 * 1024 + 1)) } },
  ];
  const result = parseHistoryExport(badMappings.map(mapping => exported({ mapping })));
  assert.equal(result.conversations.length, 0);
  assert.equal(result.rejected.length, badMappings.length);
  assert.equal(JSON.stringify(result.rejected).includes('PRIVATE'), false);
});

test('deep ancestry is iterative and the reader is also safe against a corrupt stored cycle', () => {
  const mapping: Record<string, unknown> = {};
  for (let index = 0; index < 12_000; index++) mapping[`n${index}`] = { parent: index ? `n${index - 1}` : null, message: index === 11_999 ? message('assistant', 'Final') : null };
  const conversation = parseHistoryExport(exported({ mapping, current_node: 'n11999' })).conversations[0];
  assert.equal(conversation.nodes.length, 12_000);
  assert.deepEqual(historyBranch(conversation).map(node => node.text), ['Final']);
  conversation.nodes[0].parentId = 'n11999';
  assert.deepEqual(historyBranch(conversation), []);
});

test('invalid dates and absent parent metadata stay unknown instead of producing fabricated chronology', () => {
  const result = parseHistoryExport(exported({ id: undefined, conversation_id: id, create_time: 'not-a-date', update_time: Infinity, mapping: {
    answer: { message: message('assistant', 'Available message') },
  } }));
  const conversation = result.conversations[0];
  assert.equal(conversation.id, id);
  assert.equal(conversation.createdAt, null);
  assert.equal(conversation.updatedAt, null);
  assert.equal(conversation.archived, null);
  assert.match(conversation.warnings.join(' '), /parent metadata is missing/);
  assert.match(conversation.warnings.join(' '), /no dates or chronological order were invented/);
  assert.deepEqual(historyBranch(conversation, null), []);
  assert.deepEqual(historyBranch(conversation, 'missing'), []);
});

test('an oversized export is rejected before inspecting records and unknown records are isolated', () => {
  assert.throws(() => parseHistoryExport(new Array(100_001).fill(null)), /100,000 conversation limit/);
  const result = parseHistoryExport([null, { privateUnrecognized: true }, exported()]);
  assert.equal(result.total, 3);
  assert.equal(result.conversations.length, 1);
  assert.deepEqual(result.rejected.map(entry => entry.index), [0, 1]);
  assert.equal(JSON.stringify(result.rejected).includes('privateUnrecognized'), false);
});
