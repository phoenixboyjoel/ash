import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { closeDatabase, createItem, db, execute, getItem, updateItem, updateSettings } from '../src/lib/store';
import { issueDesktopDevice, ensureDesktopTables } from '../src/lib/daybook-desktop';
import { ensureGoogleTables } from '../src/lib/google';
import { actionRequestSchema, MAX_ACTION_RECEIPT_BYTES, type ActionRequest } from '../src/lib/daybook-action-schema';
import { ACTION_DEVICE_LIFETIME_MS, MAX_ACTION_DEVICES, applyDaybookActions, ensureActionTables, issueActionDevice, listActionDevices, readActionReceipt, requireActionDevice, revokeActionDevice } from '../src/lib/daybook-actions';
import { POST as actionPOST } from '../src/app/api/desktop/actions/route';
import { GET as receiptGET } from '../src/app/api/desktop/actions/[id]/route';
import { GET as devicesGET, POST as devicesPOST, DELETE as devicesDELETE } from '../src/app/api/desktop/action-devices/route';
import { GET as snapshotGET } from '../src/app/api/desktop/snapshot/route';
import { GET as itemsGET, POST as itemsPOST } from '../src/app/api/items/route';
import { GET as settingsGET } from '../src/app/api/settings/route';

const origin = 'http://localhost:3047';
const oldEnv = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL'] as const;
let directory: string;
let cookie: string;
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'daybook-actions-test-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  process.env.SESSION_SECRET = 'actions-test-only-session-secret-at-least32';
  process.env.SETUP_TOKEN = 'actions-test-only-setup-token';
  process.env.APP_URL = origin;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN, 'actions-test-password'));
  await ensureActionTables(); await ensureDesktopTables();
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM desktop_action_receipts', 'DELETE FROM desktop_action_devices', 'DELETE FROM desktop_devices',
    'DELETE FROM items', 'DELETE FROM settings'], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function request(path: string, options: { token?: string; owner?: boolean; method?: string; body?: unknown; browserOrigin?: string; fetchSite?: string } = {}) {
  return new Request(`${origin}${path}`, { method: options.method || 'GET', headers: {
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...(options.owner ? { cookie } : {}),
    ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(options.browserOrigin ? { origin: options.browserOrigin } : {}), ...(options.fetchSite ? { 'sec-fetch-site': options.fetchSite } : {}),
  }, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
}
const post = (token?: string, body: unknown = createRequest()) => request('/api/desktop/actions', { token, method: 'POST', body });
function createRequest(): ActionRequest {
  return { requestId: randomUUID(), sourceText: 'Create a project for the demo.', actions: [{ operation: 'create', id: randomUUID(), kind: 'project', values: { title: 'Demo project' } }] };
}
async function connection() {
  const issued = await issueActionDevice('owner', 'ASH test');
  return { ...issued, grant: await requireActionDevice(post(issued.token)) };
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('writer grants are separately scoped, hashed, owner-managed, bounded and private', async () => {
  const management = '/api/desktop/action-devices';
  assert.equal((await devicesGET(request(management))).status, 401);
  assert.equal((await devicesPOST(request(management, { owner: true, method: 'POST', body: { label: 'ASH' }, browserOrigin: 'https://wrong.test' }))).status, 403);
  assert.equal((await devicesPOST(request(management, { owner: true, method: 'POST', body: { label: 'ASH', scope: 'everything' }, browserOrigin: origin }))).status, 400);
  const response = await devicesPOST(request(management, { owner: true, method: 'POST', body: { label: ' ASH PC ' }, browserOrigin: origin }));
  assert.equal(response.status, 201); assert.match(response.headers.get('cache-control') || '', /no-store/);
  const issued = await response.json();
  assert.match(issued.token, /^ashw_[A-Za-z0-9_-]{43}$/); assert.equal(issued.device.scope, 'projects_tasks:write');
  assert.equal(issued.device.label, 'ASH PC');
  const stored = (await execute('SELECT * FROM desktop_action_devices')).rows[0];
  assert.equal(stored.token_hash, createHash('sha256').update(issued.token).digest('hex'));
  const list = await listActionDevices('owner');
  assert.equal(JSON.stringify(list).includes(issued.token), false); assert.equal(JSON.stringify(list).includes('token_hash'), false);
  const attempts = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => issueActionDevice('owner', `Additional ${index}`)));
  assert.equal(attempts.filter(value => value.status === 'fulfilled').length, MAX_ACTION_DEVICES - 1);
  assert.equal((await listActionDevices('owner')).length, MAX_ACTION_DEVICES);
  assert.equal((await devicesDELETE(request(management, { token: issued.token, method: 'DELETE', body: { id: issued.device.id }, browserOrigin: origin }))).status, 401);
});

test('writer and reader tokens cannot cross their routes or authenticate general organizer routes', async () => {
  const writer = await connection(); const reader = await issueDesktopDevice('owner', 'Reader');
  assert.equal((await actionPOST(post())).status, 401);
  assert.equal((await actionPOST(post(reader.token))).status, 401);
  assert.equal((await actionPOST(request('/api/desktop/actions', { owner: true, method: 'POST', body: createRequest() }))).status, 401);
  assert.equal((await snapshotGET(request('/api/desktop/snapshot', { token: writer.token }))).status, 401);
  assert.equal((await itemsGET(request('/api/items', { token: writer.token }))).status, 401);
  assert.equal((await itemsPOST(request('/api/items', { token: writer.token, method: 'POST', body: { kind: 'task', title: 'No' } }))).status, 401);
  assert.equal((await settingsGET(request('/api/settings', { token: writer.token }))).status, 401);
  assert.equal((await devicesGET(request('/api/desktop/action-devices', { token: writer.token }))).status, 401);
  await assert.rejects(requireActionDevice(request('/api/google/sync', { token: writer.token, method: 'POST' })), /private ASH/);
  assert.equal((await actionPOST(request('/api/desktop/actions', { token: writer.token, method: 'POST', body: createRequest(), browserOrigin: origin }))).status, 403);
  assert.equal((await actionPOST(request('/api/desktop/actions', { token: writer.token, method: 'POST', body: createRequest(), fetchSite: 'same-origin' }))).status, 403);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM items')).rows[0].count, 0);
});

test('expired, revoked and ownerless grants cannot save or recover receipts; authorization is rechecked at mutation time', async () => {
  const now = Date.now(); const issued = await issueActionDevice('owner', 'Expiring', now);
  assert.equal(Date.parse(issued.device.expiresAt) - now, ACTION_DEVICE_LIFETIME_MS);
  const grant = await requireActionDevice(post(issued.token), now);
  await assert.rejects(requireActionDevice(post(issued.token), now + ACTION_DEVICE_LIFETIME_MS), /Reconnect/);
  const planned = createRequest(); const receipt = await applyDaybookActions(grant, planned, now);
  await revokeActionDevice('owner', issued.device.id, now + 1);
  await assert.rejects(applyDaybookActions(grant, createRequest(), now + 2), /Reconnect/);
  await assert.rejects(readActionReceipt(grant, receipt.requestId, now + 2), /Reconnect/);
  const other = await connection();
  const owner = (await execute("SELECT * FROM owners WHERE id='owner'")).rows[0];
  await execute("DELETE FROM owners WHERE id='owner'");
  try { await assert.rejects(applyDaybookActions(other.grant, createRequest()), /Reconnect/); }
  finally { await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)', [owner.id, owner.password_hash, owner.session_version, owner.created_at]); }
  await assert.rejects(applyDaybookActions({ ...other.grant, ownerId: 'other' }, createRequest()), /Unknown owner/);
});

test('one atomic batch creates a linked project and task with trusted IDs, source text and owner timezone', async () => {
  await updateSettings({ timezone: 'Europe/London' });
  const { token } = await connection(); const projectId = randomUUID(); const taskId = randomUUID();
  const input: ActionRequest = { requestId: randomUUID(), sourceText: 'Make a prototype project and give it one task.', actions: [
    { operation: 'create', id: taskId, kind: 'task', values: { title: 'Sketch the first room', projectId, dueDate: '2026-11-03', priority: 1 } },
    { operation: 'create', id: projectId, kind: 'project', values: { title: 'Prototype', nextAction: 'Sketch the first room' } },
  ] };
  const response = await actionPOST(post(token, input)); assert.equal(response.status, 200);
  const receipt = await response.json(); assert.equal(receipt.requestId, input.requestId); assert.equal(receipt.items.length, 2);
  const task = await getItem(taskId); assert.equal(task?.projectId, projectId); assert.equal(task?.timezone, 'Europe/London');
  assert.equal(task?.rawText, input.sourceText); assert.equal(task?.source, 'ash'); assert.equal(task?.scheduledAt, null);
  const recovery = await receiptGET(request(`/api/desktop/actions/${input.requestId}`, { token }), { params: Promise.resolve({ id: input.requestId }) });
  assert.equal(recovery.status, 200); assert.deepEqual(await recovery.json(), receipt);
  assert.match(recovery.headers.get('cache-control') || '', /private/); assert.equal(recovery.headers.get('access-control-allow-origin'), null);
  const audit = (await execute('SELECT source_text,before_payload,receipt_payload FROM desktop_action_receipts')).rows[0];
  assert.equal(audit.source_text, input.sourceText); assert.deepEqual(JSON.parse(String(audit.before_payload)), [null, null]);
});

test('identical concurrent requests and response-loss recovery produce exactly one durable result', async () => {
  const { grant } = await connection(); const input = createRequest();
  const [first, second] = await Promise.all([applyDaybookActions(grant, input), applyDaybookActions(grant, input)]);
  assert.deepEqual(second, first); assert.deepEqual(await readActionReceipt(grant, input.requestId), first);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM items')).rows[0].count, 1);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM desktop_action_receipts')).rows[0].count, 1);
  const replacement = await connection();
  assert.deepEqual(await readActionReceipt(replacement.grant, input.requestId), first);
  const changed = { ...input, sourceText: 'Changed input' };
  await assert.rejects(applyDaybookActions(grant, changed), /different changes/);
});

