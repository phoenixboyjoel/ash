import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createDaybookConnectionRenewal, daybookRenewalEnabled, DAYBOOK_CONNECTION_CHECK_MS, DAYBOOK_CONNECTION_HEARTBEAT_MS, DAYBOOK_CONNECTION_LEASE_MS, type DaybookConnectionKind } from '../src/lib/daybook-connection';
import { CONNECTION_RENEWAL_LIFETIME_MS, type RenewalReceipt } from '../src/lib/daybook-renewal-schema';
import { closeDatabase, db } from '../src/lib/store';
import { setupOwner } from '../src/lib/auth';

const oldEnv = { ...process.env };
const envKeys = ['NODE_ENV', 'VERCEL', 'APP_URL', 'DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN'] as const;
const baseline = Date.parse('2026-10-22T12:00:00.000Z');
const origin = 'https://daybook.example.test';
const readerToken = `ashd_${'a'.repeat(43)}`;
const writerToken = `ashw_${'b'.repeat(43)}`;
const devices = { reader: randomUUID(), writer: randomUUID() };
let directory: string;
let now = baseline;
let settings: NodeJS.ProcessEnv;
let tokens: Record<string, string>;
interface Call { url: string; kind: DaybookConnectionKind; requestId: string; token: string }
let calls: Call[] = [];
type Dependencies = NonNullable<Parameters<typeof createDaybookConnectionRenewal>[0]>;
const iso = (time = now) => new Date(time).toISOString();
function inspect(url: string | URL | Request, init?: RequestInit): Call {
  assert.equal(init?.method, 'POST'); assert.equal(init?.redirect, 'error'); assert.equal(init?.cache, 'no-store'); assert.ok(init?.signal);
  const headers = new Headers(init?.headers);
  assert.equal(headers.get('content-type'), 'application/json'); assert.equal(headers.get('accept'), 'application/json');
  const token = headers.get('authorization')!.slice('Bearer '.length);
  const kind: DaybookConnectionKind = token.startsWith('ashd_') ? 'reader' : 'writer';
  const body = JSON.parse(String(init?.body)); assert.deepEqual(Object.keys(body), ['requestId']);
  assert.match(body.requestId, /^[0-9a-f-]{36}$/);
  const call = { url: String(url), kind, requestId: body.requestId, token }; calls.push(call); return call;
}
function receipt(call: Call, overrides: Partial<RenewalReceipt> = {}): RenewalReceipt {
  return { requestId: call.requestId, deviceId: devices[call.kind], scope: call.kind === 'reader' ? 'snapshot:read' : 'projects_tasks:write',
    renewedAt: iso(), expiresAt: iso(now + CONNECTION_RENEWAL_LIFETIME_MS), ...overrides };
}
const succeed: typeof fetch = async (url, init) => Response.json(receipt(inspect(url, init)));
function service(overrides: Dependencies = {}) {
  return createDaybookConnectionRenewal({ env: () => settings, now: () => now, fetch: succeed,
    readToken: async filename => { if (!(filename in tokens)) throw new Error('Private filename must not escape'); return tokens[filename]; },
    sourceStatus: async () => ({ automatic: { paused: false } }), refresh: async () => {}, ...overrides });
}
async function rows() { return (await (await db()).execute('SELECT * FROM daybook_connection_renewal ORDER BY kind')).rows; }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 1000; attempt++) { if (condition()) return; await new Promise<void>(done => setImmediate(done)); }
  assert.fail('Expected mock operation did not start');
}
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-daybook-connection-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'connection.db').replaceAll('\\', '/')}`,
    APP_URL: 'http://localhost:3047', SESSION_SECRET: 'daybook-connection-test-only-session-secret-32chars', SETUP_TOKEN: 'daybook-connection-test-only-setup-token' });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await setupOwner(process.env.SETUP_TOKEN!, 'daybook-connection-test-password');
});
beforeEach(async () => {
  now = baseline; calls = [];
  settings = { NODE_ENV: 'development', APP_URL: 'http://127.0.0.1:3048', ASH_DAYBOOK_AUTO_RENEW: '1', ASH_DAYBOOK_ACTIONS: '1',
    DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'reader'), DAYBOOK_ACTION_TOKEN_FILE: join(directory, 'writer') };
  tokens = { [settings.DAYBOOK_SOURCE_TOKEN_FILE!]: readerToken, [settings.DAYBOOK_ACTION_TOKEN_FILE!]: writerToken };
  await service().status(); await (await db()).execute('DELETE FROM daybook_connection_renewal');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('renewal is opt-in, local-only, and never opens credentials or sends requests when disabled', async () => {
  const patches: Array<Partial<NodeJS.ProcessEnv>> = [{ ASH_DAYBOOK_AUTO_RENEW: '0' }, { VERCEL: '1' }, { NODE_ENV: 'production' },
    { APP_URL: 'https://public.example.test' }, { APP_URL: 'http://localhost:3048/private' },
    { APP_URL: 'http://user:password@localhost:3048' }, { APP_URL: 'http://localhost:3048/?secret=1' }];
  for (const patch of patches) {
    const env = { ...settings, ...patch };
    assert.equal(daybookRenewalEnabled(env), false);
    const disabled = service({ env: () => env, readToken: async () => assert.fail('Disabled renewal read a credential') });
    assert.deepEqual(await disabled.tick(), { enabled: false, active: false, lastHeartbeatAt: null, connections: [] });
  }
  assert.equal(calls.length, 0); assert.equal(daybookRenewalEnabled(settings), true);
  assert.equal(daybookRenewalEnabled({ ...settings, APP_URL: 'http://[::1]:3048' }), true);
  await assert.rejects(service().status('someone-else'), /Unknown owner/);
  await assert.rejects(service().tick('someone-else'), /Unknown owner/);
});

test('status is read-only and pending until the first worker tick; startup renews both grants immediately', async () => {
  const engine = service(); const initial = await engine.status();
  assert.equal(initial.active, false); assert.deepEqual(initial.connections.map(value => value.state), ['pending', 'pending']);
  assert.equal((await rows()).length, 0); assert.equal(calls.length, 0);
  const state = await engine.tick();
  assert.equal(calls.length, 2); assert.equal(new Set(calls.map(call => call.requestId)).size, 2);
  assert.ok(calls.every(call => call.url === `${origin}/api/desktop/connection/renew`));
  assert.equal(state.active, true); assert.equal(state.lastHeartbeatAt, iso());
  for (const connection of state.connections) {
    assert.equal(connection.state, 'connected'); assert.equal(connection.expiresAt, iso(now + CONNECTION_RENEWAL_LIFETIME_MS));
    assert.equal(connection.nextAttemptAt, iso(now + DAYBOOK_CONNECTION_CHECK_MS)); assert.equal(connection.lastRenewedAt, iso());
  }
  assert.doesNotMatch(JSON.stringify(state), /ashd_|ashw_|requestId|deviceId|config_key|readerToken|Authorization|example\.test/);
  assert.doesNotMatch(JSON.stringify(await rows()), /ashd_|ashw_|example\.test/);
  assert.ok((await rows()).every(row => row.request_id === null && row.lease_token === null));
  await engine.status(); await engine.tick(); assert.equal(calls.length, 2);
});

test('restart keeps the confirmed receipt, catches up when due, and does not invent worker freshness', async () => {
  await service().tick(); closeDatabase();
  now += DAYBOOK_CONNECTION_HEARTBEAT_MS + 1;
  assert.equal((await service().status()).active, false);
  now = baseline + DAYBOOK_CONNECTION_CHECK_MS - 1; await service().tick(); assert.equal(calls.length, 2);
  const earlier = new Set(calls.map(call => call.requestId));
  now++; const state = await service().tick(); assert.equal(calls.length, 4);
  assert.ok(calls.slice(2).every(call => !earlier.has(call.requestId)));
  assert.ok(state.connections.every(value => value.lastRenewedAt === iso()));
});

test('writer is included only when actions are enabled; broken reader configuration does not stop writer renewal', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; const readOnly = await service().tick();
  assert.deepEqual(readOnly.connections.map(value => value.kind), ['reader']); assert.equal(calls.length, 1);
  settings.ASH_DAYBOOK_ACTIONS = '1'; settings.DAYBOOK_SOURCE_TOKEN_FILE = 'relative-private-path';
  const state = await service().tick();
  assert.equal(state.connections[0].state, 'needs_attention'); assert.equal(state.connections[1].state, 'connected');
  assert.equal(calls.length, 2); assert.equal(calls[1].kind, 'writer');
});

test('invalid source addresses never receive either bearer; fixing the source resumes automatically', async () => {
  for (const url of ['http://daybook.example.test', 'https://user:secret@daybook.example.test', `${origin}/private`, `${origin}/?secret=x`, 'https://localhost']) {
    settings.DAYBOOK_SOURCE_URL = url;
    const state = await service().tick(); assert.ok(state.connections.every(value => value.state === 'needs_attention'));
  }
  assert.equal(calls.length, 0);
  settings.DAYBOOK_SOURCE_URL = origin; assert.ok((await service().tick()).connections.every(value => value.state === 'connected'));
});

test('two concurrent service instances atomically claim each grant only once', async () => {
  const gate = deferred<void>();
  const fetcher: typeof fetch = async (url, init) => { const call = inspect(url, init); await gate.promise; return Response.json(receipt(call)); };
  const first = service({ fetch: fetcher }).tick(); await until(() => calls.length === 2);
  const other = await service({ fetch: fetcher }).tick();
  assert.ok(other.connections.every(value => value.state === 'renewing')); assert.equal(calls.length, 2);
  gate.resolve(); const state = await first; assert.ok(state.connections.every(value => value.state === 'connected'));
});

test('a lost response retries the same persisted request after restart and accepts its original receipt', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; let committed: RenewalReceipt | undefined;
  const fetcher: typeof fetch = async (url, init) => {
    const call = inspect(url, init);
    if (!committed) { committed = receipt(call); throw new Error(`Lost response: ${readerToken} ${settings.DAYBOOK_SOURCE_TOKEN_FILE}`); }
    assert.equal(call.requestId, committed.requestId); return Response.json(committed);
  };
  const failed = await service({ fetch: fetcher }).tick();
  assert.equal(failed.connections[0].state, 'retrying'); assert.equal(failed.connections[0].expiresAt, null);
  assert.equal(failed.connections[0].nextAttemptAt, iso(now + 60_000)); assert.doesNotMatch(JSON.stringify(failed), /ashd_|Lost response|readerToken/);
  const request = (await rows())[0].request_id; closeDatabase(); now += 59_999;
  await service({ fetch: fetcher }).tick(); assert.equal(calls.length, 1);
  now++; const recovered = await service({ fetch: fetcher }).tick();
  assert.equal(calls.length, 2); assert.equal(calls[1].requestId, request); assert.equal(recovered.connections[0].state, 'connected');
  assert.equal(recovered.connections[0].expiresAt, committed!.expiresAt); assert.equal(recovered.connections[0].lastRenewedAt, committed!.renewedAt);
});

test('temporary errors back off at one, five, fifteen and sixty minutes without changing request identity', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0';
  const engine = service({ fetch: async (url, init) => { inspect(url, init); return new Response('private error detail', { status: 503 }); } });
  for (const delay of [60_000, 300_000, 900_000, 3_600_000, 3_600_000]) {
    const state = await engine.tick(); assert.equal(state.connections[0].state, 'retrying');
    assert.equal(state.connections[0].nextAttemptAt, iso(now + delay)); assert.doesNotMatch(JSON.stringify(state), /private error detail/); now += delay;
  }
  assert.equal(new Set(calls.map(call => call.requestId)).size, 1);
});

test('denied reader pauses permanently without blocking writer; token replacement at the same path starts a new connection', async () => {
  const fetcher: typeof fetch = async (url, init) => {
    const call = inspect(url, init);
    return call.token === readerToken ? new Response('revoked private grant', { status: 401 }) : Response.json(receipt(call));
  };
  const engine = service({ fetch: fetcher }); let state = await engine.tick();
  assert.equal(state.connections[0].state, 'needs_attention'); assert.equal(state.connections[0].nextAttemptAt, null);
  assert.equal(state.connections[1].state, 'connected');
  now += 2 * DAYBOOK_CONNECTION_CHECK_MS; await engine.tick();
  assert.equal(calls.filter(value => value.kind === 'reader').length, 1);
  const oldId = calls[0].requestId;
  tokens[settings.DAYBOOK_SOURCE_TOKEN_FILE!] = `ashd_${'c'.repeat(43)}`;
  state = await engine.status(); assert.equal(state.connections[0].state, 'pending'); assert.equal(state.connections[0].expiresAt, null);
  state = await engine.tick(); assert.equal(state.connections[0].state, 'connected');
  assert.notEqual(calls.findLast(value => value.kind === 'reader')!.requestId, oldId);
});

test('forbidden writer does not retry until credential identity changes', async () => {
  const engine = service({ fetch: async (url, init) => {
    const call = inspect(url, init); return call.kind === 'writer' ? new Response(null, { status: 403 }) : Response.json(receipt(call));
  } });
  await engine.tick(); now += 5 * DAYBOOK_CONNECTION_CHECK_MS; const state = await engine.tick();
  assert.equal(state.connections[1].state, 'needs_attention'); assert.equal(calls.filter(call => call.kind === 'writer').length, 1);
});

test('expired lease is recovered with the same request ID and late completion cannot overwrite the new lease', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; const gate = deferred<Response>(); let firstReceipt!: RenewalReceipt;
  const first = service({ fetch: async (url, init) => { firstReceipt = receipt(inspect(url, init)); return gate.promise; } }).tick();
  await until(() => calls.length === 1); const id = calls[0].requestId;
  now += DAYBOOK_CONNECTION_LEASE_MS; assert.equal((await service().status()).connections[0].state, 'retrying');
  const second = await service().tick(); assert.equal(calls[1].requestId, id); assert.equal(second.connections[0].state, 'connected');
  gate.resolve(Response.json(firstReceipt)); await first;
  const state = await service().status(); assert.equal(state.connections[0].lastRenewedAt, iso());
  assert.equal(state.connections[0].expiresAt, second.connections[0].expiresAt);
});

test('source replacement hides old confirmation immediately and ignores an older source response', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; const gate = deferred<Response>(); let oldReceipt!: RenewalReceipt;
  const first = service({ fetch: async (url, init) => { oldReceipt = receipt(inspect(url, init)); return gate.promise; } }).tick();
  await until(() => calls.length === 1); settings.DAYBOOK_SOURCE_URL = 'https://replacement.example.test';
  const pending = await service().status(); assert.equal(pending.connections[0].state, 'pending'); assert.equal(pending.connections[0].lastRenewedAt, null);
  now += 1_000; const replacement = await service().tick(); assert.equal(replacement.connections[0].state, 'connected');
  assert.equal(calls[1].url, 'https://replacement.example.test/api/desktop/connection/renew'); assert.notEqual(calls[0].requestId, calls[1].requestId);
  gate.resolve(Response.json(oldReceipt)); await first;
  assert.equal((await service().status()).connections[0].lastRenewedAt, replacement.connections[0].lastRenewedAt);
});

test('a late error cannot replace the state of a new token at the same path', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; const gate = deferred<Response>();
  const first = service({ fetch: async (url, init) => { inspect(url, init); return gate.promise; } }).tick();
  await until(() => calls.length === 1); tokens[settings.DAYBOOK_SOURCE_TOKEN_FILE!] = `ashd_${'z'.repeat(43)}`;
  await service().tick(); gate.resolve(new Response(null, { status: 401 })); await first;
  assert.equal((await service().status()).connections[0].state, 'connected');
});

test('a confirmed reader renewal resumes snapshot refresh only if it was paused', async () => {
  let paused = false; let refreshes = 0;
  const engine = service({ sourceStatus: async () => ({ automatic: { paused } }), refresh: async () => { refreshes++; paused = false; } });
  await engine.tick(); assert.equal(refreshes, 0);
  paused = true; now += DAYBOOK_CONNECTION_CHECK_MS; await engine.tick(); assert.equal(refreshes, 1);
  await engine.tick(); assert.equal(refreshes, 1);
  paused = true; now += DAYBOOK_CONNECTION_CHECK_MS;
  const brokenRefresh = service({ sourceStatus: async () => ({ automatic: { paused } }), refresh: async () => { throw new Error('Private snapshot error'); } });
  assert.ok((await brokenRefresh.tick()).connections.every(value => value.state === 'connected'));
});

test('a late snapshot pause recovers once per confirmed receipt and cannot loop after restart', async () => {
  let paused = false; let refreshing = false; let refreshes = 0;
  const overrides: Dependencies = { sourceStatus: async () => ({ automatic: { paused }, refreshing }),
    refresh: async () => { refreshes++; /* A denied source stays paused. */ } };
  await service(overrides).tick(); assert.equal(refreshes, 0); assert.equal(calls.length, 2);
  paused = true; refreshing = true; await service(overrides).tick(); assert.equal(refreshes, 0);
  refreshing = false; now += 30_000; await Promise.all([service(overrides).tick(), service(overrides).tick()]);
  assert.equal(refreshes, 1); assert.equal(calls.length, 2);
  closeDatabase(); now += 30_000; await service(overrides).tick(); assert.equal(refreshes, 1);
  now = baseline + DAYBOOK_CONNECTION_CHECK_MS; await service(overrides).tick(); assert.equal(refreshes, 2);
});

test('denied renewal cannot revive a paused source even when an older confirmation exists', async () => {
  let refreshes = 0; await service().tick(); now += DAYBOOK_CONNECTION_CHECK_MS;
  const state = await service({ sourceStatus: async () => ({ automatic: { paused: true } }), refresh: async () => { refreshes++; },
    fetch: async (url, init) => { inspect(url, init); return new Response(null, { status: 401 }); } }).tick();
  assert.ok(state.connections.every(value => value.state === 'needs_attention')); assert.equal(refreshes, 0);
});

test('a reader request timeout finishes and records retry while writer renewal succeeds', async () => {
  const engine = service({ timeoutMs: 15, fetch: async (url, init) => {
    const call = inspect(url, init); return call.kind === 'reader' ? new Promise<Response>(() => {}) : Response.json(receipt(call));
  } });
  const state = await engine.tick(); assert.equal(state.connections[0].state, 'retrying'); assert.equal(state.connections[1].state, 'connected');
});

test('a stalled response body is also bounded by the request deadline', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; let cancelled = false;
  const engine = service({ timeoutMs: 15, fetch: async (url, init) => {
    inspect(url, init); return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json' } });
  } });
  assert.equal((await engine.tick()).connections[0].state, 'retrying'); assert.equal(cancelled, true);
});

test('wrong request, scope, extra fields, invalid dates and implausible expiry never become connected', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0';
  const alterations: ((value: RenewalReceipt) => unknown)[] = [
    value => ({ ...value, requestId: randomUUID() }), value => ({ ...value, scope: 'projects_tasks:write' }),
    value => ({ ...value, token: readerToken }), value => ({ ...value, renewedAt: 'yesterday' }),
    value => ({ ...value, renewedAt: iso(now + 10 * 60_000), expiresAt: iso(now + CONNECTION_RENEWAL_LIFETIME_MS + 10 * 60_000) }),
    value => ({ ...value, renewedAt: iso(now - 10 * 60_000) }), value => ({ ...value, expiresAt: iso(now - 1) }),
    value => ({ ...value, expiresAt: iso(now + CONNECTION_RENEWAL_LIFETIME_MS - 1) }),
  ];
  for (const alter of alterations) {
    await (await db()).execute('DELETE FROM daybook_connection_renewal');
    const state = await service({ fetch: async (url, init) => Response.json(alter(receipt(inspect(url, init)))) }).tick();
    assert.equal(state.connections[0].state, 'retrying'); assert.equal(state.connections[0].expiresAt, null);
    assert.doesNotMatch(JSON.stringify(state), /ashd_|token|yesterday/);
  }
});

test('known device identity cannot silently change on a later renewal', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; await service().tick(); const oldExpiry = (await service().status()).connections[0].expiresAt;
  now += DAYBOOK_CONNECTION_CHECK_MS;
  const state = await service({ fetch: async (url, init) => Response.json(receipt(inspect(url, init), { deviceId: randomUUID() })) }).tick();
  assert.equal(state.connections[0].state, 'retrying'); assert.equal(state.connections[0].expiresAt, oldExpiry);
});

test('server-confirmed preexisting expiry beyond thirty days is preserved rather than guessed locally', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0';
  const expiry = iso(now + 2 * CONNECTION_RENEWAL_LIFETIME_MS);
  const state = await service({ fetch: async (url, init) => Response.json(receipt(inspect(url, init), { expiresAt: expiry })) }).tick();
  assert.equal(state.connections[0].state, 'connected'); assert.equal(state.connections[0].expiresAt, expiry);
});

test('temporarily unreadable credential preserves a lost-response request and existing grant metadata', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; const filename = settings.DAYBOOK_SOURCE_TOKEN_FILE!;
  await service().tick(); now += DAYBOOK_CONNECTION_CHECK_MS;
  let committed!: RenewalReceipt;
  await service({ fetch: async (url, init) => { committed = receipt(inspect(url, init)); throw new Error('lost'); } }).tick();
  const saved = (await rows())[0]; delete tokens[filename]; now += 60_000;
  const unreadable = await service().tick(); assert.equal(unreadable.connections[0].state, 'needs_attention');
  assert.equal((await rows())[0].request_id, saved.request_id); assert.equal((await rows())[0].device_id, saved.device_id);
  tokens[filename] = readerToken;
  const recovered = await service({ fetch: async (url, init) => {
    const call = inspect(url, init); assert.equal(call.requestId, saved.request_id); return Response.json(committed);
  } }).tick();
  assert.equal(recovered.connections[0].state, 'connected');
});

test('temporary file failure cannot reset a previously denied grant into automatic retry', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; const filename = settings.DAYBOOK_SOURCE_TOKEN_FILE!;
  await service({ fetch: async (url, init) => { inspect(url, init); return new Response(null, { status: 401 }); } }).tick();
  delete tokens[filename]; await service().tick(); tokens[filename] = readerToken;
  const state = await service().tick(); assert.equal(state.connections[0].state, 'needs_attention'); assert.equal(calls.length, 1);
});

test('early HTTP and header rejections cancel unread streaming bodies', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0';
  const invalid: ResponseInit[] = [{ status: 401 }, { status: 503 }, { status: 200, headers: { 'content-type': 'text/html' } },
    { status: 200, headers: { 'content-type': 'application/json', 'content-length': '32769' } }];
  for (const options of invalid) {
    await (await db()).execute('DELETE FROM daybook_connection_renewal'); let cancelled = false;
    await service({ fetch: async (url, init) => { inspect(url, init); return new Response(new ReadableStream({ cancel() { cancelled = true; } }), options); } }).tick();
    assert.equal(cancelled, true);
  }
});

test('JSON type, declared size and streamed size are all checked without returning raw server text', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0';
  const badResponses = [
    () => new Response('private HTML detail', { headers: { 'content-type': 'text/html' } }),
    () => new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': '32769' } }),
    () => new Response('x'.repeat(32769), { headers: { 'content-type': 'application/json' } }),
    () => new Response('not JSON', { headers: { 'content-type': 'application/json' } }),
  ];
  for (const value of badResponses) {
    await (await db()).execute('DELETE FROM daybook_connection_renewal');
    const state = await service({ fetch: async (url, init) => { inspect(url, init); return value(); } }).tick();
    assert.equal(state.connections[0].state, 'retrying'); assert.doesNotMatch(JSON.stringify(state), /private HTML|not JSON/);
  }
});

test('unreadable or invalid credentials are safely reported and repair at the same path recovers', async () => {
  settings.ASH_DAYBOOK_ACTIONS = '0'; const filename = settings.DAYBOOK_SOURCE_TOKEN_FILE!;
  delete tokens[filename]; let state = await service().tick();
  assert.equal(state.connections[0].state, 'needs_attention'); assert.equal(calls.length, 0);
  tokens[filename] = writerToken; state = await service().tick(); assert.equal(state.connections[0].state, 'needs_attention'); assert.equal(calls.length, 0);
  tokens[filename] = readerToken; state = await service().tick(); assert.equal(state.connections[0].state, 'connected');
  assert.doesNotMatch(JSON.stringify(state), /readerToken|ashd_|ashw_|Private filename/);
});

test('real private files are read without rewriting credentials or their provisioning metadata', async () => {
  const readerPath = settings.DAYBOOK_SOURCE_TOKEN_FILE!; const writerPath = settings.DAYBOOK_ACTION_TOKEN_FILE!;
  await writeFile(readerPath, `${readerToken}\n`, { mode: 0o600 }); await writeFile(writerPath, writerToken, { mode: 0o600 });
  const metadataPath = join(directory, 'reader.private.json'); const metadata = '{"historical":"provisioning-only"}\n';
  await writeFile(metadataPath, metadata, { mode: 0o600 });
  assert.ok((await service({ readToken: undefined }).tick()).connections.every(value => value.state === 'connected'));
  assert.equal(await readFile(readerPath, 'utf8'), `${readerToken}\n`); assert.equal(await readFile(writerPath, 'utf8'), writerToken);
  assert.equal(await readFile(metadataPath, 'utf8'), metadata);
  await writeFile(readerPath, 'x'.repeat(4097));
  assert.equal((await service({ readToken: undefined }).tick()).connections[0].state, 'needs_attention');
  await writeFile(readerPath, readerToken);
  if (process.platform !== 'win32') {
    await chmod(readerPath, 0o644);
    assert.equal((await service({ readToken: undefined }).tick()).connections[0].state, 'needs_attention');
    await chmod(readerPath, 0o600);
  }
});
