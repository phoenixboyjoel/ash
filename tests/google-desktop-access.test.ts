import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { logoutOwner, signSession } from '../src/lib/auth';
import { closeDatabase, execute } from '../src/lib/store';
import { consumeGoogleOAuthState, googleConfiguration, startGoogleOAuth } from '../src/lib/google';
import { POST as startRoute } from '../src/app/api/google/start/route';

const origin = 'http://127.0.0.1:3048';
const access = 'd'.repeat(64), launch = 'e'.repeat(64);
const previous = { ...process.env };
const directory = mkdtempSync(join(tmpdir(), 'ash-google-desktop-'));
let version = 4;
before(async () => {
  for (const key of ['VERCEL', 'NETLIFY', 'CF_PAGES', 'AWS_LAMBDA_FUNCTION_NAME', 'FUNCTIONS_WORKER_RUNTIME',
    'K_SERVICE', 'RENDER', 'RAILWAY_ENVIRONMENT_ID', 'FLY_APP_NAME', 'DYNO']) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'production', APP_URL: origin,
    DATABASE_URL: `file:${join(directory, 'google.db').replaceAll('\\', '/')}`,
    SESSION_SECRET: 'synthetic-google-desktop-session-secret', ASH_DESKTOP_RUNTIME: '1',
    ASH_DESKTOP_ACCESS_TOKEN: access, ASH_DESKTOP_LAUNCH_TOKEN: launch,
    GOOGLE_CLIENT_ID: 'synthetic-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'synthetic-client-secret',
    INTEGRATION_ENCRYPTION_KEY: Buffer.alloc(32, 41).toString('base64') });
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)',
    ['owner', 'synthetic-existing-password-hash', version, new Date().toISOString()]);
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
  assert.equal(resolve(directory, '..'), resolve(tmpdir()));
  assert.match(directory.split(/[\\/]/).at(-1)!, /^ash-google-desktop-/);
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const request = (headers: Record<string, string> = {}) => new Request(origin + '/api/google/start', {
  method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-ash-desktop-access': access, ...headers },
  body: JSON.stringify({ capability: 'calendar' }),
});
function callback(started: { url: string; cookie: string }) {
  return { request: new Request(origin + '/api/google/callback', { headers: { cookie: started.cookie.split(';')[0] } }),
    state: new URL(started.url).searchParams.get('state')! };
}

test('valid packaged native access starts OAuth without an owner password or browser login cookie', async () => {
  assert.equal(googleConfiguration().configured, true);
  const now = Date.now();
  const ownerBefore = JSON.stringify((await execute('SELECT * FROM owners')).rows);
  const started = await startGoogleOAuth(request(), 'calendar', undefined, now);
  assert.equal(new URL(started.url).searchParams.get('redirect_uri'), origin + '/api/google/callback');
  assert.match(started.cookie, /^organizer_google_oauth=/);
  assert.match(started.cookie, /Max-Age=600/);
  assert.equal(started.cookie.includes('organizer_session='), false);
  const pending = callback(started);
  const row = (await execute('SELECT * FROM google_oauth_states WHERE state_hash=?',
    [createHash('sha256').update(pending.state).digest('hex')])).rows[0];
  assert.equal(row.session_version, version);
  assert.equal(row.session_expires, now + 600000);
  assert.equal(row.expires_at, now + 600000);
  assert.match(String(row.session_hash), /^[a-f\d]{64}$/);
  const consumed = await consumeGoogleOAuthState(pending.request, pending.state, now + 1);
  assert.equal(consumed.sessionVersion, version);
  assert.equal(JSON.stringify((await execute('SELECT * FROM owners')).rows), ownerBefore);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM google_accounts')).rows[0].count, 0);
});

test('native OAuth still rejects wrong capability and cross-origin requests', async () => {
  const before = (await execute('SELECT COUNT(*) AS count FROM google_oauth_states')).rows[0].count;
  const wrong = await startRoute(request({ 'x-ash-desktop-access': launch }));
  assert.equal(wrong.status, 401);
  const foreign = await startRoute(request({ origin: 'https://foreign.example' }));
  assert.equal(foreign.status, 403);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM google_oauth_states')).rows[0].count, before);
});

test('native OAuth expires after ten minutes and global session revocation invalidates pending state', async () => {
  const now = Date.now();
  const expires = callback(await startGoogleOAuth(request(), 'calendar', undefined, now));
  await assert.rejects(consumeGoogleOAuthState(expires.request, expires.state, now + 600000), /expired/);
  const revoked = callback(await startGoogleOAuth(request(), 'calendar'));
  await logoutOwner('owner'); version++;
  await assert.rejects(consumeGoogleOAuthState(revoked.request, revoked.state), /invalid|expired/);
});

test('browser-cookie OAuth keeps its original session hash and signed expiry binding', async () => {
  const now = Date.now(), token = signSession('owner', version, now);
  const browser = request({ 'x-ash-desktop-access': '', cookie: `organizer_session=${token}` });
  const started = await startGoogleOAuth(browser, 'gmail', undefined, now);
  const pending = callback(started);
  const row = (await execute('SELECT session_hash,session_expires,expires_at FROM google_oauth_states WHERE state_hash=?',
    [createHash('sha256').update(pending.state).digest('hex')])).rows[0];
  assert.equal(row.session_hash, createHash('sha256').update(token).digest('hex'));
  assert.equal(row.session_expires, JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()).exp * 1000);
  assert.equal(row.expires_at, now + 600000);
  assert.equal((await consumeGoogleOAuthState(pending.request, pending.state, now + 1)).sessionVersion, version);
});

test('HTTP OAuth configuration stays rejected for hosted and invalid desktop production', () => {
  try {
    delete process.env.ASH_DESKTOP_RUNTIME;
    assert.equal(googleConfiguration().configured, false);
    process.env.ASH_DESKTOP_RUNTIME = 'bad';
    assert.equal(googleConfiguration().configured, false);
    process.env.ASH_DESKTOP_RUNTIME = '1'; process.env.VERCEL = '1';
    assert.equal(googleConfiguration().configured, false);
  } finally { process.env.ASH_DESKTOP_RUNTIME = '1'; delete process.env.VERCEL; }
});
