import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Transaction } from '@libsql/client';
import { z } from 'zod';
import { AuthError } from './auth';
import { db, defaultSettings, itemSchema, OWNER_ID, settingsSchema, StoreError, withExistingReadTransaction } from './store';
import type { CalendarEvent } from './google';
import type { OrganizerItem } from './types';
import { readSavedDrive, type GoogleDriveSnapshot } from './google-drive';

export const DESKTOP_DEVICE_LIFETIME_MS = 30 * 24 * 60 * 60_000;
export const MAX_DESKTOP_DEVICES = 5;
export const MAX_DAYBOOK_SNAPSHOT_ITEMS = 20_000;
export const MAX_DAYBOOK_SNAPSHOT_BYTES = 24 * 1024 * 1024;
const SCOPE = 'snapshot:read';
const tokenPattern = /^ashd_[A-Za-z0-9_-]{43}$/;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const deviceLabel = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/, 'Use a plain device name.');

export interface DesktopDevice {
  id: string; label: string; scope: 'snapshot:read'; createdAt: string; expiresAt: string; revokedAt: string | null;
}
export interface DaybookSnapshot {
  formatVersion: 1;
  generatedAt: string;
  source: { id: 'daybook'; origin: string };
  items: OrganizerItem[];
  settings: { displayName: string; timezone: string };
  calendar: { events: CalendarEvent[]; staleAccounts: string[] };
  drive?: GoogleDriveSnapshot;
  health: {
    accounts: Array<{
      account: number; gmailEnabled: boolean; calendarEnabled: boolean;
      gmailLastSuccess: string | null; calendarLastSuccess: string | null;
      gmailHasError: boolean; calendarHasError: boolean;
    }>;
    automatic: {
      lastAttemptAt: string | null; lastSuccessAt: string | null;
      lastScheduledCheckAt: string | null; hasError: boolean;
    } | null;
  };
}

function ownerOnly(ownerId: string) {
  if (ownerId !== OWNER_ID) throw new AuthError('Unknown owner.', 403);
}

/** This adds only the desktop authorization table, never Google connection or schedule rows. */
export async function ensureDesktopTables() {
  const client = await db();
  await client.execute(`CREATE TABLE IF NOT EXISTS desktop_devices (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL CHECK(scope='snapshot:read'),
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`);
  return client;
}

function safeDevice(row: Record<string, unknown>): DesktopDevice {
  return { id: String(row.id), label: String(row.label), scope: SCOPE,
    createdAt: String(row.created_at), expiresAt: String(row.expires_at),
    revokedAt: row.revoked_at === null ? null : String(row.revoked_at) };
}

/** Caller must already be an authenticated owner or the trusted server-side provisioning process. */
export async function issueDesktopDevice(ownerId: string, label: string, now = Date.now()) {
  ownerOnly(ownerId);
  const cleanLabel = deviceLabel.parse(label);
  const client = await ensureDesktopTables();
  const owner = await client.execute({ sql: 'SELECT id FROM owners WHERE id=?', args: [ownerId] });
  if (!owner.rows.length) throw new AuthError('Set up the organizer before connecting a device.', 409);
  const token = `ashd_${randomBytes(32).toString('base64url')}`;
  const device: DesktopDevice = { id: randomUUID(), label: cleanLabel, scope: SCOPE,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + DESKTOP_DEVICE_LIFETIME_MS).toISOString(), revokedAt: null };
  // The limit check and insertion are one statement, including for simultaneous requests.
  const result = await client.execute({ sql: `INSERT INTO desktop_devices(id,owner_id,label,token_hash,scope,created_at,expires_at)
    SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM owners WHERE id=?)
    AND (SELECT COUNT(*) FROM desktop_devices WHERE owner_id=? AND revoked_at IS NULL AND expires_at>?)<?`,
    args: [device.id, ownerId, device.label, tokenHash(token), SCOPE, device.createdAt, device.expiresAt,
      ownerId, ownerId, device.createdAt, MAX_DESKTOP_DEVICES] });
  if (!result.rowsAffected) throw new StoreError('Five devices are already connected. Revoke one before connecting another.', 409);
  return { device, token };
}

export async function listDesktopDevices(ownerId: string) {
  ownerOnly(ownerId);
  const result = await (await ensureDesktopTables()).execute({
    sql: 'SELECT id,label,scope,created_at,expires_at,revoked_at FROM desktop_devices WHERE owner_id=? ORDER BY created_at DESC,id', args: [ownerId] });
  return result.rows.map(safeDevice);
}

export async function revokeDesktopDevice(ownerId: string, deviceId: string, now = Date.now()) {
  ownerOnly(ownerId); z.uuid().parse(deviceId);
  const result = await (await ensureDesktopTables()).execute({
    sql: 'UPDATE desktop_devices SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND owner_id=? RETURNING id',
    args: [new Date(now).toISOString(), deviceId, ownerId] });
  if (!result.rows.length) throw new StoreError('Device not found.', 404);
  return { revoked: true };
}

