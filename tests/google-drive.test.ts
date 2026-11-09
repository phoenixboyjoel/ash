import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { signSession } from '../src/lib/auth';
import { closeDatabase, execute } from '../src/lib/store';
import { completeGoogleOAuth, disconnectGoogle, encryptGoogleSecret, ensureGoogleTables, getGoogleStatus, GOOGLE_SCOPES, readGoogleDrive, runGoogleAutoSync, startGoogleOAuth, syncGoogle } from '../src/lib/google';
import { fetchDriveMetadata } from '../src/lib/google-drive';
import { readDesktopSnapshot } from '../src/lib/daybook-desktop';
import { GET as driveRoute } from '../src/app/api/google/drive/route';
import { POST as startRoute } from '../src/app/api/google/start/route';

const directory = mkdtempSync(join(tmpdir(), 'ash-google-drive-'));
const previousEnv = { ...process.env };
const origin = 'https://organizer.example.test';
const now = new Date();
const email = 'studio@example.test';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const request = (path: string, body?: unknown) => new Request(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers: {
  Origin: origin, Cookie: `organizer_session=${signSession('owner', 1)}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const sourceFile = (id: string, overrides = {}) => ({ id, name: `File ${id}`, mimeType: 'application/vnd.google-apps.document', modifiedTime: now.toISOString(),
  webViewLink: `https://docs.google.com/document/d/${id}/edit`, parents: ['parent-folder'], starred: false, ...overrides });

before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: `file:${join(directory, 'drive.db').replaceAll('\\', '/')}`, APP_URL: origin,
    SESSION_SECRET: 'test-session-secret-that-is-long-enough', GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
    INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString('base64'), GOOGLE_AUTO_SYNC_ENABLED: 'true', CRON_SECRET: randomBytes(32).toString('hex') });
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,1,?)', ['owner', 'unused-test-hash', now.toISOString()]);
  await ensureGoogleTables();
});
beforeEach(async () => {
  for (const table of ['google_drive_files', 'google_drive_accounts', 'google_accounts', 'google_sync_locks', 'google_auto_accounts', 'google_auto_runs', 'google_oauth_states']) await execute(`DELETE FROM ${table}`);
  await execute('UPDATE google_auto_control SET lease_token=NULL,lease_expires_at=0,last_attempt_at=NULL,last_success_at=NULL,last_error=NULL,last_scheduled_check_at=NULL');
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function account() {
  const id = randomUUID();
  await execute('INSERT INTO google_accounts(id,owner_id,subject,email,credentials) VALUES(?,?,?,?,?)', [id, 'owner', id, email,
    encryptGoogleSecret({ accessToken: 'private-access', refreshToken: 'private-refresh', expiresAt: now.getTime() + 86400000, scopes: [GOOGLE_SCOPES.drive] }, `account:owner:${id}`)]);
  await execute('INSERT INTO google_drive_accounts(account_id,enabled) VALUES(?,1)', [id]); return id;
}
async function connect(identityEmail: string, scopes: string = GOOGLE_SCOPES.drive) {
  const started = await startGoogleOAuth(request('/api/google/start'), 'drive', undefined, now.getTime(), email);
  const auth = new URL(started.url);
  assert.equal(auth.searchParams.get('login_hint'), email);
  assert.equal(auth.searchParams.get('scope'), `openid email ${GOOGLE_SCOPES.drive}`);
  const callback = new Request(`${origin}/api/google/callback?state=${auth.searchParams.get('state')}&code=test-code`, { headers: { Cookie: started.cookie.split(';')[0] } });
  return completeGoogleOAuth(callback, async input => String(input).includes('/token')
    ? json({ access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600, scope: `openid email ${scopes}` })
    : json({ sub: 'studio-subject', email: identityEmail, email_verified: true }), now.getTime());
}

test('Drive consent pins verified account email, requests metadata only, and never changes a different account', async () => {
  await assert.rejects(connect('personal@example.test'), /different Google email/);
  assert.equal((await getGoogleStatus()).accounts.length, 0);
  await assert.rejects(connect(email, GOOGLE_SCOPES.gmail), /permission was not granted/);
  const result = await connect(email);
  const status = await getGoogleStatus();
  assert.equal(status.accounts[0].id, result.accountId);
  assert.equal(status.accounts[0].email, email);
  assert.equal(status.accounts[0].driveEnabled, true);
  assert.equal(status.accounts[0].calendarEnabled, false);
  assert.equal(status.accounts[0].gmailEnabled, false);
  assert.equal(status.accounts[0].driveLastSyncedAt, null);
  assert.equal(JSON.stringify(status).includes('private-access'), false);
});

test('Drive routes require owner access and same-origin consent; expected email is validated', async () => {
  assert.equal((await driveRoute(new Request(`${origin}/api/google/drive`))).status, 401);
  assert.equal((await driveRoute(request('/api/google/drive'))).status, 200);
  const cross = new Request(`${origin}/api/google/start`, { method: 'POST', headers: { Origin: 'https://evil.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ capability: 'drive', expectedEmail: email }) });
  assert.equal((await startRoute(cross)).status, 403);
  assert.equal((await startRoute(request('/api/google/start', { capability: 'drive', expectedEmail: 'not-an-email' }))).status, 400);
  const started = await startRoute(request('/api/google/start', { capability: 'drive', expectedEmail: email }));
  assert.equal(started.status, 200);
  assert.equal(new URL((await started.json()).url).searchParams.get('login_hint'), email);
});

test('Drive pagination saves only allowlisted metadata and records exact account and coverage', async () => {
  const id = await account(); let calls = 0;
  const result = await syncGoogle('owner', id, { now, fetcher: async (input, init) => {
    calls++; const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, 'https://www.googleapis.com/drive/v3/files');
    assert.equal(url.searchParams.get('corpora'), 'user'); assert.equal(url.searchParams.get('q'), 'trashed = false');
    assert.equal(url.searchParams.get('alt'), null); assert.equal(init?.method, undefined);
    assert.equal(url.searchParams.get('fields')?.includes('description'), false);
    return url.searchParams.has('pageToken') ? json({ files: [sourceFile('slides', { mimeType: 'application/vnd.google-apps.presentation', webViewLink: 'https://attacker.example/' })] })
      : json({ files: [sourceFile('doc', { description: 'must-not-store', content: 'secret-content', accessToken: 'must-not-store' })], nextPageToken: 'page-two', incompleteSearch: false });
  } });
  assert.equal(calls, 2); assert.equal(result.syncedAccounts, 1); assert.equal(result.importedNotes, 0);
  const saved = await readGoogleDrive('owner', now.getTime());
  assert.equal(saved.accounts[0].coverage, 'complete_user_corpus'); assert.equal(saved.accounts[0].fileCount, 2);
  assert.equal(saved.accounts[0].lastSuccessAt, now.toISOString()); assert.equal(saved.accounts[0].stale, false);
  assert.ok(saved.files.every(f => f.accountId === id && f.accountEmail === email));
  assert.equal(saved.files.find(f => f.id === 'slides')?.webViewLink, '');
  assert.equal(JSON.stringify(saved).includes('must-not-store'), false);
  assert.equal(JSON.stringify(saved).includes('secret-content'), false);
  assert.equal(JSON.stringify(saved).includes('private-access'), false);
  const snapshot = await readDesktopSnapshot('owner', now.getTime());
  assert.deepEqual(snapshot.drive, saved);
});

test('failed later pages and incomplete searches retain previous files and success timestamp with explicit stale error', async () => {
  const id = await account();
  await syncGoogle('owner', id, { now, fetcher: async () => json({ files: [sourceFile('previous')] }) });
  const before = await readGoogleDrive();
  const later = new Date(now.getTime() + 60000);
  const result = await syncGoogle('owner', id, { now: later, fetcher: async input => new URL(String(input)).searchParams.has('pageToken')
    ? json({ error: 'provider-private-body' }, 500) : json({ files: [sourceFile('partial')], nextPageToken: 'broken' }) });
  assert.equal(result.syncedAccounts, 0);
  let saved = await readGoogleDrive(); assert.deepEqual(saved.files, before.files);
  assert.equal(saved.accounts[0].lastSuccessAt, before.accounts[0].lastSuccessAt);
  assert.equal(saved.accounts[0].lastAttemptAt, later.toISOString()); assert.equal(saved.accounts[0].stale, true);
  assert.equal(JSON.stringify(result).includes('provider-private-body'), false);
  await syncGoogle('owner', id, { now: later, fetcher: async () => json({ files: [], incompleteSearch: true }) });
  saved = await readGoogleDrive(); assert.deepEqual(saved.files, before.files); assert.match(saved.accounts[0].error!, /whole selected Drive collection/);
});

test('repeated page tokens, duplicate identities, invalid shapes and page limits cannot become successful partial listings', async () => {
  const identity = { id: randomUUID(), email };
  await assert.rejects(fetchDriveMetadata(identity, async () => ({ files: [], nextPageToken: 'repeat' })), /incomplete metadata/);
  let pages = 0;
  await assert.rejects(fetchDriveMetadata(identity, async () => ({ files: [sourceFile('same')], nextPageToken: String(++pages) })), /changed while/);
  await assert.rejects(fetchDriveMetadata(identity, async () => ({ files: [{ id: 'missing-name' }] })), /incomplete metadata/);
  pages = 0;
  await assert.rejects(fetchDriveMetadata(identity, async () => ({ files: [], nextPageToken: String(++pages) })), /page limit/);
  assert.equal(pages, 20);
});

test('existing automatic scheduler includes Drive-only accounts and prevents duplicate due work', async () => {
  await account(); let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return json({ files: [] }); };
  const first = await runGoogleAutoSync('owner', 'cron', { now, fetcher });
  assert.equal(first.ran, true); assert.equal(first.attemptedAccounts, 1); assert.equal(first.syncedAccounts, 1); assert.equal(first.failedAccounts, 0);
  const again = await runGoogleAutoSync('owner', 'cron', { now, fetcher });
  assert.equal(again.reason, 'not_due'); assert.equal(calls, 1);
  const saved = await readGoogleDrive(); assert.equal(saved.accounts[0].coverage, 'complete_user_corpus'); assert.equal(saved.accounts[0].fileCount, 0);
});

test('disconnect during a provider read cannot resurrect Drive metadata or connection state', async () => {
  const id = await account(); let begin!: () => void; let release!: () => void;
  const entered = new Promise<void>(resolve => { begin = resolve; }); const waiting = new Promise<void>(resolve => { release = resolve; });
  const pending = syncGoogle('owner', id, { now, fetcher: async () => { begin(); await waiting; return json({ files: [sourceFile('late')] }); } });
  await entered; await disconnectGoogle(id); release();
  const result = await pending; assert.equal(result.syncedAccounts, 0);
  assert.deepEqual((await readGoogleDrive()).files, []); assert.deepEqual((await readGoogleDrive()).accounts, []);
});


test('a damaged saved coverage count is not reported as a complete file list', async () => {
  const id = await account();
  await syncGoogle('owner', id, { now, fetcher: async () => json({ files: [sourceFile('saved')] }) });
  await execute('DELETE FROM google_drive_files WHERE account_id=?', [id]);
  await assert.rejects(readGoogleDrive(), /coverage does not match/);
  await assert.rejects(readDesktopSnapshot('owner'), /coverage does not match/);
});
