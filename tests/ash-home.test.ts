import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createAshHomeHandlers, getAshHomeView, setAshHomeStar } from '../src/lib/ash-home';
import { ashHomeChatContext, createAshHomeChatHandlers } from '../src/lib/ash-home-chat';
import { createAshChatService } from '../src/lib/ash-chat';
import { getAshHomeFolderLayout, setAshHomeFolder } from '../src/lib/ash-home-folders';
import { ASH_HOME_CHAT_KEY, claimAshTurn, daybookConversationId, finishAshTurn, homeConversationId, readAshConversation } from '../src/lib/ash-chat-store';
import { applyCatalogObservation, catalogDatabase } from '../src/lib/ash-catalog-store';
import { buildAshMemoryContext, createAshMemory, exportAshMemorySnapshot, getAshMemoryView, updateAshMemory } from '../src/lib/ash-memory';
import { createDaybookSource, getDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { closeDatabase, db, execute, itemSchema, listItems, OWNER_ID } from '../src/lib/store';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import type { OrganizerItem } from '../src/lib/types';

const oldEnv = { ...process.env };
const origin = 'https://home.example.test', otherOrigin = 'https://other-home.example.test';
const envKeys = ['NODE_ENV', 'VERCEL', 'APP_URL', 'DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'DAYBOOK_SOURCE_URL', 'DAYBOOK_SOURCE_TOKEN_FILE', 'ASH_CATALOG_ENABLED'] as const;
let directory: string, cookie: string;
let projects: OrganizerItem[];
const project = (title: string): OrganizerItem => ({ ...itemSchema.parse({ kind: 'project', title, body: 'The blue lantern is the useful next experiment.', nextAction: 'Try the blue lantern.' }), id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
function snapshot(source = origin): DaybookSnapshot {
  return { formatVersion: 1, generatedAt: new Date().toISOString(), source: { id: 'daybook', origin: source }, items: projects,
    settings: { displayName: 'Sample owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
}
async function seed(source = origin) {
  process.env.DAYBOOK_SOURCE_URL = source;
  await createDaybookSource({ readToken: async () => `ashd_${'a'.repeat(43)}`, fetch: async () => Response.json(snapshot(source)) }).refreshDaybookSource();
}
const request = (method = 'GET', body?: unknown, authenticated = true, browserOrigin = 'http://localhost:3047', query = '') => new Request(`http://localhost:3047/api/daybook/home${query}`, {
  method, headers: { ...(authenticated ? { cookie } : {}), ...(method === 'GET' ? {} : { origin: browserOrigin, 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const input = (message = 'Help me choose the next blue lantern experiment.') => ({ requestId: randomUUID(), message, sourceOrigin: origin });
type Runtime = Parameters<typeof createAshChatService>[0];
const runtime = (run: Runtime['run']): Runtime => ({ status: async () => ({ available: true, model: 'test-model' }), run });
const events = async (response: Response) => (await response.text()).trim().split('\n').map(value => JSON.parse(value));
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-home-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'home.db').replaceAll('\\', '/')}`, APP_URL: 'http://localhost:3047',
    SESSION_SECRET: 'home-test-only-session-secret-at-least32', SETUP_TOKEN: 'home-test-only-setup-token', DAYBOOK_SOURCE_URL: origin,
    DAYBOOK_SOURCE_TOKEN_FILE: join(directory, 'token'), ASH_CATALOG_ENABLED: '1' });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'home-test-only-password'));
  await getDaybookSource(); await catalogDatabase(); await getAshHomeView();
  await getAshMemoryView({ sourceOrigin: origin, projects: [] });
});
beforeEach(async () => {
  process.env.DAYBOOK_SOURCE_URL = origin;
  await (await db()).batch(['ash_turns', 'ash_conversations', 'ash_home_stars', 'ash_memories', 'ash_memory_exclusions', 'ash_memory_projects',
    'daybook_items', 'daybook_source_state', 'daybook_source_schedule', 'ash_catalog_state', 'ash_catalog_entries', 'ash_catalog_keys', 'ash_catalog_chats', 'items', 'ash_home_folder_layouts', 'ash_home_folder_requests'].map(table => `DELETE FROM ${table}`), 'write');
  projects = [project('Lantern garden'), project('Paper harbor')]; await seed();
});
after(async () => {
  closeDatabase(); for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else Object.assign(process.env, { [key]: oldEnv[key] }); }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('Home and chat endpoints authenticate and check browser origin before any data or runtime work', async () => {
  let reads = 0, writes = 0, chats = 0;
  const handlers = createAshHomeHandlers({ view: async () => { reads++; return getAshHomeView(); }, star: async value => { writes++; return setAshHomeStar(value); } });
  const chat = createAshHomeChatHandlers(createAshChatService(runtime(async () => { chats++; return { text: 'Done', status: 'completed' }; }), undefined, 'home', ashHomeChatContext));
  assert.equal((await handlers.GET(request('GET', undefined, false))).status, 401);
  assert.equal((await handlers.STAR(request('POST', {}, false))).status, 401);
  assert.equal((await handlers.STAR(request('POST', {}, true, 'https://foreign.test'))).status, 403);
  assert.equal((await chat.GET(request('GET', undefined, false))).status, 401);
  assert.equal((await chat.POST(request('POST', input(), false))).status, 401);
  assert.equal((await chat.POST(request('POST', input(), true, 'https://foreign.test'))).status, 403);
  assert.equal((await chat.CANCEL(request('POST', { requestId: randomUUID(), sourceOrigin: origin }, true, 'https://foreign.test'))).status, 403);
  assert.deepEqual({ reads, writes, chats }, { reads: 0, writes: 0, chats: 0 });
  assert.equal((await handlers.GET(request('GET', undefined, true, undefined, '?sourceOrigin=' + encodeURIComponent(otherOrigin)))).status, 409);
  assert.equal((await chat.GET(request('GET', undefined, true, undefined, '?sourceOrigin=' + encodeURIComponent(otherOrigin)))).status, 409);
  assert.equal((await chat.POST(request('POST', { ...input(), sourceOrigin: otherOrigin }))).status, 409);
  assert.equal((await chat.POST(request('POST', { requestId: randomUUID(), message: 'No source' }))).status, 409);
  assert.equal(chats, 0);
});

test('Home briefing excludes archived recommendations while explicit search preserves history and source status', async () => {
  const archived = projects[0], task = { ...project('Copper spire task'), kind: 'task' as const, projectId: archived.id };
  projects.push(task); await seed();
  const before = JSON.stringify((await getDaybookSource()).snapshot);
  await setAshHomeFolder({ sourceOrigin: origin, expectedRevision: 0, requestId: randomUUID(), command: { type: 'archive', entry: { kind: 'project', id: archived.id } } });
  const generic = await ashHomeChatContext.snapshot(OWNER_ID, 'What should I work on next?');
  assert.doesNotMatch(generic.briefing, new RegExp(archived.title + '|Copper spire task'));
  assert.match(generic.briefing, /Paper harbor/);
  assert.equal(generic.items.some(item => item.id === archived.id), true, 'Full memory scope remains available');
  for (const query of [archived.title, archived.id, 'Show archived projects']) {
    const explicit = await ashHomeChatContext.snapshot(OWNER_ID, query);
    assert.match(explicit.briefing, new RegExp(archived.title)); assert.match(explicit.briefing, /"archived":true/);
    assert.match(explicit.briefing, /Copper spire task/);
  }
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), before);
});

test('a folder change after Home briefing preparation blocks stale model input', async () => {
  let runs = 0;
  const service = createAshChatService(runtime(async () => { runs++; return { text: 'Unreachable', status: 'completed' }; }), undefined, 'home', {
    snapshot: async (owner, query) => {
      const context = await ashHomeChatContext.snapshot(owner, query);
      await setAshHomeFolder({ sourceOrigin: origin, expectedRevision: (await getAshHomeFolderLayout(origin)).revision, requestId: randomUUID(), command: { type: 'archive', entry: { kind: 'project', id: projects[0].id } } });
      return context;
    },
  });
  const result = await events(await service.send(ASH_HOME_CHAT_KEY, OWNER_ID, input()));
  assert.equal(result.at(-1).type, 'error'); assert.match(result.at(-1).message, /folder layout changed/); assert.equal(runs, 0);
});

test('real catalog identities, imported stars, and durable local overrides stay source and owner scoped', async () => {
  const chatId = randomUUID(), chatKey = `codex:local:${chatId}`;
  const observation = { formatVersion: 1 as const, observedAt: new Date().toISOString(), sources: [], entries: [], chats: [{ key: chatKey, source: 'codex' as const,
    id: chatId, hostId: 'local', title: 'Existing external conversation', summary: 'Only observed metadata', updatedAt: null, projectSourceKeys: [], cwd: null,
    url: `codex://threads/${chatId}`, pinned: true, available: true }] };
  await applyCatalogObservation(origin, observation);
  let view = await getAshHomeView();
  assert.equal(view.projects.length, 2); assert.equal(view.chats.find(chat => chat.key === `catalog:${chatKey}`)?.starred, true);
  assert.equal(view.chats.filter(chat => chat.kind === 'ash-project').length, 0);
  await setAshHomeStar({ sourceOrigin: origin, chatKey: `catalog:${chatKey}`, starred: false });
  closeDatabase(); view = await getAshHomeView(); assert.equal(view.chats.find(chat => chat.key === `catalog:${chatKey}`)?.starred, false);
  await applyCatalogObservation(origin, { ...observation, observedAt: new Date().toISOString() });
  assert.equal((await getAshHomeView()).chats.find(chat => chat.key === `catalog:${chatKey}`)?.starred, false);
  assert.equal(JSON.parse(String((await execute('SELECT payload FROM ash_catalog_chats WHERE source_origin=?', [origin])).rows[0].payload)).pinned, true);
  await assert.rejects(() => setAshHomeStar({ sourceOrigin: otherOrigin, chatKey: `catalog:${chatKey}`, starred: true }), /connection changed/);
  await assert.rejects(() => setAshHomeStar({ sourceOrigin: origin, chatKey: 'catalog:not-real', starred: true }), /not found/);
  await assert.rejects(() => getAshHomeView('another-owner'), /Unknown owner/);
  await seed(otherOrigin); await applyCatalogObservation(otherOrigin, observation);
  assert.equal((await getAshHomeView()).chats.find(chat => chat.key === `catalog:${chatKey}`)?.starred, true);
});

test('Home conversation is real, source bound, idempotent, persistent and uses updated shared memory without creating a project', async () => {
  const memoryId = randomUUID();
  await createAshMemory({ sourceOrigin: origin, projects, id: memoryId, text: 'Old remembered lantern preference' });
  await updateAshMemory({ sourceOrigin: origin, projects, id: memoryId, expectedRevision: 1, text: 'Updated Markdown preference: keep the lantern experiment small.' });
  const prompts: string[] = [];
  const provider = runtime(async options => { prompts.push(options.prompt); options.onDelta?.('Try a small lantern experiment.'); return { text: 'Try a small lantern experiment.', status: 'completed' }; });
  const service = createAshChatService(provider, undefined, 'home', ashHomeChatContext);
  const before = JSON.stringify((await getDaybookSource()).snapshot);
  const message = input();
  assert.equal((await events(await service.send(ASH_HOME_CHAT_KEY, OWNER_ID, message))).at(-1).type, 'done');
  assert.match(prompts[0], /Updated Markdown preference/); assert.doesNotMatch(prompts[0], /Old remembered lantern preference/);
  assert.match(prompts[0], /Lantern garden/); assert.match(prompts[0], /Paper harbor/); assert.match(prompts[0], /The blue lantern is the useful next experiment/);
  assert.match(prompts[0], /capable workspace assistant/); assert.match(prompts[0], /use the provided workspace tools/i); assert.ok(prompts[0].length < 40000);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot), before); assert.deepEqual(await listItems(), []);
  assert.equal((await events(await service.send(ASH_HOME_CHAT_KEY, OWNER_ID, message)))[0].reused, true); assert.equal(prompts.length, 1);
  await assert.rejects(() => service.send(ASH_HOME_CHAT_KEY, OWNER_ID, { ...message, message: 'Changed duplicate' }), /identifier/);
  await assert.rejects(() => service.view(projects[0].id, OWNER_ID), /Conversation not found/);
  closeDatabase();
  const resumed = createAshChatService(provider, undefined, 'home', ashHomeChatContext);
  assert.equal((await resumed.view(ASH_HOME_CHAT_KEY, OWNER_ID)).conversation.messages.length, 2);
  await events(await resumed.send(ASH_HOME_CHAT_KEY, OWNER_ID, input('Continue from that small experiment.')));
  assert.match(prompts[1], /Try a small lantern experiment/);
  assert.notEqual(homeConversationId(origin), homeConversationId(otherOrigin)); assert.notEqual(homeConversationId(origin), daybookConversationId(origin, ASH_HOME_CHAT_KEY));
  await seed(otherOrigin); assert.equal((await resumed.view(ASH_HOME_CHAT_KEY, OWNER_ID)).conversation.messages.length, 0);
  await assert.rejects(() => resumed.send(ASH_HOME_CHAT_KEY, OWNER_ID, input()), /connection changed/);
  assert.equal((await readAshConversation(homeConversationId(origin))).messages.length, 4);
});

test('catalog links use exact connected identities and preserve review and missing-source caveats', async () => {
  projects[0].status = 'someday'; await seed();
  const chatId = randomUUID(), sourceKey = `codex_project:${randomUUID()}`;
  const catalog = await applyCatalogObservation(origin, { formatVersion: 1, observedAt: new Date().toISOString(), sources: [],
    entries: [{ sourceKeys: [sourceKey], title: projects[0].title, kind: 'project', paths: [], links: [], summary: 'Historical observed summary.',
      sourceUpdatedAt: null, reportedStatus: null, aliases: [], available: false }],
    chats: [{ key: `codex:local:${chatId}`, source: 'codex', id: chatId, hostId: 'local', title: 'Observed connected chat', summary: '', updatedAt: null,
      projectSourceKeys: [sourceKey], cwd: null, url: `codex://threads/${chatId}`, pinned: false, available: false }] });
  // Fixture only: connecting an already existing test project, without exercising owner import.
  await execute('UPDATE ash_catalog_entries SET daybook_project_id=?,source_missing=1 WHERE owner_id=? AND source_origin=? AND id=?', [projects[0].id, OWNER_ID, origin, catalog.entries[0].id]);
  const view = await getAshHomeView();
  const connected = view.projects.find(project => project.id === projects[0].id)!;
  assert.equal(connected.needsReview, true); assert.equal(connected.sourceMissing, true); assert.equal(connected.chatKeys.length, 1);
  assert.equal(connected.importedSummary, 'Historical observed summary.');
  const native = view.projects.find(project => project.id === projects[1].id)!;
  assert.equal(native.needsReview, false); assert.equal(native.sourceMissing, false); assert.equal(native.chatKeys.length, 0);
  assert.equal(native.importedSummary, null);
  assert.deepEqual(view.chats.find(chat => chat.key === `catalog:codex:local:${chatId}`)?.projectIds, [projects[0].id]);
});

test('completed Home discussions enter local recall with source and Forget boundaries while portable v1 export remains compatible', async () => {
  const service = createAshChatService(runtime(async () => ({ text: 'An amber sail is only a suggestion, not a saved task.', status: 'completed' })), undefined, 'home', ashHomeChatContext);
  const message = input('Discuss the amber sail.'); await events(await service.send(ASH_HOME_CHAT_KEY, OWNER_ID, message));
  const scope = { sourceOrigin: origin, projects };
  const view = await getAshMemoryView({ ...scope, query: 'amber sail' });
  assert.equal(view.discussions.length, 1); assert.equal(view.discussions[0].projectId, null); assert.equal(view.discussions[0].id, message.requestId);
  const recalled = await buildAshMemoryContext({ ...scope, query: 'amber sail' }); assert.match(recalled.text, /amber sail/);
  assert.doesNotMatch((await buildAshMemoryContext({ sourceOrigin: otherOrigin, projects: [], query: 'amber sail' })).text, /An amber sail/);
  const state = await getDaybookSource();
  const exported = await exportAshMemorySnapshot({ ...scope, sourceGeneratedAt: state.generatedAt!, sourceFetchedAt: state.fetchedAt! });
  assert.equal(exported.snapshot.discussions.length, 0);
  assert.equal(exported.serialized.includes(message.requestId), false);
  await execute('INSERT INTO ash_memory_exclusions(owner_id,source_origin,source_kind,source_id,forgotten,updated_at) VALUES(?,?,?,?,1,?)', [OWNER_ID, origin, 'chat', message.requestId, new Date().toISOString()]);
  assert.equal((await getAshMemoryView({ ...scope, query: 'amber sail' })).discussions.length, 0);
  assert.doesNotMatch((await buildAshMemoryContext({ ...scope, query: 'amber sail' })).text, /An amber sail/);
});

test('Home cancellation preserves partial reply and cannot stop another scope; claims reject forged identities', async () => {
  let started!: () => void; const running = new Promise<void>(resolve => { started = resolve; });
  const provider = runtime(async options => { options.onDelta?.('Partial reply'); started(); await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => resolve(), { once: true })); return { text: 'Partial reply', status: 'interrupted' }; });
  const service = createAshChatService(provider, undefined, 'home', ashHomeChatContext);
  const message = input(); const response = await service.send(ASH_HOME_CHAT_KEY, OWNER_ID, message); await running;
  await assert.rejects(() => service.cancel(ASH_HOME_CHAT_KEY, OWNER_ID, { requestId: message.requestId, sourceOrigin: otherOrigin }), /connection changed/);
  await assert.rejects(() => service.cancel(projects[0].id, OWNER_ID, { requestId: message.requestId, sourceOrigin: origin }), /Conversation not found/);
  assert.deepEqual(await service.cancel(ASH_HOME_CHAT_KEY, OWNER_ID, { requestId: message.requestId, sourceOrigin: origin }), { stopping: true });
  assert.equal((await events(response)).at(-1).message.status, 'interrupted');
  await assert.rejects(() => claimAshTurn({ requestId: randomUUID(), projectId: projects[0].id, homeSource: origin, message: 'forged', contextSnapshot: '', contextGeneratedAt: new Date().toISOString() }), /Invalid Home conversation identity/);
  await assert.rejects(() => claimAshTurn({ requestId: randomUUID(), projectId: homeConversationId(origin), homeSource: origin, projectSource: { origin, projectId: projects[0].id }, message: 'mixed', contextSnapshot: '', contextGeneratedAt: new Date().toISOString() }), /Invalid Daybook conversation identity|Invalid Home/);
});
