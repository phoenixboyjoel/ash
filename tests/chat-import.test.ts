import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { parseChatExport, pastedConversation, prepareImportParts, jsonBytes, MAX_IMPORT_REQUEST_BYTES, type ChatImportPart } from '../src/lib/chat-import';
import { POST } from '../src/app/api/import/chat/route';
import { closeDatabase, execute, getItem, listItems } from '../src/lib/store';
import { sessionCookie, setupOwner } from '../src/lib/auth';

const message = (role: string, text: string, created = 1) => ({ author: { role }, content: { content_type: 'text', parts: [text] }, create_time: created });

test('ChatGPT follows current_node ancestry and never imports an abandoned sibling', () => {
  const result = parseChatExport([{ id: 'gpt-1', title: 'A useful plan', current_node: 'answer', mapping: {
    root: { parent: null, message: null },
    question: { parent: 'root', message: message('user', 'Question', 1) },
    abandoned: { parent: 'question', message: message('assistant', 'Discarded answer', 2) },
    answer: { parent: 'question', message: message('assistant', 'Chosen answer', 3) },
  } }]);
  assert.equal(result.conversations[0].text, 'User:\nQuestion\n\nAssistant:\nChosen answer');
  assert.equal(result.conversations[0].messageCount, 2);
  assert.match(result.conversations[0].warnings.join(' '), /outside the active branch/);
});

test('missing active branch has an explicit chronological fallback, but known alternatives are rejected', () => {
  const result = parseChatExport({ title: 'Legacy', mapping: {
    later: { message: message('assistant', 'Later', 3) }, earlier: { message: message('user', 'Earlier', 1) },
  } });
  assert.match(result.conversations[0].text, /^User:\nEarlier/);
  assert.match(result.conversations[0].warnings.join(' '), /timestamp order/);
  assert.throws(() => parseChatExport({ mapping: { a: { parent: 'root', message: message('user', 'A') }, b: { parent: 'root', message: message('user', 'B') } } }), /alternatives exist/);
  assert.throws(() => parseChatExport({ current_node: 'a', mapping: { a: { parent: 'a', message: message('user', 'Cycle') } } }), /cyclic/);
});

test('unknown schemas do not become empty notes; unsupported records are reported', () => {
  assert.throws(() => parseChatExport({ arbitrary: 'data' }), /Unrecognized/);
  assert.throws(() => parseChatExport([{ name: 'No messages here' }]), /schema/);
  const result = parseChatExport([{ unrelated: true }, { uuid: 'c-1', name: 'Text', chat_messages: [{ sender: 'human', text: 'hello' }] }]);
  assert.equal(result.conversations.length, 1);
  assert.match(result.warnings[0], /Conversation 1 skipped/);
});

test('Claude imports text once, preserves roles and reports attachments and unsupported blocks', () => {
  const { conversations } = parseChatExport([{ uuid: 'claude-1', name: 'Claude idea', chat_messages: [
    { sender: 'human', text: 'My question', attachments: [{ file_name: 'picture.png' }] },
    { sender: 'assistant', text: 'Answer', content: [{ type: 'text', text: 'Answer' }, { type: 'tool_use', name: 'browser' }] },
  ] }]);
  assert.equal(conversations[0].text, 'User:\nMy question\n\nAssistant:\nAnswer');
  assert.match(conversations[0].warnings.join(' '), /attachment/);
  assert.match(conversations[0].warnings.join(' '), /non-text/);
});

test('ChatGPT skips non-text objects rather than serializing private attachment metadata', () => {
  const { conversations } = parseChatExport({ id: 'gpt-media', current_node: 'a', mapping: { a: { parent: null, message: {
    author: { role: 'user' }, content: { content_type: 'multimodal_text', parts: ['Visible text', { content_type: 'image_asset_pointer', asset_pointer: 'private-location' }] },
  } } } });
  assert.equal(conversations[0].text, 'User:\nVisible text');
  assert.match(conversations[0].warnings.join(' '), /skipped/);
});

test('ChatGPT retains visible answers and reports hidden/tool-directed assistant messages', () => {
  const { conversations } = parseChatExport({ id: 'gpt-visible', current_node: 'answer', mapping: {
    hidden: { parent: null, message: { ...message('assistant', 'Internal text'), channel: 'analysis' } },
    tool: { parent: 'hidden', message: { ...message('assistant', 'Tool invocation'), recipient: 'browser' } },
    answer: { parent: 'tool', message: message('assistant', 'Visible answer') },
  } });
  assert.equal(conversations[0].text, 'Assistant:\nVisible answer');
  assert.match(conversations[0].warnings.join(' '), /omitted/);
});

