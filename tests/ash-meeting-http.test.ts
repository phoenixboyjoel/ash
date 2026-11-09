import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createMeetingHandlers } from '../src/lib/ash-meeting-http';
import { createMeetingService } from '../src/lib/ash-meetings';
import { execute, closeDatabase } from '../src/lib/store';
import { hasDesktopAccess } from '../src/lib/desktop-access';
import { isDesktopRuntime } from '../src/lib/runtime-mode';

const origin = 'http://127.0.0.1:3048', access = 'd'.repeat(64), prior = { ...process.env };
let handlers: ReturnType<typeof createMeetingHandlers>;
before(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ash-meeting-http-'));
  for (const key of ['VERCEL', 'NETLIFY', 'CF_PAGES', 'AWS_LAMBDA_FUNCTION_NAME', 'FUNCTIONS_WORKER_RUNTIME', 'K_SERVICE', 'RENDER', 'RAILWAY_ENVIRONMENT_ID', 'FLY_APP_NAME', 'DYNO']) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'production', ASH_DESKTOP_RUNTIME: '1', DATABASE_URL: `file:${join(directory, 'owner.db')}`, SESSION_SECRET: 'synthetic-test-secret-32characters-long', APP_URL: origin, ASH_DESKTOP_ACCESS_TOKEN: access, ASH_DESKTOP_LAUNCH_TOKEN: 'e'.repeat(64), ASH_MEETING_DIRECTORY: join(directory, 'recordings') });
  await execute("INSERT INTO owners(id,password_hash,session_version,created_at) VALUES('owner','unused',1,?)", [new Date().toISOString()]);
  handlers = createMeetingHandlers(createMeetingService());
});
after(() => { closeDatabase(); for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key]; Object.assign(process.env, prior); });
const req = (suffix: string, method = 'GET', body?: string, extra: Record<string, string> = {}) => new Request(origin + '/api/meetings' + suffix, { method, headers: { origin, 'x-ash-desktop-access': access, ...(body ? { 'content-type': 'application/json' } : {}), ...extra }, ...(body ? { body } : {}) });
test('meeting routes reject anonymous reads and cross-origin writes before mutation', async () => {
  assert.equal(isDesktopRuntime(), true, 'desktop runtime fixture');
  assert.equal(hasDesktopAccess(req('')), true, 'desktop request fixture');
  assert.equal((await handlers.list(new Request(origin + '/api/meetings'))).status, 401);
  const input = { id: randomUUID(), title: 'Synthetic', systemAudio: true, microphone: false };
  assert.equal((await handlers.create(req('', 'POST', JSON.stringify(input), { origin: 'https://elsewhere.example' }))).status, 403);
  assert.equal((await handlers.list(req(''))).status, 200);
  assert.equal((await (await handlers.list(req(''))).json()).meetings.length, 0);
});
test('authenticated upload validates sequence, size, body type and preserves saved chunks on retry', async () => {
  const id = randomUUID();
  assert.equal((await handlers.create(req('', 'POST', JSON.stringify({ id, title: 'Synthetic', systemAudio: false, microphone: false })))).status, 200);
  const audio = (sequence: string, contentType = 'application/octet-stream', length?: string) => req(`/${id}/audio?sequence=${sequence}`, 'POST', 'test-audio', { 'content-type': contentType, ...(length ? { 'content-length': length } : {}) });
  assert.equal((await handlers.audio(audio('0', 'text/plain'), id)).status, 415);
  assert.equal((await handlers.audio(audio('bad'), id)).status, 400);
  assert.equal((await handlers.audio(audio('0', 'application/octet-stream', '9000000'), id)).status, 413);
  const first = await handlers.audio(audio('0'), id); assert.equal(first.status, 200);
  assert.deepEqual(await (await handlers.audio(audio('0'), id)).json(), await first.json());
  assert.equal((await handlers.audio(audio('2'), id)).status, 409);
  assert.equal((await handlers.remove(req(`/${id}`, 'DELETE'), id)).status, 200);
});
