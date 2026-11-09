import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { closeDatabase, createItem, getItem, listItems, updateItem, updateSettings, getSettings, validateDatabaseConfig, execute } from '../src/lib/store';
import { AuthError, assertSameOrigin, consumeAuthAttempt, hashPassword, loginOwner, logoutOwner, requireOwner, sessionCookie, setupOwner, signSession, validateAuthConfig, verifyPassword, verifySession } from '../src/lib/auth';
import { GET as getItems, POST as postItem } from '../src/app/api/items/route';
import { GET as getDeliveries } from '../src/app/api/deliveries/route';
import { ensureMessagingTables } from '../src/lib/messaging';

let directory: string;
const oldEnv = { ...process.env };
before(() => {
  directory = mkdtempSync(join(tmpdir(), 'life-organizer-test-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  process.env.SESSION_SECRET = 'only-for-tests-a-long-random-session-secret';
  process.env.SETUP_TOKEN = 'only-for-tests-long-setup-token';
  process.env.APP_URL = 'http://localhost:3047';
});
after(async () => {
  closeDatabase();
  for (const key of ['DATABASE_URL', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL']) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const request = (cookie?: string) => new Request('http://localhost:3047/api/items', { headers: cookie ? { cookie } : {} });

test('records reject malformed dates, priorities, unknown fields and missing contact links', async () => {
  for (const bad of [{ dueDate: '2026-02-30' }, { priority: 4 }, { title: ' ' }, { surprise: true }, { scheduledAt: '2026-10-01T09:00' }, { timezone: 'Mars/Base' }]) {
    await assert.rejects(createItem({ kind: 'task', title: 'Call dentist', ...bad }));
  }
  await assert.rejects(createItem({ kind: 'task', title: 'Follow up', contactId: randomUUID() }));
});
test('deferring preserves deadline, appointment and immutable raw source across restart', async () => {
  const original = await createItem({ kind: 'appointment', title: 'Dentist', rawText: 'My exact original note.', dueDate: '2026-10-01', scheduledAt: '2026-10-01T10:00:00-07:00' });
  const changed = await updateItem(original.id, { deferUntil: '2026-09-30' });
  assert.equal(changed.dueDate, original.dueDate);
  assert.equal(changed.scheduledAt, original.scheduledAt);
  await assert.rejects(updateItem(original.id, { rawText: 'Overwrite the source' }));
  closeDatabase();
  assert.deepEqual(await getItem(original.id), changed);
  assert.ok((await listItems()).some(item => item.id === original.id));
  await assert.rejects(listItems('someone-else'));
});
test('linked projects retain their type and references until related records are unlinked', async () => {
  const project = await createItem({kind:'project',title:'Resume this project',nextAction:'Build a small prototype'});
  const task = await createItem({kind:'task',title:'First room',projectId:project.id});
  const history = await createItem({kind:'note',title:'Earlier plan',projectId:project.id,status:'archived'});
  await assert.rejects(updateItem(project.id, {kind:'note'}), /linked items/i);
  assert.deepEqual(await getItem(project.id), project);
  assert.deepEqual(await getItem(task.id), task);
  const renamed = await updateItem(project.id, {title:'A clearer project name',expectedUpdatedAt:project.updatedAt});
  assert.equal(renamed.nextAction, project.nextAction);
  await updateItem(task.id, {projectId:null});
  await assert.rejects(updateItem(project.id, {kind:'note'}), /linked items/i);
  await updateItem(history.id, {projectId:null});
  const converted = await updateItem(project.id, {kind:'note',expectedUpdatedAt:renamed.updatedAt});
  assert.equal(converted.kind, 'note');
  assert.equal(converted.rawText, project.rawText);
});
test('passwords use salted hashes and reject incorrect passwords', async () => {
  const one = await hashPassword('a good long password');
  const two = await hashPassword('a good long password');
  assert.notEqual(one, two); assert.ok(await verifyPassword('a good long password', one));
  assert.equal(await verifyPassword('wrong password', one), false);
  await assert.rejects(hashPassword('short'));
});
test('private endpoint denies unauthenticated access and mutations require same origin', async () => {
  assert.equal((await getItems(request())).status, 401);
  assert.throws(() => assertSameOrigin(new Request('http://localhost:3047/api/items', { headers: { origin: 'https://evil.example' } })), AuthError);
  assert.throws(() => assertSameOrigin(request()), AuthError);
  assert.doesNotThrow(() => assertSameOrigin(new Request('http://localhost:3047/api/items', { headers: { origin: 'http://localhost:3047' } })));
});
test('single-use setup, authenticated access, tampering, expiration, logout revocation', async () => {
  await assert.rejects(setupOwner('wrong', 'a good long password'));
  const token = await setupOwner(process.env.SETUP_TOKEN!, 'a good long password');
  await assert.rejects(setupOwner(process.env.SETUP_TOKEN!, 'a different password'));
  assert.equal(await requireOwner(request(sessionCookie(token))), 'owner');
  assert.equal((await getItems(request(sessionCookie(token)))).status, 200);
  assert.equal(verifySession(token + 'tampered'), null);
  assert.equal(verifySession(signSession('owner', 1, 0)), null);
  const crossOrigin = new Request('http://localhost:3047/api/items', { method: 'POST', headers: { cookie: sessionCookie(token), origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'task', title: 'Injection' }) });
  assert.equal((await postItem(crossOrigin)).status, 403);
  await logoutOwner('owner');
  await assert.rejects(requireOwner(request(sessionCookie(token))));
  const next = await loginOwner('a good long password');
  assert.equal(await requireOwner(request(sessionCookie(next))), 'owner');
});
test('login limit is persisted and does not reset when the process restarts', async () => {
  const bucket = 'test-limit'; const now = Date.now();
  for (let i = 0; i < 10; i++) await consumeAuthAttempt(bucket, now);
  closeDatabase();
  await assert.rejects(consumeAuthAttempt(bucket, now), (error: unknown) => error instanceof AuthError && error.status === 429);
  await consumeAuthAttempt(bucket, now + 16 * 60 * 1000);
});
test('settings validate local reminder preferences and reset consent for a new number', async () => {
  await assert.rejects(updateSettings({ digestTime: '29:99' }));
  await assert.rejects(updateSettings({ smsConsent: true }));
  await updateSettings({ phone: '+12025550123', smsConsent: true });
  const settings = await updateSettings({ phone: '+12025550124', smsConsent: true });
  assert.equal(settings.smsConsent, false);
  assert.equal((await getSettings()).phone, '+12025550124');
});
test('production refuses ephemeral storage and incomplete auth configuration', () => {
  assert.throws(() => validateDatabaseConfig({ NODE_ENV: 'production' }));
  assert.throws(() => validateDatabaseConfig({ NODE_ENV: 'production', DATABASE_URL: 'file:./unsafe.db' }));
  assert.throws(() => validateAuthConfig({ NODE_ENV: 'test', SESSION_SECRET: 'short' }));
  assert.throws(() => validateAuthConfig({ NODE_ENV: 'production', SESSION_SECRET: 'a sufficiently long session secret here', APP_URL: 'http://example.test' }));
  assert.equal(validateDatabaseConfig({ NODE_ENV: 'production', TURSO_DATABASE_URL: 'libsql://test.turso.io', TURSO_AUTH_TOKEN: 'test-token' }), 'libsql://test.turso.io');
  assert.throws(() => validateDatabaseConfig({ NODE_ENV: 'production', TURSO_DATABASE_URL: 'libsql://test.turso.io' }));
});
test('delivery history requires authentication, excludes other owners, and exposes only safe status fields', async () => {
  assert.equal((await getDeliveries(request())).status, 401);
  await ensureMessagingTables();
  for (const owner of ['owner', 'someone-else']) {
    await execute('INSERT INTO sms_deliveries(delivery_key, owner_id, local_day, recipient, body, status, error_code, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      `${owner}:2026-10-01`, owner, '2026-10-01', '+12025550123', 'Private appointment detail', 'unknown', 'send-outcome-unconfirmed', '2026-10-01T15:00:00.000Z', '2026-10-01T15:00:00.000Z',
    ]);
  }
  const token = await loginOwner('a good long password');
  const response = await getDeliveries(request(sessionCookie(token)));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  const { deliveries } = await response.json();
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0], { localDay: '2026-10-01', status: 'unknown', errorCode: 'send-outcome-unconfirmed', updatedAt: '2026-10-01T15:00:00.000Z' });
});
