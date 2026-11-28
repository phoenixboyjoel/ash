import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createDaybookSource, createDaybookSourceHandlers, createDaybookStatusHandler, DAYBOOK_AUTO_INTERVAL_MS, DAYBOOK_SNAPSHOT_BYTES, validateDaybookSnapshot, type DaybookSnapshot } from '../src/lib/daybook-source';
import { closeDatabase, createItem, db, itemSchema, listItems, updateItem } from '../src/lib/store';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import type { OrganizerItem } from '../src/lib/types';

const oldEnv = { ...process.env };
const keys = ['NODE_ENV', 'VERCEL', 'APP_URL', 'DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'DAYBOOK_SOURCE_URL', 'DAYBOOK_SOURCE_TOKEN_FILE', 'ASH_DAYBOOK_AUTO_REFRESH'] as const;
const origin = 'https://daybook.example.test';
const token = `ashd_${'a'.repeat(43)}`;
const baseline = Date.parse('2026-10-22T02:00:00.000Z');
let directory: string;
let cookie: string;
let now = baseline;
const localEnv = (): NodeJS.ProcessEnv => ({ ...process.env, NODE_ENV: 'development' });
const project = (title = 'Remote project'): OrganizerItem => ({ ...itemSchema.parse({ kind: 'project', title, nextAction: 'A saved next step' }), id: randomUUID(), createdAt: new Date(baseline).toISOString(), updatedAt: new Date(baseline).toISOString() });
function snapshot(items: OrganizerItem[] = [project()], generated = now, source = origin): DaybookSnapshot {
  return { formatVersion: 1, generatedAt: new Date(generated).toISOString(), source: { id: 'daybook', origin: source }, items,
    settings: { displayName: 'Sample owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] },
    health: { accounts: [{ account: 1, gmailEnabled: true, calendarEnabled: true, gmailLastSuccess: new Date(baseline - 60_000).toISOString(),
      calendarLastSuccess: new Date(baseline - 60_000).toISOString(), gmailHasError: false, calendarHasError: false }], automatic: null } };
}
const response = (value: unknown) => Response.json(value);
function source(fetcher: typeof fetch, overrides: Parameters<typeof createDaybookSource>[0] = {}) {
  return createDaybookSource({ env: localEnv, fetch: fetcher, now: () => now, readToken: async () => token, ...overrides });
}
const request = (method = 'GET', body?: unknown, authenticated = true, requestOrigin = 'http://localhost:3047') => new Request('http://localhost:3047/api/daybook', {
  method, headers: { ...(authenticated ? { cookie } : {}), ...(method === 'GET' ? {} : { origin: requestOrigin, 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-daybook-source-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'source.db').replaceAll('\\', '/')}`,
    APP_URL: 'http://localhost:3047', SESSION_SECRET: 'daybook-source-test-only-session-secret-at-least32', SETUP_TOKEN: 'daybook-source-test-only-setup-token',
    DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'read-token') });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await writeFile(process.env.DAYBOOK_SOURCE_TOKEN_FILE!, token, { mode: 0o600 });
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'daybook-source-test-password'));
  await source(async () => { throw new Error('No network should run during setup'); }).getDaybookSource();
});
beforeEach(async () => {
  now = baseline;
  delete process.env.ASH_DAYBOOK_AUTO_REFRESH;
  process.env.DAYBOOK_SOURCE_URL = origin;
  await (await db()).batch(['DELETE FROM daybook_items', 'DELETE FROM daybook_source_state', 'DELETE FROM daybook_source_schedule', 'DELETE FROM items'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of keys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('cache routes authenticate and check origin/input before any source access; GET never fetches', async () => {
  let reads = 0; let fetches = 0;
  const service = source(async () => { fetches++; return response(snapshot()); });
  const handlers = createDaybookSourceHandlers({ ...service, getDaybookSource: async owner => { reads++; return service.getDaybookSource(owner); } });
  assert.equal((await handlers.GET(request('GET', undefined, false))).status, 401);
  assert.equal((await handlers.POST(request('POST', {}, false))).status, 401);
  assert.equal((await handlers.POST(request('POST', {}, true, 'https://foreign.test'))).status, 403);
  assert.equal((await handlers.POST(request('POST', { url: 'https://foreign.test' }))).status, 400);
  assert.equal(reads, 0); assert.equal(fetches, 0);
  const result = await handlers.GET(request());
  assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'no-store, private');
  assert.equal((await result.json()).snapshot, null); assert.equal(reads, 1); assert.equal(fetches, 0);
  assert.equal((await handlers.POST(request('POST', {}))).status, 200); assert.equal(fetches, 1);
});

test('refresh calls only the configured snapshot GET and never exposes the local device token', async () => {
  const value = snapshot();
  let calls = 0;
  const service = source(async (url, init) => {
    calls++;
    assert.equal(url, `${origin}/api/desktop/snapshot`); assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error'); assert.equal(init?.cache, 'no-store');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`);
    assert.equal(init?.body, undefined); assert.ok(init?.signal);
    return response(value);
  }, { readToken: undefined });
  const state = await service.refreshDaybookSource();
  assert.equal(calls, 1); assert.equal(state.configured, true); assert.equal(state.stale, false);
  assert.deepEqual(state.snapshot, value); assert.equal(state.fetchedAt, new Date(now).toISOString());
  assert.equal(state.lastError, null); assert.equal(state.refreshing, false);
  assert.doesNotMatch(JSON.stringify(state), /ashd_|read-token|Authorization|password|credentials/);
});

