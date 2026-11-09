import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { TransactionMode } from '@libsql/client';
import { ashMemoryOrganizationSchema, buildAshMemoryOrganization, organizationConversationId, organizationFolderPath, organizationLocation, type AshMemoryOrganization } from '../src/lib/ash-memory-organization';
import { ashMemorySnapshotSchema, type AshMemorySnapshot } from '../src/lib/ash-memory-snapshot';
import { buildAshMemoryContext, createAshMemory, exportAshMemorySnapshot, getAshMemoryView } from '../src/lib/ash-memory';
import { ashHomeFolderDatabase, getAshHomeFolderLayout, setAshHomeFolder } from '../src/lib/ash-home-folders';
import type { AshHomeFolderCommand, AshHomeFolderLayout } from '../src/lib/ash-home-folder-types';
import { applyCatalogObservation } from '../src/lib/ash-catalog-store';
import { createDaybookSource, getDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { closeDatabase, db, execute, itemSchema, OWNER_ID } from '../src/lib/store';
import type { OrganizerItem } from '../src/lib/types';

const oldEnv = { ...process.env }, origin = 'https://organization.example.test', other = 'https://other-organization.example.test';
const keys = ['NODE_ENV', 'VERCEL', 'APP_URL', 'DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'DAYBOOK_SOURCE_URL', 'DAYBOOK_SOURCE_TOKEN_FILE', 'ASH_CATALOG_ENABLED'] as const;
let directory: string, projects: OrganizerItem[];
const stamp = '2026-10-27T19:00:00.000Z';
const item = (title: string): OrganizerItem => ({ ...itemSchema.parse({ kind: 'project', title, nextAction: 'Review one saved idea.' }), id: randomUUID(), createdAt: stamp, updatedAt: stamp });
const emptyLayout = (): AshHomeFolderLayout => ({ revision: 0, folders: [], placements: [], conversations: [] });
const emptyOrganization = (): AshMemoryOrganization => ({ revision: 0, updatedAt: null, folders: [], projects: [], conversations: [], coverage: { complete: true, folders: 0, projects: 0, conversations: 0 } });
const baseSnapshot = (organization?: AshMemoryOrganization): AshMemorySnapshot => ({ formatVersion: 1, sourceOrigin: origin, sourceSnapshot: { generatedAt: stamp, fetchedAt: stamp }, projects: [], entries: [], discussions: [], ...(organization ? { organization } : {}), coverage: { complete: true, projects: 0, entries: 0, discussions: 0 } });
function snapshot(source = origin): DaybookSnapshot {
  return { formatVersion: 1, generatedAt: stamp, source: { id: 'daybook', origin: source }, items: projects,
    settings: { displayName: 'Sample owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
}
async function seed(source = origin) {
  process.env.DAYBOOK_SOURCE_URL = source;
  await createDaybookSource({ readToken: async () => `ashd_${'a'.repeat(43)}`, fetch: async () => Response.json(snapshot(source)) }).refreshDaybookSource();
}
const folder = (name: string, parentId: string | null = null, disposition?: 'normal' | 'on_hold') => ({ type: 'create' as const, id: randomUUID(), name, parentId, ...(disposition ? { disposition } : {}) });
const change = async (command: AshHomeFolderCommand, sourceOrigin = origin) => setAshHomeFolder({ sourceOrigin, command, expectedRevision: (await getAshHomeFolderLayout(sourceOrigin)).revision, requestId: randomUUID() });
const exported = (sourceOrigin = origin) => exportAshMemorySnapshot({ sourceOrigin, projects, sourceGeneratedAt: stamp, sourceFetchedAt: stamp });
const records = (text: string) => text.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
async function catalogChat(title: string, sourceOrigin = origin, id = randomUUID()) {
  const key = `codex:local:${id}`;
  await applyCatalogObservation(sourceOrigin, { formatVersion: 1, observedAt: stamp, sources: [], entries: [], chats: [{ key, source: 'codex', id, hostId: 'private-host', title,
    summary: 'PRIVATE-SUMMARY-DO-NOT-EXPORT', updatedAt: stamp, projectSourceKeys: [], cwd: 'C:\\Private\\Path', url: `codex://threads/${id}`, pinned: false, available: true }] });
  return `catalog:${key}`;
}
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-memory-organization-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'test.db').replaceAll('\\', '/')}`, APP_URL: 'http://localhost:3047',
    DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'token'), ASH_CATALOG_ENABLED: '0' });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await getDaybookSource(); await ashHomeFolderDatabase(); await getAshMemoryView({ sourceOrigin: origin, projects: [] });
});
beforeEach(async () => {
  process.env.DAYBOOK_SOURCE_URL = origin;
  await (await db()).batch(['ash_home_folder_layouts', 'ash_home_folder_requests', 'daybook_items', 'daybook_source_state', 'daybook_source_schedule', 'ash_catalog_state', 'ash_catalog_entries', 'ash_catalog_keys', 'ash_catalog_chats', 'ash_turns', 'ash_memories', 'ash_memory_exclusions', 'ash_memory_projects'].map(table => `DELETE FROM ${table}`), 'write');
  projects = [item('Channel project'), item('Other project')]; await seed();
});
after(async () => {
  closeDatabase(); for (const key of keys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('portable extension distinguishes unsupported organization from a complete known-empty map', () => {
  const legacy = ashMemorySnapshotSchema.parse(baseSnapshot()); assert.equal(Object.hasOwn(legacy, 'organization'), false);
  const known = ashMemorySnapshotSchema.parse(baseSnapshot(emptyOrganization())); assert.deepEqual(known.organization, emptyOrganization());
  assert.equal(ashMemorySnapshotSchema.safeParse({ ...known, organization: { ...known.organization, rawChatKey: 'private' } }).success, false);
});

test('archive stays in the complete export and explicit recall but not automatic project selection', async () => {
  projects[0].title = 'Copper lighthouse'; await seed();
  const group = folder('Copper collection', null, 'on_hold'); await change(group);
  await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: group.id, before: null });
  const knowledge = await createAshMemory({ sourceOrigin: origin, projects, id: randomUUID(), projectId: projects[0].id, text: 'Owner knowledge remains available.' });
  const before = (await exported()).snapshot;
  await change({ type: 'archive', entry: { kind: 'folder', id: group.id } });
  const snapshot = (await exported()).snapshot, organization = snapshot.organization!;
  const location = organizationLocation(organization, group.id.toUpperCase());
  assert.equal(location.archived, true); assert.equal(location.onHold, true);
  assert.deepEqual(snapshot.projects, before.projects); assert.deepEqual(snapshot.entries, before.entries);
  const auto = await buildAshMemoryContext({ sourceOrigin: origin, projects, query: 'What should I work on next?' });
  assert.equal(records(auto.text).some(record => record.type === 'current_project' && record.projectId === projects[0].id), false);
  assert.equal(records(auto.text).some(record => record.type === 'folder_group' && record.archived), false);
  assert.ok(records(auto.text).some(record => record.type === 'owner_memory' && record.id === knowledge.id && record.archivedProject));
  for (const request of [{ query: 'Copper lighthouse' }, { query: projects[0].id }, { query: '', projectId: projects[0].id }, { query: 'Show archived projects' }]) {
    const context = await buildAshMemoryContext({ sourceOrigin: origin, projects, ...request });
    const project = records(context.text).find(record => record.type === 'current_project' && record.projectId === projects[0].id);
    assert.equal(project?.organization.archived, true); assert.equal(project?.organization.onHold, true); assert.ok(context.text.length <= 4800);
  }
  await change({ type: 'restore', entry: { kind: 'folder', id: group.id } });
  const restored = await buildAshMemoryContext({ sourceOrigin: origin, projects, query: '' });
  assert.equal(records(restored.text).find(record => record.projectId === projects[0].id)?.organization.archived, false);
});

test('portable Archive is unique, named exactly Archive and root-only; labels alone are ordinary organization', () => {
  const archive = { id: randomUUID(), name: 'Archive', parentId: null, position: 0, disposition: 'archived' as const };
  const map = { ...emptyOrganization(), folders: [archive], coverage: { complete: true as const, folders: 1, projects: 0, conversations: 0 } };
  assert.equal(ashMemoryOrganizationSchema.safeParse(map).success, true);
  assert.equal(ashMemoryOrganizationSchema.safeParse({ ...map, folders: [{ ...archive, name: 'Other' }] }).success, false);
  assert.equal(ashMemoryOrganizationSchema.safeParse({ ...map, folders: [{ ...archive, parentId: archive.id }] }).success, false);
  assert.equal(ashMemoryOrganizationSchema.safeParse({ ...map, folders: [archive, { ...archive, id: randomUUID(), position: 1 }], coverage: { ...map.coverage, folders: 2 } }).success, false);
  assert.equal(organizationLocation({ ...map, folders: [{ ...archive, disposition: 'normal' }] }, archive.id).archived, false);
});

test('organization schema rejects malformed coverage, alias identities, parents, mixed positions, cycles and deep trees', () => {
  const a = randomUUID(), b = randomUUID();
  const map: AshMemoryOrganization = { ...emptyOrganization(), revision: 1, updatedAt: stamp,
    folders: [{ id: a, name: 'Parent', parentId: null, position: 0, disposition: 'normal' }, { id: b, name: 'Child', parentId: a, position: 0, disposition: 'normal' }],
    coverage: { complete: true, folders: 2, projects: 0, conversations: 0 } };
  assert.equal(ashMemoryOrganizationSchema.safeParse(map).success, true);
  const invalid = [
    { ...map, coverage: { ...map.coverage, folders: 1 } },
    { ...map, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...map, folders: [{ ...map.folders[0], name: 'Line\nbreak' }, map.folders[1]] },
    { ...map, folders: [map.folders[0], { ...map.folders[1], id: a.toUpperCase() }] },
    { ...map, folders: [map.folders[0], { ...map.folders[1], parentId: randomUUID() }] },
    { ...map, folders: [{ ...map.folders[0], parentId: b }, map.folders[1]] },
    { ...map, projects: [{ projectId: randomUUID(), parentId: a, position: 0, title: 'Conflicting mixed position', available: false }], coverage: { ...map.coverage, projects: 1 } },
  ];
  for (const value of invalid) assert.equal(ashMemoryOrganizationSchema.safeParse(value).success, false);
  const chain: AshMemoryOrganization['folders'] = [];
  for (let level = 0; level < 9; level++) chain.push({ id: randomUUID(), name: `Level ${level}`, parentId: chain.at(-1)?.id ?? null, position: 0, disposition: 'normal' });
  assert.equal(ashMemoryOrganizationSchema.safeParse({ ...emptyOrganization(), folders: chain, coverage: { complete: true, folders: 9, projects: 0, conversations: 0 } }).success, false);
});

test('available organization projects must exactly cover current snapshot projects', () => {
  const p = projects[0], saved = { id: p.id, title: p.title, status: p.status, nextAction: p.nextAction, updatedAt: p.updatedAt };
  const map = buildAshMemoryOrganization({ layout: emptyLayout(), updatedAt: null, sourceOrigin: origin, projects: [p], conversations: new Map() });
  const valid = { ...baseSnapshot(map), projects: [saved], coverage: { complete: true, projects: 1, entries: 0, discussions: 0 } };
  assert.equal(ashMemorySnapshotSchema.safeParse(valid).success, true);
  assert.equal(ashMemorySnapshotSchema.safeParse({ ...valid, organization: emptyOrganization() }).success, false);
  assert.equal(ashMemorySnapshotSchema.safeParse({ ...valid, organization: { ...map, projects: [{ ...map.projects[0], available: false }] } }).success, false);
  assert.equal(ashMemorySnapshotSchema.safeParse(baseSnapshot(map)).success, false);
});

test('conversation identity is deterministic, source scoped, and exported metadata never includes raw keys or transport fields', async () => {
  const key = await catalogChat('Channel conversation'), group = folder('Channel'); await change(group);
  await change({ type: 'move', entry: { kind: 'chat', id: key }, parentId: group.id, before: null });
  const report = await exported(), organization = report.snapshot.organization!;
  assert.equal(organization.conversations[0].id, createHash('sha256').update(JSON.stringify(['ash-folder-conversation-v1', origin, key])).digest('hex'));
  assert.notEqual(organizationConversationId(origin, key), organizationConversationId(other, key));
  assert.equal(organization.conversations[0].title, 'Channel conversation');
  assert.equal(organization.conversations[0].available, true);
  assert.doesNotMatch(JSON.stringify(organization), /catalog:|codex:\/\/|private-host|PRIVATE-SUMMARY|Private|cwd|url|hostId|rawChatKey/);
  closeDatabase(); assert.equal((await exported()).contentHash, report.contentHash);
});

test('rename, move, explicit hold inheritance and empty deletion change organization without changing canonical project state', async () => {
  const parent = folder('Channels'), child = folder('Nested channel', parent.id), hold = folder('Come back later', null, 'on_hold');
  await change(parent); await change(child); await change(hold);
  await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: child.id, before: null });
  const before = await exported();
  await change({ type: 'rename', id: parent.id, name: 'Renamed channels' });
  const renamed = await exported(); assert.notEqual(renamed.contentHash, before.contentHash);
  assert.deepEqual(organizationFolderPath(renamed.snapshot.organization!, child.id).map(folder => folder.name), ['Renamed channels', 'Nested channel']);
  await change({ type: 'move', entry: { kind: 'folder', id: child.id }, parentId: hold.id, before: null });
  const moved = await exported(); assert.equal(organizationLocation(moved.snapshot.organization!, child.id).onHold, true);
  assert.deepEqual(moved.snapshot.projects, before.snapshot.projects);
  await change({ type: 'remove', id: parent.id });
  const removed = await exported(); assert.equal(removed.snapshot.organization!.folders.some(folder => folder.id === parent.id), false);
  assert.deepEqual(removed.snapshot.projects, before.snapshot.projects);
  await change({ type: 'rename', id: hold.id, name: 'Come back later', disposition: 'normal' });
  assert.equal(organizationLocation((await exported()).snapshot.organization!, child.id).onHold, false);
});

test('temporarily missing project and conversation references retain location and are explicitly unavailable', async () => {
  const key = await catalogChat('Observed chat'), group = folder('Keep place'); await change(group);
  await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: group.id, before: null });
  await change({ type: 'move', entry: { kind: 'chat', id: key }, parentId: group.id, before: null });
  const previous = await exported(), absent = projects.shift()!; await seed();
  await execute('DELETE FROM ash_catalog_chats WHERE owner_id=? AND source_origin=?', [OWNER_ID, origin]);
  const missing = (await exported()).snapshot.organization!;
  assert.equal(missing.projects.find(project => project.projectId === absent.id)?.available, false);
  assert.equal(missing.projects.find(project => project.projectId === absent.id)?.title, absent.title);
  assert.deepEqual(missing.conversations[0], { ...previous.snapshot.organization!.conversations[0], title: 'Unavailable conversation', source: 'unknown', available: false, updatedAt: null });
  projects.push(absent); await seed();
  const restored = (await exported()).snapshot.organization!;
  assert.equal(restored.projects.find(project => project.projectId === absent.id)?.available, true);
  assert.equal(restored.projects.find(project => project.projectId === absent.id)?.parentId, group.id);
});

test('organization exports only the selected source; local-only memory keeps the extension absent', async () => {
  const privateGroup = folder('Only first source'); await change(privateGroup); const first = await exported();
  const second = await exported(other); assert.equal(second.snapshot.organization!.folders.length, 0);
  assert.doesNotMatch(second.serialized, /Only first source/);
  assert.equal(second.snapshot.organization!.revision, 0);
  const local = await exported('local'); assert.equal(Object.hasOwn(local.snapshot, 'organization'), false);
  await assert.rejects(exportAshMemorySnapshot({ sourceOrigin: origin, projects, sourceGeneratedAt: stamp, sourceFetchedAt: stamp }, 'foreign-owner'), /Unknown owner/);
  assert.equal((await exported()).contentHash, first.contentHash);
});

test('folder map is read inside the export read transaction and makes no writes there', async () => {
  await change(folder('Read snapshot'));
  const client = await db(), original = client.transaction.bind(client); let readMap = false;
  client.transaction = async (mode?: TransactionMode) => {
    assert.equal(mode, 'read');
    const tx = await original(mode), execute = tx.execute.bind(tx);
    tx.execute = async statement => {
      const sql = typeof statement === 'string' ? statement : statement.sql;
      assert.doesNotMatch(sql, /^(?:INSERT|UPDATE|DELETE|CREATE|ALTER)/i);
      if (sql.includes('ash_home_folder_layouts')) readMap = true;
      return execute(statement);
    };
    return tx;
  };
  try { await exported(); } finally { client.transaction = original; }
  assert.equal(readMap, true);
});

test('group recall includes chat-only channels, project location and inherited hold within the existing budget', async () => {
  const root = folder('AI YouTube Channels'), a = folder('Shonen Ruckus', root.id), b = folder('Stream Sideways', root.id), c = folder('ChaosCheckpoint', root.id), hold = folder('On hold / Come back later', null, 'on_hold');
  for (const group of [root, a, b, c, hold]) await change(group);
  for (const [group, title] of [[a, 'Shonen Ruckus'], [b, 'Stream Sideways'], [c, 'ChaosCheckpoint']] as const) {
    const key = await catalogChat(title); await change({ type: 'move', entry: { kind: 'chat', id: key }, parentId: group.id, before: null });
  }
  await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: a.id, before: null });
  await createAshMemory({ sourceOrigin: origin, projects, id: randomUUID(), text: 'Owner correction: only suggest a small next step.' });
  const context = await buildAshMemoryContext({ sourceOrigin: origin, projects, query: 'What is in AI YouTube Channels?' });
  assert.ok(context.text.length <= 4800);
  const selected = records(context.text), groups = selected.filter(record => record.type === 'folder_group');
  assert.deepEqual(groups.map(record => record.name).sort(), [root.name, a.name, b.name, c.name].sort());
  assert.equal(groups.find(record => record.name === b.name).conversations[0].title, b.name);
  assert.equal(groups.find(record => record.name === c.name).coverage.projects, 0);
  const projectRecord = selected.find(record => record.type === 'current_project' && record.projectId === projects[0].id);
  assert.deepEqual(projectRecord.organization.folderPath.map((folder: { name: string }) => folder.name), [root.name, a.name]);
  assert.equal(projectRecord.organization.onHold, false);
  assert.match(context.text, /Owner correction/);
  const held = await buildAshMemoryContext({ sourceOrigin: origin, projects, query: 'What is on hold?' });
  const heldGroup = records(held.text).find(record => record.type === 'folder_group' && record.id === hold.id);
  assert.ok(heldGroup); assert.equal(heldGroup.onHold, true); assert.deepEqual(heldGroup.coverage, { folders: 0, projects: 0, conversations: 0 });
  await change({ type: 'move', entry: { kind: 'folder', id: a.id }, parentId: hold.id, before: null });
  const heldProject = records((await buildAshMemoryContext({ sourceOrigin: origin, projects, projectId: projects[0].id, query: 'What next?' })).text).find(record => record.type === 'current_project' && record.projectId === projects[0].id);
  assert.equal(heldProject.organization.onHold, true); assert.equal(heldProject.status, projects[0].status);
});

test('bounded organization recall discloses partial membership without truncating JSON or pretending absent support is ungrouped', async () => {
  const group = folder('Many projects'); await change(group);
  projects = Array.from({ length: 12 }, (_, i) => item(`Member ${i}`)); await seed();
  for (const project of projects) await change({ type: 'move', entry: { kind: 'project', id: project.id }, parentId: group.id, before: null });
  const context = await buildAshMemoryContext({ sourceOrigin: origin, projects, query: 'Many projects' });
  assert.ok(context.text.length <= 4800); assert.equal(context.truncated, true);
  const groupRecord = records(context.text).find(record => record.type === 'folder_group');
  assert.equal(groupRecord.partial, true); assert.equal(groupRecord.coverage.projects, 12); assert.equal(groupRecord.projects.length, 4);
  for (const budget of [0, 100, 900, 2500]) {
    const limited = await buildAshMemoryContext({ sourceOrigin: origin, projects, query: 'Many projects', maxCharacters: budget });
    assert.ok(limited.text.length <= budget); assert.equal(limited.truncated, true); records(limited.text);
  }
  const unsupported = records((await buildAshMemoryContext({ sourceOrigin: 'local', projects: projects.slice(0, 1), query: '' })).text).find(record => record.type === 'current_project');
  assert.equal(unsupported.organization.status, 'unknown'); assert.equal(unsupported.organization.onHold, null);
});

test('case-insensitive UUID references keep held projects and mixed group members correctly attributed', async () => {
  const groupId = randomUUID(), childId = randomUUID();
  const layout: AshHomeFolderLayout = { ...emptyLayout(), revision: 1,
    folders: [{ id: groupId.toUpperCase(), name: 'Held channels', parentId: null, position: 0, disposition: 'on_hold' }, { id: childId.toUpperCase(), name: 'Child group', parentId: groupId.toUpperCase(), position: 0 }],
    placements: [{ projectId: projects[0].id.toUpperCase(), parentId: childId.toUpperCase(), position: 0 }, { projectId: projects[1].id, parentId: null, position: 1 }] };
  // Fixture bypasses the current UI's lowercase IDs to exercise a valid portable case alias.
  await execute('INSERT INTO ash_home_folder_layouts(owner_id,source_origin,revision,payload,updated_at) VALUES(?,?,?,?,?)', [OWNER_ID, origin, 1, JSON.stringify(layout), stamp]);
  const organization = buildAshMemoryOrganization({ layout, updatedAt: stamp, sourceOrigin: origin, projects, conversations: new Map() });
  assert.equal(organizationLocation(organization, childId.toUpperCase()).onHold, true);
  assert.equal(organization.projects.find(project => project.projectId.toLowerCase() === projects[0].id)?.available, true);
  const known = baseSnapshot(organization);
  known.projects = projects.map(({ id, title, status, nextAction, updatedAt }) => ({ id, title, status, nextAction, updatedAt })); known.coverage.projects = known.projects.length;
  assert.equal(ashMemorySnapshotSchema.safeParse(known).success, true);
  assert.equal(ashMemorySnapshotSchema.safeParse({ ...known, projects: [known.projects[0], { ...known.projects[0], id: known.projects[0].id.toUpperCase() }], coverage: { ...known.coverage, projects: 2 } }).success, false);
  const context = await buildAshMemoryContext({ sourceOrigin: origin, projects, projectId: projects[0].id, query: 'Held channels' });
  const projectRecord = records(context.text).find(record => record.type === 'current_project' && record.projectId === projects[0].id);
  assert.equal(projectRecord.organization.onHold, true); assert.equal(projectRecord.organization.folderPath.length, 2);
  const groupRecord = records(context.text).find(record => record.type === 'folder_group' && record.id.toLowerCase() === childId.toLowerCase());
  assert.equal(groupRecord.coverage.projects, 1);
});

test('selected project keeps inherited hold through an eight-level path with long names within bounded recall', async () => {
  let parent: string | null = null;
  for (let depth = 0; depth < 8; depth++) {
    const group = folder(`Level ${depth} ${'long name '.repeat(7)}`.slice(0, 80), parent, depth === 0 ? 'on_hold' : 'normal');
    await change(group); parent = group.id;
  }
  await change({ type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: parent, before: null });
  const context = await buildAshMemoryContext({ sourceOrigin: origin, projects, projectId: projects[0].id, query: 'What should I work on?' });
  assert.ok(context.text.length <= 4800); assert.equal(context.truncated, true);
  const projectRecord = records(context.text).find(record => record.type === 'current_project' && record.projectId === projects[0].id);
  assert.ok(projectRecord); assert.equal(projectRecord.organization.onHold, true);
  assert.equal(projectRecord.organization.folderPath.length, 8); assert.equal(projectRecord.organization.pathTruncated, true);
  assert.ok(projectRecord.organization.folderPath.every((part: { name: string }) => part.name.length <= 24));
});

test('organization metadata contributes to the same complete-snapshot byte limit', async () => {
  projects = [];
  const groupId = randomUUID(), missing = Array.from({ length: 12_000 }, (_, position) => ({ projectId: randomUUID(), parentId: groupId, position }));
  const layout: AshHomeFolderLayout = { ...emptyLayout(), revision: 1, folders: [{ id: groupId, name: 'Dormant references', parentId: null, position: 0 }], placements: missing };
  await execute('INSERT INTO ash_home_folder_layouts(owner_id,source_origin,revision,payload,updated_at) VALUES(?,?,?,?,?)', [OWNER_ID, origin, 1, JSON.stringify(layout), stamp]);
  for (let offset = 0; offset < missing.length; offset += 100) await (await db()).batch(missing.slice(offset, offset + 100).map(project => ({ sql: 'INSERT INTO ash_memory_projects(owner_id,source_origin,project_id,conversation_id,title) VALUES(?,?,?,?,?)',
    args: [OWNER_ID, origin, project.projectId, project.projectId, '\\'.repeat(300)] })), 'write');
  await assert.rejects(exported(), { status: 503 });
  assert.equal((await getAshHomeFolderLayout(origin)).placements.length, missing.length);
});
