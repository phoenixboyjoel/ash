import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { hasDesktopAccess } from '../src/lib/desktop-access';
import { requireOwner, sessionCookie, signSession } from '../src/lib/auth';
import { closeDatabase, createItem, execute } from '../src/lib/store';
import { GET as authStatus } from '../src/app/api/auth/status/route';
import { GET as getItems, POST as postItem } from '../src/app/api/items/route';

const access = 'a'.repeat(64), launch = 'b'.repeat(64), stale = 'c'.repeat(64);
const origin = 'http://127.0.0.1:3048';
const hostedMarkers = ['VERCEL', 'NETLIFY', 'CF_PAGES', 'AWS_LAMBDA_FUNCTION_NAME', 'FUNCTIONS_WORKER_RUNTIME',
  'K_SERVICE', 'RENDER', 'RAILWAY_ENVIRONMENT_ID', 'FLY_APP_NAME', 'DYNO'];
const controlled = ['NODE_ENV', 'DATABASE_URL', 'SESSION_SECRET', 'APP_URL', 'ASH_DESKTOP_RUNTIME',
  'ASH_DESKTOP_ACCESS_TOKEN', 'ASH_DESKTOP_LAUNCH_TOKEN', ...hostedMarkers];
const previous = Object.fromEntries(controlled.map(key => [key, process.env[key]]));
let directory: string;
let desktop: NodeJS.ProcessEnv;
before(() => {
  directory = mkdtempSync(join(tmpdir(), 'ash-desktop-access-'));
  desktop = { NODE_ENV: 'production', DATABASE_URL: `file:${join(directory, 'owner.db').replaceAll('\\', '/')}`,
    SESSION_SECRET: 'synthetic-only-desktop-session-secret-32bytes', APP_URL: origin,
    ASH_DESKTOP_RUNTIME: '1', ASH_DESKTOP_ACCESS_TOKEN: access, ASH_DESKTOP_LAUNCH_TOKEN: launch };
  for (const key of controlled) delete process.env[key];
  Object.assign(process.env, desktop);
});
after(async () => {
  closeDatabase();
  for (const key of controlled) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  assert.equal(resolve(directory, '..'), resolve(tmpdir()));
  assert.match(directory.split(/[\\/]/).at(-1)!, /^ash-desktop-access-/);
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function request(path = '/api/items', headers: Record<string, string> = {}) {
  return new Request(origin + path, { headers: { 'x-ash-desktop-access': access, ...headers } });
}

test('the native capability authenticates only bounded API requests at the exact desktop origin', () => {
  assert.equal(hasDesktopAccess(request(), desktop), true);
  assert.equal(hasDesktopAccess(request('/api/items?kind=task', { origin, 'sec-fetch-site': 'same-origin' }), desktop), true);
  for (const path of ['/', '/daybook', '/api', '/apix/items']) assert.equal(hasDesktopAccess(request(path), desktop), false);
  for (const url of ['http://localhost:3048/api/items', 'http://127.0.0.1:3049/api/items', 'http://127.0.0.1.example/api/items',
    'https://127.0.0.1:3048/api/items', 'https://example.com/api/items', origin + '/api/items#private']) {
    assert.equal(hasDesktopAccess(new Request(url, { headers: { 'x-ash-desktop-access': access } }), desktop), false);
  }
  // Exercise the raw URL defense separately from Request's standards-based URL normalization.
  for (const url of ['http://2130706433:3048/api/items', 'http://127.1:3048/api/items', ' http://127.0.0.1:3048/api/items',
    origin + '/api/../daybook', origin + '/api\\items']) {
    assert.equal(hasDesktopAccess({ url, headers: request().headers } as Request, desktop), false);
  }
  const rejectedOrigins: Record<string, string>[] = [{ origin: 'https://foreign.example' }, { origin: 'null' }, { origin: origin + '/' },
    { origin, 'sec-fetch-site': 'cross-site' }];
  for (const headers of rejectedOrigins) assert.equal(hasDesktopAccess(request('/api/items', headers), desktop), false);
});

test('missing, stale, malformed and readiness capabilities never grant desktop access', () => {
  assert.equal(hasDesktopAccess(new Request(origin + '/api/items'), desktop), false);
  for (const value of ['', 'short', stale, launch, access + 'a', 'g'.repeat(64), access + ', ' + access]) {
    assert.equal(hasDesktopAccess(request('/api/items', { 'x-ash-desktop-access': value }), desktop), false);
  }
  for (const value of [undefined, '', 'short', 'g'.repeat(64), access + 'a', launch]) {
    assert.equal(hasDesktopAccess(request(), { ...desktop, ASH_DESKTOP_ACCESS_TOKEN: value }), false);
  }
  assert.equal(hasDesktopAccess(request(), { ...desktop, ASH_DESKTOP_ACCESS_TOKEN: stale }), false, 'a previous app launch loses access');
  assert.equal(hasDesktopAccess(new Request(origin + '/api/items', { headers: { 'x-ash-desktop-token': launch } }), desktop), false);
});

test('real NextRequest keeps exact original loopback identity despite its normalized public URL', () => {
  const headers = { host: '127.0.0.1:3048', 'x-ash-desktop-access': access };
  const native = new NextRequest(origin + '/api/auth/status', { headers });
  assert.equal(new URL(native.url).hostname, 'localhost', 'fixture exercises Next loopback normalization');
  assert.equal(hasDesktopAccess(native, desktop), true);
  for (const url of ['http://localhost:3048/api/items', 'http://127.0.0.2:3048/api/items',
    'http://[::1]:3048/api/items', 'http://127.0.0.1:3049/api/items', 'https://foreign.example/api/items']) {
    const spoofed = new NextRequest(url, { headers: { ...headers, 'x-forwarded-host': '127.0.0.1:3048',
      'x-forwarded-proto': 'http', forwarded: 'host=127.0.0.1:3048;proto=http' } });
    assert.equal(hasDesktopAccess(spoofed, desktop), false, 'headers cannot make a different original URL trusted');
  }
  const rejectedHeaders: Record<string, string>[] = [{ origin: 'https://foreign.example' }, { 'sec-fetch-site': 'cross-site' },
    { 'x-ash-desktop-access': launch }, { 'x-ash-desktop-access': stale }];
  for (const extra of rejectedHeaders) {
    assert.equal(hasDesktopAccess(new NextRequest(origin + '/api/items', { headers: { ...headers, ...extra } }), desktop), false);
  }
  assert.equal(hasDesktopAccess({ url: origin + '/api/items', headers: native.headers } as Request, desktop), false,
    'unsupported request wrappers fail closed');
});

test('native NextRequest authentication leaves POST bodies untouched and usable by the route', async () => {
  const body = { kind: 'note', title: 'Synthetic body preserved' };
  const native = new NextRequest(origin + '/api/items', { method: 'POST', headers: {
    host: '127.0.0.1:3048', origin, 'x-ash-desktop-access': access, 'content-type': 'application/json',
  }, body: JSON.stringify(body) });
  assert.equal(hasDesktopAccess(native, desktop), true);
  assert.equal(native.bodyUsed, false);
  assert.equal(hasDesktopAccess(native, desktop), true);
  assert.deepEqual(await native.json(), body);
});

test('hosted, ordinary local and malformed desktop runtime configurations cannot use the capability', () => {
  for (const patch of [{ ASH_DESKTOP_RUNTIME: undefined }, { ASH_DESKTOP_RUNTIME: 'true' }, { ASH_DESKTOP_RUNTIME: '0' },
    { SESSION_SECRET: 'short' }, { DATABASE_URL: 'file:relative.db' }, { DATABASE_URL: 'libsql://database.example' },
    { APP_URL: 'https://example.com' }, { APP_URL: origin + '/api' }, ...hostedMarkers.map(key => ({ [key]: '1' }))]) {
    assert.equal(hasDesktopAccess(request(), { ...desktop, ...patch }), false);
  }
});

test('a valid capability cannot create an owner or turn an empty workspace into an authenticated one', async () => {
  await assert.rejects(requireOwner(request()), /existing workspace owner/);
  const response = await authStatus(request('/api/auth/status'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticated: false, setupRequired: true, desktopAccess: false });
  assert.equal((await execute('SELECT COUNT(*) AS count FROM owners')).rows[0].count, 0);
});

test('native requests use the existing owner without changing records, password or session version', async () => {
  await execute('INSERT INTO owners(id, password_hash, session_version, created_at) VALUES(?, ?, ?, ?)',
    ['owner', 'synthetic-existing-password-hash', 8, '2026-01-01T00:00:00.000Z']);
  const record = await createItem({ kind: 'note', title: 'Synthetic saved note', rawText: 'Existing capture' });
  const before = JSON.stringify((await execute('SELECT * FROM owners')).rows);
  assert.equal(await requireOwner(request()), 'owner');
  const response = await getItems(request());
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).items, [record]);
  assert.equal(JSON.stringify((await execute('SELECT * FROM owners')).rows), before);
  const expiredCookie = sessionCookie(signSession('owner', 7, 0));
  assert.equal(await requireOwner(request('/api/items', { cookie: expiredCookie })), 'owner', 'old or expired browser cookies cannot interrupt native access');
  assert.equal((await getItems(new Request(origin + '/api/items'))).status, 401, 'the listener stays private to ordinary browsers');
  assert.equal((await getItems(request('/api/items', { 'x-ash-desktop-access': stale }))).status, 401);
});

