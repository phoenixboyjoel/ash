import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { TransactionMode } from '@libsql/client';
import { ashStudioDatabase, createAshStudioHandlers, getAshStudioRegistry, getAshStudioView, setAshStudioEntry } from '../src/lib/ash-studio-store';
import { studioEntryPlacement, unclassifiedStudioProjects } from '../src/lib/ash-studio-view';
import type { AshStudioFields, AshStudioRequest, AshStudioEntry } from '../src/lib/ash-studio-types';
import type { AshHomeView } from '../src/lib/ash-home-types';
import { createDaybookSource, getDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { closeDatabase, db, execute, itemSchema, OWNER_ID } from '../src/lib/store';
import type { OrganizerItem } from '../src/lib/types';

const oldEnv = { ...process.env }, origin = 'https://studio.example.test', foreign = 'https://foreign-studio.example.test';
const envKeys = ['NODE_ENV', 'VERCEL', 'APP_URL', 'DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'DAYBOOK_SOURCE_URL', 'DAYBOOK_SOURCE_TOKEN_FILE'] as const;
let directory: string, cookie: string, projects: OrganizerItem[];
const project = (title: string, status = 'open'): OrganizerItem => ({ ...itemSchema.parse({ kind: 'project', title, status }), id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
function snapshot(source = origin): DaybookSnapshot {
  return { formatVersion: 1, generatedAt: new Date().toISOString(), source: { id: 'daybook', origin: source }, items: projects,
    settings: { displayName: 'Sample owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
}
async function seed(source = origin) {
  process.env.DAYBOOK_SOURCE_URL = source;
  await createDaybookSource({ readToken: async () => 'ashd_' + 'a'.repeat(43), fetch: async () => Response.json(snapshot(source)) }).refreshDaybookSource();
}
const fields = (patch: Partial<AshStudioFields> = {}): AshStudioFields => ({ title: 'A quiet game', summary: 'An interesting story told through play.', engine: 'Godot', nextStep: 'Build one room.', stage: 'idea', linkedProjectId: null, ...patch });
const command = (patch: Partial<AshStudioFields> = {}, id: string = randomUUID(), type: 'create' | 'update' = 'create') => ({ type, id, fields: fields(patch) });
const input = (change = command(), expectedRevision = 0, sourceOrigin = origin): AshStudioRequest => ({ sourceOrigin, requestId: randomUUID(), expectedRevision, command: change });
async function save(change = command(), source = origin) {
  return setAshStudioEntry(input(change, (await getAshStudioRegistry(source)).revision, source));
}
const request = (body?: unknown, authenticated = true, browserOrigin = 'http://localhost:3047') => new Request('http://localhost:3047/api/daybook/studio?sourceOrigin=' + encodeURIComponent(origin), {
  method: body === undefined ? 'GET' : 'POST', headers: { ...(authenticated ? { cookie } : {}), origin: browserOrigin, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
function home(): AshHomeView {
  return { sourceOrigin: origin, available: true, displayName: 'Sample owner', timezone: 'UTC', fetchedAt: null, generatedAt: null, stale: false, lastError: null,
    catalogObservedAt: null, projects: projects.map(value => ({ id: value.id, title: value.title, body: value.body, nextAction: value.nextAction, status: value.status, updatedAt: value.updatedAt,
      catalogId: null, chatKeys: [], needsReview: false, sourceMissing: false, importedSummary: null })), chats: [], homeChatKey: 'ash-home', coverage: '',
    folderLayout: { revision: 0, folders: [], placements: [], conversations: [] } };
}
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-studio-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: 'file:' + join(directory, 'studio.db').replaceAll('\\', '/'), APP_URL: 'http://localhost:3047',
    SESSION_SECRET: 'studio-test-only-session-secret-at-least32', SETUP_TOKEN: 'studio-test-only-setup-token', DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'token') });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'studio-test-only-password'));
  await getDaybookSource(); await ashStudioDatabase();
});
beforeEach(async () => {
  process.env.DAYBOOK_SOURCE_URL = origin;
  await (await db()).batch(['ash_studio_registries', 'ash_studio_requests', 'daybook_items', 'daybook_source_state', 'daybook_source_schedule'].map(table => 'DELETE FROM ' + table), 'write');
  projects = [project('Recently active but unclassified'), project('Someday is not an idea', 'someday'), project('Done is not shipped', 'done')]; await seed();
});
after(async () => {
  closeDatabase(); for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('loading never classifies imported projects or writes registry rows', async () => {
  const view = await getAshStudioView();
  assert.deepEqual(view.registry, { revision: 0, entries: [] }); assert.equal(view.memoryStatus, 'recall_and_export');
  assert.equal(unclassifiedStudioProjects(view.registry.entries, home()).length, 3);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_studio_registries')).rows[0].count), 0);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_studio_requests')).rows[0].count), 0);
});

