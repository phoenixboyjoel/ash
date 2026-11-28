import { randomUUID, createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Client, Row } from '@libsql/client';
import { db, OWNER_ID } from './store';
import { isLocalAshRuntime } from './runtime-mode';
import { getDaybookSource } from './daybook-source';
import { exportAshMemorySnapshot, updateAshMemory } from './ash-memory';
import { acknowledgeAshMemoryVaultNote, inspectAshMemoryVault, publishAshMemoryVault, readAshMemoryVaultNote,
  type AshMemoryVaultNote, type AshMemoryVaultInspection } from './ash-memory-vault';
import type { AshMemorySnapshot } from './ash-memory-snapshot';
import { acquireAshMemoryVaultOperation, AshMemoryVaultOperationError } from './ash-memory-vault-operation';

export const ASH_MEMORY_VAULT_STABLE_MS = 30_000;
export const ASH_MEMORY_VAULT_HEARTBEAT_MS = 90_000;
const LEASE_MS = 90_000;
export type AshMemoryVaultSyncReason = 'configuration' | 'source_unavailable' | 'source_changed' | 'vault_unavailable'
  | 'file_missing' | 'file_readonly' | 'file_provenance' | 'file_invalid' | 'file_changed' | 'memory_missing' | 'memory_conflict'
  | 'changes_settling' | 'storage' | 'publication' | 'operation_busy' | 'worker_stale' | 'lease_lost';
export interface AshMemoryVaultSyncConflict { file: string; reason: AshMemoryVaultSyncReason }
export interface AshMemoryVaultSyncStatus {
  enabled: boolean; state: 'disabled' | 'waiting' | 'syncing' | 'current' | 'needs_review' | 'error';
  lastAttemptAt: string | null; lastSuccessAt: string | null; lastHeartbeatAt: string | null;
  lastImported: number; lastExported: number; pendingCount: number; conflictCount: number;
  counts?: { projects: number; memories: number; discussions: number };
  conflicts?: AshMemoryVaultSyncConflict[];
  reason?: AshMemoryVaultSyncReason;
}
interface Configuration { key: string; root: string; origin: string; database: string }
interface Dependencies {
  env?: () => NodeJS.ProcessEnv; now?: () => number;
  source?: typeof getDaybookSource; exporter?: typeof exportAshMemorySnapshot; update?: typeof updateAshMemory;
  inspect?: typeof inspectAshMemoryVault; readNote?: typeof readAshMemoryVaultNote;
  acknowledge?: typeof acknowledgeAshMemoryVaultNote; publish?: typeof publishAshMemoryVault;
}
class SyncFailure extends Error {
  constructor(readonly reason: AshMemoryVaultSyncReason) { super(reason); }
}
const initialized = new WeakMap<Client, Promise<void>>();
const exactDate = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const reasons = new Set<AshMemoryVaultSyncReason>(['configuration', 'source_unavailable', 'source_changed', 'vault_unavailable',
  'file_missing', 'file_readonly', 'file_provenance', 'file_invalid', 'file_changed', 'memory_missing', 'memory_conflict',
  'changes_settling', 'storage', 'publication', 'operation_busy', 'worker_stale', 'lease_lost']);
