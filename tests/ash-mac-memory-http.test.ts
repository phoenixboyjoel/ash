import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createAshMacMemoryHandlers } from '../src/lib/ash-mac-memory-http';
import { applyAshMacMemorySnapshot, getAshMacMemoryStats, getAshMacMemoryView } from '../src/lib/ash-mac-memory-store';
import { getAshMemoryView, exportAshMemorySnapshot, updateAshMemory } from '../src/lib/ash-memory';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { closeDatabase, db, itemSchema, OWNER_ID, StoreError } from '../src/lib/store';
import type { DaybookSourceState } from '../src/lib/daybook-source';
import type { AshMacReturnStatus } from '../src/lib/ash-mac-memory-return';

const original = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL', 'NODE_ENV', 'ASH_MAC_MEMORY_RETURN', 'VERCEL'] as const;
const sourceOrigin = 'https://mac-http.example.test', app = 'http://localhost:3047', installationId = randomUUID();
const scope = { sourceOrigin, installationId }, stamp = '2026-10-22T12:00:00.000Z';
const project = { ...itemSchema.parse({ kind: 'project', title: 'Synthetic Mac import project' }), id: randomUUID(), createdAt: stamp, updatedAt: stamp };
const task = { ...itemSchema.parse({ kind: 'task', title: 'Synthetic task is not a project' }), id: randomUUID(), createdAt: stamp, updatedAt: stamp };
let directory: string, cookie: string;
const source = async (): Promise<DaybookSourceState> => ({ configured: true, sourceOrigin, generatedAt: stamp, fetchedAt: stamp,
  lastAttemptAt: null, lastError: null, refreshing: false, stale: false,
  snapshot: { formatVersion: 1, generatedAt: stamp, source: { id: 'daybook', origin: sourceOrigin }, items: [project, task],
    settings: { displayName: 'Synthetic owner', timezone: 'UTC' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } } });
