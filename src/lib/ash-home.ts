import type { Client } from '@libsql/client';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from './auth';
import { getDaybookSource } from './daybook-source';
import { getCatalogState, catalogScope } from './ash-catalog-store';
import { daybookConversationId, homeConversationId } from './ash-chat-store';
import { db, OWNER_ID, StoreError } from './store';
import { getAshHomeFolderLayout } from './ash-home-folders';
import { listHistory } from './ash-history-store';
import { mergeHistoryIntoHome } from './ash-history-home';
import type { AshHomeConversation, AshHomeProject, AshHomeView } from './ash-home-types';

export type { AshHomeConversation, AshHomeProject, AshHomeView } from './ash-home-types';
const initialized = new WeakMap<Client, Promise<void>>();
const coverage = 'History coverage is partial. The live connection lists recent and pinned chats; older ChatGPT conversations require an account export. Imported conversations are saved locally. A connected project does not mean its entire history has transferred.';
const starSchema = z.object({ sourceOrigin: z.string().max(2048), chatKey: z.string().min(1).max(2400).refine(value => !value.includes('\0')), starred: z.boolean() }).strict();
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); }
async function database() {
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.execute(`CREATE TABLE IF NOT EXISTS ash_home_stars (
      owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,chat_key TEXT NOT NULL,starred INTEGER NOT NULL,
      updated_at TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin,chat_key))`).then(() => {});
    initialized.set(client, ready); ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client); return client;
}
export function assertAshHomeSource(expected: string | null, actual: string | null) {
  if (expected !== null && expected !== actual) throw new StoreError('The Daybook connection changed. Reload Home before continuing.', 409);
}
/** A read of current saved metadata only. It cannot refresh, import projects, or run model work. */
export async function getAshHomeView(owner = OWNER_ID): Promise<AshHomeView> {
  ownerOnly(owner);
  const state = await getDaybookSource(owner);
  const view: AshHomeView = { sourceOrigin: state.sourceOrigin, available: !!state.snapshot, displayName: state.snapshot?.settings.displayName ?? 'Joel',
    timezone: state.snapshot?.settings.timezone ?? 'America/Los_Angeles', fetchedAt: state.fetchedAt, generatedAt: state.generatedAt,
    stale: state.stale, lastError: state.lastError, catalogObservedAt: null, projects: [], chats: [], homeChatKey: 'ash-home', coverage,
    folderLayout: { revision: 0, folders: [], placements: [], conversations: [] } };
  if (!state.sourceOrigin) return view;
  const origin = state.sourceOrigin, client = await database();
  view.folderLayout = await getAshHomeFolderLayout(origin, owner);
  const catalog = await getCatalogState(origin, owner);
  view.catalogObservedAt = catalog.observedAt;
  const projects = (state.snapshot?.items ?? []).filter(item => item.kind === 'project');
  const projectIds = new Set(projects.map(project => project.id));
  const catalogByProject = new Map(catalog.entries.filter(entry => entry.daybookProjectId).map(entry => [entry.daybookProjectId!, entry]));
  const sourceProjects = new Map<string, string[]>();
  for (const entry of catalog.entries) if (entry.daybookProjectId && projectIds.has(entry.daybookProjectId)) {
    for (const key of entry.sourceKeys) sourceProjects.set(key, [...(sourceProjects.get(key) ?? []), entry.daybookProjectId]);
  }
  view.chats = catalog.chats.map(chat => ({ key: `catalog:${chat.key}`, title: chat.title, summary: chat.summary,
    updatedAt: chat.updatedAt, kind: 'catalog', source: chat.source,
    projectIds: [...new Set(chat.projectSourceKeys.flatMap(key => sourceProjects.get(key) ?? []))],
    starred: chat.pinned, available: chat.available, url: chat.url, projectId: null }));
  view.chats = mergeHistoryIntoHome(view.chats, await listHistory(origin, owner), sourceProjects);
  // The exact source mappings keep local sample chats and another Daybook origin out of Home.
  const known = new Map(projects.map(project => [project.id, project.title]));
  const mappingExists = (await client.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ash_memory_projects'")).rows.length;
  if (mappingExists) for (const row of (await client.execute({ sql: 'SELECT project_id,title FROM ash_memory_projects WHERE owner_id=? AND source_origin=?', args: [owner, origin] })).rows) {
    if (!known.has(String(row.project_id))) known.set(String(row.project_id), String(row.title));
  }
  const scoped = new Map([...known].map(([id, title]) => [daybookConversationId(origin, id), { id, title }]));
  const homeIdentity = homeConversationId(origin);
  scoped.set(homeIdentity, { id: '', title: 'Talk to Ash' });
  const summaries = await client.execute({ sql: `SELECT project_id,MAX(updated_at) AS updated_at FROM ash_turns WHERE owner_id=? GROUP BY project_id`, args: [owner] });
  const latest = new Map(summaries.rows.map(row => [String(row.project_id), String(row.updated_at)]));
  for (const [identity, project] of scoped) {
    const isHome = identity === homeIdentity;
    if (!isHome && !latest.has(identity)) continue;
    view.chats.push({ key: isHome ? 'ash-home' : `ash-project:${project.id}`, title: isHome ? 'Talk to Ash' : `Ash · ${project.title}`,
      summary: isHome ? 'Your conversation across projects.' : 'Your saved conversation with Ash.', updatedAt: latest.get(identity) ?? null,
      kind: isHome ? 'ash-home' : 'ash-project', source: 'ash', projectIds: isHome || !projectIds.has(project.id) ? [] : [project.id],
      starred: false, available: isHome ? !!state.snapshot || latest.has(identity) : true, url: null, projectId: isHome ? null : project.id });
  }
  const preferences = (await client.execute({ sql: 'SELECT chat_key,starred FROM ash_home_stars WHERE owner_id=? AND source_origin=?', args: [owner, origin] })).rows;
  const starred = new Map(preferences.map(row => [String(row.chat_key), Boolean(row.starred)]));
  for (const chat of view.chats) if (starred.has(chat.key)) chat.starred = starred.get(chat.key)!;
  view.chats.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.title.localeCompare(b.title));
  view.projects = projects.map(project => {
    const entry = catalogByProject.get(project.id);
    return { id: project.id, title: project.title, body: project.body, nextAction: project.nextAction,
      status: project.status, updatedAt: project.updatedAt, catalogId: entry?.id ?? null,
      importedSummary: entry?.summary ?? null,
      needsReview: !!entry && !entry.reviewedAt && project.status === 'someday', sourceMissing: !!entry && (entry.sourceMissing || !entry.available),
      chatKeys: view.chats.filter(chat => chat.projectIds.includes(project.id)).map(chat => chat.key) };
  });
  // Configuration may change while metadata is read; never return a mixed-origin view.
  assertAshHomeSource(origin, (await getDaybookSource(owner)).sourceOrigin);
  return view;
}
export async function setAshHomeStar(input: unknown, owner = OWNER_ID) {
  ownerOnly(owner); const value = starSchema.parse(input); catalogScope(value.sourceOrigin, owner);
  const view = await getAshHomeView(owner); assertAshHomeSource(value.sourceOrigin, view.sourceOrigin);
  if (!view.chats.some(chat => chat.key === value.chatKey)) throw new StoreError('Conversation not found in Home.', 404);
  assertAshHomeSource(value.sourceOrigin, (await getDaybookSource(owner)).sourceOrigin);
  const result = await (await database()).execute({ sql: `INSERT INTO ash_home_stars(owner_id,source_origin,chat_key,starred,updated_at)
    SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM daybook_source_state WHERE owner_id=? AND source_origin=?)
    ON CONFLICT(owner_id,source_origin,chat_key) DO UPDATE SET starred=excluded.starred,updated_at=excluded.updated_at`,
    args: [owner, value.sourceOrigin, value.chatKey, Number(value.starred), new Date().toISOString(), owner, value.sourceOrigin] });
  if (!result.rowsAffected) throw new StoreError('The Daybook connection changed. Reload Home before continuing.', 409);
  return { chatKey: value.chatKey, starred: value.starred };
}
export function createAshHomeHandlers(service = { view: getAshHomeView, star: setAshHomeStar }) {
  return {
    async GET(request: Request) {
      try { const owner = await requireOwner(request); const result = await service.view(owner);
        assertAshHomeSource(new URL(request.url).searchParams.get('sourceOrigin'), result.sourceOrigin); return json(result); }
      catch (error) { return apiError(error); }
    },
    async STAR(request: Request) {
      try { const owner = await requireOwner(request); assertSameOrigin(request); return json(await service.star(await readJson(request), owner)); }
      catch (error) { return apiError(error); }
    },
  };
}
