import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createServer } from 'node:http';
import { closeDatabase, execute } from '../src/lib/store';
import { encryptGoogleSecret, ensureGoogleTables, GOOGLE_SCOPES } from '../src/lib/google';
import { handleFundingMailRequest, issueFundingMailDevice } from '../src/lib/ash-funding-mail-gateway';

const directory = mkdtempSync(join(tmpdir(), 'ash-funding-mail-'));
const previousEnv = { ...process.env };
const origin = 'https://funding.example.test';
const email = 'joel@phoenixfeather.games';
const profile = { emailAddress: email, messagesTotal: 10, threadsTotal: 8, historyId: '100' };
const b64 = (text: string) => Buffer.from(text).toString('base64url');
function request(token?: string, body: unknown = { operation: 'profile' }, headers: Record<string, string> = {}) {
  return new Request(`${origin}/api/desktop/funding-mail`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
}
before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: `file:${join(directory, 'mail.db').replaceAll('\\', '/')}`, APP_URL: origin,
    SESSION_SECRET: 'funding-mail-test-session-secret-long-enough', GOOGLE_CLIENT_ID: 'synthetic-client', GOOGLE_CLIENT_SECRET: 'synthetic-secret', INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)', ['owner', 'unused', 1, new Date().toISOString()]);
  await ensureGoogleTables();
});
beforeEach(async () => {
  await execute('DELETE FROM google_accounts');
  if ((await execute("SELECT name FROM sqlite_master WHERE name='ash_funding_mail_devices'")).rows.length) {
    await execute('DELETE FROM ash_funding_mail_rate'); await execute('DELETE FROM ash_funding_mail_renewals'); await execute('DELETE FROM ash_funding_mail_devices');
  }
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function account(options: { email?: string; scopes?: string[]; expired?: boolean; id?: string } = {}) {
  const id = options.id || 'studio';
  const credentials = encryptGoogleSecret({ accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: options.expired ? 0 : Date.now() + 3600_000, scopes: options.scopes || [GOOGLE_SCOPES.gmail, 'openid', 'email'] }, `account:owner:${id}`);
  await execute('INSERT INTO google_accounts(id,owner_id,subject,email,credentials,gmail_enabled) VALUES(?,?,?,?,?,1)', [id, 'owner', `subject-${id}`, options.email || email, credentials]);
}

test('unauthorized, browser and other desktop grants cannot reach a provider', async t => {
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('must not call'); });
  assert.equal((await handleFundingMailRequest(request())).status, 401);
  assert.equal((await handleFundingMailRequest(request(`ashd_${'a'.repeat(43)}`))).status, 401);
  await account();
  const grant = await issueFundingMailDevice('owner', 'Synthetic Mac');
  for (const headers of [
    { origin }, { 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-mode': 'cors', origin },
    { 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
    { 'sec-fetch-mode': 'cors', 'sec-fetch-user': '?1' },
    { 'sec-fetch-mode': 'cors', 'sec-fetch-storage-access': 'none' },
    { 'sec-fetch-mode': 'navigate' }, { 'sec-fetch-mode': 'no-cors' },
    { 'sec-fetch-mode': 'same-origin' }, { 'sec-fetch-mode': 'CORS' },
    { 'sec-fetch-mode': 'cors, cors' },
  ] as Record<string, string>[]) {
    assert.equal((await handleFundingMailRequest(request(grant.token, { operation: 'profile' }, headers))).status, 403);
  }
  assert.equal(calls, 0);
  const stored = (await execute('SELECT token_hash,scope FROM ash_funding_mail_devices WHERE id=?', [grant.device.id])).rows[0];
  assert.equal(stored.scope, 'funding_mail:read');
  assert.equal(stored.token_hash, createHash('sha256').update(grant.token).digest('hex'));
  assert.equal(Date.parse(grant.device.expiresAt) - Date.parse(grant.device.createdAt), 30 * 86400_000);
  await assert.rejects(issueFundingMailDevice('other-owner', 'No'), /owner/i);
});

test('only the unique readonly studio account is eligible, and a live wrong profile blocks search', async t => {
  const grant = await issueFundingMailDevice('owner', 'Identity test');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    calls++; assert.match(String(input), /\/users\/me\/profile$/);
    return Response.json({ ...profile, emailAddress: 'personal@example.test' });
  });
  await account({ email: 'personal@example.test', id: 'personal' });
  assert.equal((await handleFundingMailRequest(request(grant.token, { operation: 'list', query: 'in:anywhere' }))).status, 403);
  assert.equal(calls, 0);
  await account();
  const wrong = await handleFundingMailRequest(request(grant.token, { operation: 'list', query: 'in:anywhere' }));
  assert.equal(wrong.status, 403); assert.equal((await wrong.json()).providerRequests, 1); assert.equal(calls, 1);
  await account({ id: 'duplicate' });
  assert.equal((await handleFundingMailRequest(request(grant.token))).status, 403);
  assert.equal(calls, 1);
  await execute('DELETE FROM google_accounts');
  await account({ scopes: [GOOGLE_SCOPES.gmail, 'https://www.googleapis.com/auth/gmail.modify'] });
  assert.equal((await handleFundingMailRequest(request(grant.token))).status, 403); assert.equal(calls, 1);
});

