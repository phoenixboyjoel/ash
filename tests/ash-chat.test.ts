import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { ASH_CHAT_HEARTBEAT_MS, ASH_DIALOGUE_LIMIT, createAshChatHandlers, createAshChatService, formatAshDialogue } from '../src/lib/ash-chat';
import { AshRuntimeError } from '../src/lib/ash-codex';
import { ASH_LEASE_MS, claimAshTurn, expireAshTurns, exportAshConversations, finishAshTurn, getAshTurn, readAshConversation, renewAshTurnLease, saveAshActivity, saveAshProgress, saveAshThread, type AshMessage } from '../src/lib/ash-chat-store';
import { closeDatabase, createItem, db, execute, listItems, OWNER_ID, updateItem } from '../src/lib/store';
import { sessionCookie, setupOwner } from '../src/lib/auth';

type Runtime = Parameters<typeof createAshChatService>[0];
type RunInput = Parameters<Runtime['run']>[0];
type RunResult = Awaited<ReturnType<Runtime['run']>>;
type Event = { type: string; reused?: boolean; requestId?: string; text?: string; message?: string | { text: string; status: string } };
const oldEnv = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL'] as const;
let directory: string;
let cookie: string;

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'daybook-ash-chat-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  process.env.SESSION_SECRET = 'ash-chat-test-only-session-secret-at-least32';
  process.env.SETUP_TOKEN = 'ash-chat-test-only-setup-token';
  process.env.APP_URL = 'http://localhost:3047';
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN, 'ash-chat-test-password'));
  await readAshConversation(randomUUID());
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM ash_turns', 'DELETE FROM ash_conversations', 'DELETE FROM items'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) {
    if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key];
  }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const route = (id: string) => ({ params: Promise.resolve({ id }) });