const snapshotTables = ['owners', 'items', 'settings'] as const;
type SnapshotReader = Pick<Transaction, 'execute'>;

/** Bearer credentials authorize this one read endpoint only; browser cookie authentication is unchanged. */
function desktopReaderToken(request: Request) {
  if (request.method !== 'GET' || new URL(request.url).pathname !== '/api/desktop/snapshot') throw new AuthError('This device can only read a Daybook snapshot.', 403);
  const authorization = request.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!tokenPattern.test(token)) throw new AuthError('Connect this device to Daybook again.');
  return token;
}
async function verifyDesktopReader(reader: SnapshotReader, token: string, now: number) {
  const result = await reader.execute({
    sql: `SELECT d.owner_id FROM desktop_devices d JOIN owners o ON o.id=d.owner_id
      WHERE d.token_hash=? AND d.scope=? AND d.owner_id=? AND d.revoked_at IS NULL AND d.expires_at>?`,
    args: [tokenHash(token), SCOPE, OWNER_ID, new Date(now).toISOString()] });
  if (!result.rows.length) throw new AuthError('Connect this device to Daybook again.');
  return OWNER_ID;
}
export async function requireDesktopReader(request: Request, now = Date.now()) {
  const token = desktopReaderToken(request);
  return withExistingReadTransaction(['owners', 'desktop_devices'], tx => verifyDesktopReader(tx, token, now));
}

function sourceOrigin() {
  let url: URL;
  try { url = new URL(process.env.APP_URL || ''); } catch { throw new StoreError('Daybook’s public address is not configured.', 503); }
  const local = process.env.NODE_ENV !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new StoreError('Daybook requires a secure public address.', 503);
  }
  return url.origin;
}

const timestamp = z.iso.datetime({ offset: true });
const snapshotItemSchema = itemSchema.extend({ id: z.uuid(), createdAt: timestamp, updatedAt: timestamp, reviewedAt: timestamp.nullable().optional() }).strip();
const eventSchema = z.object({
  id: z.string().min(1).max(1000), accountId: z.string().min(1).max(200), accountEmail: z.string().max(320),
  title: z.string().max(300), start: z.string().max(50), end: z.string().max(50), allDay: z.boolean(),
  timeZone: z.string().max(100), location: z.string().max(2000), htmlLink: z.string().max(4000),
}).strip();
function safeTimestamp(value: unknown) {
  if (value === null || value === undefined) return null;
  const result = timestamp.safeParse(value);
  if (!result.success) throw new StoreError('Daybook’s saved freshness information is incomplete. The prior snapshot can still be used.', 503);
  return result.data;
}
function parseSaved<T>(payload: unknown, schema: z.ZodType<T>): T {
  try { return schema.parse(JSON.parse(String(payload))); }
  catch { throw new StoreError('Daybook contains a saved record this connection cannot read. The prior snapshot can still be used.', 503); }
}

/** Consistent cached-data read: no provider requests, sync helpers, or organizer mutations. */
export async function readDesktopSnapshot(ownerId: string, now = Date.now()): Promise<DaybookSnapshot> {
  ownerOnly(ownerId);
  return withExistingReadTransaction(snapshotTables, tx => readSnapshotInTransaction(tx, ownerId, now));
}

/** Authorize the scoped bearer and read the data in the same existing read transaction. */
export async function readAuthorizedDesktopSnapshot(request: Request, now = Date.now()): Promise<DaybookSnapshot> {
  const token = desktopReaderToken(request);
  return withExistingReadTransaction([...snapshotTables, 'desktop_devices'], async tx => {
    const owner = await verifyDesktopReader(tx, token, now);
    return readSnapshotInTransaction(tx, owner, now);
  });
}

