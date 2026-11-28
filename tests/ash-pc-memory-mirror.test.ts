import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fork, spawnSync } from 'node:child_process';
import { tickPcMemoryMirror } from '../scripts/ash-server/pc-memory-mirror';
import { publishAshMemoryVault, readAshMemoryVaultNote } from '../src/lib/ash-memory-vault';
import type { AshMemorySnapshot } from '../src/lib/ash-memory-snapshot';
import { validateCentralConfig } from '../scripts/ash-server/central-client.mjs';

const config = validateCentralConfig({ version: 1, enabled: true, sshBinary: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
  sshHost: 'macmini-ai', lanHost: '192.168.0.244', remoteRoot: '/Users/joelzachary/.ash/server/current', remoteNode: '/opt/homebrew/bin/node' })!;

async function fixture(count: number) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ash-pc-mirror-'));
  await mkdir(path.join(home, '.ash-desktop'));
  const vault = path.join(home, 'ASH', 'Memory'), at = new Date().toISOString();
  const snapshot: AshMemorySnapshot = { formatVersion: 1, sourceOrigin: 'https://synthetic-mirror.example',
    sourceSnapshot: { generatedAt: at, fetchedAt: at }, projects: [], discussions: [],
    entries: Array.from({ length: count }, (_, i) => ({ id: randomUUID(), revision: 1, projectId: null,
      text: `Synthetic private note ${i}`, createdAt: at, updatedAt: at, source: null, isCorrection: false })),
    coverage: { complete: true, entries: count, projects: 0, discussions: 0 } };
  await publishAshMemoryVault(vault, snapshot);
  const cleanup = async () => { assert.ok(path.resolve(home).startsWith(path.resolve(os.tmpdir()) + path.sep)); await rm(home, { recursive: true, force: true }); };
  const edit = async (i: number, body = `Changed private note ${i}`) => {
    const name = `30-Knowledge/${snapshot.entries[i].id}.md`, file = path.join(vault, name);
    await writeFile(file, (await readFile(file, 'utf8')).replace(snapshot.entries[i].text, body)); return { name, file };
  };
  return { home, vault, snapshot, edit, cleanup };
}

test('mirror settles known edits across separate ticks, bounds writes to four, and then exports', async () => {
  const f = await fixture(5);
  try {
    for (let i = 0; i < 5; i++) await f.edit(i);
    let now = Date.now() + 1000; const calls: string[] = [];
    const deps = { home: f.home, now: () => now, readConfig: () => config, invoke: (_config: unknown, r: any) => {
      calls.push(r.command);
      if (r.command === 'apply') {
        const entry = f.snapshot.entries.find(entry => entry.id === r.note.id)!;
        entry.text = r.note.text; entry.revision++;
      }
      return { code: 0, stdout: JSON.stringify({ saved: r.command === 'apply', synced: r.command === 'sync' }), stderr: '', snapshot: structuredClone(f.snapshot) };
    } };
    const first = await tickPcMemoryMirror(deps); assert.equal(first.state, 'waiting'); assert.deepEqual(calls, []);
    now += 29_000; assert.equal((await tickPcMemoryMirror(deps)).state, 'waiting'); assert.deepEqual(calls, []);
    now += 1000; await tickPcMemoryMirror(deps); assert.deepEqual(calls, ['apply', 'apply', 'apply', 'apply']);
    now += 30_000; const last = await tickPcMemoryMirror(deps);
    assert.equal(last.state, 'current'); assert.equal(calls.filter(c => c === 'apply').length, 5);
    assert.equal(calls.at(-1), 'sync');
    const status = await readFile(path.join(f.home, '.ash-desktop', 'pc-memory-mirror-status.json'), 'utf8');
    assert.doesNotMatch(status, /private note|synthetic-mirror/);
  } finally { await f.cleanup(); }
});

test('mirror preserves read-only and forgotten/conflicting changes, never auto-retries a known conflict', async () => {
  const f = await fixture(1);
  try {
    const edited = await f.edit(0); const before = await readFile(edited.file, 'utf8');
    let now = Date.now() + 1000; const calls: string[] = [];
    const deps = { home: f.home, now: () => now, readConfig: () => config, invoke: (_config: unknown, r: any) => {
      calls.push(r.command); return { code: 1, stdout: '', stderr: '{"ok":false,"code":"memory_forgotten"}' };
    } };
    await tickPcMemoryMirror(deps); now += 30_000;
    const conflict = await tickPcMemoryMirror(deps); assert.equal(conflict.state, 'needs_review');
    assert.deepEqual(calls, ['apply']); assert.equal(await readFile(edited.file, 'utf8'), before);
    const readme = path.join(f.vault, 'README.md'); const amended = (await readFile(readme, 'utf8')) + '\nOwner read-only edit'; await writeFile(readme, amended);
    now += 30_000; const later = await tickPcMemoryMirror(deps); assert.equal(later.state, 'needs_review');
    assert.deepEqual(calls, ['apply']); assert.equal(await readFile(readme, 'utf8'), amended);
  } finally { await f.cleanup(); }
});

test('disabled or removed central config prevents even an attempted local memory command', async () => {
  const f = await fixture(0);
  try {
    let calls = 0;
    const result = await tickPcMemoryMirror({ home: f.home, readConfig: () => null, invoke: () => { calls++; throw new Error('should not invoke'); } });
    assert.equal(result.state, 'disabled'); assert.equal(calls, 0);
    let reads = 0;
    const removed = await tickPcMemoryMirror({ home: f.home, readConfig: () => ++reads === 1 ? config : null,
      invoke: () => { calls++; throw new Error('should not invoke'); } });
    assert.equal(removed.state, 'error'); assert.equal(calls, 0);
  } finally { await f.cleanup(); }
});