test('list includes read Spam and Trash mail, preserves pagination and accounts for profile requests', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Pagination');
  const calls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); calls.push(url); assert.equal(init?.method || 'GET', 'GET');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer synthetic-access');
    if (url.pathname.endsWith('/profile')) return Response.json(profile);
    assert.equal(url.pathname, '/gmail/v1/users/me/messages');
    assert.equal(url.searchParams.get('includeSpamTrash'), 'true');
    assert.equal(url.searchParams.get('q'), 'from:fund@example.test after:2026/01/01');
    assert.equal(url.searchParams.get('maxResults'), '25');
    assert.equal(url.searchParams.has('labelIds'), false);
    return Response.json(url.searchParams.has('pageToken') ? { messages: [{ id: 'b2', threadId: 't2' }], resultSizeEstimate: 2 } : { messages: [{ id: 'a1', threadId: 't1' }], nextPageToken: 'next-private-page', resultSizeEstimate: 2 });
  });
  const firstResponse = await handleFundingMailRequest(request(token, { operation: 'list', query: 'from:fund@example.test after:2026/01/01', maxResults: 25 }));
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json(); assert.equal(first.providerRequests, 2); assert.equal(first.accountEmail, email);
  assert.deepEqual(first.list, { messages: [{ id: 'a1', threadId: 't1' }], nextPageToken: 'next-private-page', resultSizeEstimate: 2 });
  const second = await (await handleFundingMailRequest(request(token, { operation: 'list', query: first.query, maxResults: 25, pageToken: first.list.nextPageToken }))).json();
  assert.deepEqual(second.list.messages, [{ id: 'b2', threadId: 't2' }]); assert.equal(second.providerRequests, 2);
  assert.equal(calls.length, 4); assert.equal(calls[3].searchParams.get('pageToken'), 'next-private-page');
  assert.match(firstResponse.headers.get('cache-control') || '', /no-store/);
  assert.equal(JSON.stringify(first).includes('synthetic-access'), false);
});

test('full message evidence retains all headers, MIME bodies and hydrates only scoped DSN evidence parts', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Full body');
  const message = { id: 'a1', threadId: 't1', labelIds: ['INBOX', 'SPAM'], internalDate: '1795300000000', historyId: '110', sizeEstimate: 1000, snippet: 'preview', payload: {
    mimeType: 'multipart/report', partId: '', filename: '', headers: [{ name: 'From', value: 'mailer-daemon@example.test' }, { name: 'To', value: email }, { name: 'Content-Type', value: 'multipart/report; report-type=delivery-status' }], body: { size: 0 }, parts: [
      { partId: '0', mimeType: 'text/plain', filename: '', headers: [], body: { size: 9, data: b64('notice') } },
      { partId: '1', mimeType: 'message/delivery-status', filename: '', headers: [], body: { size: 60, attachmentId: 'dsn-part' } },
      { partId: '2', mimeType: 'message/rfc822', filename: 'original.eml', headers: [], body: { size: 50, attachmentId: 'original-part' } },
      { partId: '3', mimeType: 'application/pdf', filename: 'unrelated.pdf', headers: [], body: { size: 200, attachmentId: 'not-permitted' } },
    ] } };
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input)); paths.push(url.pathname);
    if (url.pathname.endsWith('/profile')) return Response.json(profile);
    if (url.pathname.endsWith('/dsn-part')) return Response.json({ size: 60, data: b64('Final-Recipient: rfc822; fund@example.test\r\nAction: failed\r\nStatus: 5.1.1') });
    if (url.pathname.endsWith('/original-part')) return Response.json({ size: 50, data: b64('Message-ID: <original@example.test>\r\nTo: fund@example.test\r\n\r\nOriginal exact body') });
    assert.equal(url.searchParams.get('format'), 'full'); assert.equal(url.searchParams.has('metadataHeaders'), false);
    return Response.json(message);
  });
  const response = await handleFundingMailRequest(request(token, { operation: 'get', messageId: 'a1' }));
  assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.providerRequests, 4); assert.deepEqual(result.message.payload.headers, message.payload.headers);
  assert.deepEqual(result.message.labelIds, ['INBOX', 'SPAM']); assert.equal(result.message.internalDate, message.internalDate);
  assert.match(Buffer.from(result.message.payload.parts[1].body.data, 'base64url').toString(), /Status: 5.1.1/);
  assert.match(Buffer.from(result.message.payload.parts[2].body.data, 'base64url').toString(), /Original exact body/);
  assert.equal(result.message.payload.parts[3].body.data, undefined);
  assert.equal(paths.some(path => path.includes('not-permitted')), false);
});

