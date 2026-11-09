import { createHash } from 'node:crypto';
import type { Client, Row, Transaction } from '@libsql/client';
import { z } from 'zod';
import { db, OWNER_ID, StoreError } from './store';
import { emptyRevisitControl, revisitKey, type RevisitChange, type RevisitControl, type RevisitReceipt } from './ash-revisit-types';

export const ASH_REVISIT_SNOOZE_MS = 7 * 24 * 60 * 60_000;
const initialized = new WeakMap<Client, Promise<void>>();
const accessQueue = new WeakMap<Client, Promise<void>>();
const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('project'), id: z.uuid() }).strict(),
  z.object({ kind: z.literal('mac_project_note'), id: z.uuid(), installationId: z.uuid() }).strict(),
]);
const originSchema = z.string().max(2048).refine(value => {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.origin === value; }
  catch { return false; }
}, 'Invalid saved-project source.');
export const revisitChangeSchema = z.object({ sourceOrigin: originSchema, target: targetSchema,
  expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  requestId: z.uuid(), action: z.enum(['review', 'snooze', 'dismiss', 'restore', 'cadence']),
  thresholdDays: z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(60)]).optional(),
}).strict().refine(value => value.action === 'cadence' ? value.thresholdDays !== undefined : value.thresholdDays === undefined,
  'A review interval is required only when changing the cadence.');

