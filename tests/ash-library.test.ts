import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { TransactionMode } from '@libsql/client';
import { changeLibrary, getLibrary, libraryDatabase, createLibraryHandlers } from '../src/lib/ash-library';
import { emptyLibrary, libraryStateSchema, saveLibraryPending, readLibraryPending, clearLibraryPending, libraryPendingKey, type AshLibraryCommand, type AshLibraryRequest } from '../src/lib/ash-library-types';
import { getDaybookSource, createDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { closeDatabase, execute, itemSchema } from '../src/lib/store';
import { setupOwner, sessionCookie } from '../src/lib/auth';
import type { OrganizerItem } from '../src/lib/types';
import { ashHomeFolderDatabase, setAshHomeFolder } from '../src/lib/ash-home-folders';

const env = { ...process.env }, origin = 'https://library.example.test';
let directory: string, cookie: string, projects: OrganizerItem[];
const project = (title: string): OrganizerItem => ({ ...itemSchema.parse({ kind: 'project', title }), id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
async function seed() {
  const snapshot: DaybookSnapshot = { formatVersion: 1, generatedAt: new Date().toISOString(), source: { id: 'daybook', origin }, items: projects,
    settings: { displayName: 'Library test', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
  await createDaybookSource({ readToken: async () => `ashd_${'a'.repeat(43)}`, fetch: async () => Response.json(snapshot) }).refreshDaybookSource();
}
const input = (command: AshLibraryCommand, revision: number): AshLibraryRequest => ({ sourceOrigin: origin, expectedRevision: revision, requestId: randomUUID(), command });
const change = async (command: AshLibraryCommand) => changeLibrary(input(command, (await getLibrary(origin)).revision));
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-library-test-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'library.db').replaceAll('\\', '/')}`, APP_URL: 'http://localhost:3047', SESSION_SECRET: 'library-test-only-secret-at-least32', SETUP_TOKEN: 'library-test-only-setup-token', DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'token') });
  for (const key of ['VERCEL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'ASH_DESKTOP_RUNTIME']) delete process.env[key];
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'library-test-only-password'));
  await getDaybookSource(); await libraryDatabase(); await ashHomeFolderDatabase();
});
beforeEach(async () => {
  process.env.DAYBOOK_SOURCE_URL = origin;
  await execute('DELETE FROM ash_project_libraries'); await execute('DELETE FROM ash_project_library_requests');
  await execute('DELETE FROM ash_home_folder_layouts'); await execute('DELETE FROM ash_home_folder_requests');
  projects = [project('Bonesmash'), project('Caveman Dark Souls')]; await seed();
});
after(async () => { closeDatabase(); process.env = env; assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

test('favorites, multiple collections and names persist without rewriting any project or folder', async () => {
  const before = JSON.stringify((await getDaybookSource()).snapshot), first = randomUUID(), second = randomUUID();
  await change({ type: 'favorite', projectId: projects[0].id, favorite: true });
  await change({ type: 'create', id: first, name: 'Focus' }); await change({ type: 'create', id: second, name: 'Next up' });
  for (const id of [first, second]) await change({ type: 'membership', id, projectId: projects[0].id, included: true });
  await change({ type: 'rename', id: first, name: 'Big ideas' });
  const saved = await getLibrary(origin); closeDatabase();
  assert.deepEqual(await getLibrary(origin), saved);
  assert.equal(saved.collections.filter(item => item.projectIds.includes(projects[0].id)).length, 2);
  await change({ type: 'remove', id: first });
  assert.deepEqual((await getLibrary(origin)).favorites, [projects[0].id]);
  assert.equal((await getLibrary(origin)).collections.length, 1);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), before);
  await change({ type: 'membership', id: second, projectId: projects[0].id, included: false });
  await change({ type: 'favorite', projectId: projects[0].id, favorite: false });
  assert.equal((await getLibrary(origin)).favorites.length, 0);
});
test('exact replay is idempotent and stale/concurrent writes cannot overwrite organization', async () => {
  const request = input({ type: 'create', id: randomUUID(), name: 'Focus' }, 0);
  const saved = await changeLibrary(request); assert.deepEqual(await changeLibrary(request), saved);
  await assert.rejects(() => changeLibrary({ ...request, command: { ...request.command, name: 'Changed' } }), /different library change/);
  const outcomes = await Promise.allSettled([changeLibrary(input({ type: 'favorite', projectId: projects[0].id, favorite: true }, 1)), changeLibrary(input({ type: 'favorite', projectId: projects[1].id, favorite: true }, 1))]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await getLibrary(origin)).favorites.length, 1);
  assert.equal((await getLibrary(origin)).collections.length, 1);
});
test('invalid identities, duplicate names and unknown projects are rejected without changes', async () => {
  await change({ type: 'create', id: randomUUID(), name: 'Focus' }); const before = await getLibrary(origin);
  await assert.rejects(() => change({ type: 'create', id: randomUUID(), name: 'focus' }), /already exists/);
  await assert.rejects(() => change({ type: 'favorite', projectId: randomUUID(), favorite: true }), /no longer/);
  await assert.rejects(() => changeLibrary(input({ type: 'create', id: 'bad', name: 'Invalid' }, 1)));
  await assert.rejects(() => change({ type: 'rename', id: randomUUID(), name: 'Gone' }), /no longer/);
  assert.deepEqual(await getLibrary(origin), before);
});
test('temporarily missing references survive catalog refresh', async () => {
  const id = projects[0].id; await change({ type: 'favorite', projectId: id, favorite: true }); projects = [projects[1]]; await seed();
  assert.deepEqual((await getLibrary(origin)).favorites, [id]);
  await change({ type: 'favorite', projectId: id, favorite: false }); assert.deepEqual((await getLibrary(origin)).favorites, []);
});
test('damaged stored data is preserved and never replaced by a new save', async () => {
  await change({ type: 'create', id: randomUUID(), name: 'Focus' });
  await execute('UPDATE ash_project_libraries SET payload=?', ['{damaged']);
  await assert.rejects(() => getLibrary(origin), /kept unchanged/);
  await assert.rejects(() => changeLibrary(input({ type: 'favorite', projectId: projects[0].id, favorite: true }, 1)), /kept unchanged/);
  assert.equal((await execute('SELECT payload FROM ash_project_libraries')).rows[0].payload, '{damaged');
});
test('owner, exact source and same-origin API gates remain enforced', async () => {
  let reads = 0, writes = 0; const handlers = createLibraryHandlers({ read: async () => { reads++; return emptyLibrary(); }, change: async () => { writes++; return emptyLibrary(); } });
  const req = (auth: boolean, browserOrigin: string) => new Request('http://localhost:3047/api/daybook/home/library', { method: 'POST', headers: { ...(auth ? { cookie } : {}), origin: browserOrigin, 'content-type': 'application/json' }, body: '{}' });
  assert.equal((await handlers.POST(req(false, 'http://localhost:3047'))).status, 401);
  assert.equal((await handlers.POST(req(true, 'https://other.test'))).status, 403); assert.equal(writes, 0);
  assert.equal((await handlers.GET(new Request('http://localhost:3047/api/daybook/home/library'))).status, 401); assert.equal(reads, 0);
  assert.equal((await handlers.POST(req(true, 'http://localhost:3047'))).status, 200);
  await assert.rejects(() => changeLibrary(input({ type: 'favorite', projectId: projects[0].id, favorite: true }, 0), 'another-owner'), /Unknown owner/);
  await assert.rejects(() => getLibrary('https://other.test'), /connection changed/);
});
test('a source change during the write rolls back the library and its receipt', async () => {
  const client = await libraryDatabase(), original = client.transaction.bind(client);
  client.transaction = async (mode?: TransactionMode) => { const tx = await original(mode), execute = tx.execute.bind(tx); tx.execute = async statement => { const result = await execute(statement); if (typeof statement !== 'string' && statement.sql.startsWith('INSERT INTO ash_project_library_requests')) process.env.DAYBOOK_SOURCE_URL = 'https://changed.test'; return result; }; return tx; };
  try { await assert.rejects(() => changeLibrary(input({ type: 'create', id: randomUUID(), name: 'Race' }, 0)), /connection changed/); }
  finally { client.transaction = original; process.env.DAYBOOK_SOURCE_URL = origin; }
  assert.deepEqual(await getLibrary(origin), emptyLibrary());
});
test('pending receipt survives an ambiguous outcome and cannot be silently replaced', () => {
  const map = new Map<string, string>(), storage = { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); }, removeItem: (key: string) => { map.delete(key); } };
  const pending = input({ type: 'create', id: randomUUID(), name: 'Focus' }, 0); saveLibraryPending(storage, pending);
  assert.deepEqual(readLibraryPending(storage, origin), pending);
  assert.throws(() => saveLibraryPending(storage, { ...pending, requestId: randomUUID() }), /previous/);
  clearLibraryPending(storage, { ...pending, requestId: randomUUID() }); assert.deepEqual(readLibraryPending(storage, origin), pending);
  clearLibraryPending(storage, pending); assert.equal(readLibraryPending(storage, origin), null);
  storage.setItem(libraryPendingKey(origin), '{broken'); assert.throws(() => readLibraryPending(storage, origin));
  assert.equal(storage.getItem(libraryPendingKey(origin)), '{broken');
  assert.equal(libraryStateSchema.safeParse({ ...emptyLibrary(), favorites: ['not-a-project'] }).success, false);
});

test('channel organization persists across a database restart and preserves projects, favorites and collections', async () => {
  const snapshot = JSON.stringify((await getDaybookSource()).snapshot), collection = randomUUID();
  await change({ type: 'favorite', projectId: projects[0].id, favorite: true });
  await change({ type: 'create', id: collection, name: 'Focus' });
  const request = input({ type: 'channel', settings: { kind: 'project', id: projects[0].id, name: 'Channel alias', status: 'active', url: 'https://www.youtube.com/@ExampleChannel', focus: 'Plan next episode' } }, 2);
  const saved = await changeLibrary(request); closeDatabase();
  assert.deepEqual(await getLibrary(origin), saved);
  assert.deepEqual(await changeLibrary(request), saved);
  assert.equal(saved.channels[0].status, 'active'); assert.ok(Date.parse(saved.channels[0].updatedAt));
  await change({ type: 'membership', id: collection, projectId: projects[0].id, included: true });
  assert.deepEqual((await getLibrary(origin)).channels, saved.channels);
  assert.deepEqual((await getLibrary(origin)).favorites, [projects[0].id]);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), snapshot);
  await assert.rejects(() => changeLibrary({ ...request, requestId: randomUUID() }), /another window/);
});

test('channel references validate folders in the owner workspace and never rewrite folder organization', async () => {
  const id = randomUUID();
  await setAshHomeFolder({ sourceOrigin: origin, expectedRevision: 0, requestId: randomUUID(), command: { type: 'create', id, name: 'Channel folder', parentId: null } });
  const before = (await execute('SELECT payload FROM ash_home_folder_layouts')).rows[0].payload;
  const settings = { kind: 'folder' as const, id, name: '', status: 'paused' as const, url: '', focus: '' };
  await change({ type: 'channel', settings });
  assert.equal((await getLibrary(origin)).channels[0].id, id);
  assert.equal((await execute('SELECT payload FROM ash_home_folder_layouts')).rows[0].payload, before);
  await assert.rejects(() => change({ type: 'channel', settings: { ...settings, id: randomUUID() } }), /no longer/);
  await execute('DELETE FROM ash_home_folder_layouts');
  await change({ type: 'channel', settings: { ...settings, status: 'hidden' } });
  assert.equal((await getLibrary(origin)).channels[0].status, 'hidden');
});

test('legacy library data upgrades on read and invalid channel input leaves it unchanged', async () => {
  await change({ type: 'favorite', projectId: projects[0].id, favorite: true });
  const old = { revision: 1, favorites: [projects[0].id], collections: [] };
  await execute('UPDATE ash_project_libraries SET payload=?', [JSON.stringify(old)]);
  assert.deepEqual(await getLibrary(origin), { ...old, channels: [] });
  const settings = { kind: 'project' as const, id: projects[0].id, name: '', status: 'unknown' as const, url: 'https://youtube.com.evil.test/@Example', focus: '' };
  await assert.rejects(() => change({ type: 'channel', settings }));
  await assert.rejects(() => change({ type: 'channel', settings: { ...settings, url: '', id: randomUUID() } }), /no longer/);
  assert.equal((await execute('SELECT payload FROM ash_project_libraries')).rows[0].payload, JSON.stringify(old));
});
