import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createAshMemoryVaultStatusHandler } from '../src/lib/ash-memory-vault-http';
import { createAshMemoryVaultWorker } from '../src/lib/ash-memory-vault-auto';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { closeDatabase } from '../src/lib/store';

const original = { ...process.env }, app = 'http://127.0.0.1:3048';
let directory: string, cookie: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-vault-http-'));
  Object.assign(process.env, { NODE_ENV: 'development', APP_URL: app, DATABASE_URL: `file:${join(directory, 'test.db').replaceAll('\\', '/')}`,
    SESSION_SECRET: 'synthetic-vault-status-session-secret-long-enough', SETUP_TOKEN: 'synthetic-vault-status-setup' });
  delete process.env.ASH_DESKTOP_RUNTIME; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'synthetic-vault-status-password'));
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});
test('vault status requires authentication before touching worker state', async () => {
  let reads = 0;
  const handler = createAshMemoryVaultStatusHandler({ status: async () => { reads++; throw new Error('must not read'); } });
  assert.equal((await handler(new Request(app + '/api/daybook/memory/vault'))).status, 401);
  assert.equal(reads, 0);
});
test('vault status refuses hosted or non-local environment before reading worker state', async () => {
  let reads = 0;
  const environments: NodeJS.ProcessEnv[] = [{ NODE_ENV: 'production', APP_URL: app }, { NODE_ENV: 'development', APP_URL: 'https://public.example' }];
  for (const env of environments) {
    const handler = createAshMemoryVaultStatusHandler({ env: () => env, status: async () => { reads++; throw new Error('must not read'); } });
    assert.equal((await handler(new Request(app + '/api/daybook/memory/vault', { headers: { cookie } }))).status, 503);
  }
  assert.equal(reads, 0);
});
test('authenticated vault status only observes the saved outcome', async () => {
  let reads = 0;
  const saved = { enabled: true, state: 'waiting' as const, lastAttemptAt: null, lastSuccessAt: null, lastHeartbeatAt: null,
    lastImported: 0, lastExported: 0, conflictCount: 0, pendingCount: 0 };
  const handler = createAshMemoryVaultStatusHandler({ status: async owner => { assert.equal(owner, 'owner'); reads++; return saved; } });
  const response = await handler(new Request(app + '/api/daybook/memory/vault', { headers: { cookie } }));
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), saved); assert.equal(reads, 1);
});
test('app-owned vault timer starts once, skips overlap, and stops without a browser', async () => {
  let ticks = 0, scheduled = 0, cleared = 0, callback: (() => void) | undefined, finish: (() => void) | undefined;
  const worker = createAshMemoryVaultWorker({ enabled: () => true,
    tick: async () => { ticks++; await new Promise<void>(resolve => { finish = resolve; }); },
    schedule: (cb, ms) => { assert.equal(ms, 30_000); callback = cb; scheduled++; return {}; }, clear: () => { cleared++; } });
  worker.start(); worker.start(); callback!();
  assert.equal(ticks, 1); assert.equal(scheduled, 1);
  finish!(); await worker.runNow(); worker.stop(); callback!();
  assert.equal(ticks, 1); assert.equal(cleared, 1);
});