test('mirror records keep stable IDs without changing ordinary local records or allowing ordinary mutations', async () => {
  const local = await createItem({ kind: 'project', title: 'Local project remains local' });
  const remote = { ...local, title: 'Remote project with the same ID' };
  const onlyRemote = project('Exists only in Daybook');
  const note = { ...project('A linked remote note'), kind: 'note' as const, projectId: remote.id };
  const value = snapshot([remote, onlyRemote, note]);
  const service = source(async () => response(value));
  await service.refreshDaybookSource(); await service.refreshDaybookSource();
  const mirror = await (await db()).execute('SELECT item_id FROM daybook_items');
  assert.equal(mirror.rows.length, 3); assert.equal(new Set(mirror.rows.map(row => row.item_id)).size, 3);
  assert.deepEqual(await listItems(), [local]);
  await assert.rejects(updateItem(onlyRemote.id, { title: 'Cannot alter the mirror' }), /not found/);
  const context = await service.getDaybookProjectContext(remote.id);
  assert.equal(context.project.title, remote.title); assert.equal(context.groups.notes[0].id, note.id);
  assert.equal(context.sourceSnapshot?.origin, origin); assert.equal(context.sourceSnapshot?.stale, false);
  await assert.rejects(service.getDaybookProjectContext(note.id), /not found/);
  await assert.rejects(service.getDaybookSource('different-owner'), /Unknown owner/);
});

test('invalid, duplicate, cross-source, orphaned and oversized snapshots preserve the last good copy', async () => {
  const original = snapshot();
  let next: unknown = original;
  let huge = false;
  const service = source(async () => huge ? new Response('{}', { headers: { 'Content-Type': 'application/json', 'Content-Length': String(DAYBOOK_SNAPSHOT_BYTES + 1) } }) : response(next));
  await service.refreshDaybookSource();
  const bad = [
    { ...original, unknownCredential: 'never accept' },
    { ...original, items: [...original.items, original.items[0]] },
    { ...original, source: { id: 'daybook', origin: 'https://other.test' } },
    { ...original, items: [{ ...original.items[0], projectId: randomUUID() }] },
    { ...original, generatedAt: new Date(now + 6 * 60_000).toISOString() },
  ];
  for (const candidate of bad) {
    now += 100; next = candidate;
    const state = await service.refreshDaybookSource();
    assert.deepEqual(state.snapshot, original); assert.equal(state.stale, true); assert.match(state.lastError!, /unsupported snapshot/);
  }
  huge = true;
  assert.deepEqual((await service.refreshDaybookSource()).snapshot, original);
  assert.throws(() => validateDaybookSnapshot({ ...original, items: Array(20_001).fill(original.items[0]) }, origin, now), /unsupported snapshot/);
});