const input = (message = 'What should I do next?') => ({ requestId: randomUUID(), message });
function request(id: string, method = 'GET', body?: unknown, authenticated = true, origin = 'http://localhost:3047') {
  return new Request(`http://localhost:3047/api/projects/${id}/ash`, {
    method, headers: { ...(authenticated ? { cookie } : {}), ...(method === 'GET' ? {} : { origin, 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function events(response: Response): Promise<Event[]> {
  return (await response.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
function runtime(run?: Runtime['run']): Runtime {
  return { status: async () => ({ available: true, model: 'test-subscription-model', plan: 'pro' }),
    run: run ?? (async options => {
      options.onDelta?.('A saved reply.');
      return { text: 'A saved reply.', status: 'completed' };
    }) };
}
async function claim(projectId: string, requestId = randomUUID()) {
  return claimAshTurn({ projectId, requestId, message: 'Saved request', contextSnapshot: 'Synthetic context', contextGeneratedAt: new Date().toISOString() });
}
async function eventually(predicate: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Expected the persisted reply to settle.');
}

test('chat routes authenticate and validate origin/input before accessing the runtime', async () => {
  let statusCalls = 0; let runs = 0;
  const provider = runtime(async () => { runs++; throw new Error('Should not run'); });
  provider.status = async () => { statusCalls++; return { available: true }; };
  const handlers = createAshChatHandlers(createAshChatService(provider));
  const project = await createItem({ kind: 'project', title: 'Private project' });
  for (const endpoint of ['GET', 'POST', 'CANCEL', 'ANSWER'] as const) {
    const method = endpoint === 'GET' ? 'GET' : 'POST';
    const response = await handlers[endpoint](request(project.id, method, method === 'GET' ? undefined : input(), false), route(project.id));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store, private');
  }
  for (const endpoint of ['POST', 'CANCEL', 'ANSWER'] as const) {
    assert.equal((await handlers[endpoint](request(project.id, 'POST', input(), true, 'https://other.example'), route(project.id))).status, 403);
  }
  for (const body of [input(''), input('x'.repeat(6001)), input('bad\0input'), { ...input(), threadId: 'arbitrary-existing-thread' }, { requestId: 'invalid', message: 'hello' }]) {
    assert.equal((await handlers.POST(request(project.id, 'POST', body), route(project.id))).status, 400);
  }
  const unknown = randomUUID();
  assert.equal((await handlers.GET(request(unknown), route(unknown))).status, 404);
  assert.equal((await handlers.POST(request(unknown, 'POST', input()), route(unknown))).status, 404);
  assert.equal(statusCalls, 0); assert.equal(runs, 0);
  assert.deepEqual((await readAshConversation(project.id)).messages, []);
});

test('local dialogue survives reopening storage and supplies fresh project-isolated context without native thread reuse', async () => {
  const project = await createItem({ kind: 'project', title: 'Selected project', nextAction: 'Original saved step' });
  const note = await createItem({ kind: 'note', title: 'Selected note', body: 'Initial saved detail', projectId: project.id });
  const other = await createItem({ kind: 'project', title: 'Other project' });
  await createItem({ kind: 'note', title: 'Secret from another project', projectId: other.id });
  const foreign = { ...note, id: randomUUID(), title: 'Foreign owner secret' };
  await execute('INSERT INTO items(id,owner_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)',
    [foreign.id, 'another-owner', JSON.stringify(foreign), note.createdAt, note.updatedAt]);
  const otherTurn = await claimAshTurn({ projectId: other.id, requestId: randomUUID(), message: 'Other project dialogue secret',
    contextSnapshot: 'Unrelated context', contextGeneratedAt: new Date().toISOString() });
  await finishAshTurn(otherTurn.turn, 'Other project private reply', 'completed', null);
  const prompts: string[] = [];
  const provider = runtime(async options => {
    prompts.push(options.prompt);
    assert.equal(Object.hasOwn(options, 'threadId'), false);
    assert.equal(Object.hasOwn(options, 'onThread'), false);
    options.onDelta?.('The lantern stays blue.');
    return { text: 'The lantern stays blue.', status: 'completed' };
  });
  const first = createAshChatService(provider);
  const beforeRecords = await listItems();
  const firstMessage = input('Remember the blue lantern.');
  const reply = await first.send(project.id, OWNER_ID, firstMessage);
  assert.equal(reply.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal((await events(reply)).at(-1)?.type, 'done');
  assert.deepEqual(await listItems(), beforeRecords);
  assert.match(prompts[0], /Original saved step/);
  assert.match(prompts[0], /Initial saved detail/);
  assert.doesNotMatch(prompts[0], /Secret from another project|Foreign owner secret|Other project dialogue secret|Other project private reply/);
  await execute('UPDATE ash_conversations SET thread_id=? WHERE owner_id=? AND project_id=?', ['legacy-native-thread-must-not-resume', OWNER_ID, project.id]);
  await execute(`INSERT INTO ash_turns SELECT ?, 'another-owner', project_id, 'Other owner dialogue secret', 'Other owner reply secret', status,
    error_message, context_snapshot, context_generated_at, lease_token, lease_expires_at, created_at, updated_at
    FROM ash_turns WHERE request_id=?`, [randomUUID(), firstMessage.requestId]);
  await updateItem(project.id, { nextAction: 'Changed saved step' });
  await updateItem(note.id, { body: 'Fresh detail after editing' });
  closeDatabase();
  const resumedService = createAshChatService(provider);
  const restored = await resumedService.view(project.id, OWNER_ID);
  assert.equal(restored.conversation.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(restored), /legacy-native-thread-must-not-resume|leaseToken|contextSnapshot|Other owner dialogue secret/);
  await events(await resumedService.send(project.id, OWNER_ID, input('Continue from the current records.')));
  assert.match(prompts[1], /Remember the blue lantern/);
  assert.match(prompts[1], /The lantern stays blue/);
  assert.match(prompts[1], /Changed saved step/);
  assert.match(prompts[1], /Fresh detail after editing/);
  assert.equal(prompts[1].split('Continue from the current records.').length - 1, 1);
  assert.ok(prompts[1].indexOf('Changed saved step') > prompts[1].indexOf('The lantern stays blue'));
  assert.doesNotMatch(prompts[1], /Original saved step|Initial saved detail|Other owner dialogue secret|Other owner reply secret|Other project dialogue secret|Other project private reply|legacy-native-thread-must-not-resume/);
  assert.equal((await readAshConversation(other.id)).messages.length, 2);
  await assert.rejects(() => readAshConversation(project.id, 'another-owner'), /Unknown owner/);
});

test('recent dialogue stays bounded, keeps the newest usable context, and labels incomplete or omitted history', () => {
  const message = (requestId: string, role: AshMessage['role'], text: string, status: AshMessage['status'] = 'completed'): AshMessage =>
    ({ id: `${requestId}:${role}`, requestId, role, text, status, createdAt: '2026-10-21T12:00:00.000Z' });
  const records: AshMessage[] = [];
  for (let index = 0; index < 100; index++) {
    records.push(message(`older-${index}`, 'user', `Older question ${index}: ` + 'a'.repeat(6000)));
    records.push(message(`older-${index}`, 'assistant', `Older answer ${index}: ` + '\u0001'.repeat(12_000)));
  }
  records.push(message('latest', 'user', 'Newest useful question about the blue lantern'));
  records.push(message('latest', 'assistant', 'Newest useful answer: keep the lantern blue'));
  records.push(message('failed', 'user', 'Failed request must not be replayed as history'));
  records.push(message('failed', 'assistant', 'Failed partial output must not become advice', 'failed'));
  records.push(message('empty', 'assistant', '   '));
  records.push(message('running', 'assistant', 'Running incomplete output must not become advice', 'running'));
  records.push(message('stopped', 'assistant', 'A useful partial reply that was stopped', 'interrupted'));
  const snapshot = JSON.stringify(records);
  const dialogue = formatAshDialogue(records);
  assert.ok(dialogue.text.length <= ASH_DIALOGUE_LIMIT);
  assert.equal(dialogue.truncated, true);
  assert.match(dialogue.text, /Newest useful question about the blue lantern/);
  assert.match(dialogue.text, /Newest useful answer: keep the lantern blue/);
  assert.match(dialogue.text, /stopped; incomplete/);
  assert.match(dialogue.text, /Some older dialogue was omitted or shortened/);
  assert.doesNotMatch(dialogue.text, /Older question 0:|Failed request must not|Failed partial output|Running incomplete output/);
  assert.equal(JSON.stringify(records), snapshot);
  const limitedStoreWindow = formatAshDialogue([message('last', 'user', 'A short recent question')], true);
  assert.equal(limitedStoreWindow.truncated, true);
  assert.match(limitedStoreWindow.text, /Do not assume this is the full history/);
});

test('completed retries and mismatched request identities never generate another reply', async () => {
  const project = await createItem({ kind: 'project', title: 'Retry project' });
  const other = await createItem({ kind: 'project', title: 'Other retry project' });
  let runs = 0;
  const service = createAshChatService(runtime(async () => {
    runs++;
    return { text: 'Exactly one reply', status: 'completed' };
  }));
  const message = input();
  await events(await service.send(project.id, OWNER_ID, message));
  const duplicate = await events(await service.send(project.id, OWNER_ID, message));
  assert.equal(duplicate[0].reused, true); assert.equal(duplicate.at(-1)?.type, 'done');
  await assert.rejects(() => service.send(project.id, OWNER_ID, { ...message, message: 'Changed request' }), /already been used/);
  await assert.rejects(() => service.send(other.id, OWNER_ID, message), /already been used/);
  assert.equal(runs, 1);
  assert.equal((await readAshConversation(project.id)).messages.length, 2);
});

test('in-flight retries and independent service instances share one durable inference claim', { timeout: 10_000 }, async () => {
  const project = await createItem({ kind: 'project', title: 'Busy project' });
  const other = await createItem({ kind: 'project', title: 'Other busy project' });
  const entered = deferred<void>(); const finish = deferred<RunResult>();
  let runs = 0;
  const provider = runtime(async () => {
    runs++; entered.resolve(); return finish.promise;
  });
  const first = createAshChatService(provider); const second = createAshChatService(provider);
  const message = input();
  const response = await first.send(project.id, OWNER_ID, message);
  try {
    await entered.promise;
    const retry = await second.send(project.id, OWNER_ID, message);
    assert.equal(retry.status, 409); assert.equal((await retry.json()).accepted, true);
    await assert.rejects(() => second.send(other.id, OWNER_ID, input()), /already replying/);
    assert.equal(runs, 1);
  } finally {
    finish.resolve({ text: 'Finished once', status: 'completed' });
    await events(response);
  }
});

test('simultaneous claims permit one winner and reject the competing request', async () => {
  const project = await createItem({ kind: 'project', title: 'Concurrent claims' });
  const results = await Promise.allSettled([claim(project.id), claim(project.id)]);
  const winners = results.filter(result => result.status === 'fulfilled');
  const losers = results.filter(result => result.status === 'rejected');
  try {
    assert.equal(winners.length, 1); assert.equal(losers.length, 1);
    if (losers[0].status === 'rejected') assert.equal(losers[0].reason.status, 409, String(losers[0].reason));
  } finally {
    for (const result of winners) if (result.status === 'fulfilled') await finishAshTurn(result.value.turn, '', 'interrupted', 'Test cleanup');
  }
});

test('failed replies keep partial output and safe errors without automatically replaying input', async () => {
  const project = await createItem({ kind: 'project', title: 'Failure project' });
  let runs = 0;
  const service = createAshChatService(runtime(async options => {
    runs++; options.onDelta?.('Partial answer');
    throw new Error('Private provider diagnostic SECRET_DO_NOT_EXPOSE');
  }));
  const message = input();
  const output = await events(await service.send(project.id, OWNER_ID, message));
  assert.equal(output.at(-1)?.type, 'error');
  assert.doesNotMatch(JSON.stringify(output), /SECRET_DO_NOT_EXPOSE/);
  const saved = await getAshTurn(message.requestId, project.id);
  assert.equal(saved?.status, 'failed'); assert.equal(saved?.assistantText, 'Partial answer');
  await events(await service.send(project.id, OWNER_ID, message));
  assert.equal(runs, 1);
  assert.doesNotMatch(JSON.stringify(await readAshConversation(project.id)), /SECRET_DO_NOT_EXPOSE/);
});

test('closing a stream keeps the accepted reply running; explicit cancellation stops and preserves it', { timeout: 10_000 }, async () => {
  const project = await createItem({ kind: 'project', title: 'Cancellation project' });
  const entered = deferred<RunInput>(); const finish = deferred<RunResult>();
  const service = createAshChatService(runtime(async options => {
    options.onDelta?.('Already received.'); entered.resolve(options);
    options.signal?.addEventListener('abort', () => finish.resolve({ text: 'Already received.', status: 'interrupted' }), { once: true });
    return finish.promise;
  }));
  const message = input();
  const response = await service.send(project.id, OWNER_ID, message);
  const options = await entered.promise;
  const reader = response.body!.getReader(); await reader.read(); await reader.cancel();
  assert.equal(options.signal?.aborted, false);
  assert.equal((await readAshConversation(project.id)).activeRequestId, message.requestId);
  assert.deepEqual(await service.cancel(project.id, OWNER_ID, { requestId: message.requestId }), { stopping: true });
  assert.equal(options.signal?.aborted, true);
  await eventually(async () => (await getAshTurn(message.requestId, project.id))?.status === 'interrupted');
  const conversation = await readAshConversation(project.id);
  assert.equal(conversation.activeRequestId, null);
  assert.equal(conversation.messages.at(-1)?.text, 'Already received.');
  assert.equal(conversation.messages.at(-1)?.status, 'interrupted');
});

test('a disconnected reader can later recover the completed reply without another model request', { timeout: 10_000 }, async () => {
  const project = await createItem({ kind: 'project', title: 'Disconnected browser' });
  const entered = deferred<void>(); const finish = deferred<RunResult>();
  let runs = 0;
  const service = createAshChatService(runtime(async () => {
    runs++; entered.resolve(); return finish.promise;
  }));
  const message = input(); const response = await service.send(project.id, OWNER_ID, message);
  await entered.promise; await response.body!.cancel();
  finish.resolve({ text: 'Saved despite closing the page', status: 'completed' });
  await eventually(async () => (await getAshTurn(message.requestId, project.id))?.status === 'completed');
  const restored = await createAshChatService(runtime()).view(project.id, OWNER_ID);
  assert.equal(restored.conversation.messages.at(-1)?.text, 'Saved despite closing the page');
  assert.equal(runs, 1);
});

test('cancellation with uncertain runtime cleanup is saved as failed rather than falsely confirmed stopped', { timeout: 10_000 }, async () => {
  const project = await createItem({ kind: 'project', title: 'Uncertain cancellation' });
  const entered = deferred<void>(); const aborted = deferred<void>();
  const cleanupError = new AshRuntimeError('cleanup_uncertain');
  const service = createAshChatService(runtime(async options => {
    options.onDelta?.('Partial text before cancellation.');
    options.signal?.addEventListener('abort', () => aborted.resolve(), { once: true });
    entered.resolve();
    await aborted.promise;
    throw cleanupError;
  }));
  const message = input();
  const response = await service.send(project.id, OWNER_ID, message);
  await entered.promise;
  assert.deepEqual(await service.cancel(project.id, OWNER_ID, { requestId: message.requestId }), { stopping: true });
  const output = await events(response);
  assert.equal(output.at(-1)?.type, 'error');
  assert.equal(output.at(-1)?.message, cleanupError.message);
  const saved = await getAshTurn(message.requestId, project.id);
  assert.equal(saved?.status, 'failed');
  assert.equal(saved?.error, cleanupError.message);
  assert.equal(saved?.assistantText, 'Partial text before cancellation.');
  assert.doesNotMatch(saved?.error ?? '', /Reply stopped/);
  const conversation = await readAshConversation(project.id);
  assert.equal(conversation.activeRequestId, null);
  assert.equal(conversation.messages.at(-1)?.status, 'failed');
});

test('expired or superseded leases preserve interruption and reject late progress/thread changes', async () => {
  const project = await createItem({ kind: 'project', title: 'Lease recovery' });
  const first = await claim(project.id);
  await saveAshThread(first.turn, 'original-thread');
  await saveAshProgress(first.turn, 'Saved partial');
  await execute('UPDATE ash_turns SET lease_expires_at=? WHERE request_id=?', [new Date(0).toISOString(), first.turn.requestId]);
  await saveAshProgress(first.turn, 'Late text');
  await assert.rejects(() => saveAshThread(first.turn, 'late-thread'), /no longer active/);
  // Completion itself must reject expired authority, even before any recovery read occurs.
  const finished = await finishAshTurn(first.turn, 'Late completion', 'completed', null);
  assert.equal(finished?.status, 'interrupted'); assert.equal(finished?.assistantText, 'Saved partial');
  const duplicate = await claimAshTurn({ projectId: project.id, requestId: first.turn.requestId, message: 'Saved request', contextSnapshot: 'New ignored context', contextGeneratedAt: new Date().toISOString() });
  assert.equal(duplicate.created, false); assert.equal(duplicate.turn.status, 'interrupted');
  const next = await claim(project.id);
  assert.equal(next.threadId, 'original-thread');
  const stale = { ...next.turn, leaseToken: randomUUID() };
  await saveAshProgress(stale, 'Wrong lease text');
  await assert.rejects(() => saveAshThread(stale, 'wrong-lease-thread'), /no longer active/);
  await finishAshTurn(stale, 'Wrong lease completion', 'completed', null);
  assert.equal((await getAshTurn(next.turn.requestId, project.id))?.status, 'running');
  assert.equal((await getAshTurn(next.turn.requestId, project.id))?.assistantText, '');
  await finishAshTurn(next.turn, '', 'interrupted', 'Test cleanup');
  await expireAshTurns(OWNER_ID);
});

test('a project with saved Ash conversation keeps its identity while rename and archive remain available', async () => {
  const project = await createItem({ kind: 'project', title: 'Keep my conversation', nextAction: 'An explicit next step' });
  await events(await createAshChatService(runtime()).send(project.id, OWNER_ID, input('Remember this project.')));
  await assert.rejects(() => updateItem(project.id, { kind: 'note' }), /conversation|chat|linked/i);
  const renamed = await updateItem(project.id, { title: 'Renamed project' });
  assert.equal(renamed.kind, 'project'); assert.equal(renamed.nextAction, 'An explicit next step');
  const archived = await updateItem(project.id, { status: 'archived' });
  assert.equal(archived.status, 'archived');
  assert.equal((await readAshConversation(project.id)).messages.length, 2);
});

test('an unavailable subscription connection does not accept or persist the message', async () => {
  const project = await createItem({ kind: 'project', title: 'Offline project' });
  let runs = 0;
  const provider = runtime(async () => { runs++; throw new Error('Never called'); });
  provider.status = async () => ({ available: false, reason: 'Sign in to Codex on this computer.' });
  const service = createAshChatService(provider);
  const handlers = createAshChatHandlers(service);
  const message = input();
  const response = await handlers.POST(request(project.id, 'POST', message), route(project.id));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'Sign in to Codex on this computer.');
  assert.equal(await getAshTurn(message.requestId, project.id), null); assert.equal(runs, 0);
});

test('owner export includes saved context and conversation text but excludes runtime identifiers and other owners', async () => {
  const project = await createItem({ kind: 'project', title: 'Export project', nextAction: 'Exportable saved action' });
  const service = createAshChatService(runtime());
  const message = input('An exportable question');
  await events(await service.send(project.id, OWNER_ID, message));
  await execute(`INSERT INTO ash_turns SELECT ?, 'other-owner', project_id, 'Foreign question', 'Foreign answer', status,
    error_message, context_snapshot, context_generated_at, lease_token, lease_expires_at, created_at, updated_at
    FROM ash_turns WHERE request_id=?`, [randomUUID(), message.requestId]);
  const exported = await exportAshConversations();
  assert.equal(exported.length, 1);
  assert.equal(exported[0].userText, 'An exportable question');
  assert.equal(exported[0].assistantText, 'A saved reply.');
  assert.match(exported[0].contextSnapshot, /Exportable saved action/);
  assert.doesNotMatch(JSON.stringify(exported), /leaseToken|threadId|thread_id|test-thread|Foreign question|Foreign answer/);
});

test('tool activity survives failed replies and informs later context without repeating the accepted turn', async () => {
  const project = await createItem({ kind: 'project', title: 'Tool activity project' });
  let runs = 0;
  const service = createAshChatService(runtime(async options => {
    runs++;
    assert.ok(options.tools?.some(tool => tool.name === 'ash_workspace_read'));
    assert.ok(options.onToolCall); assert.match(options.prompt, /capable workspace assistant/);
    const read = await options.onToolCall!('ash_workspace_read', { area: 'projects', query: 'Tool activity project' }, 'synthetic-lookup');
    assert.equal(read.success, true); assert.match(read.text, /Tool activity project/);
    assert.doesNotMatch(options.prompt, /This discussion cannot itself edit/);
    options.onActivity?.({ id: 'read-1', type: 'tool', title: 'Looked up the task', status: 'running' });
    options.onActivity?.({ id: 'read-1', type: 'tool', title: 'Looked up the task', status: 'completed', detail: 'Saved record found.' });
    options.onActivity?.({ id: 'write-1', type: 'tool', title: 'Updated the task', status: 'completed', detail: 'The save receipt confirmed the new next step.' });
    options.onActivity?.({ id: 'late-1', type: 'command', title: 'Checking a file', status: 'running' });
    throw new Error('Private failure');
  }));
  const message = input('Update the task and check the file.');
  const output = await events(await service.send(project.id, OWNER_ID, message));
  assert.equal(output.filter(item => item.type === 'activity').length, 4);
  assert.equal(output.at(-1)?.type, 'error');
  const saved = await getAshTurn(message.requestId, project.id);
  assert.equal(saved?.status, 'failed'); assert.equal(saved?.activity?.length, 3);
  assert.deepEqual(saved?.activity?.map(item => item.status), ['completed', 'completed', 'running']);
  closeDatabase();
  const view = await readAshConversation(project.id);
  assert.equal(view.messages.at(-1)?.activity?.[1].title, 'Updated the task');
  const dialogue = formatAshDialogue(view.messages);
  assert.match(dialogue.text, /save receipt confirmed/); assert.match(dialogue.text, /not undone/);
  assert.doesNotMatch(dialogue.text, /Private failure/);
  await events(await service.send(project.id, OWNER_ID, message)); assert.equal(runs, 1);
});

test('activity is bounded and stale leases cannot replace saved work evidence', async () => {
  const project = await createItem({ kind: 'project', title: 'Bounded activity' });
  const claimed = await claim(project.id);
  const activity = Array.from({ length: 140 }, (_, index) => ({ id: `task-${index}`, type: 'tool', title: `Task ${index}`, status: 'completed' as const }));
  await saveAshActivity(claimed.turn, activity, null);
  const saved = await getAshTurn(claimed.turn.requestId, project.id);
  assert.equal(saved?.activity?.length, 120); assert.equal(saved?.activity?.[0].id, 'task-20');
  await assert.rejects(() => saveAshActivity({ ...claimed.turn, leaseToken: randomUUID() }, [], null), /no longer active/);
  await finishAshTurn(claimed.turn, 'Done', 'completed', null);
  assert.equal((await getAshTurn(claimed.turn.requestId, project.id))?.activity?.length, 120);
  await assert.rejects(() => saveAshActivity(claimed.turn, [], null), /no longer active/);
});

test('long work renews the owned lease without resurrecting expired or superseded work', async () => {
  const project = await createItem({ kind: 'project', title: 'Long tool work' });
  const claimed = await claim(project.id);
  const baseline = Date.now();
  for (let step = 1; step <= 20; step++) {
    const now = new Date(baseline + step * ASH_CHAT_HEARTBEAT_MS);
    await renewAshTurnLease(claimed.turn, OWNER_ID, now);
    await expireAshTurns(OWNER_ID, now);
    assert.equal((await getAshTurn(claimed.turn.requestId, project.id))?.status, 'running');
  }
  await assert.rejects(() => renewAshTurnLease({ ...claimed.turn, leaseToken: randomUUID() }), /no longer active/);
  const expiredAt = new Date(baseline + 20 * ASH_CHAT_HEARTBEAT_MS + ASH_LEASE_MS + 1);
  await assert.rejects(() => renewAshTurnLease(claimed.turn, OWNER_ID, expiredAt), /no longer active/);
  await expireAshTurns(OWNER_ID, expiredAt);
  assert.equal((await getAshTurn(claimed.turn.requestId, project.id))?.status, 'interrupted');
});

test('the service heartbeats during quiet tool work and stops the timer on completion', async t => {
  const project = await createItem({ kind: 'project', title: 'Quiet background tool' });
  const entered = deferred<void>(); const finish = deferred<RunResult>();
  const intervals: Array<{ callback: () => void; delay: number }> = [];
  const originalInterval = globalThis.setInterval;
  const stub = t.mock.method(globalThis, 'setInterval', ((callback: () => void, delay: number) => {
    intervals.push({ callback, delay });
    return originalInterval(() => {}, 2_000_000);
  }) as typeof setInterval);
  const service = createAshChatService(runtime(async () => { entered.resolve(); return finish.promise; }));
  const message = input(); const response = await service.send(project.id, OWNER_ID, message);
  await entered.promise;
  assert.equal(intervals.length, 1); assert.equal(intervals[0].delay, ASH_CHAT_HEARTBEAT_MS);
  await execute('UPDATE ash_turns SET lease_expires_at=? WHERE request_id=?', [new Date(Date.now() + 1000).toISOString(), message.requestId]);
  intervals[0].callback();
  await eventually(async () => {
    const row = (await execute('SELECT lease_expires_at FROM ash_turns WHERE request_id=?', [message.requestId])).rows[0];
    return Date.parse(String(row.lease_expires_at)) > Date.now() + 200_000;
  });
  finish.resolve({ text: 'Quiet work finished.', status: 'completed' });
  await events(response); assert.equal((await getAshTurn(message.requestId, project.id))?.status, 'completed');
  stub.mock.restore();
});

test('inline questions survive view reopening, accept only exact scoped answers and do not save secrets', async () => {
  const project = await createItem({ kind: 'project', title: 'Question project' });
  const other = await createItem({ kind: 'project', title: 'Different project' });
  const message = input('Continue when I answer.');
  let received: unknown;
  const service = createAshChatService(runtime(async options => {
    received = await options.onQuestion!({ id: 'question-1', kind: 'input', title: 'A missing detail', questions: [
      { id: 'target', header: 'Target', question: 'Which target?', isSecret: true },
    ] }, options.signal!);
    return { text: 'Continued with your answer.', status: 'completed' };
  }));
  const response = await service.send(project.id, OWNER_ID, message);
  await eventually(async () => (await readAshConversation(project.id)).question?.id === 'question-1');
  await response.body!.cancel();
  assert.equal((await service.view(project.id, OWNER_ID)).conversation.question?.title, 'A missing detail');
  const answer = { requestId: message.requestId, questionId: 'question-1', answers: { target: { answers: ['TEST_PRIVATE_INPUT'] } } };
  await assert.rejects(() => service.answer(other.id, OWNER_ID, answer), /no longer waiting/);
  await assert.rejects(() => service.answer(project.id, 'another-owner', answer), /no longer waiting/);
  await assert.rejects(() => service.answer(project.id, OWNER_ID, { ...answer, questionId: 'old-question' }), /no longer waiting/);
  await assert.rejects(() => service.answer(project.id, OWNER_ID, { ...answer, sourceOrigin: 'https://different.example' }), /connection changed/);
  await assert.rejects(() => service.answer(project.id, OWNER_ID, { ...answer, answers: { wrong: { answers: ['wrong'] } } }), /each question/);
  assert.deepEqual(await service.answer(project.id, OWNER_ID, answer), { answered: true });
  await assert.rejects(() => service.answer(project.id, OWNER_ID, answer), /no longer waiting|already been answered/);
  await eventually(async () => (await getAshTurn(message.requestId, project.id))?.status === 'completed');
  assert.deepEqual(received, { answers: answer.answers });
  const restored = await readAshConversation(project.id);
  assert.equal(restored.question, null);
  const storedProgress = await execute('SELECT * FROM ash_turn_progress WHERE request_id=?', [message.requestId]);
  assert.doesNotMatch(JSON.stringify([restored, storedProgress.rows, await exportAshConversations()]), /TEST_PRIVATE_INPUT/);
});

test('stopping while a question waits cancels the question and retains completed tool activity', async () => {
  const project = await createItem({ kind: 'project', title: 'Stop a question' });
  const message = input();
  const service = createAshChatService(runtime(async options => {
    options.onActivity?.({ id: 'save-1', type: 'tool', title: 'Task saved', status: 'completed' });
    await options.onQuestion!({ id: 'question-stop', kind: 'input', title: 'Continue?', questions: [
      { id: 'choice', header: 'Continue', question: 'Which next step?' },
    ] }, options.signal!);
    assert.fail('A cancelled question must not resume model work');
  }));
  const response = await service.send(project.id, OWNER_ID, message);
  await eventually(async () => (await readAshConversation(project.id)).question?.id === 'question-stop');
  await service.cancel(project.id, OWNER_ID, { requestId: message.requestId });
  await events(response);
  const saved = await getAshTurn(message.requestId, project.id);
  assert.equal(saved?.status, 'interrupted'); assert.equal(saved?.activity?.[0].status, 'completed');
  assert.match(saved?.error ?? '', /does not undo/); assert.equal((await readAshConversation(project.id)).question, null);
});

test('each new host tool dispatch rejects expired or interrupted durable authority before saving records', async () => {
  for (const invalidation of ['expired', 'interrupted'] as const) {
    const project = await createItem({ kind: 'project', title: `Dispatch authority ${invalidation}` });
    const entered = deferred<void>(); const release = deferred<void>();
    const message = input('Create a synthetic task after the gate.');
    const service = createAshChatService(runtime(async options => {
      entered.resolve(); await release.promise;
      await assert.rejects(() => options.onToolCall!('ash_workspace_save', { actions: [{
        operation: 'create', kind: 'task', targetId: null, expectedUpdatedAt: null,
        changes: { title: 'Must not be created after lost authority' },
      }] }, 'late-save'), /no longer active/);
      assert.equal(options.signal?.aborted, true);
      return { text: '', status: 'interrupted' };
    }));
    const before = await listItems();
    const response = await service.send(project.id, OWNER_ID, message);
    await entered.promise;
    if (invalidation === 'expired') await execute('UPDATE ash_turns SET lease_expires_at=? WHERE request_id=?', [new Date(0).toISOString(), message.requestId]);
    else await execute("UPDATE ash_turns SET status='interrupted' WHERE request_id=?", [message.requestId]);
    release.resolve(); await events(response);
    assert.deepEqual(await listItems(), before);
    assert.equal((await getAshTurn(message.requestId, project.id))?.status, 'interrupted');
  }
});
