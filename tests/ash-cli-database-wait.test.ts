import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { closeDatabase, configureCliDatabaseWait, db } from '../src/lib/store';

test('simultaneous CLI statements all retain the connection-local SQLite busy wait', async () => {
  const original = { ...process.env };
  const root = await mkdtemp(path.join(os.tmpdir(), 'ash-cli-wait-'));
  try {
    closeDatabase();
    Object.assign(process.env, { NODE_ENV: 'production', ASH_DESKTOP_RUNTIME: '1',
      DATABASE_URL: 'file:' + path.join(root, 'synthetic.db').replaceAll('\\', '/'),
      SESSION_SECRET: 'synthetic-local-cli-test-secret-at-least-32-characters', APP_URL: 'http://127.0.0.1:3048' });
    configureCliDatabaseWait();
    const client = await db();
    const results = await Promise.all(Array.from({ length: 8 }, () => client.execute('PRAGMA busy_timeout')));
    for (const result of results) assert.equal(Number(result.rows[0].timeout), 5000);
    assert.throws(() => configureCliDatabaseWait(), /fresh local desktop connection/);
  } finally {
    closeDatabase();
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
