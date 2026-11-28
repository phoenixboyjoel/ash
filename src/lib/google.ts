import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { InStatement } from '@libsql/client';
import { z } from 'zod';
import { assertSameOrigin, consumeAuthAttempt, getOwner, requireOwner, signSession, verifySession } from './auth';
import { hasDesktopAccess } from './desktop-access';
import { isDesktopRuntime } from './runtime-mode';
import { db, execute, getSettings, itemSchema, OWNER_ID, StoreError } from './store';
import { validDate } from './briefing';
import type { OrganizerItem } from './types';
import { ensureEmailTables } from './email-triage';
import { senderAddress, type EmailSource } from './email-priority';
import { DRIVE_METADATA_SCOPE, fetchDriveMetadata, readSavedDrive, type GoogleDriveFile } from './google-drive';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const OAUTH_COOKIE = 'organizer_google_oauth';
export const STUDIO_GOOGLE_EMAIL = 'joel@phoenixfeather.games';
export const STUDIO_GOOGLE_RESULT_COOKIE = 'studio_google_result';
type GoogleOAuthFlow = 'owner' | 'studio-connect';
type OAuthBinding = { verifier: string; epoch: number; expectedEmail?: string; flow?: GoogleOAuthFlow; expectedSubject?: string | null };
type OAuthCookieBinding = { browserNonce: string; sessionHash: string; flow?: GoogleOAuthFlow; stateHash?: string; expiresAt?: number; sessionVersion?: number };
export const GOOGLE_SCOPES = {
  calendar: 'https://www.googleapis.com/auth/calendar.events.readonly',
  gmail: 'https://www.googleapis.com/auth/gmail.readonly',
  drive: DRIVE_METADATA_SCOPE,
} as const;
export type GoogleCapability = keyof typeof GOOGLE_SCOPES;
export interface CalendarEvent {
  id: string; accountId: string; accountEmail: string; title: string;
  start: string; end: string; allDay: boolean; timeZone: string; location: string; htmlLink: string;
}
export interface SafeGoogleAccount {
  id: string; email: string; calendarEnabled: boolean; gmailEnabled: boolean;
  lastSyncedAt: string | null; error: string | null;
  calendarLastSyncedAt: string | null; gmailLastSyncedAt: string | null;
  driveEnabled: boolean; driveLastSyncedAt: string | null; driveError: string | null;
}
type Credentials = { accessToken: string; refreshToken: string; expiresAt: number; scopes: string[] };
type Account = { id: string; owner_id: string; subject: string; email: string; credentials: string;
  calendar_enabled: number; gmail_enabled: number; calendar_synced_at: string | null; gmail_synced_at: string | null;
  calendar_error: string | null; gmail_error: string | null;
  drive_enabled: number; drive_synced_at: string | null; drive_error: string | null };
type Fetcher = typeof fetch;
const AUTO_INTERVAL_MS = 15 * 60_000;
const AUTO_LEASE_MS = 4 * 60_000;
const AUTO_BATCH_SIZE = 2;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const clean = (value: string | undefined, max: number) => (value || '').replace(/\0/g, '').slice(0, max);
function ownerOnly(ownerId: string) { if (ownerId !== OWNER_ID) throw new StoreError('Unknown owner.', 403); }

export function integrationKey(): Buffer {
  const value = process.env.INTEGRATION_ENCRYPTION_KEY || '';
  const key = Buffer.from(value, 'base64');
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value) || key.length !== 32 || key.toString('base64') !== value) throw new StoreError('Configure INTEGRATION_ENCRYPTION_KEY with 32 random bytes encoded as base64.', 503);
  return key;
}

/** AAD binds encrypted material to its account or one-time OAuth state. */
export function encryptGoogleSecret(value: unknown, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', integrationKey(), iv);
  cipher.setAAD(Buffer.from(context));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}
export function decryptGoogleSecret<T>(value: string, context: string): T {
  try {
    const [version, iv, tag, ciphertext, extra] = value.split('.');
    if (version !== 'v1' || !iv || !tag || !ciphertext || extra) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', integrationKey(), Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(context)); decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8')) as T;
  } catch { throw new StoreError('The saved Google connection cannot be opened. Check the integration encryption key or reconnect.', 503); }
}

function appOrigin(): string {
  let url: URL;
  try { url = new URL(process.env.APP_URL || ''); } catch { throw new StoreError('Configure APP_URL before connecting Google.', 503); }
  const local = (process.env.NODE_ENV !== 'production' || isDesktopRuntime()) && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new StoreError('Google requires an HTTPS APP_URL origin (HTTP loopback is allowed for local development and the verified desktop app).', 503);
  return url.origin;
}
function configuration() {
  integrationKey();
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) throw new StoreError('Google is not configured. Add the OAuth client ID and secret on the server.', 503);
  return { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, origin: appOrigin(), redirectUri: `${appOrigin()}/api/google/callback` };
}
export function googleConfiguration() {
  const requirements = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'INTEGRATION_ENCRYPTION_KEY', 'APP_URL'].filter(key => !process.env[key]);
  try { configuration(); return { configured: true, requirements: [] as string[] }; }
  catch { return { configured: false, requirements: requirements.length ? requirements : ['Check Google OAuth configuration and encryption key format.'] }; }
}

export async function ensureGoogleTables() {
  await (await db()).batch([
    `CREATE TABLE IF NOT EXISTS google_accounts (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, subject TEXT NOT NULL, email TEXT NOT NULL,
      credentials TEXT NOT NULL, calendar_enabled INTEGER NOT NULL DEFAULT 0, gmail_enabled INTEGER NOT NULL DEFAULT 0,
      calendar_synced_at TEXT, gmail_synced_at TEXT, calendar_error TEXT, gmail_error TEXT,
      UNIQUE(owner_id, subject))`,
    `CREATE TABLE IF NOT EXISTS google_oauth_states (
      state_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_version INTEGER NOT NULL,
      session_hash TEXT NOT NULL, session_expires INTEGER NOT NULL, nonce_hash TEXT NOT NULL,
      verifier TEXT NOT NULL, capability TEXT NOT NULL, expected_account_id TEXT, expires_at INTEGER NOT NULL)`,
    'CREATE TABLE IF NOT EXISTS google_events (account_id TEXT NOT NULL, event_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(account_id,event_id))',
    `CREATE TABLE IF NOT EXISTS google_drive_accounts (account_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT, last_success_at TEXT, error TEXT, coverage TEXT NOT NULL DEFAULT 'not_synced', file_count INTEGER NOT NULL DEFAULT 0)`,
    'CREATE TABLE IF NOT EXISTS google_drive_files (account_id TEXT NOT NULL, file_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(account_id,file_id))',
    'CREATE TABLE IF NOT EXISTS google_gmail_imports (import_key TEXT PRIMARY KEY, item_id TEXT NOT NULL, imported_at TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS google_gmail_scan (account_id TEXT PRIMARY KEY, page_token TEXT NOT NULL DEFAULT \'\', last_scan_at TEXT NOT NULL, cycle_completed_at TEXT)',
    'CREATE TABLE IF NOT EXISTS google_sync_locks (account_id TEXT PRIMARY KEY, lease_token TEXT NOT NULL, expires_at INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS google_connection_control (owner_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0)',
    `CREATE TABLE IF NOT EXISTS google_auto_control (owner_id TEXT PRIMARY KEY, lease_token TEXT, lease_expires_at INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT, last_success_at TEXT, last_error TEXT, last_scheduled_check_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS google_auto_accounts (account_id TEXT PRIMARY KEY, next_due_at INTEGER NOT NULL DEFAULT 0,
      last_attempt_at INTEGER NOT NULL DEFAULT 0, failure_count INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS google_auto_runs (id TEXT PRIMARY KEY, trigger_source TEXT NOT NULL, started_at TEXT NOT NULL,
      finished_at TEXT, outcome TEXT NOT NULL, attempted_accounts INTEGER NOT NULL DEFAULT 0, synced_accounts INTEGER NOT NULL DEFAULT 0,
      failed_accounts INTEGER NOT NULL DEFAULT 0, imported_notes INTEGER NOT NULL DEFAULT 0)`,
    { sql: 'INSERT OR IGNORE INTO google_connection_control(owner_id,epoch) VALUES(?,0)', args: [OWNER_ID] },
    { sql: 'INSERT OR IGNORE INTO google_auto_control(owner_id) VALUES(?)', args: [OWNER_ID] },
  ], 'write');
  await ensureEmailTables();
}

