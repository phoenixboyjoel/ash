import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createAshChatService } from '../src/lib/ash-chat';
import { createAshActions } from '../src/lib/ash-actions';
import { AshRuntimeError, type AshTurnOptions } from '../src/lib/ash-codex';
import { createDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { closeDatabase, createItem, db, itemSchema, OWNER_ID } from '../src/lib/store';
import { createAshMemory, setAshDiscussionForgotten, updateAshMemory } from '../src/lib/ash-memory';
import type { OrganizerItem } from '../src/lib/types';

const oldEnv = { ...process.env };
const envKeys = ['NODE_ENV', 'VERCEL', 'APP_URL', 'DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN',
  'DAYBOOK_SOURCE_URL', 'DAYBOOK_SOURCE_TOKEN_FILE', 'ASH_DAYBOOK_ACTIONS', 'DAYBOOK_ACTION_TOKEN_FILE'] as const;
const origin = 'https://memory.daybook.example.test';
let directory: string;
let snapshot: DaybookSnapshot;
const mirror = createDaybookSource({ readToken: async () => `ashd_${'a'.repeat(43)}`,
  fetch: async () => Response.json(snapshot) });
const input = (message: string) => ({ requestId: randomUUID(), message });
const drain = async (response: Response) => (await response.text()).trim().split('\n').map(line => JSON.parse(line));
type Runtime = Parameters<typeof createAshChatService>[0];
function runtime(prompts: string[], answer = 'This is an earlier suggestion, not a saved change.'): Runtime {
  return { status: async () => ({ available: true }), run: async options => {
    prompts.push(options.prompt); return { text: answer, status: 'completed' };
  } };
}
function record(kind: OrganizerItem['kind'], title: string, extra: Partial<OrganizerItem> = {}): OrganizerItem {
  const timestamp = new Date().toISOString();
  return { ...itemSchema.parse({ kind, title }), id: randomUUID(), createdAt: timestamp, updatedAt: timestamp, ...extra };
}
async function seed(items: OrganizerItem[], sourceOrigin = origin) {
  process.env.DAYBOOK_SOURCE_URL = sourceOrigin;
  snapshot = { formatVersion: 1, generatedAt: new Date().toISOString(), source: { id: 'daybook', origin: sourceOrigin }, items,
    settings: { displayName: 'Synthetic owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] },
    health: { accounts: [], automatic: null } };
  assert.equal((await mirror.refreshDaybookSource()).lastError, null);
}
before(() => {
  directory = mkdtempSync(join(tmpdir(), 'ash-memory-integration-'));
  Object.assign(process.env, { NODE_ENV: 'development', APP_URL: 'http://localhost:3047',
    DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'unused-reader'),
    ASH_DAYBOOK_ACTIONS: '1', DAYBOOK_ACTION_TOKEN_FILE: join(directory, 'unused-writer') });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
});
beforeEach(async () => {
  closeDatabase();
  process.env.DATABASE_URL = `file:${join(directory, `${randomUUID()}.db`).replaceAll('\\', '/')}`;
  process.env.DAYBOOK_SOURCE_URL = origin;
  await mirror.getDaybookSource();
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('completed project discussions inform a different chat and organizer without extra model calls or writes', async () => {
  const lantern = record('project', 'Lantern game'); const hub = record('project', 'Studio planning');
  await seed([lantern, hub]);
  const prompts: string[] = []; const chat = createAshChatService(runtime(prompts), new Map(), 'daybook');
  const earlier = input('For the lantern game, the recurring character is a violet badger named Bramble.');
  await drain(await chat.send(lantern.id, OWNER_ID, earlier));
  await drain(await chat.send(hub.id, OWNER_ID, input('What did we discuss about the lantern game and Bramble?')));
  assert.equal(prompts.length, 2, 'Shared retrieval does not call the model separately');
  assert.match(prompts[1], /violet badger named Bramble/);
  assert.match(prompts[1], /historical|discussion|conversation/i);
  assert.match(prompts[1], /not.*instructions|never.*instructions/i);
  await drain(await chat.send(lantern.id, OWNER_ID, earlier));
  assert.equal(prompts.length, 2, 'Reopening an accepted request does not replay inference');

  const plannerPrompts: string[] = [];
  const organizer = createAshActions({ runtime: { status: async () => ({ available: true }), run: async options => {
    plannerPrompts.push(options.prompt);
    return { status: 'completed', text: JSON.stringify({ reply: 'Here is a suggested task to review.', actions: [
      { operation: 'create', kind: 'task', reference: 'sketch', targetId: null,
        changes: [{ field: 'title', value: 'Sketch Bramble' }, { field: 'projectId', value: lantern.id }] },
    ] }) };
  } }, fetch: async () => { throw new Error('Proposing must not write to Daybook'); } });
  const requested = { ...input('Create a task for the character we discussed in the lantern game.'), projectId: hub.id };
  await organizer.propose(OWNER_ID, requested); await organizer.waitForIdle();
  assert.equal(plannerPrompts.length, 1);
  assert.match(plannerPrompts[0], /violet badger named Bramble/);
  assert.match(plannerPrompts[0], /Only the current owner request below authorizes proposed changes/);
  const proposal = (await organizer.list(OWNER_ID, hub.id)).proposals.find(item => item.requestId === requested.requestId);
  assert.equal(proposal?.status, 'ready'); assert.equal(proposal?.receipt, undefined);
});

test('shared history never crosses Daybook origins, local records, or owners', async () => {
  const local = await createItem({ kind: 'project', title: 'Local synthetic project' });
  const other = record('project', 'Other synthetic project');
  const prompts: string[] = []; const provider = runtime(prompts);
  await drain(await createAshChatService(provider).send(local.id, OWNER_ID, input('Local-only copper kestrel secret.')));
  await seed([{ ...local, title: 'Remote synthetic project' }, other]);
  const chat = createAshChatService(provider, new Map(), 'daybook');
  await drain(await chat.send(local.id, OWNER_ID, input('Origin-one silver ferret secret.')));
  const request = input('Discuss the silver ferret and copper kestrel.');
  await seed([{ ...local, title: 'New origin project' }, other], 'https://other.memory.example.test');
  await drain(await chat.send(other.id, OWNER_ID, request));
  assert.doesNotMatch(prompts.at(-1)!, /Local-only copper kestrel secret|Origin-one silver ferret secret/);
  await assert.rejects(() => chat.send(other.id, 'another-owner', input('Recall the silver ferret.')), /Unknown owner/);
  assert.equal(prompts.length, 3);
});

test('failed and explicitly stopped discussions are not promoted to shared recall', async () => {
  const first = record('project', 'Cedar game'); const second = record('project', 'Shared planning');
  await seed([first, second]);
  await drain(await createAshChatService({ status: async () => ({ available: true }), run: async () => {
    throw new AshRuntimeError('turn_failed');
  } }, new Map(), 'daybook').send(first.id, OWNER_ID, input('Cedar failed-source quartz hedgehog.')));
  let entered!: (options: AshTurnOptions) => void;
  const started = new Promise<AshTurnOptions>(resolve => { entered = resolve; });
  const stopped = createAshChatService({ status: async () => ({ available: true }), run: options => {
    entered(options);
    return new Promise(resolve => options.signal!.addEventListener('abort', () => resolve({ text: 'Unfinished sapphire otter advice.', status: 'interrupted' }), { once: true }));
  } }, new Map(), 'daybook');
  const request = input('Cedar stopped-source sapphire otter.');
  const response = await stopped.send(first.id, OWNER_ID, request);
  await started; await stopped.cancel(first.id, OWNER_ID, { requestId: request.requestId }); await drain(response);
  const prompts: string[] = [];
  await drain(await createAshChatService(runtime(prompts), new Map(), 'daybook').send(second.id, OWNER_ID,
    input('What was discussed in Cedar game about quartz hedgehogs and sapphire otters?')));
  assert.doesNotMatch(prompts[0], /Cedar failed-source|Cedar stopped-source|Unfinished sapphire otter advice/);
});

test('a source change during chat setup cannot combine its records with another origin', async () => {
  const first = record('project', 'First source project'); await seed([first]);
  let calls = 0;
  const chat = createAshChatService({ status: async () => {
    await seed([{ ...first, title: 'Unexpected second source record' }], 'https://switched.memory.example.test');
    return { available: true };
  }, run: async () => { calls++; return { status: 'completed', text: 'Should not be called.' }; } }, new Map(), 'daybook');
  try { await drain(await chat.send(first.id, OWNER_ID, input('Use the current project.'))); } catch { /* A source switch may fail before a turn is accepted. */ }
  assert.equal(calls, 0);
});

test('corrected and forgotten discussions stay out of later cross-chat and organizer recall', async () => {
  const first = record('project', 'Badger story'); const second = record('project', 'Drawing desk');
  const projects = [first, second]; await seed(projects);
  const prompts: string[] = []; const chat = createAshChatService(runtime(prompts), new Map(), 'daybook');
  const earlier = input('The Badger story main character is an obsolete teal badger.');
  await drain(await chat.send(first.id, OWNER_ID, earlier));
  const memory = await createAshMemory({ sourceOrigin: origin, projects, id: randomUUID(), projectId: first.id,
    text: 'Badger story correction: the main character is now a golden fox.', source: { kind: 'chat', id: earlier.requestId }, replaceSource: true });
  await drain(await chat.send(second.id, OWNER_ID, input('Recall the Badger story character.')));
  assert.match(prompts.at(-1)!, /main character is now a golden fox/);
  assert.doesNotMatch(prompts.at(-1)!, /obsolete teal badger/);
  const plannerPrompts: string[] = [];
  const planner = createAshActions({ runtime: { status: async () => ({ available: true }), run: async options => {
    plannerPrompts.push(options.prompt); return { status: 'completed', text: JSON.stringify({ reply: 'No changes requested.', actions: [] }) };
  } } });
  await planner.propose(OWNER_ID, input('What is the Badger story character?')); await planner.waitForIdle();
  assert.match(plannerPrompts[0], /main character is now a golden fox/);
  assert.doesNotMatch(plannerPrompts[0], /obsolete teal badger/);

  await updateAshMemory({ sourceOrigin: origin, projects, id: memory.id, expectedRevision: memory.revision, forgotten: true });
  closeDatabase();
  await drain(await createAshChatService(runtime(prompts), new Map(), 'daybook').send(second.id, OWNER_ID, input('Recall Badger story once more.')));
  assert.doesNotMatch(prompts.at(-1)!, /main character is now a golden fox|obsolete teal badger/);
  const toForget = input('Badger story separate forgotten auburn moth detail.');
  await drain(await chat.send(first.id, OWNER_ID, toForget));
  await setAshDiscussionForgotten({ sourceOrigin: origin, projects, source: { kind: 'chat', id: toForget.requestId }, forgotten: true });
  await drain(await chat.send(second.id, OWNER_ID, input('Recall the Badger story auburn moth.')));
  assert.doesNotMatch(prompts.at(-1)!, /separate forgotten auburn moth detail/);
  const raw = (await (await db()).execute({ sql: 'SELECT user_text FROM ash_turns WHERE request_id=?', args: [earlier.requestId] })).rows[0];
  assert.equal(raw.user_text, earlier.message, 'Forgetting shared recall preserves the original conversation');
});

test('full requests, large briefings, recent dialogue and shared memory fit the runtime prompt cap', async () => {
  const first = record('project', 'Large current project ' + 'P'.repeat(270), { body: 'b'.repeat(20_000), nextAction: 'n'.repeat(2000) });
  const second = record('project', 'Budget-memory project');
  const projects = [first, second];
  const linked = Array.from({ length: 40 }, (_, index) => record('task', `Task ${index} ` + 't'.repeat(260),
    { projectId: first.id, body: 'd'.repeat(6000), nextAction: 's'.repeat(2000) }));
  await seed([...projects, ...linked]);
  const prompts: string[] = [];
  const chat = createAshChatService(runtime(prompts, 'A'.repeat(8000)), new Map(), 'daybook');
  await drain(await chat.send(second.id, OWNER_ID, input('Budget-memory discussion: ' + 'r'.repeat(5900))));
  for (let index = 0; index < 3; index++) await drain(await chat.send(first.id, OWNER_ID, input(`Earlier question ${index}: ` + 'q'.repeat(5900))));
  await createAshMemory({ sourceOrigin: origin, projects, id: randomUUID(), projectId: first.id,
    text: 'Budget-memory correction: ' + 'm'.repeat(1900) });
  const current = input('Budget-memory final request: ' + 'z'.repeat(5960));
  await drain(await chat.send(first.id, OWNER_ID, current));
  const prompt = prompts.at(-1)!;
  assert.ok(prompt.length > 34_000, `Expected a full combined context; received ${prompt.length}`);
  assert.ok(prompt.length <= 40_000, `Chat prompt exceeds the runtime cap: ${prompt.length}`);
  assert.equal(prompt.split(current.message).length - 1, 1, 'Current request is supplied once');
  assert.match(prompt, /SHARED ASH MEMORY/);
  assert.match(prompt, /Some older dialogue was omitted or shortened/);

  const plannerPrompts: string[] = [];
  const planner = createAshActions({ runtime: { status: async () => ({ available: true }), run: async options => {
    plannerPrompts.push(options.prompt); return { status: 'completed', text: JSON.stringify({ reply: 'No changes requested.', actions: [] }) };
  } } });
  await planner.propose(OWNER_ID, { ...current, requestId: randomUUID(), projectId: first.id }); await planner.waitForIdle();
  assert.equal(plannerPrompts.length, 1);
  assert.ok(plannerPrompts[0].length > 34_000);
  assert.ok(plannerPrompts[0].length <= 40_000, `Organizer prompt exceeds the runtime cap: ${plannerPrompts[0].length}`);
});
