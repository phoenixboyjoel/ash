import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { requireOwner, signSession } from '../src/lib/auth';
import { closeDatabase, execute } from '../src/lib/store';
import { completeGoogleOAuth, consumeGoogleOAuthState, decryptGoogleSecret, disconnectGoogle, encryptGoogleSecret, ensureGoogleTables, GOOGLE_SCOPES, readStudioGoogleResult, startGoogleOAuth, startStudioGoogleOAuth, STUDIO_GOOGLE_EMAIL, STUDIO_GOOGLE_RESULT_COOKIE, studioGoogleCallbackIntent } from '../src/lib/google';
import { POST as startRoute } from '../src/app/api/google/studio/start/route';
import { GET as callbackRoute } from '../src/app/api/google/callback/route';
import { GET as statusRoute } from '../src/app/api/google/route';

const directory = mkdtempSync(join(tmpdir(), 'ash-studio-google-'));
const previousEnv = { ...process.env };
const origin = 'https://studio.example.test';
const instant = Date.now();
before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: `file:${join(directory, 'test.db').replaceAll('\\', '/')}`,
    APP_URL: origin, SESSION_SECRET: 'test-session-secret-at-least-thirty-two-bytes', GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret', INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
  delete process.env.ASH_DESKTOP_RUNTIME;
  await ensureGoogleTables();
});
beforeEach(async () => {
  for (const table of ['google_drive_accounts', 'google_drive_files', 'google_events', 'google_accounts', 'google_oauth_states', 'google_auto_accounts', 'google_gmail_scan', 'google_sync_locks', 'auth_attempts', 'owners']) await execute(`DELETE FROM ${table}`);
  await execute('UPDATE google_connection_control SET epoch=0');
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)', ['owner', 'unused-test-hash', 1, new Date(instant).toISOString()]);
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function request(body: unknown = {}, extraHeaders: Record<string, string> = {}) {
  return new Request(`${origin}/api/google/studio/start`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify(body) });
}
function json(body: unknown) { return Response.json(body); }
async function pending(now = Date.now()) {
  const result = await startStudioGoogleOAuth(request(), now);
  const url = new URL(result.url);
  const state = url.searchParams.get('state')!;
  const cookie = result.cookie.split(';')[0];
  const callback = new Request(`${origin}/api/google/callback?code=synthetic-code&state=${state}`, { headers: { Cookie: cookie } });
  return { ...result, url, state, cookie, callback };
}
function provider(options: { email?: string; verified?: boolean; subject?: string; scopes?: string | null; afterIdentity?: () => Promise<void>; challenge?: string } = {}) {
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    if (String(input) === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get('redirect_uri'), `${origin}/api/google/callback`);
      if (options.challenge) assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'), options.challenge);
      return json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600,
        ...(options.scopes === null ? {} : { scope: options.scopes ?? `openid email ${GOOGLE_SCOPES.drive}` }) });
    }
    assert.equal(String(input), 'https://openidconnect.googleapis.com/v1/userinfo');
    await options.afterIdentity?.();
    return json({ sub: options.subject ?? 'studio-subject', email: options.email ?? STUDIO_GOOGLE_EMAIL, email_verified: options.verified ?? true });
  };
  return { fetcher, calls: () => calls };
}
async function account(fields: { email?: string; subject?: string; calendar?: boolean; gmail?: boolean } = {}) {
  const id = randomUUID();
  const scopes = [GOOGLE_SCOPES.drive, ...(fields.calendar ? [GOOGLE_SCOPES.calendar] : []), ...(fields.gmail ? [GOOGLE_SCOPES.gmail] : [])];
  await execute('INSERT INTO google_accounts(id,owner_id,subject,email,credentials,calendar_enabled,gmail_enabled) VALUES(?,?,?,?,?,?,?)',
    [id, 'owner', fields.subject ?? 'studio-subject', fields.email ?? STUDIO_GOOGLE_EMAIL,
      encryptGoogleSecret({ accessToken: 'previous-access', refreshToken: 'previous-refresh', scopes, expiresAt: instant + 1000000 }, `account:owner:${id}`), Number(!!fields.calendar), Number(!!fields.gmail)]);
  return id;
}
async function savedAccounts() { return (await execute('SELECT * FROM google_accounts ORDER BY id')).rows; }

