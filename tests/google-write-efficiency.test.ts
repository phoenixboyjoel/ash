import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, execute } from '../src/lib/store';
import { encryptGoogleSecret, ensureGoogleTables, GOOGLE_SCOPES, syncGoogle } from '../src/lib/google';

const directory = mkdtempSync(join(tmpdir(), 'ash-google-writes-'));
const previousEnv = { ...process.env };
const now = new Date();
const json = (value: unknown) => new Response(JSON.stringify(value));
before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', APP_URL: 'https://organizer.example.test', DATABASE_URL: `file:${join(directory, 'writes.db').replaceAll('\\', '/')}`,
    GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret', INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,1,?)', ['owner', 'unused-test-hash', now.toISOString()]);
  await ensureGoogleTables();
  await execute('CREATE TABLE test_write_audit(collection TEXT,operation TEXT)');
  for (const table of ['google_drive_files', 'google_events', 'email_sources']) for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
    await execute(`CREATE TRIGGER test_${table}_${operation} AFTER ${operation} ON ${table} BEGIN INSERT INTO test_write_audit VALUES('${table}','${operation}'); END`);
  }
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function account(capability: keyof typeof GOOGLE_SCOPES) {
  const id = randomUUID();
  await execute('INSERT INTO google_accounts(id,owner_id,subject,email,credentials,calendar_enabled,gmail_enabled) VALUES(?,?,?,?,?,?,?)',
    [id, 'owner', id, `${id}@example.test`, encryptGoogleSecret({ accessToken: 'private-access', refreshToken: 'private-refresh',
      expiresAt: now.getTime() + 86400000, scopes: [GOOGLE_SCOPES[capability]] }, `account:owner:${id}`), capability === 'calendar' ? 1 : 0, capability === 'gmail' ? 1 : 0]);
  if (capability === 'drive') await execute('INSERT INTO google_drive_accounts(account_id,enabled) VALUES(?,1)', [id]);
  return id;
}
async function writes(table: string) {
  const result = await execute('SELECT operation,COUNT(*) AS n FROM test_write_audit WHERE collection=? GROUP BY operation', [table]);
  return Object.fromEntries(result.rows.map(r => [String(r.operation), Number(r.n)]));
}

for (const capability of ['drive', 'calendar'] as const) test(`${capability} refresh writes only actual changes, preserves other accounts and advances health`, async () => {
  const id = await account(capability), other = await account(capability);
  const table = capability === 'drive' ? 'google_drive_files' : 'google_events';
  let records = [{ id: 'a', name: 'First' }, { id: 'b', name: 'Second' }];
  const fetcher: typeof fetch = async () => json(capability === 'drive' ? { files: records.map(r => ({ ...r, mimeType: 'text/plain' })) }
    : { items: records.map(r => ({ id: r.id, summary: r.name, start: { date: '2026-11-21' }, end: { date: '2026-11-22' } })) });
  assert.equal((await syncGoogle('owner', id, { now, fetcher })).errors.length, 0);
  assert.equal((await syncGoogle('owner', other, { now, fetcher })).errors.length, 0);
  const otherBefore = (await execute(`SELECT * FROM ${table} WHERE account_id=? ORDER BY payload`, [other])).rows;
  await execute('DELETE FROM test_write_audit');
  records.reverse();
  const later = new Date(now.getTime() + 60000);
  assert.equal((await syncGoogle('owner', id, { now: later, fetcher })).errors.length, 0);
  assert.deepEqual(await writes(table), {}, 'identical data, even reordered, must not consume data writes');
  const health = capability === 'drive'
    ? (await execute('SELECT last_success_at AS at FROM google_drive_accounts WHERE account_id=?', [id])).rows[0]
    : (await execute('SELECT calendar_synced_at AS at FROM google_accounts WHERE id=?', [id])).rows[0];
  assert.equal(health.at, later.toISOString());
  records = [{ id: 'a', name: 'Changed' }, { id: 'c', name: 'New' }];
  assert.equal((await syncGoogle('owner', id, { now: later, fetcher })).errors.length, 0);
  assert.deepEqual(await writes(table), { DELETE: 1, INSERT: 1, UPDATE: 1 });
  assert.deepEqual((await execute(`SELECT * FROM ${table} WHERE account_id=? ORDER BY payload`, [other])).rows, otherBefore);
  await execute('DELETE FROM test_write_audit');
  records = [];
  assert.equal((await syncGoogle('owner', id, { now: later, fetcher })).errors.length, 0);
  assert.deepEqual(await writes(table), { DELETE: 2 });
  assert.deepEqual((await execute(`SELECT * FROM ${table} WHERE account_id=? ORDER BY payload`, [other])).rows, otherBefore);
});

test('repeated Gmail metadata causes no rewrite; changed metadata preserves the owner note', async () => {
  const id = await account('gmail');
  let snippet = 'Original';
  const fetcher: typeof fetch = async input => json(new URL(String(input)).pathname.endsWith('/messages') ? { messages: [{ id: 'message' }] }
    : { id: 'message', internalDate: String(now.getTime()), labelIds: ['UNREAD'], snippet,
      payload: { headers: [{ name: 'Subject', value: 'Test' }, { name: 'From', value: 'sender@example.test' }] } });
  assert.equal((await syncGoogle('owner', id, { now, fetcher })).importedNotes, 1);
  const item = (await execute('SELECT i.* FROM items i JOIN email_sources s ON s.item_id=i.id')).rows[0];
  const payload = { ...JSON.parse(String(item.payload)), body: 'Owner edited this note' };
  await execute('UPDATE items SET payload=? WHERE id=?', [JSON.stringify(payload), String(item.id)]);
  await execute('DELETE FROM test_write_audit');
  assert.equal((await syncGoogle('owner', id, { now, fetcher })).importedNotes, 0);
  assert.deepEqual(await writes('email_sources'), {});
  snippet = 'Changed source excerpt';
  assert.equal((await syncGoogle('owner', id, { now, fetcher })).importedNotes, 0);
  assert.deepEqual(await writes('email_sources'), { UPDATE: 1 });
  assert.equal((await execute('SELECT payload FROM items WHERE id=?', [String(item.id)])).rows[0].payload, JSON.stringify(payload));
});
