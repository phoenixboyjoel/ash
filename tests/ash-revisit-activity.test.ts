import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { getAshRevisitActivity } from '../src/lib/ash-revisit-activity';
import { daybookConversationId } from '../src/lib/ash-chat-store';
import { closeDatabase, db, itemSchema, OWNER_ID } from '../src/lib/store';
import type { OrganizerItem } from '../src/lib/types';

const old = { ...process.env }; let directory: string;
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN'] as const;
const origin = 'https://daybook.example', otherOrigin = 'https://other.example';
const now = Date.parse('2026-10-22T12:00:00.000Z');
const early = '2026-10-01T10:00:00.000Z', later = '2026-10-21T10:00:00.000Z', future = '2026-10-23T10:00:00.000Z';
function item(extra: Partial<OrganizerItem> = {}): OrganizerItem {
  return { ...itemSchema.parse({ kind: 'project', title: 'Synthetic project' }), id: randomUUID(), createdAt: early, updatedAt: early, ...extra };
}
function read(items: OrganizerItem[]) { return getAshRevisitActivity(origin, items, OWNER_ID, now); }
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-revisit-activity-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  await db();
});
beforeEach(async () => {
  await (await db()).batch(['DELETE FROM ash_turns',
    'DROP TABLE IF EXISTS ash_memories', 'DROP TABLE IF EXISTS ash_memory_exclusions', 'DROP TABLE IF EXISTS ash_action_proposals',
    'CREATE TABLE ash_memories(id TEXT PRIMARY KEY,owner_id TEXT,source_origin TEXT,project_id TEXT,updated_at TEXT,forgotten INTEGER,text TEXT)',
    'CREATE TABLE ash_memory_exclusions(owner_id TEXT,source_origin TEXT,source_kind TEXT,source_id TEXT,forgotten INTEGER)',
    'CREATE TABLE ash_action_proposals(request_id TEXT PRIMARY KEY,owner_id TEXT,source_origin TEXT,project_id TEXT,status TEXT,created_at TEXT,updated_at TEXT,receipt_payload TEXT,message TEXT,reply TEXT)',
  ], 'write');
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function turn(project: OrganizerItem, input: { source?: string; owner?: string; status?: string; at?: string; updatedAt?: string } = {}) {
  const id = randomUUID(), at = input.at ?? early;
  const conversationId = input.source === 'local' ? project.id : daybookConversationId(input.source ?? origin, project.id);
  await (await db()).execute({ sql: `INSERT INTO ash_turns(request_id,owner_id,project_id,user_text,assistant_text,status,context_snapshot,context_generated_at,lease_token,lease_expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'private snapshot',?,'synthetic-lease',?,?,?)`,
    args: [id, input.owner ?? OWNER_ID, conversationId, 'Private question', 'Private response', input.status ?? 'completed', at, future, at, input.updatedAt ?? later] });
  return id;
}
async function memory(projectId: string | null, input: { source?: string; owner?: string; at?: string; forgotten?: boolean } = {}) {
  await (await db()).execute({ sql: 'INSERT INTO ash_memories VALUES(?,?,?,?,?,?,?)',
    args: [randomUUID(), input.owner ?? OWNER_ID, input.source ?? origin, projectId, input.at ?? early, input.forgotten ? 1 : 0, 'Private memory'] });
}
async function exclude(id: string, kind: 'chat' | 'organizer', source = origin) {
  await (await db()).execute({ sql: 'INSERT INTO ash_memory_exclusions VALUES(?,?,?,?,1)', args: [OWNER_ID, source, kind, id] });
}
async function proposal(input: { id?: string; source?: string; owner?: string; projectId?: string | null; status?: string; at?: string; updatedAt?: string; receipt?: unknown; reply?: string } = {}) {
  const id = input.id ?? randomUUID();
  await (await db()).execute({ sql: 'INSERT INTO ash_action_proposals VALUES(?,?,?,?,?,?,?,?,?,?)',
    args: [id, input.owner ?? OWNER_ID, input.source ?? origin, input.projectId ?? null, input.status ?? 'ready', input.at ?? early,
      input.updatedAt ?? later, input.receipt === undefined ? null : typeof input.receipt === 'string' ? input.receipt : JSON.stringify(input.receipt), 'Private organizing request', input.reply ?? 'Private completed planner reply'] });
  return id;
}
function receipt(requestId: string, items: Array<{ id: string; kind: 'project' | 'task'; projectId: string | null }>, savedAt = later) {
  return { requestId, savedAt, items };
}

test('exact source-derived conversations isolate local, foreign-owner and unknown-project histories', async () => {
  const known = item(), unknown = item();
  await turn(known);
  await turn(known, { source: 'local', at: later });
  await turn(known, { source: otherOrigin, at: later });
  await turn(known, { owner: 'stranger', at: later });
  await turn(unknown, { at: later });
  assert.deepEqual(await read([known]), [{ projectId: known.id, kind: 'discussion', at: early }]);
  assert.deepEqual(await read([item({kind:'task'})]), []);
  await assert.rejects(getAshRevisitActivity(origin, [known], 'stranger', now), { status: 403 });
  for (const invalid of ['http://daybook.example', `${origin}/path`, `${origin}/`, 'https://user:pass@daybook.example', 'nonsense']) {
    await assert.rejects(getAshRevisitActivity(invalid, [known], OWNER_ID, now), { status: 400 });
  }
});

test('completed requests use created time, exclude forgotten/future attempts, and never mutate progress', async () => {
  const project = item();
  await turn(project, { updatedAt: later });
  for (const status of ['running', 'failed', 'interrupted']) await turn(project, { status, at: later });
  await exclude(await turn(project, { at: later }), 'chat');
  await turn(project, { at: future });
  const beforeRows = await (await db()).execute('SELECT * FROM ash_turns ORDER BY request_id');
  assert.deepEqual(await read([project]), [{ projectId: project.id, kind: 'discussion', at: early }]);
  const afterRows = await (await db()).execute('SELECT * FROM ash_turns ORDER BY request_id');
  assert.deepEqual(afterRows.rows, beforeRows.rows);
  assert.doesNotMatch(JSON.stringify(await read([project])), /Private|snapshot|lease/);
});

test('memory edits require an active exact project link and use the edit timestamp', async () => {
  const project = item(), unknown = item();
  await memory(project.id);
  await memory(project.id, { at: later, forgotten: true });
  await memory(project.id, { at: later, source: otherOrigin });
  await memory(project.id, { at: later, owner: 'stranger' });
  await memory(project.id, { at: future });
  await memory(null, { at: later });
  await memory(unknown.id, { at: later });
  assert.deepEqual(await read([project]), [{ projectId: project.id, kind: 'memory_edit', at: early }]);
  await memory(project.id, { at: later });
  assert.deepEqual(await read([project]), [{ projectId: project.id, kind: 'memory_edit', at: later }]);
});

test('terminal organizer discussions use request time; saved changes require a scoped saved receipt', async () => {
  const project = item();
  for (const status of ['ready', 'clarification', 'saved', 'dismissed']) {
    await proposal({ projectId: project.id, status });
  }
  for (const status of ['planning', 'saving', 'uncertain', 'failed']) {
    await proposal({ projectId: project.id, status, at: later });
  }
  await proposal({ projectId: project.id, source: otherOrigin, at: later });
  await proposal({ projectId: project.id, owner: 'stranger', at: later });
  await proposal({ projectId: project.id, at: future });
  await exclude(await proposal({ projectId: project.id, at: later }), 'organizer');
  assert.deepEqual(await read([project]), [{ projectId: project.id, kind: 'discussion', at: early }]);
  const id = randomUUID();
  await proposal({ id, projectId: project.id, status: 'saved', updatedAt: future,
    receipt: receipt(id, [{ id: project.id, kind:'project', projectId:null }]) });
  assert.deepEqual(await read([project]), [
    { projectId: project.id, kind:'discussion', at:early },
    { projectId: project.id, kind:'saved_change', at:later },
  ]);
});

test('dismissing failed planning is not a discussion, while a validated dismissed reply remains attention', async () => {
  const failed = item(), legitimate = item();
  const failedId = await proposal({projectId:failed.id,status:'failed',reply:'',at:later});
  await (await db()).execute({sql:"UPDATE ash_action_proposals SET status='dismissed',updated_at=? WHERE request_id=?",args:[later,failedId]});
  await proposal({projectId:failed.id,status:'dismissed',reply:'   ',at:later});
  const readyId = await proposal({projectId:legitimate.id,status:'ready',at:early});
  await (await db()).execute({sql:"UPDATE ash_action_proposals SET status='dismissed',updated_at=? WHERE request_id=?",args:[later,readyId]});
  assert.deepEqual(await read([failed,legitimate]),[{projectId:legitimate.id,kind:'discussion',at:early}]);
});

test('aggregation compares ISO offsets chronologically and preserves millisecond UTC timestamps', async () => {
  const chat=item(), ownerMemory=item(), organizer=item();
  const earlierOffset='2026-10-21T10:30:00.123+02:00';
  const laterOffset='2026-10-21T09:45:00.456-01:00';
  const futureOffset='2026-10-22T09:00:00.000-04:00';
  for (const at of [laterOffset,earlierOffset,futureOffset]) {
    await turn(chat,{at});await memory(ownerMemory.id,{at});await proposal({projectId:organizer.id,at});
  }
  const result=await read([chat,ownerMemory,organizer]);
  assert.equal(result.length,3);
  assert.ok(result.every(activity=>activity.at==='2026-10-21T10:45:00.456Z'));
});

test('receipt links credit exact existing and newly linked children, never titles or unrelated projects', async () => {
  const previous = item(), next = item(), unrelated = item({title:previous.title});
  const task = item({kind:'task',projectId:previous.id});
  const id = randomUUID();
  await proposal({ id, status:'saved', receipt:receipt(id, [{id:task.id,kind:'task',projectId:next.id}]) });
  const result = await read([previous,next,unrelated,task]);
  assert.deepEqual(result.map(value=>value.projectId).sort(), [previous.id,next.id].sort());
  assert.ok(result.every(value=>value.kind==='saved_change' && value.at===later));
  const newId = randomUUID();
  await proposal({id:newId,status:'saved',receipt:receipt(newId,[{id:randomUUID(),kind:'task',projectId:unrelated.id}])});
  assert.equal((await read([previous,next,unrelated,task])).length,3);
});

test('malformed, mismatched, duplicate, non-saved, forgotten and future receipts do not count as saved changes', async () => {
  const project=item();
  const savedItem={id:project.id,kind:'project' as const,projectId:null};
  await proposal({status:'saved',receipt:'{invalid json'});
  await proposal({status:'saved',receipt:receipt(randomUUID(),[savedItem])});
  for (const status of ['ready','saving','uncertain','failed']) {
    const id=randomUUID();await proposal({id,status,receipt:receipt(id,[savedItem])});
  }
  const duplicated=randomUUID();await proposal({id:duplicated,status:'saved',receipt:receipt(duplicated,[savedItem,savedItem])});
  const futureId=randomUUID();await proposal({id:futureId,status:'saved',receipt:receipt(futureId,[savedItem],future)});
  const forgotten=randomUUID();await proposal({id:forgotten,status:'saved',receipt:receipt(forgotten,[savedItem])});await exclude(forgotten,'organizer');
  const foreign=randomUUID();await proposal({id:foreign,status:'saved',source:otherOrigin,receipt:receipt(foreign,[savedItem])});
  const stranger=randomUUID();await proposal({id:stranger,status:'saved',owner:'stranger',receipt:receipt(stranger,[savedItem])});
  const wrongKind=randomUUID();await proposal({id:wrongKind,status:'saved',receipt:receipt(wrongKind,[{...savedItem,kind:'task',projectId:project.id}])});
  assert.deepEqual(await read([project]),[]);
});

test('aggregation covers every allowed project across batches and has no recent-view limit', async () => {
  const projects=Array.from({length:105},()=>item());
  for (const project of projects) await turn(project);
  for (let i=0;i<35;i++) await turn(projects[0],{at:later});
  const result=await read(projects);
  assert.equal(result.length,105);
  assert.equal(result.find(value=>value.projectId===projects[0].id)?.at,later);
  assert.ok(projects.slice(1).every(project=>result.find(value=>value.projectId===project.id)?.at===early));
});

test('optional memory and organizer schemas may be absent or have no receipts column', async () => {
  const project=item();await turn(project);
  await (await db()).batch(['DROP TABLE ash_memories','DROP TABLE ash_memory_exclusions','DROP TABLE ash_action_proposals'],'write');
  assert.deepEqual(await read([project]),[{projectId:project.id,kind:'discussion',at:early}]);
  await (await db()).execute('CREATE TABLE ash_action_proposals(request_id TEXT PRIMARY KEY,owner_id TEXT,source_origin TEXT,project_id TEXT,status TEXT,created_at TEXT)');
  await (await db()).execute({sql:'INSERT INTO ash_action_proposals VALUES(?,?,?,?,?,?)',args:[randomUUID(),OWNER_ID,origin,project.id,'ready',later]});
  assert.deepEqual(await read([project]),[{projectId:project.id,kind:'discussion',at:later}]);
});
