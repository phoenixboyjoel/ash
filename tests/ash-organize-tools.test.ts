import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { TransactionMode } from '@libsql/client';
import { createAshWorkspaceTools, type AshWorkspaceToolScope } from '../src/lib/ash-workspace-tools';
import { ashFundingFollowupDatabase, getAshFundingFollowups, setAshFundingFollowup } from '../src/lib/ash-funding-followups';
import { ashFundingSnapshotPath, getAshFundingView, saveAshFundingBundle } from '../src/lib/ash-funding-store';
import { ashHomeFolderDatabase, getAshHomeFolderLayout } from '../src/lib/ash-home-folders';
import { entryIsArchived } from '../src/lib/ash-home-folder-view';
import { ashStudioDatabase, getAshStudioRegistry } from '../src/lib/ash-studio-store';
import { createDaybookSource, getDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { setupOwner } from '../src/lib/auth';
import { closeDatabase, db, itemSchema, OWNER_ID } from '../src/lib/store';
import type { OrganizerItem } from '../src/lib/types';

const oldEnv = { ...process.env }, origin = 'https://organize.example.test', other = 'https://other-organize.example.test';
let directory: string, projects: OrganizerItem[], relationshipId: string;
type Dependencies = NonNullable<Parameters<typeof createAshWorkspaceTools>[1]>;
const scope = (): AshWorkspaceToolScope => ({ ownerId: OWNER_ID, sourceOrigin: origin, conversationId: randomUUID(), requestId: randomUUID(),
  userMessage: 'Organize these synthetic records and set my follow-up plan.' });
const fields = { notes: 'Prepare the prototype footage.', nextAction: 'Review the update before sending.', dueDate: '2026-11-05' };
const studioFields = { title: 'Synthetic pitch', summary: 'One room with an interesting story.', engine: 'Godot', nextStep: 'Build the room.', stage: 'idea', linkedProjectId: null };
const tool = (deps: Dependencies = {}, fixed = scope()) => createAshWorkspaceTools(fixed, deps);
async function organize(provider: ReturnType<typeof tool>, value: unknown, callId: string = randomUUID()) {
  const result = await provider.execute('ash_organize', value, callId);
  assert.equal(result.success, true, result.text); return JSON.parse(result.text);
}
const funding = (expectedRevision = 0) => ({ area: 'funding', expectedRevision, relationshipId, fields });
const request = (expectedRevision = 0) => ({ sourceOrigin: origin, requestId: randomUUID(), expectedRevision, relationshipId, fields });
async function seed(sourceOrigin = origin) {
  process.env.DAYBOOK_SOURCE_URL = sourceOrigin;
  const snapshot: DaybookSnapshot = { formatVersion: 1, generatedAt: new Date().toISOString(), source: { id: 'daybook', origin: sourceOrigin }, items: projects,
    settings: { displayName: 'Synthetic owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
  await createDaybookSource({ readToken: async () => 'ashd_' + 'a'.repeat(43), fetch: async () => Response.json(snapshot) }).refreshDaybookSource();
}
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-organize-'));
  Object.assign(process.env, { NODE_ENV: 'development', APP_URL: 'http://localhost:3047', DATABASE_URL: `file:${join(directory, 'test.db').replaceAll('\\', '/')}`,
    SESSION_SECRET: 'organize-test-only-session-secret-at-least32', SETUP_TOKEN: 'organize-test-only-setup-token', DAYBOOK_SOURCE_URL: origin,
    DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'synthetic-token'), ASH_DAYBOOK_AUTO_REFRESH: '0', ASH_CATALOG_ENABLED: '0' });
  for (const key of ['DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'VERCEL', 'ASH_DESKTOP_RUNTIME', 'ASH_FUNDING_SNAPSHOT_PATH']) delete process.env[key];
  await setupOwner(process.env.SETUP_TOKEN!, 'organize-test-only-password'); await getDaybookSource();
  await ashHomeFolderDatabase(); await ashStudioDatabase(); await ashFundingFollowupDatabase();
});
beforeEach(async () => {
  await (await db()).batch(['ash_home_folder_layouts', 'ash_home_folder_requests', 'ash_studio_registries', 'ash_studio_requests', 'ash_funding_followups',
    'ash_funding_followup_requests', 'daybook_items', 'daybook_source_state', 'daybook_source_schedule'].map(table => 'DELETE FROM ' + table), 'write');
  projects = [{ ...itemSchema.parse({ kind: 'project', title: 'Synthetic project' }), id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }];
  await seed();
  const view = await saveAshFundingBundle({ schemaVersion: 1, assembledAt: '2026-11-01T00:00:00Z', timezone: 'America/Los_Angeles',
    localTracker: { rowCount: 1, rows: [{ Name: 'Synthetic Fund', Status: 'Research only', 'Next action': 'Imported research step', 'Next follow-up': '2026-11-03' }] },
    canonicalSheet: { rows: [], rowCount: 0 }, outreachState: {}, latestReview: { findings: [] }, latestOutreachBatch: { messages: [] }, sourceManifest: [] });
  relationshipId = view.relationships[0].id;
});
after(async () => {
  closeDatabase(); for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('folder tool creates a held group, moves its project, and archives/restores without changing source records', async () => {
  const before = JSON.stringify((await getDaybookSource()).snapshot), provider = tool();
  const created = await organize(provider, { area: 'folders', expectedRevision: 0, command: { type: 'create', id: null, name: 'Later', parentId: null, disposition: 'on_hold' } });
  assert.equal(created.target.disposition, 'on_hold');
  await organize(provider, { area: 'folders', expectedRevision: 1, command: { type: 'move', entry: { kind: 'project', id: projects[0].id }, parentId: created.target.id, before: null } });
  await organize(provider, { area: 'folders', expectedRevision: 2, command: { type: 'rename', id: created.target.id, name: 'Someday' } });
  assert.equal((await getAshHomeFolderLayout(origin)).folders[0].disposition, 'on_hold');
  await organize(provider, { area: 'folders', expectedRevision: 3, command: { type: 'archive', entry: { kind: 'folder', id: created.target.id } } });
  assert.equal(entryIsArchived(await getAshHomeFolderLayout(origin), { kind: 'project', id: projects[0].id }), true);
  await organize(provider, { area: 'folders', expectedRevision: 4, command: { type: 'restore', entry: { kind: 'folder', id: created.target.id } } });
  assert.equal(entryIsArchived(await getAshHomeFolderLayout(origin), { kind: 'project', id: projects[0].id }), false);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), before);
});

test('folder creates have stable identities and durable replay, while stale requests cannot overwrite organization', async () => {
  const fixed = scope(), value = { area: 'folders', expectedRevision: 0, command: { type: 'create', id: null, name: 'Games', parentId: null } };
  const first = await organize(tool({}, fixed), value, 'create');
  const replay = await organize(tool({}, fixed), value, 'create'); assert.deepEqual(replay, first);
  assert.equal((await getAshHomeFolderLayout(origin)).folders.length, 1);
  const rejected = await tool().execute('ash_organize', { ...value, command: { ...value.command, name: 'Stale' } }, 'different');
  assert.equal(rejected.success, false); assert.equal((await getAshHomeFolderLayout(origin)).revision, 1);
});

test('Studio creates and updates explicit lifecycle fields with canonical registry revisions and linked project checks', async () => {
  const provider = tool(), linked = { ...studioFields, linkedProjectId: projects[0].id };
  const created = await organize(provider, { area: 'studio', expectedRevision: 0, command: { type: 'create', id: null, fields: linked } });
  const updated = await organize(provider, { area: 'studio', expectedRevision: 1, command: { type: 'update', id: created.entry.id, fields: { ...linked, stage: 'production' } } });
  assert.equal(updated.entry.stage, 'production'); assert.equal(updated.entry.summary, linked.summary); assert.equal(updated.entry.createdAt, created.entry.createdAt);
  const foreign = await provider.execute('ash_organize', { area: 'studio', expectedRevision: 2, command: { type: 'create', id: null, fields: { ...linked, linkedProjectId: randomUUID() } } }, 'foreign');
  assert.equal(foreign.success, false); assert.equal((await getAshStudioRegistry(origin)).entries.length, 1);
});

test('funding follow-up joins the reader and survives reimport without fabricating contact or rewriting source evidence', async () => {
  const before = await getAshFundingView(), bytes = await readFile(ashFundingSnapshotPath()!, 'utf8');
  const saved = await organize(tool(), funding()); assert.equal(saved.ownerFollowup.revision, 1);
  const after = await getAshFundingView(), row = after.relationships[0];
  assert.deepEqual(row.ownerFollowup, saved.ownerFollowup); assert.equal(after.followupSourceOrigin, origin);
  const { ownerFollowup: _plan, ...sourceFacts } = row; assert.deepEqual(sourceFacts, before.relationships[0]); assert.equal(row.lastContact, null);
  assert.equal(await readFile(ashFundingSnapshotPath()!, 'utf8'), bytes);
  const envelope = JSON.parse(bytes); await saveAshFundingBundle(envelope.bundle);
  assert.deepEqual((await getAshFundingView()).relationships[0].ownerFollowup, saved.ownerFollowup);
  const cleared = await organize(tool(), { ...funding(1), fields: { notes: '', nextAction: '', dueDate: null } });
  assert.equal(cleared.ownerFollowup.dueDate, null); assert.equal(cleared.ownerFollowup.nextAction, ''); assert.equal((await getAshFundingView()).relationships[0].ownerFollowup?.revision, 2);
});

test('funding input rejects unknown relationships, impossible dates and imported-contact fields before writing', async () => {
  for (const input of [{ ...request(), relationshipId: 'unknown' }, { ...request(), fields: { ...fields, dueDate: '2026-02-30' } },
    { ...request(), fields: { ...fields, sent: true } }, { ...request(), lastContact: '2026-11-01' }]) await assert.rejects(() => setAshFundingFollowup(input));
  assert.equal((await getAshFundingFollowups(origin)).size, 0);
  assert.equal(Number((await (await db()).execute('SELECT COUNT(*) AS count FROM ash_funding_followup_requests')).rows[0].count), 0);
});

test('funding receipt replay survives reopening, cannot change its payload, and does not undo a newer plan', async () => {
  const first = request(), saved = await setAshFundingFollowup(first);
  await setAshFundingFollowup({ ...request(1), fields: { ...fields, notes: 'A newer plan' } });
  closeDatabase(); assert.deepEqual(await setAshFundingFollowup(first), saved);
  await assert.rejects(() => setAshFundingFollowup({ ...first, fields: { ...fields, notes: 'Different request' } }), /identifier/);
  assert.equal((await getAshFundingFollowups(origin)).get(relationshipId)?.revision, 2);
  assert.equal((await getAshFundingFollowups(origin)).get(relationshipId)?.notes, 'A newer plan');
});

test('competing funding revisions commit only one plan and exact concurrent replays share its receipt', async () => {
  const a = request(), b = { ...request(), fields: { ...fields, notes: 'Competing' } };
  const outcomes = await Promise.allSettled([setAshFundingFollowup(a), setAshFundingFollowup(b)]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await getAshFundingFollowups(origin)).get(relationshipId)?.revision, 1);
  const next = request(1), both = await Promise.all([setAshFundingFollowup(next), setAshFundingFollowup(next)]);
  assert.deepEqual(both[0], both[1]); assert.equal((await getAshFundingFollowups(origin)).get(relationshipId)?.revision, 2);
});

test('funding scopes isolate owner/source, and a switched workspace cannot reuse the old receipt', async () => {
  const first = request(); await setAshFundingFollowup(first);
  await assert.rejects(() => setAshFundingFollowup(request(), 'foreign-owner'), /Unknown owner/);
  await assert.rejects(() => getAshFundingFollowups(origin, 'foreign-owner'), /Unknown owner/);
  await seed(other); assert.equal((await getAshFundingView()).relationships[0].ownerFollowup, undefined);
  await assert.rejects(() => setAshFundingFollowup(first), /connection changed/);
  await assert.rejects(() => setAshFundingFollowup({ ...first, sourceOrigin: other }), /identifier/);
  assert.equal((await getAshFundingFollowups(origin)).size, 1); assert.equal((await getAshFundingFollowups(other)).size, 0);
});

test('funding source changes before the transaction reject without a plan or receipt', async () => {
  const client = await ashFundingFollowupDatabase(), original = client.transaction.bind(client);
  client.transaction = async (mode?: TransactionMode) => {
    await client.execute({ sql: 'UPDATE daybook_source_state SET source_origin=? WHERE owner_id=?', args: [other, OWNER_ID] }); return original(mode);
  };
  try { await assert.rejects(() => setAshFundingFollowup(request()), /connection changed/); }
  finally { client.transaction = original; }
  assert.equal((await getAshFundingFollowups(origin)).size, 0);
});

test('funding plan and receipt roll back together if configuration changes before commit', async () => {
  const client = await ashFundingFollowupDatabase(), original = client.transaction.bind(client);
  client.transaction = async (mode?: TransactionMode) => {
    const tx = await original(mode), run = tx.execute.bind(tx);
    tx.execute = async statement => {
      const result = await run(statement);
      if (typeof statement !== 'string' && statement.sql.startsWith('INSERT INTO ash_funding_followup_requests')) process.env.DAYBOOK_SOURCE_URL = other;
      return result;
    }; return tx;
  };
  try { await assert.rejects(() => setAshFundingFollowup(request()), /connection changed/); }
  finally { client.transaction = original; process.env.DAYBOOK_SOURCE_URL = origin; }
  assert.equal((await getAshFundingFollowups(origin)).size, 0);
  assert.equal(Number((await (await db()).execute('SELECT COUNT(*) AS count FROM ash_funding_followup_requests')).rows[0].count), 0);
});

test('provider deduplicates pending organization writes and binds server scope without accepting source overrides', async () => {
  let writes = 0, release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }), fixed = scope();
  const provider = tool({ saveFunding: async (input, owner) => { writes++; assert.equal(owner, OWNER_ID);
    const value = input as ReturnType<typeof request>; assert.equal(value.sourceOrigin, origin); assert.ok(value.requestId); await gate;
    return { ...value.fields, revision: 1, source: 'owner', updatedAt: new Date().toISOString() }; } }, fixed);
  const a = provider.execute('ash_organize', funding(), 'same'), b = provider.execute('ash_organize', funding(), 'same');
  assert.equal(a, b);
  assert.equal((await provider.execute('ash_organize', { ...funding(), fields: { ...fields, notes: 'Different' } }, 'same')).success, false);
  release(); assert.equal((await a).success, true); assert.equal(writes, 1);
  assert.equal((await provider.execute('ash_organize', { ...funding(), sourceOrigin: other }, 'inject-source')).success, false); assert.equal(writes, 1);
});

