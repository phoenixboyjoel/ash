import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createAshChatHandlers, createAshChatService } from '../src/lib/ash-chat';
import { daybookConversationId, readAshConversation } from '../src/lib/ash-chat-store';
import { createDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { closeDatabase, createItem, db, listItems, OWNER_ID } from '../src/lib/store';
import { sessionCookie, setupOwner } from '../src/lib/auth';

const oldEnv = { ...process.env };
const keys = ['NODE_ENV', 'VERCEL', 'APP_URL', 'DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'DAYBOOK_SOURCE_URL', 'DAYBOOK_SOURCE_TOKEN_FILE'] as const;
const origin = 'https://daybook.example.test';
let directory: string;
let cookie: string;
let snapshot: DaybookSnapshot;
let failure = false;
const mirror = createDaybookSource({ readToken: async () => `ashd_${'a'.repeat(43)}`, fetch: async () => {
  if (failure) throw new TypeError('Private diagnostic must never reach model');
  return Response.json(snapshot);
} });
type Runtime = Parameters<typeof createAshChatService>[0];
type RunOptions = Parameters<Runtime['run']>[0];
type RunResult = Awaited<ReturnType<Runtime['run']>>;
const input = (message = 'What next?') => ({ requestId: randomUUID(), message });
const drain = async (response: Response) => (await response.text()).trim().split('\n').map(line => JSON.parse(line));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function heldRuntime() {
  const entered = deferred<RunOptions>();
  const finish = deferred<RunResult>();
  const provider: Runtime = { status: async () => ({ available: true, plan: 'pro' }), run: async options => {
    options.onDelta?.('Saved partial reply.');
    options.signal?.addEventListener('abort', () => finish.resolve({ text: 'Saved partial reply.', status: 'interrupted' }), { once: true });
    entered.resolve(options);
    return finish.promise;
  } };
  return { provider, entered, finish };
}
function runtime(prompts: string[]): Runtime {
  return { status: async () => ({ available: true, plan: 'pro' }), run: async options => {
    prompts.push(options.prompt); return { text: `Saved answer ${prompts.length}`, status: 'completed' };
  } };
}
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-daybook-chat-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'chat.db').replaceAll('\\', '/')}`,
    APP_URL: 'http://localhost:3047', SESSION_SECRET: 'daybook-chat-test-session-secret-at-least32', SETUP_TOKEN: 'daybook-chat-test-setup-token',
    DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'unused-test-token') });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'daybook-chat-test-password'));
  await mirror.getDaybookSource();
});
beforeEach(async () => {
  failure = false; process.env.DAYBOOK_SOURCE_URL = origin;
  await (await db()).batch(['DELETE FROM ash_turns', 'DELETE FROM ash_conversations', 'DELETE FROM daybook_items', 'DELETE FROM daybook_source_state', 'DELETE FROM items'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of keys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function seed() {
  const local = await createItem({ kind: 'project', title: 'Local sample secret', nextAction: 'Local only step' });
  const remote = { ...local, title: 'Real remote project', nextAction: 'Remote next step' };
  snapshot = { formatVersion: 1, generatedAt: new Date().toISOString(), source: { id: 'daybook', origin }, items: [remote],
    settings: { displayName: 'Synthetic owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
  assert.equal((await mirror.refreshDaybookSource()).lastError, null);
  return { local, remote };
}

test('remote project chat uses real cached context and survives reopening without mixing a matching local UUID', async () => {
  const { local, remote } = await seed();
  const records = await listItems(); const prompts: string[] = [];
  const provider = runtime(prompts);
  await drain(await createAshChatService(provider).send(local.id, OWNER_ID, input('Local conversation secret')));
  const service = createAshChatService(provider, new Map(), 'daybook');
  await drain(await service.send(remote.id, OWNER_ID, input('Remember my remote question')));
  assert.match(prompts[1], /Real remote project|Remote next step/);
  assert.match(prompts[1], /https:\/\/daybook.example.test/);
  assert.doesNotMatch(prompts[1], /Local sample secret|Local only step|Local conversation secret/);
  const remoteId = daybookConversationId(origin, remote.id);
  assert.notEqual(remoteId, remote.id);
  assert.notEqual(remoteId, daybookConversationId('https://other.example.test', remote.id));
  assert.equal((await readAshConversation(remoteId)).messages.length, 2);
  assert.equal((await readAshConversation(local.id)).messages.length, 2);
  snapshot.items[0].nextAction = 'Newest remote step';
  snapshot.generatedAt = new Date().toISOString();
  await mirror.refreshDaybookSource(); closeDatabase();
  const resumed = createAshChatService(provider, new Map(), 'daybook');
  await drain(await resumed.send(remote.id, OWNER_ID, input('Continue')));
  assert.match(prompts[2], /Newest remote step|Remember my remote question|Saved answer 2/);
  assert.doesNotMatch(prompts[2], /Remote next step|Local conversation secret/);
  assert.deepEqual(await listItems(), records);
});

test('a failed refresh keeps the last-good project usable and tells Ash it is stale', async () => {
  const { remote } = await seed(); const prompts: string[] = [];
  failure = true;
  const state = await mirror.refreshDaybookSource();
  assert.equal(state.stale, true); assert.ok(state.lastError);
  await drain(await createAshChatService(runtime(prompts), new Map(), 'daybook').send(remote.id, OWNER_ID, input()));
  assert.match(prompts[0], /Real remote project/);
  assert.match(prompts[0], /stale|out of date|last successful/i);
  assert.doesNotMatch(prompts[0], /Private diagnostic/);
});

test('source changes and removed projects cannot fall through to local records or reuse prior remote dialogue', async () => {
  const { remote } = await seed(); const prompts: string[] = [];
  const service = createAshChatService(runtime(prompts), new Map(), 'daybook');
  await drain(await service.send(remote.id, OWNER_ID, input('Old source private dialogue')));
  process.env.DAYBOOK_SOURCE_URL = 'https://other.example.test';
  await assert.rejects(() => service.send(remote.id, OWNER_ID, input()), /No saved Daybook snapshot/);
  snapshot.source.origin = process.env.DAYBOOK_SOURCE_URL; snapshot.generatedAt = new Date().toISOString();
  snapshot.items[0].title = 'Another source project'; await mirror.refreshDaybookSource();
  await drain(await service.send(remote.id, OWNER_ID, input('New source question')));
  assert.doesNotMatch(prompts[1], /Old source private dialogue|Saved answer 1/);
  snapshot.items = []; snapshot.generatedAt = new Date().toISOString(); await mirror.refreshDaybookSource();
  const saved = await service.view(remote.id, OWNER_ID);
  assert.equal(saved.context.available, false); assert.equal(saved.context.generatedAt, null);
  assert.match(JSON.stringify(saved.conversation), /New source question/);
  assert.doesNotMatch(JSON.stringify(saved.conversation), /Old source private dialogue|Saved answer 1/);
  await assert.rejects(() => service.send(remote.id, OWNER_ID, input()), /Project not found/);
  assert.equal(prompts.length, 2);
});

test('a removed Daybook project keeps its active reply stoppable and its saved chat recoverable after reopening', { timeout: 10_000 }, async () => {
  const { remote } = await seed();
  const records = await listItems();
  const held = heldRuntime(); const service = createAshChatService(held.provider, new Map(), 'daybook');
  const submission = input('Keep this accepted question.');
  const response = await service.send(remote.id, OWNER_ID, submission);
  try {
    const options = await held.entered.promise;
    snapshot.items = []; snapshot.generatedAt = new Date().toISOString();
    await mirror.refreshDaybookSource();
    const active = await service.view(remote.id, OWNER_ID);
    assert.equal(active.context.available, false);
    assert.equal(active.conversation.activeRequestId, submission.requestId);
    await assert.rejects(() => service.send(remote.id, OWNER_ID, input()), /Project not found/);
    assert.deepEqual(await service.cancel(remote.id, OWNER_ID, { requestId: submission.requestId }), { stopping: true });
    assert.equal(options.signal?.aborted, true);
    assert.equal((await drain(response)).at(-1)?.message.status, 'interrupted');
    closeDatabase();
    const reopened = createAshChatService(runtime([]), new Map(), 'daybook');
    const recovered = await reopened.view(remote.id, OWNER_ID);
    assert.equal(recovered.context.available, false); assert.equal(recovered.context.generatedAt, null);
    assert.equal(recovered.conversation.activeRequestId, null);
    assert.equal(recovered.conversation.messages[0].text, submission.message);
    assert.equal(recovered.conversation.messages.at(-1)?.text, 'Saved partial reply.');
    assert.deepEqual(await reopened.cancel(remote.id, OWNER_ID, { requestId: submission.requestId }), { stopped: true });
    await assert.rejects(() => reopened.view(randomUUID(), OWNER_ID), /Project not found/);
    assert.deepEqual(await listItems(), records);
  } finally {
    held.finish.resolve({ text: 'Test cleanup.', status: 'interrupted' });
    if (!response.bodyUsed) await drain(response);
  }
});

test('an active Daybook reply can be stopped after a source change but cannot be cancelled through another project or local route', { timeout: 10_000 }, async () => {
  const { local, remote } = await seed();
  const held = heldRuntime();
  const active: NonNullable<Parameters<typeof createAshChatService>[1]> = new Map();
  const daybook = createAshChatService(held.provider, active, 'daybook');
  const localChat = createAshChatService(held.provider, active);
  const submission = input('Original source question.');
  const response = await daybook.send(remote.id, OWNER_ID, submission);
  try {
    const options = await held.entered.promise;
    process.env.DAYBOOK_SOURCE_URL = 'https://other.example.test';
    snapshot.source.origin = process.env.DAYBOOK_SOURCE_URL; snapshot.generatedAt = new Date().toISOString();
    await mirror.refreshDaybookSource();
    assert.equal((await daybook.view(remote.id, OWNER_ID)).conversation.messages.length, 0);
    for (const projectId of [local.id, daybookConversationId(origin, remote.id)]) {
      await assert.rejects(() => localChat.cancel(projectId, OWNER_ID, { requestId: submission.requestId }), /Reply not found/);
    }
    await assert.rejects(() => daybook.cancel(randomUUID(), OWNER_ID, { requestId: submission.requestId }), /Reply not found/);
    await assert.rejects(() => daybook.cancel(remote.id, 'another-owner', { requestId: submission.requestId }), /Reply not found/);
    assert.equal(options.signal?.aborted, false);
    assert.deepEqual(await daybook.cancel(remote.id, OWNER_ID, { requestId: submission.requestId }), { stopping: true });
    assert.equal(options.signal?.aborted, true);
    await drain(response);
    // Once active control ends, persisted lookup is restricted to the currently configured origin.
    await assert.rejects(() => daybook.cancel(remote.id, OWNER_ID, { requestId: submission.requestId }), /Reply not found/);
    snapshot.items = []; snapshot.generatedAt = new Date().toISOString(); await mirror.refreshDaybookSource();
    await assert.rejects(() => daybook.view(remote.id, OWNER_ID), /Project not found/);
    process.env.DAYBOOK_SOURCE_URL = origin;
    const restored = await createAshChatService(runtime([]), new Map(), 'daybook').view(remote.id, OWNER_ID);
    assert.equal(restored.context.available, false);
    assert.equal(restored.conversation.messages[0].text, submission.message);
  } finally {
    held.finish.resolve({ text: 'Test cleanup.', status: 'interrupted' });
    if (!response.bodyUsed) await drain(response);
  }
});

test('a Daybook route cannot stop a local reply with the same external project UUID', { timeout: 10_000 }, async () => {
  const { local, remote } = await seed(); const held = heldRuntime();
  const active: NonNullable<Parameters<typeof createAshChatService>[1]> = new Map();
  const localChat = createAshChatService(held.provider, active);
  const daybook = createAshChatService(held.provider, active, 'daybook');
  const submission = input(); const response = await localChat.send(local.id, OWNER_ID, submission);
  try {
    const options = await held.entered.promise;
    await assert.rejects(() => daybook.cancel(remote.id, OWNER_ID, { requestId: submission.requestId }), /Reply not found/);
    assert.equal(options.signal?.aborted, false);
    assert.deepEqual(await localChat.cancel(local.id, OWNER_ID, { requestId: submission.requestId }), { stopping: true });
    await drain(response);
  } finally {
    held.finish.resolve({ text: 'Test cleanup.', status: 'interrupted' });
    if (!response.bodyUsed) await drain(response);
  }
});

test('Daybook chat route denies unauthenticated and cross-site requests before runtime access', async () => {
  const { remote } = await seed(); const prompts: string[] = [];
  const handlers = createAshChatHandlers(createAshChatService(runtime(prompts), new Map(), 'daybook'));
  const route = { params: Promise.resolve({ id: remote.id }) };
  const request = (authenticated: boolean, originHeader: string) => new Request(`http://localhost:3047/api/daybook/projects/${remote.id}/ash`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: originHeader, ...(authenticated ? { cookie } : {}) }, body: JSON.stringify(input()),
  });
  assert.equal((await handlers.POST(request(false, 'http://localhost:3047'), route)).status, 401);
  assert.equal((await handlers.POST(request(true, 'https://other.example'), route)).status, 403);
  assert.equal(prompts.length, 0);
});
