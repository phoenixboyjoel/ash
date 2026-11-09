import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { HistoryConversation } from '../src/lib/ash-history-import';
import { importHistory, listHistory, readHistory } from '../src/lib/ash-history-store';
import { GET as readHistoryRoute } from '../src/app/api/daybook/history/route';
import { sessionCookie, signSession } from '../src/lib/auth';
import { closeDatabase, db, OWNER_ID } from '../src/lib/store';

const original = { ...process.env };
const origin = 'https://history.example.test', other = 'https://other-history.example.test';
const firstDate = '2026-10-01T12:00:00.000Z', nextDate = '2026-10-02T12:00:00.000Z';
let directory: string;
function conversation(extra: Partial<HistoryConversation> = {}): HistoryConversation {
  return {
    version: 1, source: 'chatgpt', id: randomUUID(), title: 'Synthetic history', createdAt: firstDate,
    updatedAt: firstDate, projectId: 'g-p-synthetic-project', activeNodeId: 'answer', archived: false,
    nodes: [
      { id: 'root', parentId: null, role: null, text: '', attachmentNames: [], unsupportedParts: 0 },
      { id: 'question', parentId: 'root', role: 'user', text: 'Synthetic question', attachmentNames: ['design.png'], unsupportedParts: 1 },
      { id: 'answer', parentId: 'question', role: 'assistant', text: 'Synthetic answer', attachmentNames: [], unsupportedParts: 0 },
    ], warnings: ['An attachment reference has no imported file.'], ...extra,
  };
}
async function count(table: string) {
  assert.ok(['ash_history_versions', 'ash_history_current', 'owners'].includes(table));
  return Number((await (await db()).execute('SELECT COUNT(*) AS count FROM ' + table)).rows[0].count);
}
before(async () => { directory = await mkdtemp(join(tmpdir(), 'ash-history-store-')); });
beforeEach(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (/^(ASH_|DAYBOOK_|DATABASE_|TURSO_)/.test(key)) delete process.env[key];
  for (const key of ['VERCEL', 'NETLIFY', 'CF_PAGES', 'AWS_LAMBDA_FUNCTION_NAME', 'FUNCTIONS_WORKER_RUNTIME', 'K_SERVICE', 'RENDER', 'RAILWAY_ENVIRONMENT_ID', 'FLY_APP_NAME', 'DYNO']) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: 'file:' + join(directory, randomUUID() + '.db').replaceAll('\\', '/'),
    APP_URL: 'http://127.0.0.1:3048', DAYBOOK_SOURCE_URL: origin, SESSION_SECRET: 'synthetic-history-session-secret-at-least-32-bytes' });
  const client = await db();
  await client.execute({ sql: 'INSERT INTO owners(id,password_hash,created_at) VALUES(?,?,?)', args: [OWNER_ID, 'synthetic-password-hash', firstDate] });
  await client.execute('CREATE TABLE daybook_source_state(owner_id TEXT PRIMARY KEY,source_origin TEXT,snapshot_payload TEXT)');
  await client.execute({ sql: 'INSERT INTO daybook_source_state(owner_id,source_origin,snapshot_payload) VALUES(?,?,?)', args: [OWNER_ID, origin, '{"synthetic":true}'] });
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('unused archive reads are empty and create no archive tables', async () => {
  assert.deepEqual(await listHistory(origin), []);
  assert.equal(await readHistory(origin, randomUUID()), null);
  const names = (await (await db()).execute("SELECT name FROM sqlite_master WHERE name LIKE 'ash_history_%'")).rows;
  assert.equal(names.length, 0);
});
test('history is durable, exact reimports are unchanged, and listing contains metadata only', async () => {
  const value = conversation();
  assert.deepEqual(await importHistory(origin, [value]), { imported: 1, unchanged: 0, olderRetained: 0, conflicts: 0 });
  assert.deepEqual(await importHistory(origin, [value]), { imported: 0, unchanged: 1, olderRetained: 0, conflicts: 0 });
  assert.equal(await count('ash_history_versions'), 1);
  closeDatabase();
  assert.deepEqual(await readHistory(origin, value.id), value);
  const records = await listHistory(origin);
  assert.equal(records.length, 1); assert.equal(records[0].messageCount, 2);
  assert.equal(records[0].projectId, value.projectId); assert.deepEqual(records[0].warnings, value.warnings);
  assert.equal(Object.hasOwn(records[0], 'nodes'), false);
  assert.doesNotMatch(JSON.stringify(records), /Synthetic question|Synthetic answer|design\.png/);
  assert.equal(await readHistory(origin, randomUUID()), null);
});
test('canonical object key order and equivalent timestamp offsets do not create a version', async () => {
  const value = conversation(); await importHistory(origin, [value]);
  const reordered = Object.fromEntries(Object.entries(value).reverse()) as unknown as HistoryConversation;
  reordered.createdAt = '2026-10-01T14:00:00+02:00'; reordered.updatedAt = '2026-10-01T14:00:00+02:00';
  assert.equal((await importHistory(origin, [reordered])).unchanged, 1);
  assert.equal(await count('ash_history_versions'), 1);
});
test('UUID letter case has one canonical identity across files and reads', async () => {
  const id = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
  const upper = conversation({ id: id.toUpperCase() });
  assert.equal((await importHistory(origin, [upper])).imported, 1);
  assert.equal((await importHistory(origin, [{ ...upper, id }])).unchanged, 1);
  assert.equal(await count('ash_history_current'), 1);
  assert.equal(await count('ash_history_versions'), 1);
  assert.equal((await listHistory(origin))[0].id, id);
  assert.deepEqual(await readHistory(origin, upper.id), { ...upper, id });
  assert.deepEqual(await readHistory(origin, id), { ...upper, id });
  await assert.rejects(() => importHistory(origin, [upper, { ...upper, id }]), /invalid or unsupported records/);
});
test('strictly newer source history becomes current while older versions remain immutable', async () => {
  const old = conversation(), newer = { ...old, title: 'New source title', updatedAt: nextDate };
  await importHistory(origin, [old]);
  const originalPayload = String((await (await db()).execute('SELECT payload FROM ash_history_versions')).rows[0].payload);
  assert.equal((await importHistory(origin, [newer])).imported, 1);
  assert.equal((await importHistory(origin, [old])).olderRetained, 1);
  assert.equal((await readHistory(origin, old.id))?.title, newer.title);
  assert.equal(await count('ash_history_versions'), 2);
  assert.equal(await count('ash_history_current'), 1);
  assert.ok((await (await db()).execute('SELECT payload FROM ash_history_versions')).rows.some(row => row.payload === originalPayload));
});
test('equal or absent source dates retain both versions and never guess which content is current', async () => {
  for (const [currentDate, incomingDate] of [[firstDate, firstDate], [null, nextDate], [firstDate, null], [null, null]] as const) {
    const value = conversation({ updatedAt: currentDate }); await importHistory(origin, [value]);
    const alternate = { ...value, title: 'Conflicting source title', updatedAt: incomingDate };
    assert.equal((await importHistory(origin, [alternate])).conflicts, 1);
    const size = await count('ash_history_versions');
    assert.equal((await importHistory(origin, [alternate])).conflicts, 1);
    assert.equal(await count('ash_history_versions'), size);
    assert.equal((await readHistory(origin, value.id))?.title, value.title);
  }
  assert.equal(await count('ash_history_versions'), 8);
});
test('same titles never merge distinct conversation identities', async () => {
  const a = conversation(), b = conversation();
  assert.equal((await importHistory(origin, [a, b])).imported, 2);
  assert.deepEqual(new Set((await listHistory(origin)).map(row => row.id)), new Set([a.id, b.id]));
});
test('current owner and exact source isolate history without creating or reconnecting either', async () => {
  const value = conversation(); await importHistory(origin, [value]);
  await assert.rejects(() => importHistory(origin, [value], 'other-owner'), /scope is invalid/);
  await assert.rejects(() => listHistory(origin, 'other-owner'), /scope is invalid/);
  await assert.rejects(() => readHistory(origin, value.id, 'other-owner'), /scope is invalid/);
  await assert.rejects(() => importHistory(other, [value]), /connection changed/);
  await assert.rejects(() => listHistory(other), /connection changed/);
  await assert.rejects(() => readHistory(other, value.id), /connection changed/);
  const client = await db();
  await client.execute({ sql: 'UPDATE daybook_source_state SET source_origin=? WHERE owner_id=?', args: [other, OWNER_ID] });
  // A stale profile cannot direct an import into a newly selected source.
  await assert.rejects(() => importHistory(origin, [value]), /connection changed/);
  process.env.DAYBOOK_SOURCE_URL = other;
  assert.deepEqual(await listHistory(other), []);
  assert.equal(await readHistory(other, value.id), null);
  const otherValue = { ...value, title: 'Separate source copy' };
  await importHistory(other, [otherValue]);
  assert.equal((await readHistory(other, value.id))?.title, otherValue.title);
  process.env.DAYBOOK_SOURCE_URL = origin;
  await client.execute({ sql: 'UPDATE daybook_source_state SET source_origin=? WHERE owner_id=?', args: [origin, OWNER_ID] });
  assert.equal((await readHistory(origin, value.id))?.title, value.title);
  assert.equal(await count('owners'), 1); assert.equal(await count('ash_history_versions'), 2);
});
test('missing owner, missing connection and mismatched profile reject imports without setup writes', async () => {
  const value = conversation(), client = await db();
  await client.execute('DELETE FROM owners');
  await assert.rejects(() => importHistory(origin, [value]), /existing workspace owner/);
  assert.equal(await count('owners'), 0);
  assert.equal((await client.execute("SELECT name FROM sqlite_master WHERE name LIKE 'ash_history_%'")).rows.length, 0);
  await client.execute({ sql: 'INSERT INTO owners(id,password_hash,created_at) VALUES(?,?,?)', args: [OWNER_ID, 'synthetic', firstDate] });
  await client.execute('DROP TABLE daybook_source_state');
  await assert.rejects(() => importHistory(origin, [value]), /Connect the existing workspace/);
  assert.equal((await client.execute("SELECT name FROM sqlite_master WHERE name='daybook_source_state'")).rows.length, 0);
});
test('hosted execution and remote databases cannot write or expose the local archive', async () => {
  const value = conversation(); await importHistory(origin, [value]);
  for (const overrides of [{ VERCEL: '1' }, { DATABASE_URL: 'libsql://synthetic.example.test' }, { ASH_DESKTOP_RUNTIME: 'invalid' }]) {
    const prior = { ...process.env }; Object.assign(process.env, overrides);
    try {
      await assert.rejects(() => importHistory(origin, [value]), /only be imported into the local/);
      assert.deepEqual(await listHistory(origin), []); assert.equal(await readHistory(origin, value.id), null);
    } finally { for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key]; Object.assign(process.env, prior); }
  }
});
test('history endpoint authenticates before exposing text and rejects a different workspace scope', async () => {
  const value = conversation(); await importHistory(origin, [value]);
  const cookie = sessionCookie(signSession(OWNER_ID, 1));
  const request = (source = origin, authenticated = true, id = value.id) => new Request(
    'http://127.0.0.1:3048/api/daybook/history?' + new URLSearchParams({ sourceOrigin: source, id }),
    { headers: authenticated ? { cookie } : {} },
  );
  const denied = await readHistoryRoute(request(origin, false));
  assert.equal(denied.status, 401); assert.doesNotMatch(await denied.text(), /Synthetic question|Synthetic answer/);
  const foreign = await readHistoryRoute(request(other));
  assert.equal(foreign.status, 409); assert.doesNotMatch(await foreign.text(), /Synthetic question|Synthetic answer/);
  const available = await readHistoryRoute(request(origin, true, value.id.toUpperCase()));
  assert.equal(available.status, 200); assert.deepEqual(await available.json(), value);
  assert.equal(available.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await readHistoryRoute(request(origin, true, randomUUID()))).status, 404);
});
test('a mid-batch storage failure rolls back new versions and current pointer changes together', async () => {
  const existing = conversation(); await importHistory(origin, [existing]);
  const blocked = conversation(), client = await db();
  await client.execute(`CREATE TRIGGER synthetic_reject_history BEFORE INSERT ON ash_history_versions
    WHEN NEW.chat_id='${blocked.id}' BEGIN SELECT RAISE(ABORT,'Synthetic failure'); END`);
  await assert.rejects(() => importHistory(origin, [{ ...existing, title: 'Must roll back', updatedAt: nextDate }, blocked]), /No conversations in this batch were changed/);
  assert.equal(await count('ash_history_versions'), 1);
  assert.deepEqual(await readHistory(origin, existing.id), existing);
  assert.equal(await readHistory(origin, blocked.id), null);
});
test('concurrent imports serialize and retain the newest source version', async () => {
  const value = conversation(), newer = { ...value, title: 'Newest', updatedAt: nextDate };
  const results = await Promise.all([importHistory(origin, [newer]), importHistory(origin, [value])]);
  assert.equal(results[0].imported, 1); assert.equal(results[1].olderRetained, 1);
  assert.equal((await readHistory(origin, value.id))?.title, newer.title);
  assert.equal(await count('ash_history_versions'), 2);
});
test('malformed graph, hidden structural content and unsupported shape fail before any partial import', async () => {
  const value = conversation(); await importHistory(origin, [value]);
  const invalid = [
    { ...conversation(), source: 'unknown' },
    { ...conversation(), nodes: [{ ...value.nodes[0], text: 'Hidden material' }] },
    { ...conversation(), nodes: [{ ...value.nodes[1], role: 'analysis' }] },
    { ...conversation(), nodes: [{ ...value.nodes[1], channel: 'analysis' }] },
    { ...conversation(), nodes: [value.nodes[0], value.nodes[0]] },
    { ...conversation(), nodes: [{ ...value.nodes[0], parentId: 'root' }], activeNodeId: 'root' },
    { ...conversation(), nodes: [{ ...value.nodes[0], parentId: 'second' }, { ...value.nodes[0], id: 'second', parentId: 'root' }], activeNodeId: 'root' },
    { ...conversation(), activeNodeId: 'missing' },
    { ...conversation(), title: 'bad\0title' },
    { ...conversation(), updatedAt: 'not-a-date' },
    { ...conversation(), nodes: [{ ...value.nodes[1], text: 'x'.repeat(8 * 1024 * 1024 + 1) }] },
  ];
  for (const bad of invalid) await assert.rejects(() => importHistory(origin, [conversation(), bad as HistoryConversation]), /invalid or unsupported records/);
  await assert.rejects(() => importHistory(origin, [value, value]), /invalid or unsupported records/);
  assert.equal(await count('ash_history_versions'), 1);
});
test('history writes leave existing owner, source, organizer and layout tables untouched', async () => {
  const client = await db();
  await client.execute("INSERT INTO items(id,owner_id,payload,created_at,updated_at) VALUES('synthetic','owner','original', 'original','original')");
  await client.execute('CREATE TABLE ash_home_folder_layouts(owner_id TEXT PRIMARY KEY,payload TEXT)');
  await client.execute("INSERT INTO ash_home_folder_layouts VALUES('owner','original layout')");
  const tables = ['owners', 'daybook_source_state', 'items', 'ash_home_folder_layouts'];
  const snapshot = async () => Promise.all(tables.map(async table => (await client.execute('SELECT * FROM ' + table)).rows));
  const before = await snapshot();
  const value = conversation(); await importHistory(origin, [value]); await importHistory(origin, [{ ...value, title: 'Another version' }]);
  assert.deepEqual(await snapshot(), before);
});
