import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAshMemoryVaultSync, ashMemoryVaultSyncEnabled, ASH_MEMORY_VAULT_STABLE_MS, ASH_MEMORY_VAULT_HEARTBEAT_MS } from '../src/lib/ash-memory-vault-sync';
import { acknowledgeAshMemoryVaultNote, publishAshMemoryVault, readAshMemoryVaultNote } from '../src/lib/ash-memory-vault';
import { buildAshMemoryContext, createAshMemory, exportAshMemorySnapshot, getAshMemoryView, updateAshMemory } from '../src/lib/ash-memory';
import { closeDatabase, createItem, db } from '../src/lib/store';
import type { DaybookSourceState } from '../src/lib/daybook-source';
import type { OrganizerItem } from '../src/lib/types';
import { runAshMemoryCli } from '../scripts/ash-memory/cli';

const original = { ...process.env }, origin = 'https://synthetic-vault-worker.example';
let root: string;
type Dependencies = NonNullable<Parameters<typeof createAshMemoryVaultSync>[0]>;
interface Fixture { directory: string; vault: string; environment: NodeJS.ProcessEnv; project: OrganizerItem;
  state: DaybookSourceState; id: string; file: string; now: number }
before(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'ash-vault-worker-')); });
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]; Object.assign(process.env, original);
  assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function fixture(publish = true): Promise<Fixture> {
  closeDatabase();
  const directory = path.join(root, randomUUID()); await mkdir(directory);
  const vault = path.join(directory, 'Memory'), now = Date.now(), stamp = new Date(now).toISOString();
  const environment: NodeJS.ProcessEnv = { NODE_ENV: 'development', DATABASE_URL: 'file:' + path.join(directory, 'owner.db').replaceAll('\\', '/'),
    APP_URL: 'http://127.0.0.1:3048', DAYBOOK_SOURCE_URL: origin,
    ASH_MEMORY_VAULT_SYNC: '1', ASH_MEMORY_VAULT_PATH: vault };
  for (const key of Object.keys(process.env)) if (/^(?:DATABASE_|TURSO_|ASH_|DAYBOOK_)/.test(key)) delete process.env[key];
  Object.assign(process.env, environment);
  const project = await createItem({ kind: 'project', title: 'Synthetic orchard project', nextAction: 'Check the beacon' });
  const state: DaybookSourceState = { configured: true, sourceOrigin: origin, fetchedAt: stamp, generatedAt: stamp, lastAttemptAt: null,
    lastError: null, refreshing: false, stale: false, snapshot: { formatVersion: 1, generatedAt: stamp, source: { id: 'daybook', origin },
      items: [project], settings: { displayName: 'Synthetic owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] },
      health: { accounts: [], automatic: null } } };
  const id = randomUUID();
  await createAshMemory({ sourceOrigin: origin, projects: [project], id, text: 'The amber beacon guides the orchard.', projectId: project.id });
  const f = { directory, vault, environment, project, state, id, file: `30-Knowledge/${id}.md`, now };
  if (publish) await publishAshMemoryVault(vault, (await exported(f)).snapshot);
  return f;
}
const scope = (f: Fixture) => ({ sourceOrigin: origin, projects: [f.project] });
const exported = (f: Fixture) => exportAshMemorySnapshot({ ...scope(f), sourceGeneratedAt: f.state.generatedAt!, sourceFetchedAt: f.state.fetchedAt! });
const view = async (f: Fixture) => (await getAshMemoryView({ ...scope(f), includeForgotten: true })).entries.find(entry => entry.id === f.id)!;
const recalled = async (f: Fixture) => (await buildAshMemoryContext({ ...scope(f), query: 'orchard beacon' })).text;
function service(f: Fixture, dependencies: Dependencies = {}) {
  return createAshMemoryVaultSync({ env: () => f.environment, now: () => f.now, source: async () => f.state, ...dependencies });
}
async function edit(f: Fixture, before = 'amber', after = 'blue') {
  const file = path.join(f.vault, f.file); await writeFile(file, (await readFile(file, 'utf8')).replace(`${before} beacon`, `${after} beacon`));
}
const later = (f: Fixture, milliseconds = ASH_MEMORY_VAULT_STABLE_MS) => { f.now += milliseconds; };
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }

