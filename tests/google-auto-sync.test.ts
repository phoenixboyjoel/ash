import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { signSession } from '../src/lib/auth';
import { closeDatabase, execute } from '../src/lib/store';
import { encryptGoogleSecret, ensureGoogleTables, getGoogleStatus, GOOGLE_SCOPES, readGoogleEvents, runGoogleAutoSync, syncGoogle } from '../src/lib/google';
import { GET as cron } from '../src/app/api/cron/google-sync/route';
import { POST as syncRoute } from '../src/app/api/google/sync/route';

const directory = mkdtempSync(join(tmpdir(), 'organizer-google-auto-test-'));
const previousEnv = { ...process.env };
const origin = 'https://organizer.example.test';
const minute = 60_000;
const base = new Date(Math.floor(Date.now() / (15 * minute)) * (15 * minute));
const at = (minutes: number) => new Date(base.getTime() + minutes * minute);
before(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: `file:${join(directory, 'auto.db').replaceAll('\\', '/')}`,
    APP_URL: origin, SESSION_SECRET: 'test-session-secret-that-is-long-enough',
    GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'test-client-secret',
    INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    GOOGLE_AUTO_SYNC_ENABLED: 'true', CRON_SECRET: randomBytes(32).toString('hex'),
  });
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,1,?)', ['owner', 'unused-test-hash', base.toISOString()]);
  await ensureGoogleTables();
});
beforeEach(async () => {
  process.env.GOOGLE_AUTO_SYNC_ENABLED = 'true';
  for (const table of ['google_accounts', 'google_events', 'google_sync_locks', 'google_auto_accounts', 'google_auto_runs', 'items']) await execute(`DELETE FROM ${table}`);
  await execute('UPDATE google_auto_control SET lease_token=NULL,lease_expires_at=0,last_attempt_at=NULL,last_success_at=NULL,last_error=NULL,last_scheduled_check_at=NULL');
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
function cronRequest(secret: string | undefined = process.env.CRON_SECRET) {
  return new Request(`${origin}/api/cron/google-sync`, { headers: secret ? { Authorization: `Bearer ${secret}` } : {} });
}
function ownerRequest(body?: unknown, requestOrigin = origin) {
  return new Request(`${origin}/api/google/sync`, { method: 'POST', headers: { Cookie: `organizer_session=${signSession('owner', 1)}`, Origin: requestOrigin, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
async function account(email = 'private-account@example.test', lastSyncedAt?: string) {
  const id = randomUUID();
  const credentials = encryptGoogleSecret({ accessToken: `access-${id}`, refreshToken: 'private-refresh-token', expiresAt: base.getTime() + 24 * 60 * minute, scopes: [GOOGLE_SCOPES.calendar] }, `account:owner:${id}`);
  await execute('INSERT INTO google_accounts(id,owner_id,subject,email,credentials,calendar_enabled,calendar_synced_at) VALUES(?,?,?,?,?,1,?)', [id, 'owner', id, email, credentials, lastSyncedAt || null]);
  return id;
}
const successfulFetch: typeof fetch = async () => json({ items: [{ id: 'private-event', summary: 'Private event content', start: { date: '2026-09-28' }, end: { date: '2026-09-29' } }] });

test('cron fails closed without a strong secret; missing and incorrect authorization cannot create a run', async () => {
  const secret = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  assert.equal((await cron(cronRequest('anything'))).status, 503);
  process.env.CRON_SECRET = 'too-short';
  assert.equal((await cron(cronRequest('too-short'))).status, 503);
  process.env.CRON_SECRET = secret;
  assert.equal((await cron(cronRequest(''))).status, 401);
  assert.equal((await cron(cronRequest('wrong'))).status, 401);
  assert.equal((await execute('SELECT COUNT(*) AS total FROM google_auto_runs')).rows[0].total, 0);
});

test('authorized disabled and no-account cron invocations are harmless and durably distinguishable from browser checks', async () => {
  process.env.GOOGLE_AUTO_SYNC_ENABLED = 'false';
  let response = await cron(cronRequest());
  assert.equal(response.status, 200); assert.equal((await response.json()).reason, 'disabled');
  let status = await getGoogleStatus();
  assert.equal(status.autoSync.enabled, false); assert.ok(status.autoSync.lastScheduledCheckAt); assert.equal(status.autoSync.lastAttemptAt, null);
  process.env.GOOGLE_AUTO_SYNC_ENABLED = 'true';
  response = await cron(cronRequest());
  assert.equal((await response.json()).reason, 'no_accounts');
  status = await getGoogleStatus();
  const scheduled = status.autoSync.lastScheduledCheckAt;
  await runGoogleAutoSync('owner', 'browser', { now: at(20) });
  assert.equal((await getGoogleStatus()).autoSync.lastScheduledCheckAt, scheduled);
  assert.deepEqual((await execute('SELECT trigger_source,outcome FROM google_auto_runs ORDER BY rowid')).rows.map(r => [r.trigger_source, r.outcome]), [['cron', 'disabled'], ['cron', 'no_accounts']]);
});

test('browser automatic requests require owner authentication and same origin; the manual empty-body request remains valid', async () => {
  assert.equal((await syncRoute(new Request(`${origin}/api/google/sync`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{"automatic":true}' }))).status, 401);
  assert.equal((await syncRoute(ownerRequest({ automatic: true }, 'https://evil.example'))).status, 403);
  assert.equal((await syncRoute(ownerRequest({ automatic: true, accountId: randomUUID() }))).status, 400);
  process.env.GOOGLE_AUTO_SYNC_ENABLED = 'false';
  assert.equal((await (await syncRoute(ownerRequest({ automatic: true }))).json()).reason, 'disabled');
  assert.equal((await syncRoute(ownerRequest())).status, 200);
});

test('success is persistent across repeated cron and device checks and exposes counts without calendar or account content', async () => {
  await account(); let calls = 0;
  const fetcher: typeof fetch = async (...args) => { calls++; return successfulFetch(...args); };
  const first = await runGoogleAutoSync('owner', 'cron', { now: base, fetcher });
  assert.deepEqual(first, { ran: true, reason: 'completed', attemptedAccounts: 1, syncedAccounts: 1, failedAccounts: 0, importedNotes: 0 });
  assert.equal((await runGoogleAutoSync('owner', 'browser', { now: at(1), fetcher })).reason, 'not_due');
  assert.equal((await runGoogleAutoSync('owner', 'cron', { now: at(14), fetcher })).reason, 'not_due');
  assert.equal(calls, 1);
  assert.equal((await runGoogleAutoSync('owner', 'cron', { now: at(15), fetcher })).syncedAccounts, 1);
  const serialized = JSON.stringify(first) + JSON.stringify((await execute('SELECT * FROM google_auto_runs')).rows);
  for (const secret of ['private-account', 'private-refresh-token', 'Private event content', 'access-']) assert.equal(serialized.includes(secret), false);
  const status = (await getGoogleStatus()).autoSync;
  assert.equal(status.lastSuccessAt, at(15).toISOString()); assert.equal(status.error, null);
});

test('concurrent cron and browser runs share one durable lease and perform only one provider read', async () => {
  await account(); let calls = 0; let entered!: () => void; let release!: () => void;
  const begun = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const fetcher: typeof fetch = async (...args) => { calls++; entered(); await waiting; return successfulFetch(...args); };
  const first = runGoogleAutoSync('owner', 'cron', { now: base, fetcher });
  await begun;
  const second = await runGoogleAutoSync('owner', 'browser', { now: base, fetcher });
  assert.equal(second.reason, 'busy'); assert.equal(calls, 1);
  release(); assert.equal((await first).syncedAccounts, 1);
  assert.equal((await runGoogleAutoSync('owner', 'browser', { now: base, fetcher })).reason, 'not_due');
});

test('failures preserve snapshots, back off durably, sanitize diagnostics, and can be retried manually', async () => {
  const id = await account();
  await syncGoogle('owner', id, { now: at(-20), fetcher: successfulFetch });
  const original = await readGoogleEvents();
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return json({ error: 'private-provider-failure-details' }, 500); };
  const failed = await runGoogleAutoSync('owner', 'cron', { now: base, fetcher });
  assert.equal(failed.failedAccounts, 1);
  assert.deepEqual((await readGoogleEvents()).events, original.events);
  assert.ok((await readGoogleEvents()).staleAccounts.includes(id));
  assert.equal((await runGoogleAutoSync('owner', 'browser', { now: at(15), fetcher })).reason, 'not_due');
  assert.equal(calls, 1);
  await runGoogleAutoSync('owner', 'cron', { now: at(30), fetcher });
  assert.equal(calls, 2);
  assert.equal(Number((await execute('SELECT next_due_at FROM google_auto_accounts WHERE account_id=?', [id])).rows[0].next_due_at), at(90).getTime());
  const manual = await syncGoogle('owner', id, { now: at(31), fetcher: successfulFetch });
  assert.equal(manual.syncedAccounts, 1); assert.equal(manual.errors.length, 0);
  assert.equal((await runGoogleAutoSync('owner', 'browser', { now: at(32), fetcher })).reason, 'not_due');
  assert.equal(Number((await execute('SELECT failure_count FROM google_auto_accounts WHERE account_id=?', [id])).rows[0].failure_count), 0);
  assert.equal(JSON.stringify(await getGoogleStatus()).includes('private-provider-failure-details'), false);
});

test('manual refresh is available while scheduling is disabled and postpones the next automatic provider request', async () => {
  const id = await account(); process.env.GOOGLE_AUTO_SYNC_ENABLED = 'false';
  let calls = 0; const previousFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => { calls++; return successfulFetch(...args); };
  try {
    const response = await syncRoute(ownerRequest({ accountId: id }));
    assert.equal(response.status, 200); assert.equal((await response.json()).syncedAccounts, 1);
    process.env.GOOGLE_AUTO_SYNC_ENABLED = 'true';
    assert.equal((await runGoogleAutoSync()).reason, 'not_due'); assert.equal(calls, 1);
  } finally { globalThis.fetch = previousFetch; }
});

test('oldest-attempt ordering gives every account a turn while bounding each run to two accounts', async () => {
  const ids = await Promise.all(Array.from({ length: 5 }, (_, i) => account(`person-${i}@example.test`)));
  const visited = new Set<string>();
  const fetcher: typeof fetch = async (input, init) => {
    visited.add(new Headers(init?.headers).get('authorization')!.replace('Bearer access-', ''));
    return successfulFetch(input, init);
  };
  for (const time of [0, 15, 30]) {
    const result = await runGoogleAutoSync('owner', 'cron', { now: at(time), fetcher });
    assert.ok(result.attemptedAccounts <= 2); assert.equal(result.failedAccounts, 0);
  }
  assert.deepEqual([...visited].sort(), ids.sort());
});

test('a recently refreshed existing account waits until due, and an abandoned expired scheduler lease recovers', async () => {
  await account(undefined, base.toISOString());
  await execute('UPDATE google_auto_control SET lease_token=?,lease_expires_at=?', ['abandoned', Date.now() - 1]);
  assert.equal((await runGoogleAutoSync('owner', 'cron', { now: at(14), fetcher: successfulFetch })).reason, 'not_due');
  assert.equal((await runGoogleAutoSync('owner', 'cron', { now: at(15), fetcher: successfulFetch })).syncedAccounts, 1);
});

test('a manual refresh in progress prevents automatic duplicate provider calls', async () => {
  const id = await account(); let calls = 0; let entered!: () => void; let release!: () => void;
  const begun = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const fetcher: typeof fetch = async (...args) => { calls++; entered(); await waiting; return successfulFetch(...args); };
  const manual = syncGoogle('owner', id, { now: base, fetcher });
  await begun;
  assert.equal((await runGoogleAutoSync('owner', 'cron', { now: base, fetcher })).reason, 'not_due');
  assert.equal(calls, 1); release(); await manual;
});

test('provider latency and scheduler jitter do not skip the next quarter-hour refresh', async () => {
  const id = await account();
  // The first trigger arrives two minutes into its quarter hour; the next arrives
  // one minute into the next quarter. It must not wait another fifteen minutes.
  await runGoogleAutoSync('owner', 'cron', { now: at(2), fetcher: successfulFetch });
  assert.equal(Number((await execute('SELECT next_due_at FROM google_auto_accounts WHERE account_id=?', [id])).rows[0].next_due_at), at(15).getTime());
  assert.equal((await runGoogleAutoSync('owner', 'cron', { now: at(16), fetcher: successfulFetch })).syncedAccounts, 1);
  // Exercise the non-injected clock path as well, to catch completion+15min regressions.
  await execute('UPDATE google_auto_accounts SET next_due_at=0 WHERE account_id=?', [id]);
  const started = Date.now();
  await runGoogleAutoSync('owner', 'cron', { fetcher: successfulFetch });
  const finished = Date.now();
  const nextDue = Number((await execute('SELECT next_due_at FROM google_auto_accounts WHERE account_id=?', [id])).rows[0].next_due_at);
  assert.ok(nextDue === (Math.floor(started / (15 * minute)) + 1) * (15 * minute) || nextDue === (Math.floor(finished / (15 * minute)) + 1) * (15 * minute));
});