test('auth status exposes only the desktop access flag and never a secret or reusable cookie', async () => {
  const response = await authStatus(new NextRequest(origin + '/api/auth/status', {
    headers: { host: '127.0.0.1:3048', 'x-ash-desktop-access': access },
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  assert.equal(response.headers.get('set-cookie'), null);
  const body = await response.text();
  assert.deepEqual(JSON.parse(body), { authenticated: true, setupRequired: false, desktopAccess: true });
  for (const secret of [access, launch, desktop.SESSION_SECRET!]) assert.equal(body.includes(secret), false);
  const browser = await authStatus(new Request(origin + '/api/auth/status', { headers: { cookie: sessionCookie(signSession('owner', 8)) } }));
  assert.deepEqual(await browser.json(), { authenticated: true, setupRequired: false, desktopAccess: false });
  const anonymous = await authStatus(new Request(origin + '/api/auth/status'));
  assert.deepEqual(await anonymous.json(), { authenticated: false, setupRequired: false, desktopAccess: false });
});

test('desktop authentication retains same-origin mutation enforcement', async () => {
  const originalCount = (await execute('SELECT COUNT(*) AS count FROM items')).rows[0].count;
  const rejected = await postItem(new Request(origin + '/api/items', { method: 'POST', headers: {
    'x-ash-desktop-access': access, 'content-type': 'application/json',
  }, body: JSON.stringify({ kind: 'note', title: 'Must not save' }) }));
  assert.equal(rejected.status, 403);
  assert.equal((await execute('SELECT COUNT(*) AS count FROM items')).rows[0].count, originalCount);
  const accepted = await postItem(new Request(origin + '/api/items', { method: 'POST', headers: {
    'x-ash-desktop-access': access, 'content-type': 'application/json', origin,
  }, body: JSON.stringify({ kind: 'note', title: 'Synthetic native save' }) }));
  assert.equal(accepted.status, 201);
});