test('initial export and stable edited knowledge reach production recall; Inbox remains untouched', async () => {
  const f = await fixture(false), worker = service(f);
  await worker.tick(); assert.equal((await worker.status()).state, 'current');
  assert.deepEqual((await worker.status()).counts, { projects: 1, memories: 1, discussions: 0 });
  const draft = path.join(f.vault, '00-Inbox', 'draft.md'); await writeFile(draft, 'Unapproved synthetic draft.');
  await edit(f);
  await worker.tick(); assert.equal((await worker.status()).pendingCount, 1); assert.equal((await view(f)).revision, 1);
  later(f, ASH_MEMORY_VAULT_STABLE_MS - 1); await worker.tick(); assert.equal((await view(f)).revision, 1);
  later(f, 1); await worker.tick();
  const status = await worker.status(); assert.equal(status.state, 'current'); assert.equal(status.lastImported, 1); assert.equal(status.pendingCount, 0);
  assert.equal((await view(f)).revision, 2); assert.match(await recalled(f), /blue beacon/); assert.doesNotMatch(await recalled(f), /amber beacon|Unapproved synthetic draft/);
  assert.equal(await readFile(draft, 'utf8'), 'Unapproved synthetic draft.');
  assert.doesNotMatch(JSON.stringify(status), /Synthetic|orchard|https:|owner\.db|amber|blue/);
});

test('a changing file restarts debounce, including a change during the final re-read', async () => {
  const f = await fixture(); let mutateOnce = true;
  const worker = service(f, { readNote: async (root, file) => {
    const value = await readAshMemoryVaultNote(root, file);
    if (mutateOnce) { mutateOnce = false; await edit(f, 'blue', 'silver'); }
    return value;
  } });
  await edit(f); await worker.tick(); later(f); await worker.tick();
  assert.equal((await view(f)).revision, 1); assert.match(await recalled(f), /amber beacon/); assert.equal((await worker.status()).pendingCount, 1);
  later(f); await worker.tick(); assert.equal((await view(f)).revision, 2); assert.match(await recalled(f), /silver beacon/);
});

test('concurrent UI edit and Forget both defeat optimistic writes without overwriting owner choices', async () => {
  for (const forgotten of [false, true]) {
    const f = await fixture(); let changed = false;
    const worker = service(f, { readNote: async (root, file) => {
      const value = await readAshMemoryVaultNote(root, file);
      if (!changed) {
        changed = true;
        await updateAshMemory({ ...scope(f), id: f.id, expectedRevision: 1, ...(forgotten ? { forgotten: true } : { text: 'The red beacon guides the orchard.' }) });
      }
      return value;
    } });
    await edit(f); await worker.tick(); later(f); await worker.tick();
    assert.equal((await worker.status()).state, 'needs_review'); assert.equal((await worker.status()).conflictCount, 1);
    const note = await view(f); assert.equal(note.revision, 2); assert.equal(note.forgotten, forgotten);
    assert.match(await readFile(path.join(f.vault, f.file), 'utf8'), /blue beacon/);
    if (forgotten) assert.doesNotMatch(await recalled(f), /amber beacon|blue beacon/);
    else { assert.match(await recalled(f), /red beacon/); assert.doesNotMatch(await recalled(f), /blue beacon/); }
  }
});