test('updates require the reviewed version, preserve original capture/source, and record before/after evidence', async () => {
  const { grant } = await connection();
  const project = await createItem({ kind: 'project', title: 'Keep provenance', body: 'Original notes', rawText: 'Raw original capture', source: 'manual-import' });
  const input: ActionRequest = { requestId: randomUUID(), sourceText: 'Rename it and add the next step.', actions: [{ operation: 'update', id: project.id, kind: 'project', expectedUpdatedAt: project.updatedAt, changes: { title: 'Ready project', nextAction: 'Build the first scene', priority: 3 } }] };
  const receipt = await applyDaybookActions(grant, input, Date.parse(project.updatedAt));
  const changed = receipt.items[0];
  assert.equal(changed.title, 'Ready project'); assert.equal(changed.body, project.body); assert.equal(changed.rawText, project.rawText); assert.equal(changed.source, project.source);
  assert.equal(changed.createdAt, project.createdAt); assert.ok(changed.updatedAt > project.updatedAt);
  const audit = (await execute('SELECT before_payload,receipt_payload FROM desktop_action_receipts')).rows[0];
  assert.deepEqual(JSON.parse(String(audit.before_payload)), [project]); assert.deepEqual(JSON.parse(String(audit.receipt_payload)), receipt);
  await assert.rejects(applyDaybookActions(grant, { ...input, requestId: randomUUID() }), /changed since Ash/);
  assert.deepEqual(await getItem(project.id), changed);
});