test('standalone pitches and explicit stages persist without changing source records', async () => {
  const before = JSON.stringify((await getDaybookSource()).snapshot), created = input(command());
  let registry = await setAshStudioEntry(created);
  assert.equal(registry.entries[0].linkedProjectId, null); assert.equal(registry.entries[0].stage, 'idea');
  const id = created.command.id, createdAt = registry.entries[0].createdAt;
  for (const stage of ['prototype', 'production', 'shipped', 'on_hold'] as const) {
    registry = await save(command({ stage, title: 'Renamed', summary: 'Revised', nextStep: 'Next build', engine: 'Unity' }, id, 'update'));
    assert.equal(registry.entries[0].stage, stage); assert.equal(registry.entries[0].createdAt, createdAt);
  }
  closeDatabase(); assert.deepEqual(await getAshStudioRegistry(origin), registry);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), before);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM items')).rows[0].count), 0);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_turns')).rows[0].count), 0);
});

test('one entry per linked project and current canonical references are enforced', async () => {
  const linkedProjectId = projects[1].id, created = command({ linkedProjectId, stage: 'production' });
  let registry = await save(created);
  assert.equal(unclassifiedStudioProjects(registry.entries, home()).length, 2);
  await assert.rejects(() => save(command({ linkedProjectId })), /already has a Studio entry/);
  await assert.rejects(() => save(command({ linkedProjectId: randomUUID() })), /not in the current/);
  projects = projects.filter(value => value.id !== linkedProjectId); await seed();
  assert.equal(studioEntryPlacement(registry.entries[0], home()).linkedMissing, true);
  await assert.rejects(() => save(command({ linkedProjectId, title: 'Unavailable link' }, created.id, 'update')), /not in the current/);
  registry = await save(command({ linkedProjectId: null, stage: 'on_hold' }, created.id, 'update'));
  assert.equal(registry.entries[0].linkedProjectId, null);
});

test('competing revisions allow one writer and preserve durable exact request replay', async () => {
  const first = input(command({ title: 'First' })), competing = input(command({ title: 'Second' }));
  const outcomes = await Promise.allSettled([setAshStudioEntry(first), setAshStudioEntry(competing)]);
  assert.equal(outcomes.filter(value => value.status === 'fulfilled').length, 1);
  const accepted = outcomes[0].status === 'fulfilled' ? first : competing;
  const receipt = await setAshStudioEntry(accepted);
  await save(command({ title: 'Later' }));
  closeDatabase(); assert.deepEqual(await setAshStudioEntry(accepted), receipt);
  assert.equal((await getAshStudioRegistry(origin)).revision, 2);
  await assert.rejects(() => setAshStudioEntry({ ...accepted, command: command({ title: 'Different payload' }) }), /identifier/);
  const replay = input(command(), 2); const both = await Promise.all([setAshStudioEntry(replay), setAshStudioEntry(replay)]);
  assert.deepEqual(both[0], both[1]); assert.equal((await getAshStudioRegistry(origin)).revision, 3);
  const id = accepted.command.id, stale = input(command({ title: 'Update A' }, id, 'update'), 3), other = input(command({ title: 'Update B' }, id, 'update'), 3);
  const updates = await Promise.allSettled([setAshStudioEntry(stale), setAshStudioEntry(other)]);
  assert.equal(updates.filter(value => value.status === 'fulfilled').length, 1);
});

test('owner and source isolation applies to reads, edits, and replay receipts', async () => {
  const oldRequest = input(command({ linkedProjectId: projects[0].id })); await setAshStudioEntry(oldRequest);
  await assert.rejects(() => getAshStudioRegistry(origin, 'foreign-owner'), /Unknown owner/);
  await assert.rejects(() => getAshStudioView('foreign-owner'), /Unknown owner/);
  await assert.rejects(() => setAshStudioEntry(input(), 'foreign-owner'), /Unknown owner/);
  await seed(foreign);
  assert.deepEqual((await getAshStudioView()).registry, { revision: 0, entries: [] });
  await assert.rejects(() => getAshStudioView(OWNER_ID, origin), /connection changed/);
  await assert.rejects(() => setAshStudioEntry(oldRequest), /connection changed/);
  await assert.rejects(() => setAshStudioEntry({ ...oldRequest, sourceOrigin: foreign }), /identifier/);
  await save(command({ linkedProjectId: projects[0].id, title: 'Foreign source entry' }), foreign);
  assert.equal((await getAshStudioRegistry(origin)).entries[0].title, 'A quiet game');
  assert.equal((await getAshStudioRegistry(foreign)).entries[0].title, 'Foreign source entry');
});