test('bounded input rejects extra account, path injection and excessive result sizes before provider calls', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Input limits');
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json(profile); });
  for (const body of [{ operation: 'list', query: 'all', maxResults: 101 }, { operation: 'list', query: 'x'.repeat(4097) }, { operation: 'get', messageId: '../profile' }, { operation: 'get', messageId: 'a1', attachmentId: 'arbitrary' }, { operation: 'profile', accountEmail: 'personal@example.test' }, { operation: 'send', raw: 'data' }]) {
    assert.equal((await handleFundingMailRequest(request(token, body))).status, 400);
  }
  assert.equal(calls, 0);
});

test('oversized or malformed provider evidence is rejected with no clean result or provider details', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Payload limits');
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).endsWith('/profile') ? Response.json(profile) : new Response('x'.repeat(8 * 1024 * 1024 + 1)));
  const large = await handleFundingMailRequest(request(token, { operation: 'get', messageId: 'a1' }));
  assert.equal(large.status, 413); const result = await large.json(); assert.equal(result.providerRequests, 2); assert.equal(result.message, undefined);
  assert.equal(JSON.stringify(result).includes('xxxxxxxxxxxxxxxx'), false);
});

test('renewal replays its immutable receipt and cannot revive revoked or expired grants', async t => {
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('renew is local only'); });
  const initial = await issueFundingMailDevice('owner', 'Renew');
  const requestId = randomUUID();
  await execute('UPDATE ash_funding_mail_devices SET expires_at=? WHERE id=?', [new Date(Date.now() + 10000).toISOString(), initial.device.id]);
  const first = await (await handleFundingMailRequest(request(initial.token, { operation: 'renew', requestId }))).json();
  assert.equal(first.providerRequests, 0); assert.equal(first.renewal.replayed, false);
  assert.ok(Date.parse(first.renewal.device.expiresAt) >= Date.now() + 29 * 86400_000);
  const second = await (await handleFundingMailRequest(request(initial.token, { operation: 'renew', requestId }))).json();
  assert.equal(second.renewal.replayed, true); assert.deepEqual(second.renewal.device, first.renewal.device);
  assert.equal(JSON.stringify(second).includes(initial.token), false);
  await execute('UPDATE ash_funding_mail_devices SET revoked_at=? WHERE id=?', [new Date().toISOString(), initial.device.id]);
  assert.equal((await handleFundingMailRequest(request(initial.token, { operation: 'renew', requestId }))).status, 401);
  const expired = await issueFundingMailDevice('owner', 'Expired', Date.now() - 31 * 86400_000);
  assert.equal((await handleFundingMailRequest(request(expired.token, { operation: 'renew', requestId: randomUUID() }))).status, 401);
  assert.equal(calls, 0);
});

test('refresh requests count against the provider budget and do not expose refreshed OAuth secrets', async t => {
  await account({ expired: true }); const { token } = await issueFundingMailDevice('owner', 'Refresh');
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('oauth2.googleapis.com/token')) {
      assert.equal(init?.method, 'POST'); return Response.json({ access_token: 'new-synthetic-access', expires_in: 3600, scope: GOOGLE_SCOPES.gmail, token_type: 'Bearer' });
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer new-synthetic-access');
    return Response.json(profile);
  });
  const response = await handleFundingMailRequest(request(token));
  assert.equal(response.status, 200); const body = await response.json(); assert.equal(body.providerRequests, 2);
  assert.equal(JSON.stringify(body).includes('synthetic'), false);
});

