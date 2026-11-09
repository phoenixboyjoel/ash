import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createAshMemoryHandlers } from '../src/lib/ash-memory-http';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { closeDatabase, itemSchema, OWNER_ID, StoreError } from '../src/lib/store';
import type { DaybookSourceState } from '../src/lib/daybook-source';

const origin = 'https://memory.example.test';
const app = 'http://localhost:3047';
const oldEnv = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL', 'NODE_ENV'] as const;
let directory: string;
let cookie: string;
const project = { ...itemSchema.parse({ kind: 'project', title: 'Synthetic memory project' }), id: randomUUID(),
  createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z' };
function state(): DaybookSourceState {
  return { configured: true, sourceOrigin: origin, fetchedAt: null, generatedAt: null, lastAttemptAt: null,
    lastError: null, refreshing: false, stale: false,
    snapshot: { formatVersion: 1, generatedAt: project.createdAt, source: { id: 'daybook', origin }, items: [project],
      settings: { displayName: 'Synthetic owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] },
      health: { accounts: [], automatic: null } } };
}
const env = (): NodeJS.ProcessEnv => ({ APP_URL: app, NODE_ENV: 'development' });
function request(method: string, body?: unknown, options: { authenticated?: boolean; origin?: string; query?: string } = {}) {
  return new Request(`${app}/api/daybook/memory${options.query ?? ''}`, { method,
    headers: { ...(options.authenticated === false ? {} : { cookie }), ...(method === 'GET' ? {} : {
      origin: options.origin ?? app, 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const body = () => ({ sourceOrigin: origin, id: randomUUID(), text: 'Keep synthetic notes brief.', projectId: null });

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-memory-http-'));
  Object.assign(process.env, { NODE_ENV: 'development', APP_URL: app,
    DATABASE_URL: `file:${join(directory, 'test.db').replaceAll('\\', '/')}`,
    SESSION_SECRET: 'ash-memory-http-test-secret-at-least-32-characters', SETUP_TOKEN: 'ash-memory-http-test-setup-token' });
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'ash-memory-http-test-password'));
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('authentication and browser origin are checked before memory or cached source is accessed', async () => {
  let reads = 0;
  const handlers = createAshMemoryHandlers({ env, source: async () => { reads++; return state(); } });
  for (const method of ['GET', 'POST', 'PATCH', 'DISCUSSION'] as const) {
    assert.equal((await handlers[method](request(method === 'DISCUSSION' ? 'POST' : method,
      method === 'GET' ? undefined : body(), { authenticated: false }))).status, 401);
  }
  for (const method of ['POST', 'PATCH', 'DISCUSSION'] as const) {
    assert.equal((await handlers[method](request(method === 'DISCUSSION' ? 'POST' : method, body(), { origin: 'https://other.example' }))).status, 403);
  }
  assert.equal(reads, 0);
});

test('hosted and non-loopback environments cannot expose local memory', async () => {
  let reads = 0;
  const environments: NodeJS.ProcessEnv[] = [{ APP_URL: app, NODE_ENV: 'production' }, { ...env(), VERCEL: '1' },
    { ...env(), APP_URL: 'https://public.example' }, { ...env(), APP_URL: 'http://localhost:3047/extra' }];
  for (const local of environments) {
    const handlers = createAshMemoryHandlers({ env: () => local, source: async () => { reads++; return state(); } });
    assert.equal((await handlers.GET(request('GET'))).status, 503);
    assert.equal((await handlers.POST(request('POST', body()))).status, 503);
  }
  assert.equal(reads, 0);
});

test('changed source and inconsistent cached snapshot cannot write memory', async () => {
  let writes = 0;
  const handlers = createAshMemoryHandlers({ env, source: async () => state(), create: async () => { writes++; throw new Error('Unexpected write'); } });
  assert.equal((await handlers.POST(request('POST', { ...body(), sourceOrigin: 'https://old.example' }))).status, 409);
  const broken = state(); broken.snapshot!.source.origin = 'https://wrong.example';
  const unavailable = createAshMemoryHandlers({ env, source: async () => broken, create: async () => { writes++; throw new Error('Unexpected write'); } });
  assert.equal((await (await unavailable.GET(request('GET'))).json()).available, false);
  assert.equal((await unavailable.POST(request('POST', body()))).status, 503);
  assert.equal(writes, 0);
});

test('strict schemas reject hidden scope, oversized search, missing revisions and accidental empty changes', async () => {
  let reads = 0;
  const handlers = createAshMemoryHandlers({ env, source: async () => { reads++; return state(); } });
  for (const bad of [{ ...body(), owner: 'other' }, { ...body(), projects: [] }, { ...body(), text: ' ' },
    { ...body(), text: 'x'.repeat(2001) }, { ...body(), replaceSource: true }]) {
    assert.equal((await handlers.POST(request('POST', bad))).status, 400);
  }
  for (const bad of [{ id: randomUUID(), sourceOrigin: origin, text: 'Missing revision' },
    { id: randomUUID(), sourceOrigin: origin, expectedRevision: 1 }]) {
    assert.equal((await handlers.PATCH(request('PATCH', bad))).status, 400);
  }
  for (const query of ['?query=a&query=b', '?includeForgotten=yes', '?owner=other', `?query=${'x'.repeat(501)}`]) {
    assert.equal((await handlers.GET(request('GET', undefined, { query }))).status, 400);
  }
  assert.equal(reads, 0);
});

test('authenticated notes support idempotent creation, correction and restoration with revision conflicts', async () => {
  const handlers = createAshMemoryHandlers({ env, source: async () => state() });
  const input = body();
  const first = await handlers.POST(request('POST', input)); assert.equal(first.status, 200);
  const created = await first.json(); assert.equal(created.revision, 1);
  assert.equal((await (await handlers.POST(request('POST', input))).json()).id, input.id);
  const saved = await handlers.PATCH(request('PATCH', { sourceOrigin: origin, id: input.id, expectedRevision: 1, text: 'Corrected preference.' }));
  assert.equal(saved.status, 200); assert.equal((await saved.json()).revision, 2);
  assert.equal((await handlers.PATCH(request('PATCH', { sourceOrigin: origin, id: input.id, expectedRevision: 1, text: 'Stale edit.' }))).status, 409);
  assert.equal((await handlers.PATCH(request('PATCH', { sourceOrigin: origin, id: input.id, expectedRevision: 2, forgotten: true }))).status, 200);
  const active = await handlers.GET(request('GET')); assert.match(active.headers.get('cache-control')!, /no-store/);
  assert.equal((await active.json()).entries.some((entry: { id: string }) => entry.id === input.id), false);
  const forgotten = await (await handlers.GET(request('GET', undefined, { query: '?includeForgotten=1' }))).json();
  assert.equal(forgotten.entries.find((entry: { id: string }) => entry.id === input.id).forgotten, true);
  assert.equal((await handlers.PATCH(request('PATCH', { sourceOrigin: origin, id: input.id, expectedRevision: 3, forgotten: false }))).status, 200);
});

test('the server supplies owner and project inventory; source failures preserve their status', async () => {
  let called = false;
  const handlers = createAshMemoryHandlers({ env, source: async () => state(), create: async (input, owner) => {
    called = true; assert.equal(owner, OWNER_ID); assert.deepEqual(input.projects, [project]); assert.equal(input.sourceOrigin, origin);
    throw new StoreError('Synthetic conflict.', 409);
  } });
  const response = await handlers.POST(request('POST', body()));
  assert.equal(response.status, 409); assert.equal(called, true);
});
