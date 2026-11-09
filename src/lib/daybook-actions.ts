import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Client, Transaction } from '@libsql/client';
import { z } from 'zod';
import { AuthError } from './auth';
import { actionRequestSchema, MAX_ACTION_RECEIPT_BYTES, type ActionReceipt } from './daybook-action-schema';
import { db, defaultSettings, itemSchema, OWNER_ID, settingsSchema, StoreError } from './store';
import type { OrganizerItem } from './types';
import { isLocalAshRuntime } from './runtime-mode';

export const ACTION_DEVICE_LIFETIME_MS = 30 * 24 * 60 * 60_000;
export const MAX_ACTION_DEVICES = 5;
export const ACTION_DEVICE_SCOPE = 'projects_tasks:write';
const tokenPattern = /^ashw_[A-Za-z0-9_-]{43}$/;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const labelSchema = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/, 'Use a plain device name.');
const timeSchema = z.iso.datetime({ offset: true });
const savedItemSchema = itemSchema.extend({ id: z.uuid(), createdAt: timeSchema, updatedAt: timeSchema, reviewedAt: timeSchema.nullable().optional() }).strict();

export interface ActionDevice {
  id: string; label: string; scope: typeof ACTION_DEVICE_SCOPE; createdAt: string; expiresAt: string; revokedAt: string | null;
}
/** Internal identity only. Never returned by a route, snapshot, model prompt or device listing. */
export interface ActionGrant { ownerId: string; deviceId: string; tokenHash: string }

const initialized = new WeakMap<Client, Promise<void>>();
export async function ensureActionTables() {
  const client = await db();
  let ready = initialized.get(client);
  if (!ready) {
    ready = client.batch([
      `CREATE TABLE IF NOT EXISTS desktop_action_devices (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL,
        label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL CHECK(scope='projects_tasks:write'),
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`,
      `CREATE TABLE IF NOT EXISTS desktop_action_receipts (owner_id TEXT NOT NULL, request_id TEXT NOT NULL,
        device_id TEXT NOT NULL, request_hash TEXT NOT NULL, source_text TEXT NOT NULL, before_payload TEXT NOT NULL,
        receipt_payload TEXT NOT NULL, saved_at TEXT NOT NULL, PRIMARY KEY(owner_id,request_id))`,
    ], 'write').then(() => {}).catch(error => { initialized.delete(client); throw error; });
    initialized.set(client, ready);
  }
  await ready;
  return client;
}
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new AuthError('Unknown owner.', 403); }
function safeDevice(row: Record<string, unknown>): ActionDevice {
  return { id: String(row.id), label: String(row.label), scope: ACTION_DEVICE_SCOPE,
    createdAt: String(row.created_at), expiresAt: String(row.expires_at), revokedAt: row.revoked_at == null ? null : String(row.revoked_at) };
}

/** Caller must be the authenticated owner or an explicitly trusted provisioning process. */
export async function issueActionDevice(owner: string, label: string, now = Date.now()) {
  ownerOnly(owner);
  const cleanLabel = labelSchema.parse(label);
  const client = await ensureActionTables();
  if (!(await client.execute({ sql: 'SELECT id FROM owners WHERE id=?', args: [owner] })).rows.length) throw new AuthError('Set up the organizer before connecting a device.', 409);
  const token = `ashw_${randomBytes(32).toString('base64url')}`;
  const device: ActionDevice = { id: randomUUID(), label: cleanLabel, scope: ACTION_DEVICE_SCOPE,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + ACTION_DEVICE_LIFETIME_MS).toISOString(), revokedAt: null };
  const result = await client.execute({ sql: `INSERT INTO desktop_action_devices(id,owner_id,label,token_hash,scope,created_at,expires_at)
    SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM owners WHERE id=?)
    AND (SELECT COUNT(*) FROM desktop_action_devices WHERE owner_id=? AND revoked_at IS NULL AND expires_at>?)<?`,
    args: [device.id, owner, device.label, hash(token), ACTION_DEVICE_SCOPE, device.createdAt, device.expiresAt,
      owner, owner, device.createdAt, MAX_ACTION_DEVICES] });
  if (!result.rowsAffected) throw new StoreError('Five organizing devices are already connected. Revoke one before connecting another.', 409);
  return { device, token };
}
export async function listActionDevices(owner: string) {
  ownerOnly(owner);
  return (await (await ensureActionTables()).execute({ sql: 'SELECT id,label,created_at,expires_at,revoked_at FROM desktop_action_devices WHERE owner_id=? ORDER BY created_at DESC,id', args: [owner] })).rows.map(safeDevice);
}
export async function revokeActionDevice(owner: string, deviceId: string, now = Date.now()) {
  ownerOnly(owner); z.uuid().parse(deviceId);
  const result = await (await ensureActionTables()).execute({ sql: 'UPDATE desktop_action_devices SET revoked_at=COALESCE(revoked_at,?) WHERE owner_id=? AND id=?',
    args: [new Date(now).toISOString(), owner, deviceId] });
  if (!result.rowsAffected) throw new StoreError('Organizing device not found.', 404);
  return { revoked: true };
}

