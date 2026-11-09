import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAshMemoryCli } from '../scripts/ash-memory/cli';
import { buildAshMemoryContext, getAshMemoryView, updateAshMemory } from '../src/lib/ash-memory';
import { closeDatabase, db, itemSchema } from '../src/lib/store';
import type { OrganizerItem } from '../src/lib/types';

const original = { ...process.env };
const origin = 'https://synthetic-memory-cli.example';
let root: string;
interface Fixture { directory: string; vault: string; environment: string; personal: Record<string, string>; project: OrganizerItem }

before(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'ash-memory-cli-')); });
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function use(fixture: Fixture) {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (/^(?:DATABASE_|TURSO_|ASH_|DAYBOOK_)/.test(key)) delete process.env[key];
  Object.assign(process.env, fixture.personal, { NODE_ENV: 'development' });
}
async function fixture(): Promise<Fixture> {
  const directory = path.join(root, randomUUID()); await mkdir(directory);
  const personal = { DATABASE_URL: 'file:' + path.join(directory, 'owner.db').replaceAll('\\', '/'),
    SESSION_SECRET: 'synthetic-cli-session-secret-at-least-32-characters', APP_URL: 'http://127.0.0.1:3048',
    DAYBOOK_SOURCE_URL: origin, DAYBOOK_SOURCE_TOKEN_FILE: path.join(directory, 'unused-token.json'),
    ASH_DAYBOOK_AUTO_REFRESH: '1', ASH_DAYBOOK_AUTO_RENEW: '1' };
  const now = new Date().toISOString();
  const project = { ...itemSchema.parse({ kind: 'project', title: 'Synthetic copper orchard', nextAction: 'Review the prototype' }),
    id: randomUUID(), createdAt: now, updatedAt: now };
  const value: Fixture = { directory, vault: path.join(directory, 'vault'), environment: path.join(directory, 'environment.mjs'), personal, project };
  use(value);
  const client = await db();
  await client.execute({ sql: "INSERT INTO owners(id,password_hash,created_at) VALUES('owner','synthetic',?)", args: [now] });
  await client.execute(`CREATE TABLE daybook_source_state(owner_id TEXT PRIMARY KEY,source_origin TEXT,fetched_at TEXT,generated_at TEXT,
    last_attempt_at TEXT,last_error TEXT,lease_token TEXT,lease_expires_at TEXT,snapshot_payload TEXT)`);
  const snapshot = { formatVersion: 1, generatedAt: now, source: { id: 'daybook', origin }, items: [project],
    settings: { displayName: 'Synthetic owner', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] },
    health: { accounts: [], automatic: null } };
  await client.execute({ sql: 'INSERT INTO daybook_source_state(owner_id,source_origin,fetched_at,generated_at,snapshot_payload) VALUES(?,?,?,?,?)',
    args: ['owner', origin, now, now, JSON.stringify(snapshot)] });
  closeDatabase();
  await writeFile(value.environment, 'export const personalEnv = ' + JSON.stringify(personal) + ';\n', 'utf8');
  return value;
}
async function command(f: Fixture, ...args: string[]) {
  const stdout: string[] = [], stderr: string[] = [];
  const code = await runAshMemoryCli(['--vault', f.vault, '--environment', f.environment, ...args], {
    out: value => stdout.push(value), err: value => stderr.push(value),
  });
  return { code, stdout, stderr, data: (stdout[0] || stderr[0]) ? JSON.parse(stdout[0] || stderr[0]) : null };
}
async function context(f: Fixture, query: string) {
  use(f); return buildAshMemoryContext({ sourceOrigin: origin, projects: [f.project], query });
}
async function notes(f: Fixture) {
  use(f); return (await getAshMemoryView({ sourceOrigin: origin, projects: [f.project], includeForgotten: true })).entries;
}
async function knowledgeFile(f: Fixture) {
  const names = await readdir(path.join(f.vault, '30-Knowledge'));
  const selected = names.find(name => name.endsWith('.md'));
  assert.ok(selected); return '30-Knowledge/' + selected;
}