async function accounts(ownerId = OWNER_ID): Promise<Account[]> {
  ownerOnly(ownerId); await ensureGoogleTables();
  const rows = await execute(`SELECT a.*,COALESCE(d.enabled,0) AS drive_enabled,d.last_success_at AS drive_synced_at,d.error AS drive_error
    FROM google_accounts a LEFT JOIN google_drive_accounts d ON d.account_id=a.id WHERE a.owner_id = ? ORDER BY a.email`, [ownerId]);
  return rows.rows as unknown as Account[];
}
function safeAccount(account: Account): SafeGoogleAccount {
  const times = [account.calendar_enabled ? account.calendar_synced_at : undefined, account.gmail_enabled ? account.gmail_synced_at : undefined,
    account.drive_enabled ? account.drive_synced_at : undefined].filter(value => value !== undefined);
  return { id: account.id, email: account.email, calendarEnabled: !!account.calendar_enabled, gmailEnabled: !!account.gmail_enabled,
    lastSyncedAt: times.length && times.every(Boolean) ? (times as string[]).sort()[0] : null,
    error: [account.calendar_error, account.gmail_error, account.drive_enabled ? account.drive_error : null].filter(Boolean).join(' ') || null,
    calendarLastSyncedAt: account.calendar_synced_at, gmailLastSyncedAt: account.gmail_synced_at,
    driveEnabled: !!account.drive_enabled, driveLastSyncedAt: account.drive_synced_at || null, driveError: account.drive_error || null };
}
export async function readGoogleDrive(ownerId = OWNER_ID, now = Date.now()) {
  ownerOnly(ownerId); await ensureGoogleTables();
  const tx = await (await db()).transaction('read');
  try { const snapshot = await readSavedDrive(tx, ownerId, now); await tx.rollback(); return snapshot; }
  catch (error) { await tx.rollback().catch(() => {}); throw error; }
  finally { tx.close(); }
}
export async function getGoogleStatus(ownerId = OWNER_ID) {
  const connected = await accounts(ownerId);
  const scans = await execute('SELECT account_id,page_token,last_scan_at,cycle_completed_at FROM google_gmail_scan');
  return { ...googleConfiguration(), accounts: connected.map(safeAccount), autoSync: await getGoogleAutoSyncStatus(ownerId),
    emailScan: connected.filter(a=>a.gmail_enabled).map(a=>{const row=scans.rows.find(r=>r.account_id===a.id);return {accountId:a.id,continuing:!!row?.page_token,lastCheckedAt:row?.last_scan_at||null,lastCycleCompletedAt:row?.cycle_completed_at||null};}) };
}
export async function readGoogleEvents(ownerId = OWNER_ID, now = Date.now()): Promise<{ events: CalendarEvent[]; staleAccounts: string[] }> {
  const connected = await accounts(ownerId);
  const result = await execute('SELECT e.payload FROM google_events e JOIN google_accounts a ON e.account_id = a.id WHERE a.owner_id = ? AND a.calendar_enabled = 1', [ownerId]);
  const events = result.rows.map(row => JSON.parse(String(row.payload)) as CalendarEvent).sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
  return { events, staleAccounts: connected.filter(a => a.calendar_enabled && (a.calendar_error || !a.calendar_synced_at || now - Date.parse(a.calendar_synced_at) > 86400000)).map(a => a.id) };
}

function cookieValue(request: Request, name: string): string {
  return request.headers.get('cookie')?.split(';').map(p => p.trim()).find(p => p.startsWith(`${name}=`))?.slice(name.length + 1) || '';
}
export function googleOAuthCookie(value: string, clear = false) {
  return `${OAUTH_COOKIE}=${value}; Path=/api/google/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=${clear ? 0 : 600}`;
}
export async function startGoogleOAuth(request: Request, capability: GoogleCapability, accountId?: string, now = Date.now(), expectedEmail?: string) {
  const ownerId = await requireOwner(request);
  const config = configuration();
  const connected = await accounts(ownerId);
  const existing = accountId ? connected.find(a => a.id === accountId) : undefined;
  const expected = expectedEmail === undefined ? undefined : z.email().max(320).parse(expectedEmail).toLowerCase();
  if (accountId && !existing) throw new StoreError('Google account not found.', 404);
  if (existing && expected && existing.email.toLowerCase() !== expected) throw new StoreError('Choose the intended Google account before connecting.', 400);
  if (!accountId && connected.length >= 10) throw new StoreError('This personal organizer supports up to ten Google accounts.');
  const desktopAccess = hasDesktopAccess(request);
  let sessionToken = cookieValue(request, 'organizer_session');
  if (desktopAccess) {
    const owner = await getOwner();
    if (!owner) throw new StoreError('The existing workspace owner could not be found. Reopen Ash before connecting Google.', 401);
    // Native access has no browser login cookie. This temporary signed value is
    // used only for the existing nonce/hash/version binding, never issued to a browser.
    sessionToken = signSession(ownerId, Number(owner.session_version), now);
  }
  const session = verifySession(sessionToken, now);
  if (!session) throw new StoreError('Sign in again before connecting Google.', 401);
  // The token was verified above; use its signed expiry only to bound this OAuth transaction.
  const signedExpiry = Number(JSON.parse(Buffer.from(sessionToken.split('.')[0], 'base64url').toString()).exp) * 1000;
  const sessionExpires = desktopAccess ? Math.min(signedExpiry, now + 600000) : signedExpiry;
  const state = randomBytes(32).toString('base64url');
  const browserNonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const sessionHash = hash(sessionToken);
  const control = await execute('SELECT epoch FROM google_connection_control WHERE owner_id = ?', [ownerId]);
  const epoch = Number(control.rows[0].epoch);
  await execute('DELETE FROM google_oauth_states WHERE expires_at <= ?', [now]);
  await execute(`INSERT INTO google_oauth_states VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [hash(state), ownerId, session.v, sessionHash, sessionExpires, hash(browserNonce), encryptGoogleSecret({ verifier, epoch, expectedEmail: expected, flow: 'owner' }, `oauth:${hash(state)}`), capability, accountId || null, now + 600000]);
  const url = new URL(AUTH_URL);
  Object.entries({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
    scope: `openid email ${GOOGLE_SCOPES[capability]}`, access_type: 'offline', include_granted_scopes: 'true',
    prompt: 'consent select_account', state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    ...(existing || expected ? { login_hint: existing?.email || expected! } : {}),
  }).forEach(([key, value]) => url.searchParams.set(key, value));
  return { url: url.href, cookie: googleOAuthCookie(encryptGoogleSecret({ browserNonce, sessionHash, flow: 'owner', stateHash: hash(state), expiresAt: now + 600000, sessionVersion: session.v }, 'oauth-cookie')) };
}

/** Public only for this fixed operation. Google proves the pinned studio identity;
 * this transaction never grants an organizer login or an API access token. */
export async function startStudioGoogleOAuth(request: Request, now = Date.now()) {
  assertSameOrigin(request);
  const config = configuration();
  if (!config.origin.startsWith('https://')) throw new StoreError('Studio Google sign-in requires HTTPS.', 503);
  const owner = await getOwner();
  if (!owner) throw new StoreError('The existing studio workspace is not ready for Google sign-in.', 503);
  // Validate the server session secret without exposing a usable session token.
  const sessionVersion = Number(owner.session_version);
  const sessionHash = hash(signSession(OWNER_ID, sessionVersion, now));
  await consumeAuthAttempt('studio-google-connect', now);
  const connected = await accounts();
  const matches = connected.filter(account => account.email.toLowerCase() === STUDIO_GOOGLE_EMAIL);
  if (matches.length > 1) throw new StoreError('The studio Google connection needs review before reconnecting.', 409);
  const existing = matches[0];
  if (!existing && connected.length >= 10) throw new StoreError('The studio cannot add another Google account right now.', 409);
  const state = randomBytes(32).toString('base64url');
  const stateHash = hash(state);
  const browserNonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const expiresAt = now + 600_000;
  const control = await execute('SELECT epoch FROM google_connection_control WHERE owner_id=?', [OWNER_ID]);
  const epoch = Number(control.rows[0].epoch);
  await execute('DELETE FROM google_oauth_states WHERE expires_at<=?', [now]);
  const binding: OAuthBinding = { verifier, epoch, expectedEmail: STUDIO_GOOGLE_EMAIL, flow: 'studio-connect', expectedSubject: existing?.subject ?? null };
  // The count and insertion are one statement, including concurrent requests.
  const saved = await execute(`INSERT INTO google_oauth_states
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM google_oauth_states WHERE expires_at>?)<30 RETURNING state_hash`,
    [stateHash, OWNER_ID, sessionVersion, sessionHash, expiresAt, hash(browserNonce), encryptGoogleSecret(binding, `oauth:${stateHash}`), 'drive', existing?.id ?? null, expiresAt, now]);
  if (!saved.rows.length) throw new StoreError('Too many Google connections are in progress. Try again shortly.', 429);
  const url = new URL(AUTH_URL);
  Object.entries({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
    scope: `openid email ${GOOGLE_SCOPES.drive}`, access_type: 'offline', include_granted_scopes: 'true',
    prompt: 'consent select_account', login_hint: STUDIO_GOOGLE_EMAIL, state,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).forEach(([key, value]) => url.searchParams.set(key, value));
  const bindingCookie: OAuthCookieBinding = { browserNonce, sessionHash, flow: 'studio-connect', stateHash, expiresAt, sessionVersion };
  return { url: url.href, cookie: googleOAuthCookie(encryptGoogleSecret(bindingCookie, 'oauth-cookie')) };
}

/** Only an authenticated, unexpired browser/state binding may select this return page. */
export function googleOAuthCallbackIntent(request: Request, now = Date.now()): { flow: GoogleOAuthFlow; sessionVersion: number } | null {
  try {
    const state = new URL(request.url).searchParams.get('state') || '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
    const cookie = decryptGoogleSecret<OAuthCookieBinding>(cookieValue(request, OAUTH_COOKIE), 'oauth-cookie');
    if (!['owner', 'studio-connect'].includes(cookie.flow || '') || cookie.stateHash !== hash(state) || !Number.isInteger(cookie.expiresAt) || cookie.expiresAt! <= now || cookie.expiresAt! > now + 600_000 || !Number.isInteger(cookie.sessionVersion)) return null;
    return { flow: cookie.flow!, sessionVersion: cookie.sessionVersion! };
  } catch { return null; }
}
export function studioGoogleCallbackIntent(request: Request, now = Date.now()) {
  const intent = googleOAuthCallbackIntent(request, now);
  return intent?.flow === 'studio-connect' ? { sessionVersion: intent.sessionVersion } : null;
}

export async function readStudioGoogleResult(value: string | undefined, now = Date.now()): Promise<'connected' | 'error' | null> {
  if (!value || value.length > 4096) return null;
  try {
    const result = decryptGoogleSecret<{ flow: string; result: string; expiresAt: number; sessionVersion: number }>(value, 'studio-google-result');
    if (result.flow !== 'studio-connect' || !['connected', 'error'].includes(result.result) || !Number.isInteger(result.expiresAt) || result.expiresAt <= now || result.expiresAt > now + 300_000 || !Number.isInteger(result.sessionVersion)) return null;
    const owner = await getOwner();
    if (!owner || Number(owner.session_version) !== result.sessionVersion) return null;
    return result.result as 'connected' | 'error';
  } catch { return null; }
}

export function studioGoogleCallbackRedirect(result: 'connected' | 'error', sessionVersion: number, now = Date.now()) {
  const receipt = encryptGoogleSecret({ flow: 'studio-connect', result, sessionVersion, expiresAt: now + 300_000 }, 'studio-google-result');
  const headers = new Headers({ Location: new URL('/studio-connect', appOrigin()).href, 'Cache-Control': 'no-store, private', 'Referrer-Policy': 'no-referrer' });
  headers.append('Set-Cookie', googleOAuthCookie('', true));
  headers.append('Set-Cookie', `${STUDIO_GOOGLE_RESULT_COOKIE}=${receipt}; Path=/studio-connect; HttpOnly; Secure; SameSite=Lax; Max-Age=300`);
  return new Response(null, { status: 303, headers });
}

/** Missing/expired OAuth evidence can offer a public retry, never a success claim. */
export function studioGoogleRetryRedirect() {
  const headers = new Headers({ Location: new URL('/studio-connect?retry=1', appOrigin()).href, 'Cache-Control': 'no-store, private', 'Referrer-Policy': 'no-referrer' });
  headers.append('Set-Cookie', googleOAuthCookie('', true));
  headers.append('Set-Cookie', `${STUDIO_GOOGLE_RESULT_COOKIE}=; Path=/studio-connect; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  return new Response(null, { status: 303, headers });
}

