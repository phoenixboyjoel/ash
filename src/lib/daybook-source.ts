import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isLocalAshRuntime } from './runtime-mode';
import path from 'node:path';
import type { Client } from '@libsql/client';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from './auth';
import { buildProjectContext } from './project-context';
import { db, itemSchema, OWNER_ID, StoreError } from './store';
import type { DaybookSnapshot } from './daybook-desktop';
import { googleDriveSnapshotSchema } from './google-drive';

export type { DaybookSnapshot } from './daybook-desktop';
export const DAYBOOK_SNAPSHOT_BYTES = 24 * 1024 * 1024;
export const DAYBOOK_SOURCE_STALE_MS = 15 * 60_000;
export const DAYBOOK_AUTO_INTERVAL_MS = 15 * 60_000;
export const DAYBOOK_AUTO_HEARTBEAT_MS = 90_000;
const LEASE_MS = 60_000;
const TIMEOUT_MS = 30_000;
const safeText = (max: number) => z.string().max(max).refine(value => !value.includes('\0'));
const dateTime = z.iso.datetime({ offset: true });
const optionalTime = dateTime.nullable();
const zone = z.string().max(100).refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; } });
const sourceItemSchema = itemSchema.extend({ id: z.uuid(), createdAt: dateTime, updatedAt: dateTime, reviewedAt: optionalTime.optional() }).strict();
const calendarEventSchema = z.object({
  id: safeText(1024).min(1), accountId: safeText(200).min(1), accountEmail: safeText(320), title: safeText(1000),
  start: safeText(100).min(1), end: safeText(100).min(1), allDay: z.boolean(), timeZone: zone,
  location: safeText(2000), htmlLink: safeText(4000),
}).strict().refine(event => Number.isFinite(Date.parse(event.start)) && Number.isFinite(Date.parse(event.end)) && Date.parse(event.end) >= Date.parse(event.start));
const snapshotSchema = z.object({
  formatVersion: z.literal(1), generatedAt: dateTime,
  source: z.object({ id: z.literal('daybook'), origin: safeText(2048) }).strict(),
  items: z.array(sourceItemSchema).max(20_000),
  settings: z.object({ displayName: safeText(100).min(1), timezone: zone }).strict(),
  calendar: z.object({ events: z.array(calendarEventSchema).max(20_000), staleAccounts: z.array(safeText(320)).max(100) }).strict(),
  drive: googleDriveSnapshotSchema.optional(),
  health: z.object({
    accounts: z.array(z.object({ account: z.number().int().min(1).max(100), gmailEnabled: z.boolean(), calendarEnabled: z.boolean(),
      gmailLastSuccess: optionalTime, calendarLastSuccess: optionalTime, gmailHasError: z.boolean(), calendarHasError: z.boolean() }).strict()).max(100),
    automatic: z.object({ lastAttemptAt: optionalTime, lastSuccessAt: optionalTime, lastScheduledCheckAt: optionalTime, hasError: z.boolean() }).strict().nullable(),
  }).strict(),
}).strict();