test('authentication failure and network errors retain old context and disclose that refresh failed', async () => {
  const original = snapshot(); let failure = false;
  const service = source(async () => failure ? new Response('provider-secret-do-not-copy', { status: 401 }) : response(original));
  await service.refreshDaybookSource(); failure = true; now += 1_000;
  const state = await service.refreshDaybookSource();
  assert.deepEqual(state.snapshot, original); assert.match(state.lastError!, /no longer accepts/); assert.equal(state.refreshing, false);
  assert.doesNotMatch(JSON.stringify(state), /provider-secret/);
  const context = await service.getDaybookProjectContext(original.items[0].id);
  assert.equal(context.sourceSnapshot?.refreshFailed, true); assert.equal(context.sourceSnapshot?.stale, true);
  const broken = source(async () => { throw new TypeError(`Sensitive transport detail ${token}`); });
  const after = await broken.refreshDaybookSource();
  assert.deepEqual(after.snapshot, original); assert.match(after.lastError!, /could not be reached/);
  assert.doesNotMatch(JSON.stringify(after), /Sensitive|ashd_/);
});

test('a reachable Daybook returning HTTP 500 is reported as a hosted service failure without losing the saved copy', async () => {
  process.env.ASH_DAYBOOK_AUTO_REFRESH = '1';
  const original = snapshot();
  let failed = false;
  const service = source(async () => failed
    ? Response.json({ error: 'Private database details' }, { status: 500 })
    : response(original));
  await service.refreshDaybookSource();
  failed = true;
  now += DAYBOOK_AUTO_INTERVAL_MS;
  const status = await service.tickDaybookAutoRefresh();
  assert.match(status.lastError!, /hosted service returned an error/i);
  assert.doesNotMatch(JSON.stringify(status), /Private database details|could not be reached/);
  assert.equal(status.hasSnapshot, true);
  assert.equal(status.stale, true);
  assert.equal(status.automatic.paused, false);
  assert.equal(status.automatic.nextRefreshAt, new Date(now + DAYBOOK_AUTO_INTERVAL_MS).toISOString());
  const state = await service.getDaybookSource();
  assert.deepEqual(state.snapshot, original);
  failed = false;
  now += DAYBOOK_AUTO_INTERVAL_MS;
  const recovered = await service.tickDaybookAutoRefresh();
  assert.equal(recovered.lastError, null);
});