export async function consumeGoogleOAuthState(request: Request, state: string, now = Date.now()) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new StoreError('This Google connection request is invalid or expired. Start again.', 400);
  const cookie = decryptGoogleSecret<OAuthCookieBinding>(cookieValue(request, OAUTH_COOKIE), 'oauth-cookie');
  if (typeof cookie.browserNonce !== 'string' || typeof cookie.sessionHash !== 'string') throw new StoreError('Invalid Google connection request.', 400);
  await ensureGoogleTables();
  const owner = await getOwner();
  if (!owner) throw new StoreError('Sign in before connecting Google.', 401);
  const result = await execute(`DELETE FROM google_oauth_states WHERE state_hash = ? AND nonce_hash = ? AND session_hash = ?
    AND owner_id = ? AND session_version = ? AND session_expires > ? AND expires_at > ? RETURNING *`,
    [hash(state), hash(cookie.browserNonce), cookie.sessionHash, OWNER_ID, Number(owner.session_version), now, now]);
  const row = result.rows[0];
  if (!row) throw new StoreError('This Google connection request is invalid, already used, or expired. Start again.', 400);
  const saved = decryptGoogleSecret<OAuthBinding>(String(row.verifier), `oauth:${hash(state)}`);
  const flow = saved.flow ?? 'owner';
  if (cookie.flow && (cookie.flow !== flow || cookie.stateHash !== hash(state) || cookie.expiresAt !== Number(row.expires_at) || cookie.sessionVersion !== Number(row.session_version))) throw new StoreError('Invalid Google connection request.', 400);
  if (flow === 'studio-connect' && (row.capability !== 'drive' || saved.expectedEmail !== STUDIO_GOOGLE_EMAIL || cookie.flow !== flow || cookie.stateHash !== hash(state) || cookie.expiresAt !== Number(row.expires_at) || cookie.sessionVersion !== Number(row.session_version) || (saved.expectedSubject !== null && typeof saved.expectedSubject !== 'string'))) throw new StoreError('Invalid studio Google connection request.', 400);
  if (flow !== 'studio-connect' && cookie.flow === 'studio-connect') throw new StoreError('Invalid Google connection request.', 400);
  return { ownerId: String(row.owner_id), capability: row.capability as GoogleCapability, expectedAccountId: row.expected_account_id ? String(row.expected_account_id) : null,
    verifier: saved.verifier, epoch: saved.epoch, sessionVersion: Number(row.session_version), expectedEmail: saved.expectedEmail, flow, expectedSubject: saved.expectedSubject };
}

class GoogleFailure extends Error {
  constructor(public reason: 'reconnect' | 'permission' | 'quota' | 'unavailable' | 'invalid', message?: string, public status?: number) {
    super(message || ({ reconnect: 'Google authorization expired or was revoked. Reconnect this account.', permission: 'Google access is unavailable. Check the granted permission and enabled API, then reconnect.', quota: 'Google is limiting requests. Try refreshing later.', unavailable: 'Google could not be reached. The last successful snapshot is retained.', invalid: 'Google returned incomplete data. The last successful snapshot is retained.' }[reason]));
  }
}
async function googleJSON(url: string, init: RequestInit, fetcher: Fetcher, signal?: AbortSignal): Promise<unknown> {
  try {
    const response = await fetcher(url, { ...init, redirect: 'error', cache: 'no-store', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000) });
    const body = await response.text();
    if (response.status === 204 && body.length === 0) throw new GoogleFailure('invalid', undefined, 204);
    if (body.length > 8_000_000) throw new GoogleFailure('invalid');
    let payload: unknown;
    try { payload = JSON.parse(body); } catch { throw new GoogleFailure('invalid'); }
    if (!response.ok) {
      const code = typeof payload === 'object' && payload ? (payload as { error?: unknown }).error : undefined;
      if (response.status === 401 || code === 'invalid_grant') throw new GoogleFailure('reconnect');
      if (response.status === 403) throw new GoogleFailure('permission');
      if (response.status === 429) throw new GoogleFailure('quota');
      throw new GoogleFailure('unavailable', undefined, response.status);
    }
    return payload;
  } catch (error) { if (error instanceof GoogleFailure) throw error; throw new GoogleFailure('unavailable'); }
}
const tokenSchema = z.object({ access_token: z.string().min(1).max(10000), refresh_token: z.string().min(1).max(10000).optional(), expires_in: z.number().positive().max(864000), scope: z.string().optional(), token_type: z.string().optional() });
async function exchangeToken(body: Record<string, string>, fetcher: Fetcher, signal?: AbortSignal) {
  const config = configuration();
  const raw = await googleJSON(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...body }) }, fetcher, signal);
  const result = tokenSchema.safeParse(raw);
  if (!result.success) throw new GoogleFailure('invalid');
  return result.data;
}

