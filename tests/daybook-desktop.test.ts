import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, type Client, type Transaction, type TransactionMode, type InStatement } from '@libsql/client';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { closeDatabase, createItem, db, execute, updateSettings } from '../src/lib/store';
import { ensureGoogleTables } from '../src/lib/google';
import {
  DESKTOP_DEVICE_LIFETIME_MS, MAX_DAYBOOK_SNAPSHOT_BYTES, MAX_DAYBOOK_SNAPSHOT_ITEMS, MAX_DESKTOP_DEVICES,
  ensureDesktopTables, issueDesktopDevice, listDesktopDevices, readDesktopSnapshot, requireDesktopReader, revokeDesktopDevice,
} from '../src/lib/daybook-desktop';
import { GET as snapshotGET } from '../src/app/api/desktop/snapshot/route';
import { GET as deviceGET, POST as devicePOST, DELETE as deviceDELETE } from '../src/app/api/desktop/devices/route';
import { GET as itemsGET, POST as itemsPOST } from '../src/app/api/items/route';

const origin = 'http://localhost:3047';
const now = Date.parse('2026-10-22T02:00:00.000Z');
const oldEnv = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL'] as const;
let directory: string;
let cookie: string;
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'daybook-desktop-test-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  process.env.SESSION_SECRET = 'desktop-test-only-session-secret-at-least32';
  process.env.SETUP_TOKEN = 'desktop-test-only-setup-token';
  process.env.APP_URL = origin;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN, 'desktop-test-password'));
  await ensureDesktopTables(); await ensureGoogleTables();
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM desktop_devices', 'DELETE FROM items', 'DELETE FROM settings',
    'DELETE FROM google_accounts', 'DELETE FROM google_events', 'DELETE FROM google_auto_control'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const request = (path: string, options: { token?: string; owner?: boolean; method?: string; body?: unknown; origin?: string } = {}) => new Request(`${origin}${path}`, {
  method: options.method || 'GET', headers: {
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...(options.owner ? { cookie } : {}),
    ...(options.body === undefined ? {} : { 'content-type': 'application/json', origin: options.origin || origin }),
  }, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
});
const snapshotRequest = (token?: string) => request('/api/desktop/snapshot', { token });
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

test('device management requires the existing owner session and same-origin writes', async () => {
  assert.equal((await deviceGET(request('/api/desktop/devices'))).status, 401);
  assert.equal((await devicePOST(request('/api/desktop/devices', { method: 'POST', body: { label: 'ASH PC' } }))).status, 401);
  assert.equal((await devicePOST(request('/api/desktop/devices', { owner: true, method: 'POST', body: { label: 'ASH PC' }, origin: 'https://elsewhere.test' }))).status, 403);
  assert.equal((await devicePOST(request('/api/desktop/devices', { owner: true, method: 'POST', body: { label: 'ASH PC', scope: 'write' } }))).status, 400);
  const response = await devicePOST(request('/api/desktop/devices', { owner: true, method: 'POST', body: { label: ' ASH PC ' } }));
  assert.equal(response.status, 201); assert.match(response.headers.get('cache-control') || '', /no-store/);
  const issued = await response.json();
  assert.match(issued.token, /^ashd_[A-Za-z0-9_-]{43}$/); assert.equal(issued.device.label, 'ASH PC');
  assert.equal(issued.device.scope, 'snapshot:read');
  const devicesResponse = await deviceGET(request('/api/desktop/devices', { owner: true }));
  const devices = await devicesResponse.json();
  assert.deepEqual(devices.devices, [issued.device]);
  assert.equal(JSON.stringify(devices).includes(issued.token), false);
  assert.equal(JSON.stringify(devices).includes('token_hash'), false);
  const stored = (await execute('SELECT * FROM desktop_devices')).rows[0];
  assert.equal(stored.token_hash, hash(issued.token)); assert.notEqual(stored.token_hash, issued.token);
  assert.equal((await deviceDELETE(request('/api/desktop/devices', { method: 'DELETE', token: issued.token, body: { id: issued.device.id } }))).status, 401);
});