test('a failed mirror replacement rolls back deleted records and keeps the previous snapshot', async () => {
  const original = snapshot(); let next = original;
  const service = source(async () => response(next));
  await service.refreshDaybookSource();
  await (await db()).execute(`CREATE TRIGGER source_test_failure BEFORE INSERT ON daybook_items
    WHEN json_extract(NEW.payload,'$.title')='Fail insert' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
  try {
    now += 1_000; next = snapshot([project('Fail insert')]);
    const state = await service.refreshDaybookSource();
    assert.deepEqual(state.snapshot, original); assert.match(state.lastError!, /could not be saved/);
    const rows = await (await db()).execute('SELECT item_id FROM daybook_items');
    assert.deepEqual(rows.rows.map(row => row.item_id), [original.items[0].id]);
  } finally { await (await db()).execute('DROP TRIGGER source_test_failure'); }
});

test('overlapping refreshes use one durable lease; a late expired result cannot overwrite a newer copy', async () => {
  let finish!: (value: Response) => void;
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  const first = source(async () => { calls++; started(); return new Promise<Response>(resolve => { finish = resolve; }); });
  const pending = first.refreshDaybookSource(); await began;
  const second = source(async () => { calls++; return response(snapshot()); });
  const busy = await second.refreshDaybookSource();
  assert.equal(busy.refreshing, true); assert.equal(calls, 1);
  now += 61_000;
  const recovered = await second.refreshDaybookSource();
  assert.equal(calls, 2); assert.equal(recovered.refreshing, false);
  finish(response(snapshot([project('Late old copy')], baseline)));
  const late = await pending;
  assert.deepEqual(late.snapshot, recovered.snapshot);
  assert.equal(late.lastError, null);
});

test('old snapshot generations never replace newer data and freshness uses upstream generation as well as fetch time', async () => {
  const original = snapshot(); let next = original;
  const service = source(async () => response(next));
  await service.refreshDaybookSource();
  now += 1_000; next = snapshot([project('Older copy')], baseline - 1);
  const state = await service.refreshDaybookSource();
  assert.deepEqual(state.snapshot, original); assert.match(state.lastError!, /older snapshot/);
  now += 16 * 60_000; next = original;
  const refreshedOld = await service.refreshDaybookSource();
  assert.equal(refreshedOld.lastError, null); assert.equal(refreshedOld.fetchedAt, new Date(now).toISOString());
  assert.equal(refreshedOld.stale, true);
});

test('configuration changes cannot expose another source cache and hosted mode cannot fetch or read it', async () => {
  const original = snapshot(); const service = source(async () => response(original));
  await service.refreshDaybookSource();
  const configurations: NodeJS.ProcessEnv[] = [
    { ...localEnv(), DAYBOOK_SOURCE_URL: 'https://other.test' },
    { ...localEnv(), DAYBOOK_SOURCE_URL: 'http://daybook.example.test' },
    { ...localEnv(), DAYBOOK_SOURCE_URL: `${origin}/private/path` },
    { ...localEnv(), DAYBOOK_SOURCE_URL: 'https://username:secret@daybook.example.test' },
    { ...localEnv(), NODE_ENV: 'production' },
    { ...localEnv(), VERCEL: '1' },
  ];
  for (const config of configurations) {
    let calls = 0;
    const restricted = source(async () => { calls++; return response(original); }, { env: () => config });
    const state = await restricted.getDaybookSource();
    assert.equal(state.snapshot, null);
    assert.equal(calls, 0);
    if (config.NODE_ENV === 'production' || 'VERCEL' in config) await assert.rejects(restricted.refreshDaybookSource(), /local ASH/);
  }
  const missing = source(async () => { throw new Error('No fetch'); }, { env: () => ({ ...localEnv(), DAYBOOK_SOURCE_TOKEN_FILE: undefined }) });
  const state = await missing.refreshDaybookSource();
  assert.equal(state.configured, false); assert.deepEqual(state.snapshot, original); assert.match(state.lastError!, /Connect/);
});

test('compact status authenticates and never fetches or includes snapshot payload or connection secrets', async () => {
  let fetches = 0;
  const service = source(async () => { fetches++; return response(snapshot()); });
  const handler = createDaybookStatusHandler(service);
  assert.equal((await handler(request('GET', undefined, false))).status, 401);
  const empty = await handler(request());
  assert.equal(empty.status, 200); assert.equal((await empty.json()).hasSnapshot, false); assert.equal(fetches, 0);
  await service.refreshDaybookSource();
  const before = await (await db()).execute('SELECT * FROM daybook_source_schedule');
  const statusResponse = await handler(request()); const state = await statusResponse.json();
  assert.equal(statusResponse.headers.get('cache-control'), 'no-store, private');
  assert.equal(state.hasSnapshot, true); assert.equal(fetches, 1);
  assert.doesNotMatch(JSON.stringify(state), /Remote project|ashd_|read-token|snapshot_payload|config_key/);
  assert.equal(Object.hasOwn(state, 'snapshot'), false);
  assert.deepEqual((await (await db()).execute('SELECT * FROM daybook_source_schedule')).rows, before.rows);
});

test('automatic startup refresh and repeated ticks share durable due time across service and database restarts', async () => {
  process.env.ASH_DAYBOOK_AUTO_REFRESH = '1'; let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return response(snapshot()); };
  const service = source(fetcher);
  const first = await service.tickDaybookAutoRefresh();
  assert.equal(calls, 1); assert.equal(first.hasSnapshot, true); assert.equal(first.automatic.active, true);
  assert.equal(first.automatic.nextRefreshAt, new Date(now + DAYBOOK_AUTO_INTERVAL_MS).toISOString());
  now += 30_000; await service.tickDaybookAutoRefresh(); assert.equal(calls, 1);
  closeDatabase();
  const restarted = source(fetcher);
  await restarted.tickDaybookAutoRefresh(); assert.equal(calls, 1);
  now = baseline + DAYBOOK_AUTO_INTERVAL_MS - 1;
  await restarted.tickDaybookAutoRefresh(); assert.equal(calls, 1);
  now++;
  await restarted.tickDaybookAutoRefresh(); assert.equal(calls, 2);
  assert.equal((await listItems()).length, 0);
});

test('enabling automatic refresh respects a recent legacy manual snapshot and reports stale worker heartbeat', async () => {
  let calls = 0; const service = source(async () => { calls++; return response(snapshot()); });
  await service.refreshDaybookSource();
  await (await db()).execute('DELETE FROM daybook_source_schedule');
  now += 4 * 60_000; process.env.ASH_DAYBOOK_AUTO_REFRESH = '1';
  const noWorker = await service.getDaybookSourceStatus();
  assert.equal(noWorker.automatic.enabled, true); assert.equal(noWorker.automatic.active, false);
  assert.equal(noWorker.automatic.nextRefreshAt, new Date(baseline + DAYBOOK_AUTO_INTERVAL_MS).toISOString());
  const active = await service.tickDaybookAutoRefresh(); assert.equal(calls, 1); assert.equal(active.automatic.active, true);
  now += 90_001;
  const stopped = await service.getDaybookSourceStatus(); assert.equal(stopped.automatic.active, false);
  assert.equal(calls, 1);
});

test('transient automatic failures back off 15, 30 and 60 minutes while preserving last-good data', async () => {
  process.env.ASH_DAYBOOK_AUTO_REFRESH = '1'; let calls = 0; let broken = false;
  const service = source(async () => { calls++; if (broken) throw new TypeError('Private network diagnostic'); return response(snapshot()); });
  await service.tickDaybookAutoRefresh(); const original = (await service.getDaybookSource()).snapshot;
  broken = true; now += DAYBOOK_AUTO_INTERVAL_MS;
  for (const minutes of [15, 30, 60, 60]) {
    const expectedCalls = calls + 1;
    const failed = await service.tickDaybookAutoRefresh();
    assert.equal(calls, expectedCalls); assert.equal(failed.automatic.paused, false); assert.match(failed.lastError!, /could not be reached/);
    assert.equal(failed.automatic.nextRefreshAt, new Date(now + minutes * 60_000).toISOString());
    assert.deepEqual((await service.getDaybookSource()).snapshot, original);
    now += minutes * 60_000 - 1;
    await source(async () => { assert.fail('Too early'); }).tickDaybookAutoRefresh();
    now++;
  }
  broken = false;
  const recovered = await service.tickDaybookAutoRefresh();
  assert.equal(recovered.lastError, null); assert.equal(recovered.automatic.nextRefreshAt, new Date(now + DAYBOOK_AUTO_INTERVAL_MS).toISOString());
});

test('denied automatic access pauses until manual success and does not repeatedly retry private credentials', async () => {
  process.env.ASH_DAYBOOK_AUTO_REFRESH = '1'; let calls = 0; let denied = false;
  const service = source(async () => { calls++; return denied ? new Response('Secret provider message', { status: 401 }) : response(snapshot()); });
  await service.tickDaybookAutoRefresh(); denied = true; now += DAYBOOK_AUTO_INTERVAL_MS;
  const paused = await service.tickDaybookAutoRefresh();
  assert.equal(calls, 2); assert.equal(paused.automatic.paused, true); assert.equal(paused.automatic.nextRefreshAt, null);
  assert.doesNotMatch(JSON.stringify(paused), /Secret provider/);
  now += 24 * 60 * 60_000;
  await service.tickDaybookAutoRefresh(); assert.equal(calls, 2);
  denied = false;
  const recovered = await service.refreshDaybookSource(); assert.equal(calls, 3); assert.equal(recovered.automatic?.paused, false);
  assert.equal(recovered.lastError, null);
  await service.tickDaybookAutoRefresh(); assert.equal(calls, 3);
});

test('concurrent automatic workers and manual refresh share a single lease and expired work cannot reschedule newer data', async () => {
  process.env.ASH_DAYBOOK_AUTO_REFRESH = '1'; let calls = 0;
  let finish!: (value: Response) => void; let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const first = source(async () => { calls++; started(); return new Promise<Response>(resolve => { finish = resolve; }); });
  const pending = first.tickDaybookAutoRefresh(); await began;
  const second = source(async () => { calls++; return response(snapshot()); });
  assert.equal((await second.tickDaybookAutoRefresh()).refreshing, true);
  assert.equal((await second.refreshDaybookSource()).refreshing, true); assert.equal(calls, 1);
  now += 61_000;
  const recovered = await second.tickDaybookAutoRefresh(); assert.equal(calls, 2);
  finish(response(snapshot([project('Late result')], baseline))); await pending;
  const final = await second.getDaybookSourceStatus();
  assert.equal(final.generatedAt, recovered.generatedAt); assert.equal(final.automatic.nextRefreshAt, recovered.automatic.nextRefreshAt);
  assert.equal(final.lastError, null);
});

test('automatic configuration changes reset only their own schedule, and disabled or hosted workers never fetch', async () => {
  process.env.ASH_DAYBOOK_AUTO_REFRESH = '1'; let calls = 0; let denied = true;
  const service = source(async () => { calls++; return denied ? new Response('', { status: 401 }) : response(snapshot([], now, process.env.DAYBOOK_SOURCE_URL)); });
  await service.tickDaybookAutoRefresh(); assert.equal(calls, 1);
  process.env.DAYBOOK_SOURCE_URL = 'https://new-daybook.example.test'; denied = false;
  const fresh = await service.tickDaybookAutoRefresh(); assert.equal(calls, 2); assert.equal(fresh.automatic.paused, false); assert.equal(fresh.hasSnapshot, true);
  const configurations: NodeJS.ProcessEnv[] = [{ ...localEnv(), ASH_DAYBOOK_AUTO_REFRESH: undefined }, { ...localEnv(), NODE_ENV: 'production' }, { ...localEnv(), VERCEL: '1' }];
  for (const config of configurations) {
    const off = source(async () => { assert.fail('Disabled worker must not fetch'); }, { env: () => config });
    const state = await off.tickDaybookAutoRefresh(); assert.equal(state.automatic.enabled, false); assert.equal(state.automatic.active, false);
  }
});

test('an unreadable device credential pauses automatic work without a network request and manual repair restores it', async () => {
  process.env.ASH_DAYBOOK_AUTO_REFRESH = '1'; let reads = 0; let calls = 0; let readable = false;
  const service = source(async () => { calls++; return response(snapshot()); }, { readToken: async () => { reads++; return readable ? token : 'invalid'; } });
  const first = await service.tickDaybookAutoRefresh();
  assert.equal(first.automatic.paused, true); assert.equal(calls, 0); assert.equal(reads, 1);
  now += 24 * 60 * 60_000; await service.tickDaybookAutoRefresh(); assert.equal(calls, 0); assert.equal(reads, 1);
  readable = true;
  assert.equal((await service.refreshDaybookSource()).lastError, null);
  assert.equal(calls, 1); assert.equal(reads, 2);
  await service.tickDaybookAutoRefresh(); assert.equal(calls, 1);
});

test('a source switch rejects an in-flight old snapshot and preserves the new source schedule', async () => {
  process.env.ASH_DAYBOOK_AUTO_REFRESH = '1';
  let finish!: (value: Response) => void; let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const first = source(async () => { started(); return new Promise<Response>(resolve => { finish = resolve; }); });
  const old = first.tickDaybookAutoRefresh(); await began;
  process.env.DAYBOOK_SOURCE_URL = 'https://replacement-daybook.example.test';
  let calls = 0;
  const replacement = source(async () => { calls++; return response(snapshot([project('New source record')], now, process.env.DAYBOOK_SOURCE_URL)); });
  const busy = await replacement.tickDaybookAutoRefresh(); assert.equal(busy.refreshing, true); assert.equal(calls, 0);
  const nextDue = busy.automatic.nextRefreshAt;
  finish(response(snapshot([project('Old source must not be saved')], baseline, origin))); await old;
  const ready = await replacement.getDaybookSourceStatus();
  assert.equal(ready.hasSnapshot, false); assert.equal(ready.automatic.nextRefreshAt, nextDue); assert.equal(ready.automatic.paused, false);
  await replacement.tickDaybookAutoRefresh(); assert.equal(calls, 1);
  const saved = await replacement.getDaybookSource();
  assert.equal(saved.snapshot?.source.origin, process.env.DAYBOOK_SOURCE_URL);
  assert.equal(saved.snapshot?.items[0].title, 'New source record'); assert.equal(saved.lastError, null);
});