const messages = {
  local: 'The Daybook connection is available only in the local ASH app.',
  config: 'Connect this local app to Daybook before refreshing.',
  token: 'The saved Daybook connection could not be opened. Reconnect this device.',
  denied: 'Daybook no longer accepts this device connection. Reconnect it; your last saved copy is still available.',
  unavailable: 'Daybook could not be reached. Your last saved copy is still available.',
  upstream: 'Daybook’s hosted service returned an error. Your last saved copy is still available.',
  invalid: 'Daybook returned an incomplete or unsupported snapshot. Your last saved copy is still available.',
  older: 'Daybook returned an older snapshot. Your newer saved copy was kept.',
  storage: 'The refreshed Daybook snapshot could not be saved. Your last saved copy was kept.',
  interrupted: 'A previous refresh ended without confirmation. Your last saved copy was kept.',
} as const;
class SourceFailure extends StoreError {
  constructor(readonly code: keyof typeof messages) { super(messages[code], 503); }
}
export interface DaybookSourceState {
  configured: boolean; sourceOrigin: string | null; snapshot: DaybookSnapshot | null;
  fetchedAt: string | null; generatedAt: string | null; lastAttemptAt: string | null;
  lastError: string | null; refreshing: boolean; stale: boolean;
  automatic?: DaybookAutomaticState;
}
export interface DaybookAutomaticState {
  enabled: boolean; active: boolean; intervalMs: number; nextRefreshAt: string | null;
  lastHeartbeatAt: string | null; paused: boolean; reason?: string;
}
export interface DaybookSourceStatus extends Omit<DaybookSourceState, 'snapshot' | 'automatic'> {
  hasSnapshot: boolean; automatic: DaybookAutomaticState;
}
interface Configuration { origin: string | null; tokenFile: string | null; error: string | null }
function configuration(env: NodeJS.ProcessEnv): Configuration {
  let app: URL;
  try { app = new URL(env.APP_URL || ''); } catch { throw new SourceFailure('local'); }
  if (!isLocalAshRuntime(env) || !['127.0.0.1', 'localhost', '[::1]'].includes(app.hostname) ||
      !['http:', 'https:'].includes(app.protocol) || app.username || app.password || app.pathname !== '/' || app.search || app.hash) throw new SourceFailure('local');
  let source: URL;
  try { source = new URL(env.DAYBOOK_SOURCE_URL || ''); } catch { return { origin: null, tokenFile: null, error: messages.config }; }
  if (source.protocol !== 'https:' || source.username || source.password || source.pathname !== '/' || source.search || source.hash ||
      ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname)) return { origin: null, tokenFile: null, error: messages.config };
  const tokenFile = env.DAYBOOK_SOURCE_TOKEN_FILE || '';
  return { origin: source.origin, tokenFile: path.isAbsolute(tokenFile) ? tokenFile : null, error: path.isAbsolute(tokenFile) ? null : messages.config };
}
export function daybookAutoEnabled(env: NodeJS.ProcessEnv = process.env) {
  if (env.ASH_DAYBOOK_AUTO_REFRESH !== '1') return false;
  try { const config = configuration(env); return !!config.origin && !!config.tokenFile; } catch { return false; }
}
const configurationKey = (config: Configuration) => createHash('sha256').update(`${config.origin}\n${config.tokenFile}`).digest('hex');
const ownerOnly = (owner: string) => { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); };
const initialized = new WeakSet<Client>();
async function sourceDatabase() {
  const client = await db();
  if (!initialized.has(client)) {
    await client.batch([
      `CREATE TABLE IF NOT EXISTS daybook_source_state (owner_id TEXT PRIMARY KEY, source_origin TEXT,
        fetched_at TEXT, generated_at TEXT, last_attempt_at TEXT, last_error TEXT,
        lease_token TEXT, lease_expires_at TEXT, snapshot_payload TEXT)`,
      `CREATE TABLE IF NOT EXISTS daybook_items (owner_id TEXT NOT NULL, source_origin TEXT NOT NULL,
        item_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(owner_id,source_origin,item_id))`,
      `CREATE TABLE IF NOT EXISTS daybook_source_schedule (owner_id TEXT PRIMARY KEY, source_origin TEXT NOT NULL,
        config_key TEXT NOT NULL, next_refresh_at TEXT, failure_count INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0, error_code TEXT, heartbeat_at TEXT)`,
    ], 'write');
    initialized.add(client);
  }
  return client;
}

export function validateDaybookSnapshot(value: unknown, origin: string, now = Date.now()): DaybookSnapshot {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success || parsed.data.source.origin !== origin || Date.parse(parsed.data.generatedAt) > now + 5 * 60_000) throw new SourceFailure('invalid');
  const snapshot = parsed.data;
  const ids = new Map(snapshot.items.map(item => [item.id, item]));
  if (ids.size !== snapshot.items.length || new Set(snapshot.health.accounts.map(account => account.account)).size !== snapshot.health.accounts.length ||
      new Set(snapshot.calendar.events.map(event => `${event.accountId}\0${event.id}`)).size !== snapshot.calendar.events.length) throw new SourceFailure('invalid');
  for (const item of snapshot.items) {
    if ((item.projectId && ids.get(item.projectId)?.kind !== 'project') || (item.contactId && ids.get(item.contactId)?.kind !== 'person') || item.projectId === item.id) throw new SourceFailure('invalid');
  }
  return snapshot;
}