export async function completeGoogleOAuth(request: Request, fetcher: Fetcher = fetch, now = Date.now()) {
  const url = new URL(request.url);
  const config = configuration();
  const pending = await consumeGoogleOAuthState(request, url.searchParams.get('state') || '', now);
  if (url.searchParams.has('error')) throw new StoreError('Google connection was not completed. Start again when ready.', 400);
  const code = url.searchParams.get('code');
  if (!code || code.length > 4096) throw new StoreError('Google did not provide an authorization code.', 400);
  try {
    const token = await exchangeToken({ code, code_verifier: pending.verifier, redirect_uri: config.redirectUri, grant_type: 'authorization_code' }, fetcher);
    const identity = z.object({ sub: z.string().min(1).max(255), email: z.email(), email_verified: z.literal(true) }).safeParse(await googleJSON(USERINFO_URL, { headers: { Authorization: `Bearer ${token.access_token}` } }, fetcher));
    if (!identity.success) throw new GoogleFailure('invalid');
    if (pending.expectedEmail && identity.data.email.toLowerCase() !== pending.expectedEmail) throw new StoreError('A different Google email address was chosen. Start again with the intended studio account.', 400);
    const connected = await accounts(pending.ownerId);
    const prior = connected.find(a => a.subject === identity.data.sub);
    if (pending.expectedAccountId && prior?.id !== pending.expectedAccountId) throw new StoreError('A different Google account was chosen. Start again with the intended account.', 400);
    if (pending.flow === 'studio-connect') {
      if ((pending.expectedSubject && identity.data.sub !== pending.expectedSubject) || (!pending.expectedAccountId && prior)) throw new StoreError('The studio Google identity changed during sign-in. Start again.', 409);
      const studioAccounts = connected.filter(account => account.email.toLowerCase() === STUDIO_GOOGLE_EMAIL);
      if (studioAccounts.length !== (pending.expectedAccountId ? 1 : 0) || (pending.expectedAccountId && studioAccounts[0]?.id !== pending.expectedAccountId)) throw new StoreError('The studio Google connection changed during sign-in. Start again.', 409);
      if (!token.scope) throw new StoreError('Google did not confirm the requested studio permission.', 400);
    }
    const scopes = token.scope?.split(/\s+/).filter(Boolean) || ['openid', 'email', GOOGLE_SCOPES[pending.capability]];
    if (!scopes.includes(GOOGLE_SCOPES[pending.capability])) throw new StoreError('The selected Google permission was not granted. Start again to enable it.', 400);
    if (pending.flow === 'studio-connect') {
      // Existing granted capabilities may be returned by incremental consent;
      // never enable a new one here or silently discard an existing connection.
      const allowed = new Set(['openid', 'email', 'profile', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', GOOGLE_SCOPES.drive,
        ...(prior?.calendar_enabled ? [GOOGLE_SCOPES.calendar] : []), ...(prior?.gmail_enabled ? [GOOGLE_SCOPES.gmail] : [])]);
      if (scopes.some(scope => !allowed.has(scope)) || (prior?.calendar_enabled && !scopes.includes(GOOGLE_SCOPES.calendar)) || (prior?.gmail_enabled && !scopes.includes(GOOGLE_SCOPES.gmail))) throw new StoreError('Google returned permissions that would change another studio connection. Existing connections were kept.', 400);
    }
    const id = prior?.id || randomUUID();
    const previous = prior && !token.refresh_token ? decryptGoogleSecret<Credentials>(prior.credentials, `account:${pending.ownerId}:${id}`) : null;
    const refreshToken = token.refresh_token || previous?.refreshToken;
    if (!refreshToken) throw new StoreError('Google did not grant offline access. Reconnect and approve the requested consent.', 400);
    const credentials: Credentials = { accessToken: token.access_token, refreshToken, expiresAt: now + token.expires_in * 1000, scopes };
    const calendar = scopes.includes(GOOGLE_SCOPES.calendar) && (pending.capability === 'calendar' || !!prior?.calendar_enabled);
    const gmail = scopes.includes(GOOGLE_SCOPES.gmail) && (pending.capability === 'gmail' || !!prior?.gmail_enabled);
    const drive = scopes.includes(GOOGLE_SCOPES.drive) && (pending.capability === 'drive' || !!prior?.drive_enabled);
    const transaction = await (await db()).transaction('write');
    try {
      const owner = await transaction.execute({ sql: 'SELECT session_version FROM owners WHERE id = ?', args: [pending.ownerId] });
      if (Number(owner.rows[0]?.session_version) !== pending.sessionVersion) throw new StoreError('The organizer session ended. Sign in and connect again.', 401);
      const control = await transaction.execute({ sql: 'SELECT epoch FROM google_connection_control WHERE owner_id = ?', args: [pending.ownerId] });
      if (Number(control.rows[0]?.epoch) !== pending.epoch) throw new StoreError('Google connections changed during sign-in. Start again.', 409);
      if (pending.flow === 'studio-connect') {
        const matches = await transaction.execute({ sql: 'SELECT id,subject,email FROM google_accounts WHERE owner_id=? AND (lower(email)=? OR subject=?)', args: [pending.ownerId, STUDIO_GOOGLE_EMAIL, identity.data.sub] });
        const pinned = matches.rows[0];
        if (matches.rows.length !== (pending.expectedAccountId ? 1 : 0) || (pending.expectedAccountId && (pinned?.id !== pending.expectedAccountId || pinned?.subject !== pending.expectedSubject || String(pinned?.email).toLowerCase() !== STUDIO_GOOGLE_EMAIL))) throw new StoreError('The studio Google identity changed during sign-in. Start again.', 409);
      }
      // Prevent a disconnect or another OAuth flow racing this one from restoring stale tokens.
      const saved = await transaction.execute({ sql: `INSERT INTO google_accounts(id,owner_id,subject,email,credentials,calendar_enabled,gmail_enabled) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(owner_id,subject) DO UPDATE SET email=excluded.email, credentials=excluded.credentials,
        calendar_enabled=excluded.calendar_enabled, gmail_enabled=excluded.gmail_enabled,
        calendar_error=CASE WHEN ? THEN google_accounts.calendar_error ELSE NULL END,
        gmail_error=CASE WHEN ? THEN google_accounts.gmail_error ELSE NULL END WHERE google_accounts.credentials = ? RETURNING id`,
        args: [id, pending.ownerId, identity.data.sub, identity.data.email, encryptGoogleSecret(credentials, `account:${pending.ownerId}:${id}`), Number(calendar), Number(gmail), Number(pending.flow === 'studio-connect'), Number(pending.flow === 'studio-connect'), prior?.credentials || ''] });
      if (!saved.rows.length) throw new StoreError('The Google connection changed during sign-in. Try connecting again.', 409);
      if (pending.capability === 'drive' || prior?.drive_enabled) {
        await transaction.execute({ sql: `INSERT INTO google_drive_accounts(account_id,enabled) VALUES(?,?)
          ON CONFLICT(account_id) DO UPDATE SET enabled=excluded.enabled,error=NULL`, args: [id, Number(drive)] });
      }
      await transaction.execute({ sql: `INSERT INTO google_auto_accounts(account_id,next_due_at,last_attempt_at,failure_count) VALUES(?,0,0,0)
        ON CONFLICT(account_id) ${pending.flow === 'studio-connect' ? 'DO NOTHING' : 'DO UPDATE SET next_due_at=0,last_attempt_at=0,failure_count=0'}`, args: [id] });
      await transaction.commit();
    } catch (error) { await transaction.rollback(); throw error; }
    finally { transaction.close(); }
    return { accountId: id, flow: pending.flow, sessionVersion: pending.sessionVersion };
  } catch (error) { if (error instanceof GoogleFailure) throw new StoreError(error.message, 502); throw error; }
}

