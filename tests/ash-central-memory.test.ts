import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateCentralConfig, invokeCentral } from '../scripts/ash-server/central-client.mjs';
import { validateCentralRequest } from '../scripts/ash-server/central-command';
import { db, closeDatabase, itemSchema } from '../src/lib/store';
import { publishAshMemoryVault, readAshMemoryVaultNote } from '../src/lib/ash-memory-vault';
import { runAshMemoryEntrypoint } from '../scripts/ash-memory/cli';
import type { AshMemorySnapshot } from '../src/lib/ash-memory-snapshot';

const config = {
  version: 1, enabled: true,
  sshBinary: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe', sshHost: 'macmini-ai', lanHost: '192.168.0.244',
  remoteRoot: '/Users/joelzachary/.ash/server/current', remoteNode: '/opt/homebrew/bin/node',
};

test('central config refuses overrides of the pinned host, runner or executable', () => {
  assert.ok(validateCentralConfig({ ...config, desktopToken: 'controller-owned' }));
  for (const override of [{ sshHost: '-oProxyCommand=bad' }, { lanHost: '127.0.0.1' }, { remoteRoot: '/tmp' },
    { remoteNode: '/bin/sh' }, { sshBinary: 'ssh.exe' }]) assert.throws(() => validateCentralConfig({ ...config, ...override }));
});

test('transport uses fixed pinned SSH argv, bounded stdin and no local fallback', () => {
  let calls = 0;
  const request = { kind: 'context', mode: 'context', input: { query: 'hello; $HOME' } };
  const result = invokeCentral(config, request, (file, args, options) => {
    calls++;
    assert.equal(file, config.sshBinary);
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    assert.ok(args.includes('BatchMode=yes'));
    assert.ok(args.includes('Hostname=192.168.0.244'));
    assert.ok(args.includes('macmini-ai'));
    assert.doesNotMatch(args.join(' '), /hello;/);
    assert.equal(options.timeout, 15000);
    assert.deepEqual(JSON.parse(options.input), request);
    return { status: 0, stdout: JSON.stringify({ code: 0, stdout: '{"available":true}', stderr: '' }) };
  });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { available: true });
  assert.throws(() => invokeCentral(config, request, () => ({ status: 255, stdout: '' })));
  assert.equal(calls, 1);
});

test('Mac handler refuses arbitrary commands, paths and profile overrides before dispatch', () => {
  assert.deepEqual(validateCentralRequest({ kind: 'ash-cli', args: ['projects', '--query', 'hello'] }),
    { kind: 'ash-cli', args: ['projects', '--query', 'hello'] });
  for (const request of [ { kind: 'ash-cli', args: ['shell', 'id'] }, { kind: 'ash-cli', args: ['status', '--environment', '/tmp/evil'] },
    { kind: 'memory-cli', command: 'sync', vault: '/tmp' }, { kind: 'memory-cli', command: 'remember', sourceIdentity: '/tmp/body.md', text: 'x' },
    { kind: 'context', mode: 'context', input: { query: 'hello' }, environment: '/tmp/evil' },
    { kind: 'memory-cli', command: 'apply', file: '../x.md', note: {} } ]) assert.throws(() => validateCentralRequest(request));
});