test('a stale target aborts every other action in the batch, including a new project', async () => {
  const { grant } = await connection(); const task = await createItem({ kind: 'task', title: 'Before' });
  const updated = await updateItem(task.id, { title: 'Changed elsewhere' }); const newId = randomUUID();
  const input = { requestId: randomUUID(), sourceText: 'Save both', actions: [
    { operation: 'create', id: newId, kind: 'project', values: { title: 'Must not be partial' } },
    { operation: 'update', id: task.id, kind: 'task', expectedUpdatedAt: task.updatedAt, changes: { status: 'done' } },
  ] };
  await assert.rejects(applyDaybookActions(grant, input), /changed since Ash/);
  assert.equal(await getItem(newId), null); assert.deepEqual(await getItem(task.id), updated);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM desktop_action_receipts')).rows[0].count, 0);
});

test('a storage failure after record writes rolls all changes and their receipt back', async () => {
  const { grant } = await connection(); const input = createRequest();
  await execute("CREATE TRIGGER test_reject_action_receipt BEFORE INSERT ON desktop_action_receipts BEGIN SELECT RAISE(FAIL,'test-only simulated storage fault'); END");
  try { await assert.rejects(applyDaybookActions(grant, input), { status: 503 }); }
  finally { await execute('DROP TRIGGER test_reject_action_receipt'); }
  assert.equal(await getItem(input.actions[0].id), null);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM desktop_action_receipts')).rows[0].count, 0);
  assert.equal((await applyDaybookActions(grant, input)).items.length, 1);
});

