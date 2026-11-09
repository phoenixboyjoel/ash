import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { TransactionMode } from '@libsql/client';
import { ashHomeFolderDatabase, createAshHomeFolderHandlers, getAshHomeFolderLayout, setAshHomeFolder } from '../src/lib/ash-home-folders';
import { entryIsArchived, folderIsArchived, folderBreadcrumbs, folderEntries } from '../src/lib/ash-home-folder-view';
import { ASH_HOME_FOLDER_DEPTH_LIMIT, ASH_HOME_FOLDER_LIMIT, type AshHomeFolderCommand, type AshHomeFolderLayout, type AshHomeFolderRequest } from '../src/lib/ash-home-folder-types';
import { getAshHomeView } from '../src/lib/ash-home';
import { applyCatalogObservation } from '../src/lib/ash-catalog-store';
import { claimAshTurn, daybookConversationId, finishAshTurn } from '../src/lib/ash-chat-store';
import { createDaybookSource, getDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { closeDatabase, db, execute, itemSchema, OWNER_ID } from '../src/lib/store';
import type { OrganizerItem } from '../src/lib/types';

const oldEnv = { ...process.env }, origin = 'https://folders.example.test', otherOrigin = 'https://foreign-folders.example.test';
const envKeys = ['NODE_ENV', 'VERCEL', 'APP_URL', 'DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'DAYBOOK_SOURCE_URL', 'DAYBOOK_SOURCE_TOKEN_FILE'] as const;
let directory: string, cookie: string, projects: OrganizerItem[];
const project = (title: string): OrganizerItem => ({ ...itemSchema.parse({ kind: 'project', title }), id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
function snapshot(source = origin): DaybookSnapshot {
  return { formatVersion: 1, generatedAt: new Date().toISOString(), source: { id: 'daybook', origin: source }, items: projects,
    settings: { displayName: 'Sample owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
}
async function seed(source = origin) {
  process.env.DAYBOOK_SOURCE_URL = source;
  await createDaybookSource({ readToken: async () => `ashd_${'a'.repeat(43)}`, fetch: async () => Response.json(snapshot(source)) }).refreshDaybookSource();
}
const request = (body: unknown, authenticated = true, browserOrigin = 'http://localhost:3047') => new Request('http://localhost:3047/api/daybook/home/folders', {
  method: 'POST', headers: { ...(authenticated ? { cookie } : {}), origin: browserOrigin, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const input = (command: AshHomeFolderCommand, expectedRevision: number, sourceOrigin = origin): AshHomeFolderRequest => ({ sourceOrigin, expectedRevision, requestId: randomUUID(), command });
async function change(command: AshHomeFolderCommand, sourceOrigin = origin) { return setAshHomeFolder(input(command, (await getAshHomeFolderLayout(sourceOrigin)).revision, sourceOrigin)); }
const create = (name: string, parentId: string | null = null, id = randomUUID()) => ({ type: 'create' as const, name, parentId, id });
const empty = (): AshHomeFolderLayout => ({ revision: 0, folders: [], placements: [], conversations: [] });
async function catalogChats(source = origin, keys: string[] = [randomUUID(), randomUUID()]) {
  await applyCatalogObservation(source, { formatVersion: 1, observedAt: new Date().toISOString(), sources: [], entries: [], chats: keys.map(id => ({ key: `codex:local:${id}`, source: 'codex', id,
    hostId: 'local', title: 'Observed conversation', summary: 'Observed metadata only', updatedAt: null, projectSourceKeys: [], cwd: null, url: `codex://threads/${id}`, pinned: false, available: true })) });
  return keys.map(key => `catalog:codex:local:${key}`);
}

test('Archive is created atomically, discoverable, replayable and reversible without changing source records', async () => {
  const group = create('Collection'), child = create('Nested', group.id); await change(group); await change(child);
  const [chatKey] = await catalogChats();
  await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: child.id, before: null });
  await change({ type: 'move', entry: { kind: 'chat', id: chatKey }, parentId: child.id, before: null });
  const sourceBefore = JSON.stringify((await getDaybookSource()).snapshot);
  const request = input({ type: 'archive', entry: { kind: 'folder', id: group.id } }, 4);
  let layout = await setAshHomeFolder(request), archive = layout.folders.find(folder => folder.disposition === 'archived')!;
  assert.equal(archive.name, 'Archive'); assert.equal(archive.parentId, null);
  assert.equal(entryIsArchived(layout, { kind: 'project', id: projects[0].id }), true);
  assert.equal(entryIsArchived(layout, { kind: 'chat', id: chatKey }), true);
  assert.equal(folderIsArchived(layout, child.id), true);
  assert.deepEqual(folderEntries(layout, (await getAshHomeView()).projects, null).map(entry => entry.id), [archive.id, projects[1].id]);
  assert.deepEqual(await setAshHomeFolder(request), layout);
  layout = await change({ type: 'archive', entry: { kind: 'project', id: projects[1].id } });
  assert.equal(layout.folders.filter(folder => folder.disposition === 'archived').length, 1);
  layout = await change({ type: 'restore', entry: { kind: 'folder', id: child.id } });
  assert.equal(layout.folders.find(folder => folder.id === child.id)!.parentId, null);
  assert.equal(entryIsArchived(layout, { kind: 'project', id: projects[0].id }), false);
  assert.equal(entryIsArchived(layout, { kind: 'chat', id: chatKey }), false);
  layout = await change({ type: 'move', entry: { kind: 'project', id: projects[1].id }, parentId: child.id, before: null });
  assert.equal(entryIsArchived(layout, { kind: 'project', id: projects[1].id }), false);
  closeDatabase(); assert.deepEqual(await getAshHomeFolderLayout(origin), layout);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), sourceBefore);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_turns')).rows[0].count), 0);
  await seed(otherOrigin); await assert.rejects(() => setAshHomeFolder(request), /connection changed/);
  assert.deepEqual(await getAshHomeFolderLayout(otherOrigin), empty());
});

test('protected Archive cannot be forged, renamed, moved, nested or removed, even when empty', async () => {
  const normal = create('Archive'); await change(normal);
  assert.equal(folderIsArchived(await getAshHomeFolderLayout(origin), normal.id), false);
  let layout = await change({ type: 'archive', entry: { kind: 'project', id: projects[0].id } });
  const archive = layout.folders.find(folder => folder.disposition === 'archived')!;
  const root = folderEntries(layout, (await getAshHomeView()).projects, null);
  assert.deepEqual(root.slice(0, 2).map(entry => entry.id), [normal.id, archive.id]);
  for (const command of [
    { ...create('Archive'), disposition: 'archived' },
    { type: 'rename', id: normal.id, name: 'Archive', disposition: 'archived' },
    { type: 'rename', id: archive.id, name: 'Changed' },
    { type: 'rename', id: archive.id, name: 'Archive', disposition: 'normal' },
    { type: 'move', entry: { kind: 'folder', id: archive.id }, parentId: normal.id, before: null },
    { type: 'move', entry: { kind: 'folder', id: archive.id }, parentId: null, before: null },
    { type: 'archive', entry: { kind: 'folder', id: archive.id } },
    { type: 'restore', entry: { kind: 'folder', id: archive.id } },
    { type: 'archive', entry: { kind: 'chat', id: 'ash-home' } },
    { type: 'archive', entry: { kind: 'project', id: randomUUID() } },
    { type: 'restore', entry: { kind: 'project', id: projects[1].id } },
  ]) await assert.rejects(() => change(command as AshHomeFolderCommand));
  assert.deepEqual(await getAshHomeFolderLayout(origin), layout);
  layout = await change({ type: 'restore', entry: { kind: 'project', id: projects[0].id } });
  await assert.rejects(() => change({ type: 'remove', id: archive.id }), /protected/);
  assert.deepEqual(await getAshHomeFolderLayout(origin), layout);
});

test('archive handles count/depth limits atomically and restores dormant saved project references', async () => {
  const first = create('Root'); await change(first); let parent = first.id;
  for (let level = 1; level < ASH_HOME_FOLDER_DEPTH_LIMIT; level++) { const child = create(`Depth ${level}`, parent); await change(child); parent = child.id; }
  const before = await getAshHomeFolderLayout(origin);
  await assert.rejects(() => change({ type: 'archive', entry: { kind: 'folder', id: first.id } }), /nested up to/);
  assert.deepEqual(await getAshHomeFolderLayout(origin), before);
  const remembered = projects[0];
  await change({ type: 'archive', entry: { kind: 'project', id: remembered.id } });
  projects = [projects[1]]; await seed();
  const restored = await change({ type: 'restore', entry: { kind: 'project', id: remembered.id } });
  assert.equal(restored.placements.find(value => value.projectId === remembered.id)!.parentId, null);
  await execute('DELETE FROM ash_home_folder_layouts'); await execute('DELETE FROM ash_home_folder_requests');
  const full = { ...empty(), revision: 1, folders: Array.from({ length: ASH_HOME_FOLDER_LIMIT }, (_, position) => ({ id: randomUUID(), name: `Group ${position}`, parentId: null, position })) };
  await execute('INSERT INTO ash_home_folder_layouts(owner_id,source_origin,revision,payload,updated_at) VALUES(?,?,?,?,?)', [OWNER_ID, origin, 1, JSON.stringify(full), new Date().toISOString()]);
  await assert.rejects(() => change({ type: 'archive', entry: { kind: 'project', id: projects[0].id } }), /up to 200/);
  assert.deepEqual(await getAshHomeFolderLayout(origin), full);
});

test('on-hold folder intent is explicit, revisioned and retained by legacy renames', async () => {
  const folder = create('Ordinary label');
  let layout = await change({ ...folder, disposition: 'on_hold' });
  assert.equal(layout.folders[0].disposition, 'on_hold');
  layout = await change({ type: 'rename', id: folder.id, name: 'Another label' });
  assert.equal(layout.folders[0].disposition, 'on_hold');
  layout = await change({ type: 'rename', id: folder.id, name: 'On hold in name only', disposition: 'normal' });
  assert.equal(layout.folders[0].disposition, 'normal');
  assert.equal(layout.revision, 3);
  await assert.rejects(setAshHomeFolder(input({ type: 'rename', id: folder.id, name: 'Invalid', disposition: 'paused' as never }, 3)));
  assert.equal((await getAshHomeFolderLayout(origin)).revision, 3);
  assert.deepEqual((await getDaybookSource()).snapshot?.items, snapshot().items);
});
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-folder-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'folders.db').replaceAll('\\', '/')}`, APP_URL: 'http://localhost:3047',
    SESSION_SECRET: 'folder-test-only-session-secret-at-least32', SETUP_TOKEN: 'folder-test-only-setup-token', DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'token') });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'folder-test-only-password'));
  await getDaybookSource(); await ashHomeFolderDatabase();
});
beforeEach(async () => {
  process.env.DAYBOOK_SOURCE_URL = origin;
  await (await db()).batch(['ash_home_folder_layouts', 'ash_home_folder_requests', 'daybook_items', 'daybook_source_state', 'daybook_source_schedule', 'ash_catalog_state', 'ash_catalog_entries', 'ash_catalog_keys', 'ash_catalog_chats', 'ash_turns'].map(table => `DELETE FROM ${table}`), 'write');
  projects = [project('Zulu'), project('Amber')]; await seed();
});
after(async () => {
  closeDatabase(); for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('folder endpoint authenticates and checks same-origin before reaching the service', async () => {
  let writes = 0;
  const handlers = createAshHomeFolderHandlers(async () => { writes++; return empty(); });
  assert.equal((await handlers.POST(request({}, false))).status, 401);
  assert.equal((await handlers.POST(request({}, true, 'https://foreign.test'))).status, 403);
  assert.equal(writes, 0);
  assert.equal((await handlers.POST(request({}))).status, 200); assert.equal(writes, 1);
  await assert.rejects(() => setAshHomeFolder(input(create('Folder'), 0), 'foreign-owner'), /Unknown owner/);
  await assert.rejects(() => setAshHomeFolder(input(create('Folder'), 0, otherOrigin)), /connection changed/);
  assert.deepEqual(await getAshHomeFolderLayout(origin), empty());
});

test('create, nest, rename, move, reorder and empty removal persist without changing projects or chat identities', async () => {
  const sourceBefore = JSON.stringify((await getDaybookSource()).snapshot), first = create('Channels'), nested = create('Channel', first.id);
  let layout = await change(first); layout = await change(nested);
  assert.deepEqual(folderBreadcrumbs(layout, nested.id).map(folder => folder.name), ['Channels', 'Channel']);
  layout = await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: nested.id, before: null });
  layout = await change({ type: 'rename', id: first.id, name: '  AI channels  ' });
  assert.equal(layout.folders[0].name, 'AI channels');
  layout = await change({ type: 'move', entry: { kind: 'folder', id: first.id }, parentId: null, before: { kind: 'project', id: projects[1].id } });
  let home = await getAshHomeView();
  assert.deepEqual(folderEntries(home.folderLayout, home.projects, null).map(entry => entry.id), [first.id, projects[1].id]);
  assert.deepEqual(folderEntries(home.folderLayout, home.projects, nested.id).map(entry => entry.id), [projects[0].id]);
  await assert.rejects(() => change({ type: 'remove', id: nested.id }), /Move the contents out/);
  layout = await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: null, before: { kind: 'project', id: projects[1].id } });
  layout = await change({ type: 'remove', id: nested.id });
  closeDatabase(); home = await getAshHomeView(); assert.deepEqual(home.folderLayout, layout);
  assert.deepEqual(folderEntries(layout, home.projects, null).map(entry => entry.id), [first.id, projects[0].id, projects[1].id]);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), sourceBefore);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM items')).rows[0].count), 0);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_turns')).rows[0].count), 0);
});

test('mixed folders contain existing chats and projects; returning a chat to Home clears only its placement', async () => {
  const [chatKey, otherChatKey] = await catalogChats(), group = create('Channels');
  await change(group);
  await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: group.id, before: null });
  let layout = await change({ type: 'move', entry: { kind: 'chat', id: chatKey }, parentId: group.id, before: { kind: 'project', id: projects[0].id } });
  let home = await getAshHomeView();
  assert.deepEqual(folderEntries(layout, home.projects, group.id, home.chats).map(entry => entry.kind), ['chat', 'project']);
  assert.equal(folderEntries(layout, home.projects, null, home.chats).some(entry => entry.kind === 'chat'), false);
  assert.equal(layout.conversations.some(value => value.chatKey === otherChatKey), false);
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'chat', id: 'catalog:forged' }, parentId: group.id, before: null }), /not in the current/);
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'chat', id: `ash-project:${projects[0].id}` }, parentId: group.id, before: null }), /not in the current/);
  layout = await change({ type: 'move', entry: { kind: 'chat', id: 'ash-home' }, parentId: group.id, before: { kind: 'chat', id: chatKey } });
  assert.deepEqual(layout.conversations.map(value => value.chatKey).sort(), [chatKey, 'ash-home'].sort());
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'chat', id: chatKey }, parentId: null, before: { kind: 'project', id: projects[1].id } }), /without a folder position/);
  layout = await change({ type: 'move', entry: { kind: 'chat', id: chatKey }, parentId: null, before: null });
  assert.deepEqual(layout.conversations.map(value => value.chatKey), ['ash-home']);
  closeDatabase(); home = await getAshHomeView(); assert.equal(home.chats.some(chat => chat.key === chatKey), true);
  assert.deepEqual(home.folderLayout, layout);
});

test('cycles, self-parenting, deep subtrees and malformed names are rejected atomically', async () => {
  const root = create('Root'), child = create('Child', root.id); await change(root); await change(child);
  const before = await getAshHomeFolderLayout(origin);
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'folder', id: root.id }, parentId: child.id, before: null }), /inside itself/);
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'folder', id: root.id }, parentId: root.id, before: null }), /inside itself/);
  await assert.rejects(() => change(create('   ')), /Too small/);
  await assert.rejects(() => change(create('Line\nbreak')), /single-line/);
  await assert.rejects(() => change(create('a'.repeat(81))), /Too big/);
  assert.deepEqual(await getAshHomeFolderLayout(origin), before);
  let current = child.id;
  for (let depth = 3; depth <= ASH_HOME_FOLDER_DEPTH_LIMIT; depth++) { const next = create(`Level ${depth}`, current); await change(next); current = next.id; }
  await assert.rejects(() => change(create('Too deep', current)), /nested up to/);
  const separate = create('Separate'); await change(separate);
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'folder', id: root.id }, parentId: separate.id, before: null }), /nested up to/);
});

test('compare-and-swap prevents competing changes and accepted replay is durable with an exact input match', async () => {
  const first = input(create('First'), 0), competitor = input(create('Competitor'), 0);
  const outcomes = await Promise.allSettled([setAshHomeFolder(first), setAshHomeFolder(competitor)]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  const accepted = outcomes[0].status === 'fulfilled' ? first : competitor;
  const receipt = await setAshHomeFolder(accepted);
  assert.equal(receipt.revision, 1);
  await change(create('Second'));
  closeDatabase(); assert.deepEqual(await setAshHomeFolder(accepted), receipt);
  assert.equal((await getAshHomeFolderLayout(origin)).revision, 2);
  await assert.rejects(() => setAshHomeFolder({ ...accepted, command: create('Altered') }), /identifier/);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_home_folder_requests')).rows[0].count), 2);
  const same = input(create('Concurrent replay'), 2);
  const replayed = await Promise.all([setAshHomeFolder(same), setAshHomeFolder(same)]);
  assert.deepEqual(replayed[0], replayed[1]); assert.equal((await getAshHomeFolderLayout(origin)).revision, 3);
});

test('source isolation applies to accepted replays and conversation references as well as new changes', async () => {
  const [oldChat] = await catalogChats(), first = input(create('Original'), 0); await setAshHomeFolder(first);
  await seed(otherOrigin); const foreignGroup = create('Other source'); await change(foreignGroup, otherOrigin);
  await assert.rejects(() => setAshHomeFolder(first), /connection changed/);
  await assert.rejects(() => setAshHomeFolder({ ...first, sourceOrigin: otherOrigin }), /identifier/);
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'chat', id: oldChat }, parentId: foreignGroup.id, before: null }, otherOrigin), /not in the current/);
  assert.equal((await getAshHomeFolderLayout(otherOrigin)).folders[0].name, 'Other source');
  assert.equal((await getAshHomeFolderLayout(origin)).folders[0].name, 'Original');
});

test('saved local project conversations are grouped by their existing exact source identity without creating a turn', async () => {
  const identity = daybookConversationId(origin, projects[0].id);
  const claimed = await claimAshTurn({ requestId: randomUUID(), projectId: identity, projectSource: { origin, projectId: projects[0].id },
    message: 'Fixture discussion only', contextSnapshot: '', contextGeneratedAt: new Date().toISOString() });
  await finishAshTurn(claimed.turn, 'Fixture reply only', 'completed', null);
  const chatKey = `ash-project:${projects[0].id}`, group = create('Saved discussions'); await change(group);
  const layout = await change({ type: 'move', entry: { kind: 'chat', id: chatKey }, parentId: group.id, before: null });
  const home = await getAshHomeView();
  assert.deepEqual(folderEntries(layout, home.projects, group.id, home.chats).map(entry => entry.id), [chatKey]);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_turns')).rows[0].count), 1);
  assert.equal((await execute('SELECT project_id FROM ash_turns')).rows[0].project_id, identity);
  await seed(otherOrigin); const foreignGroup = create('Separate source'); await change(foreignGroup, otherOrigin);
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'chat', id: chatKey }, parentId: foreignGroup.id, before: null }, otherOrigin), /not in the current/);
});

test('project refresh preserves placement and identity, missing entries stay dormant and new projects append', async () => {
  const group = create('Later'); await change(group);
  let layout = await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: group.id, before: null });
  const remembered = projects[0], homeProject = projects[1]; projects = [homeProject]; await seed();
  let home = await getAshHomeView(); assert.deepEqual(home.folderLayout, layout);
  assert.deepEqual(folderEntries(layout, home.projects, group.id), []);
  await assert.rejects(() => change({ type: 'remove', id: group.id }), /temporarily unavailable/);
  await assert.rejects(() => change({ type: 'move', entry: { kind: 'project', id: remembered.id }, parentId: null, before: null }), /not in the current/);
  const late = project('New late'), early = project('A new early');
  projects = [{ ...remembered, title: 'Renamed', status: 'archived' }, homeProject, late, early]; await seed();
  home = await getAshHomeView(); assert.deepEqual(home.folderLayout, layout);
  assert.deepEqual(folderEntries(layout, home.projects, group.id).map(entry => entry.id), [remembered.id]);
  assert.deepEqual(folderEntries(layout, home.projects, null).map(entry => entry.id), [homeProject.id, group.id, early.id, late.id]);
  layout = await change({ type: 'rename', id: group.id, name: 'Come back later' });
  assert.deepEqual(folderEntries(layout, home.projects, null).map(entry => entry.id), [homeProject.id, group.id, early.id, late.id]);
});

test('missing conversations keep their placement without leaking another source or allowing group removal', async () => {
  const [chatKey] = await catalogChats(), group = create('Channel'); await change(group);
  const layout = await change({ type: 'move', entry: { kind: 'chat', id: chatKey }, parentId: group.id, before: null });
  await execute('DELETE FROM ash_catalog_chats WHERE source_origin=?', [origin]);
  let home = await getAshHomeView(); assert.deepEqual(home.folderLayout, layout);
  assert.deepEqual(folderEntries(layout, home.projects, group.id, home.chats), []);
  await assert.rejects(() => change({ type: 'remove', id: group.id }), /temporarily unavailable/);
  await catalogChats(origin, [chatKey.slice('catalog:codex:local:'.length)]);
  home = await getAshHomeView(); assert.deepEqual(folderEntries(layout, home.projects, group.id, home.chats).map(entry => entry.id), [chatKey]);
});

test('forged projects, foreign folders, invalid before-targets and self-anchors cannot mutate the layout', async () => {
  const group = create('Group'); await change(group);
  await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: group.id, before: null });
  const before = await getAshHomeFolderLayout(origin);
  for (const command of [
    { type: 'move', entry: { kind: 'project', id: randomUUID() }, parentId: null, before: null },
    { type: 'move', entry: { kind: 'project', id: projects[1].id }, parentId: randomUUID(), before: null },
    { type: 'move', entry: { kind: 'project', id: projects[1].id }, parentId: null, before: { kind: 'project', id: projects[0].id } },
    { type: 'move', entry: { kind: 'project', id: projects[1].id }, parentId: null, before: { kind: 'project', id: projects[1].id } },
  ] as AshHomeFolderCommand[]) await assert.rejects(() => change(command));
  assert.deepEqual(await getAshHomeFolderLayout(origin), before);
});

test('a source switch between the read and write transaction rejects rather than updating the old layout', async () => {
  const client = await ashHomeFolderDatabase(), original = client.transaction.bind(client);
  client.transaction = async (mode?: TransactionMode) => {
    await client.execute({ sql: 'UPDATE daybook_source_state SET source_origin=? WHERE owner_id=?', args: [otherOrigin, OWNER_ID] });
    return original(mode);
  };
  try { await assert.rejects(() => setAshHomeFolder(input(create('Racing'), 0)), /connection changed/); }
  finally { client.transaction = original; }
  assert.deepEqual(await getAshHomeFolderLayout(origin), empty());
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_home_folder_requests')).rows[0].count), 0);
});

test('a configuration switch during the write rolls back both layout and receipt', async () => {
  const client = await ashHomeFolderDatabase(), original = client.transaction.bind(client);
  client.transaction = async (mode?: TransactionMode) => {
    const tx = await original(mode), execute = tx.execute.bind(tx);
    tx.execute = async statement => {
      const result = await execute(statement);
      if (typeof statement !== 'string' && statement.sql.startsWith('INSERT INTO ash_home_folder_requests')) process.env.DAYBOOK_SOURCE_URL = otherOrigin;
      return result;
    };
    return tx;
  };
  try { await assert.rejects(() => setAshHomeFolder(input(create('Racing'), 0)), /connection changed/); }
  finally { client.transaction = original; process.env.DAYBOOK_SOURCE_URL = origin; }
  assert.deepEqual(await getAshHomeFolderLayout(origin), empty());
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_home_folder_requests')).rows[0].count), 0);
});

test('folder count bound and malformed persisted data fail without replacing the saved copy', async () => {
  const layout: AshHomeFolderLayout = { ...empty(), revision: 1, folders: Array.from({ length: ASH_HOME_FOLDER_LIMIT }, (_, position) => ({ id: randomUUID(), name: `Group ${position}`, parentId: null, position })) };
  await execute('INSERT INTO ash_home_folder_layouts(owner_id,source_origin,revision,payload,updated_at) VALUES(?,?,?,?,?)', [OWNER_ID, origin, 1, JSON.stringify(layout), new Date().toISOString()]);
  await assert.rejects(() => change(create('One too many')), /up to 200/);
  assert.deepEqual(await getAshHomeFolderLayout(origin), layout);
  const corrupt = '{retained evidence';
  await execute('UPDATE ash_home_folder_layouts SET payload=? WHERE owner_id=?', [corrupt, OWNER_ID]);
  await assert.rejects(() => getAshHomeFolderLayout(origin), /kept unchanged/);
  await assert.rejects(() => setAshHomeFolder(input(create('No overwrite'), 1)), /kept unchanged/);
  assert.equal((await execute('SELECT payload FROM ash_home_folder_layouts')).rows[0].payload, corrupt);
});