function env(): NodeJS.ProcessEnv {
  return { APP_URL: app, NODE_ENV: 'development', ASH_MAC_MEMORY_RETURN: '1', ASH_MAC_MEMORY_SOURCE_ORIGIN: sourceOrigin,
    ASH_MAC_MEMORY_INSTALLATION_ID: installationId, ASH_MAC_SSH_BINARY: join(directory, 'synthetic-ssh-never-launched') };
}
const status = async (): Promise<AshMacReturnStatus> => ({ enabled: true, state: 'current', lastAttemptAt: stamp, lastSuccessAt: stamp, nextAttemptAt: stamp });
function request(method: string, body?: unknown, options: { anonymous?: boolean; origin?: string; query?: string; site?: string } = {}) {
  return new Request(`${app}/api/daybook/memory/mac${options.query ?? ''}`, { method,
    headers: { ...(options.anonymous ? {} : { Cookie: cookie }), ...(method === 'GET' ? {} : { Origin: options.origin ?? app, 'Content-Type': 'application/json' }),
      ...(options.site ? { 'Sec-Fetch-Site': options.site } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const patch = (id = randomUUID()) => ({ sourceOrigin, id, expectedControlRevision: 0, forgotten: true });
const correction = (id = randomUUID()) => ({ sourceOrigin, id, expectedControlRevision: 0, expectedRevision: 1,
  requestId: randomUUID(), text: 'Owner-corrected synthetic project fact.', projectId: project.id });
async function seed(text = 'Original Mac reference: the synthetic badge is blue.') {
  const id = randomUUID();
  await applyAshMacMemorySnapshot({ formatVersion: 1, ...scope, generatedAt: stamp, complete: true,
    records: [{ id, kind: 'memory_file', title: 'Synthetic Mac reference', text, occurredAt: stamp, updatedAt: stamp, outcome: 'saved', sourceLabel: 'Saved Mac memory' }],
    coverage: { memoryFiles: 1, backgroundRuns: 0 } });
  return id;
}
async function stored() {
  const client = await db();
  return Promise.all(['ash_mac_memory_records', 'ash_mac_memory_controls', 'ash_mac_memory_imports', 'ash_mac_memory_corrections', 'ash_memories', 'ash_memory_projects']
    .map(async table => (await client.execute(`SELECT * FROM ${table} ORDER BY rowid`)).rows));
}
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-mac-memory-http-'));
  Object.assign(process.env, { APP_URL: app, NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'test.db').replaceAll('\\', '/')}`,
    SESSION_SECRET: 'synthetic-mac-memory-http-session-secret-at-least-32-characters', SETUP_TOKEN: 'synthetic-mac-memory-http-setup-token' });
  delete process.env.VERCEL; delete process.env.ASH_MAC_MEMORY_RETURN;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'synthetic-mac-memory-http-password'));
  await getAshMemoryView({ sourceOrigin, projects: [project] }); await getAshMacMemoryStats(scope);
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM ash_mac_memory_imports', 'DELETE FROM ash_mac_memory_records', 'DELETE FROM ash_mac_memory_controls',
    'DELETE FROM ash_mac_memory_corrections', 'DELETE FROM ash_memories', 'DELETE FROM ash_memory_projects', 'DELETE FROM ash_memory_exclusions'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (original[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: original[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('authentication and browser-origin guards precede source, view, status and mutations', async () => {
  let accesses = 0;
  const forbidden = async () => { accesses++; throw new Error('Unexpected private access'); };
  const handlers = createAshMacMemoryHandlers({ env, source: forbidden, view: forbidden, status: forbidden, change: forbidden, correct: forbidden, prepare: forbidden });
  for (const method of ['GET', 'POST', 'PATCH'] as const) {
    assert.equal((await handlers[method](request(method, method === 'GET' ? undefined : correction(), { anonymous: true }))).status, 401);
  }
  for (const method of ['POST', 'PATCH'] as const) {
    assert.equal((await handlers[method](request(method, correction(), { origin: 'https://unrelated.example' }))).status, 403);
    assert.equal((await handlers[method](request(method, correction(), { site: 'cross-site' }))).status, 403);
  }
  assert.equal(accesses, 0);
});

test('disabled or invalid local configurations cannot expose imported records or make mutations', async () => {
  let reads = 0, writes = 0;
  const sourceSpy = async () => { reads++; return source(); };
  const write = async () => { writes++; throw new Error('Unexpected write'); };
  const disabled = createAshMacMemoryHandlers({ env: () => ({ ...env(), ASH_MAC_MEMORY_RETURN: '0' }), source: sourceSpy, status, change: write, correct: write });
  const response = await disabled.GET(request('GET'));
  assert.equal(response.status, 200); assert.equal((await response.json()).available, false);
  assert.equal((await disabled.PATCH(request('PATCH', patch()))).status, 503);
  assert.equal((await disabled.POST(request('POST', correction()))).status, 503);
  const invalid: Partial<NodeJS.ProcessEnv>[] = [{ NODE_ENV: 'production' }, { VERCEL: '1' }, { APP_URL: 'https://public.example' },
    { APP_URL: app + '/extra' }, { ASH_MAC_MEMORY_INSTALLATION_ID: 'not-a-uuid' }, { ASH_MAC_SSH_BINARY: 'relative' }];
  for (const bad of invalid) {
    const handlers = createAshMacMemoryHandlers({ env: () => ({ ...env(), ...bad }), source: sourceSpy, status, change: write, correct: write });
    assert.equal((await handlers.GET(request('GET'))).status, 503);
    assert.equal((await handlers.POST(request('POST', correction()))).status, 503);
    assert.equal((await handlers.PATCH(request('PATCH', patch()))).status, 503);
  }
  assert.equal(reads, 0); assert.equal(writes, 0);
});

test('strict request shapes reject forged installation/owner/project inventory and malformed controls', async () => {
  let reads = 0;
  const handlers = createAshMacMemoryHandlers({ env, source: async () => { reads++; return source(); }, status });
  for (const bad of [{ ...patch(), owner: 'other' }, { ...patch(), installationId: randomUUID() }, { ...patch(), projectIds: [] },
    { ...patch(), expectedControlRevision: -1 }, { ...patch(), forgotten: 'true' }, { sourceOrigin, id: randomUUID(), forgotten: true }]) {
    assert.equal((await handlers.PATCH(request('PATCH', bad))).status, 400);
  }
  for (const bad of [{ ...correction(), owner: 'other' }, { ...correction(), installationId: randomUUID() },
    { ...correction(), projectIds: [project.id] }, { ...correction(), text: ' ' }, { ...correction(), text: 'x'.repeat(2001) },
    { ...correction(), expectedRevision: 0 }, { ...correction(), requestId: 'invalid' }, { ...correction(), text: 'x\0y' }]) {
    assert.equal((await handlers.POST(request('POST', bad))).status, 400);
  }
  for (const query of ['?query=a&query=b', '?includeForgotten=yes', '?includeUnavailable=yes', '?offset=-1', '?offset=1.5', '?offset=100000',
    '?installationId=' + randomUUID(), '?owner=other', `?query=${'x'.repeat(501)}`]) {
    assert.equal((await handlers.GET(request('GET', undefined, { query }))).status, 400);
  }
  assert.equal(reads, 0);
});

test('source changes and inconsistent snapshots never expose or modify an old pinned scope', async () => {
  let calls = 0;
  const forbidden = async () => { calls++; throw new Error('Unexpected memory access'); };
  const handlers = createAshMacMemoryHandlers({ env, source, status, view: forbidden, change: forbidden, correct: forbidden });
  assert.equal((await handlers.GET(request('GET', undefined, { query: '?sourceOrigin=https%3A%2F%2Fold.example' }))).status, 409);
  assert.equal((await handlers.PATCH(request('PATCH', { ...patch(), sourceOrigin: 'https://old.example' }))).status, 409);
  assert.equal((await handlers.POST(request('POST', { ...correction(), sourceOrigin: 'https://old.example' }))).status, 409);
  const broken = await source(); broken.snapshot!.source.origin = 'https://wrong.example';
  const unavailable = createAshMacMemoryHandlers({ env, source: async () => broken, status, view: forbidden, change: forbidden, correct: forbidden });
  assert.equal((await (await unavailable.GET(request('GET'))).json()).available, false);
  assert.equal((await unavailable.POST(request('POST', correction()))).status, 503);
  assert.equal((await unavailable.PATCH(request('PATCH', patch()))).status, 503);
  assert.equal(calls, 0);
});

test('server pins installation, owner and actual project inventory; service conflicts retain their status', async () => {
  let called = 0;
  const handlers = createAshMacMemoryHandlers({ env, source, status, correct: async (input, owner) => {
    called++; assert.equal(owner, OWNER_ID); assert.equal(input.sourceOrigin, sourceOrigin);
    assert.equal(input.installationId, installationId); assert.deepEqual(input.projectIds, [project.id]);
    throw new StoreError('Synthetic source revision conflict.', 409);
  } });
  const response = await handlers.POST(request('POST', correction()));
  assert.equal(response.status, 409); assert.equal(called, 1);
  assert.match((await response.json()).error, /revision conflict/);
});

test('GET searches cached imports, exposes bounded previews and changes no saved state', async () => {
  const id = await seed('Old filler. '.repeat(500) + 'The distinctive obsidian badge is indigo.');
  const handlers = createAshMacMemoryHandlers({ env, source, status });
  const before = await stored();
  const response = await handlers.GET(request('GET', undefined, { query: '?sourceOrigin=' + encodeURIComponent(sourceOrigin) + '&query=obsidian' }));
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store, private');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const value = await response.json();
  assert.equal(value.available, true); assert.equal(value.installationId, installationId);
  assert.equal(value.records.length, 1); assert.equal(value.records[0].id, id); assert.equal(value.records[0].shortened, true);
  assert.match(value.records[0].text, /obsidian badge/); assert.ok(value.records[0].text.length <= 1200);
  assert.equal(value.records[0].evidence, 'reported_only');
  assert.deepEqual(await stored(), before);
});

test('HTTP forgetting and exact retries preserve explicit later restoration and native absence', async () => {
  const id = await seed(), handlers = createAshMacMemoryHandlers({ env, source, status }), operation = patch(id);
  const first = await handlers.PATCH(request('PATCH', operation)); assert.equal(first.status, 200);
  const saved = await first.json(); assert.equal(saved.controlRevision, 1);
  const replay = await handlers.PATCH(request('PATCH', operation)); assert.equal(replay.status, 200); assert.deepEqual(await replay.json(), saved);
  assert.equal((await (await handlers.GET(request('GET'))).json()).records.length, 0);
  assert.equal((await (await handlers.GET(request('GET', undefined, { query: '?includeForgotten=1' }))).json()).records[0].forgotten, true);
  assert.equal((await handlers.PATCH(request('PATCH', { ...operation, expectedControlRevision: 1, forgotten: false }))).status, 200);
  assert.equal((await handlers.PATCH(request('PATCH', operation))).status, 409);
  await applyAshMacMemorySnapshot({ formatVersion: 1, ...scope, generatedAt: '2026-10-22T12:01:00.000Z', complete: true, records: [], coverage: { memoryFiles: 0, backgroundRuns: 0 } });
  const missing = await (await handlers.GET(request('GET'))).json();
  assert.equal(missing.records[0].sourceAvailable, false);
  assert.equal((await handlers.PATCH(request('PATCH', { ...operation, expectedControlRevision: 2, forgotten: false }))).status, 200);
  assert.equal((await getAshMacMemoryView(scope)).records.length, 0);
});

test('HTTP correction creates an ordinary owner note atomically; exact replay preserves edits and later restore', async () => {
  const id = await seed(), handlers = createAshMacMemoryHandlers({ env, source, status });
  const operation = correction(id);
  const created = await handlers.POST(request('POST', operation)); assert.equal(created.status, 200);
  const saved = await created.json(); assert.equal(saved.memoryId, operation.requestId);
  const ownerView = await getAshMemoryView({ sourceOrigin, projects: [project] });
  assert.equal(ownerView.entries[0].text, operation.text); assert.equal(ownerView.entries[0].projectId, project.id); assert.equal(ownerView.entries[0].source, null);
  assert.equal((await getAshMacMemoryView(scope)).records.length, 0);
  const outward = await exportAshMemorySnapshot({ sourceOrigin, projects: [project], sourceGeneratedAt: stamp, sourceFetchedAt: stamp });
  assert.match(outward.serialized, /Owner-corrected synthetic/); assert.doesNotMatch(outward.serialized, /synthetic badge is blue/);
  await updateAshMemory({ sourceOrigin, projects: [project], id: saved.memoryId, expectedRevision: 1, text: 'A later owner edit must survive retries.' });
  await handlers.PATCH(request('PATCH', { sourceOrigin, id, expectedControlRevision: 1, forgotten: false }));
  const replay = await handlers.POST(request('POST', operation)); assert.equal(replay.status, 200); assert.equal((await replay.json()).replayed, true);
  assert.equal((await getAshMacMemoryView(scope)).records[0].forgotten, false);
  assert.equal((await getAshMemoryView({ sourceOrigin, projects: [project] })).entries[0].text, 'A later owner edit must survive retries.');
  assert.equal((await handlers.POST(request('POST', { ...operation, text: 'Conflicting retry body.' }))).status, 409);
  assert.equal((await handlers.POST(request('POST', { ...correction(id), expectedRevision: 99 }))).status, 409);
  assert.equal((await handlers.POST(request('POST', { ...correction(id), projectId: task.id, expectedControlRevision: 2 }))).status, 404);
});
