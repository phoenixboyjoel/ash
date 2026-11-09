import type { Client, Transaction } from '@libsql/client';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from './auth';
import { catalogScope } from './ash-catalog-store';
import { getDaybookSource, validateDaybookSnapshot } from './daybook-source';
import { db, OWNER_ID, StoreError } from './store';
import { ASH_STUDIO_STAGES, type AshStudioRegistry, type AshStudioView } from './ash-studio-types';

const text = (max: number) => z.string().max(max).refine(value => !value.includes('\0'), 'Null characters are not allowed.');
const fieldsSchema = z.object({
  title: text(300).trim().min(1), summary: text(6000), engine: text(100).trim(), nextStep: text(2000),
  stage: z.enum(ASH_STUDIO_STAGES), linkedProjectId: z.uuid().nullable(),
}).strict();
const entrySchema = fieldsSchema.extend({ id: z.uuid(), createdAt: z.iso.datetime({ offset: true }), updatedAt: z.iso.datetime({ offset: true }) }).strict();
const registrySchema = z.object({ revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), entries: z.array(entrySchema).max(3000) }).strict();
export const ashStudioRequestSchema = z.object({
  sourceOrigin: z.string().max(2048), requestId: z.uuid(), expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  command: z.object({ type: z.enum(['create', 'update']), id: z.uuid(), fields: fieldsSchema }).strict(),
}).strict();
const initialized = new WeakMap<Client, Promise<void>>(), queues = new WeakMap<Client, Promise<void>>();
const empty = (): AshStudioRegistry => ({ revision: 0, entries: [] });
const changedSource = () => new StoreError('The Daybook connection changed. Reload Studio before continuing.', 409);
const ownerOnly = (owner: string) => { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); };
function configurationFingerprint() {
  return JSON.stringify([process.env.DAYBOOK_SOURCE_URL, process.env.DAYBOOK_SOURCE_TOKEN_FILE, process.env.APP_URL, process.env.ASH_DESKTOP_RUNTIME, process.env.NODE_ENV, process.env.VERCEL]);
}
export async function ashStudioDatabase() {
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_studio_registries(owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,revision INTEGER NOT NULL,
        payload TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin))`,
      `CREATE TABLE IF NOT EXISTS ash_studio_requests(owner_id TEXT NOT NULL,request_id TEXT NOT NULL,source_origin TEXT NOT NULL,
        input_json TEXT NOT NULL,result_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(owner_id,request_id))`,
    ], 'write').then(() => {});
    initialized.set(client, ready); ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client); return client;
}
async function transaction<T>(work: (tx: Transaction) => Promise<T>) {
  const client = await ashStudioDatabase(), before = queues.get(client) ?? Promise.resolve();
  let release!: () => void; const after = new Promise<void>(resolve => { release = resolve; }); queues.set(client, after);
  await before;
  try {
    const tx = await client.transaction('write');
    try { const result = await work(tx); await tx.commit(); return result; }
    catch (error) { await tx.rollback().catch(() => {}); throw error; }
    finally { tx.close(); }
  } finally { release(); if (queues.get(client) === after) queues.delete(client); }
}
function parseRegistry(payload: unknown): AshStudioRegistry {
  try {
    const registry = registrySchema.parse(JSON.parse(String(payload)));
    const linked = registry.entries.map(entry => entry.linkedProjectId).filter(Boolean);
    if (new Set(registry.entries.map(entry => entry.id)).size !== registry.entries.length || new Set(linked).size !== linked.length) throw new Error('Duplicate identity');
    return registry;
  } catch { throw new StoreError('The saved Studio registry could not be read. Its saved copy has been kept unchanged.', 409); }
}
export async function readAshStudioRegistry(client: Pick<Client, 'execute'>, origin: string, owner = OWNER_ID): Promise<AshStudioRegistry> {
  catalogScope(origin, owner);
  const row = (await client.execute({ sql: 'SELECT revision,payload FROM ash_studio_registries WHERE owner_id=? AND source_origin=?', args: [owner, origin] })).rows[0];
  if (!row) return empty();
  const registry = parseRegistry(row.payload);
  if (registry.revision !== Number(row.revision)) throw new StoreError('The saved Studio revision is inconsistent. Its saved copy has been kept unchanged.', 409);
  return registry;
}
/** Read only: importing a project never assigns a lifecycle stage. */
export async function getAshStudioRegistry(origin: string, owner = OWNER_ID): Promise<AshStudioRegistry> {
  catalogScope(origin, owner); return readAshStudioRegistry(await ashStudioDatabase(), origin, owner);
}
export async function getAshStudioView(owner = OWNER_ID, expectedOrigin?: string): Promise<AshStudioView> {
  ownerOnly(owner);
  const configuration = configurationFingerprint(), source = await getDaybookSource(owner);
  if (configuration !== configurationFingerprint() || (expectedOrigin !== undefined && expectedOrigin !== source.sourceOrigin)) throw changedSource();
  const registry = source.sourceOrigin ? await getAshStudioRegistry(source.sourceOrigin, owner) : empty();
  if (configuration !== configurationFingerprint()) throw changedSource();
  return { sourceOrigin: source.sourceOrigin, available: !!source.snapshot, registry, memoryStatus: 'recall_and_export' };
}
export async function setAshStudioEntry(input: unknown, owner = OWNER_ID): Promise<AshStudioRegistry> {
  ownerOnly(owner); const value = ashStudioRequestSchema.parse(input); catalogScope(value.sourceOrigin, owner);
  const configuration = configurationFingerprint(), state = await getDaybookSource(owner);
  if (state.sourceOrigin !== value.sourceOrigin || configuration !== configurationFingerprint()) throw changedSource();
  if (!state.snapshot) throw new StoreError('A saved Daybook workspace is needed before saving a Studio entry.', 409);
  const serialized = JSON.stringify(value);
  return transaction(async tx => {
    if (configuration !== configurationFingerprint()) throw changedSource();
    const source = (await tx.execute({ sql: 'SELECT source_origin,snapshot_payload FROM daybook_source_state WHERE owner_id=?', args: [owner] })).rows[0];
    if (!source || source.source_origin !== value.sourceOrigin || !source.snapshot_payload) throw changedSource();
    const snapshot = validateDaybookSnapshot(JSON.parse(String(source.snapshot_payload)), value.sourceOrigin);
    // Validate references against the current source even on a retried request.
    const linked = value.command.fields.linkedProjectId;
    if (linked && !snapshot.items.some(item => item.kind === 'project' && item.id === linked)) throw new StoreError('That linked project is not in the current Daybook workspace. Refresh or choose another project.', 409);
    const receipt = (await tx.execute({ sql: 'SELECT source_origin,input_json,result_json FROM ash_studio_requests WHERE owner_id=? AND request_id=?', args: [owner, value.requestId] })).rows[0];
    if (receipt) {
      if (receipt.source_origin !== value.sourceOrigin || receipt.input_json !== serialized) throw new StoreError('This request identifier was already used for a different Studio change.', 409);
      if (configuration !== configurationFingerprint()) throw changedSource();
      return parseRegistry(receipt.result_json);
    }
    const registry = await readAshStudioRegistry(tx, value.sourceOrigin, owner);
    if (registry.revision !== value.expectedRevision) throw new StoreError('Studio changed elsewhere. Reload the list and reopen this entry before saving again.', 409);
    const command = value.command, existing = registry.entries.find(entry => entry.id === command.id);
    if (command.type === 'create' && existing) throw new StoreError('That Studio entry already exists. Reload the list before editing it.', 409);
    if (command.type === 'update' && !existing) throw new StoreError('That Studio entry no longer exists.', 404);
    if (linked && registry.entries.some(entry => entry.linkedProjectId === linked && entry.id !== command.id)) throw new StoreError('That project already has a Studio entry. Edit its existing entry.', 409);
    if (!existing && registry.entries.length >= 3000) throw new StoreError('Studio supports up to 3,000 saved entries.', 409);
    const now = new Date(Math.max(Date.now(), existing ? Date.parse(existing.updatedAt) + 1 : 0)).toISOString();
    const entry = { ...command.fields, id: command.id, createdAt: existing?.createdAt ?? now, updatedAt: now };
    registry.entries = existing ? registry.entries.map(item => item.id === entry.id ? entry : item) : [...registry.entries, entry];
    registry.revision++;
    // The write transaction serializes writers across clients as well as this process.
    await tx.execute({ sql: `INSERT INTO ash_studio_registries(owner_id,source_origin,revision,payload,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(owner_id,source_origin) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,updated_at=excluded.updated_at`,
    args: [owner, value.sourceOrigin, registry.revision, JSON.stringify(registry), now] });
    await tx.execute({ sql: 'INSERT INTO ash_studio_requests(owner_id,request_id,source_origin,input_json,result_json,created_at) VALUES(?,?,?,?,?,?)',
      args: [owner, value.requestId, value.sourceOrigin, serialized, JSON.stringify(registry), now] });
    if (configuration !== configurationFingerprint()) throw changedSource();
    return registry;
  });
}
export function createAshStudioHandlers(service = { view: getAshStudioView, save: setAshStudioEntry }) {
  return {
    async GET(request: Request) {
      try { const owner = await requireOwner(request); const origin = new URL(request.url).searchParams.get('sourceOrigin');
        return json(await service.view(owner, origin ?? undefined)); }
      catch (error) { return apiError(error); }
    },
    async POST(request: Request) {
      try { assertSameOrigin(request); const owner = await requireOwner(request); return json(await service.save(await readJson(request), owner)); }
      catch (error) { return apiError(error); }
    },
  };
}