export function googleCallbackRedirect(result: 'connected' | 'error') {
  const url = new URL('/', appOrigin()); url.searchParams.set('google', result);
  return new Response(null, { status: 303, headers: { Location: url.href, 'Set-Cookie': googleOAuthCookie('', true), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

export async function disconnectGoogle(accountId: string, ownerId = OWNER_ID) {
  ownerOnly(ownerId); await ensureGoogleTables();
  const transaction = await (await db()).transaction('write');
  try {
    const result = await transaction.execute({ sql: 'DELETE FROM google_accounts WHERE id = ? AND owner_id = ? RETURNING id', args: [accountId, ownerId] });
    if (!result.rows.length) throw new StoreError('Google account not found.', 404);
    await transaction.execute({ sql: 'DELETE FROM google_events WHERE account_id = ?', args: [accountId] });
    await transaction.execute({ sql: 'DELETE FROM google_drive_files WHERE account_id = ?', args: [accountId] });
    await transaction.execute({ sql: 'DELETE FROM google_drive_accounts WHERE account_id = ?', args: [accountId] });
    await transaction.execute({ sql: 'DELETE FROM google_sync_locks WHERE account_id = ?', args: [accountId] });
    await transaction.execute({ sql: 'DELETE FROM google_auto_accounts WHERE account_id = ?', args: [accountId] });
    await transaction.execute({sql:'DELETE FROM google_gmail_scan WHERE account_id=?',args:[accountId]});
    // In-flight requests for this account cannot restore it. New connect flows remain explicit.
    await transaction.execute({ sql: 'DELETE FROM google_oauth_states WHERE owner_id = ?', args: [ownerId] });
    await transaction.execute({ sql: 'UPDATE google_connection_control SET epoch=epoch+1 WHERE owner_id=?', args: [ownerId] });
    await transaction.commit();
  } catch (error) { await transaction.rollback(); throw error; }
  finally { transaction.close(); }
  return { disconnected: true };
}

const googleEventSchema = z.object({ id: z.string().min(1).max(1024), status: z.string().optional(), summary: z.string().optional(), location: z.string().optional(), htmlLink: z.string().optional(),
  start: z.object({ date: z.string().optional(), dateTime: z.string().optional(), timeZone: z.string().optional() }).optional(),
  end: z.object({ date: z.string().optional(), dateTime: z.string().optional(), timeZone: z.string().optional() }).optional(),
  attendees: z.array(z.object({ self: z.boolean().optional(), responseStatus: z.string().optional() })).optional(),
});
type GoogleEvent = z.infer<typeof googleEventSchema>;
export function normalizeGoogleEvent(value: GoogleEvent, account: Pick<Account, 'id' | 'email'>, calendarTimeZone = ''): CalendarEvent | null {
  if (value.status === 'cancelled' || value.attendees?.some(a => a.self && a.responseStatus === 'declined')) return null;
  const allDay = !!value.start?.date;
  let start = allDay ? value.start?.date : value.start?.dateTime;
  let end = allDay ? value.end?.date : value.end?.dateTime;
  if (!start || !end) throw new GoogleFailure('invalid');
  if (allDay) {
    if (!validDate(start) || !validDate(end) || end <= start) throw new GoogleFailure('invalid');
  } else {
    if (!z.iso.datetime({ offset: true }).safeParse(start).success || !z.iso.datetime({ offset: true }).safeParse(end).success || Date.parse(end) <= Date.parse(start)) throw new GoogleFailure('invalid');
    start = new Date(start).toISOString(); end = new Date(end).toISOString();
  }
  let htmlLink = '';
  try { const link = new URL(value.htmlLink || ''); if (link.protocol === 'https:' && ['calendar.google.com', 'www.google.com'].includes(link.hostname)) htmlLink = link.href; } catch { /* Missing links are optional. */ }
  return { id: `${account.id}:${value.id}`, accountId: account.id, accountEmail: account.email, title: clean(value.summary, 300) || '(Untitled event)', start, end, allDay, timeZone: clean(value.start?.timeZone || calendarTimeZone, 100), location: clean(value.location, 2000), htmlLink };
}

async function readCalendar(accessToken: string, account: Account, now: Date, fetcher: Fetcher, signal: AbortSignal) {
  const events = new Map<string, CalendarEvent>();
  let pageToken = ''; const seen = new Set<string>();
  for (let page = 0; page < 20; page++) {
    const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
    Object.entries({ timeMin: new Date(now.getTime() - 7 * 86400000).toISOString(), timeMax: new Date(now.getTime() + 90 * 86400000).toISOString(), singleEvents: 'true', showDeleted: 'true', maxResults: '250', ...(pageToken ? { pageToken } : {}),
      fields: 'items(id,status,summary,location,htmlLink,start,end,attendees(self,responseStatus)),nextPageToken,timeZone',
    }).forEach(([key, value]) => url.searchParams.set(key, value));
    const parsed = z.object({ items: z.array(googleEventSchema).default([]), nextPageToken: z.string().optional(), timeZone: z.string().optional() }).safeParse(await googleJSON(url.href, { headers: { Authorization: `Bearer ${accessToken}` } }, fetcher, signal));
    if (!parsed.success) throw new GoogleFailure('invalid');
    for (const source of parsed.data.items) {
      const event = normalizeGoogleEvent(source, account, parsed.data.timeZone);
      if (event) events.set(event.id, event); else events.delete(`${account.id}:${source.id}`);
    }
    if (!parsed.data.nextPageToken) return [...events.values()];
    if (seen.has(parsed.data.nextPageToken)) throw new GoogleFailure('invalid');
    pageToken = parsed.data.nextPageToken; seen.add(pageToken);
  }
  throw new GoogleFailure('unavailable', 'Calendar refresh exceeded the bounded import limit. The last successful snapshot is retained.');
}

const messageSchema = z.object({ id: z.string().min(1).max(200), internalDate: z.string(), labelIds: z.array(z.string()).default([]), snippet: z.string().default(''),
  payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]) }).optional() });
