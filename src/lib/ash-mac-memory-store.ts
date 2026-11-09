import { createHash } from 'node:crypto';
import type { Client, InValue, Row, Transaction } from '@libsql/client';
import { z } from 'zod';
import { db, OWNER_ID, StoreError } from './store';
import { ashMacMemoryScopeSchema, validateAshMacMemorySnapshot, ASH_MAC_MEMORY_MAX_RECORDS,
  type AshMacMemoryNativeRecord } from './ash-mac-memory-schema';
import type { AshMacMemoryScope, AshMacMemoryRecord, AshMacMemoryView, AshMacMemoryStats,
  AshMacMemoryImportResult, AshMacMemoryControlResult, AshMacMemoryCorrectionResult } from './ash-mac-memory-types';

const initialized = new WeakMap<Client, Promise<void>>();
const stopwords = new Set('about after again also and are ash been before being can chat could did discuss does for from get had has have help how into its just know like make memory more most need next now only our please project projects remember said should some tell than that the their them then there these they thing think this those through too update use want was were what when where which who why will with would you your'.split(' '));
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); }
function scope(input: AshMacMemoryScope, owner: string) {
  ownerOnly(owner);
  return ashMacMemoryScopeSchema.parse({ sourceOrigin: input.sourceOrigin, installationId: input.installationId });
}
function args(input: AshMacMemoryScope, owner: string): InValue[] { return [owner, input.sourceOrigin, input.installationId]; }
async function database() {
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_mac_memory_imports (
        owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,installation_id TEXT NOT NULL,
        generated_at TEXT NOT NULL,snapshot_hash TEXT NOT NULL,imported_at TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_origin,installation_id))`,
      `CREATE TABLE IF NOT EXISTS ash_mac_memory_records (
        owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,installation_id TEXT NOT NULL,id TEXT NOT NULL,
        kind TEXT NOT NULL,title TEXT NOT NULL,text TEXT NOT NULL,occurred_at TEXT NOT NULL,updated_at TEXT NOT NULL,
        source_label TEXT NOT NULL,outcome TEXT NOT NULL,content_hash TEXT NOT NULL,revision INTEGER NOT NULL,
        source_available INTEGER NOT NULL,imported_at TEXT NOT NULL,last_seen_at TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_origin,installation_id,id))`,
      `CREATE TABLE IF NOT EXISTS ash_mac_memory_controls (
        owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,installation_id TEXT NOT NULL,id TEXT NOT NULL,
        forgotten INTEGER NOT NULL,revision INTEGER NOT NULL,correction_id TEXT,updated_at TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_origin,installation_id,id))`,
      `CREATE TABLE IF NOT EXISTS ash_mac_memory_corrections (
        owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,request_id TEXT NOT NULL,installation_id TEXT NOT NULL,
        source_id TEXT NOT NULL,source_revision INTEGER NOT NULL,payload_hash TEXT NOT NULL,memory_id TEXT NOT NULL,
        created_at TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin,request_id))`,
      'CREATE INDEX IF NOT EXISTS ash_mac_memory_available ON ash_mac_memory_records(owner_id,source_origin,installation_id,source_available,occurred_at)',
    ], 'write').then(() => {});
    initialized.set(client, ready); ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client);
  return client;
}
const controlJoin = `LEFT JOIN ash_mac_memory_controls c ON c.owner_id=r.owner_id AND c.source_origin=r.source_origin AND c.installation_id=r.installation_id AND c.id=r.id`;
const whereScope = 'r.owner_id=? AND r.source_origin=? AND r.installation_id=?';
const controlFields = 'COALESCE(c.forgotten,0) AS forgotten,COALESCE(c.revision,0) AS control_revision,c.correction_id';
function record(row: Row): AshMacMemoryRecord {
  return { id: String(row.id), kind: row.kind as AshMacMemoryRecord['kind'], title: String(row.title), text: String(row.excerpt),
    shortened: Number(row.text_length) > String(row.excerpt).length, occurredAt: String(row.occurred_at), updatedAt: String(row.updated_at),
    importedAt: String(row.imported_at), sourceLabel: String(row.source_label), outcome: row.outcome as AshMacMemoryRecord['outcome'],
    revision: Number(row.revision), controlRevision: Number(row.control_revision), sourceAvailable: Boolean(row.source_available),
    forgotten: Boolean(row.forgotten), correctionId: row.correction_id ? String(row.correction_id) : null, evidence: 'reported_only' };
}
async function stats(client: Client | Transaction, input: AshMacMemoryScope, owner: string): Promise<AshMacMemoryStats> {
  const values = args(input, owner);
  const row = (await client.execute({ sql: `SELECT COUNT(*) AS total,
    COALESCE(SUM(r.source_available=1),0) AS available,COALESCE(SUM(r.source_available=0),0) AS unavailable,
    COALESCE(SUM(COALESCE(c.forgotten,0)=1),0) AS forgotten,
    COALESCE(SUM(r.source_available=1 AND r.kind='memory_file'),0) AS memory_files,
    COALESCE(SUM(r.source_available=1 AND r.kind='background_run'),0) AS background_runs
    FROM ash_mac_memory_records r ${controlJoin} WHERE ${whereScope}`, args: values })).rows[0];
  const imported = (await client.execute({ sql: 'SELECT generated_at,imported_at FROM ash_mac_memory_imports WHERE owner_id=? AND source_origin=? AND installation_id=?', args: values })).rows[0];
  return { total: Number(row.total), available: Number(row.available), unavailable: Number(row.unavailable), forgotten: Number(row.forgotten),
    memoryFiles: Number(row.memory_files), backgroundRuns: Number(row.background_runs),
    generatedAt: imported ? String(imported.generated_at) : null, importedAt: imported ? String(imported.imported_at) : null };
}
export async function getAshMacMemoryStats(input: AshMacMemoryScope, owner = OWNER_ID) {
  const selected = scope(input, owner); return stats(await database(), selected, owner);
}

/** Atomically replaces only the selected native inventory. Local owner controls are never imported. */
export async function applyAshMacMemorySnapshot(value: unknown, owner = OWNER_ID): Promise<AshMacMemoryImportResult> {
  ownerOnly(owner);
  const parsed = validateAshMacMemorySnapshot(value);
  const snapshot = { ...parsed, records: [...parsed.records].sort((a, b) => a.id.localeCompare(b.id)) };
  const selected = scope(snapshot, owner), values = args(selected, owner), snapshotHash = hash(snapshot);
  const client = await database(), tx = await client.transaction('write');
  try {
    const previous = (await tx.execute({ sql: 'SELECT generated_at,snapshot_hash FROM ash_mac_memory_imports WHERE owner_id=? AND source_origin=? AND installation_id=?', args: values })).rows[0];
    if (previous && Date.parse(snapshot.generatedAt) < Date.parse(String(previous.generated_at))) {
      throw new StoreError('An older Mac memory inventory cannot replace the latest import.', 409);
    }
    if (previous && Date.parse(snapshot.generatedAt) === Date.parse(String(previous.generated_at))) {
      if (previous.snapshot_hash !== snapshotHash) throw new StoreError('The same Mac inventory timestamp has conflicting content.', 409);
      const result = { applied: false, replayed: true, changedRecords: 0, unavailableRecords: 0, stats: await stats(tx, selected, owner) };
      await tx.commit(); return result;
    }
    const existing = (await tx.execute({ sql: `SELECT id,kind,content_hash,source_available FROM ash_mac_memory_records
      WHERE owner_id=? AND source_origin=? AND installation_id=? AND source_available=1 LIMIT ?`,
      args: [...values, ASH_MAC_MEMORY_MAX_RECORDS + 1] })).rows;
    if (existing.length > ASH_MAC_MEMORY_MAX_RECORDS) throw new StoreError('The current Mac inventory exceeds its complete import limit.', 503);
    const known = new Map(existing.map(row => [String(row.id), row]));
    // Previously unavailable identities still retain revisions and local controls.
    for (let offset = 0; offset < snapshot.records.length; offset += 100) {
      const missing = snapshot.records.slice(offset, offset + 100).filter(row => !known.has(row.id));
      if (!missing.length) continue;
      const rows = (await tx.execute({ sql: `SELECT id,kind,content_hash,source_available FROM ash_mac_memory_records
        WHERE owner_id=? AND source_origin=? AND installation_id=? AND id IN (${missing.map(() => '?').join(',')})`, args: [...values, ...missing.map(row => row.id)] })).rows;
      for (const row of rows) known.set(String(row.id), row);
    }
    for (const item of snapshot.records) if (known.has(item.id) && known.get(item.id)!.kind !== item.kind) {
      throw new StoreError('A Mac source identifier changed its record type. Nothing was imported.', 409);
    }
    const ids = new Set(snapshot.records.map(row => row.id));
    const unavailableRecords = existing.filter(row => !ids.has(String(row.id))).length;
    const changedRecords = snapshot.records.filter(row => !known.has(row.id) || known.get(row.id)!.content_hash !== hash(row)).length;
    const now = new Date().toISOString();
    await tx.execute({ sql: 'UPDATE ash_mac_memory_records SET source_available=0 WHERE owner_id=? AND source_origin=? AND installation_id=? AND source_available=1', args: values });
    const upsert = (item: AshMacMemoryNativeRecord) => ({ sql: `INSERT INTO ash_mac_memory_records
      (owner_id,source_origin,installation_id,id,kind,title,text,occurred_at,updated_at,source_label,outcome,content_hash,revision,source_available,imported_at,last_seen_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,1,?,?) ON CONFLICT(owner_id,source_origin,installation_id,id) DO UPDATE SET
      kind=excluded.kind,title=excluded.title,text=excluded.text,occurred_at=excluded.occurred_at,updated_at=excluded.updated_at,
      source_label=excluded.source_label,outcome=excluded.outcome,
      revision=ash_mac_memory_records.revision+CASE WHEN ash_mac_memory_records.content_hash<>excluded.content_hash THEN 1 ELSE 0 END,
      content_hash=excluded.content_hash,source_available=1,imported_at=excluded.imported_at,last_seen_at=excluded.last_seen_at`,
      args: [...values, item.id, item.kind, item.title, item.text, item.occurredAt, item.updatedAt, item.sourceLabel, item.outcome, hash(item), now, snapshot.generatedAt] as InValue[] });
    for (let offset = 0; offset < snapshot.records.length; offset += 100) await tx.batch(snapshot.records.slice(offset, offset + 100).map(upsert));
    await tx.execute({ sql: `INSERT INTO ash_mac_memory_imports(owner_id,source_origin,installation_id,generated_at,snapshot_hash,imported_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,source_origin,installation_id) DO UPDATE SET generated_at=excluded.generated_at,snapshot_hash=excluded.snapshot_hash,imported_at=excluded.imported_at`,
      args: [...values, snapshot.generatedAt, snapshotHash, now] });
    const result = { applied: true, replayed: false, changedRecords, unavailableRecords, stats: await stats(tx, selected, owner) };
    await tx.commit(); return result;
  } catch (error) { await tx.rollback().catch(() => {}); throw error; }
  finally { tx.close(); }
}

interface ListInput extends AshMacMemoryScope { query?: string; includeForgotten?: boolean; includeUnavailable?: boolean; offset?: number; limit?: number }
function words(query: string) { return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,31}/gu) ?? [])].filter(word => !stopwords.has(word)).slice(0, 8); }
const like = (value: string) => '%' + value.replace(/[\\%_]/g, match => '\\' + match) + '%';
async function list(client: Client, input: ListInput, owner: string, excerptLength: number): Promise<Omit<AshMacMemoryView, 'stats'>> {
  const query = z.string().max(6000).parse(input.query ?? '');
  const limit = z.number().int().min(1).max(100).parse(input.limit ?? 100);
  const offset = z.number().int().min(0).max(1000000).parse(input.offset ?? 0);
  const includeForgotten = z.boolean().parse(input.includeForgotten ?? false), includeUnavailable = z.boolean().parse(input.includeUnavailable ?? false);
  const terms = words(query);
  const match = terms.length ? terms.map(() => "(lower(r.title) LIKE ? ESCAPE '\\' OR lower(r.text) LIKE ? ESCAPE '\\' OR lower(r.source_label) LIKE ? ESCAPE '\\')").join(' + ') : '0';
  const ranks = terms.flatMap(term => [like(term), like(term), like(term)]);
  const excerptStart = terms.length ? `CASE ${terms.map(() => 'WHEN instr(lower(r.text),?)>0 THEN max(1,instr(lower(r.text),?)-200)').join(' ')} ELSE 1 END` : '1';
  const filters = `${whereScope}${includeForgotten ? '' : ' AND COALESCE(c.forgotten,0)=0'}${includeUnavailable ? '' : ' AND r.source_available=1'}${terms.length ? ` AND (${match})>0` : ''}`;
  const rows = (await client.execute({ sql: `SELECT r.id,r.kind,r.title,substr(r.text,${excerptStart},?) AS excerpt,length(r.text) AS text_length,
    r.occurred_at,r.updated_at,r.imported_at,r.source_label,r.outcome,r.revision,r.source_available,${controlFields},(${match}) AS relevance
    FROM ash_mac_memory_records r ${controlJoin} WHERE ${filters}
    ORDER BY relevance DESC,r.occurred_at DESC,r.id LIMIT ? OFFSET ?`,
    args: [...terms.flatMap(term => [term, term]), excerptLength, ...ranks, ...args(input, owner), ...(terms.length ? ranks : []), limit + 1, offset] })).rows;
  return { records: rows.slice(0, limit).map(record), more: rows.length > limit, offset, nextOffset: rows.length > limit ? offset + limit : null };
}
export async function getAshMacMemoryView(input: ListInput, owner = OWNER_ID): Promise<AshMacMemoryView> {
  const selected = scope(input, owner), client = await database();
  const [view, counts] = await Promise.all([list(client, { ...input, ...selected }, owner, 1200), stats(client, selected, owner)]);
  return { ...view, stats: counts };
}
export async function getAshMacMemoryContextCandidates(input: AshMacMemoryScope & { query: string; limit?: number }, owner = OWNER_ID) {
  const selected = scope(input, owner);
  return list(await database(), { ...selected, query: input.query, limit: input.limit ?? 20 }, owner, 1000);
}
async function requireRecord(tx: Transaction, selected: AshMacMemoryScope, owner: string, id: string) {
  const row = (await tx.execute({ sql: `SELECT r.id,r.revision,r.source_available,${controlFields} FROM ash_mac_memory_records r ${controlJoin}
    WHERE ${whereScope} AND r.id=?`, args: [...args(selected, owner), id] })).rows[0];
  if (!row) throw new StoreError('Mac reference not found in this source.', 404);
  return row;
}
async function writeControl(tx: Transaction, selected: AshMacMemoryScope, owner: string, id: string, revision: number, forgotten: boolean, correctionId: string | null) {
  await tx.execute({ sql: `INSERT INTO ash_mac_memory_controls(owner_id,source_origin,installation_id,id,forgotten,revision,correction_id,updated_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,source_origin,installation_id,id) DO UPDATE SET forgotten=excluded.forgotten,
    revision=excluded.revision,correction_id=excluded.correction_id,updated_at=excluded.updated_at`,
    args: [...args(selected, owner), id, forgotten ? 1 : 0, revision, correctionId, new Date().toISOString()] });
}
export async function setAshMacMemoryForgotten(input: AshMacMemoryScope & { id: string; expectedControlRevision: number; forgotten: boolean }, owner = OWNER_ID): Promise<AshMacMemoryControlResult> {
  const selected = scope(input, owner); z.uuid().parse(input.id); z.number().int().nonnegative().parse(input.expectedControlRevision); z.boolean().parse(input.forgotten);
  const tx = await (await database()).transaction('write');
  try {
    const row = await requireRecord(tx, selected, owner, input.id);
    // A lost response can be reconciled only at the immediately following control revision.
    // Any intervening restore/forget increments again and must remain a conflict.
    if (Number(row.control_revision) === input.expectedControlRevision + 1 && Boolean(row.forgotten) === input.forgotten) {
      await tx.commit();
      return { id: input.id, forgotten: input.forgotten, controlRevision: Number(row.control_revision),
        sourceAvailable: Boolean(row.source_available), correctionId: row.correction_id ? String(row.correction_id) : null };
    }
    if (Number(row.control_revision) !== input.expectedControlRevision) throw new StoreError('This Mac reference changed elsewhere. Reload before changing recall.', 409);
    const revision = Number(row.control_revision) + 1, correctionId = row.correction_id ? String(row.correction_id) : null;
    await writeControl(tx, selected, owner, input.id, revision, input.forgotten, correctionId);
    await tx.commit();
    return { id: input.id, forgotten: input.forgotten, controlRevision: revision, sourceAvailable: Boolean(row.source_available), correctionId };
  } catch (error) { await tx.rollback().catch(() => {}); throw error; }
  finally { tx.close(); }
}

interface CorrectionInput extends AshMacMemoryScope {
  id: string; requestId: string; expectedRevision: number; expectedControlRevision: number;
  text: string; projectId?: string | null; projectIds?: string[];
}
/** Caller initializes ordinary ash_memories via its existing memory prepare/view path before this operation. */
export async function correctAshMacMemory(input: CorrectionInput, owner = OWNER_ID): Promise<AshMacMemoryCorrectionResult> {
  const selected = scope(input, owner);
  z.uuid().parse(input.id); z.uuid().parse(input.requestId); z.number().int().positive().parse(input.expectedRevision);
  z.number().int().nonnegative().parse(input.expectedControlRevision);
  const text = z.string().trim().min(1).max(2000).refine(value => !value.includes('\0')).parse(input.text);
  const project = input.projectId == null ? null : z.uuid().parse(input.projectId);
  const payloadHash = hash({ ...selected, id: input.id, requestId: input.requestId, expectedRevision: input.expectedRevision,
    expectedControlRevision: input.expectedControlRevision, text, projectId: project });
  const tx = await (await database()).transaction('write');
  try {
    const previous = (await tx.execute({ sql: 'SELECT * FROM ash_mac_memory_corrections WHERE owner_id=? AND source_origin=? AND request_id=?',
      args: [owner, selected.sourceOrigin, input.requestId] })).rows[0];
    if (previous) {
      if (previous.payload_hash !== payloadHash) throw new StoreError('That correction identifier was already used for a different change.', 409);
      await tx.commit();
      return { id: String(previous.memory_id), memoryId: String(previous.memory_id), revision: 1, sourceId: String(previous.source_id),
        sourceRevision: Number(previous.source_revision), replayed: true };
    }
    if (project && !(input.projectIds ?? []).includes(project)) throw new StoreError('Choose a project in the current saved view.', 404);
    const row = await requireRecord(tx, selected, owner, input.id);
    if (!row.source_available) throw new StoreError('This reference is no longer available from the Mac. Reload before correcting it.', 409);
    if (Number(row.revision) !== input.expectedRevision || Number(row.control_revision) !== input.expectedControlRevision) {
      throw new StoreError('This Mac reference changed elsewhere. Reload before saving its correction.', 409);
    }
    const ready = (await tx.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ash_memories'")).rows.length > 0;
    if (!ready) throw new StoreError('Open Ash memory before saving this correction.', 503);
    const collision = (await tx.execute({ sql: 'SELECT id FROM ash_memories WHERE owner_id=? AND source_origin=? AND id=?',
      args: [owner, selected.sourceOrigin, input.requestId] })).rows.length > 0;
    if (collision) throw new StoreError('That memory identifier is already in use. Start a new correction.', 409);
    const now = new Date().toISOString();
    // A normal owner-authored note is intentionally forward-compatible. Raw imports never enter this table.
    const createPayload = JSON.stringify({ text, projectId: project, source: null, replaceSource: false });
    await tx.execute({ sql: `INSERT INTO ash_memories(owner_id,source_origin,id,revision,text,project_id,source_kind,source_id,forgotten,create_payload,created_at,updated_at)
      VALUES(?,?,?,1,?,?,NULL,NULL,0,?,?,?)`, args: [owner, selected.sourceOrigin, input.requestId, text, project, createPayload, now, now] });
    await writeControl(tx, selected, owner, input.id, Number(row.control_revision) + 1, true, input.requestId);
    await tx.execute({ sql: `INSERT INTO ash_mac_memory_corrections(owner_id,source_origin,request_id,installation_id,source_id,source_revision,payload_hash,memory_id,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`, args: [owner, selected.sourceOrigin, input.requestId, selected.installationId, input.id, input.expectedRevision, payloadHash, input.requestId, now] });
    await tx.commit();
    return { id: input.requestId, memoryId: input.requestId, revision: 1, sourceId: input.id, sourceRevision: input.expectedRevision, replayed: false };
  } catch (error) { await tx.rollback().catch(() => {}); throw error; }
  finally { tx.close(); }
}