test('provider budget and persistent rate limits stop before issuing an extra HTTP request', async t => {
  await account(); const { token, device } = await issueFundingMailDevice('owner', 'Budget');
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json(profile); });
  const limited = await handleFundingMailRequest(request(token, { operation: 'list', query: 'from:fund@example.test', maxProviderRequests: 1 }));
  assert.equal(limited.status, 429); assert.equal((await limited.json()).providerRequests, 1); assert.equal(calls, 1);
  await execute('UPDATE ash_funding_mail_rate SET count=80 WHERE device_id=?', [device.id]);
  const throttled = await handleFundingMailRequest(request(token));
  assert.equal(throttled.status, 429); assert.equal((await throttled.json()).providerRequests, 0); assert.equal(calls, 1);
});

test('missing full body evidence cannot be returned as a complete message', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Missing body');
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).endsWith('/profile') ? Response.json(profile) : Response.json({ id: 'a1', threadId: 't1', labelIds: ['SENT'], internalDate: '1795300000000', sizeEstimate: 99, payload: { mimeType: 'text/plain', headers: [], body: { size: 99 } } }));
  const response = await handleFundingMailRequest(request(token, { operation: 'get', messageId: 'a1' }));
  assert.equal(response.status, 502); assert.equal((await response.json()).message, undefined);
});

test('ordinary attached text and nondelivery reports cannot authorize arbitrary attachment reads', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Attachment boundary');
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname; paths.push(path);
    if (path.endsWith('/profile')) return Response.json(profile);
    if (path.includes('/attachments/')) return Response.json({ size: 6, data: b64('secret') });
    return Response.json({ id: 'a1', threadId: 't1', labelIds: ['INBOX'], internalDate: '1795300000000', sizeEstimate: 99, payload: { mimeType: 'multipart/report', headers: [{ name: 'Content-Type', value: 'multipart/report; report-type=disposition-notification' }], body: { size: 0 }, parts: [
      { mimeType: 'text/plain', filename: 'arbitrary.txt', headers: [], body: { size: 6, attachmentId: 'private-text' } },
      { mimeType: 'message/rfc822', filename: 'ordinary.eml', headers: [], body: { size: 6, attachmentId: 'private-original' } },
    ] } });
  });
  const response = await handleFundingMailRequest(request(token, { operation: 'get', messageId: 'a1' }));
  assert.equal(response.status, 200); assert.equal((await response.json()).providerRequests, 2);
  assert.equal(paths.some(path => path.includes('/attachments/')), false);
});

test('refreshed write scopes are rejected before profile access and are not persisted', async t => {
  await account({ expired: true }); const { token } = await issueFundingMailDevice('owner', 'Refresh scope');
  const original = (await execute('SELECT credentials FROM google_accounts WHERE id=?', ['studio'])).rows[0].credentials;
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ access_token: 'do-not-store', expires_in: 3600, scope: `${GOOGLE_SCOPES.gmail} https://www.googleapis.com/auth/gmail.modify` }); });
  const response = await handleFundingMailRequest(request(token));
  assert.equal(response.status, 403); assert.equal((await response.json()).providerRequests, 1); assert.equal(calls, 1);
  assert.equal((await execute('SELECT credentials FROM google_accounts WHERE id=?', ['studio'])).rows[0].credentials, original);
});

test('concurrent renewal retries extend once and keep a single immutable receipt', async () => {
  const { token, device } = await issueFundingMailDevice('owner', 'Concurrent renewal'); const requestId = randomUUID();
  const responses = await Promise.all([handleFundingMailRequest(request(token, { operation: 'renew', requestId })), handleFundingMailRequest(request(token, { operation: 'renew', requestId }))]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  const bodies = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(bodies.map(body => body.renewal.replayed).sort(), [false, true]);
  assert.deepEqual(bodies[0].renewal.device, bodies[1].renewal.device);
  assert.equal((await execute('SELECT count(*) AS count FROM ash_funding_mail_renewals WHERE device_id=?', [device.id])).rows[0].count, 1);
});

test('caller cancellation terminates a hanging provider read and reports incomplete coverage', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Deadline'); const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async () => { setTimeout(() => controller.abort(), 5); return new Promise<Response>(() => {}); });
  const original = request(token); const started = Date.now();
  const response = await handleFundingMailRequest(new Request(original, { signal: controller.signal }));
  assert.equal(response.status, 504); assert.equal((await response.json()).providerRequests, 1); assert.ok(Date.now() - started < 1000);
});

