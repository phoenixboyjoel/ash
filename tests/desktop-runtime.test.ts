import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { desktopRuntimeRequested, isDesktopRuntime, isLocalAshRuntime, runtimeModeValid, requiresHostedSecurity } from '../src/lib/runtime-mode';
import { assertSameOrigin, clearSessionCookie, requireOwner, sessionCookie, validateAuthConfig } from '../src/lib/auth';
import { validateDatabaseConfig } from '../src/lib/store';
import { daybookAutoEnabled } from '../src/lib/daybook-source';
import { daybookRenewalEnabled } from '../src/lib/daybook-connection';
import { ashMemorySyncEnabled } from '../src/lib/ash-memory-sync';
import { ashMacMemoryReturnEnabled } from '../src/lib/ash-mac-memory-return';
import { ashCatalogEnabled } from '../src/lib/ash-catalog';
import { catalogLocalEnvironment } from '../src/lib/ash-catalog-native';
import { GET as desktopReady } from '../src/app/api/desktop/ready/route';

const secret = 'synthetic-desktop-secret-32-bytes-minimum';
const launchToken = 'a'.repeat(64);
const base = (): NodeJS.ProcessEnv => ({ NODE_ENV: 'production', ASH_DESKTOP_RUNTIME: '1',
  APP_URL: 'http://127.0.0.1:3048', DATABASE_URL: `file:${join(tmpdir(), 'ash-synthetic-desktop.db').replaceAll('\\', '/')}`,
  SESSION_SECRET: secret, ASH_DESKTOP_LAUNCH_TOKEN: launchToken });
const hosts = ['VERCEL', 'NETLIFY', 'CF_PAGES', 'AWS_LAMBDA_FUNCTION_NAME', 'FUNCTIONS_WORKER_RUNTIME',
  'K_SERVICE', 'RENDER', 'RAILWAY_ENVIRONMENT_ID', 'FLY_APP_NAME', 'DYNO'];
const controlled = [...Object.keys(base()), ...hosts, 'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'DATABASE_AUTH_TOKEN'];
async function withEnvironment(values: NodeJS.ProcessEnv, work: () => unknown | Promise<unknown>) {
  const before = Object.fromEntries(controlled.map(key => [key, process.env[key]]));
  for (const key of controlled) delete process.env[key];
  for (const [key, value] of Object.entries(values)) if (value !== undefined) process.env[key] = value;
  try { await work(); }
  finally { for (const key of controlled) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } }
}

test('explicit desktop mode allows the production local backend while retaining auth and file identity', () => {
  const env = base();
  assert.equal(desktopRuntimeRequested(env), true);
  assert.equal(isDesktopRuntime(env), true);
  assert.equal(runtimeModeValid(env), true);
  assert.equal(isLocalAshRuntime(env), true);
  assert.equal(requiresHostedSecurity(env), false);
  assert.equal(validateAuthConfig(env), secret);
  assert.equal(validateDatabaseConfig(env), env.DATABASE_URL);
  for (const APP_URL of ['http://localhost:3048', 'http://[::1]:3048/', 'http://127.0.0.1:3048/']) {
    assert.equal(isDesktopRuntime({ ...env, APP_URL }), true);
  }
});

test('invalid explicit desktop flags fail closed even under development', () => {
  for (const ASH_DESKTOP_RUNTIME of ['', '0', 'true', ' 1', '1 ']) {
    const env: NodeJS.ProcessEnv = { ...base(), NODE_ENV: 'development', ASH_DESKTOP_RUNTIME };
    assert.equal(desktopRuntimeRequested(env), true);
    assert.equal(isDesktopRuntime(env), false);
    assert.equal(isLocalAshRuntime(env), false);
    assert.equal(runtimeModeValid(env), false);
    assert.throws(() => validateAuthConfig(env), /desktop runtime/);
    assert.throws(() => validateDatabaseConfig(env), /desktop runtime/);
  }
});

test('desktop origin rejects public, spoofed, credentialed, non-HTTP and normalized-path input', () => {
  for (const APP_URL of [undefined, '', 'https://127.0.0.1:3048', 'http://public.example',
    'http://127.0.0.1.example:3048', 'http://localhost.:3048', 'http://2130706433:3048', 'http://127.1:3048',
    'http://user:password@127.0.0.1:3048', 'http://127.0.0.1:3048/path', 'http://127.0.0.1:3048/a/..',
    'http://127.0.0.1:3048/?next=anything', 'http://127.0.0.1:3048/#anything', ' http://127.0.0.1:3048']) {
    assert.equal(isDesktopRuntime({ ...base(), APP_URL }), false);
    assert.equal(isLocalAshRuntime({ ...base(), APP_URL }), false);
  }
});

test('desktop mode requires an explicit absolute local database and adequate authentication', () => {
  for (const DATABASE_URL of [undefined, '', 'file:relative.db', 'file:C:relative.db', 'file://server/share/db',
    'file:\\\\server\\share\\db', 'file:///server/share/db', 'file:/tmp/db?cache=shared', 'file:/tmp/db#fragment',
    'file:/tmp/bad\0.db', 'https://database.example', 'libsql://database.example']) {
    assert.equal(isDesktopRuntime({ ...base(), DATABASE_URL }), false);
  }
  for (const SESSION_SECRET of [undefined, '', 'a'.repeat(31)]) assert.equal(isDesktopRuntime({ ...base(), SESSION_SECRET }), false);
  assert.equal(isDesktopRuntime({ ...base(), SESSION_SECRET: 'ä'.repeat(16) }), true);
});