test('anonymous studio start is same-origin, fixed-account, Drive-only and never issues organizer access', async () => {
  const response = await startRoute(request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['url']);
  const url = new URL(body.url);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('scope'), `openid email ${GOOGLE_SCOPES.drive}`);
  assert.equal(url.searchParams.get('login_hint'), STUDIO_GOOGLE_EMAIL);
  assert.equal(url.searchParams.get('redirect_uri'), `${origin}/api/google/callback`);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const cookies = response.headers.getSetCookie();
  const oauthCookie = cookies.find(value => value.startsWith('organizer_google_oauth='))!;
  assert.match(oauthCookie, /Path=\/api\/google\/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=600/);
  assert.equal(cookies.some(value => value.startsWith('organizer_session=')), false);
  const anonymous = new Request(`${origin}/api/google`, { headers: { Cookie: oauthCookie.split(';')[0] } });
  await assert.rejects(requireOwner(anonymous), /sign in/i);
  assert.equal((await statusRoute(anonymous)).status, 401);
  const intent = studioGoogleCallbackIntent(new Request(`${origin}/api/google/callback?state=${url.searchParams.get('state')}`, { headers: { Cookie: oauthCookie.split(';')[0] } }));
  assert.equal(intent?.sessionVersion, 1);
  assert.equal((await savedAccounts()).length, 0);
});

test('start rejects caller-controlled capability, account, owner, email and return address', async () => {
  for (const body of [{ capability: 'gmail' }, { accountId: randomUUID() }, { ownerId: 'owner' }, { expectedEmail: 'other@example.test' }, { returnUrl: 'https://elsewhere.example' }, { scope: GOOGLE_SCOPES.gmail }, null, []]) assert.equal((await startRoute(request(body))).status, 400);
  assert.equal((await execute('SELECT * FROM google_oauth_states')).rows.length, 0);
  assert.equal((await startRoute(request({}, { Origin: 'https://other.example' }))).status, 403);
  assert.equal((await startRoute(request({}, { 'Sec-Fetch-Site': 'cross-site' }))).status, 403);
});

test('missing owner, server configuration and non-HTTPS reject before creating a flow', async () => {
  await execute('DELETE FROM owners');
  assert.equal((await startRoute(request())).status, 503);
  assert.equal((await execute('SELECT * FROM google_oauth_states')).rows.length, 0);
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)', ['owner', 'unused', 1, new Date(instant).toISOString()]);
  const secret = process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_CLIENT_SECRET;
  try { assert.equal((await startRoute(request())).status, 503); } finally { process.env.GOOGLE_CLIENT_SECRET = secret; }
  process.env.APP_URL = 'http://127.0.0.1';
  try { await assert.rejects(startStudioGoogleOAuth(new Request('http://127.0.0.1/api/google/studio/start', { method: 'POST', headers: { Origin: 'http://127.0.0.1' } })), /HTTPS/); } finally { process.env.APP_URL = origin; }
  assert.equal((await execute('SELECT * FROM google_oauth_states')).rows.length, 0);
});

test('wrong or unverified Google identity cannot mutate any connection', async () => {
  await account({ email: 'personal@example.test', subject: 'personal-subject', gmail: true });
  const baseline = await savedAccounts();
  for (const identity of [{ email: 'other@example.test' }, { verified: false }]) {
    const flow = await pending(); const remote = provider(identity);
    await assert.rejects(completeGoogleOAuth(flow.callback, remote.fetcher));
    assert.deepEqual(await savedAccounts(), baseline);
    assert.equal((await execute('SELECT * FROM google_drive_accounts')).rows.length, 0);
  }
});

test('successful Google proof connects only Drive and returns an authenticated short-lived result', async () => {
  const flow = await pending(); const remote = provider({ challenge: flow.url.searchParams.get('code_challenge')! });
  const oldFetch = globalThis.fetch; globalThis.fetch = remote.fetcher;
  let response: Response;
  try { response = await callbackRoute(flow.callback); } finally { globalThis.fetch = oldFetch; }
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), `${origin}/studio-connect`);
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.some(value => value.startsWith('organizer_session=')), false);
  const receiptCookie = cookies.find(value => value.startsWith(`${STUDIO_GOOGLE_RESULT_COOKIE}=`))!;
  assert.match(receiptCookie, /Path=\/studio-connect; HttpOnly; Secure; SameSite=Lax; Max-Age=300/);
  const receipt = receiptCookie.split(';')[0].slice(STUDIO_GOOGLE_RESULT_COOKIE.length + 1);
  assert.equal(await readStudioGoogleResult(receipt), 'connected');
  assert.equal(await readStudioGoogleResult(receipt, Date.now() + 301000), null);
  assert.equal(await readStudioGoogleResult('connected'), null);
  assert.equal(await readStudioGoogleResult(undefined), null);
  const parts = receipt.split('.'); parts[3] = `${parts[3][0] === 'A' ? 'B' : 'A'}${parts[3].slice(1)}`;
  assert.equal(await readStudioGoogleResult(parts.join('.')), null);
  const accounts = await savedAccounts();
  assert.equal(accounts.length, 1); assert.equal(accounts[0].calendar_enabled, 0); assert.equal(accounts[0].gmail_enabled, 0);
  assert.equal((await execute('SELECT enabled FROM google_drive_accounts')).rows[0].enabled, 1);
  assert.equal(remote.calls(), 2); // No sync, mail, files, owner session or private reads.
  await assert.rejects(requireOwner(new Request(origin, { headers: { Cookie: receiptCookie.split(';')[0] } })), /sign in/i);
  await execute('UPDATE owners SET session_version=2');
  assert.equal(await readStudioGoogleResult(receipt), null);
});

