import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z, ZodError } from 'zod';
import { execute, OWNER_ID, StoreError } from './store';
import { requiresHostedSecurity, runtimeModeValid } from './runtime-mode';
import { hasDesktopAccess } from './desktop-access';

const scrypt = promisify(scryptCallback);
const COOKIE = 'organizer_session';
const SESSION_SECONDS = 60 * 60 * 24 * 7;
export class AuthError extends Error { constructor(message: string, public status = 401) { super(message); } }

export function validateAuthConfig(env: NodeJS.ProcessEnv = process.env) {
  if (!runtimeModeValid(env)) throw new AuthError('The desktop runtime configuration is invalid.', 503);
  if (!env.SESSION_SECRET || Buffer.byteLength(env.SESSION_SECRET) < 32) throw new AuthError('Configure SESSION_SECRET with at least 32 bytes before using the organizer.', 503);
  if (requiresHostedSecurity(env) && (!env.APP_URL || new URL(env.APP_URL).protocol !== 'https:')) throw new AuthError('Production requires an HTTPS APP_URL.', 503);
  return env.SESSION_SECRET;
}
function safeEqual(a: string, b: string) { const aa = Buffer.from(a); const bb = Buffer.from(b); return aa.length === bb.length && timingSafeEqual(aa, bb); }

export async function hashPassword(password: string) {
  z.string().min(12, 'Use a password of at least 12 characters.').max(256).parse(password);
  const salt = randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64) as Buffer;
  return `scrypt:${salt}:${hash.toString('hex')}`;
}
export async function verifyPassword(password: string, stored: string) {
  if (typeof password !== 'string' || password.length > 256) return false;
  const [scheme, salt, expected] = stored.split(':');
  if (scheme !== 'scrypt' || !salt || !expected) return false;
  const hash = await scrypt(password, salt, 64) as Buffer;
  return safeEqual(hash.toString('hex'), expected);
}
export async function getOwner() {
  const result = await execute('SELECT id, password_hash, session_version FROM owners WHERE id = ?', [OWNER_ID]);
  return result.rows[0] || null;
}