test('a receipt larger than the deployment-safe bound rolls back all eight updates before commit', async () => {
  const { grant } = await connection();
  // Valid stored text can expand sixfold when JSON escapes control characters.
  // These synthetic records exercise the full receipt rather than mutation size.
  const largeText = '\u0001'.repeat(50_000);
  const records = [];
  for (let index = 0; index < 8; index++) {
    records.push(await createItem({ kind: 'task', title: `Before ${index}`, body: largeText, rawText: largeText }));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(records), 'utf8') > MAX_ACTION_RECEIPT_BYTES);
  const before = digest(records);
  const input: ActionRequest = {
    requestId: randomUUID(), sourceText: 'Rename these eight synthetic tasks.',
    actions: records.map((record, index) => ({ operation: 'update', id: record.id, kind: 'task',
      expectedUpdatedAt: record.updatedAt, changes: { title: `After ${index}` } })),
  };
  await assert.rejects(applyDaybookActions(grant, input), { status: 413 });
  assert.equal(digest(await Promise.all(records.map(record => getItem(record.id)))), before);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM desktop_action_receipts')).rows[0].count, 0);
  await assert.rejects(readActionReceipt(grant, input.requestId), { status: 404 });
});

test('non-task/project kinds, forbidden fields, duplicates, invalid dates and empty patches are rejected', async () => {
  const input = createRequest(); const create = input.actions[0];
  for (const action of [
    { ...create, kind: 'note' }, { ...create, values: { title: 'No', rawText: 'Forged' } },
    { ...create, values: { title: 'No', source: 'gmail' } }, { ...create, values: { title: 'No', scheduledAt: '2026-10-22T06:00:00Z' } },
    { ...create, values: { title: 'No', status: 'archived' } }, { ...create, values: { title: 'No', dueDate: '2026-02-30' } },
    { ...create, values: {} }, { operation: 'delete', id: randomUUID() },
    { operation: 'update', id: randomUUID(), kind: 'task', changes: { title: 'No version' } },
    { operation: 'update', id: randomUUID(), kind: 'task', expectedUpdatedAt: new Date().toISOString(), changes: {} },
  ]) assert.equal(actionRequestSchema.safeParse({ ...input, actions: [action] }).success, false);
  assert.equal(actionRequestSchema.safeParse({ ...input, actions: [create, create] }).success, false);
  assert.equal(actionRequestSchema.safeParse({ ...input, actions: [{ ...create, values: { title: 'No', projectId: randomUUID() } }] }).success, false);
});

test('wrong-kind, missing, foreign and self-linked targets never mutate records', async () => {
  const { grant } = await connection(); const note = await createItem({ kind: 'note', title: 'A note' }); const other = await createItem({ kind: 'project', title: 'Foreign project' });
  await execute('UPDATE items SET owner_id=? WHERE id=?', ['other', other.id]);
  await assert.rejects(applyDaybookActions(grant, { requestId: randomUUID(), sourceText: 'No', actions: [{ operation: 'update', id: note.id, kind: 'task', expectedUpdatedAt: note.updatedAt, changes: { title: 'Must not rename' } }] }), /not the reviewed/);
  for (const projectId of [randomUUID(), note.id, other.id]) {
    const id = randomUUID();
    await assert.rejects(applyDaybookActions(grant, { requestId: randomUUID(), sourceText: 'No', actions: [{ operation: 'create', id, kind: 'task', values: { title: 'No task', projectId } }] }), /linked project/);
    assert.equal(await getItem(id), null);
  }
  await assert.rejects(applyDaybookActions(grant, { requestId: randomUUID(), sourceText: 'No', actions: [{ operation: 'update', id: other.id, kind: 'project', expectedUpdatedAt: other.updatedAt, changes: { title: 'No' } }] }), /could not be found/);
  assert.deepEqual(await getItem(note.id), note);
});