test('modified forgotten memories require review; unchanged forgotten files are pruned without restoring memory', async () => {
  for (const modified of [false, true]) {
    const f = await fixture(), worker = service(f);
    if (modified) await edit(f);
    await updateAshMemory({ ...scope(f), id: f.id, expectedRevision: 1, forgotten: true });
    await worker.tick();
    assert.equal((await view(f)).forgotten, true); assert.equal((await view(f)).revision, 2);
    if (modified) {
      assert.equal((await worker.status()).state, 'needs_review'); assert.equal((await worker.status()).reason, 'memory_missing');
      assert.match(await readFile(path.join(f.vault, f.file), 'utf8'), /blue beacon/);
    } else {
      assert.equal((await worker.status()).state, 'current'); assert.equal((await worker.status()).counts?.memories, 0);
      await assert.rejects(readFile(path.join(f.vault, f.file)));
    }
  }
});

test('a delayed automatic Mac publication excludes manual CLI fetches until it finishes, then Forget cannot be reversed', async () => {
  const f = await fixture(), entered = deferred(), release = deferred();
  const client = await db();
  await client.execute({ sql: "INSERT OR IGNORE INTO owners(id,password_hash,created_at) VALUES('owner','synthetic',?)", args: [new Date().toISOString()] });
  await client.execute(`CREATE TABLE IF NOT EXISTS daybook_source_state(owner_id TEXT PRIMARY KEY,source_origin TEXT,fetched_at TEXT,generated_at TEXT,last_attempt_at TEXT,last_error TEXT,lease_token TEXT,lease_expires_at TEXT,snapshot_payload TEXT)`);
  await client.execute({ sql: 'INSERT OR REPLACE INTO daybook_source_state(owner_id,source_origin,fetched_at,generated_at,snapshot_payload) VALUES(?,?,?,?,?)', args: ['owner', origin, f.state.fetchedAt!, f.state.generatedAt!, JSON.stringify(f.state.snapshot)] });
  const environment = path.join(f.directory, 'environment.mjs');
  await writeFile(environment, 'export const personalEnv=' + JSON.stringify({ ...f.environment, SESSION_SECRET: 'synthetic-cli-session-secret-at-least-32-characters', DAYBOOK_SOURCE_TOKEN_FILE: path.join(f.directory, 'unused-token.json') }));
  const worker = service(f, { publish: async (...args) => { entered.resolve(); await release.promise; return publishAshMemoryVault(...args); } });
  const older = worker.tick(); await entered.promise;
  const outputs: string[] = [];
  const manual = () => runAshMemoryCli(['--vault', f.vault, '--environment', environment, 'sync'], { out: value => outputs.push(value), err: value => outputs.push(value) });
  try {
    await updateAshMemory({ ...scope(f), id: f.id, expectedRevision: 1, forgotten: true });
    // Without the same operation lock, it publishes the newer snapshot before the delayed older publication resumes.
    assert.equal(await manual(), 1); assert.equal(JSON.parse(outputs.at(-1)!).code, 'central_operation_busy');
  } finally { release.resolve(); await older.catch(() => {}); }
  assert.equal(await manual(), 0, outputs.at(-1));
  await assert.rejects(readFile(path.join(f.vault, f.file)), { code: 'ENOENT' });
  assert.doesNotMatch(await readFile(path.join(f.vault, 'README.md'), 'utf8'), /amber beacon/);
  assert.doesNotMatch(await readFile(path.join(f.vault, '70-Meta', 'manifest.json'), 'utf8'), new RegExp(f.id));
});

test('acknowledgement failure preserves a committed change and exact retry never increments it twice', async () => {
  const f = await fixture(); let failOnce = true;
  const worker = service(f, { acknowledge: async (...args) => {
    if (failOnce) { failOnce = false; throw new Error('Synthetic private diagnostic must not escape.'); }
    await acknowledgeAshMemoryVaultNote(...args);
  } });
  await edit(f); await worker.tick(); later(f); await worker.tick();
  assert.equal((await worker.status()).state, 'needs_review'); assert.equal((await worker.status()).lastImported, 1);
  assert.equal((await view(f)).revision, 2); assert.match(await recalled(f), /blue beacon/);
  assert.doesNotMatch(JSON.stringify(await worker.status()), /private diagnostic/);
  later(f); await worker.tick(); later(f); await worker.tick();
  assert.equal((await worker.status()).state, 'current'); assert.equal((await worker.status()).lastImported, 0);
  assert.equal((await view(f)).revision, 2); assert.equal((await readAshMemoryVaultNote(f.vault, f.file)).revision, 2);
});