interface Dependencies {
  env?: () => NodeJS.ProcessEnv; fetch?: typeof fetch; now?: () => number;
  readToken?: (filename: string) => Promise<string>; timeoutMs?: number;
}
async function readToken(filename: string) {
  const info = await lstat(filename).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 4096 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) throw new SourceFailure('token');
  const token = (await readFile(filename, 'utf8').catch(() => { throw new SourceFailure('token'); })).trim();
  if (!/^ashd_[A-Za-z0-9_-]{43}$/.test(token)) throw new SourceFailure('token');
  return token;
}
async function responseSnapshot(response: Response) {
  if (response.status === 401 || response.status === 403) throw new SourceFailure('denied');
  if (response.status >= 500 && response.status < 600) {
    // A response proves the host is reachable; never expose its private error body.
    await response.body?.cancel().catch(() => {});
    throw new SourceFailure('upstream');
  }
  if (!response.ok) throw new SourceFailure('unavailable');
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json') || Number(response.headers.get('content-length')) > DAYBOOK_SNAPSHOT_BYTES || !response.body) throw new SourceFailure('invalid');
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const result = await reader.read(); if (result.done) break;
      length += result.value.byteLength;
      if (length > DAYBOOK_SNAPSHOT_BYTES) { await reader.cancel(); throw new SourceFailure('invalid'); }
      chunks.push(result.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) { throw error instanceof SourceFailure ? error : new SourceFailure('invalid'); }
  finally { reader.releaseLock(); }
}