export function signSession(ownerId: string, version: number, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ sub: ownerId, v: version, exp: Math.floor(now / 1000) + SESSION_SECONDS, nonce: randomBytes(16).toString('hex') })).toString('base64url');
  const signature = createHmac('sha256', validateAuthConfig()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
export function verifySession(token: string, now = Date.now()): { sub: string; v: number } | null {
  const secret = validateAuthConfig();
  if (token.length > 2048) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return null;
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeEqual(signature, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (data.sub !== OWNER_ID || !Number.isInteger(data.v) || !Number.isInteger(data.exp) || data.exp <= Math.floor(now / 1000)) return null;
    return { sub: data.sub, v: data.v };
  } catch { return null; }
}
export async function requireOwner(request: Request): Promise<string> {
  validateAuthConfig();
  if (hasDesktopAccess(request)) {
    if (!await getOwner()) throw new AuthError('The existing workspace owner could not be found. Reopen Ash to check its workspace connection.');
    return OWNER_ID;
  }
  const cookie = request.headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`));
  const session = cookie ? verifySession(cookie.slice(COOKIE.length + 1)) : null;
  if (!session) throw new AuthError('Please sign in.');
  const owner = await getOwner();
  if (!owner || Number(owner.session_version) !== session.v) throw new AuthError('Please sign in again.');
  return session.sub;
}
export function assertSameOrigin(request: Request) {
  if (!runtimeModeValid()) throw new AuthError('The desktop runtime configuration is invalid.', 503);
  const expected = process.env.APP_URL ? new URL(process.env.APP_URL).origin : new URL(request.url).origin;
  if (request.headers.get('origin') !== expected || request.headers.get('sec-fetch-site') === 'cross-site') throw new AuthError('This request must come from the organizer.', 403);
  if (requiresHostedSecurity() && !expected.startsWith('https://')) throw new AuthError('HTTPS is required.', 503);
}
export function sessionCookie(token: string) {
  if (!runtimeModeValid()) throw new AuthError('The desktop runtime configuration is invalid.', 503);
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_SECONDS}${requiresHostedSecurity() ? '; Secure' : ''}`;
}
export function clearSessionCookie() {
  if (!runtimeModeValid()) throw new AuthError('The desktop runtime configuration is invalid.', 503);
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${requiresHostedSecurity() ? '; Secure' : ''}`;
}
export function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff', ...extraHeaders } });
}
export function apiError(error: unknown) {
  if (error instanceof ZodError) return json({ error: error.issues.map(issue => `${issue.path.join('.') || 'Input'}: ${issue.message}`).join('; ') }, 400);
  if (error instanceof AuthError || error instanceof StoreError) return json({ error: error.message }, error.status);
  console.error('Organizer request failed:', error instanceof Error ? error.name : 'Unknown error');
  return json({ error: 'The organizer could not complete that request. Please try again.' }, 500);
}
export async function readJson(request: Request): Promise<unknown> {
  if (!request.headers.get('content-type')?.includes('application/json')) throw new StoreError('Send JSON.', 415);
  const maximum = 120_000;
  if (Number(request.headers.get('content-length')) > maximum) throw new StoreError('Request is too large.', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new StoreError('A request body is required.');
  const chunks: Uint8Array[] = []; let length = 0;
  while (true) {
    const part = await reader.read(); if (part.done) break;
    length += part.value.byteLength;
    if (length > maximum) { await reader.cancel(); throw new StoreError('Request is too large.', 413); }
    chunks.push(part.value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new StoreError('Invalid JSON.'); }
}

/** A global bucket is deliberately used for a single owner; forwarding headers cannot bypass it. */
export async function consumeAuthAttempt(bucket = 'login', now = Date.now()) {
  const windowMs = 15 * 60 * 1000;
  const result = await execute(`INSERT INTO auth_attempts(bucket, attempts, window_start) VALUES(?, 1, ?)
    ON CONFLICT(bucket) DO UPDATE SET attempts = CASE WHEN window_start <= ? THEN 1 ELSE attempts + 1 END,
    window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END RETURNING attempts`,
    [bucket, now, now - windowMs, now - windowMs]);
  if (Number(result.rows[0].attempts) > 10) throw new AuthError('Too many attempts. Try again in 15 minutes.', 429);
}
export async function setupOwner(token: string, password: string) {
  validateAuthConfig();
  await consumeAuthAttempt('setup');
  const configured = process.env.SETUP_TOKEN;
  if (!configured || configured.length < 24) throw new AuthError('Configure a SETUP_TOKEN of at least 24 characters before setup.', 503);
  if (!safeEqual(token, configured)) throw new AuthError('Invalid setup token.', 403);
  if (await getOwner()) throw new AuthError('The organizer is already set up.', 409);
  const passwordHash = await hashPassword(password);
  const result = await execute('INSERT OR IGNORE INTO owners(id, password_hash, created_at) VALUES(?, ?, ?)', [OWNER_ID, passwordHash, new Date().toISOString()]);
  if (!result.rowsAffected) throw new AuthError('The organizer is already set up.', 409);
  return signSession(OWNER_ID, 1);
}
export async function loginOwner(password: string) {
  validateAuthConfig();
  await consumeAuthAttempt();
  const owner = await getOwner();
  if (!owner || !await verifyPassword(password, String(owner.password_hash))) throw new AuthError('Incorrect password.');
  await execute('DELETE FROM auth_attempts WHERE bucket = ?', ['login']);
  return signSession(OWNER_ID, Number(owner.session_version));
}
export async function logoutOwner(ownerId: string) {
  await execute('UPDATE owners SET session_version = session_version + 1 WHERE id = ?', [ownerId]);
}
