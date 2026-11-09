import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { closeDatabase, createItem, db, execute, updateSettings } from '../src/lib/store';
import { issueDesktopDevice, MAX_DESKTOP_DEVICES, requireDesktopReader, revokeDesktopDevice } from '../src/lib/daybook-desktop';
import { issueActionDevice, requireActionDevice, revokeActionDevice } from '../src/lib/daybook-actions';
import { ensureGoogleTables } from '../src/lib/google';
import { ensureRenewalTables, renewDaybookConnection, requireRenewalGrant } from '../src/lib/daybook-renewal';
import { CONNECTION_RENEWAL_LIFETIME_MS, renewalReceiptSchema, renewalRequestSchema } from '../src/lib/daybook-renewal-schema';
import { POST } from '../src/app/api/desktop/connection/renew/route';

const origin = 'http://localhost:3047';
const path = '/api/desktop/connection/renew';
const clock = Date.parse('2026-10-22T02:00:00.000Z');
const day = 24 * 60 * 60_000;
const oldEnv = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL'] as const;
let directory: string;
let cookie: string;

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'daybook-renewal-test-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  process.env.SESSION_SECRET = 'renewal-test-only-session-secret-at-least32';
  process.env.SETUP_TOKEN = 'renewal-test-only-setup-token';
  process.env.APP_URL = origin;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN, 'renewal-test-password'));
  await ensureRenewalTables(); await ensureGoogleTables();
});
beforeEach(async () => {
  await (await db()).batch(['desktop_connection_renewals', 'desktop_action_receipts', 'desktop_action_devices', 'desktop_devices',
    'items', 'settings', 'ash_turns', 'ash_conversations', 'google_accounts', 'google_auto_accounts', 'google_gmail_imports', 'google_events']
    .map(table => `DELETE FROM ${table}`), 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function request(token?: string, body: unknown = { requestId: randomUUID() }, headers: Record<string, string> = {}, suffix = '') {
  return new Request(`${origin}${path}${suffix}`, { method: 'POST', headers: {
    'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers,
  }, body: JSON.stringify(body) });
}
async function connection(kind: 'reader' | 'writer', now = clock) {
  const issued = await (kind === 'reader' ? issueDesktopDevice : issueActionDevice)('owner', `Synthetic ${kind}`, now);
  return { ...issued, grant: await requireRenewalGrant(request(issued.token), now) };
}
const input = () => ({ requestId: randomUUID() });
const table = (kind: 'reader' | 'writer') => kind === 'reader' ? 'desktop_devices' : 'desktop_action_devices';
const rows = async (name: string) => (await execute(`SELECT * FROM ${name} ORDER BY rowid`)).rows;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('renewal contracts reject additional authority, malformed identifiers, and receipt secrets', () => {
  assert.equal(CONNECTION_RENEWAL_LIFETIME_MS, 30 * day);
  for (const value of [{}, { requestId: 'bad' }, { ...input(), scope: 'everything' }, { ...input(), deviceId: randomUUID() },
    { ...input(), expiresAt: '2100-01-01T00:00:00Z' }]) assert.equal(renewalRequestSchema.safeParse(value).success, false);
  const receipt = { ...input(), deviceId: randomUUID(), scope: 'snapshot:read', expiresAt: new Date(clock + 30 * day).toISOString(), renewedAt: new Date(clock).toISOString() };
  assert.equal(renewalReceiptSchema.safeParse(receipt).success, true);
  for (const value of [{ ...receipt, token: 'synthetic' }, { ...receipt, tokenHash: 'synthetic' }, { ...receipt, label: 'synthetic' },
    { ...receipt, scope: 'everything' }, { ...receipt, renewedAt: 'tomorrow' }]) assert.equal(renewalReceiptSchema.safeParse(value).success, false);
});

test('the route requires a private bearer request to the exact renewal endpoint', async () => {
  const issued = await connection('reader', Date.now());
  for (const rejected of [request(), request('ashx_' + 'a'.repeat(43)), request('ashd_bad'), request(undefined, input(), { cookie }),
    request(undefined, input(), { authorization: `Basic ${issued.token}` })]) assert.equal((await POST(rejected)).status, 401);
  for (const rejected of [request(issued.token, input(), { origin }), request(issued.token, input(), { origin: '' }),
    request(issued.token, input(), { 'sec-fetch-site': 'none' }), request(issued.token, input(), {}, '?token=ignored')]) {
    assert.equal((await POST(rejected)).status, 403);
  }
  for (const badPath of ['/api/desktop/snapshot', '/api/desktop/actions', '/api/desktop/connection/renew/']) {
    await assert.rejects(requireRenewalGrant(new Request(origin + badPath, { method: 'POST', headers: { authorization: `Bearer ${issued.token}` } })), { status: 403 });
  }
  await assert.rejects(requireRenewalGrant(new Request(origin + path, { headers: { authorization: `Bearer ${issued.token}` } })), { status: 403 });
  assert.equal((await POST(request(issued.token, { ...input(), scope: 'everything' }))).status, 400);
  const response = await POST(request(issued.token));
  assert.equal(response.status, 200); assert.match(response.headers.get('cache-control') || '', /no-store/);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const receipt = await response.json();
  assert.deepEqual(Object.keys(receipt).sort(), ['deviceId', 'expiresAt', 'renewedAt', 'requestId', 'scope']);
  assert.equal(renewalReceiptSchema.safeParse(receipt).success, true);
  assert.equal(JSON.stringify(receipt).includes(issued.token), false);
  assert.equal(JSON.stringify(receipt).includes(issued.grant.tokenHash), false);
});

test('reader and writer renewal extend only their existing grant without changing its token or authority', async () => {
  for (const kind of ['reader', 'writer'] as const) {
    const current = await connection(kind);
    const unrelated = await connection(kind === 'reader' ? 'writer' : 'reader');
    const previous = (await rows(table(kind))).find(row => row.id === current.device.id)!;
    const untouched = digest(await rows(table(unrelated.grant.kind)));
    const result = await renewDaybookConnection(current.grant, input(), clock + 20 * day);
    const after = (await rows(table(kind))).find(row => row.id === current.device.id)!;
    assert.deepEqual(after, { ...previous, expires_at: new Date(clock + 50 * day).toISOString() });
    assert.equal(result.deviceId, current.device.id); assert.equal(result.scope, current.device.scope);
    assert.equal(result.expiresAt, after.expires_at); assert.equal(result.renewedAt, new Date(clock + 20 * day).toISOString());
    assert.equal(digest(await rows(table(unrelated.grant.kind))), untouched);
    if (kind === 'reader') {
      assert.equal(await requireDesktopReader(new Request(origin + '/api/desktop/snapshot', { headers: { authorization: `Bearer ${current.token}` } }), clock + 40 * day), 'owner');
      await assert.rejects(requireActionDevice(new Request(origin + '/api/desktop/actions', { method: 'POST', headers: { authorization: `Bearer ${current.token}` } }), clock + 40 * day), { status: 401 });
    } else {
      assert.equal((await requireActionDevice(new Request(origin + '/api/desktop/actions', { method: 'POST', headers: { authorization: `Bearer ${current.token}` } }), clock + 40 * day)).deviceId, current.device.id);
      await assert.rejects(requireDesktopReader(new Request(origin + '/api/desktop/snapshot', { headers: { authorization: `Bearer ${current.token}` } }), clock + 40 * day), { status: 401 });
    }
  }
});

test('lost-response replay returns the immutable receipt without extending expiry a second time', async () => {
  const current = await connection('reader'); const requestId = input();
  const first = await renewDaybookConnection(current.grant, requestId, clock + 20 * day);
  assert.deepEqual(await renewDaybookConnection(current.grant, requestId, clock + 25 * day), first);
  assert.equal((await rows('desktop_devices'))[0].expires_at, first.expiresAt);
  assert.equal((await rows('desktop_connection_renewals')).length, 1);
  const later = await renewDaybookConnection(current.grant, input(), clock + 26 * day);
  assert.notEqual(later.expiresAt, first.expiresAt);
  assert.deepEqual(await renewDaybookConnection(current.grant, requestId, clock + 27 * day), first);
  assert.equal((await rows('desktop_devices'))[0].expires_at, later.expiresAt);
});

test('simultaneous duplicates serialize to one renewal and one durable receipt', async () => {
  const current = await connection('writer'); const requestId = input();
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => renewDaybookConnection(current.grant, requestId, clock + (20 + index) * day)));
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.equal((await rows('desktop_connection_renewals')).length, 1);
  assert.equal((await rows('desktop_action_devices'))[0].expires_at, results[0].expiresAt);
});

test('receipt identity is isolated by owner, grant kind and device even when request IDs match', async () => {
  const reader = await connection('reader'); const otherReader = await connection('reader'); const writer = await connection('writer');
  // Device UUIDs are namespaced by grant kind, so even matching IDs must not share receipts.
  await execute('UPDATE desktop_action_devices SET id=? WHERE id=?', [reader.device.id, writer.device.id]);
  const writerGrant = await requireRenewalGrant(request(writer.token), clock);
  const requestId = input();
  const results = await Promise.all([reader.grant, otherReader.grant, writerGrant].map(grant => renewDaybookConnection(grant, requestId, clock + 20 * day)));
  assert.equal(results[0].scope, 'snapshot:read'); assert.equal(results[2].scope, 'projects_tasks:write');
  assert.notEqual(results[0].deviceId, results[1].deviceId); assert.equal(results[0].deviceId, results[2].deviceId);
  assert.equal((await rows('desktop_connection_renewals')).length, 3);
  await assert.rejects(renewDaybookConnection({ ...reader.grant, ownerId: 'other' } as unknown as typeof reader.grant, requestId, clock + 20 * day), { status: 401 });
});

test('renewal never shortens a longer expiry or consumes another active device slot', async () => {
  const current = await connection('reader');
  for (let index = 1; index < MAX_DESKTOP_DEVICES; index++) await issueDesktopDevice('owner', `Other ${index}`, clock);
  await assert.rejects(issueDesktopDevice('owner', 'No spare slot', clock), { status: 409 });
  const future = new Date(clock + 90 * day).toISOString();
  await execute('UPDATE desktop_devices SET expires_at=? WHERE id=?', [future, current.device.id]);
  const result = await renewDaybookConnection(current.grant, input(), clock + 20 * day);
  assert.equal(result.expiresAt, future); assert.equal((await rows('desktop_devices')).length, MAX_DESKTOP_DEVICES);
});

test('expired grants cannot renew or replay, including at the exact expiry boundary', async () => {
  for (const kind of ['reader', 'writer'] as const) {
    const current = await connection(kind); const requestId = input();
    await renewDaybookConnection(current.grant, requestId, clock);
    await assert.rejects(requireRenewalGrant(request(current.token), clock + 30 * day), { status: 401 });
    await assert.rejects(renewDaybookConnection(current.grant, requestId, clock + 30 * day), { status: 401 });
    await assert.rejects(renewDaybookConnection(current.grant, input(), clock + 31 * day), { status: 401 });
    assert.equal((await rows(table(kind)))[0].expires_at, current.device.expiresAt);
  }
});

test('revocation after authentication stays revoked and blocks new renewal and saved receipt replay', async () => {
  for (const kind of ['reader', 'writer'] as const) {
    const current = await connection(kind); const requestId = input();
    await renewDaybookConnection(current.grant, requestId, clock + 20 * day);
    await (kind === 'reader' ? revokeDesktopDevice : revokeActionDevice)('owner', current.device.id, clock + 21 * day);
    const baseline = digest(await rows(table(kind)));
    await assert.rejects(requireRenewalGrant(request(current.token), clock + 22 * day), { status: 401 });
    await assert.rejects(renewDaybookConnection(current.grant, requestId, clock + 22 * day), { status: 401 });
    await assert.rejects(renewDaybookConnection(current.grant, input(), clock + 22 * day), { status: 401 });
    assert.equal(digest(await rows(table(kind))), baseline);
  }
});

test('a missing owner or changed token binding cannot renew an authenticated grant', async () => {
  const current = await connection('writer');
  const owner = (await rows('owners'))[0];
  await execute("DELETE FROM owners WHERE id='owner'");
  try {
    await assert.rejects(requireRenewalGrant(request(current.token), clock), { status: 401 });
    await assert.rejects(renewDaybookConnection(current.grant, input(), clock), { status: 401 });
  } finally { await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)', [owner.id, owner.password_hash, owner.session_version, owner.created_at]); }
  await execute('UPDATE desktop_action_devices SET token_hash=? WHERE id=?', ['b'.repeat(64), current.device.id]);
  await assert.rejects(renewDaybookConnection(current.grant, input(), clock), { status: 401 });
  await assert.rejects(requireRenewalGrant(request(current.token.replace('ashw_', 'ashd_')), clock), { status: 401 });
  assert.equal((await rows('desktop_connection_renewals')).length, 0);
});

test('receipt storage failure rolls back the expiry update and retry can safely complete', async () => {
  const current = await connection('reader'); const requestId = input();
  const baseline = digest(await rows('desktop_devices'));
  await execute("CREATE TRIGGER test_reject_renewal BEFORE INSERT ON desktop_connection_renewals BEGIN SELECT RAISE(FAIL,'synthetic receipt failure'); END");
  try { await assert.rejects(renewDaybookConnection(current.grant, requestId, clock + 20 * day), { status: 503 }); }
  finally { await execute('DROP TRIGGER test_reject_renewal'); }
  assert.equal(digest(await rows('desktop_devices')), baseline); assert.equal((await rows('desktop_connection_renewals')).length, 0);
  assert.equal((await renewDaybookConnection(current.grant, requestId, clock + 21 * day)).expiresAt, new Date(clock + 51 * day).toISOString());
});

test('the grant is rechecked before commit and an invalidated grant cannot leave a receipt or extension', async () => {
  const current = await connection('writer');
  const baseline = digest(await rows('desktop_action_devices'));
  // Inject invalidation between the guarded UPDATE and commit, inside the same transaction.
  await execute(`CREATE TRIGGER test_invalidate_renewal AFTER UPDATE OF expires_at ON desktop_action_devices
    BEGIN UPDATE desktop_action_devices SET revoked_at='2026-10-23T00:00:00.000Z' WHERE id=NEW.id; END`);
  try { await assert.rejects(renewDaybookConnection(current.grant, input(), clock + 20 * day), { status: 401 }); }
  finally { await execute('DROP TRIGGER test_invalidate_renewal'); }
  assert.equal(digest(await rows('desktop_action_devices')), baseline); assert.equal((await rows('desktop_connection_renewals')).length, 0);
});

test('corrupt or mismatched durable receipts fail closed without another extension', async () => {
  const current = await connection('reader'); const requestId = input();
  const first = await renewDaybookConnection(current.grant, requestId, clock + 20 * day);
  for (const payload of ['invalid-json', JSON.stringify({ ...first, scope: 'projects_tasks:write' }), JSON.stringify({ ...first, deviceId: randomUUID() })]) {
    await execute('UPDATE desktop_connection_renewals SET receipt_payload=?', [payload]);
    await assert.rejects(renewDaybookConnection(current.grant, requestId, clock + 25 * day), { status: 503 });
    assert.equal((await rows('desktop_devices'))[0].expires_at, first.expiresAt);
  }
});

test('renewal preserves personal records, providers, schedules, saved chat and unrelated reader/writer grants', async () => {
  const reader = await connection('reader'); const writer = await connection('writer');
  const extraReader = await connection('reader'); const extraWriter = await connection('writer');
  const note = await createItem({ kind: 'note', title: 'Imported excerpt', source: 'gmail', rawText: 'Synthetic mail only' });
  await createItem({ kind: 'project', title: 'Saved project' }); await createItem({ kind: 'task', title: 'Saved task' });
  await createItem({ kind: 'appointment', title: 'Saved appointment', scheduledAt: '2026-10-24T16:00:00Z' });
  await updateSettings({ timezone: 'America/Chicago' });
  const stamp = new Date(clock).toISOString();
  await (await db()).batch([
    { sql: 'INSERT INTO google_accounts(id,owner_id,subject,email,credentials,calendar_enabled,gmail_enabled,calendar_synced_at,gmail_synced_at) VALUES(?,?,?,?,?,?,?,?,?)', args: ['fixture-account', 'owner', 'fixture-subject', 'fixture@example.test', 'synthetic-credentials-never-decrypted', 1, 1, stamp, stamp] },
    { sql: 'INSERT INTO google_auto_accounts(account_id,next_due_at,last_attempt_at,failure_count) VALUES(?,?,?,?)', args: ['fixture-account', clock + day, clock, 0] },
    { sql: 'INSERT INTO google_gmail_imports(import_key,item_id,imported_at) VALUES(?,?,?)', args: ['fixture-import', note.id, stamp] },
    { sql: 'INSERT INTO google_events(account_id,event_id,payload) VALUES(?,?,?)', args: ['fixture-account', 'fixture-event', '{"title":"Synthetic provider event"}'] },
    { sql: 'INSERT INTO ash_conversations(owner_id,project_id,thread_id,updated_at) VALUES(?,?,?,?)', args: ['owner', 'fixture-project', 'fixture-thread', stamp] },
    { sql: 'INSERT INTO ash_turns(request_id,owner_id,project_id,user_text,assistant_text,status,context_snapshot,context_generated_at,lease_token,lease_expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', args: [randomUUID(), 'owner', 'fixture-project', 'Synthetic saved question', 'Synthetic saved answer', 'completed', '{}', stamp, 'fixture-lease', stamp, stamp, stamp] },
    { sql: 'INSERT INTO desktop_action_receipts(owner_id,request_id,device_id,request_hash,source_text,before_payload,receipt_payload,saved_at) VALUES(?,?,?,?,?,?,?,?)', args: ['owner', randomUUID(), writer.device.id, 'synthetic-hash', 'Synthetic source', '[]', '{}', stamp] },
  ], 'write');
  const preserved = async () => ({
    tables: await Promise.all(['items', 'settings', 'google_accounts', 'google_auto_accounts', 'google_auto_control', 'google_gmail_imports', 'google_events', 'ash_turns', 'ash_conversations', 'desktop_action_receipts'].map(rows)),
    reader: (await rows('desktop_devices')).find(row => row.id === extraReader.device.id),
    writer: (await rows('desktop_action_devices')).find(row => row.id === extraWriter.device.id),
  });
  const baseline = digest(await preserved());
  await renewDaybookConnection(reader.grant, input(), clock + 20 * day);
  await renewDaybookConnection(writer.grant, input(), clock + 20 * day);
  assert.equal(digest(await preserved()), baseline);
});