type GmailMessage = z.infer<typeof messageSchema>;
type UnreadBatch = { messages: GmailMessage[]; nextPageToken: string };
async function readUnread(accessToken: string, accountId: string, now: Date, fetcher: Fetcher, signal: AbortSignal): Promise<UnreadBatch> {
  const headers = { Authorization: `Bearer ${accessToken}` };
  async function pageOfIds(start = '') {
    const ids = new Set<string>(); let token = start; const seen = new Set<string>(start ? [start] : []);
    for (let page = 0; page < 5 && ids.size < 25; page++) {
      const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
      Object.entries({q:'is:unread newer_than:30d',labelIds:'UNREAD',maxResults:String(25-ids.size),includeSpamTrash:'false',fields:'messages(id),nextPageToken',...(token?{pageToken:token}:{})}).forEach(([key,value])=>url.searchParams.set(key,value));
      const parsed = z.object({messages:z.array(z.object({id:z.string().min(1).max(200)})).default([]),nextPageToken:z.string().max(4000).optional()}).safeParse(await googleJSON(url.href,{headers},fetcher,signal));
      if(!parsed.success)throw new GoogleFailure('invalid');
      for(const message of parsed.data.messages){if(ids.size<25)ids.add(message.id);}
      token=parsed.data.nextPageToken||'';
      if(!token)break;
      if(seen.has(token))throw new GoogleFailure('invalid');
      seen.add(token);
    }
    return {ids:[...ids],token};
  }
  // Always check the head for new mail while making independent progress through the backlog.
  const latest=await pageOfIds();
  const saved=(await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0];
  let backlog: Awaited<ReturnType<typeof pageOfIds>> | null=null;
  if(saved?.page_token){
    try {backlog=await pageOfIds(String(saved.page_token));}
    catch(error){
      // A rejected or empty saved page restarts from the fresh head; other failures keep the checkpoint.
      if(!(error instanceof GoogleFailure && (error.status===204 || error.status===400 || error.status===404)))throw error;
    }
  }
  const ids=[...new Set([...latest.ids,...(backlog?.ids||[])])];
  const messages: GmailMessage[]=[];
  // At most fifty snippets per account/run, fetched in small bounded groups.
  for(let offset=0;offset<ids.length;offset+=5){
    const group=await Promise.all(ids.slice(offset,offset+5).map(async id=>{
      const url=new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}`);
      url.searchParams.set('format','full');url.searchParams.set('fields','id,internalDate,labelIds,snippet,payload/headers');
      let payload:unknown;
      try{payload=await googleJSON(url.href,{headers},fetcher,signal);}catch(error){if(error instanceof GoogleFailure&&error.status===404)return null;throw error;}
      const parsed=messageSchema.safeParse(payload);
      if(!parsed.success||parsed.data.id!==id)throw new GoogleFailure('invalid');
      const date=Number(parsed.data.internalDate);
      return Number.isFinite(date)&&date>=now.getTime()-30*86400000&&date<=now.getTime()&&parsed.data.labelIds.includes('UNREAD')?parsed.data:null;
    }));
    messages.push(...group.filter((message):message is GmailMessage=>message!==null));
  }
  return {messages,nextPageToken:backlog?backlog.token:latest.token};
}

async function acquireSyncLock(accountId: string, now: number) {
  const token = randomUUID();
  const result = await execute(`INSERT INTO google_sync_locks(account_id,lease_token,expires_at) VALUES(?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET lease_token=excluded.lease_token,expires_at=excluded.expires_at WHERE google_sync_locks.expires_at <= ? RETURNING lease_token`, [accountId, token, now + 120000, now]);
  return result.rows.length ? token : null;
}
async function currentAccess(account: Account, fetcher: Fetcher, signal: AbortSignal, now: number, validateScopes?: (scopes: string[]) => void) {
  const credentials = decryptGoogleSecret<Credentials>(account.credentials, `account:${account.owner_id}:${account.id}`);
  if (credentials.expiresAt > now + 60000) return credentials.accessToken;
  const refreshed = await exchangeToken({ grant_type: 'refresh_token', refresh_token: credentials.refreshToken }, fetcher, signal);
  const next = { ...credentials, accessToken: refreshed.access_token, refreshToken: refreshed.refresh_token || credentials.refreshToken, expiresAt: now + refreshed.expires_in * 1000, scopes: refreshed.scope?.split(/\s+/) || credentials.scopes };
  validateScopes?.(next.scopes);
  const encrypted = encryptGoogleSecret(next, `account:${account.owner_id}:${account.id}`);
  const changed = await execute('UPDATE google_accounts SET credentials = ? WHERE id = ? AND owner_id = ? AND credentials = ?', [encrypted, account.id, account.owner_id, account.credentials]);
  if (!changed.rowsAffected) throw new GoogleFailure('unavailable', 'The Google connection changed during refresh. Try again.');
  account.credentials = encrypted;
  return next.accessToken;
}

/** Hosted funding evidence only. OAuth material stays inside this module. */
export async function withStudioGmailRead<T>(ownerId: string, fetcher: Fetcher, signal: AbortSignal, now: number,
  read: (get: (path: string, parameters?: Record<string, string>) => Promise<Response>) => Promise<T>): Promise<T> {
  ownerOnly(ownerId);
  try { configuration(); } catch { throw new StoreError('Funding mail server configuration is unavailable; monitoring coverage is incomplete.', 503); }
  // Existing hosted credentials are authoritative; evidence reads do not initialize
  // unrelated Google import schedules or connection-control records.
  const matching = (await execute('SELECT * FROM google_accounts WHERE owner_id=? AND email=?', [ownerId, STUDIO_GOOGLE_EMAIL])).rows as unknown as Account[];
  if (matching.length !== 1 || !matching[0].gmail_enabled) throw new StoreError('Funding mail requires one existing studio Gmail connection.', 403);
  const account = matching[0];
  const allowed = new Set<string>(['openid', 'email', 'profile', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', ...Object.values(GOOGLE_SCOPES)]);
  const validateScopes = (scopes: string[]) => {
    if (!Array.isArray(scopes) || !scopes.includes(GOOGLE_SCOPES.gmail) || scopes.some(scope => !allowed.has(scope))) {
      throw new StoreError('Funding mail requires the existing read-only Google permissions.', 403);
    }
  };
  validateScopes(decryptGoogleSecret<Credentials>(account.credentials, `account:${ownerId}:${account.id}`).scopes);
  const accessToken = await currentAccess(account, fetcher, signal, now, validateScopes);
  return read(async (path, parameters = {}) => {
    if (!/^(profile|messages|messages\/[A-Za-z0-9_-]+(?:\/attachments\/[A-Za-z0-9_-]+)?)$/.test(path)) throw new StoreError('Unsupported funding mail evidence read.', 403);
    const stillConnected = await execute('SELECT id FROM google_accounts WHERE id=? AND owner_id=? AND subject=? AND email=? AND credentials=? AND gmail_enabled=1',
      [account.id, ownerId, account.subject, STUDIO_GOOGLE_EMAIL, account.credentials]);
    if (stillConnected.rows.length !== 1) throw new StoreError('The studio Google connection changed. Funding coverage is incomplete.', 403);
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
    return fetcher(url.href, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` }, redirect: 'error', cache: 'no-store', signal });
  });
}

/** Only a complete provider read can reconcile its snapshot; unchanged rows stay untouched. */
async function saveSync(account: Account, lease: string, events: CalendarEvent[] | null, messages: UnreadBatch | null, errors: { calendar?: string; gmail?: string; drive?: string }, now: Date, driveFiles: GoogleDriveFile[] | null = null) {
  const settings = await getSettings(account.owner_id);
  const statements: InStatement[] = [];
  const importIndexes: number[] = [];
  if (events !== null) {
    const payload = JSON.stringify(events);
    if (Buffer.byteLength(payload) > 4_000_000) throw new GoogleFailure('unavailable', 'Calendar snapshot exceeded the bounded storage limit. The prior snapshot is retained.');
    statements.push({ sql: "DELETE FROM google_events WHERE account_id=? AND event_id NOT IN (SELECT json_extract(value,'$.id') FROM json_each(?))", args: [account.id, payload] },
      { sql: "INSERT INTO google_events(account_id,event_id,payload) SELECT ?,json_extract(value,'$.id'),value FROM json_each(?) WHERE 1 ON CONFLICT(account_id,event_id) DO UPDATE SET payload=excluded.payload WHERE google_events.payload<>excluded.payload", args: [account.id, payload] },
      { sql: 'UPDATE google_accounts SET calendar_synced_at=?,calendar_error=NULL WHERE id=?', args: [now.toISOString(), account.id] });
  }
  if (messages !== null) {
    for (const message of messages.messages) {
      const key = hash(`${account.owner_id}\0${account.subject}\0${message.id}`);
      const id = randomUUID();
      const header = (name: string) => clean(message.payload?.headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value, 2000).replace(/\s+/g, ' ').trim();
      const title = header('Subject').slice(0, 280) || '(Email without a subject)';
      const raw = `Account: ${account.email}\nFrom: ${header('From')}\nTo: ${header('To')}\nReceived: ${new Date(Number(message.internalDate)).toISOString()}\nSubject: ${title}\n\n${clean(message.snippet, 12000)}`;
      const parsed = itemSchema.parse({ kind: 'note', title, body: raw, rawText: raw, source: 'gmail', timezone: settings.timezone });
      const item: OrganizerItem = { ...parsed, id, createdAt: now.toISOString(), updatedAt: now.toISOString() };
      importIndexes.push(statements.length);
      statements.push({ sql: 'INSERT OR IGNORE INTO google_gmail_imports VALUES(?,?,?)', args: [key, id, now.toISOString()] },
        { sql: `INSERT INTO items(id,owner_id,payload,created_at,updated_at) SELECT ?,?,?,?,?
          WHERE EXISTS(SELECT 1 FROM google_gmail_imports WHERE import_key=? AND item_id=?)`, args: [id, account.owner_id, JSON.stringify(item), item.createdAt, item.updatedAt, key, id] });
      const metadata:EmailSource={account:account.email.toLowerCase(),sender:senderAddress(header('From')),subject:title,snippet:clean(message.snippet,12000),receivedAt:new Date(Number(message.internalDate)).toISOString(),labels:message.labelIds,
        bulk:!!(header('List-ID')||header('List-Unsubscribe'))||/^(bulk|list)$/i.test(header('Precedence')),automated:!!header('Auto-Submitted')&&header('Auto-Submitted').toLowerCase()!=='no'};
      statements.push({sql:'INSERT INTO email_sources(item_id,owner_id,payload) SELECT item_id,?,? FROM google_gmail_imports WHERE import_key=? ON CONFLICT(item_id) DO UPDATE SET payload=excluded.payload WHERE email_sources.payload<>excluded.payload',args:[account.owner_id,JSON.stringify(metadata),key]});
    }
    statements.push({sql:'INSERT INTO google_gmail_scan(account_id,page_token,last_scan_at,cycle_completed_at) VALUES(?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET page_token=excluded.page_token,last_scan_at=excluded.last_scan_at,cycle_completed_at=COALESCE(excluded.cycle_completed_at,google_gmail_scan.cycle_completed_at)',args:[account.id,messages.nextPageToken,now.toISOString(),messages.nextPageToken?null:now.toISOString()]});
    statements.push({ sql: 'UPDATE google_accounts SET gmail_synced_at=?,gmail_error=NULL WHERE id=?', args: [now.toISOString(), account.id] });
  }
  if (errors.calendar) statements.push({ sql: 'UPDATE google_accounts SET calendar_error=? WHERE id=?', args: [errors.calendar, account.id] });
  if (errors.gmail) statements.push({ sql: 'UPDATE google_accounts SET gmail_error=? WHERE id=?', args: [errors.gmail, account.id] });
  if (account.drive_enabled) {
    statements.push({ sql: 'UPDATE google_drive_accounts SET last_attempt_at=? WHERE account_id=?', args: [now.toISOString(), account.id] });
    if (driveFiles !== null) {
      const payload = JSON.stringify(driveFiles);
      statements.push({ sql: "DELETE FROM google_drive_files WHERE account_id=? AND file_id NOT IN (SELECT json_extract(value,'$.id') FROM json_each(?))", args: [account.id, payload] },
        { sql: "INSERT INTO google_drive_files(account_id,file_id,payload) SELECT ?,json_extract(value,'$.id'),value FROM json_each(?) WHERE 1 ON CONFLICT(account_id,file_id) DO UPDATE SET payload=excluded.payload WHERE google_drive_files.payload<>excluded.payload", args: [account.id, payload] },
        { sql: "UPDATE google_drive_accounts SET last_success_at=?,error=NULL,coverage='complete_user_corpus',file_count=? WHERE account_id=?", args: [now.toISOString(), driveFiles.length, account.id] });
    }
    if (errors.drive) statements.push({ sql: 'UPDATE google_drive_accounts SET error=? WHERE account_id=?', args: [errors.drive, account.id] });
  }
  const transaction = await (await db()).transaction('write');
  try {
    const exists = await transaction.execute({ sql: `SELECT a.id FROM google_accounts a JOIN google_sync_locks l ON l.account_id=a.id WHERE a.id=? AND a.owner_id=? AND a.credentials=? AND l.lease_token=? AND l.expires_at>?`, args: [account.id, account.owner_id, account.credentials, lease, Date.now()] });
    if (!exists.rows.length) throw new GoogleFailure('unavailable', 'The connection changed while refreshing. The prior snapshot is retained.');
    // Bulk insert + one batch avoid thousands of HTTP round trips inside libSQL's short transaction lease.
    const results = statements.length ? await transaction.batch(statements) : [];
    const imported = importIndexes.reduce((total, index) => total + results[index].rowsAffected, 0);
    await transaction.commit(); return imported;
  } catch (error) { await transaction.rollback(); throw error; }
  finally { transaction.close(); }
}