test('read credentials are scoped to snapshots and cannot authenticate normal record or device mutations', async () => {
  const { token } = await issueDesktopDevice('owner', 'ASH PC');
  assert.equal(await requireDesktopReader(snapshotRequest(token)), 'owner');
  assert.equal((await snapshotGET(snapshotRequest())).status, 401);
  assert.equal((await snapshotGET(request('/api/desktop/snapshot', { owner: true }))).status, 401);
  assert.equal((await snapshotGET(snapshotRequest(token + 'tampered'))).status, 401);
  assert.equal((await snapshotGET(snapshotRequest(`ashd_${'a'.repeat(43)}`))).status, 401);
  assert.equal((await itemsGET(request('/api/items', { token }))).status, 401);
  assert.equal((await itemsPOST(request('/api/items', { token, method: 'POST', body: { kind: 'task', title: 'Must not exist' } }))).status, 401);
  assert.equal((await deviceGET(request('/api/desktop/devices', { token }))).status, 401);
  await assert.rejects(requireDesktopReader(request('/api/items', { token })), /only read/);
  await assert.rejects(requireDesktopReader(request('/api/desktop/snapshot', { token, method: 'POST' })), /only read/);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM items')).rows[0].count, 0);
});

test('a cold authenticated snapshot succeeds with provider writes blocked, while normal writes still fail', async t => {
  const item = await createItem({ kind: 'project', title: 'Saved source record' });
  const { token } = await issueDesktopDevice('owner', 'ASH PC');
  const prototype = Object.getPrototypeOf(await db()) as Client;
  const readTransaction = await (await db()).transaction('read');
  const txPrototype = Object.getPrototypeOf(readTransaction) as Transaction;
  await readTransaction.rollback(); readTransaction.close();
  closeDatabase();
  const execute = prototype.execute;
  const batch = prototype.batch;
  const transaction = prototype.transaction;
  const txExecute = txPrototype.execute;
  let blocked = 0;
  const block = () => { blocked++; throw new Error('Synthetic provider write BLOCKED'); };
  t.mock.method(prototype, 'execute', function (this: Client, statement: InStatement, ...args: unknown[]) {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    if (!/^SELECT\b/i.test(sql.trim())) return block();
    return Reflect.apply(execute, this, [statement, ...args]);
  });
  t.mock.method(prototype, 'batch', function (this: Client, statements: Parameters<Client['batch']>[0], mode?: Parameters<Client['batch']>[1]) {
    if (mode !== 'read') return block();
    return Reflect.apply(batch, this, [statements, mode]);
  });
  t.mock.method(prototype, 'transaction', function (this: Client, mode?: TransactionMode) {
    if (mode !== 'read') return block();
    return Reflect.apply(transaction, this, [mode]);
  });
  t.mock.method(txPrototype, 'execute', function (this: Transaction, statement: InStatement, ...args: unknown[]) {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    if (!/^SELECT\b/i.test(sql.trim())) return block();
    return Reflect.apply(txExecute, this, [statement, ...args]);
  });
  const response = await snapshotGET(snapshotRequest(token));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).items, [item]);
  assert.equal(blocked, 0, 'The snapshot must not attempt even idempotent DDL or a write transaction.');
  await assert.rejects(createItem({ kind: 'task', title: 'Must not be written' }), /Synthetic provider write BLOCKED/);
  assert.ok(blocked > 0, 'The existing mutation path must still respect the provider write block.');
  closeDatabase();
  t.mock.restoreAll();
});

