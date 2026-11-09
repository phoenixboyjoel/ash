import type { Client, Transaction } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from './auth';
import { catalogDatabase, catalogScope } from './ash-catalog-store';
import { daybookConversationId } from './ash-chat-store';
import { getDaybookSource, validateDaybookSnapshot } from './daybook-source';
import { OWNER_ID, StoreError } from './store';
import { entryIsArchived } from './ash-home-folder-view';
import {
  ASH_HOME_FOLDER_DEPTH_LIMIT, ASH_HOME_FOLDER_LIMIT, ASH_HOME_FOLDER_NAME_LIMIT,
  type AshHomeFolderEntryRef, type AshHomeFolderLayout,
} from './ash-home-folder-types';

const id = z.uuid(), parentId = id.nullable();
const disposition = z.enum(['normal', 'on_hold']).optional();
const name = z.string().trim().min(1).max(ASH_HOME_FOLDER_NAME_LIMIT).refine(value => !/[\u0000-\u001f\u007f]/.test(value), 'Use a single-line folder name.');
const chatKey = z.string().min(1).max(2400).refine(value => !value.includes('\0'));
const entry = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('folder'), id }).strict(),
  z.object({ kind: z.literal('project'), id }).strict(),
  z.object({ kind: z.literal('chat'), id: chatKey }).strict(),
]);
const archivableEntry = z.object({ kind: z.enum(['folder', 'project']), id }).strict();
export const ashHomeFolderRequestSchema = z.object({ sourceOrigin: z.string().max(2048), expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1), requestId: id,
  command: z.discriminatedUnion('type', [
    z.object({ type: z.literal('create'), id, name, parentId, disposition }).strict(),
    z.object({ type: z.literal('rename'), id, name, disposition }).strict(),
    z.object({ type: z.literal('move'), entry, parentId, before: entry.nullable() }).strict(),
    z.object({ type: z.literal('remove'), id }).strict(),
    z.object({ type: z.literal('archive'), entry: archivableEntry }).strict(),
    z.object({ type: z.literal('restore'), entry: archivableEntry }).strict(),
  ]),
}).strict();
const position = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const layoutSchema = z.object({ revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  folders: z.array(z.object({ id, name, parentId, position, disposition: z.enum(['normal', 'on_hold', 'archived']).optional() }).strict()).max(ASH_HOME_FOLDER_LIMIT),
  placements: z.array(z.object({ projectId: id, parentId, position }).strict()),
  conversations: z.array(z.object({ chatKey, parentId, position }).strict()),
}).strict();
const initialized = new WeakMap<Client, Promise<void>>(), queues = new WeakMap<Client, Promise<void>>();
const changedSource = () => new StoreError('The Daybook connection changed. Reload Home before continuing.', 409);
const emptyLayout = (): AshHomeFolderLayout => ({ revision: 0, folders: [], placements: [], conversations: [] });
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); }