test('a publication failure after commit is visible and a later ordinary pass completes the export', async () => {
  const f = await fixture(); let failOnce = true;
  const worker = service(f, { publish: async (...args) => {
    if (failOnce) { failOnce = false; throw new Error('Synthetic publication failure'); }
    return publishAshMemoryVault(...args);
  } });
  await edit(f); await worker.tick(); later(f); await worker.tick();
  assert.equal((await worker.status()).state, 'error'); assert.equal((await worker.status()).reason, 'publication');
  assert.equal((await worker.status()).lastImported, 1); assert.equal((await view(f)).revision, 2);
  later(f); await worker.tick(); assert.equal((await worker.status()).state, 'current'); assert.equal((await view(f)).revision, 2);
});

test('read-only and provenance edits, and missing files, are conflicts rather than memory/project mutations', async () => {
  for (const kind of ['project', 'provenance', 'missing']) {
    const f = await fixture(), worker = service(f);
    if (kind === 'project') {
      const filename = path.join(f.vault, '10-Projects', f.project.id + '.md');
      await writeFile(filename, (await readFile(filename, 'utf8')) + '\nOwner scratch text\n');
    }
    if (kind === 'provenance') {
      const filename = path.join(f.vault, f.file); await writeFile(filename, (await readFile(filename, 'utf8')).replace('revision: 1', 'revision: 7'));
    }
    if (kind === 'missing') await rm(path.join(f.vault, f.file));
    await worker.tick(); later(f); await worker.tick();
    const status = await worker.status(); assert.equal(status.state, 'needs_review'); assert.equal(status.conflictCount, 1);
    assert.equal((await view(f)).revision, 1);
    assert.ok(status.conflicts?.[0].file && !path.isAbsolute(status.conflicts[0].file));
    assert.equal(status.reason, kind === 'project' ? 'file_readonly' : kind === 'provenance' ? 'file_provenance' : 'file_missing');
  }
});

test('two service instances share one DB lease and an expired lease cannot bypass the still-owned publication lock', async () => {
  for (const expire of [false, true]) {
    const f = await fixture(), entered = deferred(), release = deferred(); let blocked = false, secondReads = 0;
    const first = service(f, { source: async () => {
      if (!blocked) { blocked = true; entered.resolve(); await release.promise; }
      return f.state;
    } });
    const second = service(f, { source: async () => { secondReads++; return f.state; } });
    const firstRun = first.tick(); await entered.promise;
    if (expire) later(f, 90_001);
    try {
      await second.tick();
      assert.equal(secondReads, 0);
      if (expire) { assert.equal((await second.status()).state, 'error'); assert.equal((await second.status()).reason, 'operation_busy'); }
      else assert.equal((await second.status()).state, 'syncing');
    } finally { release.resolve(); await firstRun; }
    if (expire) {
      // The superseded holder must not replace the newer busy receipt. A later fresh tick can now publish.
      assert.equal((await second.status()).reason, 'operation_busy');
      await second.tick(); assert.ok(secondReads > 0);
    }
    assert.equal((await second.status()).state, 'current');
    const lease = (await (await db()).execute('SELECT lease_token,lease_expires_at FROM ash_memory_vault_sync')).rows[0];
    assert.equal(lease.lease_token, null); assert.equal(lease.lease_expires_at, null);
  }
});