test('plain Markdown remember, explicit apply, and production recall share the existing owner memory', async () => {
  const f = await fixture();
  await mkdir(path.join(f.vault, '00-Inbox'), { recursive: true });
  const input = path.join(f.vault, '00-Inbox', 'decision.md');
  await writeFile(input, 'The orchard beacon uses a copper lantern.', 'utf8');
  const saved = await command(f, 'remember', '--file', input, '--project', f.project.id);
  assert.equal(saved.code, 0, JSON.stringify(saved)); assert.equal(saved.data.saved, true);
  assert.doesNotMatch(saved.stdout.join(''), /copper|Synthetic|session-secret|https:/);
  assert.match((await context(f, 'orchard beacon')).text, /copper lantern/);
  const repeated = await command(f, 'remember', '--file', input, '--project', f.project.id);
  assert.equal(repeated.code, 0); assert.equal(repeated.data.repeated, true); assert.equal((await notes(f)).length, 1);
  const file = await knowledgeFile(f), absolute = path.join(f.vault, file);
  const markdown = await readFile(absolute, 'utf8'); assert.match(markdown, /copper lantern/);
  await writeFile(absolute, markdown.replace('copper lantern', 'silver lantern'));
  assert.match((await context(f, 'orchard beacon')).text, /copper lantern/, 'Editing a file alone does not silently import memory');
  const applied = await command(f, 'apply', file);
  assert.equal(applied.code, 0, JSON.stringify(applied)); assert.equal(applied.data.saved, true);
  const recalled = await context(f, 'orchard beacon'); assert.match(recalled.text, /silver lantern/); assert.doesNotMatch(recalled.text, /copper lantern/);
  assert.equal((await notes(f))[0].revision, 2);
  const noChange = await command(f, 'apply', file);
  assert.equal(noChange.code, 0); assert.equal(noChange.data.unchanged, true); assert.equal((await notes(f))[0].revision, 2);
  const changedOriginal = await command(f, 'remember', '--file', input, '--project', f.project.id);
  assert.equal(changedOriginal.code, 1); assert.equal(changedOriginal.data.code, 'memory_conflict');
  const view = await notes(f), active = view[0];
  await updateAshMemory({ sourceOrigin: origin, projects: [f.project], id: active.id, expectedRevision: active.revision, forgotten: true });
  const forgotten = await command(f, 'apply', file);
  assert.equal(forgotten.code, 1); assert.equal(forgotten.data.code, 'memory_forgotten');
  assert.doesNotMatch((await context(f, 'orchard beacon')).text, /silver lantern|copper lantern/);
  assert.equal((await notes(f))[0].forgotten, true);
  const rememberedAgain = await command(f, 'remember', '--file', input, '--project', f.project.id);
  assert.equal(rememberedAgain.code, 1); assert.equal(rememberedAgain.data.code, 'memory_forgotten');
});

test('apply detects concurrent UI edits and recovers an exact saved revision after acknowledgement was interrupted', async () => {
  const f = await fixture(), input = path.join(f.directory, 'plain.md');
  await writeFile(input, 'The amber badge belongs to the orchard.');
  assert.equal((await command(f, 'remember', '--file', input)).code, 0);
  const file = await knowledgeFile(f), absolute = path.join(f.vault, file);
  await writeFile(absolute, (await readFile(absolute, 'utf8')).replace('amber badge', 'violet badge'));
  const [old] = await notes(f);
  await updateAshMemory({ sourceOrigin: origin, projects: [f.project], id: old.id, expectedRevision: old.revision, text: 'The violet badge belongs to the orchard.' });
  const recovered = await command(f, 'apply', file);
  assert.equal(recovered.code, 0, JSON.stringify(recovered)); assert.equal(recovered.data.repeated, true);
  assert.equal((await notes(f))[0].revision, 2);
  await writeFile(absolute, (await readFile(absolute, 'utf8')).replace('violet badge', 'teal badge'));
  const [current] = await notes(f);
  await updateAshMemory({ sourceOrigin: origin, projects: [f.project], id: current.id, expectedRevision: current.revision, text: 'The red badge belongs to the orchard.' });
  const conflict = await command(f, 'apply', file);
  assert.equal(conflict.code, 1); assert.equal(conflict.data.code, 'memory_conflict');
  assert.match(await readFile(absolute, 'utf8'), /teal badge/); assert.match((await context(f, 'badge')).text, /red badge/);
});