export async function ashHomeFolderDatabase() {
  const client = await catalogDatabase();
  if (!initialized.has(client)) {
    const ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_home_folder_layouts (
        owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,revision INTEGER NOT NULL,payload TEXT NOT NULL,
        updated_at TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin))`,
      `CREATE TABLE IF NOT EXISTS ash_home_folder_requests (
        owner_id TEXT NOT NULL,request_id TEXT NOT NULL,source_origin TEXT NOT NULL,input_json TEXT NOT NULL,
        result_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(owner_id,request_id))`,
    ], 'write').then(() => {});
    initialized.set(client, ready); ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client); return client;
}
async function transaction<T>(work: (tx: Transaction) => Promise<T>) {
  const client = await ashHomeFolderDatabase(), before = queues.get(client) ?? Promise.resolve();
  let release!: () => void; const after = new Promise<void>(resolve => { release = resolve; }); queues.set(client, after);
  await before;
  try {
    const tx = await client.transaction('write');
    try { const result = await work(tx); await tx.commit(); return result; }
    catch (error) { await tx.rollback().catch(() => {}); throw error; }
    finally { tx.close(); }
  } finally { release(); if (queues.get(client) === after) queues.delete(client); }
}
function validateTree(layout: AshHomeFolderLayout) {
  const archives = layout.folders.filter(folder => folder.disposition === 'archived');
  if (archives.length > 1 || archives.some(folder => folder.parentId !== null || folder.name !== 'Archive')) throw new StoreError('The protected Archive folder is invalid. The saved layout has been kept unchanged.', 409);
  const folders = new Map(layout.folders.map(folder => [folder.id, folder]));
  if (folders.size !== layout.folders.length || new Set(layout.placements.map(value => value.projectId)).size !== layout.placements.length || new Set(layout.conversations.map(value => value.chatKey)).size !== layout.conversations.length) throw new StoreError('The saved folder layout has duplicate identities.', 409);
  for (const folder of layout.folders) {
    const seen = new Set<string>(); let cursor: string | null = folder.id;
    while (cursor !== null) {
      if (seen.has(cursor)) throw new StoreError('A folder cannot be moved inside itself or one of its subfolders.', 409);
      seen.add(cursor);
      if (seen.size > ASH_HOME_FOLDER_DEPTH_LIMIT) throw new StoreError(`Folders can be nested up to ${ASH_HOME_FOLDER_DEPTH_LIMIT} levels.`, 409);
      const current = folders.get(cursor); if (!current) throw new StoreError('The parent folder no longer exists. Reload Home.', 409);
      cursor = current.parentId;
    }
  }
  for (const placement of layout.placements) if (placement.parentId !== null && !folders.has(placement.parentId)) throw new StoreError('The parent folder no longer exists. Reload Home.', 409);
  for (const placement of layout.conversations) if (placement.parentId === null || !folders.has(placement.parentId)) throw new StoreError('The conversation folder no longer exists. Reload Home.', 409);
}
function parseLayout(payload: unknown): AshHomeFolderLayout {
  try { const layout = layoutSchema.parse(JSON.parse(String(payload))); validateTree(layout); return layout; }
  catch { throw new StoreError('The saved folder layout could not be read. It has been kept unchanged.', 409); }
}
export async function readAshHomeFolderState(client: Pick<Client, 'execute'>, origin: string, owner = OWNER_ID): Promise<{ layout: AshHomeFolderLayout; updatedAt: string | null }> {
  catalogScope(origin, owner);
  const row = (await client.execute({ sql: 'SELECT revision,payload,updated_at FROM ash_home_folder_layouts WHERE owner_id=? AND source_origin=?', args: [owner, origin] })).rows[0];
  if (!row) return { layout: emptyLayout(), updatedAt: null };
  const layout = parseLayout(row.payload);
  if (layout.revision !== Number(row.revision)) throw new StoreError('The saved folder layout could not be read. It has been kept unchanged.', 409);
  return { layout, updatedAt: z.iso.datetime({ offset: true }).parse(String(row.updated_at)) };
}
async function readLayout(client: Pick<Client, 'execute'>, origin: string, owner: string) { return (await readAshHomeFolderState(client, origin, owner)).layout; }
/** Read-only metadata; absent/temporarily missing project placements are not removed. */
export async function getAshHomeFolderLayout(origin: string, owner = OWNER_ID): Promise<AshHomeFolderLayout> {
  catalogScope(origin, owner); return readLayout(await ashHomeFolderDatabase(), origin, owner);
}
type PositionedEntry = AshHomeFolderEntryRef & { parentId: string | null; position: number };
function positionedEntries(layout: AshHomeFolderLayout): PositionedEntry[] {
  return [
    ...layout.folders.map(folder => ({ kind: 'folder' as const, id: folder.id, parentId: folder.parentId, position: folder.position })),
    ...layout.placements.map(project => ({ kind: 'project' as const, id: project.projectId, parentId: project.parentId, position: project.position })),
    ...layout.conversations.map(chat => ({ kind: 'chat' as const, id: chat.chatKey, parentId: chat.parentId, position: chat.position })),
  ];
}
const sameEntry = (a: AshHomeFolderEntryRef, b: AshHomeFolderEntryRef) => a.kind === b.kind && a.id === b.id;
function siblings(layout: AshHomeFolderLayout, parent: string | null) {
  return positionedEntries(layout).filter(value => value.parentId === parent).sort((a, b) => a.position - b.position || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}
function applyPositions(layout: AshHomeFolderLayout, values: AshHomeFolderEntryRef[], parent: string | null) {
  values.forEach((value, index) => {
    const record = value.kind === 'folder' ? layout.folders.find(folder => folder.id === value.id) : value.kind === 'project' ? layout.placements.find(project => project.projectId === value.id) : layout.conversations.find(chat => chat.chatKey === value.id);
    if (!record) throw new StoreError('The moved item no longer exists. Reload Home.', 409);
    record.parentId = parent; record.position = index;
  });
}
function requireParent(layout: AshHomeFolderLayout, parent: string | null) {
  if (parent !== null && !layout.folders.some(folder => folder.id === parent)) throw new StoreError('The destination folder no longer exists. Reload Home.', 409);
}
function configurationFingerprint() {
  // These values are compared only in memory and never logged or saved in a receipt.
  return JSON.stringify([process.env.DAYBOOK_SOURCE_URL, process.env.DAYBOOK_SOURCE_TOKEN_FILE, process.env.APP_URL, process.env.ASH_DESKTOP_RUNTIME, process.env.NODE_ENV, process.env.VERCEL]);
}
async function knownChatKeys(tx: Transaction, origin: string, owner: string, projectIds: Set<string>) {
  const keys = new Set(['ash-home']);
  for (const row of (await tx.execute({ sql: 'SELECT chat_key FROM ash_catalog_chats WHERE owner_id=? AND source_origin=?', args: [owner, origin] })).rows) keys.add(`catalog:${String(row.chat_key)}`);
  if ((await tx.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ash_history_current'")).rows.length) {
    for (const row of (await tx.execute({ sql: 'SELECT chat_id FROM ash_history_current WHERE owner_id=? AND source_origin=?', args: [owner, origin] })).rows) keys.add(`catalog:chatgpt:${String(row.chat_id)}`);
  }
  const localProjects = new Set(projectIds);
  if ((await tx.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ash_memory_projects'")).rows.length) {
    for (const row of (await tx.execute({ sql: 'SELECT project_id FROM ash_memory_projects WHERE owner_id=? AND source_origin=?', args: [owner, origin] })).rows) localProjects.add(String(row.project_id));
  }
  const saved = new Set((await tx.execute({ sql: 'SELECT DISTINCT project_id FROM ash_turns WHERE owner_id=?', args: [owner] })).rows.map(row => String(row.project_id)));
  for (const projectId of localProjects) if (saved.has(daybookConversationId(origin, projectId))) keys.add(`ash-project:${projectId}`);
  return keys;
}
export async function setAshHomeFolder(input: unknown, owner = OWNER_ID): Promise<AshHomeFolderLayout> {
  ownerOnly(owner); const value = ashHomeFolderRequestSchema.parse(input); catalogScope(value.sourceOrigin, owner);
  const configuration = configurationFingerprint();
  const state = await getDaybookSource(owner);
  if (state.sourceOrigin !== value.sourceOrigin || configuration !== configurationFingerprint()) throw changedSource();
  if (!state.snapshot) throw new StoreError('A saved Daybook workspace is needed before arranging folders.', 409);
  const serialized = JSON.stringify(value);
  return transaction(async tx => {
    if (configuration !== configurationFingerprint()) throw changedSource();
    // The write transaction binds the project list and source to this mutation, including accepted replays.
    const source = (await tx.execute({ sql: 'SELECT source_origin,snapshot_payload FROM daybook_source_state WHERE owner_id=?', args: [owner] })).rows[0];
    if (!source || source.source_origin !== value.sourceOrigin || !source.snapshot_payload) throw changedSource();
    const snapshot = validateDaybookSnapshot(JSON.parse(String(source.snapshot_payload)), value.sourceOrigin);
    const receipt = (await tx.execute({ sql: 'SELECT source_origin,input_json,result_json FROM ash_home_folder_requests WHERE owner_id=? AND request_id=?', args: [owner, value.requestId] })).rows[0];
    if (receipt) {
      if (receipt.source_origin !== value.sourceOrigin || receipt.input_json !== serialized) throw new StoreError('This request identifier was already used for a different folder change.', 409);
      if (configuration !== configurationFingerprint()) throw changedSource();
      return parseLayout(receipt.result_json);
    }
    const layout = await readLayout(tx, value.sourceOrigin, owner);
    if (layout.revision !== value.expectedRevision) throw new StoreError('The folder layout changed elsewhere. Reload Home before moving it again.', 409);
    const projects = snapshot.items.filter(item => item.kind === 'project').sort((a, b) => Number(['done', 'archived'].includes(a.status)) - Number(['done', 'archived'].includes(b.status)) || a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
    const projectIds = new Set(projects.map(project => project.id)), placed = new Set(layout.placements.map(project => project.projectId));
    let rootPosition = Math.max(-1, ...siblings(layout, null).map(value => value.position)) + 1;
    for (const project of projects) if (!placed.has(project.id)) layout.placements.push({ projectId: project.id, parentId: null, position: rootPosition++ });
    const command = value.command;
    if (command.type === 'create') {
      requireParent(layout, command.parentId);
      if (layout.folders.some(folder => folder.id === command.id)) throw new StoreError('That folder already exists.', 409);
      if (layout.folders.length >= ASH_HOME_FOLDER_LIMIT) throw new StoreError(`Home can contain up to ${ASH_HOME_FOLDER_LIMIT} folders.`, 409);
      const position = Math.max(-1, ...siblings(layout, command.parentId).map(value => value.position)) + 1;
      layout.folders.push({ id: command.id, name: command.name, parentId: command.parentId, position, ...(command.disposition ? { disposition: command.disposition } : {}) });
    } else if (command.type === 'rename') {
      const folder = layout.folders.find(folder => folder.id === command.id);
      if (!folder) throw new StoreError('The folder no longer exists. Reload Home.', 404);
      if (folder.disposition === 'archived') throw new StoreError('Archive is a protected Home folder and cannot be renamed.', 409);
      folder.name = command.name;
      if (command.disposition !== undefined) folder.disposition = command.disposition;
    } else if (command.type === 'remove') {
      if (!layout.folders.some(folder => folder.id === command.id)) throw new StoreError('The folder no longer exists. Reload Home.', 404);
      if (layout.folders.find(folder => folder.id === command.id)!.disposition === 'archived') throw new StoreError('Archive is a protected Home folder and cannot be removed.', 409);
      if (siblings(layout, command.id).length) throw new StoreError('Move the contents out before removing this folder. Saved projects and conversations that are temporarily unavailable also keep their place.', 409);
      const parent = layout.folders.find(folder => folder.id === command.id)!.parentId;
      layout.folders = layout.folders.filter(folder => folder.id !== command.id);
      applyPositions(layout, siblings(layout, parent), parent);
    } else if (command.type === 'archive' || command.type === 'restore') {
      const moved = positionedEntries(layout).find(entry => sameEntry(entry, command.entry));
      if (!moved || (command.type === 'archive' && command.entry.kind === 'project' && !projectIds.has(command.entry.id))) throw new StoreError('That item is not in the current Home workspace.', 404);
      if (command.entry.kind === 'folder' && layout.folders.find(folder => folder.id === command.entry.id)?.disposition === 'archived') throw new StoreError('Archive is a protected Home folder and cannot be moved.', 409);
      const archived = entryIsArchived(layout, command.entry);
      if (command.type === 'restore' && !archived) throw new StoreError('That item is not in Archive. Reload Home.', 409);
      if (command.type === 'archive' && archived) throw new StoreError('That item is already in Archive.', 409);
      let destination: string | null = null;
      if (command.type === 'archive') {
        let archive = layout.folders.find(folder => folder.disposition === 'archived');
        if (!archive) {
          if (layout.folders.length >= ASH_HOME_FOLDER_LIMIT) throw new StoreError(`Home can contain up to ${ASH_HOME_FOLDER_LIMIT} folders. Remove an empty folder before creating Archive.`, 409);
          archive = { id: randomUUID(), name: 'Archive', parentId: null, position: 0, disposition: 'archived' };
          const root = siblings(layout, null);
          layout.folders.push(archive);
          // Keep root groups visible together, followed by Archive, before the long project list.
          applyPositions(layout, [...root.filter(entry => entry.kind === 'folder'), { kind: 'folder', id: archive.id }, ...root.filter(entry => entry.kind !== 'folder')], null);
        }
        destination = archive.id;
      }
      applyPositions(layout, siblings(layout, moved.parentId).filter(entry => !sameEntry(entry, command.entry)), moved.parentId);
      applyPositions(layout, [...siblings(layout, destination).filter(entry => !sameEntry(entry, command.entry)), command.entry], destination);
    } else {
      requireParent(layout, command.parentId);
      if (command.entry.kind === 'project' && !projectIds.has(command.entry.id)) throw new StoreError('That project is not in the current Home workspace.', 404);
      const chats = command.entry.kind === 'chat' || command.before?.kind === 'chat' ? await knownChatKeys(tx, value.sourceOrigin, owner, projectIds) : new Set<string>();
      if (command.entry.kind === 'chat' && !chats.has(command.entry.id)) throw new StoreError('That conversation is not in the current Home workspace.', 404);
      if (command.entry.kind === 'chat' && !layout.conversations.some(chat => chat.chatKey === command.entry.id)) layout.conversations.push({ chatKey: command.entry.id, parentId: command.parentId, position: Number.MAX_SAFE_INTEGER });
      const moved = positionedEntries(layout).find(entry => sameEntry(entry, command.entry));
      if (!moved) throw new StoreError('The moved folder no longer exists. Reload Home.', 404);
      if (command.entry.kind === 'folder' && layout.folders.find(folder => folder.id === command.entry.id)?.disposition === 'archived') throw new StoreError('Archive is a protected Home folder and cannot be moved.', 409);
      if (command.before?.kind === 'project' && !projectIds.has(command.before.id)) throw new StoreError('The project used as a position is no longer available. Reload Home.', 409);
      if (command.before?.kind === 'chat' && !chats.has(command.before.id)) throw new StoreError('The conversation used as a position is no longer available. Reload Home.', 409);
      if (command.entry.kind === 'chat' && command.parentId === null) {
        if (command.before !== null) throw new StoreError('Conversations return to the Home conversation list without a folder position.', 409);
        layout.conversations = layout.conversations.filter(chat => chat.chatKey !== command.entry.id);
        applyPositions(layout, siblings(layout, moved.parentId), moved.parentId);
      } else {
      const destination: AshHomeFolderEntryRef[] = siblings(layout, command.parentId).filter(entry => !sameEntry(entry, command.entry));
      const beforeIndex = command.before === null ? destination.length : destination.findIndex(entry => sameEntry(entry, command.before!));
      if (beforeIndex < 0) throw new StoreError('The requested position is no longer in that folder. Reload Home.', 409);
      destination.splice(beforeIndex, 0, command.entry);
      if (moved.parentId !== command.parentId) applyPositions(layout, siblings(layout, moved.parentId).filter(entry => !sameEntry(entry, command.entry)), moved.parentId);
      applyPositions(layout, destination, command.parentId);
      }
    }
    validateTree(layout);
    layout.revision++;
    const result = JSON.stringify(layout), now = new Date().toISOString();
    await tx.execute({ sql: `INSERT INTO ash_home_folder_layouts(owner_id,source_origin,revision,payload,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(owner_id,source_origin) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,updated_at=excluded.updated_at`,
      args: [owner, value.sourceOrigin, layout.revision, result, now] });
    await tx.execute({ sql: 'INSERT INTO ash_home_folder_requests(owner_id,request_id,source_origin,input_json,result_json,created_at) VALUES(?,?,?,?,?,?)', args: [owner, value.requestId, value.sourceOrigin, serialized, result, now] });
    if (configuration !== configurationFingerprint()) throw changedSource();
    return layout;
  });
}
export function createAshHomeFolderHandlers(service = setAshHomeFolder) {
  return { async POST(request: Request) {
    try { const owner = await requireOwner(request); assertSameOrigin(request); return json(await service(await readJson(request), owner)); }
    catch (error) { return apiError(error); }
  } };
}
