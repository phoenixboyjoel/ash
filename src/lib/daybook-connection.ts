import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isLocalAshRuntime } from './runtime-mode';
import path from 'node:path';
import type { Client, Row } from '@libsql/client';
import { db, OWNER_ID, StoreError } from './store';
import { getDaybookSourceStatus, refreshDaybookSource } from './daybook-source';
import { CONNECTION_RENEWAL_LIFETIME_MS, renewalReceiptSchema, type RenewalReceipt } from './daybook-renewal-schema';

export const DAYBOOK_CONNECTION_CHECK_MS = 24 * 60 * 60_000;
export const DAYBOOK_CONNECTION_LEASE_MS = 60_000;
export const DAYBOOK_CONNECTION_HEARTBEAT_MS = 90_000;
const RESPONSE_BYTES = 32 * 1024;
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
const scopes = { reader: 'snapshot:read', writer: 'projects_tasks:write' } as const;
export type DaybookConnectionKind = keyof typeof scopes;
export type DaybookConnectionState = 'pending' | 'renewing' | 'connected' | 'retrying' | 'needs_attention' | 'disabled';
export interface DaybookConnectionStatus {
  enabled: boolean; active: boolean; lastHeartbeatAt: string | null;
  connections: Array<{ kind: DaybookConnectionKind; state: DaybookConnectionState;
    expiresAt: string | null; lastRenewedAt: string | null; nextAttemptAt: string | null; error?: string }>;
}
const messages = {
  configuration: 'The Daybook connection needs setup on this device.',
  credential: 'The saved Daybook connection could not be opened. Check this device’s connection.',
  denied: 'Daybook no longer accepts this connection. Reconnect this device to continue.',
  temporary: 'Daybook could not confirm the renewal. Ash will try again automatically.',
  invalid: 'Daybook’s renewal reply could not be confirmed. Ash will check again automatically.',
} as const;
type FailureCode = keyof typeof messages;
class ConnectionFailure extends Error {
  constructor(readonly code: FailureCode) { super(messages[code]); }
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const ownerOnly = (owner: string) => { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); };

/** This background connection maintenance is never enabled in hosted Daybook. */
export function daybookRenewalEnabled(env: NodeJS.ProcessEnv = process.env) {
  if (env.ASH_DAYBOOK_AUTO_RENEW !== '1' || !isLocalAshRuntime(env)) return false;
  try {
    const app = new URL(env.APP_URL || '');
    return ['localhost', '127.0.0.1', '[::1]'].includes(app.hostname) && ['http:', 'https:'].includes(app.protocol) &&
      !app.username && !app.password && app.pathname === '/' && !app.search && !app.hash;
  } catch { return false; }
}
function sourceOrigin(env: NodeJS.ProcessEnv) {
  try {
    const url = new URL(env.DAYBOOK_SOURCE_URL || '');
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
    return url.origin;
  } catch { return null; }
}
async function privateToken(filename: string) {
  const info = await lstat(filename).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 4096 || (process.platform !== 'win32' && (info.mode & 0o077))) throw new ConnectionFailure('credential');
  try { return (await readFile(filename, 'utf8')).trim(); } catch { throw new ConnectionFailure('credential'); }
}
const initialized = new WeakMap<Client, Promise<void>>();
async function database() {
  const client = await db();
  let ready = initialized.get(client);
  if (!ready) {
    ready = client.execute(`CREATE TABLE IF NOT EXISTS daybook_connection_renewal (
      owner_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('reader','writer')),config_key TEXT NOT NULL,location_key TEXT NOT NULL,
      state TEXT NOT NULL,device_id TEXT,expires_at TEXT,last_renewed_at TEXT,next_attempt_at TEXT,
      request_id TEXT,request_created_at TEXT,failure_count INTEGER NOT NULL DEFAULT 0,error_code TEXT,
      lease_token TEXT,lease_expires_at TEXT,heartbeat_at TEXT,recovery_attempted_at TEXT,PRIMARY KEY(owner_id,kind))`).then(() => {})
      .catch(error => { initialized.delete(client); throw error; });
    initialized.set(client, ready);
  }
  await ready; return client;
}
interface Configuration {
  kind: DaybookConnectionKind; origin: string | null; filename: string; key: string; locationKey: string;
  token?: string; error?: FailureCode;
}
interface Dependencies {
  env?: () => NodeJS.ProcessEnv; now?: () => number; fetch?: typeof fetch;
  readToken?: (filename: string) => Promise<string>; timeoutMs?: number;
  sourceStatus?: (owner?: string) => Promise<{ refreshing?: boolean; automatic?: { paused: boolean } }>;
  refresh?: (owner?: string) => Promise<unknown>;
}