test('hosted platform markers never enable the local desktop allowance', () => {
  for (const key of hosts) {
    assert.equal(isDesktopRuntime({ ...base(), [key]: '1' }), false);
    assert.equal(isLocalAshRuntime({ ...base(), NODE_ENV: 'development', [key]: '1' }), false);
  }
});

test('ordinary hosted production still requires HTTPS and a remote authenticated database', () => {
  const env = { ...base(), ASH_DESKTOP_RUNTIME: undefined };
  assert.equal(isDesktopRuntime(env), false);
  assert.equal(isLocalAshRuntime(env), false);
  assert.equal(requiresHostedSecurity(env), true);
  assert.throws(() => validateAuthConfig(env), /HTTPS/);
  assert.throws(() => validateDatabaseConfig(env), /remote/);
  const hosted = { ...env, APP_URL: 'https://organizer.example', DATABASE_URL: 'libsql://database.example', DATABASE_AUTH_TOKEN: 'synthetic' };
  assert.equal(validateAuthConfig(hosted), secret);
  assert.equal(validateDatabaseConfig(hosted), hosted.DATABASE_URL);
  assert.equal(isLocalAshRuntime({ NODE_ENV: 'development' }), true);
});

test('production desktop enables configured refresh, renewal, catalog and both memory directions without contacting services', () => {
  const env: NodeJS.ProcessEnv = { ...base(), ASH_DAYBOOK_AUTO_REFRESH: '1', ASH_DAYBOOK_AUTO_RENEW: '1',
    ASH_CATALOG_ENABLED: '1', DAYBOOK_SOURCE_URL: 'https://daybook.example',
    DAYBOOK_SOURCE_TOKEN_FILE: join(tmpdir(), 'synthetic-reader-token'),
    ASH_MAC_MEMORY_SYNC: '1', ASH_MAC_MEMORY_RETURN: '1', ASH_MAC_MEMORY_SOURCE_ORIGIN: 'https://daybook.example',
    ASH_MAC_MEMORY_INSTALLATION_ID: '12345678-1234-4234-8234-123456789012', ASH_MAC_SSH_BINARY: join(tmpdir(), 'synthetic-ssh.exe') };
  const checks = [daybookAutoEnabled, daybookRenewalEnabled, ashCatalogEnabled, catalogLocalEnvironment, ashMemorySyncEnabled, ashMacMemoryReturnEnabled];
  for (const check of checks) {
    assert.equal(check(env), true);
    assert.equal(check({ ...env, ASH_DESKTOP_RUNTIME: undefined }), false);
    assert.equal(check({ ...env, ASH_DESKTOP_RUNTIME: 'bad', NODE_ENV: 'development' }), false);
    assert.equal(check({ ...env, VERCEL: '1' }), false);
  }
});

test('desktop cookies remain HttpOnly/Strict and exact-origin mutations are still enforced', async () => {
  await withEnvironment(base(), () => {
    const cookie = sessionCookie('synthetic-token');
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    assert.doesNotMatch(cookie, /; Secure/);
    assert.doesNotMatch(clearSessionCookie(), /; Secure/);
    assert.doesNotThrow(() => assertSameOrigin(new Request('http://127.0.0.1:3048/api/items', { headers: { origin: 'http://127.0.0.1:3048' } })));
    const rejectedHeaders: Record<string, string>[] = [{}, { origin: 'https://evil.example' }, { origin: 'http://127.0.0.1:3048', 'sec-fetch-site': 'cross-site' }];
    for (const headers of rejectedHeaders) {
      assert.throws(() => assertSameOrigin(new Request('http://127.0.0.1:3048/api/items', { headers })), /organizer/);
    }
  });
  await withEnvironment({ ...base(), ASH_DESKTOP_RUNTIME: undefined, APP_URL: 'https://organizer.example' }, () => {
    assert.match(sessionCookie('synthetic-token'), /; Secure/);
    assert.match(clearSessionCookie(), /; Secure/);
  });
});

test('readiness accepts only the launch capability in valid desktop mode and grants no record session', async () => {
  await withEnvironment(base(), async () => {
    const request = new Request('http://127.0.0.1:3048/api/desktop/ready', { headers: { 'x-ash-desktop-token': launchToken } });
    const response = await desktopReady(request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ready: true, app: 'ash-desktop', launchToken });
    await assert.rejects(requireOwner(request), /sign in/);
    for (const supplied of [undefined, 'wrong', 'b'.repeat(64), launchToken + 'x']) {
      const rejected = await desktopReady(new Request(request.url, { headers: supplied ? { 'x-ash-desktop-token': supplied } : {} }));
      assert.equal(rejected.status, 404);
      assert.equal(await rejected.text(), '');
    }
  });
  for (const changes of [{ ASH_DESKTOP_RUNTIME: undefined }, { ASH_DESKTOP_RUNTIME: '0' }, { VERCEL: '1' },
    { ASH_DESKTOP_LAUNCH_TOKEN: undefined }, { ASH_DESKTOP_LAUNCH_TOKEN: 'short' }, { ASH_DESKTOP_LAUNCH_TOKEN: 'a'.repeat(513) }]) {
    await withEnvironment({ ...base(), ...changes }, async () => {
      const response = await desktopReady(new Request('http://127.0.0.1:3048/api/desktop/ready', { headers: { 'x-ash-desktop-token': process.env.ASH_DESKTOP_LAUNCH_TOKEN || launchToken } }));
      assert.equal(response.status, 404);
    });
  }
});