async function readSnapshotInTransaction(tx: SnapshotReader, ownerId: string, now: number): Promise<DaybookSnapshot> {
  ownerOnly(ownerId);
  const origin = sourceOrigin();
    const owner = await tx.execute({ sql: 'SELECT id FROM owners WHERE id=?', args: [ownerId] });
    if (!owner.rows.length) throw new AuthError('Connect this device to Daybook again.');
    const size = (await tx.execute({ sql: 'SELECT COUNT(*) AS count,COALESCE(SUM(length(CAST(payload AS BLOB))),0) AS bytes FROM items WHERE owner_id=?', args: [ownerId] })).rows[0];
    if (Number(size.count) > MAX_DAYBOOK_SNAPSHOT_ITEMS || Number(size.bytes) > MAX_DAYBOOK_SNAPSHOT_BYTES) {
      throw new StoreError('Daybook’s saved records exceed this connection’s snapshot limit. The prior snapshot can still be used.', 503);
    }
    const rows = await tx.execute({ sql: 'SELECT id,payload FROM items WHERE owner_id=? ORDER BY updated_at DESC,id', args: [ownerId] });
    const items = rows.rows.map(row => {
      const item = parseSaved(row.payload, snapshotItemSchema);
      if (item.id !== row.id) throw new StoreError('Daybook contains an inconsistent saved record. The prior snapshot can still be used.', 503);
      return item;
    });
    const preferences = await tx.execute({ sql: 'SELECT payload FROM settings WHERE owner_id=?', args: [ownerId] });
    const settings = preferences.rows.length ? parseSaved(preferences.rows[0].payload, settingsSchema) : defaultSettings;
    const tables = new Set((await tx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('google_accounts','google_events','google_auto_control')")).rows.map(row => String(row.name)));
    const snapshot: DaybookSnapshot = {
      formatVersion: 1, generatedAt: new Date(now).toISOString(), source: { id: 'daybook', origin }, items,
      settings: { displayName: settings.displayName, timezone: settings.timezone },
      calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null },
    };
    if (tables.has('google_accounts')) {
      const accounts = (await tx.execute({ sql: `SELECT id,calendar_enabled,gmail_enabled,calendar_synced_at,gmail_synced_at,
        CASE WHEN calendar_error IS NULL THEN 0 ELSE 1 END AS calendar_has_error,
        CASE WHEN gmail_error IS NULL THEN 0 ELSE 1 END AS gmail_has_error
        FROM google_accounts WHERE owner_id=? ORDER BY id`, args: [ownerId] })).rows;
      snapshot.health.accounts = accounts.map((account, index) => ({ account: index + 1,
        gmailEnabled: !!account.gmail_enabled, calendarEnabled: !!account.calendar_enabled,
        gmailLastSuccess: safeTimestamp(account.gmail_synced_at), calendarLastSuccess: safeTimestamp(account.calendar_synced_at),
        gmailHasError: !!account.gmail_has_error, calendarHasError: !!account.calendar_has_error }));
      snapshot.calendar.staleAccounts = accounts.filter(account => account.calendar_enabled &&
        (account.calendar_has_error || !account.calendar_synced_at || now - Date.parse(String(account.calendar_synced_at)) > 86_400_000)).map(account => String(account.id));
      if (accounts.some(account => account.calendar_enabled)) {
        if (!tables.has('google_events')) throw new StoreError('Daybook’s saved calendar is unavailable. The prior snapshot can still be used.', 503);
        const eventSize = (await tx.execute({ sql: `SELECT COALESCE(SUM(length(CAST(e.payload AS BLOB))),0) AS bytes FROM google_events e
          JOIN google_accounts a ON a.id=e.account_id WHERE a.owner_id=? AND a.calendar_enabled=1`, args: [ownerId] })).rows[0];
        if (Number(size.bytes) + Number(eventSize.bytes) > MAX_DAYBOOK_SNAPSHOT_BYTES) throw new StoreError('Daybook’s saved calendar exceeds this connection’s snapshot limit. The prior snapshot can still be used.', 503);
        const events = await tx.execute({ sql: `SELECT e.event_id,e.account_id,e.payload FROM google_events e
          JOIN google_accounts a ON a.id=e.account_id WHERE a.owner_id=? AND a.calendar_enabled=1`, args: [ownerId] });
        snapshot.calendar.events = events.rows.map(row => {
          const event = parseSaved(row.payload, eventSchema);
          if (event.id !== row.event_id || event.accountId !== row.account_id) throw new StoreError('Daybook’s saved calendar is inconsistent. The prior snapshot can still be used.', 503);
          return event;
        }).sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
      }
    }
    if (tables.has('google_auto_control')) {
      const automatic = (await tx.execute({ sql: `SELECT last_attempt_at,last_success_at,last_scheduled_check_at,
        CASE WHEN last_error IS NULL THEN 0 ELSE 1 END AS has_error FROM google_auto_control WHERE owner_id=?`, args: [ownerId] })).rows[0];
      if (automatic) snapshot.health.automatic = { lastAttemptAt: safeTimestamp(automatic.last_attempt_at),
        lastSuccessAt: safeTimestamp(automatic.last_success_at), lastScheduledCheckAt: safeTimestamp(automatic.last_scheduled_check_at), hasError: !!automatic.has_error };
    }
    // Older servers omit this extension. It contains only allowlisted metadata,
    // never provider credentials, document contents, or saved passwords.
    snapshot.drive = await readSavedDrive(tx, ownerId, now);
    if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_DAYBOOK_SNAPSHOT_BYTES) throw new StoreError('Daybook’s snapshot is too large for this connection. The prior snapshot can still be used.', 503);
    return snapshot;
}
