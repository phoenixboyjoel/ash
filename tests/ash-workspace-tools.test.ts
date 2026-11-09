import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createAshWorkspaceTools, type AshWorkspaceToolScope } from '../src/lib/ash-workspace-tools';
import { createAshActions } from '../src/lib/ash-actions';
import { applyLocalAshActions, ensureActionTables } from '../src/lib/daybook-actions';
import { setupOwner } from '../src/lib/auth';
import { closeDatabase, db, itemSchema, listItems, OWNER_ID, StoreError } from '../src/lib/store';
import type { DaybookSourceState } from '../src/lib/daybook-source';
import type { ActionRequest } from '../src/lib/daybook-action-schema';
import type { AshActionProposalView } from '../src/lib/ash-action-view';
import type { OrganizerItem } from '../src/lib/types';

const origin = 'https://workspace.example.test', at = '2026-11-01T03:00:00.000Z';
const oldEnv = { ...process.env };
let directory: string;
type Deps = NonNullable<Parameters<typeof createAshWorkspaceTools>[1]>;
function record(kind: OrganizerItem['kind'] = 'project', title = 'Synthetic project', extra: Partial<OrganizerItem> = {}): OrganizerItem {
  return { ...itemSchema.parse({ kind, title }), id: randomUUID(), createdAt: at, updatedAt: at, ...extra };
}
function state(items: OrganizerItem[] = []): DaybookSourceState {
  return { configured: true, sourceOrigin: origin, fetchedAt: at, generatedAt: at, lastAttemptAt: null, lastError: null, refreshing: false, stale: false,
    snapshot: { formatVersion: 1, generatedAt: at, source: { id: 'daybook', origin }, items,
      settings: { displayName: 'Test owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } } };
}
function scope(extra: Partial<AshWorkspaceToolScope> = {}): AshWorkspaceToolScope {
  return { ownerId: OWNER_ID, sourceOrigin: origin, conversationId: randomUUID(), requestId: randomUUID(), userMessage: 'Create a project called Synthetic project.', ...extra };
}
function saved(request: ActionRequest, status: AshActionProposalView['status'] = 'saved'): AshActionProposalView {
  return { requestId: request.requestId, projectId: null, status, createdAt: at, updatedAt: at, message: request.sourceText, reply: '', error: null, previews: [],
    ...(status === 'saved' ? { receipt: { requestId: request.requestId, savedAt: at, items: request.actions.map(action => ({ id: action.id, kind: action.kind, title: action.operation === 'create' ? action.values.title! : 'Updated' })) } } : {}) };
}
const create = (title = 'Synthetic project') => ({ actions: [{ operation: 'create', kind: 'project', targetId: null, expectedUpdatedAt: null, changes: { title } }] });
const update = (item: OrganizerItem, changes = { title: 'Updated' }) => ({ actions: [{ operation: 'update', kind: item.kind, targetId: item.id, expectedUpdatedAt: item.updatedAt, changes }] });
const make = (deps: Deps = {}, fixedScope = scope()) => createAshWorkspaceTools(fixedScope, {
  source: async () => state(), save: async () => { throw new Error('Unexpected write'); },
  createMemory: async () => { throw new Error('Unexpected memory write'); }, updateMemory: async () => { throw new Error('Unexpected memory update'); }, ...deps,
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-workspace-tools-'));
  Object.assign(process.env, { NODE_ENV: 'development', APP_URL: 'http://localhost:3047',
    DATABASE_URL: `file:${join(directory, 'test.db').replaceAll('\\', '/')}`, SESSION_SECRET: 'workspace-tool-tests-session-secret-at-least32', SETUP_TOKEN: 'workspace-tool-tests-setup' });
  for (const key of ['DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'VERCEL', 'ASH_DESKTOP_RUNTIME']) delete process.env[key];
  await setupOwner(process.env.SETUP_TOKEN!, 'workspace-tool-tests-password'); await ensureActionTables();
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM desktop_action_receipts', 'DELETE FROM items'], 'write');
  if ((await (await db()).execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ash_action_proposals'")).rows.length)
    await (await db()).execute('DELETE FROM ash_action_proposals');
});
after(async () => {
  closeDatabase();
  for (const key of ['NODE_ENV', 'APP_URL', 'DATABASE_URL', 'SESSION_SECRET', 'SETUP_TOKEN', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'VERCEL', 'ASH_DESKTOP_RUNTIME']) {
    if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key];
  }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('factory has no I/O and rejects an unrelated owner or unbound source', () => {
  let reads = 0; const tools = make({ source: async () => { reads++; return state(); } });
  assert.equal(reads, 0); assert.equal(tools.tools.length, 5);
  assert.throws(() => make({}, scope({ ownerId: 'different-owner' })), /Unknown owner/);
  assert.throws(() => make({}, scope({ sourceOrigin: origin + '/records' })), /Invalid workspace source/);
});

test('workspace reads paginate search results and distinguish saved freshness and private raw captures', async () => {
  const items = Array.from({ length: 5 }, (_, index) => record('project', `Game ${index}`, { rawText: 'Unneeded raw capture' }));
  const snapshot = state(items); snapshot.stale = true;
  const tools = make({ source: async () => snapshot });
  const result = await tools.execute('ash_workspace_read', { area: 'projects', query: 'Game', offset: 1, limit: 2 }, 'read');
  const value = JSON.parse(result.text);
  assert.equal(result.success, true); assert.equal(value.count, 2); assert.equal(value.totalMatchingAvailable, 5); assert.equal(value.nextOffset, 3);
  assert.equal(value.coverage.stale, true); assert.equal(value.records[0].id, items[1].id); assert.equal(result.text.includes('Unneeded raw capture'), false);
});

test('read results stay bounded and mark shortened source records without invalid JSON', async () => {
  const tools = make({ source: async () => state([record('note', 'Large saved note', { body: 'x'.repeat(60_000) })]) });
  const result = await tools.execute('ash_workspace_read', { area: 'notes' }, 'large');
  const value = JSON.parse(result.text);
  assert.equal(value.shortened, true); assert.ok(result.text.length < 42_000); assert.match(value.coverage.mailCoverage, /not live Gmail/);
});

test('unused null read filters take their defaults and invalid arguments report only schema fields', async () => {
  const snapshot = state([record()]), tools = make({ source: async () => snapshot });
  const omitted = await tools.execute('ash_workspace_read', { area: 'projects' }, 'omitted');
  const explicit = await tools.execute('ash_workspace_read', { area: 'projects', query: null, offset: null, limit: null, id: null, projectId: null }, 'nulls');
  assert.deepEqual(explicit, omitted); assert.equal(explicit.success, true);
  const invalid = await tools.execute('ash_workspace_read', { area: 'projects', limit: 'unneeded-private-value' }, 'bad');
  assert.equal(invalid.success, false); assert.equal(invalid.text.includes('unneeded-private-value'), false);
  assert.deepEqual(JSON.parse(invalid.text).invalidFields, [{ path: 'limit', code: 'invalid_type' }]);
});

test('source switches and mismatched memory sources are not read or written under the old chat', async () => {
  let writes = 0;
  const tools = make({ source: async () => ({ ...state(), sourceOrigin: 'https://other.example.test' }), save: async () => { writes++; throw new Error(); } });
  assert.equal((await tools.execute('ash_workspace_save', create(), 'save')).success, false); assert.equal(writes, 0);
  const memory = make({ memories: async () => ({ available: true, sourceOrigin: 'local', entries: [], discussions: [], moreDiscussions: false, projects: [] }) });
  assert.equal((await memory.execute('ash_workspace_read', { area: 'memory' }, 'read')).success, false);
});

test('direct saving binds original user/source and creates stable IDs across replayed factories', async () => {
  const received: ActionRequest[] = []; const fixed = scope();
  const deps: Deps = { save: async (owner, sourceOrigin, request) => { assert.equal(owner, OWNER_ID); assert.equal(sourceOrigin, origin); received.push(request); return saved(request); } };
  const first = make(deps, fixed), second = make(deps, fixed);
  assert.equal((await first.execute('ash_workspace_save', create(), 'same-call')).success, true);
  assert.equal((await second.execute('ash_workspace_save', create(), 'same-call')).success, true);
  assert.deepEqual(received[0], received[1]); assert.equal(received[0].sourceText, fixed.userMessage);
  await make(deps, { ...fixed, conversationId: randomUUID() }).execute('ash_workspace_save', create(), 'same-call');
  assert.notEqual(received[0].requestId, received[2].requestId);
});

test('duplicate tool call shares one pending result, and changed arguments cannot reuse that identity', async () => {
  const gate = deferred(); let writes = 0;
  const tools = make({ save: async (_owner, _source, request) => { writes++; await gate.promise; return saved(request); } });
  const one = tools.execute('ash_workspace_save', create(), 'duplicate');
  const two = tools.execute('ash_workspace_save', create(), 'duplicate');
  assert.equal(one, two);
  assert.equal((await tools.execute('ash_workspace_save', create('Other'), 'duplicate')).success, false);
  gate.resolve(); await one; assert.equal(writes, 1);
});

test('distinct calls serialize, and cancellation stops a queued mutation without erasing a completed receipt', async () => {
  const gate = deferred(), started = deferred(), abort = new AbortController(); let writes = 0;
  const tools = make({ save: async (_owner, _source, request) => { writes++; started.resolve(); await gate.promise; return saved(request); } }, scope({ signal: abort.signal }));
  const first = tools.execute('ash_workspace_save', create(), 'one');
  const second = tools.execute('ash_workspace_save', create('Another'), 'two');
  await started.promise; assert.equal(writes, 1); abort.abort(); gate.resolve();
  assert.equal((await first).success, true); assert.equal((await second).success, false); assert.equal(writes, 1);
});

test('write arguments cannot inject source fields, target other kinds, omit versions, or spoof receipts', async () => {
  const item = record('note'), tools = make({ source: async () => state([item]) });
  assert.equal((await tools.execute('ash_workspace_save', { ...create(), sourceOrigin: 'https://wrong.test' }, 'source')).success, false);
  assert.equal((await tools.execute('ash_workspace_save', update(item), 'kind')).success, false);
  const project = record();
  assert.equal((await make({ source: async () => state([project]) }).execute('ash_workspace_save', { actions: [{ ...update(project).actions[0], expectedUpdatedAt: null }] }, 'version')).success, false);
  const wrongReceipt = make({ save: async (_owner, _source, request) => ({ ...saved(request), receipt: { requestId: request.requestId, savedAt: at, items: [{ id: randomUUID(), kind: 'project', title: 'Wrong' }] } }) });
  assert.equal((await wrongReceipt.execute('ash_workspace_save', create(), 'receipt')).success, false);
});

test('uncertain results and provider errors cannot become confirmed saves or new automatic attempts', async () => {
  let writes = 0;
  const tools = make({ save: async (_owner, _source, request) => { writes++; return saved(request, 'uncertain'); } });
  const first = await tools.execute('ash_workspace_save', create(), 'uncertain');
  assert.equal(first.success, false); assert.equal(JSON.parse(first.text).confirmed, false);
  assert.deepEqual(await tools.execute('ash_workspace_save', create(), 'uncertain'), first); assert.equal(writes, 1);
  const broken = make({ source: async () => { throw new Error('credential=never-print-this'); } });
  const result = await broken.execute('ash_workspace_read', { area: 'projects' }, 'error');
  assert.equal(result.success, false); assert.equal(result.text.includes('never-print-this'), false);
});

test('memory create and correction preserve scope/revision and deduplicate a repeated call', async () => {
  let creations = 0, updates = 0;
  const tools = make({
    createMemory: async (input, owner) => { creations++; assert.equal(owner, OWNER_ID); assert.equal(input.sourceOrigin, origin); return { id: input.id, revision: 1, text: input.text, projectId: input.projectId ?? null, forgotten: false, source: null, createdAt: at, updatedAt: at }; },
    updateMemory: async (input, owner) => { updates++; assert.equal(owner, OWNER_ID); assert.equal(input.expectedRevision, 3); return { id: input.id, revision: 4, text: input.text!, projectId: input.projectId ?? null, forgotten: false, source: null, createdAt: at, updatedAt: at }; },
  });
  const input = { operation: 'create', id: null, expectedRevision: null, text: 'Prefer morning project reviews.', projectId: null };
  assert.equal((await tools.execute('ash_memory_save', input, 'memory')).success, true);
  await tools.execute('ash_memory_save', input, 'memory'); assert.equal(creations, 1);
  assert.equal((await tools.execute('ash_memory_save', { ...input, operation: 'update', id: randomUUID(), expectedRevision: 3 }, 'correction')).success, true); assert.equal(updates, 1);
});

test('remote direct requests use the existing scoped writer once and preserve uncertain outcome on replay', async () => {
  let posts = 0;
  const service = createAshActions({ env: () => ({ NODE_ENV: 'development', APP_URL: 'http://localhost:3047', ASH_DAYBOOK_ACTIONS: '1', DAYBOOK_SOURCE_URL: origin, DAYBOOK_ACTION_TOKEN_FILE: join(directory, 'test-token') }),
    source: async () => state(), readToken: async () => `ashw_${'x'.repeat(43)}`, now: () => Date.parse(at),
    fetch: async () => { posts++; throw new Error('Synthetic dropped response'); }, refresh: async () => state() });
  const request: ActionRequest = { requestId: randomUUID(), sourceText: 'Create a project', actions: [{ operation: 'create', kind: 'project', id: randomUUID(), values: { title: 'Test' } }] };
  assert.equal((await service.direct(OWNER_ID, origin, request)).status, 'uncertain');
  assert.equal((await service.direct(OWNER_ID, origin, request)).status, 'uncertain'); assert.equal(posts, 1);
  await assert.rejects(service.direct(OWNER_ID, origin, { ...request, sourceText: 'Different user request' }), /already been used/);
});

test('remote direct write confirmation requires the canonical receipt and survives mirror refresh failure', async () => {
  let posts = 0;
  const service = createAshActions({ env: () => ({ NODE_ENV: 'development', APP_URL: 'http://localhost:3047', ASH_DAYBOOK_ACTIONS: '1', DAYBOOK_SOURCE_URL: origin, DAYBOOK_ACTION_TOKEN_FILE: join(directory, 'test-token') }),
    source: async () => state(), readToken: async () => `ashw_${'x'.repeat(43)}`, now: () => Date.parse(at),
    fetch: async (_url, options) => { posts++; const request = JSON.parse(String(options?.body)) as ActionRequest; return Response.json({ requestId: request.requestId, savedAt: at, items: request.actions.map(action => ({ ...record(action.kind), ...('values' in action ? action.values : action.changes), id: action.id })) }); },
    refresh: async () => { throw new Error('Mirror unavailable'); } });
  const request: ActionRequest = { requestId: randomUUID(), sourceText: 'Create a project', actions: [{ operation: 'create', kind: 'project', id: randomUUID(), values: { title: 'Test' } }] };
  const result = await service.direct(OWNER_ID, origin, request);
  assert.equal(result.status, 'saved'); assert.ok(result.receipt); assert.match(result.syncWarning!, /next successful refresh/);
  assert.equal((await service.direct(OWNER_ID, origin, request)).status, 'saved'); assert.equal(posts, 1);
});

test('local owner action engine atomically saves linked records and returns the identical receipt on replay', async () => {
  const projectId = randomUUID(), taskId = randomUUID();
  const request: ActionRequest = { requestId: randomUUID(), sourceText: 'Create a project with its first task.', actions: [
    { operation: 'create', kind: 'project', id: projectId, values: { title: 'Local project' } },
    { operation: 'create', kind: 'task', id: taskId, values: { title: 'Local task', projectId } },
  ] };
  const first = await applyLocalAshActions(OWNER_ID, request); const second = await applyLocalAshActions(OWNER_ID, request);
  assert.deepEqual(second, first); assert.equal((await listItems()).length, 2);
  assert.equal((await (await db()).execute('SELECT device_id FROM desktop_action_receipts')).rows[0].device_id, 'local-ash-assistant');
  assert.equal((await (await db()).execute('SELECT COUNT(*) AS count FROM desktop_action_devices')).rows[0].count, 0);
});

test('local action conflict rolls back the whole batch and cannot silently replace an existing request', async () => {
  const initial: ActionRequest = { requestId: randomUUID(), sourceText: 'Create a project.', actions: [{ operation: 'create', kind: 'project', id: randomUUID(), values: { title: 'Original' } }] };
  const receipt = await applyLocalAshActions(OWNER_ID, initial);
  const request: ActionRequest = { requestId: randomUUID(), sourceText: 'Create and update.', actions: [
    { operation: 'create', kind: 'task', id: randomUUID(), values: { title: 'Must rollback' } },
    { operation: 'update', kind: 'project', id: receipt.items[0].id, expectedUpdatedAt: '2000-01-01T00:00:00.000Z', changes: { title: 'Should not save' } },
  ] };
  await assert.rejects(applyLocalAshActions(OWNER_ID, request), /changed/);
  assert.equal((await listItems()).length, 1); assert.equal((await listItems())[0].title, 'Original');
  await assert.rejects(applyLocalAshActions(OWNER_ID, { ...initial, sourceText: 'Different' }), /already used/);
});

test('local tools use atomic local saving, while hosted mode and unrelated owners cannot enter that path', async () => {
  const tools = createAshWorkspaceTools(scope({ sourceOrigin: 'local' }));
  assert.equal((await tools.execute('ash_workspace_save', create('Local through tool'), 'local')).success, true);
  assert.equal((await listItems()).length, 1);
  const request: ActionRequest = { requestId: randomUUID(), sourceText: 'Try create.', actions: [{ operation: 'create', kind: 'task', id: randomUUID(), values: { title: 'No' } }] };
  await assert.rejects(applyLocalAshActions('someone-else', request));
  process.env.VERCEL = '1';
  try { await assert.rejects(applyLocalAshActions(OWNER_ID, request), error => error instanceof StoreError && error.status === 403); }
  finally { delete process.env.VERCEL; }
  assert.equal((await listItems()).length, 1);
});