function scope(sourceOrigin: string, owner: string) {
  if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
  return originSchema.parse(sourceOrigin);
}
function stamp(now: number) {
  return new Date(z.number().int().nonnegative().max(8_640_000_000_000_000 - ASH_REVISIT_SNOOZE_MS).parse(now)).toISOString();
}
async function database() {
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_revisit_controls (
        owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,target_key TEXT NOT NULL,
        revision INTEGER NOT NULL,threshold_days INTEGER NOT NULL,snoozed_until TEXT,
        dismissed INTEGER NOT NULL,last_reviewed_at TEXT,updated_at TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_origin,target_key))`,
      `CREATE TABLE IF NOT EXISTS ash_revisit_requests (
        owner_id TEXT NOT NULL,request_id TEXT NOT NULL,source_origin TEXT NOT NULL,
        payload_hash TEXT NOT NULL,result_json TEXT NOT NULL,created_at TEXT NOT NULL,
        PRIMARY KEY(owner_id,request_id))`,
    ], 'write').then(() => {});
    initialized.set(client, ready); ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client); return client;
}
/** SQLite work must not block a transaction whose next statement is awaiting JS. */
async function acquireAccess(client: Client) {
  const previous = accessQueue.get(client) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  accessQueue.set(client, current); await previous;
  return () => { release(); if (accessQueue.get(client) === current) accessQueue.delete(client); };
}
function transactionError(error: unknown): never {
  if (error && typeof error === 'object' && 'code' in error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
    throw new StoreError('Saved suggestions are being updated. Reload them before choosing again.', 409);
  }
  throw error;
}
function control(row: Row): RevisitControl {
  return { key: String(row.target_key), revision: Number(row.revision), thresholdDays: Number(row.threshold_days) as RevisitControl['thresholdDays'],
    snoozedUntil: row.snoozed_until == null ? null : String(row.snoozed_until), dismissed: Boolean(row.dismissed),
    lastReviewedAt: row.last_reviewed_at == null ? null : String(row.last_reviewed_at) };
}
function replay(row: Row | undefined, digest: string): RevisitReceipt | null {
  if (!row) return null;
  if (row.payload_hash !== digest) throw new StoreError('That suggestion request was already used for a different choice.', 409);
  return { ...JSON.parse(String(row.result_json)) as RevisitReceipt, replayed: true };
}
async function receipt(client: Pick<Client, 'execute'> | Transaction, owner: string, requestId: string) {
  return (await client.execute({ sql: 'SELECT payload_hash,result_json FROM ash_revisit_requests WHERE owner_id=? AND request_id=?', args: [owner, requestId] })).rows[0];
}

/** Reads attention preferences only. It does not acknowledge or alter any saved project. */
export async function listAshRevisitControls(sourceOrigin: string, owner = OWNER_ID): Promise<RevisitControl[]> {
  const origin = scope(sourceOrigin, owner), client = await database(), release = await acquireAccess(client);
  try {
    const rows = (await client.execute({ sql: 'SELECT * FROM ash_revisit_controls WHERE owner_id=? AND source_origin=? ORDER BY target_key', args: [owner, origin] })).rows;
    return rows.map(control);
  } catch (error) { return transactionError(error); }
  finally { release(); }
}

/** Exact accepted retries never revalidate a changed source or reapply an older decision. */
export async function changeAshRevisitControl(input: RevisitChange, validate: () => Promise<void>, owner = OWNER_ID,
  nowMs = Date.now()): Promise<RevisitReceipt> {
  scope(input.sourceOrigin, owner);
  const change = revisitChangeSchema.parse(input), now = stamp(nowMs), key = revisitKey(change.target);
  const digest = createHash('sha256').update(JSON.stringify(change)).digest('hex');
  const client = await database();
  let release = await acquireAccess(client);
  try {
    const accepted = replay(await receipt(client, owner, change.requestId), digest);
    if (accepted) return accepted;
  } catch (error) { return transactionError(error); }
  finally { release(); }

  // The callback can read the same database. Keep it outside a held write transaction;
  // its fingerprint verifies the source, and the transaction below verifies preference CAS.
  try { await validate(); }
  catch (error) {
    // A concurrent identical request may have committed while this validation was
    // awaiting its source. Its durable result still wins over a newer source error.
    release = await acquireAccess(client);
    try {
      const accepted = replay(await receipt(client, owner, change.requestId), digest);
      if (accepted) return accepted;
    } finally { release(); }
    throw error;
  }

  release = await acquireAccess(client);
  let tx: Transaction | undefined;
  try {
    tx = await client.transaction('write');
    const accepted = replay(await receipt(tx, owner, change.requestId), digest);
    if (accepted) { await tx.commit(); return accepted; }
    const row = (await tx.execute({ sql: 'SELECT * FROM ash_revisit_controls WHERE owner_id=? AND source_origin=? AND target_key=?',
      args: [owner, change.sourceOrigin, key] })).rows[0];
    const current = row ? control(row) : emptyRevisitControl(key);
    if (current.revision !== change.expectedRevision) throw new StoreError('This suggestion was changed elsewhere. Reload it before choosing again.', 409);
    const next = { ...current, revision: current.revision + 1 };
    switch (change.action) {
      case 'review': next.lastReviewedAt = now; next.snoozedUntil = null; next.dismissed = false; break;
      case 'snooze': next.snoozedUntil = stamp(nowMs + ASH_REVISIT_SNOOZE_MS); next.dismissed = false; break;
      case 'dismiss': next.dismissed = true; next.snoozedUntil = null; break;
      case 'restore': next.lastReviewedAt = null; next.snoozedUntil = null; next.dismissed = false; break;
      case 'cadence': next.thresholdDays = change.thresholdDays!; break;
    }
    await tx.execute({ sql: `INSERT INTO ash_revisit_controls(owner_id,source_origin,target_key,revision,threshold_days,snoozed_until,dismissed,last_reviewed_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,source_origin,target_key) DO UPDATE SET
      revision=excluded.revision,threshold_days=excluded.threshold_days,snoozed_until=excluded.snoozed_until,
      dismissed=excluded.dismissed,last_reviewed_at=excluded.last_reviewed_at,updated_at=excluded.updated_at`,
      args: [owner, change.sourceOrigin, key, next.revision, next.thresholdDays, next.snoozedUntil, Number(next.dismissed), next.lastReviewedAt, now] });
    const result: RevisitReceipt = { key, control: next, action: change.action, replayed: false };
    await tx.execute({ sql: 'INSERT INTO ash_revisit_requests(owner_id,request_id,source_origin,payload_hash,result_json,created_at) VALUES(?,?,?,?,?,?)',
      args: [owner, change.requestId, change.sourceOrigin, digest, JSON.stringify(result), now] });
    await tx.commit(); return result;
  } catch (error) { await tx?.rollback().catch(() => {}); return transactionError(error); }
  finally { tx?.close(); release(); }
}
