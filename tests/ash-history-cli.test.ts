import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { runHistoryImport } from '../scripts/ash-history/import';
import { closeDatabase, db } from '../src/lib/store';
import { setupOwner } from '../src/lib/auth';
import { readHistory } from '../src/lib/ash-history-store';

test('CLI preview is read-only; apply preserves exact source and resumes without duplicating conversations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ash-history-cli-'));
  const previous = { ...process.env };
  const origin = 'https://history-fixture.example';
  const environment = { NODE_ENV: 'development', APP_URL: 'http://127.0.0.1:3048', DATABASE_URL: `file:${join(directory, 'personal.db').replaceAll('\\', '/')}`, SESSION_SECRET: 'history-cli-fixture-only-secret-at-least32', SETUP_TOKEN: 'history-cli-test-only-setup-token', DAYBOOK_SOURCE_URL: origin };
  try {
    delete process.env.ASH_DESKTOP_RUNTIME; delete process.env.VERCEL;
    Object.assign(process.env, environment);
    await setupOwner(environment.SETUP_TOKEN, 'history-fixture-password');
    const client = await db();
    await client.batch([
      'CREATE TABLE daybook_source_state(owner_id TEXT PRIMARY KEY,source_origin TEXT)',
      { sql: 'INSERT INTO daybook_source_state VALUES(?,?)', args: ['owner', origin] },
      'CREATE TABLE ash_catalog_keys(owner_id TEXT,source_origin TEXT,source_key TEXT)',
      { sql: 'INSERT INTO ash_catalog_keys VALUES(?,?,?)', args: ['owner', origin, 'desktop:chatgpt:g-p-known'] },
    ], 'write');
    const ownerBefore = JSON.stringify((await client.execute('SELECT * FROM owners')).rows);
    const profile = join(directory, 'environment.mjs');
    await writeFile(profile, `export const personalEnv=${JSON.stringify(environment)};`);
    const id = 'a914350e-de25-478c-b14a-e702e920ce32';
    const raw = JSON.stringify([{ id, title: 'A fixture conversation', project_id: 'g-p-known', current_node: 'visible', mapping: {
      hidden: { parent: null, message: { author: { role: 'assistant' }, channel: 'analysis', content: { parts: ['omitted-fixture-internal'] } } },
      visible: { parent: 'hidden', message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['Visible fixture text'] } } },
    } }]);
    const file = join(directory, 'conversations.json'); await writeFile(file, raw);
    const output: string[] = [];
    await runHistoryImport(['--input', file], value => output.push(value), profile);
    assert.equal(JSON.parse(output.at(-1)!).mode, 'preview');
    assert.equal((await client.execute("SELECT name FROM sqlite_master WHERE name='ash_history_current'")).rows.length, 0);
    assert.equal((await readdir(directory)).includes('history-sources'), false);
    await runHistoryImport(['--input', directory, '--apply'], value => output.push(value), profile);
    assert.equal(JSON.parse(output.at(-1)!).imported, 1);
    assert.equal(JSON.parse(output.at(-1)!).completeHistoryVerified, false);
    const sources = await readdir(join(directory, 'history-sources'));
    assert.equal(sources.length, 1);
    assert.equal(await readFile(join(directory, 'history-sources', sources[0]), 'utf8'), raw);
    const saved = await readHistory(origin, id);
    assert.equal(saved?.nodes[1].text, 'Visible fixture text');
    assert.doesNotMatch(JSON.stringify(saved), /omitted-fixture-internal/);
    await runHistoryImport(['--input', file, '--apply'], value => output.push(value), profile);
    assert.equal(JSON.parse(output.at(-1)!).unchanged, 1);
    assert.equal(JSON.parse(output.at(-1)!).imported, 0);
    assert.equal((await readdir(join(directory, 'history-sources'))).length, 1);
    assert.equal(JSON.stringify((await (await db()).execute('SELECT * FROM owners')).rows), ownerBefore);
    assert.equal((await (await db()).execute('SELECT * FROM items')).rows.length, 0, 'Backfill does not create notes or tasks');
    assert.doesNotMatch(output.join(''), /fixture conversation|Visible fixture|omitted-fixture|password|secret/);
  } finally {
    closeDatabase();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