test('snapshot reader fails closed on an existing database without the required grant schema', async () => {
  const original = process.env.DATABASE_URL!;
  const incomplete = `file:${join(directory, 'incomplete.db').replaceAll('\\', '/')}`;
  closeDatabase();
  process.env.DATABASE_URL = incomplete;
  try {
    await db(); // Initialize ordinary organizer tables, not the desktop grant table.
    closeDatabase();
    const response = await snapshotGET(snapshotRequest(`ashd_${'a'.repeat(43)}`));
    assert.equal(response.status, 503);
    const client = createClient({ url: incomplete });
    try {
      assert.equal((await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='desktop_devices'")).rows.length, 0);
    } finally { client.close(); }
    const missing = join(directory, 'must-not-create.db').replaceAll('\\', '/');
    process.env.DATABASE_URL = `file:${missing}`;
    assert.equal((await snapshotGET(snapshotRequest(`ashd_${'a'.repeat(43)}`))).status, 503);
    assert.equal(existsSync(missing), false);
  } finally { closeDatabase(); process.env.DATABASE_URL = original; }
});

test('percent-encoded local snapshot URLs open the existing decoded file', async () => {
  const original = process.env.DATABASE_URL!;
  const item = await createItem({ kind: 'project', title: 'Encoded URL fixture' });
  const { token } = await issueDesktopDevice('owner', 'ASH PC');
  closeDatabase();
  try {
    // libSQL decodes file URLs, so the raw encoded spelling does not exist.
    process.env.DATABASE_URL = original.replace(/test\.db$/, '%74est.db');
    assert.notEqual(process.env.DATABASE_URL, original);
    assert.equal(existsSync(process.env.DATABASE_URL.slice(5)), false);
    const response = await snapshotGET(snapshotRequest(token));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).items, [item]);
  } finally { closeDatabase(); process.env.DATABASE_URL = original; }
});

test('an encoded local snapshot URL cannot create a missing decoded target', async () => {
  const original = process.env.DATABASE_URL!;
  const { token } = await issueDesktopDevice('owner', 'ASH PC');
  closeDatabase();
  try {
    // A raw encoded lookalike cannot pass an existence check for a different,
    // absent decoded file and cause the SQLite driver to create the latter.
    const literal = join(directory, 'missing%20target.db').replaceAll('\\', '/');
    const decoded = join(directory, 'missing target.db').replaceAll('\\', '/');
    await writeFile(literal, 'not the configured decoded SQLite database');
    process.env.DATABASE_URL = `file:${literal}`;
    assert.equal((await snapshotGET(snapshotRequest(token))).status, 503);
    assert.equal(existsSync(decoded), false);
  } finally { closeDatabase(); process.env.DATABASE_URL = original; }
});

test('device expiration, revocation and owner removal all revoke future reads without exposing credentials', async () => {
  const issued = await issueDesktopDevice('owner', 'ASH PC', now);
  assert.equal(Date.parse(issued.device.expiresAt) - Date.parse(issued.device.createdAt), DESKTOP_DEVICE_LIFETIME_MS);
  assert.equal(await requireDesktopReader(snapshotRequest(issued.token), now + DESKTOP_DEVICE_LIFETIME_MS - 1), 'owner');
  await assert.rejects(requireDesktopReader(snapshotRequest(issued.token), now + DESKTOP_DEVICE_LIFETIME_MS), /Connect this device/);
  await revokeDesktopDevice('owner', issued.device.id, now + 1);
  await revokeDesktopDevice('owner', issued.device.id, now + 2);
  assert.equal((await listDesktopDevices('owner'))[0].revokedAt, new Date(now + 1).toISOString());
  await assert.rejects(requireDesktopReader(snapshotRequest(issued.token), now + 2), /Connect this device/);
  const next = await issueDesktopDevice('owner', 'Replacement', now);
  const owner = (await execute('SELECT * FROM owners WHERE id=?', ['owner'])).rows[0];
  await execute('DELETE FROM owners WHERE id=?', ['owner']);
  try { await assert.rejects(requireDesktopReader(snapshotRequest(next.token), now), /Connect this device/); }
  finally { await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)', [owner.id, owner.password_hash, owner.session_version, owner.created_at]); }
  await assert.rejects(issueDesktopDevice('another-owner', 'Forbidden'), /Unknown owner/);
});