function safeFailure(error: unknown) {
  if (error instanceof GoogleFailure) return error.message;
  if (error instanceof StoreError && error.status === 502) return error.message;
  if (error instanceof StoreError && error.status === 503) return 'The encrypted Google connection could not be opened. Check its configuration or reconnect.';
  return 'Google refresh did not finish. The last successful snapshot is retained.';
}

export function googleAutoSyncEnabled() {
  return process.env.GOOGLE_AUTO_SYNC_ENABLED === 'true' && (process.env.CRON_SECRET?.length || 0) >= 32 && googleConfiguration().configured;
}

export function authorizeGoogleCron(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 32) throw new StoreError('Google scheduling is not configured.', 503);
  const supplied = createHash('sha256').update(request.headers.get('authorization') || '').digest();
  const expected = createHash('sha256').update(`Bearer ${secret}`).digest();
  if (!timingSafeEqual(supplied, expected)) throw new StoreError('Unauthorized.', 401);
}

export async function getGoogleAutoSyncStatus(ownerId = OWNER_ID) {
  ownerOnly(ownerId); await ensureGoogleTables();
  const row = (await execute('SELECT * FROM google_auto_control WHERE owner_id=?', [ownerId])).rows[0];
  return { enabled: googleAutoSyncEnabled(), intervalMinutes: 15 as const,
    lastAttemptAt: row.last_attempt_at ? String(row.last_attempt_at) : null,
    lastSuccessAt: row.last_success_at ? String(row.last_success_at) : null,
    error: row.last_error ? String(row.last_error) : null,
    lastScheduledCheckAt: row.last_scheduled_check_at ? String(row.last_scheduled_check_at) : null };
}

type AccountSchedule = { account_id: string; next_due_at: number; last_attempt_at: number; failure_count: number };
function accountDueAt(account: Account, schedule?: AccountSchedule) {
  if (schedule) return Number(schedule.next_due_at);
  // Existing accounts begin from their most recent manual refresh, so deployment does not
  // immediately repeat a refresh the owner just requested.
  const synced = [account.calendar_enabled ? account.calendar_synced_at : null, account.gmail_enabled ? account.gmail_synced_at : null, account.drive_enabled ? account.drive_synced_at : null]
    .filter((value): value is string => !!value).map(Date.parse).filter(Number.isFinite);
  return synced.length ? Math.max(...synced) + AUTO_INTERVAL_MS : 0;
}
async function accountSchedule(accountId: string): Promise<AccountSchedule | undefined> {
  return (await execute('SELECT * FROM google_auto_accounts WHERE account_id=?', [accountId])).rows[0] as unknown as AccountSchedule | undefined;
}
async function markAccountAttempt(account: Account, now: number, automatic: boolean) {
  // Scheduled successes become due at the next quarter-hour boundary. Using completion
  // time + 15 minutes would miss the next cron tick (and provider latency compounds it).
  const dueAt = automatic ? (Math.floor(now / AUTO_INTERVAL_MS) + 1) * AUTO_INTERVAL_MS : now + AUTO_INTERVAL_MS;
  const result = await execute(`INSERT INTO google_auto_accounts(account_id,next_due_at,last_attempt_at)
    SELECT id,?,? FROM google_accounts WHERE id=? AND owner_id=? AND credentials=?
    ON CONFLICT(account_id) DO UPDATE SET next_due_at=excluded.next_due_at,last_attempt_at=excluded.last_attempt_at`,
    [dueAt, now, account.id, account.owner_id, account.credentials]);
  return result.rowsAffected > 0;
}
async function finishAccountAttempt(account: Account, lease: string, failed: boolean, now: number) {
  const prior = await accountSchedule(account.id);
  const failures = failed ? Math.min(Number(prior?.failure_count || 0) + 1, 10) : 0;
  const dueAt = failed ? now + Math.min(AUTO_INTERVAL_MS * 2 ** failures, 6 * 60 * 60_000) : Number(prior?.next_due_at || now + AUTO_INTERVAL_MS);
  await execute(`UPDATE google_auto_accounts SET next_due_at=?,failure_count=? WHERE account_id=?
    AND EXISTS(SELECT 1 FROM google_sync_locks WHERE account_id=? AND lease_token=? AND expires_at>?)
    AND EXISTS(SELECT 1 FROM google_accounts WHERE id=? AND owner_id=? AND credentials=?)`,
    [dueAt, failures, account.id, account.id, lease, Date.now(), account.id, account.owner_id, account.credentials]);
}