/** Credentials remain in their existing private files; only hashed identity and safe metadata are persisted. */
export function createDaybookConnectionRenewal(dependencies: Dependencies = {}) {
  const environment = dependencies.env ?? (() => process.env);
  const clock = dependencies.now ?? Date.now;
  const fetcher = dependencies.fetch ?? fetch;
  const tokenReader = dependencies.readToken ?? privateToken;
  const sourceStatus = dependencies.sourceStatus ?? getDaybookSourceStatus;
  const refresh = dependencies.refresh ?? refreshDaybookSource;
  const kinds = (env: NodeJS.ProcessEnv): DaybookConnectionKind[] => env.ASH_DAYBOOK_ACTIONS === '1' ? ['reader', 'writer'] : ['reader'];
  async function configuration(kind: DaybookConnectionKind): Promise<Configuration | null> {
    const env = environment();
    if (!daybookRenewalEnabled(env) || !kinds(env).includes(kind)) return null;
    const origin = sourceOrigin(env);
    const filename = (kind === 'reader' ? env.DAYBOOK_SOURCE_TOKEN_FILE : env.DAYBOOK_ACTION_TOKEN_FILE) || '';
    const identity = [origin ?? env.DAYBOOK_SOURCE_URL ?? '', filename, kind];
    const locationKey = hash(JSON.stringify(identity));
    if (!origin || !path.isAbsolute(filename)) return { kind, origin, filename, locationKey, key: hash(JSON.stringify([...identity, 'configuration'])), error: 'configuration' };
    try {
      const token = (await tokenReader(filename)).trim();
      if (!(kind === 'reader' ? /^ashd_[A-Za-z0-9_-]{43}$/ : /^ashw_[A-Za-z0-9_-]{43}$/).test(token)) throw new ConnectionFailure('credential');
      return { kind, origin, filename, locationKey, token, key: hash(JSON.stringify([...identity, hash(token)])) };
    } catch { return { kind, origin, filename, locationKey, key: hash(JSON.stringify([...identity, 'credential'])), error: 'credential' }; }
  }
  async function configurations() {
    const env = environment();
    if (!daybookRenewalEnabled(env)) return [];
    return (await Promise.all(kinds(env).map(configuration))).filter((value): value is Configuration => !!value);
  }
  async function rowFor(owner: string, config: Configuration) {
    return (await (await database()).execute({ sql: `SELECT * FROM daybook_connection_renewal WHERE owner_id=? AND kind=? AND ${config.error ? 'location_key' : 'config_key'}=?`,
      args: [owner, config.kind, config.error ? config.locationKey : config.key] })).rows[0];
  }
  async function stillCurrent(config: Configuration) { return (await configuration(config.kind))?.key === config.key; }
  async function status(owner = OWNER_ID): Promise<DaybookConnectionStatus> {
    ownerOnly(owner);
    if (!daybookRenewalEnabled(environment())) return { enabled: false, active: false, lastHeartbeatAt: null, connections: [] };
    const configs = await configurations();
    const rows = await Promise.all(configs.map(config => rowFor(owner, config)));
    const times = rows.map(row => row?.heartbeat_at ? String(row.heartbeat_at) : null).filter((value): value is string => !!value);
    const lastHeartbeatAt = times.sort().at(-1) ?? null;
    const age = lastHeartbeatAt ? clock() - Date.parse(lastHeartbeatAt) : Number.POSITIVE_INFINITY;
    return { enabled: true, active: age >= -5_000 && age <= DAYBOOK_CONNECTION_HEARTBEAT_MS, lastHeartbeatAt,
      connections: configs.map((config, index) => {
        const row = rows[index];
        const expiredLease = row?.lease_token && String(row.lease_expires_at) <= new Date(clock()).toISOString();
        const code = config.error || (row?.error_code && Object.hasOwn(messages, String(row.error_code)) ? String(row.error_code) as FailureCode : null);
        return { kind: config.kind,
          state: config.error ? 'needs_attention' : expiredLease ? 'retrying' : row ? String(row.state) as DaybookConnectionState : 'pending',
          expiresAt: row?.expires_at ? String(row.expires_at) : null,
          lastRenewedAt: row?.last_renewed_at ? String(row.last_renewed_at) : null,
          nextAttemptAt: config.error || row?.state === 'needs_attention' ? null : row?.next_attempt_at ? String(row.next_attempt_at) : null,
          ...(code ? { error: messages[code] } : expiredLease ? { error: messages.temporary } : {}) };
      }) };
  }
  async function response(config: Configuration, row: Row): Promise<RenewalReceipt> {
    const controller = new AbortController();
    let body: ReadableStream<Uint8Array> | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new ConnectionFailure('temporary')); }, dependencies.timeoutMs ?? 30_000); });
    const operation = async () => {
      const result = await fetcher(`${config.origin}/api/desktop/connection/renew`, {
        method: 'POST', headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: String(row.request_id) }), redirect: 'error', cache: 'no-store', signal: controller.signal,
      });
      body = result.body;
      if ([401, 403].includes(result.status)) throw new ConnectionFailure('denied');
      if (!result.ok) throw new ConnectionFailure('temporary');
      if (result.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' || Number(result.headers.get('content-length')) > RESPONSE_BYTES || !result.body) throw new ConnectionFailure('invalid');
      const reader = result.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
      const aborted = () => { void reader.cancel().catch(() => {}); };
      controller.signal.addEventListener('abort', aborted, { once: true });
      try {
        while (true) { const part = await reader.read(); if (part.done) break; length += part.value.byteLength;
          if (length > RESPONSE_BYTES) { await reader.cancel(); throw new ConnectionFailure('invalid'); } chunks.push(part.value); }
        if (controller.signal.aborted) throw new ConnectionFailure('temporary');
      } finally { controller.signal.removeEventListener('abort', aborted); reader.releaseLock(); }
      let receipt: RenewalReceipt;
      try { receipt = renewalReceiptSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))); }
      catch { throw new ConnectionFailure('invalid'); }
      const renewed = Date.parse(receipt.renewedAt); const expires = Date.parse(receipt.expiresAt);
      if (receipt.requestId !== row.request_id || receipt.scope !== scopes[config.kind] || (row.device_id && receipt.deviceId !== row.device_id) ||
        renewed > clock() + 5 * 60_000 || renewed < Date.parse(String(row.request_created_at)) - 5 * 60_000 ||
        expires < renewed + CONNECTION_RENEWAL_LIFETIME_MS ||
        expires <= clock() || (row.expires_at && expires < Date.parse(String(row.expires_at)))) throw new ConnectionFailure('invalid');
      return receipt;
    };
    try { return await Promise.race([operation(), deadline]); }
    finally {
      if (timeout) clearTimeout(timeout);
      controller.abort();
      // Rejected HTTP/header responses must not leave an unbounded unread stream open.
      const remaining = body as ReadableStream<Uint8Array> | null;
      if (remaining && !remaining.locked) void remaining.cancel().catch(() => {});
    }
  }
  async function renew(owner: string, config: Configuration) {
    if (!(await stillCurrent(config))) return;
    const client = await database(); const now = new Date(clock()).toISOString();
    await client.execute({ sql: `INSERT INTO daybook_connection_renewal(owner_id,kind,config_key,location_key,state,next_attempt_at,error_code,heartbeat_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,kind) DO UPDATE SET config_key=excluded.config_key,location_key=excluded.location_key,state=excluded.state,
      device_id=NULL,expires_at=NULL,last_renewed_at=NULL,next_attempt_at=excluded.next_attempt_at,request_id=NULL,request_created_at=NULL,
      failure_count=0,error_code=excluded.error_code,lease_token=NULL,lease_expires_at=NULL,heartbeat_at=excluded.heartbeat_at,recovery_attempted_at=NULL
      WHERE daybook_connection_renewal.config_key<>excluded.config_key
      AND (excluded.error_code IS NULL OR daybook_connection_renewal.location_key<>excluded.location_key)`,
      args: [owner, config.kind, config.key, config.locationKey, config.error ? 'needs_attention' : 'pending', config.error ? null : now, config.error ?? null, now] });
    // A temporarily unreadable file is not evidence that its grant changed. Preserve
    // pending request IDs, device identity and denied state until a valid replacement is observed.
    await client.execute({ sql: `UPDATE daybook_connection_renewal SET heartbeat_at=? WHERE owner_id=? AND kind=? AND ${config.error ? 'location_key' : 'config_key'}=?`,
      args: [now, owner, config.kind, config.error ? config.locationKey : config.key] });
    if (config.error || !(await stillCurrent(config))) return;
    const lease = randomUUID();
    const claimed = await client.execute({ sql: `UPDATE daybook_connection_renewal SET state='renewing',lease_token=?,lease_expires_at=?,
      request_id=COALESCE(request_id,?),request_created_at=COALESCE(request_created_at,?),error_code=NULL
      WHERE owner_id=? AND kind=? AND config_key=? AND state<>'needs_attention' AND next_attempt_at<=?
      AND (lease_token IS NULL OR lease_expires_at<=?)`,
      args: [lease, new Date(clock() + DAYBOOK_CONNECTION_LEASE_MS).toISOString(), randomUUID(), now, owner, config.kind, config.key, now, now] });
    if (!claimed.rowsAffected) return;
    const row = await rowFor(owner, config);
    if (!row || row.lease_token !== lease || !(await stillCurrent(config))) return;
    try {
      const receipt = await response(config, row);
      if (!(await stillCurrent(config))) return;
      const finished = new Date(clock()).toISOString();
      const next = new Date(Math.min(clock() + DAYBOOK_CONNECTION_CHECK_MS, Math.max(clock() + 60_000, Date.parse(receipt.expiresAt) - 7 * DAYBOOK_CONNECTION_CHECK_MS))).toISOString();
      await client.execute({ sql: `UPDATE daybook_connection_renewal SET state='connected',device_id=?,expires_at=?,last_renewed_at=?,
        next_attempt_at=?,failure_count=0,error_code=NULL,request_id=NULL,request_created_at=NULL,lease_token=NULL,lease_expires_at=NULL,recovery_attempted_at=NULL
        WHERE owner_id=? AND kind=? AND config_key=? AND lease_token=? AND lease_expires_at>?`,
        args: [receipt.deviceId, receipt.expiresAt, receipt.renewedAt, next, owner, config.kind, config.key, lease, finished] });
    } catch (error) {
      if (!(await stillCurrent(config))) return;
      const code = error instanceof ConnectionFailure ? error.code : 'temporary';
      const failures = Math.min(Number(row.failure_count || 0) + 1, 30);
      const next = code === 'denied' ? null : new Date(clock() + RETRY_MS[Math.min(failures - 1, RETRY_MS.length - 1)]).toISOString();
      await client.execute({ sql: `UPDATE daybook_connection_renewal SET state=?,next_attempt_at=?,failure_count=?,error_code=?,lease_token=NULL,lease_expires_at=NULL
        WHERE owner_id=? AND kind=? AND config_key=? AND lease_token=? AND lease_expires_at>?`,
        args: [code === 'denied' ? 'needs_attention' : 'retrying', next, failures, code, owner, config.kind, config.key, lease, new Date(clock()).toISOString()] });
    }
  }
  async function recoverPausedSource(owner: string, config: Configuration) {
    if (config.kind !== 'reader' || config.error || !(await stillCurrent(config))) return;
    const row = await rowFor(owner, config);
    if (!row || row.state !== 'connected' || row.recovery_attempted_at || Date.parse(String(row.expires_at)) <= clock()) return;
    try {
      const source = await sourceStatus(owner);
      if (!source.automatic?.paused || source.refreshing || !(await stillCurrent(config))) return;
      // An older snapshot request may finish after renewal and pause the source.
      // Reserve at most one recovery per confirmed receipt, including later ticks
      // and process restarts; repeated denied reads cannot create a retry loop.
      const claimed = await (await database()).execute({ sql: `UPDATE daybook_connection_renewal SET recovery_attempted_at=?
        WHERE owner_id=? AND kind='reader' AND config_key=? AND state='connected' AND last_renewed_at=?
        AND recovery_attempted_at IS NULL AND expires_at>?`,
        args: [new Date(clock()).toISOString(), owner, config.key, String(row.last_renewed_at), new Date(clock()).toISOString()] });
      if (claimed.rowsAffected && await stillCurrent(config)) await refresh(owner);
    } catch { /* Renewal stays confirmed; source status owns its fetch error. */ }
  }
  async function tick(owner = OWNER_ID): Promise<DaybookConnectionStatus> {
    ownerOnly(owner);
    if (!daybookRenewalEnabled(environment())) return status(owner);
    const client = await database();
    if (!(await client.execute({ sql: 'SELECT id FROM owners WHERE id=?', args: [owner] })).rows.length) return status(owner);
    const configs = await configurations();
    // Each connection progresses independently: a reader outage must not strand the writer.
    const results = await Promise.allSettled(configs.map(async config => { await renew(owner, config); await recoverPausedSource(owner, config); }));
    if (results.some(result => result.status === 'rejected')) throw new StoreError('Ash could not record the connection check. It will try again automatically.', 503);
    return status(owner);
  }
  return { status, tick };
}
const renewal = createDaybookConnectionRenewal();
export const getDaybookConnectionStatus = renewal.status;
export const tickDaybookConnectionRenewal = renewal.tick;