test('simultaneous device issuance respects the five active-device limit and permits replacing a revoked device', async () => {
  const results = await Promise.allSettled(Array.from({ length: MAX_DESKTOP_DEVICES + 3 }, (_, index) => issueDesktopDevice('owner', `Device ${index}`, now)));
  const accepted = results.filter(result => result.status === 'fulfilled');
  assert.equal(accepted.length, MAX_DESKTOP_DEVICES);
  assert.equal((await listDesktopDevices('owner')).length, MAX_DESKTOP_DEVICES);
  await revokeDesktopDevice('owner', (await listDesktopDevices('owner'))[0].id, now);
  await issueDesktopDevice('owner', 'Replacement', now);
  await assert.rejects(issueDesktopDevice('owner', 'One too many', now), /Five devices/);
});

test('snapshot is an owner-scoped consistent saved-data view and leaves business/provider/schedule state unchanged', async () => {
  const project = await createItem({ kind: 'project', title: 'Real project fixture', nextAction: 'Finish one scene' });
  const note = await createItem({ kind: 'note', title: 'Linked context', body: 'Saved information', projectId: project.id });
  await execute('UPDATE items SET payload=? WHERE id=?', [JSON.stringify({ ...note, credentials: 'should-never-be-exported' }), note.id]);
  await execute('INSERT INTO items(id,owner_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)', [randomUUID(), 'someone-else', '{"private":"foreign-owner"}', 'x', 'x']);
  await updateSettings({ displayName: 'Joel', timezone: 'America/Los_Angeles', phone: '+12025550123', smsConsent: true });
  const accountId = randomUUID(); const foreignId = randomUUID(); const eventId = `${accountId}:event-one`;
  for (const [id, owner] of [[accountId, 'owner'], [foreignId, 'someone-else']]) {
    await execute(`INSERT INTO google_accounts(id,owner_id,subject,email,credentials,calendar_enabled,gmail_enabled,calendar_synced_at,gmail_synced_at,calendar_error,gmail_error)
      VALUES(?,?,?,?,?,1,1,?,?,NULL,?)`, [id, owner, `provider-${id}`, 'fixture@example.test', 'encrypted-provider-secret', '2026-10-20T00:00:00.000Z', '2026-10-22T01:45:00.000Z', 'private provider failure detail']);
  }
  const event = { id: eventId, accountId, accountEmail: 'fixture@example.test', title: 'Saved event', start: '2026-10-23', end: '2026-10-24', allDay: true, timeZone: 'America/Los_Angeles', location: '', htmlLink: '' };
  await execute('INSERT INTO google_events(account_id,event_id,payload) VALUES(?,?,?)', [accountId, eventId, JSON.stringify({ ...event, accessToken: 'should-never-be-exported' })]);
  await execute('INSERT INTO google_events(account_id,event_id,payload) VALUES(?,?,?)', [foreignId, 'foreign-event', '{"private":"foreign-event"}']);
  await execute('INSERT INTO google_auto_control(owner_id,last_attempt_at,last_success_at,last_error,last_scheduled_check_at) VALUES(?,?,?,?,?)', ['owner', '2026-10-22T01:45:00.000Z', '2026-10-22T01:30:00.000Z', 'private failure detail', '2026-10-22T01:45:00.000Z']);
  const business = async () => hash(JSON.stringify(await (await db()).batch([
    'SELECT * FROM items ORDER BY id', 'SELECT * FROM settings ORDER BY owner_id', 'SELECT * FROM google_accounts ORDER BY id',
    'SELECT * FROM google_events ORDER BY event_id', 'SELECT * FROM google_auto_control ORDER BY owner_id',
  ], 'read')));
  const before = await business();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Provider network must not be called'); };
  let snapshot;
  try { snapshot = await readDesktopSnapshot('owner', now); }
  finally { globalThis.fetch = originalFetch; }
  assert.equal(await business(), before);
  assert.equal(snapshot.formatVersion, 1); assert.equal(snapshot.source.origin, origin);
  assert.equal(snapshot.items.length, 2); assert.deepEqual(snapshot.items.find(item => item.id === note.id), note);
  assert.deepEqual(snapshot.settings, { displayName: 'Joel', timezone: 'America/Los_Angeles' });
  assert.deepEqual(snapshot.calendar.events, [event]); assert.deepEqual(snapshot.calendar.staleAccounts, [accountId]);
  assert.deepEqual(snapshot.health.accounts, [{ account: 1, gmailEnabled: true, calendarEnabled: true,
    gmailLastSuccess: '2026-10-22T01:45:00.000Z', calendarLastSuccess: '2026-10-20T00:00:00.000Z', gmailHasError: true, calendarHasError: false }]);
  assert.equal(snapshot.health.automatic?.hasError, true);
  const text = JSON.stringify(snapshot);
  for (const forbidden of ['foreign-owner', 'foreign-event', 'should-never-be-exported', 'encrypted-provider-secret', 'private provider failure detail', 'private failure detail', '+12025550123', 'password_hash', 'session_version']) assert.equal(text.includes(forbidden), false);
});