test('source switches between validation and write reject without records or receipts', async () => {
  const client = await ashStudioDatabase(), original = client.transaction.bind(client);
  client.transaction = async (mode?: TransactionMode) => {
    await client.execute({ sql: 'UPDATE daybook_source_state SET source_origin=? WHERE owner_id=?', args: [foreign, OWNER_ID] }); return original(mode);
  };
  try { await assert.rejects(() => setAshStudioEntry(input()), /connection changed/); }
  finally { client.transaction = original; }
  assert.deepEqual(await getAshStudioRegistry(origin), { revision: 0, entries: [] });
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_studio_requests')).rows[0].count), 0);
});

test('configuration changes before commit roll back registry and request together', async () => {
  const client = await ashStudioDatabase(), original = client.transaction.bind(client);
  client.transaction = async (mode?: TransactionMode) => {
    const tx = await original(mode), run = tx.execute.bind(tx);
    tx.execute = async statement => {
      const result = await run(statement);
      if (typeof statement !== 'string' && statement.sql.startsWith('INSERT INTO ash_studio_requests')) process.env.DAYBOOK_SOURCE_URL = foreign;
      return result;
    }; return tx;
  };
  try { await assert.rejects(() => setAshStudioEntry(input()), /connection changed/); }
  finally { client.transaction = original; process.env.DAYBOOK_SOURCE_URL = origin; }
  assert.deepEqual(await getAshStudioRegistry(origin), { revision: 0, entries: [] });
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_studio_requests')).rows[0].count), 0);
});

test('explicit Home hold and archive override display while preserving the chosen lifecycle', async () => {
  const registry = await save(command({ linkedProjectId: projects[2].id, stage: 'production' })), entry = registry.entries[0], inventory = home();
  assert.equal(studioEntryPlacement(entry, inventory).effectiveStage, 'production'); // canonical done does not mean shipped
  const hold = randomUUID(), nested = randomUUID(), archive = randomUUID();
  inventory.folderLayout = { revision: 1, folders: [{ id: hold, name: 'Later', parentId: null, position: 0, disposition: 'on_hold' }, { id: nested, name: 'Games', parentId: hold, position: 0 },
    { id: archive, name: 'Archive', parentId: null, position: 1, disposition: 'archived' }], placements: [{ projectId: projects[2].id, parentId: nested, position: 0 }], conversations: [] };
  const before = JSON.stringify(inventory.folderLayout);
  assert.equal(studioEntryPlacement(entry, inventory).effectiveStage, 'on_hold'); assert.equal(studioEntryPlacement(entry, inventory).folderHeld, true);
  assert.equal(JSON.stringify(inventory.folderLayout), before);
  inventory.folderLayout.folders[0].parentId = archive;
  assert.equal(studioEntryPlacement(entry, inventory).effectiveStage, 'archived');
  assert.equal((await getAshStudioRegistry(origin)).entries[0].stage, 'production');
  inventory.folderLayout.folders[0].parentId = null; inventory.folderLayout.folders[0].disposition = 'normal'; inventory.folderLayout.folders[0].name = 'On hold';
  assert.equal(studioEntryPlacement(entry, inventory).effectiveStage, 'production'); // labels never infer disposition
});

test('authenticated same-origin handlers validate strict schemas and never save on rejected input', async () => {
  const handlers = createAshStudioHandlers();
  assert.equal((await handlers.GET(request(undefined, false))).status, 401);
  assert.equal((await handlers.POST(request(input(), false))).status, 401);
  assert.equal((await handlers.POST(request(input(), true, 'https://foreign.test'))).status, 403);
  assert.equal((await handlers.POST(request({ ...input(), unexpected: true }))).status, 400);
  assert.equal((await handlers.POST(request(input(command({ stage: 'done' as 'idea' }))))).status, 400);
  assert.equal((await handlers.POST(request(input(command({ title: '' }))))).status, 400);
  assert.equal((await handlers.POST(request(input(command({ summary: 'x'.repeat(6001) }))))).status, 400);
  assert.deepEqual(await getAshStudioRegistry(origin), { revision: 0, entries: [] });
  const created = await handlers.POST(request(input())); assert.equal(created.status, 200);
  const read = await handlers.GET(request()); assert.equal(read.status, 200); assert.equal(read.headers.get('cache-control'), 'no-store, private');
  assert.equal((await read.json()).registry.entries.length, 1);
});

test('malformed persisted registry is retained and cannot be silently replaced', async () => {
  await save(); const corrupt = '{retained evidence';
  await execute('UPDATE ash_studio_registries SET payload=? WHERE owner_id=?', [corrupt, OWNER_ID]);
  await assert.rejects(() => getAshStudioRegistry(origin), /kept unchanged/);
  await assert.rejects(() => setAshStudioEntry(input(command(), 1)), /kept unchanged/);
  assert.equal((await execute('SELECT payload FROM ash_studio_registries')).rows[0].payload, corrupt);
});