test('a file read that outlives the lease cannot commit an owner memory change', async () => {
  const f = await fixture(); let reads = 0;
  const worker = service(f, { readNote: async (...args) => {
    const note = await readAshMemoryVaultNote(...args);
    if (++reads === 2) later(f, 90_001);
    return note;
  } });
  await edit(f); await worker.tick(); later(f); await worker.tick();
  assert.equal((await view(f)).revision, 1); assert.match(await recalled(f), /amber beacon/);
  assert.equal((await worker.status()).state, 'error'); assert.equal((await worker.status()).reason, 'worker_stale');
  later(f); await worker.tick(); assert.equal((await worker.status()).state, 'current'); assert.equal((await view(f)).revision, 2);
});

test('source/configuration switches cannot import from or publish into another connected scope', async () => {
  const f = await fixture(), worker = service(f);
  f.state = { ...f.state, sourceOrigin: 'https://other.synthetic.example' };
  await edit(f); await worker.tick(); assert.equal((await worker.status()).reason, 'source_changed'); assert.equal((await view(f)).revision, 1);
  f.state = { ...f.state, sourceOrigin: origin };
  let change = false;
  const switching = service(f, { readNote: async (...args) => {
    const result = await readAshMemoryVaultNote(...args);
    if (!change) { change = true; f.environment.ASH_MEMORY_VAULT_PATH = path.join(f.directory, 'OtherMemory'); }
    return result;
  } });
  await switching.tick(); later(f); await switching.tick();
  assert.equal((await view(f)).revision, 1); assert.match(await readFile(path.join(f.vault, f.file), 'utf8'), /blue beacon/);
  assert.equal((await switching.status()).state, 'waiting');
  await assert.rejects(readFile(path.join(f.directory, 'OtherMemory', 'README.md')));
});

test('status is observational and distinguishes an old successful receipt from an active worker', async () => {
  const f = await fixture(); let sourceReads = 0, publishes = 0;
  const worker = service(f, { source: async () => { sourceReads++; return f.state; }, publish: async (...args) => { publishes++; return publishAshMemoryVault(...args); } });
  assert.equal((await worker.status()).state, 'waiting'); assert.equal(sourceReads, 0);
  await worker.tick(); const current = await worker.status(), reads = sourceReads, count = publishes;
  later(f, ASH_MEMORY_VAULT_HEARTBEAT_MS + 1);
  const stale = await worker.status(); assert.equal(stale.state, 'error'); assert.equal(stale.reason, 'worker_stale');
  assert.equal(stale.lastSuccessAt, current.lastSuccessAt); assert.equal(stale.lastHeartbeatAt, current.lastHeartbeatAt);
  assert.equal(sourceReads, reads); assert.equal(publishes, count);
  f.environment.ASH_MEMORY_VAULT_SYNC = '0'; assert.equal((await worker.status()).state, 'disabled');
});

test('hosted, remote DB and OneDrive configurations cannot enable a worker', async () => {
  const f = await fixture();
  for (const invalid of [{ DATABASE_URL: 'libsql://synthetic.example' }, { ASH_MEMORY_VAULT_PATH: path.join(f.directory, 'OneDrive', 'Memory') },
    { VERCEL: '1' }, { ASH_MEMORY_VAULT_PATH: 'relative-memory' }]) {
    const environment = { ...f.environment, ...invalid };
    assert.equal(ashMemoryVaultSyncEnabled(environment), false);
    const worker = service(f, { env: () => environment }); assert.equal((await worker.status()).reason, 'configuration'); await worker.tick();
  }
  assert.equal((await view(f)).revision, 1);
});

test('a redirected database ancestor is refused before worker schema is written', async () => {
  const f = await fixture(), redirected = path.join(root, randomUUID());
  await symlink(f.directory, redirected, process.platform === 'win32' ? 'junction' : 'dir');
  const environment = { ...f.environment, DATABASE_URL: 'file:' + path.join(redirected, 'owner.db').replaceAll('\\', '/') };
  const worker = service(f, { env: () => environment });
  assert.equal((await worker.status()).state, 'error'); await worker.tick();
  assert.equal((await (await db()).execute("SELECT name FROM sqlite_master WHERE name='ash_memory_vault_sync'")).rows.length, 0);
});