test('malformed or inconsistent source records fail instead of yielding a partial successful snapshot', async () => {
  const project = await createItem({ kind: 'project', title: 'Project' });
  await execute('UPDATE items SET payload=? WHERE id=?', ['{"broken":true}', project.id]);
  await assert.rejects(readDesktopSnapshot('owner', now), /saved record/);
  await execute('UPDATE items SET payload=? WHERE id=?', [JSON.stringify({ ...project, id: randomUUID() }), project.id]);
  await assert.rejects(readDesktopSnapshot('owner', now), /inconsistent/);
});

test('oversized item counts and bytes fail honestly before reading partial snapshot contents', async () => {
  await execute(`WITH RECURSIVE count(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM count WHERE x<?)
    INSERT INTO items(id,owner_id,payload,created_at,updated_at) SELECT CAST(x AS TEXT),'owner','{}','x','x' FROM count`, [MAX_DAYBOOK_SNAPSHOT_ITEMS + 1]);
  await assert.rejects(readDesktopSnapshot('owner', now), /snapshot limit/);
  await execute('DELETE FROM items');
  await execute('INSERT INTO items(id,owner_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)', [randomUUID(), 'owner', 'x'.repeat(MAX_DAYBOOK_SNAPSHOT_BYTES + 1), 'x', 'x']);
  await assert.rejects(readDesktopSnapshot('owner', now), /snapshot limit/);
});

test('snapshot route is private, bounded and read-only with no permissive CORS headers', async () => {
  const items = [];
  for (let index = 0; index < 100; index++) items.push(await createItem({ kind: 'project', title: `Read project ${index}`, body: 'p'.repeat(40_000), rawText: 'r'.repeat(40_000) }));
  const { token } = await issueDesktopDevice('owner', 'ASH PC');
  const response = await snapshotGET(snapshotRequest(token));
  assert.equal(response.status, 200); assert.match(response.headers.get('cache-control') || '', /no-store/);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-length'), null);
  const reader = response.body!.getReader(); const chunks: Uint8Array[] = [];
  while (true) { const part = await reader.read(); if (part.done) break; assert(part.value.length <= 64 * 1024); chunks.push(part.value); }
  const payload = Buffer.concat(chunks);
  assert(payload.length > 4.5 * 1024 * 1024, 'Exercise a snapshot larger than the hosting platform buffered-response limit.');
  assert(chunks.length > 1, 'The bounded JSON is streamed instead of returning a single buffered response.');
  const snapshot = JSON.parse(payload.toString('utf8'));
  assert.deepEqual(snapshot.items, items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)));
  assert.equal(snapshot.source.id, 'daybook'); assert.equal(JSON.stringify(snapshot).includes(token), false);
  assert.deepEqual(snapshot.health, { accounts: [], automatic: null });
});