test('an edit changed during settling starts a new full observation interval', async () => {
  const f = await fixture(1);
  try {
    const note = await f.edit(0); let now = Date.now() + 1000, calls = 0;
    const deps = { home: f.home, now: () => now, readConfig: () => config, invoke: () => { calls++; return { code: 1, stdout: '', stderr: '{"code":"memory_conflict"}' }; } };
    await tickPcMemoryMirror(deps); now += 29_000;
    await writeFile(note.file, (await readFile(note.file, 'utf8')).replace('Changed private note', 'New private note'));
    await tickPcMemoryMirror(deps); now += 1000;
    assert.equal((await tickPcMemoryMirror(deps)).state, 'waiting'); assert.equal(calls, 0);
    now += 29_000; assert.equal((await tickPcMemoryMirror(deps)).state, 'needs_review'); assert.equal(calls, 1);
  } finally { await f.cleanup(); }
});

test('losing the supervisor after an accepted edit records it but stops further apply/sync operations in that tick', async () => {
  const f = await fixture(2);
  try {
    await f.edit(0); await f.edit(1);
    let now = Date.now() + 1000, owned = true;
    const calls: string[] = [];
    const deps = { home: f.home, now: () => now, readConfig: () => config, ownsSupervisor: () => owned,
      invoke: (_: unknown, request: any) => {
        calls.push(request.command);
        if (request.command === 'apply') {
          const entry = f.snapshot.entries.find(entry => entry.id === request.note.id)!; entry.text = request.note.text; entry.revision++;
          if (calls.length === 1) owned = false;
        }
        return { code: 0, stdout: JSON.stringify({ saved: request.command === 'apply' }), stderr: '', snapshot: structuredClone(f.snapshot) };
      } };
    await tickPcMemoryMirror(deps); now += 30_000;
    const stopped = await tickPcMemoryMirror(deps);
    assert.equal(stopped.state, 'error'); assert.equal(stopped.reason, 'supervisor_unavailable');
    assert.equal(stopped.appliedCount, 1); assert.deepEqual(calls, ['apply']);
    assert.equal(f.snapshot.entries.filter(entry => entry.revision === 2).length, 1);
    // A fresh supervisor may process the other note but not reapply the first confirmed write.
    owned = true; now += 30_000;
    assert.equal((await tickPcMemoryMirror(deps)).state, 'current');
    assert.deepEqual(calls, ['apply', 'apply', 'sync']);
    assert.deepEqual(f.snapshot.entries.map(entry => entry.revision), [2, 2]);
  } finally { await f.cleanup(); }
});

test('a dispatched but unconfirmed edit leaves a durable review marker and is not silently retried', async () => {
  const f = await fixture(1);
  try {
    const note = await f.edit(0); const content = await readFile(note.file, 'utf8');
    let now = Date.now() + 1000, owned = true, calls = 0;
    const deps = { home: f.home, now: () => now, readConfig: () => config, ownsSupervisor: () => owned,
      invoke: () => { calls++; owned = false; throw new Error('synthetic lost connection after dispatch'); } };
    await tickPcMemoryMirror(deps); now += 30_000;
    const stopped = await tickPcMemoryMirror(deps); assert.equal(stopped.reason, 'supervisor_unavailable'); assert.equal(calls, 1);
    assert.equal(stopped.observations[0].blocked, 'outcome_uncertain');
    const persisted = JSON.parse(await readFile(path.join(f.home, '.ash-desktop', 'pc-memory-mirror-status.json'), 'utf8'));
    assert.equal(persisted.observations[0].blocked, 'outcome_uncertain');
    owned = true; now += 30_000;
    assert.equal((await tickPcMemoryMirror(deps)).state, 'needs_review'); assert.equal(calls, 1);
    assert.equal(await readFile(note.file, 'utf8'), content);
  } finally { await f.cleanup(); }
});

test('the real entrypoint refuses a standalone launch and a fork whose IPC owner already disconnected', async () => {
  const f = await fixture(0);
  try {
    // No live SSH: even if a regression attempted dispatch, this executable cannot be launched.
    await writeFile(path.join(f.home, '.ash-desktop', 'mac-server.json'), JSON.stringify({ ...config, sshBinary: 'Z:\\Windows\\System32\\OpenSSH\\ssh.exe' }));
    const script = path.resolve('scripts/ash-server/pc-memory-mirror.ts'), env = { ...process.env, HOME: f.home, USERPROFILE: f.home, NODE_NO_WARNINGS: '1' };
    const statusFile = path.join(f.home, '.ash-desktop', 'pc-memory-mirror-status.json');
    const alone = spawnSync(process.execPath, ['--import', 'tsx', script], { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(alone.status, 1, alone.stderr); await assert.rejects(readFile(statusFile), { code: 'ENOENT' });
    const child = fork(script, [], { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    const timer = setTimeout(() => child.kill(), 5000);
    try { child.disconnect(); assert.equal(await exited, 1); }
    finally { clearTimeout(timer); }
    let saved: string | undefined;
    try { saved = await readFile(statusFile, 'utf8'); } catch (error) { assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT'); }
    if (saved) assert.equal(JSON.parse(saved).reason, 'supervisor_unavailable');
  } finally { await f.cleanup(); }
});
