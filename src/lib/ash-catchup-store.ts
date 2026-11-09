import { createHash } from 'node:crypto';
import type { Client, InValue, Row, Transaction } from '@libsql/client';
import { z } from 'zod';
import { ashMacMemoryScopeSchema } from './ash-mac-memory-schema';
import { getAshMacMemoryStats } from './ash-mac-memory-store';
import type { AshMacMemoryScope } from './ash-mac-memory-types';
import type { AshCatchUpCategory, AshCatchUpEntry, AshCatchUpFilter, AshCatchUpView,
  AshCatchUpViewInput, AshCatchUpChangeInput, AshCatchUpChangeResult } from './ash-catchup-types';
import { db, OWNER_ID, StoreError } from './store';

export const ASH_CATCHUP_SNOOZE_MS = 24 * 60 * 60_000;
const initialized = new WeakMap<Client, Promise<void>>();
const accessQueue = new WeakMap<Client, Promise<void>>();
const categories: AshCatchUpCategory[] = ['reports', 'attention', 'memories'];
const stamp = (now: number) => new Date(z.number().int().nonnegative().max(8_640_000_000_000_000 - ASH_CATCHUP_SNOOZE_MS).parse(now)).toISOString();
function scope(input: AshMacMemoryScope, owner: string) {
  if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
  return ashMacMemoryScopeSchema.parse({ sourceOrigin: input.sourceOrigin, installationId: input.installationId });
}
const values = (selected: AshMacMemoryScope, owner: string): InValue[] => [owner, selected.sourceOrigin, selected.installationId];
/** Local SQLite cannot wait for another JS transaction while that transaction is yielding. */
async function acquireAccess(client: Client) {
  const previous = accessQueue.get(client) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  accessQueue.set(client, current);
  await previous;
  return () => { release(); if (accessQueue.get(client) === current) accessQueue.delete(client); };
}
function transactionError(error: unknown): never {
  if (error && typeof error === 'object' && 'code' in error &&
    (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
    throw new StoreError('Memory is being updated elsewhere. Refresh these updates before continuing.', 409);
  }
  throw error;
}
async function database(selected: AshMacMemoryScope, owner: string) {
  // Native memory owns its schema. Creating review tables never creates a source record.
  await getAshMacMemoryStats(selected, owner);
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_catchup_reviews (
        owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,installation_id TEXT NOT NULL,id TEXT NOT NULL,
        reviewed_revision INTEGER,snoozed_revision INTEGER,snoozed_until TEXT,revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin,installation_id,id))`,
      `CREATE TABLE IF NOT EXISTS ash_catchup_requests (
        owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,request_id TEXT NOT NULL,installation_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,result_json TEXT NOT NULL,created_at TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_origin,request_id))`,
    ], 'write').then(() => {});
    initialized.set(client, ready); ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client); return client;
}
const joins = `LEFT JOIN ash_mac_memory_controls c ON c.owner_id=r.owner_id AND c.source_origin=r.source_origin AND c.installation_id=r.installation_id AND c.id=r.id
  LEFT JOIN ash_catchup_reviews q ON q.owner_id=r.owner_id AND q.source_origin=r.source_origin AND q.installation_id=r.installation_id AND q.id=r.id`;
const whereScope = 'r.owner_id=? AND r.source_origin=? AND r.installation_id=?';
const visible = `${whereScope} AND r.source_available=1 AND COALESCE(c.forgotten,0)=0`;
const categorySql = `CASE WHEN r.kind='memory_file' THEN 'memories' WHEN r.outcome='succeeded' THEN 'reports' ELSE 'attention' END`;
const filterSql = `CASE WHEN COALESCE(q.reviewed_revision,0)>=r.revision THEN 'reviewed'
  WHEN q.snoozed_revision=r.revision AND q.snoozed_until>? THEN 'snoozed' ELSE 'pending' END`;
function entry(row: Row, now: string): AshCatchUpEntry {
  const raw = String(row.excerpt);
  // SQLite substr counts Unicode code points; the browser bound is UTF-16 units.
  let text = raw.slice(0, 1200);
  if (/^[\uD800-\uDBFF]$/.test(text.slice(-1))) text = text.slice(0, -1);
  return { id: String(row.id), kind: row.kind as AshCatchUpEntry['kind'], title: String(row.title), text,
    shortened: Number(row.text_length) > Array.from(text).length, occurredAt: String(row.occurred_at),
    updatedAt: String(row.updated_at), importedAt: String(row.imported_at), sourceLabel: String(row.source_label),
    outcome: row.outcome as AshCatchUpEntry['outcome'], revision: Number(row.revision),
    controlRevision: Number(row.control_revision), sourceAvailable: true, forgotten: false,
    correctionId: row.correction_id ? String(row.correction_id) : null, evidence: 'reported_only',
    category: row.category as AshCatchUpCategory, reviewRevision: Number(row.review_revision),
    reviewedRevision: row.reviewed_revision == null ? null : Number(row.reviewed_revision),
    snoozedUntil: Number(row.snoozed_revision) === Number(row.revision) && row.snoozed_until && String(row.snoozed_until) > now
      ? String(row.snoozed_until) : null };
}
async function counts(tx: Transaction, selected: AshMacMemoryScope, owner: string, now: string) {
  const rows = (await tx.execute({ sql: `SELECT (${filterSql}) AS state,COUNT(*) AS count
    FROM ash_mac_memory_records r ${joins} WHERE ${visible} GROUP BY state`, args: [now, ...values(selected, owner)] })).rows;
  const result = { pending: 0, reviewed: 0, snoozed: 0 };
  for (const row of rows) result[row.state as AshCatchUpFilter] = Number(row.count);
  return result;
}
/** Reads a bounded view of unreviewed history; opening it never acknowledges or snoozes records. */
export async function getAshCatchUpView(input: AshCatchUpViewInput, owner = OWNER_ID, nowMs = Date.now()): Promise<AshCatchUpView> {
  const selected = scope(input, owner), now = stamp(nowMs);
  const filter = z.enum(['pending', 'reviewed', 'snoozed']).parse(input.filter ?? 'pending');
  const category = z.enum(['all', 'reports', 'attention', 'memories']).parse(input.category ?? 'all');
  const offset = z.number().int().min(0).max(100000).parse(input.offset ?? 0);
  if (category === 'all' && offset !== 0) throw new StoreError('Choose a category before requesting more updates.');
  const limit = category === 'all' ? 3 : 6;
  const client = await database(selected, owner), release = await acquireAccess(client);
  let tx: Transaction | undefined;
  try {
    tx = await client.transaction('read');
    const result: AshCatchUpView = { filter, category, groups: [], counts: await counts(tx, selected, owner, now) };
    for (const current of category === 'all' ? categories : [category]) {
      const args = [...values(selected, owner), current, now, filter];
      const where = `${visible} AND (${categorySql})=? AND (${filterSql})=?`;
      const total = Number((await tx.execute({ sql: `SELECT COUNT(*) AS count FROM ash_mac_memory_records r ${joins} WHERE ${where}`, args })).rows[0].count);
      const rows = (await tx.execute({ sql: `SELECT r.id,r.kind,r.title,substr(r.text,1,1200) AS excerpt,length(r.text) AS text_length,
        r.occurred_at,r.updated_at,r.imported_at,r.source_label,r.outcome,r.revision,
        COALESCE(c.revision,0) AS control_revision,c.correction_id,(${categorySql}) AS category,
        COALESCE(q.revision,0) AS review_revision,q.reviewed_revision,q.snoozed_revision,q.snoozed_until
        FROM ash_mac_memory_records r ${joins} WHERE ${where} ORDER BY r.occurred_at DESC,r.id LIMIT ? OFFSET ?`,
        args: [...args, limit, offset] })).rows;
      const more = total > offset + rows.length;
      result.groups.push({ category: current, total, records: rows.map(row => entry(row, now)), offset,
        nextOffset: more ? offset + limit : null, more });
    }
    await tx.commit(); return result;
  } catch (error) { await tx?.rollback().catch(() => {}); return transactionError(error); }
  finally { tx?.close(); release(); }
}

/** Exact retries return their original receipt and never reapply an old decision after a newer one. */
export async function changeAshCatchUpReview(input: AshCatchUpChangeInput, owner = OWNER_ID, nowMs = Date.now()): Promise<AshCatchUpChangeResult> {
  const selected = scope(input, owner), now = stamp(nowMs);
  const change = z.object({ id: z.uuid(), requestId: z.uuid(), expectedRevision: z.number().int().positive(),
    expectedReviewRevision: z.number().int().nonnegative(), action: z.enum(['review', 'snooze', 'restore']) }).strict().parse({
      id: input.id, requestId: input.requestId, expectedRevision: input.expectedRevision,
      expectedReviewRevision: input.expectedReviewRevision, action: input.action });
  const digest = createHash('sha256').update(JSON.stringify({ ...selected, ...change })).digest('hex');
  const client = await database(selected, owner), release = await acquireAccess(client);
  let tx: Transaction | undefined;
  try {
    tx = await client.transaction('write');
    const previous = (await tx.execute({ sql: 'SELECT payload_hash,result_json FROM ash_catchup_requests WHERE owner_id=? AND source_origin=? AND request_id=?',
      args: [owner, selected.sourceOrigin, change.requestId] })).rows[0];
    if (previous) {
      if (previous.payload_hash !== digest) throw new StoreError('That review request was already used for a different change.', 409);
      const result = JSON.parse(String(previous.result_json)) as AshCatchUpChangeResult;
      await tx.commit(); return { ...result, replayed: true };
    }
    const row = (await tx.execute({ sql: `SELECT r.id,r.revision,r.source_available,COALESCE(c.forgotten,0) AS forgotten,
      COALESCE(q.revision,0) AS review_revision FROM ash_mac_memory_records r ${joins} WHERE ${whereScope} AND r.id=?`,
      args: [...values(selected, owner), change.id] })).rows[0];
    if (!row || !row.source_available || row.forgotten) throw new StoreError('This reference is no longer available for review. Refresh the list.', 404);
    if (Number(row.revision) !== change.expectedRevision || Number(row.review_revision) !== change.expectedReviewRevision) {
      throw new StoreError('This update changed elsewhere. Refresh it before deciding what to review.', 409);
    }
    const reviewedRevision = change.action === 'review' ? change.expectedRevision : null;
    const snoozedUntil = change.action === 'snooze' ? stamp(nowMs + ASH_CATCHUP_SNOOZE_MS) : null;
    const reviewRevision = change.expectedReviewRevision + 1;
    await tx.execute({ sql: `INSERT INTO ash_catchup_reviews(owner_id,source_origin,installation_id,id,reviewed_revision,snoozed_revision,snoozed_until,revision,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,source_origin,installation_id,id) DO UPDATE SET
      reviewed_revision=excluded.reviewed_revision,snoozed_revision=excluded.snoozed_revision,
      snoozed_until=excluded.snoozed_until,revision=excluded.revision,updated_at=excluded.updated_at`,
      args: [...values(selected, owner), change.id, reviewedRevision, change.action === 'snooze' ? change.expectedRevision : null,
        snoozedUntil, reviewRevision, now] });
    const result: AshCatchUpChangeResult = { id: change.id, revision: change.expectedRevision, reviewRevision,
      reviewedRevision, snoozedUntil, action: change.action, replayed: false };
    await tx.execute({ sql: `INSERT INTO ash_catchup_requests(owner_id,source_origin,request_id,installation_id,payload_hash,result_json,created_at)
      VALUES(?,?,?,?,?,?,?)`, args: [owner, selected.sourceOrigin, change.requestId, selected.installationId, digest, JSON.stringify(result), now] });
    await tx.commit(); return result;
  } catch (error) { await tx?.rollback().catch(() => {}); return transactionError(error); }
  finally { tx?.close(); release(); }
}