test('large Unicode and escaped transcripts split without truncation or oversized JSON', async () => {
  const original = 'User:\n' + '😀漢字"\\\n'.repeat(14_000);
  const conversation = pastedConversation('chatgpt', 'Long conversation', original);
  const parts = await prepareImportParts(conversation);
  assert.ok(parts.length > 1);
  assert.equal(parts.map(part => part.text).join(''), original);
  assert.ok(parts.every((part, index) => part.text.length <= 50_000 && part.part === index + 1 && part.parts === parts.length && jsonBytes(part) < MAX_IMPORT_REQUEST_BYTES));
  assert.deepEqual(await prepareImportParts(conversation), parts);
});

let directory: string; let cookie: string;
const oldEnv = { ...process.env };
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'daybook-chat-import-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  process.env.SESSION_SECRET = 'chat-import-test-only-session-secret-at-least32';
  process.env.SETUP_TOKEN = 'chat-import-test-only-setup-token';
  process.env.APP_URL = 'http://localhost:3047';
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN, 'chat-import-test-password'));
});
after(async () => {
  closeDatabase();
  for (const key of ['DATABASE_URL', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL']) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const payload: ChatImportPart = { source: 'chatgpt', externalId: 'server-gpt-1', title: 'Transcript', text: 'User:\nKeep this exact source.\n\nAssistant:\nA suggested deadline is not a task.', part: 1, parts: 1 };
const request = (body: unknown, authenticated = true, origin = 'http://localhost:3047') => new Request('http://localhost:3047/api/import/chat', { method: 'POST', headers: { 'content-type': 'application/json', origin, ...(authenticated ? { cookie } : {}) }, body: JSON.stringify(body) });

test('import route requires owner authentication and same-origin browser writes', async () => {
  assert.equal((await POST(request(payload, false))).status, 401);
  assert.equal((await POST(request(payload, true, 'https://untrusted.example'))).status, 403);
  assert.equal((await listItems()).length, 0);
});

test('exact reimports are skipped and provider identity is isolated', async () => {
  const first = await POST(request(payload)); assert.equal(first.status, 201);
  const imported = await first.json();
  const again = await (await POST(request(payload))).json();
  assert.equal(again.status, 'skipped'); assert.equal(again.itemId, imported.itemId);
  const item = await getItem(imported.itemId);
  assert.equal(item?.kind, 'note'); assert.equal(item?.status, 'open');
  assert.equal(item?.rawText, payload.text); assert.equal(item?.body, payload.text);
  assert.equal(item?.dueDate, null); assert.equal(item?.scheduledAt, null);
  assert.equal((await POST(request({ ...payload, source: 'claude' }))).status, 201);
  assert.equal((await POST(request({ ...payload, text: 'User:\nA later conversation version.' }))).status, 201);
});

test('concurrent repeat imports create a single note, and dedup survives reopening the database', async () => {
  const part = { ...payload, externalId: 'concurrent-1' };
  const responses = await Promise.all([POST(request(part)), POST(request(part))]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 201]);
  const results = await Promise.all(responses.map(response => response.json()));
  assert.equal(results[0].itemId, results[1].itemId);
  closeDatabase();
  assert.equal((await (await POST(request(part))).json()).status, 'skipped');
});

test('import validation rejects unknown fields, invalid numbering and oversized request bytes', async () => {
  assert.equal((await POST(request({ ...payload, command: 'run me' }))).status, 400);
  assert.equal((await POST(request({ ...payload, part: 2, parts: 1 }))).status, 400);
  assert.equal((await POST(request({ ...payload, text: '漢'.repeat(30_000) }))).status, 413);
  assert.equal((await POST(request({ ...payload, text: 'x'.repeat(130_000) }))).status, 413);
});

test('a failed note insert rolls back its dedup ledger so retry can finish', async () => {
  const part = { ...payload, externalId: 'rollback-1', text: 'force-rollback' };
  await execute("CREATE TRIGGER reject_test_note BEFORE INSERT ON items WHEN NEW.payload LIKE '%force-rollback%' BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  try {
    assert.equal((await POST(request(part))).status, 500);
    assert.equal((await execute('SELECT import_key FROM chat_imports WHERE external_id = ?', ['rollback-1'])).rows.length, 0);
  } finally { await execute('DROP TRIGGER reject_test_note'); }
  assert.equal((await POST(request(part))).status, 201);
});