export async function syncGoogle(ownerId = OWNER_ID, accountId?: string, options: { fetcher?: Fetcher; now?: Date; automatic?: boolean } = {}) {
  ownerOnly(ownerId); configuration();
  const selected = (await accounts(ownerId)).filter(a => !accountId || a.id === accountId);
  if (accountId && !selected.length) throw new StoreError('Google account not found.', 404);
  const errors: { accountId: string; message: string }[] = []; let importedNotes = 0; let attemptedAccounts = 0; let syncedAccounts = 0;
  for (const account of selected) {
    const lease = await acquireSyncLock(account.id, Date.now());
    if (!lease) { errors.push({ accountId: account.id, message: 'A refresh for this account is already running.' }); continue; }
    const now = options.now || new Date(); const fetcher = options.fetcher || fetch;
    // Recheck after taking the account mutex: a manual refresh may have completed since
    // the scheduler selected this account, or another device may still be refreshing it.
    try {
      if (options.automatic && accountDueAt(account, await accountSchedule(account.id)) > now.getTime()) {
        await execute('DELETE FROM google_sync_locks WHERE account_id=? AND lease_token=?', [account.id, lease]);
        continue;
      }
      if (!await markAccountAttempt(account, now.getTime(), !!options.automatic)) throw new GoogleFailure('unavailable', 'The Google connection changed during refresh. Try again.');
      attemptedAccounts++;
    } catch (error) {
      await execute('DELETE FROM google_sync_locks WHERE account_id=? AND lease_token=?', [account.id, lease]);
      throw error;
    }
    const signal = AbortSignal.timeout(90000);
    let failed = true;
    let events: CalendarEvent[] | null = null; let messages: UnreadBatch | null = null; let driveFiles: GoogleDriveFile[] | null = null;
    const failures: { calendar?: string; gmail?: string; drive?: string } = {};
    try {
      let accessToken: string;
      try { accessToken = await currentAccess(account, fetcher, signal, now.getTime()); }
      catch (error) {
        const message = safeFailure(error);
        if (account.calendar_enabled) failures.calendar = `Calendar: ${message}`;
        if (account.gmail_enabled) failures.gmail = `Gmail: ${message}`;
        if (account.drive_enabled) failures.drive = `Drive: ${message}`;
        throw error;
      }
      if (account.calendar_enabled) {
        try { events = await readCalendar(accessToken, account, now, fetcher, signal); }
        catch (error) { failures.calendar = `Calendar: ${safeFailure(error)}`; }
      }
      if (account.gmail_enabled) {
        try { messages = await readUnread(accessToken, account.id, now, fetcher, signal); }
        catch (error) { failures.gmail = `Gmail: ${safeFailure(error)}`; }
      }
      if (account.drive_enabled) {
        try { driveFiles = await fetchDriveMetadata(account, url => googleJSON(url, { headers: { Authorization: `Bearer ${accessToken}` } }, fetcher, signal)); }
        catch (error) { failures.drive = `Drive: ${safeFailure(error)}`; }
      }
    } catch (error) { if (!failures.calendar && !failures.gmail && !failures.drive) errors.push({ accountId: account.id, message: safeFailure(error) }); }
    try {
      importedNotes += await saveSync(account, lease, events, messages, failures, now, driveFiles);
      const message = Object.values(failures).join(' ');
      if (message) errors.push({ accountId: account.id, message });
      else { failed = false; syncedAccounts++; }
    } catch (error) {
      const message = safeFailure(error);
      errors.push({ accountId: account.id, message });
      // A failed atomic commit must also leave a durable stale marker. The account/lease
      // fence prevents an obsolete refresh from marking a newly reconnected account.
      await execute(`UPDATE google_accounts SET calendar_error=CASE WHEN calendar_enabled=1 THEN ? ELSE calendar_error END,
        gmail_error=CASE WHEN gmail_enabled=1 THEN ? ELSE gmail_error END WHERE id=? AND owner_id=? AND credentials=?
        AND EXISTS(SELECT 1 FROM google_sync_locks WHERE account_id=? AND lease_token=? AND expires_at>?)`,
        [`Calendar: ${message}`, `Gmail: ${message}`, account.id, ownerId, account.credentials, account.id, lease, Date.now()]);
      if (account.drive_enabled) await execute(`UPDATE google_drive_accounts SET error=?,last_attempt_at=? WHERE account_id=?
        AND EXISTS(SELECT 1 FROM google_accounts a JOIN google_sync_locks l ON l.account_id=a.id
          WHERE a.id=? AND a.owner_id=? AND a.credentials=? AND l.lease_token=? AND l.expires_at>?)`,
        [`Drive: ${message}`, now.toISOString(), account.id, account.id, ownerId, account.credentials, lease, Date.now()]);
    }
    finally {
      try { await finishAccountAttempt(account, lease, failed, options.now?.getTime() ?? Date.now()); }
      finally { await execute('DELETE FROM google_sync_locks WHERE account_id=? AND lease_token=?', [account.id, lease]); }
    }
  }
  return { accounts: (await accounts(ownerId)).map(safeAccount), ...(await readGoogleEvents(ownerId)), importedNotes, errors, attemptedAccounts, syncedAccounts };
}

export type GoogleAutoSyncResult = {
  ran: boolean; reason: 'completed' | 'disabled' | 'busy' | 'not_due' | 'no_accounts';
  attemptedAccounts: number; syncedAccounts: number; failedAccounts: number; importedNotes: number;
};

/** Only aggregate counts leave the scheduler. Provider content remains behind owner authentication. */
export async function runGoogleAutoSync(ownerId = OWNER_ID, source: 'cron' | 'browser' = 'browser', options: { fetcher?: Fetcher; now?: Date } = {}): Promise<GoogleAutoSyncResult> {
  ownerOnly(ownerId); await ensureGoogleTables();
  const now = options.now || new Date();
  const stamp = now.toISOString();
  const runId = randomUUID();
  const result: GoogleAutoSyncResult = { ran: false, reason: 'disabled', attemptedAccounts: 0, syncedAccounts: 0, failedAccounts: 0, importedNotes: 0 };
  // Keep evidence of actual authorized cron invocations, including checks which find
  // nothing due. A browser fallback cannot masquerade as a scheduled invocation.
  if (source === 'cron') await execute('UPDATE google_auto_control SET last_scheduled_check_at=? WHERE owner_id=?', [stamp, ownerId]);
  async function log(outcome: string, finished = true) {
    await execute(`INSERT INTO google_auto_runs(id,trigger_source,started_at,finished_at,outcome,attempted_accounts,synced_accounts,failed_accounts,imported_notes)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET finished_at=excluded.finished_at,outcome=excluded.outcome,
      attempted_accounts=excluded.attempted_accounts,synced_accounts=excluded.synced_accounts,failed_accounts=excluded.failed_accounts,imported_notes=excluded.imported_notes`,
      [runId, source, stamp, finished ? new Date().toISOString() : null, outcome, result.attemptedAccounts, result.syncedAccounts, result.failedAccounts, result.importedNotes]);
    await execute('DELETE FROM google_auto_runs WHERE id NOT IN (SELECT id FROM google_auto_runs ORDER BY started_at DESC,id DESC LIMIT 100)');
  }
  if (!googleAutoSyncEnabled()) { if (source === 'cron') await log('disabled'); return result; }
  const lease = randomUUID();
  const acquired = await execute(`UPDATE google_auto_control SET lease_token=?,lease_expires_at=? WHERE owner_id=? AND lease_expires_at<=? RETURNING owner_id`,
    [lease, Date.now() + AUTO_LEASE_MS, ownerId, Date.now()]);
  if (!acquired.rows.length) { result.reason = 'busy'; if (source === 'cron') await log('busy'); return result; }
  let runStarted = false;
  try {
    const connected = (await accounts(ownerId)).filter(a => a.calendar_enabled || a.gmail_enabled || a.drive_enabled);
    if (!connected.length) { result.reason = 'no_accounts'; if (source === 'cron') await log(result.reason); return result; }
    const schedules = new Map((await execute('SELECT * FROM google_auto_accounts')).rows.map(row => [String(row.account_id), row as unknown as AccountSchedule]));
    const due = connected.map(account => ({ account, dueAt: accountDueAt(account, schedules.get(account.id)), attemptedAt: Number(schedules.get(account.id)?.last_attempt_at || 0) }))
      .filter(entry => entry.dueAt <= now.getTime())
      .sort((a, b) => a.attemptedAt - b.attemptedAt || a.dueAt - b.dueAt || a.account.id.localeCompare(b.account.id))
      .slice(0, AUTO_BATCH_SIZE);
    if (!due.length) { result.reason = 'not_due'; if (source === 'cron') await log(result.reason); return result; }
    result.ran = true; result.reason = 'completed'; runStarted = true;
    await execute('UPDATE google_auto_control SET last_attempt_at=? WHERE owner_id=? AND lease_token=?', [stamp, ownerId, lease]);
    await log('running', false);
    // Two sequential 90-second account budgets leave time for durable commits before
    // Vercel's 300-second limit. Oldest-attempt ordering gives larger account sets a turn.
    for (const { account } of due) {
      const synced = await syncGoogle(ownerId, account.id, { ...options, automatic: true });
      result.attemptedAccounts += synced.attemptedAccounts;
      result.syncedAccounts += synced.syncedAccounts;
      result.failedAccounts += synced.attemptedAccounts - synced.syncedAccounts;
      result.importedNotes += synced.importedNotes;
    }
    const error = result.failedAccounts ? 'Some Google accounts could not refresh. Open their connection details; the last successful data is retained.' : null;
    await execute(`UPDATE google_auto_control SET last_success_at=CASE WHEN ? THEN ? ELSE last_success_at END,last_error=? WHERE owner_id=? AND lease_token=?`,
      [Number(result.attemptedAccounts > 0 && result.failedAccounts === 0), stamp, error, ownerId, lease]);
    await log(result.failedAccounts ? 'partial_failure' : 'completed');
    return result;
  } catch {
    await execute('UPDATE google_auto_control SET last_error=? WHERE owner_id=? AND lease_token=?',
      ['Automatic Google refresh could not finish. The last successful data is retained.', ownerId, lease]);
    if (runStarted) await log('failed');
    throw new StoreError('Automatic Google refresh could not finish. The last successful data is retained.', 503);
  } finally {
    await execute('UPDATE google_auto_control SET lease_token=NULL,lease_expires_at=0 WHERE owner_id=? AND lease_token=?', [ownerId, lease]);
  }
}