test('uncertain organization results are retained and incorrect confirmations never become success', async () => {
  let writes = 0; const failed = tool({ saveFunding: async () => { writes++; throw new Error('Transport private detail'); } });
  const a = await failed.execute('ash_organize', funding(), 'ambiguous'), b = await failed.execute('ash_organize', funding(), 'ambiguous');
  assert.deepEqual(a, b); assert.equal(a.success, false); assert.equal(writes, 1); assert.equal(a.text.includes('private detail'), false);
  const forged = tool({ saveFunding: async () => ({ ...fields, revision: 99, source: 'owner', updatedAt: new Date().toISOString() }) });
  assert.equal((await forged.execute('ash_organize', funding(), 'forged')).success, false);
});

test('connection status delegates exact owner/source, rejects arguments and does not make organizer writes', async () => {
  let calls = 0;
  const provider = tool({ connectionStatus: async (source, owner) => {
    calls++; assert.equal(source, origin); assert.equal(owner, OWNER_ID);
    return { syntheticStatus: true } as unknown as Awaited<ReturnType<NonNullable<Dependencies['connectionStatus']>>>;
  } });
  assert.equal((await provider.execute('ash_connection_status', {}, 'status')).success, true); assert.equal(calls, 1);
  assert.equal((await provider.execute('ash_connection_status', { runSync: true }, 'invalid')).success, false); assert.equal(calls, 1);
  assert.equal((await getAshFundingFollowups(origin)).size, 0); assert.equal((await getAshHomeFolderLayout(origin)).revision, 0);
});