async function checkGrant(connection: Pick<Client | Transaction, 'execute'>, grant: ActionGrant, now: number) {
  ownerOnly(grant.ownerId);
  const result = await connection.execute({ sql: `SELECT d.id FROM desktop_action_devices d JOIN owners o ON o.id=d.owner_id
    WHERE d.id=? AND d.owner_id=? AND d.token_hash=? AND d.scope=? AND d.revoked_at IS NULL AND d.expires_at>?`,
    args: [grant.deviceId, grant.ownerId, grant.tokenHash, ACTION_DEVICE_SCOPE, new Date(now).toISOString()] });
  if (!result.rows.length) throw new AuthError('Reconnect this device before saving Daybook changes.');
}

export async function requireActionDevice(request: Request, now = Date.now()): Promise<ActionGrant> {
  const url = new URL(request.url);
  const receiptId = url.pathname.startsWith('/api/desktop/actions/') ? url.pathname.slice('/api/desktop/actions/'.length) : '';
  const allowed = (request.method === 'POST' && url.pathname === '/api/desktop/actions') ||
    (request.method === 'GET' && z.uuid().safeParse(receiptId).success);
  if (!allowed || url.search || request.headers.has('origin') || request.headers.has('sec-fetch-site')) throw new AuthError('This connection accepts only private ASH organizing requests.', 403);
  const authorization = request.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!tokenPattern.test(token)) throw new AuthError('Reconnect this device before saving Daybook changes.');
  const client = await ensureActionTables();
  const tokenDigest = hash(token);
  const result = await client.execute({ sql: `SELECT id,owner_id FROM desktop_action_devices WHERE token_hash=?`, args: [tokenDigest] });
  if (!result.rows.length) throw new AuthError('Reconnect this device before saving Daybook changes.');
  const grant = { ownerId: String(result.rows[0].owner_id), deviceId: String(result.rows[0].id), tokenHash: tokenDigest };
  await checkGrant(client, grant, now);
  return grant;
}

function parseItem(payload: unknown): OrganizerItem {
  try { return savedItemSchema.parse(JSON.parse(String(payload))); }
  catch { throw new StoreError('A saved record is incomplete. No organizing changes were saved.', 409); }
}
function parseReceipt(payload: unknown): ActionReceipt {
  try {
    return z.object({ requestId: z.uuid(), savedAt: timeSchema, items: z.array(savedItemSchema).min(1).max(8) }).strict().parse(JSON.parse(String(payload)));
  } catch { throw new StoreError('The saved result could not be read. Check Daybook before trying again.', 503); }
}
const queue = globalThis as typeof globalThis & { __daybookActionWrites?: Promise<void> };
function isContention(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code.startsWith('SQLITE_CONSTRAINT');
}