test('a committed memory is reported accurately when unrelated edited files prevent publication, and retry is safe', async () => {
  const f = await fixture(), input = path.join(f.directory, 'plain.md');
  await writeFile(input, 'The synthetic night beacon is green.');
  assert.equal((await command(f, 'remember', '--file', input)).code, 0);
  const projectFile = path.join(f.vault, '10-Projects', f.project.id + '.md');
  const originalProject = await readFile(projectFile, 'utf8');
  await writeFile(projectFile, originalProject + '\nOwner scribble kept intact.\n');
  const memoryFile = await knowledgeFile(f), absolute = path.join(f.vault, memoryFile);
  await writeFile(absolute, (await readFile(absolute, 'utf8')).replace('is green', 'is blue'));
  const partial = await command(f, 'apply', memoryFile);
  assert.equal(partial.code, 2); assert.equal(partial.data.saved, true); assert.equal(partial.data.vaultUpdated, false);
  assert.doesNotMatch(partial.stderr.join(''), /synthetic night|Owner scribble|session-secret/);
  assert.match((await context(f, 'night beacon')).text, /is blue/);
  assert.equal((await notes(f))[0].revision, 2);
  assert.match(await readFile(projectFile, 'utf8'), /Owner scribble/);
  await writeFile(projectFile, originalProject);
  const finished = await command(f, 'apply', memoryFile);
  assert.equal(finished.code, 0); assert.equal(finished.data.repeated, true);
  assert.equal((await notes(f))[0].revision, 2);
});

test('sync and status are sanitized, search is explicitly the saved copy, and no background worker or remote refresh starts', async () => {
  const f = await fixture(), input = path.join(f.directory, 'plain.md');
  await writeFile(input, 'A synthetic quartz compass is the key.');
  const registry = globalThis as typeof globalThis & { __ashDaybookAutoWorker?: unknown; __ashMemorySyncWorker?: unknown; __ashMacMemoryReturnWorker?: unknown };
  const prior = [registry.__ashDaybookAutoWorker, registry.__ashMemorySyncWorker, registry.__ashMacMemoryReturnWorker];
  const originalFetch = globalThis.fetch; let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('Unexpected network'); };
  try {
    assert.equal((await command(f, 'remember', '--file', input)).code, 0);
    for (const action of ['status', 'sync']) {
      const result = await command(f, action); assert.equal(result.code, 0); assert.doesNotMatch(result.stdout.join(''), /quartz|Synthetic|session-secret|https:/);
    }
    const searched = await command(f, 'search', 'quartz');
    assert.equal(searched.code, 0); assert.equal(searched.data.snapshotOnly, true); assert.match(searched.stdout.join(''), /quartz compass/);
    assert.equal(requests, 0); assert.deepEqual([registry.__ashDaybookAutoWorker, registry.__ashMemorySyncWorker, registry.__ashMacMemoryReturnWorker], prior);
    use(f); const rows = await (await db()).execute('SELECT last_attempt_at,lease_token FROM daybook_source_state');
    assert.equal(rows.rows[0].last_attempt_at, null); assert.equal(rows.rows[0].lease_token, null);
  } finally { globalThis.fetch = originalFetch; }
});

test('missing or remote database never creates a replacement and errors do not print settings', async () => {
  const f = await fixture();
  for (const database of ['file:' + path.join(f.directory, 'missing.db'), 'libsql://secret-token.example']) {
    const environment = path.join(f.directory, randomUUID() + '.mjs');
    await writeFile(environment, 'export const personalEnv=' + JSON.stringify({ ...f.personal, DATABASE_URL: database }) + ';');
    const captured: string[] = [];
    const result = await runAshMemoryCli(['--environment', environment, '--vault', f.vault, 'sync'], { out: value => captured.push(value), err: value => captured.push(value) });
    assert.equal(result, 1); assert.doesNotMatch(captured.join(''), /secret-token|session-secret|owner\.db|missing\.db/);
  }
  await assert.rejects(readFile(path.join(f.directory, 'missing.db')));
});

test('plain note validation rejects metadata, oversized content and unapproved project identities', async () => {
  const f = await fixture();
  for (const text of ['---\nid: pretend\n---\nOwner claim', 'x'.repeat(2001), 'bad\0text']) {
    const input = path.join(f.directory, randomUUID() + '.md'); await writeFile(input, text);
    const result = await command(f, 'remember', '--file', input); assert.equal(result.code, 1);
  }
  const input = path.join(f.directory, 'valid.md'); await writeFile(input, 'A valid plain note.');
  assert.equal((await command(f, 'remember', '--file', input, '--project', randomUUID())).code, 1);
  assert.equal((await notes(f)).length, 0);
  const blocked = await runAshMemoryCli(['--vault', path.join(f.directory, 'OneDrive', 'Memory'), '--environment', f.environment, 'sync'], { out: () => {}, err: () => {} });
  assert.equal(blocked, 1);
});