test('malformed provider pages or failed provider requests never become successful empty coverage', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Incomplete page'); let failed = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).endsWith('/profile') ? Response.json(profile) : failed ? Response.json({ error: { message: 'private-provider-details' } }, { status: 503 }) : Response.json({ messages: [{ id: 'a1' }] }));
  const malformed = await handleFundingMailRequest(request(token, { operation: 'list', query: 'from:fund@example.test' }));
  assert.equal(malformed.status, 502); assert.equal((await malformed.json()).providerRequests, 2);
  failed = true;
  const failure = await handleFundingMailRequest(request(token, { operation: 'list', query: 'from:fund@example.test' }));
  assert.equal(failure.status, 502); const result = await failure.json(); assert.equal(result.providerRequests, 2);
  assert.equal(JSON.stringify(result).includes('private-provider-details'), false); assert.equal(result.list, undefined);
});

test('an unlabeled complete archived message remains readable without inventing labels', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Unlabeled');
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => String(input).endsWith('/profile') ? Response.json(profile) : Response.json({ id: 'a1', threadId: 't1', internalDate: '1795300000000', sizeEstimate: 5, payload: { mimeType: 'text/plain', headers: [], body: { size: 5, data: b64('Hello') } } }));
  const response = await handleFundingMailRequest(request(token, { operation: 'get', messageId: 'a1' }));
  assert.equal(response.status, 200); assert.deepEqual((await response.json()).message.labelIds, []);
});

test('unavailable Google server configuration returns safe monitoring health without provider access', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Configuration health');
  const saved = process.env.GOOGLE_CLIENT_SECRET; delete process.env.GOOGLE_CLIENT_SECRET;
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json(profile); });
  try {
    const response = await handleFundingMailRequest(request(token));
    assert.equal(response.status, 503); const body = await response.json(); assert.equal(body.providerRequests, 0);
    assert.equal(JSON.stringify(body).includes('synthetic'), false); assert.equal(calls, 0);
  } finally { process.env.GOOGLE_CLIENT_SECRET = saved; }
});

test('disconnecting the Google account or revoking the device during profile cannot authorize a later search', async t => {
  await account(); const { token, device } = await issueFundingMailDevice('owner', 'In-flight revocation'); let mode = 'account'; let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    calls++;
    if (String(input).endsWith('/profile')) {
      if (mode === 'account') await execute('DELETE FROM google_accounts WHERE id=?', ['studio']);
      else await execute('UPDATE ash_funding_mail_devices SET revoked_at=? WHERE id=?', [new Date().toISOString(), device.id]);
      return Response.json(profile);
    }
    return Response.json({ messages: [] });
  });
  const disconnected = await handleFundingMailRequest(request(token, { operation: 'list', query: 'from:fund@example.test' }));
  assert.equal(disconnected.status, 403); assert.equal((await disconnected.json()).providerRequests, 1); assert.equal(calls, 1);
  await account(); mode = 'device';
  const revoked = await handleFundingMailRequest(request(token, { operation: 'list', query: 'from:fund@example.test' }));
  assert.equal(revoked.status, 401); assert.equal((await revoked.json()).providerRequests, 1); assert.equal(calls, 2);
});


test('native Node fetch cors metadata alone reaches the private gateway with a valid dedicated bearer', async t => {
  await account(); const { token } = await issueFundingMailDevice('owner', 'Native Node fetch');
  const nativeFetch = globalThis.fetch; let providerCalls = 0; let receivedMode: string | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    providerCalls++; assert.match(String(input), /\/users\/me\/profile$/); return Response.json(profile);
  });
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const headers = new Headers(); for (const [key, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      receivedMode = headers.get('sec-fetch-mode') || undefined;
      assert.equal(headers.has('origin'), false); assert.equal(headers.has('sec-fetch-site'), false);
      const response = await handleFundingMailRequest(new Request('https://funding.example.test/api/desktop/funding-mail', { method: 'POST', headers, body: Buffer.concat(chunks).toString('utf8') }));
      outgoing.writeHead(response.status, { 'content-type': 'application/json' }); outgoing.end(await response.text());
    })().catch(() => { outgoing.writeHead(500); outgoing.end('{}'); });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const response = await nativeFetch('http://127.0.0.1:' + address.port + '/api/desktop/funding-mail', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'profile' }) });
    assert.equal(receivedMode, 'cors'); assert.equal(response.status, 200); const body = await response.json();
    assert.equal(body.accountEmail, email); assert.equal(body.providerRequests, 1); assert.equal(providerCalls, 1);
    assert.equal((await handleFundingMailRequest(request(undefined, { operation: 'profile' }, { 'sec-fetch-mode': 'cors' }))).status, 401);
    assert.equal((await handleFundingMailRequest(request('ashd_' + 'a'.repeat(43), { operation: 'profile' }, { 'sec-fetch-mode': 'cors' }))).status, 401);
    assert.equal(providerCalls, 1);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