function configuration(env: NodeJS.ProcessEnv): Configuration | null {
  if (env.ASH_MEMORY_VAULT_SYNC !== '1') return null;
  const safeLocal = (value: string) => path.isAbsolute(value) && !/^[\\/]{2}/.test(value) && !/[\0\r\n?#]/.test(value)
    && !/onedrive/i.test(value) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(value) && !value.slice(2).includes(':'));
  const root = env.ASH_MEMORY_VAULT_PATH || '', url = env.DATABASE_URL || '';
  if (!isLocalAshRuntime(env) || !safeLocal(root) || path.resolve(root) === path.parse(path.resolve(root)).root ||
      !url.startsWith('file:') || !safeLocal(url.slice(5)) || url.includes('%')) throw new SyncFailure('configuration');
  let origin: URL, app: URL;
  try { origin = new URL(env.DAYBOOK_SOURCE_URL || ''); app = new URL(env.APP_URL || ''); }
  catch { throw new SyncFailure('configuration'); }
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) ||
      !['http:', 'https:'].includes(app.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(app.hostname) ||
      app.username || app.password || app.pathname !== '/' || app.search || app.hash) throw new SyncFailure('configuration');
  const selected = { root: path.resolve(root), origin: origin.origin, database: path.resolve(url.slice(5)) };
  return { ...selected, key: createHash('sha256').update(JSON.stringify(selected)).digest('hex') };
}
export function ashMemoryVaultSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  try { return !!configuration(env); } catch { return false; }
}
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new SyncFailure('configuration'); }
async function database(config: Configuration) {
  const root = path.parse(config.database).root;
  let cursor = root;
  for (const part of ['', ...config.database.slice(root.length).split(path.sep).filter(Boolean)]) {
    cursor = path.join(cursor, part);
    const info = await lstat(cursor), actual = await realpath(cursor);
    const comparable = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (info.isSymbolicLink() || /onedrive/i.test(actual) || comparable(actual) !== comparable(cursor) ||
        (cursor === config.database ? !info.isFile() : !info.isDirectory())) throw new SyncFailure('configuration');
  }
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.execute(`CREATE TABLE IF NOT EXISTS ash_memory_vault_sync (
      owner_id TEXT PRIMARY KEY,config_key TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'waiting',reason_code TEXT,
      last_attempt_at TEXT,last_success_at TEXT,heartbeat_at TEXT,last_imported INTEGER NOT NULL DEFAULT 0,
      last_exported INTEGER NOT NULL DEFAULT 0,counts_json TEXT,pending_count INTEGER NOT NULL DEFAULT 0,
      conflict_count INTEGER NOT NULL DEFAULT 0,conflicts_json TEXT,lease_token TEXT,lease_expires_at TEXT)`)
      .then(() => {}).catch(error => { initialized.delete(client); throw error; });
    initialized.set(client, ready);
  }
  await initialized.get(client); return client;
}
const savedRow = async (client: Client, owner: string) => (await client.execute({ sql: 'SELECT * FROM ash_memory_vault_sync WHERE owner_id=?', args: [owner] })).rows[0];
function empty(enabled: boolean, reason?: AshMemoryVaultSyncReason): AshMemoryVaultSyncStatus {
  return { enabled, state: reason ? 'error' : enabled ? 'waiting' : 'disabled', lastAttemptAt: null, lastSuccessAt: null,
    lastHeartbeatAt: null, lastImported: 0, lastExported: 0, pendingCount: 0, conflictCount: 0, ...(reason ? { reason } : {}) };
}
function sameProvenance(entry: AshMemorySnapshot['entries'][number], note: AshMemoryVaultNote) {
  return entry.projectId === note.projectId && entry.isCorrection === note.isCorrection &&
    (entry.source?.kind ?? null) === (note.source?.kind ?? null) && (entry.source?.id ?? null) === (note.source?.id ?? null);
}
function parseCounts(value: unknown): AshMemoryVaultSyncStatus['counts'] {
  try {
    const parsed = JSON.parse(String(value));
    if (['projects', 'memories', 'discussions'].every(key => Number.isSafeInteger(parsed?.[key]) && parsed[key] >= 0))
      return { projects: parsed.projects, memories: parsed.memories, discussions: parsed.discussions };
  } catch { /* No raw database values enter status. */ }
}
function parseConflicts(value: unknown): AshMemoryVaultSyncConflict[] {
  try {
    const parsed = JSON.parse(String(value));
    if (Array.isArray(parsed)) return parsed.filter(item => item && typeof item.file === 'string' &&
      /^(?:README\.md|(?:10-Projects|30-Knowledge)\/[a-f0-9-]{36}\.md|80-Discussions\/(?:chat|organizer)-[a-f0-9-]{36}\.md)$/.test(item.file) &&
      reasons.has(item.reason)).slice(0, 20).map(item => ({ file: item.file, reason: item.reason }));
  } catch { /* Invalid persisted status is omitted. */ }
  return [];
}

