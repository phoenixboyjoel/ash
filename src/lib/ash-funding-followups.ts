import type { Client, Transaction } from '@libsql/client';
import { z } from 'zod';
import { db, OWNER_ID, StoreError } from './store';
import { catalogScope } from './ash-catalog-store';
import { getDaybookSource } from './daybook-source';
import { getAshFundingBaseView } from './ash-funding-store';
import type { AshFundingOwnerFollowup, AshFundingView } from './ash-funding-types';

const text = (max: number) => z.string().max(max).refine(value => !value.includes('\0'));
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
});
export const ashFundingFollowupFieldsSchema = z.object({ notes: text(6000), nextAction: text(2000), dueDate: date.nullable() }).strict();
export const ashFundingFollowupRequestSchema = z.object({
  sourceOrigin: z.string().max(2048), requestId: z.uuid(), relationshipId: text(200).min(1),
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1), fields: ashFundingFollowupFieldsSchema,
}).strict();
const savedSchema = ashFundingFollowupFieldsSchema.extend({ revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.iso.datetime({ offset: true }), source: z.literal('owner') }).strict();
const initialized = new WeakMap<Client, Promise<void>>(), queues = new WeakMap<Client, Promise<void>>();
const ownerOnly = (owner: string) => { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); };
const changedSource = () => new StoreError('The workspace connection changed. Read Funding again before saving.', 409);
function configuration() {
  return JSON.stringify([process.env.DAYBOOK_SOURCE_URL, process.env.DAYBOOK_SOURCE_TOKEN_FILE, process.env.APP_URL,
    process.env.ASH_DESKTOP_RUNTIME, process.env.NODE_ENV, process.env.VERCEL, process.env.ASH_FUNDING_SNAPSHOT_PATH, process.env.DATABASE_URL]);
}
export async function ashFundingFollowupDatabase() {
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_funding_followups(owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,relationship_id TEXT NOT NULL,
        revision INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin,relationship_id))`,
      `CREATE TABLE IF NOT EXISTS ash_funding_followup_requests(owner_id TEXT NOT NULL,request_id TEXT NOT NULL,source_origin TEXT NOT NULL,
        input_json TEXT NOT NULL,result_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(owner_id,request_id))`,
    ], 'write').then(() => {});
    initialized.set(client, ready); ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client); return client;
}
function parse(payload: unknown): AshFundingOwnerFollowup {
  try { return savedSchema.parse(JSON.parse(String(payload))); }
  catch { throw new StoreError('The saved funding follow-up could not be read. Its previous copy has been kept.', 409); }
}
async function transaction<T>(work: (tx: Transaction) => Promise<T>) {
  const client = await ashFundingFollowupDatabase(), before = queues.get(client) ?? Promise.resolve();
  let release!: () => void; const next = new Promise<void>(resolve => { release = resolve; }); queues.set(client, next);
  await before;
  try {
    const tx = await client.transaction('write');
    try { const result = await work(tx); await tx.commit(); return result; }
    catch (error) { await tx.rollback().catch(() => {}); throw error; }
    finally { tx.close(); }
  } finally { release(); if (queues.get(client) === next) queues.delete(client); }
}
export async function getAshFundingFollowups(sourceOrigin: string, owner = OWNER_ID): Promise<Map<string, AshFundingOwnerFollowup>> {
  catalogScope(sourceOrigin, owner);
  const rows = (await (await ashFundingFollowupDatabase()).execute({
    sql: 'SELECT relationship_id,revision,payload FROM ash_funding_followups WHERE owner_id=? AND source_origin=?', args: [owner, sourceOrigin],
  })).rows;
  return new Map(rows.map(row => {
    const value = parse(row.payload);
    if (value.revision !== Number(row.revision)) throw new StoreError('The saved funding follow-up revision is inconsistent.', 409);
    return [String(row.relationship_id), value];
  }));
}
/** The imported relationship is never rewritten by a personal plan. */
export async function withAshFundingFollowups(view: AshFundingView, owner = OWNER_ID): Promise<AshFundingView> {
  ownerOnly(owner);
  const before = configuration(), state = await getDaybookSource(owner);
  if (configuration() !== before) throw changedSource();
  if (!state.sourceOrigin || !state.snapshot) return { ...view, followupSourceOrigin: null };
  const overlays = await getAshFundingFollowups(state.sourceOrigin, owner);
  const after = await getDaybookSource(owner);
  if (configuration() !== before || after.sourceOrigin !== state.sourceOrigin || !after.snapshot) throw changedSource();
  return { ...view, followupSourceOrigin: state.sourceOrigin,
    relationships: view.relationships.map(relationship => {
      const followup = overlays.get(relationship.id);
      return followup ? { ...relationship, ownerFollowup: followup } : relationship;
    }) };
}
/** Canonical local owner annotation, not evidence of sending a message or contacting a funder. */
export async function setAshFundingFollowup(input: unknown, owner = OWNER_ID): Promise<AshFundingOwnerFollowup> {
  ownerOnly(owner); const value = ashFundingFollowupRequestSchema.parse(input); catalogScope(value.sourceOrigin, owner);
  const before = configuration(), state = await getDaybookSource(owner);
  if (state.sourceOrigin !== value.sourceOrigin || !state.snapshot || configuration() !== before) throw changedSource();
  const view = await getAshFundingBaseView(owner);
  if (!view.available || !view.relationships.some(relationship => relationship.id === value.relationshipId))
    throw new StoreError('That funding relationship is not in the current saved Funding view.', 404);
  const serialized = JSON.stringify(value);
  return transaction(async tx => {
    if (configuration() !== before) throw changedSource();
    const source = (await tx.execute({ sql: 'SELECT source_origin,snapshot_payload FROM daybook_source_state WHERE owner_id=?', args: [owner] })).rows[0];
    if (!source || source.source_origin !== value.sourceOrigin || !source.snapshot_payload) throw changedSource();
    const prior = (await tx.execute({ sql: 'SELECT source_origin,input_json,result_json FROM ash_funding_followup_requests WHERE owner_id=? AND request_id=?', args: [owner, value.requestId] })).rows[0];
    if (prior) {
      if (prior.source_origin !== value.sourceOrigin || prior.input_json !== serialized) throw new StoreError('That request identifier was already used for a different funding follow-up.', 409);
      if (configuration() !== before) throw changedSource();
      return parse(prior.result_json);
    }
    const row = (await tx.execute({ sql: 'SELECT revision,payload FROM ash_funding_followups WHERE owner_id=? AND source_origin=? AND relationship_id=?', args: [owner, value.sourceOrigin, value.relationshipId] })).rows[0];
    const previous = row ? parse(row.payload) : null;
    if (row && Number(row.revision) !== previous!.revision) throw new StoreError('The saved funding follow-up revision is inconsistent.', 409);
    if ((previous?.revision ?? 0) !== value.expectedRevision) throw new StoreError('This funding follow-up changed elsewhere. Read its current revision before saving.', 409);
    const saved: AshFundingOwnerFollowup = { ...value.fields, revision: value.expectedRevision + 1, source: 'owner',
      updatedAt: new Date(Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)).toISOString() };
    const result = JSON.stringify(saved);
    await tx.execute({ sql: `INSERT INTO ash_funding_followups(owner_id,source_origin,relationship_id,revision,payload) VALUES(?,?,?,?,?)
      ON CONFLICT(owner_id,source_origin,relationship_id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload`,
      args: [owner, value.sourceOrigin, value.relationshipId, saved.revision, result] });
    await tx.execute({ sql: 'INSERT INTO ash_funding_followup_requests(owner_id,request_id,source_origin,input_json,result_json,created_at) VALUES(?,?,?,?,?,?)',
      args: [owner, value.requestId, value.sourceOrigin, serialized, result, saved.updatedAt] });
    if (configuration() !== before) throw changedSource();
    return saved;
  });
}