test('installed central config plus SSH failure never opens a valid retired PC profile', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ash-central-outage-'));
  try {
    await mkdir(path.join(root, '.ash-desktop'));
    // An intentionally unavailable executable, not a live SSH attempt. The legacy profile is executable poison.
    await writeFile(path.join(root, '.ash-desktop', 'mac-server.json'), JSON.stringify({ ...config, sshBinary: 'Z:\\Windows\\System32\\OpenSSH\\ssh.exe' }));
    const poison = path.join(root, 'legacy.mjs'), marker = path.join(root, 'legacy-ran');
    await writeFile(poison, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'legacy');`);
    await writeFile(path.join(root, '.ash-desktop', 'desktop-profile.json'), JSON.stringify({ version: 1, workingDirectory: root, environmentModule: poison }));
    const env = { ...process.env, HOME: root, USERPROFILE: root, NODE_NO_WARNINGS: '1' };
    const hook = spawnSync(process.execPath, ['scripts/ash-memory/agent-hook.mjs', 'context'], { env, input: '{"query":"test"}', encoding: 'utf8' });
    assert.equal(hook.status, 1); assert.equal(JSON.parse(hook.stdout).available, false);
    const cli = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ash-cli/main.ts', 'status'], { env, encoding: 'utf8' });
    assert.equal(cli.status, 1); assert.match(cli.stderr, /central_unavailable/);
    const memory = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ash-memory/cli.ts', 'status'], { env, encoding: 'utf8' });
    assert.equal(memory.status, 1); assert.match(memory.stderr, /central_unavailable/);
    await assert.rejects(readFile(marker));
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test('durable retirement marker blocks all entrypoints when central config is missing or disabled', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ash-central-retired-'));
  try {
    const settings = path.join(root, '.ash-desktop'); await mkdir(settings);
    await writeFile(path.join(settings, 'mac-server-retired.json'), JSON.stringify({ version: 1, remoteRoot: config.remoteRoot }));
    const poison = path.join(root, 'legacy.mjs'), marker = path.join(root, 'legacy-ran');
    await writeFile(poison, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'legacy');`);
    await writeFile(path.join(settings, 'desktop-profile.json'), JSON.stringify({ version: 1, workingDirectory: root, environmentModule: poison }));
    const env = { ...process.env, HOME: root, USERPROFILE: root, NODE_NO_WARNINGS: '1' };
    for (const state of ['missing', 'disabled', 'malformed']) {
      if (state === 'disabled') await writeFile(path.join(settings, 'mac-server.json'), JSON.stringify({ version: 1, enabled: false }));
      if (state === 'malformed') await writeFile(path.join(settings, 'mac-server.json'), '{broken');
      const hook = spawnSync(process.execPath, ['scripts/ash-memory/agent-hook.mjs', 'context'], { env, input: '{"query":"test"}', encoding: 'utf8' });
      assert.equal(hook.status, 1); assert.equal(JSON.parse(hook.stdout).available, false);
      const cli = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ash-cli/main.ts', 'status'], { env, encoding: 'utf8' });
      assert.equal(cli.status, 1); assert.match(cli.stderr, /central_unavailable/);
      const memory = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ash-memory/cli.ts', 'status'], { env, encoding: 'utf8' });
      assert.equal(memory.status, 1); assert.match(memory.stderr, /central_unavailable/);
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
    }
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a delayed older fetch owns the mirror until publication and cannot race a later forgetting snapshot', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ash-central-order-'));
  try {
    const vault = path.join(root, 'mirror'), id = randomUUID(), at = new Date().toISOString();
    const older: AshMemorySnapshot = { formatVersion: 1, sourceOrigin: 'https://synthetic-order.example',
      sourceSnapshot: { generatedAt: at, fetchedAt: at }, projects: [], discussions: [],
      entries: [{ id, text: 'Forgotten private plaintext fixture', revision: 1, projectId: null, source: null, isCorrection: false, createdAt: at, updatedAt: at }],
      coverage: { complete: true, projects: 0, entries: 1, discussions: 0 } };
    const forgotten: AshMemorySnapshot = { ...older, entries: [], coverage: { ...older.coverage, entries: 0 } };
    await publishAshMemoryVault(vault, older);
    const file = path.join(vault, '30-Knowledge', `${id}.md`);
    let entered!: () => void, release!: () => void;
    const fetched = new Promise<void>(resolve => { entered = resolve; }), delayed = new Promise<void>(resolve => { release = resolve; });
    const selected = () => validateCentralConfig(config), errors: string[] = [];
    const silent = { out: () => {}, err: (value: string) => errors.push(value) };
    const oldRun = runAshMemoryEntrypoint(['--vault', vault, 'sync'], silent, { read: selected, invoke: async () => {
      entered(); await delayed; return { code: 0, stdout: '{"synced":true}', stderr: '', snapshot: older };
    } });
    await fetched;
    let newFetches = 0;
    const newer = { read: selected, invoke: () => { newFetches++; return { code: 0, stdout: '{"synced":true}', stderr: '', snapshot: forgotten }; } };
    try {
      // The old fetch has begun; a later fetch would complete first in the absence of the operation lock.
      assert.equal(await runAshMemoryEntrypoint(['--vault', vault, 'sync'], silent, newer), 1);
      assert.equal(await runAshMemoryEntrypoint(['--vault', vault, 'apply', `30-Knowledge/${id}.md`], silent, newer), 1);
      assert.equal(await runAshMemoryEntrypoint(['--vault', vault, 'remember', '--file', path.join(root, 'plain.md')], silent, newer), 1);
      assert.equal(newFetches, 0); assert.equal(errors.length, 3);
      for (const error of errors) assert.equal(JSON.parse(error).code, 'central_operation_busy');
    } finally { release(); }
    assert.equal(await oldRun, 0);
    assert.equal(await runAshMemoryEntrypoint(['--vault', vault, 'sync'], silent, newer), 0);
    assert.equal(newFetches, 1); await assert.rejects(readFile(file), { code: 'ENOENT' });
    const manifest = await readFile(path.join(vault, '70-Meta', 'manifest.json'), 'utf8');
    assert.doesNotMatch(manifest, new RegExp(id));
    assert.doesNotMatch(await readFile(path.join(vault, 'README.md'), 'utf8'), /Forgotten private plaintext/);
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('per-vault operation lock only recovers a well-formed owner whose process is confirmed dead', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ash-central-owner-'));
  try {
    const vault = path.join(root, 'mirror'); await mkdir(vault);
    const lock = path.join(vault, '.ash-central-operation.lock');
    const time = new Date().toISOString(), record = (pid: number) => JSON.stringify({ version: 1, pid, token: randomUUID(), startedAt: time });
    const snapshot: AshMemorySnapshot = { formatVersion: 1, sourceOrigin: 'https://synthetic-owner.example',
      sourceSnapshot: { generatedAt: time, fetchedAt: time }, projects: [], entries: [], discussions: [],
      coverage: { complete: true, projects: 0, entries: 0, discussions: 0 } };
    let calls = 0; const errors: string[] = [];
    const transport = { read: () => validateCentralConfig(config), invoke: () => {
      calls++; return { code: 0, stdout: '{"synced":true}', stderr: '', snapshot };
    } };
    const run = () => runAshMemoryEntrypoint(['--vault', vault, 'sync'], { out: () => {}, err: value => errors.push(value) }, transport);
    for (const contents of [record(process.pid), '{unconfirmed-owner']) {
      await writeFile(lock, contents);
      assert.equal(await run(), 1); assert.equal(JSON.parse(errors.at(-1)!).code, 'central_operation_busy');
      assert.equal(calls, 0); assert.equal(await readFile(lock, 'utf8'), contents);
    }
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.equal(exited.status, 0); assert.ok(exited.pid > 0);
    assert.throws(() => process.kill(exited.pid, 0), { code: 'ESRCH' });
    await writeFile(lock, record(exited.pid));
    assert.equal(await run(), 0); assert.equal(calls, 1); await assert.rejects(readFile(lock), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(vault, '.ash-central-operation-recovery.lock')), { code: 'ENOENT' });
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('fixed handler preserves stable Windows note identity and rejects stale revision against authoritative store', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ash-central-fixture-'));
  const original = { ...process.env };
  try {
    const origin = 'https://central-fixture.example', database = path.join(root, 'owner.db').replaceAll('\\', '/'), now = new Date().toISOString();
    const personal = { DATABASE_URL: `file:${database}`, SESSION_SECRET: 'synthetic-central-session-secret-at-least-32-characters',
      APP_URL: 'http://127.0.0.1:3048', DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: path.join(root, 'not-used.json') };
    for (const key of Object.keys(process.env)) if (/^(?:DATABASE_|TURSO_|ASH_|DAYBOOK_)/.test(key)) delete process.env[key];
    Object.assign(process.env, personal, { NODE_ENV: 'development' }); closeDatabase();
    const project = { ...itemSchema.parse({ kind: 'project', title: 'Synthetic central orchard', nextAction: 'Review' }), id: randomUUID(), createdAt: now, updatedAt: now };
    const client = await db();
    await client.execute({ sql: "INSERT INTO owners(id,password_hash,created_at) VALUES('owner','synthetic',?)", args: [now] });
    await client.execute(`CREATE TABLE daybook_source_state(owner_id TEXT PRIMARY KEY,source_origin TEXT,fetched_at TEXT,generated_at TEXT,last_attempt_at TEXT,last_error TEXT,lease_token TEXT,lease_expires_at TEXT,snapshot_payload TEXT)`);
    const source = { formatVersion: 1, generatedAt: now, source: { id: 'daybook', origin }, items: [project],
      settings: { displayName: 'Synthetic owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null } };
    await client.execute({ sql: 'INSERT INTO daybook_source_state(owner_id,source_origin,fetched_at,generated_at,snapshot_payload) VALUES(?,?,?,?,?)', args: ['owner', origin, now, now, JSON.stringify(source)] });
    closeDatabase();
    const environment = path.join(root, 'environment.mjs'); await writeFile(environment, 'export const personalEnv=' + JSON.stringify(personal));
    await mkdir(path.join(root, '.ash-desktop'));
    await writeFile(path.join(root, '.ash-desktop', 'desktop-profile.json'), JSON.stringify({ version: 1, workingDirectory: root, environmentModule: environment }));
    const env = { ...process.env, HOME: root, USERPROFILE: root, NODE_NO_WARNINGS: '1' };
    const command = (request: unknown) => {
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ash-server/central-command.ts'], { env, input: JSON.stringify(request), encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    const remember = { kind: 'memory-cli', command: 'remember', sourceIdentity: 'c:\\owner\\notes\\one.md', text: 'A synthetic emerald orchard.' };
    const first = command(remember); assert.equal(first.code, 0, JSON.stringify(first));
    const second = command(remember); assert.equal(second.code, 0); assert.equal(JSON.parse(second.stdout).repeated, true);
    assert.equal(second.snapshot.entries.length, 1);
    // Identity is based on the original PC path, never the server's incoming placeholder filename.
    const hex = createHash('sha1').update('ASH Markdown inbox v1\0' + origin + '\0' + remember.sourceIdentity).digest('hex').slice(0, 32).split('');
    hex[12] = '5'; hex[16] = ((parseInt(hex[16], 16) & 3) | 8).toString(16);
    const value = hex.join(''), expectedId = `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
    assert.equal(first.snapshot.entries[0].id, expectedId);
    const mirror = path.join(root, 'pc-mirror'); await publishAshMemoryVault(mirror, first.snapshot);
    const file = `30-Knowledge/${expectedId}.md`;
    await writeFile(path.join(mirror, file), (await readFile(path.join(mirror, file), 'utf8')).replace('emerald', 'silver'));
    const note = await readAshMemoryVaultNote(mirror, file);
    const applied = command({ kind: 'memory-cli', command: 'apply', file, note }); assert.equal(applied.code, 0, JSON.stringify(applied));
    assert.equal(applied.snapshot.entries[0].revision, 2); assert.match(applied.snapshot.entries[0].text, /silver/);
    const repeated = command({ kind: 'memory-cli', command: 'apply', file, note }); assert.equal(JSON.parse(repeated.stdout).repeated, true);
    const stale = command({ kind: 'memory-cli', command: 'apply', file, note: { ...note, text: 'A conflicting stale edit.' } });
    assert.equal(stale.code, 1); assert.equal(JSON.parse(stale.stderr).code, 'memory_conflict');
    const out: string[] = [], err: string[] = [];
    const transport = { read: () => validateCentralConfig(config), invoke: (_config: unknown, request: unknown) => command(request) };
    const repaired = await runAshMemoryEntrypoint(['--vault', mirror, 'apply', file], { out: value => out.push(value), err: value => err.push(value) }, transport);
    assert.equal(repaired, 0, err.join('\n'));
    assert.equal((await readAshMemoryVaultNote(mirror, file)).revision, 2);
    const newBody = 'A new local PC edit.';
    await writeFile(path.join(mirror, file), (await readFile(path.join(mirror, file), 'utf8')).replace('A synthetic silver orchard.', newBody));
    const beforeConflict = await readFile(path.join(mirror, file), 'utf8');
    const beforeManifest = await readFile(path.join(mirror, '70-Meta', 'manifest.json'), 'utf8');
    const concurrent = await runAshMemoryEntrypoint(['--vault', mirror, 'apply', file], { out: value => out.push(value), err: value => err.push(value) }, {
      ...transport, invoke: () => ({ code: 0, stdout: '{"saved":true}', stderr: '', snapshot: applied.snapshot }),
    });
    assert.equal(concurrent, 2); assert.equal(await readFile(path.join(mirror, file), 'utf8'), beforeConflict);
    assert.equal(await readFile(path.join(mirror, '70-Meta', 'manifest.json'), 'utf8'), beforeManifest);
    const context = command({ kind: 'context', mode: 'context', input: { query: 'orchard' } });
    assert.equal(context.code, 0); assert.match(context.stdout, /silver orchard/); assert.doesNotMatch(context.stdout, /conflicting stale edit/);
    assert.equal(JSON.parse(context.stdout).modelCalls, 0);
  } finally {
    closeDatabase(); for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]; Object.assign(process.env, original);
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep)); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
