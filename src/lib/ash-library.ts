import type { Client, Transaction } from '@libsql/client';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from './auth';
import { catalogDatabase, catalogScope } from './ash-catalog-store';
import { getDaybookSource, validateDaybookSnapshot } from './daybook-source';
import { OWNER_ID, StoreError } from './store';
import { emptyLibrary, libraryRequestSchema, libraryStateSchema, type AshLibraryState } from './ash-library-types';
import { readAshHomeFolderState } from './ash-home-folders';
import { channelKey } from './ash-youtube-types';

const initialized = new WeakMap<Client, Promise<void>>(), queues = new WeakMap<Client, Promise<void>>();
const changedSource = () => new StoreError('The workspace connection changed. Reload the project library.', 409);
function fingerprint() { return JSON.stringify([process.env.DAYBOOK_SOURCE_URL, process.env.DAYBOOK_SOURCE_TOKEN_FILE, process.env.APP_URL, process.env.ASH_DESKTOP_RUNTIME, process.env.NODE_ENV, process.env.VERCEL]); }
export async function libraryDatabase() {
  const client = await catalogDatabase();
  if (!initialized.has(client)) {
    const ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_project_libraries (owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,revision INTEGER NOT NULL,payload TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin))`,
      `CREATE TABLE IF NOT EXISTS ash_project_library_requests (owner_id TEXT NOT NULL,request_id TEXT NOT NULL,source_origin TEXT NOT NULL,input_json TEXT NOT NULL,result_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(owner_id,request_id))`,
    ], 'write').then(() => {});
    initialized.set(client, ready); ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client); return client;
}
function parse(raw: unknown) {
  try { return libraryStateSchema.parse(JSON.parse(String(raw))); }
  catch { throw new StoreError('The saved library could not be read. It has been kept unchanged.', 409); }
}
async function read(client: Pick<Client, 'execute'>, origin: string, owner: string): Promise<AshLibraryState> {
  const row = (await client.execute({ sql: 'SELECT revision,payload FROM ash_project_libraries WHERE owner_id=? AND source_origin=?', args: [owner, origin] })).rows[0];
  if (!row) return emptyLibrary();
  const value = parse(row.payload);
  if (value.revision !== Number(row.revision)) throw new StoreError('The saved library revision is invalid. It has been kept unchanged.', 409);
  return value;
}
export async function getLibrary(origin: string, owner = OWNER_ID): Promise<AshLibraryState> {
  catalogScope(origin, owner);
  if ((await getDaybookSource(owner)).sourceOrigin !== origin) throw changedSource();
  const result = await read(await libraryDatabase(), origin, owner);
  if ((await getDaybookSource(owner)).sourceOrigin !== origin) throw changedSource();
  return result;
}
async function transaction<T>(work: (tx: Transaction) => Promise<T>) {
  const client = await libraryDatabase(), previous = queues.get(client) ?? Promise.resolve();
  let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; }); queues.set(client, pending);
  await previous;
  try {
    const tx = await client.transaction('write');
    try { const value = await work(tx); await tx.commit(); return value; }
    catch (error) { await tx.rollback().catch(() => {}); throw error; }
    finally { tx.close(); }
  } finally { release(); if (queues.get(client) === pending) queues.delete(client); }
}
/** Organization references existing project IDs. No source records, folders or conversations are rewritten. */
export async function changeLibrary(input: unknown, owner = OWNER_ID): Promise<AshLibraryState> {
  if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
  const value = libraryRequestSchema.parse(input); catalogScope(value.sourceOrigin, owner);
  const configuration = fingerprint();
  if ((await getDaybookSource(owner)).sourceOrigin !== value.sourceOrigin || configuration !== fingerprint()) throw changedSource();
  const serialized = JSON.stringify(value);
  return transaction(async tx => {
    if (configuration !== fingerprint()) throw changedSource();
    const source = (await tx.execute({ sql: 'SELECT source_origin,snapshot_payload FROM daybook_source_state WHERE owner_id=?', args: [owner] })).rows[0];
    if (!source || source.source_origin !== value.sourceOrigin || !source.snapshot_payload) throw changedSource();
    const snapshot = validateDaybookSnapshot(JSON.parse(String(source.snapshot_payload)), value.sourceOrigin);
    const receipt = (await tx.execute({ sql: 'SELECT source_origin,input_json,result_json FROM ash_project_library_requests WHERE owner_id=? AND request_id=?', args: [owner, value.requestId] })).rows[0];
    if (receipt) {
      if (receipt.source_origin !== value.sourceOrigin || receipt.input_json !== serialized) throw new StoreError('That receipt belongs to a different library change.', 409);
      return parse(receipt.result_json);
    }
    const current = await read(tx, value.sourceOrigin, owner);
    if (current.revision !== value.expectedRevision) throw new StoreError('The library changed in another window. Refresh it before editing again.', 409);
    const command = value.command, collection = 'id' in command ? current.collections.find(item => item.id === command.id) : undefined;
    if ('projectId' in command && (command.type === 'favorite' ? command.favorite : command.included) && !snapshot.items.some(item => item.kind === 'project' && item.id === command.projectId)) throw new StoreError('That project is no longer in this workspace.', 404);
    if (command.type === 'channel') {
      const settings = command.settings, key = channelKey(settings);
      let exists = snapshot.items.some(item => settings.kind === 'project' && item.kind === 'project' && item.id === settings.id);
      if (settings.kind === 'folder' && (await tx.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ash_home_folder_layouts'")).rows.length) {
        exists = (await readAshHomeFolderState(tx, value.sourceOrigin, owner)).layout.folders.some(folder => folder.id === settings.id);
      }
      // Retain missing references, but don't let a stale source create a new channel.
      if (!exists && !current.channels.some(item => channelKey(item) === key)) throw new StoreError('That channel project or folder is no longer in this workspace.', 404);
      current.channels = [...current.channels.filter(item => channelKey(item) !== key), { ...settings, updatedAt: new Date().toISOString() }];
    }
    else if (command.type === 'favorite') current.favorites = command.favorite ? [...new Set([...current.favorites, command.projectId])] : current.favorites.filter(id => id !== command.projectId);
    else if (command.type === 'create' || command.type === 'rename') {
      if (current.collections.some(item => item.id !== (command.type === 'rename' ? command.id : null) && item.name.toLocaleLowerCase() === command.name.toLocaleLowerCase())) throw new StoreError('A collection with that name already exists.', 409);
      if (command.type === 'create') {
        if (collection || current.collections.length >= 200) throw new StoreError('This collection already exists or the 200 collection limit was reached.', 409);
        current.collections.push({ id: command.id, name: command.name, projectIds: [] });
      } else { if (!collection) throw new StoreError('The collection no longer exists.', 404); collection.name = command.name; }
    } else {
      if (!collection) throw new StoreError('The collection no longer exists.', 404);
      if (command.type === 'remove') current.collections = current.collections.filter(item => item.id !== command.id);
      else collection.projectIds = command.included ? [...new Set([...collection.projectIds, command.projectId])] : collection.projectIds.filter(id => id !== command.projectId);
    }
    current.revision++; libraryStateSchema.parse(current);
    const now = new Date().toISOString(), payload = JSON.stringify(current);
    await tx.execute({ sql: `INSERT INTO ash_project_libraries(owner_id,source_origin,revision,payload,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(owner_id,source_origin) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,updated_at=excluded.updated_at`, args: [owner, value.sourceOrigin, current.revision, payload, now] });
    await tx.execute({ sql: 'INSERT INTO ash_project_library_requests(owner_id,request_id,source_origin,input_json,result_json,created_at) VALUES(?,?,?,?,?,?)', args: [owner, value.requestId, value.sourceOrigin, serialized, payload, now] });
    if (configuration !== fingerprint()) throw changedSource();
    return current;
  });
}
export function createLibraryHandlers(service = { read: getLibrary, change: changeLibrary }) {
  return {
    async GET(request: Request) { try { const owner = await requireOwner(request); return json(await service.read(new URL(request.url).searchParams.get('sourceOrigin') || '', owner)); } catch (error) { return apiError(error); } },
    async POST(request: Request) { try { const owner = await requireOwner(request); assertSameOrigin(request); return json(await service.change(await readJson(request), owner)); } catch (error) { return apiError(error); } },
  };
}