export function createDaybookSource(dependencies: Dependencies = {}) {
  const env = dependencies.env ?? (() => process.env);
  const fetcher = dependencies.fetch ?? fetch;
  const clock = dependencies.now ?? Date.now;
  const tokenReader = dependencies.readToken ?? readToken;
  type SavedRow = Record<string, unknown> | undefined;
  const defaultAutomatic = (): DaybookAutomaticState => ({ enabled: false, active: false, intervalMs: DAYBOOK_AUTO_INTERVAL_MS,
    nextRefreshAt: null, lastHeartbeatAt: null, paused: false });
  const unavailableStatus = (): DaybookSourceStatus => ({ configured: false, sourceOrigin: null, hasSnapshot: false,
    fetchedAt: null, generatedAt: null, lastAttemptAt: null, lastError: messages.local, refreshing: false, stale: true, automatic: defaultAutomatic() });
  function initialDue(config: Configuration, row: SavedRow) {
    if (row?.source_origin !== config.origin) return new Date(clock()).toISOString();
    const previous = row.last_attempt_at || row.fetched_at;
    const instant = previous ? Date.parse(String(previous)) : Number.NaN;
    return new Date(Number.isFinite(instant) ? instant + DAYBOOK_AUTO_INTERVAL_MS : clock()).toISOString();
  }
  function statusFrom(config: Configuration, row: SavedRow, schedule: SavedRow): DaybookSourceStatus {
    const matching = !!row && row.source_origin === config.origin;
    const hasSnapshot = matching && !!row?.has_snapshot;
    const fetchedAt = hasSnapshot && row?.fetched_at ? String(row.fetched_at) : null;
    const generatedAt = hasSnapshot && row?.generated_at ? String(row.generated_at) : null;
    const leaseExpired = !!row?.lease_token && String(row.lease_expires_at) <= new Date(clock()).toISOString();
    const activeSchedule = schedule?.config_key === configurationKey(config) ? schedule : undefined;
    const errorCode = typeof activeSchedule?.error_code === 'string' && Object.hasOwn(messages, activeSchedule.error_code) ? activeSchedule.error_code as keyof typeof messages : null;
    const lastError = config.error || (errorCode ? messages[errorCode] : matching && row?.last_error ? String(row.last_error) : leaseExpired ? messages.interrupted : null);
    const enabled = daybookAutoEnabled(env());
    const lastHeartbeatAt = activeSchedule?.heartbeat_at ? String(activeSchedule.heartbeat_at) : null;
    const heartbeatAge = lastHeartbeatAt ? clock() - Date.parse(lastHeartbeatAt) : Number.POSITIVE_INFINITY;
    const paused = !!activeSchedule?.paused;
    const automatic: DaybookAutomaticState = { enabled, active: enabled && heartbeatAge >= -5_000 && heartbeatAge <= DAYBOOK_AUTO_HEARTBEAT_MS,
      intervalMs: DAYBOOK_AUTO_INTERVAL_MS, nextRefreshAt: !enabled || paused ? null : activeSchedule?.next_refresh_at ? String(activeSchedule.next_refresh_at) : initialDue(config, row),
      lastHeartbeatAt, paused, ...(paused ? { reason: 'Automatic refresh is paused until this device is reconnected. Your saved copy is still available.' } : {}) };
    return { configured: !!config.origin && !!config.tokenFile, sourceOrigin: config.origin, hasSnapshot, fetchedAt, generatedAt,
      lastAttemptAt: (matching || errorCode) && row?.last_attempt_at ? String(row.last_attempt_at) : null, lastError,
      refreshing: !!row?.lease_token && !leaseExpired,
      stale: !hasSnapshot || !fetchedAt || !generatedAt || clock() - Date.parse(fetchedAt) > DAYBOOK_SOURCE_STALE_MS || clock() - Date.parse(generatedAt) > DAYBOOK_SOURCE_STALE_MS || !!lastError,
      automatic };
  }
  async function getDaybookSourceStatus(owner = OWNER_ID): Promise<DaybookSourceStatus> {
    ownerOnly(owner);
    let config: Configuration;
    try { config = configuration(env()); } catch { return unavailableStatus(); }
    const client = await sourceDatabase();
    const row = (await client.execute({ sql: `SELECT source_origin,fetched_at,generated_at,last_attempt_at,last_error,
      lease_token,lease_expires_at,snapshot_payload IS NOT NULL AS has_snapshot FROM daybook_source_state WHERE owner_id=?`, args: [owner] })).rows[0];
    const schedule = (await client.execute({ sql: 'SELECT * FROM daybook_source_schedule WHERE owner_id=?', args: [owner] })).rows[0];
    return statusFrom(config, row, schedule);
  }
  async function ensureSchedule(client: Client, config: Configuration, owner: string) {
    const row = (await client.execute({ sql: 'SELECT source_origin,last_attempt_at,fetched_at FROM daybook_source_state WHERE owner_id=?', args: [owner] })).rows[0];
    await client.execute({ sql: `INSERT INTO daybook_source_schedule(owner_id,source_origin,config_key,next_refresh_at)
      VALUES(?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET source_origin=excluded.source_origin,config_key=excluded.config_key,
      next_refresh_at=excluded.next_refresh_at,failure_count=0,paused=0,error_code=NULL,heartbeat_at=NULL
      WHERE daybook_source_schedule.config_key<>excluded.config_key`, args: [owner, config.origin!, configurationKey(config), initialDue(config, row)] });
  }
  async function getDaybookSource(owner = OWNER_ID): Promise<DaybookSourceState> {
    ownerOnly(owner);
    let config: Configuration;
    try { config = configuration(env()); }
    catch { const { hasSnapshot: _, ...status } = unavailableStatus(); return { ...status, snapshot: null }; }
    const client = await sourceDatabase();
    const row = (await client.execute({ sql: 'SELECT *,snapshot_payload IS NOT NULL AS has_snapshot FROM daybook_source_state WHERE owner_id=?', args: [owner] })).rows[0];
    const schedule = (await client.execute({ sql: 'SELECT * FROM daybook_source_schedule WHERE owner_id=?', args: [owner] })).rows[0];
    const { hasSnapshot: _, ...status } = statusFrom(config, row, schedule);
    const matching = row && row.source_origin === config.origin;
    let snapshot: DaybookSnapshot | null = null;
    let invalid = false;
    if (matching && row.snapshot_payload) {
      try { snapshot = validateDaybookSnapshot(JSON.parse(String(row.snapshot_payload)), config.origin!, clock()); }
      catch { invalid = true; }
    }
    return { ...status, snapshot, fetchedAt: snapshot ? status.fetchedAt : null, generatedAt: snapshot?.generatedAt ?? null,
      lastError: invalid ? messages.invalid : status.lastError, stale: status.stale || invalid };
  }
  async function refreshDaybookSource(owner = OWNER_ID, options: { automatic?: boolean } = {}): Promise<DaybookSourceState> {
    ownerOnly(owner);
    const config = configuration(env());
    if (!config.origin || !config.tokenFile) return getDaybookSource(owner);
    if (options.automatic && !daybookAutoEnabled(env())) return getDaybookSource(owner);
    const client = await sourceDatabase();
    await ensureSchedule(client, config, owner);
    const configKey = configurationKey(config);
    const now = new Date(clock()).toISOString();
    const lease = randomUUID();
    const claim = await client.execute({ sql: `INSERT INTO daybook_source_state(owner_id,source_origin,last_attempt_at,lease_token,lease_expires_at)
      SELECT ?,?,?,?,? WHERE (?=0 OR EXISTS(SELECT 1 FROM daybook_source_schedule WHERE owner_id=? AND config_key=? AND paused=0 AND next_refresh_at<=?))
      ON CONFLICT(owner_id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,
      lease_token=excluded.lease_token,lease_expires_at=excluded.lease_expires_at,last_error=NULL
      WHERE (daybook_source_state.lease_expires_at IS NULL OR daybook_source_state.lease_expires_at<=?)
      AND (?=0 OR EXISTS(SELECT 1 FROM daybook_source_schedule WHERE owner_id=? AND config_key=? AND paused=0 AND next_refresh_at<=?))`,
      args: [owner, config.origin, now, lease, new Date(clock() + LEASE_MS).toISOString(), options.automatic ? 1 : 0, owner, configKey, now,
        now, options.automatic ? 1 : 0, owner, configKey, now] });
    if (!claim.rowsAffected) return getDaybookSource(owner);
    try {
      const token = await tokenReader(config.tokenFile);
      if (!/^ashd_[A-Za-z0-9_-]{43}$/.test(token)) throw new SourceFailure('token');
      const response = await fetcher(`${config.origin}/api/desktop/snapshot`, {
        method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(dependencies.timeoutMs ?? TIMEOUT_MS),
      });
      const snapshot = validateDaybookSnapshot(await responseSnapshot(response), config.origin, clock());
      const prior = (await client.execute({ sql: 'SELECT generated_at,source_origin FROM daybook_source_state WHERE owner_id=?', args: [owner] })).rows[0];
      if (prior?.source_origin === config.origin && prior.generated_at && Date.parse(snapshot.generatedAt) < Date.parse(String(prior.generated_at))) throw new SourceFailure('older');
      const finished = new Date(clock()).toISOString();
      const guard = `EXISTS(SELECT 1 FROM daybook_source_state s JOIN daybook_source_schedule a ON a.owner_id=s.owner_id
        WHERE s.owner_id=? AND s.lease_token=? AND s.lease_expires_at>? AND a.config_key=?)`;
      const writes = await client.batch([
        { sql: `DELETE FROM daybook_items WHERE owner_id=? AND ${guard}`, args: [owner, owner, lease, finished, configKey] },
        { sql: `INSERT INTO daybook_items(owner_id,source_origin,item_id,payload)
          SELECT ?,?,json_extract(value,'$.id'),value FROM json_each(?) WHERE ${guard}`,
          args: [owner, config.origin, JSON.stringify(snapshot.items), owner, lease, finished, configKey] },
        { sql: `UPDATE daybook_source_schedule SET next_refresh_at=?,failure_count=0,paused=0,error_code=NULL
          WHERE owner_id=? AND config_key=? AND ${guard}`,
          args: [new Date(clock() + DAYBOOK_AUTO_INTERVAL_MS).toISOString(), owner, configKey, owner, lease, finished, configKey] },
        { sql: `UPDATE daybook_source_state SET source_origin=?,snapshot_payload=?,generated_at=?,fetched_at=?,last_error=NULL,
          lease_token=NULL,lease_expires_at=NULL WHERE owner_id=? AND ${guard}`,
          args: [config.origin, JSON.stringify(snapshot), snapshot.generatedAt, finished, owner, owner, lease, finished, configKey] },
      ], 'write');
      if (!writes[3].rowsAffected) throw new SourceFailure('storage');
    } catch (error) {
      const code = error instanceof SourceFailure ? error.code : error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' || error.name === 'TypeError') ? 'unavailable' : 'storage';
      const paused = code === 'denied' || code === 'token';
      const schedule = (await client.execute({ sql: 'SELECT failure_count FROM daybook_source_schedule WHERE owner_id=? AND config_key=?', args: [owner, configKey] })).rows[0];
      const failures = Math.min(Number(schedule?.failure_count || 0) + 1, 30);
      const next = paused ? null : new Date(clock() + DAYBOOK_AUTO_INTERVAL_MS * Math.min(2 ** (failures - 1), 4)).toISOString();
      await client.batch([
        { sql: `UPDATE daybook_source_schedule SET next_refresh_at=?,failure_count=?,paused=?,error_code=?
          WHERE owner_id=? AND config_key=? AND EXISTS(SELECT 1 FROM daybook_source_state WHERE owner_id=? AND lease_token=?)`,
          args: [next, failures, paused ? 1 : 0, code, owner, configKey, owner, lease] },
        { sql: `UPDATE daybook_source_state SET last_error=?,lease_token=NULL,lease_expires_at=NULL
          WHERE owner_id=? AND lease_token=?`, args: [messages[code], owner, lease] },
      ], 'write');
    }
    return getDaybookSource(owner);
  }
  async function tickDaybookAutoRefresh(owner = OWNER_ID): Promise<DaybookSourceStatus> {
    ownerOnly(owner);
    if (!daybookAutoEnabled(env())) return getDaybookSourceStatus(owner);
    const config = configuration(env());
    const client = await sourceDatabase();
    if (!(await client.execute({ sql: 'SELECT id FROM owners WHERE id=?', args: [owner] })).rows.length) return getDaybookSourceStatus(owner);
    await ensureSchedule(client, config, owner);
    await client.execute({ sql: 'UPDATE daybook_source_schedule SET heartbeat_at=? WHERE owner_id=? AND config_key=?',
      args: [new Date(clock()).toISOString(), owner, configurationKey(config)] });
    const state = await getDaybookSourceStatus(owner);
    if (!state.automatic.paused && !state.refreshing && state.automatic.nextRefreshAt && Date.parse(state.automatic.nextRefreshAt) <= clock()) {
      await refreshDaybookSource(owner, { automatic: true });
    }
    return getDaybookSourceStatus(owner);
  }
  async function getDaybookProjectContext(projectId: string, owner = OWNER_ID) {
    const state = await getDaybookSource(owner);
    if (!state.snapshot || !state.fetchedAt || !state.generatedAt || !state.sourceOrigin) throw new StoreError('No saved Daybook snapshot is available. Refresh Daybook first.', 503);
    const context = buildProjectContext(state.snapshot.items, projectId, { timezone: state.snapshot.settings.timezone, now: new Date(clock()) });
    if (!context) throw new StoreError('Project not found.', 404);
    context.sourceSnapshot = { origin: state.sourceOrigin, fetchedAt: state.fetchedAt, generatedAt: state.generatedAt, stale: state.stale, refreshFailed: !!state.lastError };
    if (env().ASH_CATALOG_ENABLED === '1') {
      const { attachCatalogContext } = await import('./ash-catalog-context');
      await attachCatalogContext(context, state.sourceOrigin, owner);
    }
    return context;
  }
  return { getDaybookSource, getDaybookSourceStatus, refreshDaybookSource, getDaybookProjectContext, tickDaybookAutoRefresh };
}

const source = createDaybookSource();
export const getDaybookSource = source.getDaybookSource;
export const getDaybookSourceStatus = source.getDaybookSourceStatus;
export const refreshDaybookSource = source.refreshDaybookSource;
export const getDaybookProjectContext = source.getDaybookProjectContext;
export const tickDaybookAutoRefresh = source.tickDaybookAutoRefresh;
export function createDaybookStatusHandler(service: Pick<typeof source, 'getDaybookSourceStatus'> = source) {
  return async (request: Request) => {
    try { return json(await service.getDaybookSourceStatus(await requireOwner(request))); }
    catch (error) { return apiError(error); }
  };
}
export function createDaybookSourceHandlers(service = source) {
  return {
    async GET(request: Request) {
      try { return json(await service.getDaybookSource(await requireOwner(request))); }
      catch (error) { return apiError(error); }
    },
    async POST(request: Request) {
      try {
        const owner = await requireOwner(request); assertSameOrigin(request);
        z.object({}).strict().parse(await readJson(request));
        return json(await service.refreshDaybookSource(owner));
      } catch (error) { return apiError(error); }
    },
  };
}
