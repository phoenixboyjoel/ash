import { createHash } from 'node:crypto';
import type { Client, Transaction, Row } from '@libsql/client';
import { z } from 'zod';
import { AuthError } from './auth';
import { ensureDesktopTables } from './daybook-desktop';
import { ensureActionTables } from './daybook-actions';
import { db, OWNER_ID, StoreError } from './store';
import { CONNECTION_RENEWAL_LIFETIME_MS, renewalRequestSchema, renewalReceiptSchema, type RenewalReceipt } from './daybook-renewal-schema';

const endpoint = '/api/desktop/connection/renew';
const connections = {
  reader: { table: 'desktop_devices', scope: 'snapshot:read' },
  writer: { table: 'desktop_action_devices', scope: 'projects_tasks:write' },
} as const;
const grantSchema = z.object({ ownerId: z.literal(OWNER_ID), deviceId: z.uuid(),
  kind: z.enum(['reader', 'writer']), tokenHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
/** Internal identity only. Never return this object or include it in a model prompt. */
export type RenewalGrant = z.infer<typeof grantSchema>;
const denied = () => new AuthError('This Daybook connection needs to be reconnected before it can renew.');
const initialized = new WeakMap<Client, Promise<void>>();

export async function ensureRenewalTables() {
  const client = await db();
  let ready = initialized.get(client);
  if (!ready) {
    ready = (async () => {
      await ensureDesktopTables();
      await ensureActionTables();
      await client.execute(`CREATE TABLE IF NOT EXISTS desktop_connection_renewals (
        owner_id TEXT NOT NULL, grant_kind TEXT NOT NULL CHECK(grant_kind IN ('reader','writer')),
        device_id TEXT NOT NULL, request_id TEXT NOT NULL, receipt_payload TEXT NOT NULL,
        renewed_at TEXT NOT NULL, PRIMARY KEY(owner_id,grant_kind,device_id,request_id))`);
    })().catch(error => { initialized.delete(client); throw error; });
    initialized.set(client, ready);
  }
  await ready;
  return client;
}

async function currentGrant(connection: Pick<Client | Transaction, 'execute'>, input: RenewalGrant, now: number): Promise<Row> {
  const valid = grantSchema.safeParse(input);
  if (!valid.success) throw denied();
  const grant = valid.data;
  const { table, scope } = connections[grant.kind];
  const row = (await connection.execute({ sql: `SELECT d.expires_at FROM ${table} d JOIN owners o ON o.id=d.owner_id
    WHERE d.id=? AND d.owner_id=? AND d.token_hash=? AND d.scope=? AND d.revoked_at IS NULL AND d.expires_at>?`,
    args: [grant.deviceId, grant.ownerId, grant.tokenHash, scope, new Date(now).toISOString()] })).rows[0];
  if (!row || !Number.isFinite(Date.parse(String(row.expires_at)))) throw denied();
  return row;
}

/** This narrow capability can renew only the same active reader or writer grant. */
export async function requireRenewalGrant(request: Request, now = Date.now()): Promise<RenewalGrant> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.pathname !== endpoint || url.search || request.headers.has('origin') || request.headers.has('sec-fetch-site')) {
    throw new AuthError('Connection renewal accepts only private ASH requests.', 403);
  }
  const authorization = request.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!/^ash[dw]_[A-Za-z0-9_-]{43}$/.test(token)) throw denied();
  const kind = token.startsWith('ashd_') ? 'reader' : 'writer';
  const { table, scope } = connections[kind];
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const client = await ensureRenewalTables();
  const row = (await client.execute({ sql: `SELECT id,owner_id FROM ${table} WHERE token_hash=? AND scope=?`, args: [tokenHash, scope] })).rows[0];
  if (!row || row.owner_id !== OWNER_ID) throw denied();
  const grant: RenewalGrant = { kind, ownerId: OWNER_ID, deviceId: String(row.id), tokenHash };
  await currentGrant(client, grant, now);
  return grant;
}

const registry = globalThis as typeof globalThis & { __daybookConnectionRenewalWrites?: Promise<void> };
function isContention(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code.startsWith('SQLITE_CONSTRAINT');
}

/** Extend a valid grant in place. The immutable receipt makes a lost response safe to retry. */
export async function renewDaybookConnection(inputGrant: RenewalGrant, input: unknown, now?: number): Promise<RenewalReceipt> {
  const request = renewalRequestSchema.parse(input);
  const valid = grantSchema.safeParse(inputGrant);
  if (!valid.success) throw denied();
  const grant = valid.data;
  const client = await ensureRenewalTables();
  const previous = registry.__daybookConnectionRenewalWrites ?? Promise.resolve();
  let release!: () => void;
  registry.__daybookConnectionRenewalWrites = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    const effectiveNow = now ?? Date.now();
    const tx = await client.transaction('write');
    try {
      const current = await currentGrant(tx, grant, effectiveNow);
      const key = [grant.ownerId, grant.kind, grant.deviceId, request.requestId];
      const prior = (await tx.execute({ sql: `SELECT receipt_payload FROM desktop_connection_renewals
        WHERE owner_id=? AND grant_kind=? AND device_id=? AND request_id=?`, args: key })).rows[0];
      if (prior) {
        let receipt: RenewalReceipt;
        try { receipt = renewalReceiptSchema.parse(JSON.parse(String(prior.receipt_payload))); }
        catch { throw new StoreError('The connection renewal result could not be read. Retry the same request later.', 503); }
        if (receipt.requestId !== request.requestId || receipt.deviceId !== grant.deviceId || receipt.scope !== connections[grant.kind].scope) {
          throw new StoreError('The connection renewal result could not be verified. Retry the same request later.', 503);
        }
        await currentGrant(tx, grant, now ?? Date.now());
        await tx.rollback();
        return receipt;
      }
      const { table, scope } = connections[grant.kind];
      const renewedAt = new Date(effectiveNow).toISOString();
      const expiresAt = new Date(Math.max(Date.parse(String(current.expires_at)), effectiveNow + CONNECTION_RENEWAL_LIFETIME_MS)).toISOString();
      const receipt: RenewalReceipt = { requestId: request.requestId, deviceId: grant.deviceId, scope, expiresAt, renewedAt };
      const updated = await tx.execute({ sql: `UPDATE ${table} SET expires_at=?
        WHERE id=? AND owner_id=? AND token_hash=? AND scope=? AND revoked_at IS NULL AND expires_at=? AND expires_at>?`,
        args: [expiresAt, grant.deviceId, grant.ownerId, grant.tokenHash, scope, String(current.expires_at), renewedAt] });
      if (updated.rowsAffected !== 1) throw denied();
      await tx.execute({ sql: `INSERT INTO desktop_connection_renewals(owner_id,grant_kind,device_id,request_id,receipt_payload,renewed_at)
        VALUES(?,?,?,?,?,?)`, args: [...key, JSON.stringify(receipt), renewedAt] });
      // Expiry extension never clears revocation; recheck the live grant before commit.
      await currentGrant(tx, grant, now ?? Date.now());
      await tx.commit();
      return receipt;
    } catch (error) { await tx.rollback().catch(() => {}); throw error; }
    finally { tx.close(); }
  } catch (error) {
    if (isContention(error)) throw new StoreError('The renewal result is not confirmed. Retry the same request later.', 503);
    throw error;
  } finally { release(); }
}