test('cookie/state swapping, tampering and expiry fail before provider exchange', async () => {
  const first = await pending(); const second = await pending(); const remote = provider();
  const swapped = new Request(first.callback.url, { headers: { Cookie: second.cookie } });
  await assert.rejects(completeGoogleOAuth(swapped, remote.fetcher));
  assert.equal(studioGoogleCallbackIntent(swapped), null);
  const tampered = new Request(first.callback.url, { headers: { Cookie: `${first.cookie}broken` } });
  await assert.rejects(completeGoogleOAuth(tampered, remote.fetcher));
  const expired = await pending(instant - 601000);
  await assert.rejects(completeGoogleOAuth(expired.callback, remote.fetcher));
  assert.equal(remote.calls(), 0); assert.equal((await savedAccounts()).length, 0);
  const valid = await consumeGoogleOAuthState(first.callback, first.state);
  assert.equal(valid.flow, 'studio-connect'); assert.equal(valid.capability, 'drive'); assert.equal(valid.expectedEmail, STUDIO_GOOGLE_EMAIL);
});

test('one-use state rejects replay and concurrent redemption', async () => {
  const flow = await pending(); const remote = provider();
  const results = await Promise.allSettled([completeGoogleOAuth(flow.callback, remote.fetcher), completeGoogleOAuth(flow.callback, remote.fetcher)]);
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
  assert.equal(remote.calls(), 2);
  await assert.rejects(completeGoogleOAuth(flow.callback, remote.fetcher), /already used/);
  assert.equal(remote.calls(), 2);
});

test('owner revocation before consumption or during Google sign-in cannot complete', async () => {
  const first = await pending(); const remote = provider();
  await execute('UPDATE owners SET session_version=2');
  await assert.rejects(completeGoogleOAuth(first.callback, remote.fetcher)); assert.equal(remote.calls(), 0);
  const next = await pending();
  const revoking = provider({ afterIdentity: async () => { await execute('UPDATE owners SET session_version=3'); } });
  await assert.rejects(completeGoogleOAuth(next.callback, revoking.fetcher), /session ended/);
  assert.equal((await savedAccounts()).length, 0);
});

test('pinned provider identity and connection epoch defeat same-email replacement and disconnect races', async () => {
  const id = await account(); const before = await savedAccounts();
  const first = await pending();
  await assert.rejects(completeGoogleOAuth(first.callback, provider({ subject: 'replacement-subject' }).fetcher), /different Google account|identity changed/);
  assert.deepEqual(await savedAccounts(), before);
  const second = await pending();
  await assert.rejects(completeGoogleOAuth(second.callback, provider({ afterIdentity: async () => { await disconnectGoogle(id); } }).fetcher), /different Google account|changed/);
  assert.equal((await savedAccounts()).length, 0);
});

test('a new same-email account inserted while sign-in is in flight is never adopted', async () => {
  const flow = await pending();
  const remote = provider({ afterIdentity: async () => { await account({ subject: 'racing-subject' }); } });
  await assert.rejects(completeGoogleOAuth(flow.callback, remote.fetcher), /changed/);
  const saved = await savedAccounts(); assert.equal(saved.length, 1); assert.equal(saved[0].subject, 'racing-subject');
  assert.equal((await execute('SELECT * FROM google_drive_accounts')).rows.length, 0);
});

