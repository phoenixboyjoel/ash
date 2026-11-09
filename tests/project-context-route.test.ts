import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { GET } from '../src/app/api/projects/[id]/context/route';
import { closeDatabase, createItem, execute, listItems, updateSettings } from '../src/lib/store';
import { sessionCookie, setupOwner } from '../src/lib/auth';

let directory: string;
let cookie: string;
const oldEnv = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'SETUP_TOKEN', 'APP_URL'] as const;

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'daybook-project-context-'));
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  delete process.env.DATABASE_AUTH_TOKEN;
  delete process.env.TURSO_AUTH_TOKEN;
  process.env.SESSION_SECRET = 'project-context-test-only-session-secret-at-least32';
  process.env.SETUP_TOKEN = 'project-context-test-only-setup-token';
  process.env.APP_URL = 'http://localhost:3047';
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN, 'project-context-test-password'));
});
after(async () => {
  closeDatabase();
  for (const key of envKeys) {
    if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key];
  }
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const request = (id: string, authenticated = true) => new Request(`http://localhost:3047/api/projects/${id}/context`, {
  headers: authenticated ? { cookie } : {},
});
const route = (id: string) => ({ params: Promise.resolve({ id }) });

test('project context denies unauthenticated reads before disclosing whether the project exists', async () => {
  const project = await createItem({ kind: 'project', title: 'Private project' });
  for (const id of [project.id, randomUUID()]) {
    const response = await GET(request(id, false), route(id));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store, private');
    assert.deepEqual(await response.json(), { error: 'Please sign in.' });
  }
});

test('authenticated context includes only the selected owner project and its direct links without mutations', async () => {
  await updateSettings({ timezone: 'Pacific/Auckland' });
  const project = await createItem({ kind: 'project', title: 'Selected project', nextAction: 'An existing next step' });
  const task = await createItem({ kind: 'task', title: 'Direct task', projectId: project.id });
  const other = await createItem({ kind: 'project', title: 'Other private project' });
  await createItem({ kind: 'note', title: 'Other private note', projectId: other.id });
  const foreignId = randomUUID();
  const foreign = { ...task, id: foreignId, title: 'Other owner record' };
  await execute('INSERT INTO items(id,owner_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)',
    [foreignId, 'another-owner', JSON.stringify(foreign), task.createdAt, task.updatedAt]);
  const before = await listItems();
  const response = await GET(request(project.id), route(project.id));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store, private');
  const payload = await response.json();
  assert.equal(payload.context.project.id, project.id);
  assert.equal(payload.context.timezone, 'Pacific/Auckland');
  assert.equal(payload.context.nextAction, 'An existing next step');
  assert.deepEqual(payload.context.groups.ready.map((record: { id: string }) => record.id), [task.id]);
  assert.equal(payload.context.linkedCount, 1);
  assert.match(payload.briefing, /Saved project briefing for Ash/);
  assert.doesNotMatch(JSON.stringify(payload), /Other private|Other owner/);
  assert.deepEqual(await listItems(), before);
});

test('missing ids and non-project records return a private 404, not an unrelated record', async () => {
  const note = await createItem({ kind: 'note', title: 'Just a note' });
  for (const id of [randomUUID(), note.id, '']) {
    const response = await GET(request(id), route(id));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store, private');
    assert.deepEqual(await response.json(), { error: 'Project not found.' });
  }
});