/** Uses the app's existing process/database. It never loads profiles, closes the shared database, or starts other workers. */
export function createAshMemoryVaultSync(dependencies: Dependencies = {}) {
  const env = dependencies.env ?? (() => process.env), now = dependencies.now ?? Date.now;
  const source = dependencies.source ?? getDaybookSource, exporter = dependencies.exporter ?? exportAshMemorySnapshot;
  const inspect = dependencies.inspect ?? inspectAshMemoryVault, readNote = dependencies.readNote ?? readAshMemoryVaultNote;
  const update = dependencies.update ?? updateAshMemory, acknowledge = dependencies.acknowledge ?? acknowledgeAshMemoryVaultNote;
  const publish = dependencies.publish ?? publishAshMemoryVault;
  const settling = new Map<string, { hash: string; firstSeen: number; sequence: number }>();
  let settingKey: string | null = null, sequence = 0, running: Promise<void> | undefined;

  async function status(owner = OWNER_ID): Promise<AshMemoryVaultSyncStatus> {
    ownerOnly(owner);
    let config: Configuration | null;
    try { config = configuration(env()); } catch { return empty(true, 'configuration'); }
    if (!config) return empty(false);
    let row: Row | undefined;
    try { row = await savedRow(await database(config), owner); } catch { return empty(true, 'storage'); }
    if (!row || row.config_key !== config.key) return empty(true);
    const heartbeat = exactDate(row.heartbeat_at), age = heartbeat ? now() - Date.parse(heartbeat) : Infinity;
    const stale = age < 0 || age > ASH_MEMORY_VAULT_HEARTBEAT_MS;
    const storedState = String(row.state) as AshMemoryVaultSyncStatus['state'];
    const storedReason = reasons.has(String(row.reason_code) as AshMemoryVaultSyncReason) ? String(row.reason_code) as AshMemoryVaultSyncReason : undefined;
    const conflicts = parseConflicts(row.conflicts_json), counts = parseCounts(row.counts_json);
    const validState = ['waiting', 'syncing', 'current', 'needs_review', 'error'].includes(storedState);
    const held = !!row.lease_expires_at && Date.parse(String(row.lease_expires_at)) > now(), interrupted = storedState === 'syncing' && !held;
    return { enabled: true, state: stale || interrupted ? 'error' : held ? 'syncing' : validState ? storedState : 'error',
      lastAttemptAt: exactDate(row.last_attempt_at), lastSuccessAt: exactDate(row.last_success_at), lastHeartbeatAt: heartbeat,
      lastImported: Math.max(0, Number(row.last_imported) || 0), lastExported: Math.max(0, Number(row.last_exported) || 0),
      pendingCount: Math.max(0, Number(row.pending_count) || 0), conflictCount: Math.max(0, Number(row.conflict_count) || 0),
      ...(counts ? { counts } : {}), ...(conflicts.length ? { conflicts } : {}),
      ...(stale ? { reason: 'worker_stale' as const } : interrupted ? { reason: 'lease_lost' as const } : storedReason ? { reason: storedReason } : {}) };
  }

  async function perform(owner: string) {
    ownerOnly(owner);
    let config: Configuration | null;
    try { config = configuration(env()); } catch { return; }
    if (!config) { settling.clear(); settingKey = null; return; }
    if (settingKey !== config.key) { settling.clear(); settingKey = config.key; sequence = 0; }
    const selected = config;
    let client: Client;
    try { client = await database(selected); } catch { return; }
    const attempt = new Date(now()).toISOString(), token = randomUUID();
    await client.execute({ sql: `INSERT INTO ash_memory_vault_sync(owner_id,config_key) VALUES(?,?)
      ON CONFLICT(owner_id) DO UPDATE SET config_key=excluded.config_key,state='waiting',reason_code=NULL,last_attempt_at=NULL,
      last_success_at=NULL,heartbeat_at=NULL,last_imported=0,last_exported=0,counts_json=NULL,pending_count=0,conflict_count=0,
      conflicts_json=NULL,lease_token=NULL,lease_expires_at=NULL WHERE ash_memory_vault_sync.config_key<>excluded.config_key
      AND (ash_memory_vault_sync.lease_expires_at IS NULL OR ash_memory_vault_sync.lease_expires_at<=?)`, args: [owner, selected.key, attempt] });
    const claimed = await client.execute({ sql: `UPDATE ash_memory_vault_sync SET lease_token=?,lease_expires_at=?,state='syncing',
      last_attempt_at=?,heartbeat_at=? WHERE owner_id=? AND config_key=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`,
      args: [token, new Date(now() + LEASE_MS).toISOString(), attempt, attempt, owner, selected.key, attempt] });
    if (!claimed.rowsAffected) return;
    sequence++;
    let imported = 0, exported = 0, pending = 0;
    const conflicts: AshMemoryVaultSyncConflict[] = [];
    const observed = new Set<string>();
    async function guard() {
      let current: Configuration | null;
      try { current = configuration(env()); } catch { throw new SyncFailure('source_changed'); }
      if (!current || current.key !== selected.key) throw new SyncFailure('source_changed');
      const lease = await savedRow(client, owner);
      if (lease?.config_key !== selected.key || lease.lease_token !== token || Date.parse(String(lease.lease_expires_at)) <= now()) throw new SyncFailure('lease_lost');
    }
    async function currentSource() {
      await guard();
      const state = await source(owner);
      if (!state.configured || !state.snapshot || !state.generatedAt || !state.fetchedAt) throw new SyncFailure('source_unavailable');
      if (state.sourceOrigin !== selected.origin || state.snapshot.source.origin !== selected.origin) throw new SyncFailure('source_changed');
      await guard();
      return { sourceOrigin: selected.origin, projects: state.snapshot.items, sourceGeneratedAt: state.generatedAt, sourceFetchedAt: state.fetchedAt };
    }
    async function snapshot() {
      const input = await currentSource();
      const result = await exporter(input, owner);
      if (result.snapshot.sourceOrigin !== selected.origin) throw new SyncFailure('source_changed');
      await guard(); return { input, snapshot: result.snapshot };
    }
    async function finalize(state: AshMemoryVaultSyncStatus['state'], reason?: AshMemoryVaultSyncReason, counts?: AshMemoryVaultSyncStatus['counts']) {
      await guard();
      const stamp = new Date(now()).toISOString();
      await client.execute({ sql: `UPDATE ash_memory_vault_sync SET state=?,reason_code=?,heartbeat_at=?,last_imported=?,last_exported=?,
        pending_count=?,conflict_count=?,conflicts_json=?,counts_json=COALESCE(?,counts_json),
        last_success_at=CASE WHEN ?='current' THEN ? ELSE last_success_at END
        WHERE owner_id=? AND config_key=? AND lease_token=? AND lease_expires_at>?`,
        args: [state, reason ?? null, stamp, imported, exported, pending, conflicts.length, JSON.stringify(conflicts.slice(0, 20)),
          counts ? JSON.stringify(counts) : null, state, stamp, owner, selected.key, token, stamp] });
    }
    let releaseOperation: (() => Promise<void>) | undefined;
    try {
      try { releaseOperation = await acquireAshMemoryVaultOperation(selected.root); }
      catch (error) { throw new SyncFailure(error instanceof AshMemoryVaultOperationError && error.code === 'central_operation_busy' ? 'operation_busy' : 'vault_unavailable'); }
      const initial = await snapshot();
      let inspection: AshMemoryVaultInspection;
      try {
        let exists = true; try { await lstat(selected.root); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false; else throw error; }
        inspection = exists ? await inspect(selected.root) : { initialized: false, sourceOrigin: null, changes: [] };
      } catch { throw new SyncFailure('vault_unavailable'); }
      if (inspection.initialized && inspection.sourceOrigin !== selected.origin) throw new SyncFailure('source_changed');
      const entries = new Map(initial.snapshot.entries.map(entry => [entry.id, entry]));
      for (const change of inspection.changes) {
        observed.add(change.file);
        if (change.state !== 'editable' || !change.note || !change.hash) {
          const reason = change.state === 'missing' ? 'file_missing' : change.state === 'read-only' ? 'file_readonly'
            : change.state === 'provenance' ? 'file_provenance' : 'file_invalid';
          conflicts.push({ file: change.file, reason }); settling.delete(change.file); continue;
        }
        const note = change.note, active = entries.get(note.id);
        if (note.sourceOrigin !== selected.origin) { conflicts.push({ file: change.file, reason: 'file_provenance' }); settling.delete(change.file); continue; }
        if (!active) { conflicts.push({ file: change.file, reason: 'memory_missing' }); settling.delete(change.file); continue; }
        if (!sameProvenance(active, note) || !(active.revision === note.revision || active.revision === note.revision + 1 && active.text === note.text)) {
          conflicts.push({ file: change.file, reason: 'memory_conflict' }); settling.delete(change.file); continue;
        }
        const previous = settling.get(change.file);
        if (!previous || previous.hash !== change.hash || previous.sequence !== sequence - 1 || now() < previous.firstSeen) {
          settling.set(change.file, { hash: change.hash, firstSeen: now(), sequence }); pending++; continue;
        }
        previous.sequence = sequence;
        if (now() - previous.firstSeen < ASH_MEMORY_VAULT_STABLE_MS) { pending++; continue; }
        let reread: AshMemoryVaultNote;
        try { reread = await readNote(selected.root, change.file); }
        catch { conflicts.push({ file: change.file, reason: 'file_invalid' }); settling.delete(change.file); continue; }
        if (reread.hash !== note.hash) {
          settling.set(change.file, { hash: reread.hash, firstSeen: now(), sequence }); pending++; continue;
        }
        if (reread.sourceOrigin !== selected.origin || !sameProvenance(active, reread) || reread.id !== note.id || reread.revision !== note.revision) {
          conflicts.push({ file: change.file, reason: 'file_provenance' }); settling.delete(change.file); continue;
        }
        const scope = await currentSource();
        // Source/lease checks await disk/DB work. Observe the file once more after those awaits, immediately before the optimistic write.
        try { reread = await readNote(selected.root, change.file); }
        catch { conflicts.push({ file: change.file, reason: 'file_invalid' }); settling.delete(change.file); continue; }
        if (reread.hash !== note.hash) {
          settling.set(change.file, { hash: reread.hash, firstSeen: now(), sequence }); pending++; continue;
        }
        if (reread.sourceOrigin !== selected.origin || !sameProvenance(active, reread) || reread.id !== note.id || reread.revision !== note.revision) {
          conflicts.push({ file: change.file, reason: 'file_provenance' }); settling.delete(change.file); continue;
        }
        await guard();
        if (active.revision === note.revision && active.text !== note.text) {
          try {
            await update({ ...scope, id: note.id, expectedRevision: note.revision, text: note.text, projectId: note.projectId }, owner);
            imported++;
          } catch (error) {
            const status = (error as { status?: unknown }).status;
            if (status === 409 || status === 404) { conflicts.push({ file: change.file, reason: status === 404 ? 'memory_missing' : 'memory_conflict' }); settling.delete(change.file); continue; }
            throw new SyncFailure('storage');
          }
        } else {
          // A prior commit may have succeeded before acknowledging the file. Recheck live eligibility before adopting it.
          const latest = (await snapshot()).snapshot.entries.find(entry => entry.id === note.id);
          if (!latest || !sameProvenance(latest, note) || latest.text !== note.text ||
              (latest.revision !== note.revision && latest.revision !== note.revision + 1)) {
            conflicts.push({ file: change.file, reason: latest ? 'memory_conflict' : 'memory_missing' }); settling.delete(change.file); continue;
          }
        }
        await guard();
        try { await acknowledge(selected.root, change.file, note.hash); }
        catch { conflicts.push({ file: change.file, reason: 'file_changed' }); settling.delete(change.file); continue; }
        settling.delete(change.file);
      }
      for (const file of settling.keys()) if (!observed.has(file)) settling.delete(file);
      if (conflicts.length) { await finalize('needs_review', conflicts[0].reason); return; }
      if (pending) { await finalize('waiting', 'changes_settling'); return; }
      const latest = await snapshot();
      await guard();
      let result: Awaited<ReturnType<typeof publish>>;
      try { result = await publish(selected.root, latest.snapshot); } catch { throw new SyncFailure('publication'); }
      exported = result.written;
      await finalize('current', undefined, { projects: result.projects, memories: result.memories, discussions: result.discussions });
    } catch (error) {
      const reason = error instanceof SyncFailure ? error.reason : 'storage';
      try { await finalize('error', reason); } catch { /* A lost lease/configuration must never overwrite another worker's outcome. */ }
    } finally {
      if (releaseOperation) await releaseOperation().catch(() => {});
      await client.execute({ sql: 'UPDATE ash_memory_vault_sync SET lease_token=NULL,lease_expires_at=NULL WHERE owner_id=? AND config_key=? AND lease_token=?',
        args: [owner, selected.key, token] });
    }
  }
  function tick(owner = OWNER_ID): Promise<void> {
    if (running) return running;
    const task = perform(owner); running = task;
    void task.finally(() => { if (running === task) running = undefined; }).catch(() => {});
    return task;
  }
  return { tick, status };
}

const service = createAshMemoryVaultSync();
export const tickAshMemoryVaultSync = service.tick;
export const getAshMemoryVaultSyncStatus = service.status;