test('organizing leaves notes, appointments, settings, provider schedules and saved chat untouched', async () => {
  const { grant } = await connection();
  const note = await createItem({ kind: 'note', title: 'Imported excerpt', source: 'gmail', rawText: 'Synthetic mail only' });
  await createItem({ kind: 'appointment', title: 'Saved appointment', scheduledAt: '2026-10-24T16:00:00Z' });
  await updateSettings({ timezone: 'America/Chicago' });
  await ensureGoogleTables();
  const stamp = '2026-10-21T20:00:00.000Z';
  await (await db()).batch([
    { sql: 'INSERT INTO google_accounts(id,owner_id,subject,email,credentials,calendar_enabled,gmail_enabled,calendar_synced_at,gmail_synced_at) VALUES(?,?,?,?,?,?,?,?,?)', args: ['fixture-account', 'owner', 'fixture-subject', 'fixture@example.test', 'synthetic-credentials-never-decrypted', 1, 1, stamp, stamp] },
    { sql: 'INSERT INTO google_auto_accounts(account_id,next_due_at,last_attempt_at,failure_count) VALUES(?,?,?,?)', args: ['fixture-account', 1792616400000, 1792612800000, 0] },
    { sql: 'INSERT INTO google_gmail_imports(import_key,item_id,imported_at) VALUES(?,?,?)', args: ['fixture-import', note.id, stamp] },
    { sql: 'INSERT INTO google_events(account_id,event_id,payload) VALUES(?,?,?)', args: ['fixture-account', 'fixture-event', '{"title":"Synthetic provider event"}'] },
    { sql: 'INSERT INTO ash_conversations(owner_id,project_id,thread_id,updated_at) VALUES(?,?,?,?)', args: ['owner', 'fixture-project', 'fixture-thread', stamp] },
    { sql: 'INSERT INTO ash_turns(request_id,owner_id,project_id,user_text,assistant_text,status,context_snapshot,context_generated_at,lease_token,lease_expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', args: [randomUUID(), 'owner', 'fixture-project', 'Synthetic saved question', 'Synthetic saved answer', 'completed', '{}', stamp, 'fixture-lease', stamp, stamp, stamp] },
  ], 'write');
  const read = async () => ({ items: (await execute("SELECT * FROM items WHERE json_extract(payload,'$.kind') NOT IN ('project','task') ORDER BY id")).rows,
    settings: (await execute('SELECT * FROM settings')).rows,
    provider: await Promise.all(['google_accounts', 'google_auto_accounts', 'google_auto_control', 'google_gmail_imports', 'google_events'].map(async table => (await execute(`SELECT * FROM ${table}`)).rows)),
    chats: (await execute('SELECT * FROM ash_turns')).rows, conversations: (await execute('SELECT * FROM ash_conversations')).rows });
  const baseline = digest(await read()); await applyDaybookActions(grant, createRequest()); assert.equal(digest(await read()), baseline);
});

test('receipt lookup denies missing or malformed identifiers and never exposes grants or raw credentials', async () => {
  const { grant, token } = await connection(); const input = createRequest(); await applyDaybookActions(grant, input);
  const response = await receiptGET(request(`/api/desktop/actions/${input.requestId}`, { token }), { params: Promise.resolve({ id: input.requestId }) });
  const value = await response.text(); assert.equal(value.includes(token), false); assert.equal(value.includes('tokenHash'), false); assert.equal(value.includes('token_hash'), false);
  const absent = randomUUID(); assert.equal((await receiptGET(request(`/api/desktop/actions/${absent}`, { token }), { params: Promise.resolve({ id: absent }) })).status, 404);
  await assert.rejects(requireActionDevice(request('/api/desktop/actions/not-a-uuid', { token })), /private ASH/);
});