/** All reviewed changes and their durable receipt commit together. No provider, model or delivery calls. */
export async function applyDaybookActions(grant: ActionGrant, input: unknown, now?: number): Promise<ActionReceipt> {
  return applyActionBatch(grant, input, (connection, effectiveNow) => checkGrant(connection, grant, effectiveNow), now);
}

/** Authenticated, server-owned local chat calls only. No HTTP endpoint or remote device grant is created. */
export async function applyLocalAshActions(owner: string, input: unknown, now?: number): Promise<ActionReceipt> {
  ownerOnly(owner);
  const localConfiguration = () => {
    if (!isLocalAshRuntime() || !process.env.DATABASE_URL?.startsWith('file:')) throw new StoreError('Local workspace changes are available only on this computer.', 403);
    const origin = new URL(process.env.APP_URL || '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) || !['http:', 'https:'].includes(origin.protocol))
      throw new StoreError('Local workspace changes require the local ASH app.', 403);
    return JSON.stringify([process.env.DATABASE_URL, process.env.APP_URL, process.env.ASH_DESKTOP_RUNTIME]);
  };
  const configuration = localConfiguration();
  return applyActionBatch({ ownerId: owner, deviceId: 'local-ash-assistant' }, input, async connection => {
    if (localConfiguration() !== configuration) throw new StoreError('The local workspace changed while saving.', 409);
    if (!(await connection.execute({ sql: 'SELECT id FROM owners WHERE id=?', args: [owner] })).rows.length) throw new AuthError('Set up the organizer before saving changes.', 409);
  }, now);
}

async function applyActionBatch(grant: Pick<ActionGrant, 'ownerId' | 'deviceId'>, input: unknown,
  authorize: (connection: Pick<Client | Transaction, 'execute'>, now: number) => Promise<void>, now?: number): Promise<ActionReceipt> {
  const request = actionRequestSchema.parse(input);
  const requestHash = hash(JSON.stringify(request));
  const client = await ensureActionTables();
  const previous = queue.__daybookActionWrites ?? Promise.resolve();
  let release!: () => void;
  queue.__daybookActionWrites = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    const effectiveNow = now ?? Date.now();
    const tx = await client.transaction('write');
    try {
      await authorize(tx, effectiveNow);
      const prior = (await tx.execute({ sql: 'SELECT request_hash,receipt_payload,device_id FROM desktop_action_receipts WHERE owner_id=? AND request_id=?', args: [grant.ownerId, request.requestId] })).rows[0];
      if (prior) {
        if (prior.request_hash !== requestHash || (prior.device_id === 'local-ash-assistant') !== (grant.deviceId === 'local-ash-assistant')) throw new StoreError('That save identifier was already used for different changes.', 409);
        const receipt = parseReceipt(prior.receipt_payload); await tx.rollback(); return receipt;
      }
      const preferences = (await tx.execute({ sql: 'SELECT payload FROM settings WHERE owner_id=?', args: [grant.ownerId] })).rows[0];
      let timezone = defaultSettings.timezone;
      if (preferences) {
        try { timezone = settingsSchema.parse(JSON.parse(String(preferences.payload))).timezone; }
        catch { throw new StoreError('Saved organizer preferences could not be read. No changes were saved.', 503); }
      }
      const savedAt = new Date(effectiveNow).toISOString();
      const before: Array<OrganizerItem | null> = [];
      const items: OrganizerItem[] = [];
      const oldPayloads: Array<string | null> = [];
      for (const action of request.actions) {
        // The lookup is not owner-filtered so a supplied ID can never collide with another owner.
        const row = (await tx.execute({ sql: 'SELECT owner_id,payload FROM items WHERE id=?', args: [action.id] })).rows[0];
        if (action.operation === 'create') {
          if (row) throw new StoreError('A record with that identifier already exists. No changes were saved.', 409);
          const values = itemSchema.parse({ ...action.values, kind: action.kind, source: 'ash', rawText: request.sourceText, timezone });
          items.push({ ...values, id: action.id, createdAt: savedAt, updatedAt: savedAt });
          before.push(null); oldPayloads.push(null);
        } else {
          if (!row || row.owner_id !== grant.ownerId) throw new StoreError('A requested project or task could not be found. No changes were saved.', 404);
          const item = parseItem(row.payload);
          if (item.id !== action.id || item.kind !== action.kind) throw new StoreError('That record is not the reviewed project or task. No changes were saved.', 409);
          if (item.updatedAt !== action.expectedUpdatedAt) throw new StoreError('A record changed since Ash prepared these changes. Review a fresh proposal.', 409);
          const updatedAt = new Date(Math.max(effectiveNow, Date.parse(item.updatedAt) + 1)).toISOString();
          const next = { ...item, ...action.changes, updatedAt };
          savedItemSchema.parse(next);
          items.push(next); before.push(item); oldPayloads.push(String(row.payload));
        }
      }
      const inBatch = new Map(items.map(item => [item.id, item]));
      for (const item of items) {
        if (!item.projectId) continue;
        if (item.kind !== 'task' || item.projectId === item.id) throw new StoreError('Only tasks can link to another project. No changes were saved.', 400);
        const target = inBatch.get(item.projectId);
        if (target) {
          if (target.kind !== 'project') throw new StoreError('A task must link to a project. No changes were saved.', 400);
        } else {
          const linked = (await tx.execute({ sql: 'SELECT payload FROM items WHERE owner_id=? AND id=?', args: [grant.ownerId, item.projectId] })).rows[0];
          if (!linked || parseItem(linked.payload).kind !== 'project') throw new StoreError('The linked project does not exist. No changes were saved.', 400);
        }
      }
      for (const [index, item] of items.entries()) {
        if (request.actions[index].operation === 'create') {
          await tx.execute({ sql: 'INSERT INTO items(id,owner_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)', args: [item.id, grant.ownerId, JSON.stringify(item), item.createdAt, item.updatedAt] });
        } else {
          const result = await tx.execute({ sql: 'UPDATE items SET payload=?,updated_at=? WHERE owner_id=? AND id=? AND payload=?',
            args: [JSON.stringify(item), item.updatedAt, grant.ownerId, item.id, oldPayloads[index]!] });
          if (!result.rowsAffected) throw new StoreError('A record changed while saving. Review a fresh proposal.', 409);
        }
      }
      const receipt: ActionReceipt = { requestId: request.requestId, savedAt, items };
      const receiptPayload = JSON.stringify(receipt);
      if (Buffer.byteLength(receiptPayload, 'utf8') > MAX_ACTION_RECEIPT_BYTES) throw new StoreError('These records are too large to confirm together. Ask Ash for a smaller batch. No changes were saved.', 413);
      await tx.execute({ sql: `INSERT INTO desktop_action_receipts(owner_id,request_id,device_id,request_hash,source_text,before_payload,receipt_payload,saved_at)
        VALUES(?,?,?,?,?,?,?,?)`, args: [grant.ownerId, request.requestId, grant.deviceId, requestHash, request.sourceText, JSON.stringify(before), receiptPayload, savedAt] });
      await authorize(tx, now ?? Date.now());
      await tx.commit();
      return receipt;
    } catch (error) { await tx.rollback().catch(() => {}); throw error; }
    finally { tx.close(); }
  } catch (error) {
    // Another process may have committed this request while this transaction lost the race.
    // Keep recovery available; 409 is reserved for a definitive record/request conflict.
    if (isContention(error)) throw new StoreError('Another save is finishing. Check the saved result before trying this same request again.', 503);
    throw error;
  } finally { release(); }
}

export async function readActionReceipt(grant: ActionGrant, requestId: string, now = Date.now()): Promise<ActionReceipt> {
  z.uuid().parse(requestId);
  const client = await ensureActionTables();
  await checkGrant(client, grant, now);
  const row = (await client.execute({ sql: 'SELECT receipt_payload FROM desktop_action_receipts WHERE owner_id=? AND request_id=?', args: [grant.ownerId, requestId] })).rows[0];
  if (!row) throw new StoreError('No saved result was found for this request.', 404);
  return parseReceipt(row.receipt_payload);
}
