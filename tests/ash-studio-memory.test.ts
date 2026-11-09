import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { buildAshMemoryContext, createAshMemory, exportAshMemorySnapshot, getAshMemoryView, updateAshMemory } from '../src/lib/ash-memory';
import { ashStudioDatabase, getAshStudioRegistry, setAshStudioEntry } from '../src/lib/ash-studio-store';
import { prepareAshStudioMemory, projectAshStudioMemory, readAshStudioMemory, studioMemoryId } from '../src/lib/ash-studio-memory';
import { ashHomeFolderDatabase, setAshHomeFolder } from '../src/lib/ash-home-folders';
import { createDaybookSource, getDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { closeDatabase, db, execute, itemSchema, OWNER_ID } from '../src/lib/store';
import type { AshStudioFields } from '../src/lib/ash-studio-types';
import type { OrganizerItem } from '../src/lib/types';
import { readMemory } from '../scripts/mac-memory/context.mjs';
import { selectSharedContext } from '../scripts/mac-memory/retrieval.mjs';

const oldEnv = { ...process.env }, origin = 'https://studio-memory.example.test', foreign = 'https://other-studio-memory.example.test';
let directory: string, projects: OrganizerItem[];
const fields = (patch: Partial<AshStudioFields> = {}): AshStudioFields => ({ title: 'Orbital orchard', summary: 'Grow floating gardens.', engine: 'Godot', nextStep: 'Test the orbit mechanic.', stage: 'idea', linkedProjectId: null, ...patch });
function input(sourceOrigin = origin) { const stamp = new Date().toISOString(); return { sourceOrigin, projects, sourceGeneratedAt: stamp, sourceFetchedAt: stamp }; }
async function seed(source = origin) {
  process.env.DAYBOOK_SOURCE_URL = source;
  const snapshot: DaybookSnapshot = { formatVersion: 1, generatedAt: new Date().toISOString(), source: { id: 'daybook', origin: source }, items: projects,
    settings: { displayName: 'Fixture owner', timezone: 'UTC' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
  await createDaybookSource({ readToken: async () => 'ashd_' + 'a'.repeat(43), fetch: async () => Response.json(snapshot) }).refreshDaybookSource();
}
async function save(patch: Partial<AshStudioFields> = {}, id: string = randomUUID(), type: 'create' | 'update' = 'create') {
  return setAshStudioEntry({ sourceOrigin: origin, requestId: randomUUID(), expectedRevision: (await getAshStudioRegistry(origin)).revision, command: { type, id, fields: fields(patch) } });
}
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-studio-memory-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: 'file:' + join(directory, 'memory.db').replaceAll('\\', '/'), APP_URL: 'http://localhost:3047',
    DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'token') });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await getDaybookSource(); await ashStudioDatabase(); await ashHomeFolderDatabase(); await getAshMemoryView({ sourceOrigin: origin, projects: [] });
});
beforeEach(async () => {
  process.env.DAYBOOK_SOURCE_URL = origin;
  await (await db()).batch(['ash_studio_registries', 'ash_studio_requests', 'daybook_items', 'daybook_source_state', 'daybook_source_schedule',
    'ash_memories', 'ash_memory_exclusions', 'ash_memory_projects', 'ash_home_folder_layouts', 'ash_home_folder_requests'].map(table => 'DELETE FROM ' + table), 'write');
  projects = [{ ...itemSchema.parse({ kind: 'project', title: 'Canonical garden', nextAction: 'Original canonical step', status: 'someday' }), id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]; await seed();
});
after(async () => {
  closeDatabase(); for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('derived linked and standalone notes export without changing canonical projects or saved owner records', async () => {
  const sourceBefore = JSON.stringify((await getDaybookSource()).snapshot);
  await createAshMemory({ ...input(), id: randomUUID(), text: 'Owner preference remains untouched.' });
  const before = (await execute('SELECT * FROM ash_memories')).rows;
  await save({ linkedProjectId: projects[0].id, stage: 'production' }); await save({ title: 'Standalone comet pitch' });
  const exported = await exportAshMemorySnapshot(input());
  assert.equal(exported.snapshot.entries.length, 3);
  assert.deepEqual(exported.snapshot.projects[0], { id: projects[0].id, title: projects[0].title, status: projects[0].status, nextAction: projects[0].nextAction, updatedAt: projects[0].updatedAt });
  assert.match(exported.serialized, /Owner-saved Studio record|Standalone comet pitch|production/);
  assert.ok(exported.snapshot.entries.filter(note => note.text.startsWith('Owner-saved Studio')).every(note => note.source === null && !note.isCorrection));
  assert.deepEqual((await execute('SELECT * FROM ash_memories')).rows, before);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), sourceBefore);
  assert.equal((await getAshMemoryView(input())).entries.length, 1, 'Derived copies do not become editable user notes.');
});

test('full long text is split losslessly into valid v1 notes with stable scoped identities and source timestamps', async () => {
  const values = fields({ title: 'A long pitch', summary: '🚀'.repeat(3000), nextStep: 'n'.repeat(2000) });
  const registry = await save(values), entry = registry.entries[0];
  const notes = projectAshStudioMemory(registry, origin, new Set());
  assert.ok(notes.length > 1); assert.ok(notes.every(value => value.note.text.length <= 2000));
  const restored = JSON.parse(notes.map(value => value.note.text.slice(value.note.text.indexOf(':\n') + 2)).join(''));
  assert.equal(restored.summary, values.summary); assert.equal(restored.nextStep, values.nextStep); assert.equal(restored.title, values.title);
  assert.deepEqual(projectAshStudioMemory(registry, origin, new Set()), notes);
  assert.ok(notes.every(value => value.note.createdAt === entry.createdAt && value.note.updatedAt === entry.updatedAt));
  assert.notEqual(studioMemoryId(origin, entry.id, 0), studioMemoryId(foreign, entry.id, 0));
  const updated = await save({ ...values, stage: 'prototype' }, entry.id, 'update');
  assert.equal(projectAshStudioMemory(updated, origin, new Set())[0].note.id, notes[0].note.id);
  assert.ok(updated.entries[0].updatedAt > entry.updatedAt);
  assert.equal((await exportAshMemorySnapshot(input())).snapshot.entries.length, notes.length);
});

test('portable projection is accepted and searchable by the unchanged Mac v1 reader', async () => {
  await save({ linkedProjectId: projects[0].id, stage: 'production' }); await save({ title: 'Standalone comet pitch', engine: 'Unity' });
  const exported = await exportAshMemorySnapshot(input()), stamp = new Date().toISOString(), installationId = randomUUID();
  const envelope = { protocolVersion: 1, installationId, sequence: 1, contentHash: exported.contentHash, snapshotJson: exported.serialized, publishedAt: stamp };
  const receipt = { protocolVersion: 1, sequence: 1, contentHash: exported.contentHash, receivedAt: stamp, changed: true };
  await writeFile(join(directory, 'config.json'), JSON.stringify({ protocolVersion: 1, installationId, sourceOrigin: origin }), { mode: 0o600 });
  await writeFile(join(directory, 'current.json'), JSON.stringify({ envelope, receipt }), { mode: 0o600 });
  const memory = await readMemory(directory), linked = selectSharedContext(memory, { query: 'production' }), standalone = selectSharedContext(memory, { query: 'comet' });
  assert.equal(linked.status, 'ok'); assert.equal(standalone.status, 'ok');
  if (linked.status === 'ok') assert.ok(linked.records.some(value => value.type === 'owner_memory' && value.text.includes('stage: production')));
  if (standalone.status === 'ok') assert.ok(standalone.records.some(value => value.type === 'owner_memory' && value.text.includes('Standalone comet pitch')));
});

test('local recall uses owner-entered provenance and explicitly reports bounded partial recall', async () => {
  await save({ linkedProjectId: projects[0].id, stage: 'production' });
  const recalled = await buildAshMemoryContext({ ...input(), query: 'production' });
  assert.match(recalled.text, /owner_saved_studio|Owner-saved Studio record/); assert.match(recalled.text, /production/); assert.ok(recalled.text.length <= 4800);
  assert.equal((await buildAshMemoryContext({ ...input(), query: 'production', maxCharacters: 200 })).truncated, true);
  await save({ title: 'Long standalone', summary: 'orbit '.repeat(1000) });
  const bounded = await buildAshMemoryContext({ ...input(), query: 'orbit' });
  assert.equal(bounded.truncated, true); assert.match(bounded.text, /partial recall/); assert.ok(bounded.text.length <= 4800);
});

test('only the active owner/source is projected and races fail rather than publishing another source', async () => {
  await save();
  await seed(foreign);
  assert.equal((await exportAshMemorySnapshot(input(foreign))).snapshot.entries.length, 0);
  assert.equal((await exportAshMemorySnapshot(input(origin))).snapshot.entries.length, 0);
  await assert.rejects(() => prepareAshStudioMemory(origin, 'foreign-owner'), /Unknown owner/);
  await seed(); const selected = await prepareAshStudioMemory(origin);
  await execute('UPDATE daybook_source_state SET source_origin=? WHERE owner_id=?', [foreign, OWNER_ID]);
  await assert.rejects(async () => readAshStudioMemory(await db(), selected), /connection changed/);
});

test('forgotten owner notes remain excluded and projection never replaces a conflicting forgotten identity', async () => {
  const registry = await save(), studio = registry.entries[0];
  const secret = await createAshMemory({ ...input(), id: randomUUID(), text: 'Do not resurface this private fixture.' });
  await updateAshMemory({ ...input(), id: secret.id, expectedRevision: 1, forgotten: true });
  assert.doesNotMatch((await exportAshMemorySnapshot(input())).serialized, /private fixture/);
  assert.doesNotMatch((await buildAshMemoryContext({ ...input(), query: 'fixture' })).text, /private fixture/);
  const collision = await createAshMemory({ ...input(), id: studioMemoryId(origin, studio.id, 0), text: 'Explicit owner identity must survive.' });
  await updateAshMemory({ ...input(), id: collision.id, expectedRevision: 1, forgotten: true });
  await assert.rejects(() => exportAshMemorySnapshot(input()), /conflicts with a saved owner memory/);
  assert.equal((await execute('SELECT text FROM ash_memories WHERE id=?', [collision.id])).rows[0].text, collision.text);
});

test('archive remains reference-only in local recall and unchanged Mac active lookup', async () => {
  await save({ linkedProjectId: projects[0].id, stage: 'production' });
  await setAshHomeFolder({ sourceOrigin: origin, expectedRevision: 0, requestId: randomUUID(), command: { type: 'archive', entry: { kind: 'project', id: projects[0].id } } });
  const generic = await buildAshMemoryContext({ ...input(), query: 'production' });
  assert.doesNotMatch(generic.text, /owner_saved_studio/);
  const explicit = await buildAshMemoryContext({ ...input(), query: 'archived orchard' });
  assert.match(explicit.text, /Held\/archived reference/);
  const exported = await exportAshMemorySnapshot(input()), now = new Date().toISOString();
  const result = selectSharedContext({ snapshot: exported.snapshot, receipt: { sequence: 1, receivedAt: now }, age: 0, expired: false, stale: false }, {});
  assert.equal(result.status, 'ok');
  if (result.status === 'ok') assert.ok(!result.records.some(value => value.type === 'owner_memory' && value.projectId === projects[0].id));
});

test('Studio byte and existing complete-export entry limits reject overflow without saving partial copies', async () => {
  const registry = await save({ summary: 'x'.repeat(6000), nextStep: 'y'.repeat(2000) });
  const excessive = { revision: 1, entries: Array.from({ length: 120 }, () => ({ ...registry.entries[0], id: randomUUID() })) };
  assert.throws(() => projectAshStudioMemory(excessive, origin, new Set()), /too large to sync completely/);
  const small = { revision: 1, entries: Array.from({ length: 2001 }, () => ({ ...registry.entries[0], id: randomUUID(), title: 'x', summary: '', engine: '', nextStep: '' })) };
  await execute('UPDATE ash_studio_registries SET payload=? WHERE owner_id=?', [JSON.stringify(small), OWNER_ID]);
  await assert.rejects(() => exportAshMemorySnapshot(input()), /too large to sync completely/);
  assert.equal(Number((await execute('SELECT COUNT(*) AS count FROM ash_memories')).rows[0].count), 0);
});
