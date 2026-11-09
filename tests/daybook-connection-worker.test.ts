import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createDaybookRenewalWorker } from '../src/lib/daybook-connection-auto';
import { createDaybookConnectionStatusHandler } from '../src/lib/daybook-connection-http';
import { setupOwner, sessionCookie } from '../src/lib/auth';
import { closeDatabase } from '../src/lib/store';

const old = { ...process.env }; let directory: string; let cookie: string;
before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ash-renew-worker-'));
  Object.assign(process.env, { NODE_ENV: 'development', APP_URL: 'http://localhost:3047',
    DATABASE_URL: `file:${join(directory, 'worker.db').replaceAll('\\', '/')}`,
    SESSION_SECRET: 'renewal-worker-test-session-secret-at-least32', SETUP_TOKEN: 'renewal-worker-test-setup' });
  delete process.env.VERCEL; delete process.env.DATABASE_AUTH_TOKEN; delete process.env.TURSO_AUTH_TOKEN;
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'renewal-worker-test-password'));
});
after(async () => {
  closeDatabase();
  for (const key of ['NODE_ENV','APP_URL','DATABASE_URL','SESSION_SECRET','SETUP_TOKEN','VERCEL','DATABASE_AUTH_TOKEN','TURSO_AUTH_TOKEN']) {
    if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
  }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('renewal worker starts without a browser or snapshot worker and does not overlap scheduled work', async () => {
  let calls = 0; let schedules = 0; let finish!: () => void; let callback!: () => void;
  const worker = createDaybookRenewalWorker({ enabled: () => true,
    tick: async () => { calls++; if (calls === 1) await new Promise<void>(resolve => { finish = resolve; }); },
    schedule: cb => { schedules++; callback = cb; return { unref() {} }; }, clear: () => {} });
  worker.start(); worker.start(); callback(); const waiting = worker.runNow();
  assert.equal(calls, 1); assert.equal(schedules, 1); finish(); await waiting;
  await worker.runNow(); assert.equal(calls, 2);
  worker.stop(); callback(); await worker.runNow(); assert.equal(calls, 2);
});

test('renewal worker respects disabled state and contains failures without logging private diagnostics', async () => {
  let enabled = false; let calls = 0; let schedules = 0; let errors = 0;
  const worker = createDaybookRenewalWorker({ enabled: () => enabled, tick: async () => { calls++; throw new Error('private'); },
    onError: () => { errors++; }, schedule: () => { schedules++; return {}; }, clear: () => {} });
  worker.start(); await worker.runNow(); assert.equal(calls, 0); assert.equal(schedules, 0);
  enabled = true; await worker.runNow(); await worker.runNow(); assert.equal(calls, 2); assert.equal(errors, 2); worker.stop();
});

test('connection status authenticates before reading and returns private non-cacheable metadata only', async () => {
  let reads = 0;
  const handler = createDaybookConnectionStatusHandler(async owner => { assert.equal(owner, 'owner'); reads++; return {
    enabled: true, active: true, lastHeartbeatAt: '2026-10-22T12:00:00.000Z', connections: [] }; });
  assert.equal((await handler(new Request('http://localhost:3047/api/daybook/connection'))).status, 401); assert.equal(reads, 0);
  const response = await handler(new Request('http://localhost:3047/api/daybook/connection', { headers: { cookie } }));
  assert.equal(response.status, 200); assert.equal(reads, 1);
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  assert.deepEqual(await response.json(), { enabled: true, active: true, lastHeartbeatAt: '2026-10-22T12:00:00.000Z', connections: [] });
});