test('studio callback rejects missing or broader permissions and preserves prior enabled grants', async () => {
  for (const scopes of [null, `openid email ${GOOGLE_SCOPES.gmail}`, `openid email ${GOOGLE_SCOPES.drive} ${GOOGLE_SCOPES.gmail}`]) {
    const flow = await pending(); await assert.rejects(completeGoogleOAuth(flow.callback, provider({ scopes }).fetcher));
    assert.equal((await savedAccounts()).length, 0);
  }
  const id = await account({ calendar: true, gmail: true });
  await execute('UPDATE google_accounts SET calendar_error=?,gmail_error=? WHERE id=?', ['Existing calendar failure', 'Existing mail failure', id]);
  await execute('INSERT INTO google_auto_accounts(account_id,next_due_at,last_attempt_at,failure_count) VALUES(?,?,?,?)', [id, instant + 900000, instant, 2]);
  const scheduleBefore = (await execute('SELECT * FROM google_auto_accounts')).rows;
  const before = await savedAccounts();
  const missing = await pending(); await assert.rejects(completeGoogleOAuth(missing.callback, provider().fetcher), /permissions/);
  assert.deepEqual(await savedAccounts(), before);
  const preserved = await pending();
  const result = await completeGoogleOAuth(preserved.callback, provider({ scopes: `openid email ${GOOGLE_SCOPES.drive} ${GOOGLE_SCOPES.calendar} ${GOOGLE_SCOPES.gmail}` }).fetcher);
  assert.equal(result.accountId, id);
  const saved = (await savedAccounts())[0]; assert.equal(saved.calendar_enabled, 1); assert.equal(saved.gmail_enabled, 1);
  assert.equal(saved.calendar_error, 'Existing calendar failure'); assert.equal(saved.gmail_error, 'Existing mail failure');
  assert.deepEqual((await execute('SELECT * FROM google_auto_accounts')).rows, scheduleBefore);
  assert.equal(decryptGoogleSecret<{ scopes: string[] }>(String(saved.credentials), `account:owner:${id}`).scopes.length, 5);
});

test('studio purpose/capability binding rejects changed state and cannot forge a success redirect', async () => {
  const flow = await pending(); const remote = provider();
  await execute('UPDATE google_oauth_states SET capability=?', ['gmail']);
  await assert.rejects(completeGoogleOAuth(flow.callback, remote.fetcher), /Invalid studio/);
  assert.equal(remote.calls(), 0);
  const arbitrary = await callbackRoute(new Request(`${origin}/api/google/callback?google=connected&flow=studio-connect&code=anything&state=anything`));
  assert.equal(arbitrary.headers.get('location'), `${origin}/studio-connect?retry=1`);
  assert.ok(arbitrary.headers.getSetCookie().filter(value => value.startsWith(`${STUDIO_GOOGLE_RESULT_COOKIE}=`)).every(value => value.includes('Max-Age=0')));
  const denied = await pending();
  const cancelled = await callbackRoute(new Request(denied.callback.url.replace('code=synthetic-code', 'error=access_denied'), { headers: { Cookie: denied.cookie } }));
  assert.equal(cancelled.headers.get('location'), `${origin}/studio-connect`);
  const receipt = cancelled.headers.getSetCookie().find(value => value.startsWith(`${STUDIO_GOOGLE_RESULT_COOKIE}=`))!.split(';')[0].slice(STUDIO_GOOGLE_RESULT_COOKIE.length + 1);
  assert.equal(await readStudioGoogleResult(receipt), 'error');
});

test('public flow is bounded by a forwarding-header-independent rate bucket and active state cap', async () => {
  for (let index = 0; index < 10; index++) assert.equal((await startRoute(request({}, { 'x-forwarded-for': `192.0.2.${index}` }))).status, 200);
  assert.equal((await startRoute(request({}, { 'x-forwarded-for': '192.0.2.250' }))).status, 429);
  assert.equal((await execute('SELECT * FROM google_oauth_states')).rows.length, 10);
  await execute('DELETE FROM auth_attempts');
  for (let index = 0; index < 20; index++) await execute('INSERT INTO google_oauth_states VALUES(?,?,?,?,?,?,?,?,?,?)', [randomBytes(32).toString('hex'), 'owner', 1, 'unused', instant + 600000, 'unused', 'unused', 'drive', null, instant + 600000]);
  assert.equal((await startRoute(request())).status, 429);
  assert.equal((await execute('SELECT * FROM google_oauth_states')).rows.length, 30);
});

test('known owner Gmail cancellation retains its original return page; expired studio binding gets public retry', async () => {
  const owner = new Request(`${origin}/api/google/start`, { headers: { Cookie: `organizer_session=${signSession('owner', 1)}` } });
  const started = await startGoogleOAuth(owner, 'gmail');
  const state = new URL(started.url).searchParams.get('state');
  const callback = new Request(`${origin}/api/google/callback?error=access_denied&state=${state}`, { headers: { Cookie: started.cookie.split(';')[0] } });
  const response = await callbackRoute(callback);
  assert.equal(response.headers.get('location'), `${origin}/?google=error`);
  assert.equal(response.headers.getSetCookie().some(value => value.startsWith(`${STUDIO_GOOGLE_RESULT_COOKIE}=`)), false);
  const expired = await pending(instant - 601000);
  const retry = await callbackRoute(expired.callback);
  assert.equal(retry.headers.get('location'), `${origin}/studio-connect?retry=1`);
  assert.ok(retry.headers.getSetCookie().filter(value => value.startsWith(`${STUDIO_GOOGLE_RESULT_COOKIE}=`)).every(value => value.includes('Max-Age=0')));
});
