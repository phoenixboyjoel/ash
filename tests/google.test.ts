import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { signSession } from '../src/lib/auth';
import { closeDatabase, execute, getItem, listItems, updateItem } from '../src/lib/store';
import { completeGoogleOAuth, consumeGoogleOAuthState, decryptGoogleSecret, disconnectGoogle, encryptGoogleSecret, ensureGoogleTables, getGoogleStatus, GOOGLE_SCOPES, googleConfiguration, normalizeGoogleEvent, readGoogleEvents, startGoogleOAuth, syncGoogle } from '../src/lib/google';
import { GET as getStatus } from '../src/app/api/google/route';
import { POST as startRoute } from '../src/app/api/google/start/route';

const directory = mkdtempSync(join(tmpdir(), 'organizer-google-test-'));
const previousEnv = { ...process.env };
const instant = new Date();
let sessionVersion = 1;
before(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: `file:${join(directory, 'google.db').replaceAll('\\', '/')}`,
    APP_URL: 'https://organizer.example.test', SESSION_SECRET: 'test-session-secret-that-is-long-enough',
    GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'test-client-secret',
    INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  });
  await execute('INSERT INTO owners(id,password_hash,session_version,created_at) VALUES(?,?,?,?)', ['owner', 'unused-test-hash', sessionVersion, instant.toISOString()]);
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function signedRequest(path = '/api/google/start', body?: unknown) {
  return new Request(`https://organizer.example.test${path}`, { method: body ? 'POST' : 'GET', headers: { Cookie: `organizer_session=${signSession('owner', sessionVersion)}`, Origin: 'https://organizer.example.test', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
type Identity = { sub: string; email: string };
async function connection(identity: Identity, capability: 'calendar' | 'gmail', accountId?: string, scopes?: string[]) {
  const started = await startGoogleOAuth(signedRequest(), capability, accountId);
  const authURL = new URL(started.url);
  const callback = new Request(`https://organizer.example.test/api/google/callback?code=test-code&state=${authURL.searchParams.get('state')}`, { headers: { Cookie: started.cookie.split(';')[0] } });
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), authURL.searchParams.get('code_challenge'));
      assert.equal(form.get('redirect_uri'), 'https://organizer.example.test/api/google/callback');
      return json({ access_token: `access-${identity.sub}`, refresh_token: `refresh-${identity.sub}`, expires_in: 3600, scope: ['openid', 'email', ...(scopes || [GOOGLE_SCOPES[capability]])].join(' ') });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return json({ ...identity, email_verified: true });
    throw new Error(`Unexpected test network request: ${url}`);
  };
  const result = await completeGoogleOAuth(callback, fetcher);
  return { ...result, callback, fetcher };
}

test('Google reports configuration honestly, protects status, and does not expose stored credentials', async () => {
  assert.equal((await getStatus(new Request('https://organizer.example.test/api/google'))).status, 401);
  const key = process.env.INTEGRATION_ENCRYPTION_KEY;
  delete process.env.INTEGRATION_ENCRYPTION_KEY;
  assert.equal(googleConfiguration().configured, false);
  assert.deepEqual(await readGoogleEvents(), { events: [], staleAccounts: [] });
  process.env.INTEGRATION_ENCRYPTION_KEY = 'bad-key';
  assert.equal(googleConfiguration().configured, false);
  process.env.INTEGRATION_ENCRYPTION_KEY = key;
  const crossOrigin = new Request('https://organizer.example.test/api/google/start', { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ capability: 'calendar' }) });
  assert.equal((await startRoute(crossOrigin)).status, 403);
});

test('credential encryption is randomized, tamper-evident and bound to its account', () => {
  const secret = { refreshToken: 'keep-private', accessToken: 'also-private' };
  const first = encryptGoogleSecret(secret, 'account:owner:a');
  const second = encryptGoogleSecret(secret, 'account:owner:a');
  assert.notEqual(first, second);
  assert.equal(first.includes('keep-private'), false);
  assert.deepEqual(decryptGoogleSecret(first, 'account:owner:a'), secret);
  assert.throws(() => decryptGoogleSecret(first, 'account:owner:b'), /cannot be opened/);
  const pieces = first.split('.'); pieces[3] = `A${pieces[3].slice(1)}`;
  if (pieces.join('.') === first) pieces[3] = `B${pieces[3].slice(1)}`;
  assert.throws(() => decryptGoogleSecret(pieces.join('.'), 'account:owner:a'), /cannot be opened/);
});

test('OAuth requests use separate scopes, PKCE, single-use state and a Secure Lax session-bound cookie', async () => {
  const first = await startGoogleOAuth(signedRequest(), 'calendar');
  const url = new URL(first.url);
  assert.equal(url.searchParams.get('scope')?.includes(GOOGLE_SCOPES.gmail), false);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(first.cookie, /HttpOnly; Secure; SameSite=Lax/);
  assert.match(first.cookie, /Path=\/api\/google\/callback/);
  const other = await startGoogleOAuth(signedRequest(), 'gmail');
  const wrong = new Request('https://organizer.example.test/api/google/callback', { headers: { Cookie: other.cookie.split(';')[0] } });
  await assert.rejects(consumeGoogleOAuthState(wrong, url.searchParams.get('state')!), /invalid|expired/);
  const right = new Request('https://organizer.example.test/api/google/callback', { headers: { Cookie: first.cookie.split(';')[0] } });
  const pending = await consumeGoogleOAuthState(right, url.searchParams.get('state')!);
  assert.equal(pending.capability, 'calendar');
  await assert.rejects(consumeGoogleOAuthState(right, url.searchParams.get('state')!), /already used/);
});

test('logout or expired state cancels an in-flight OAuth request without the Strict session cookie', async () => {
  const started = await startGoogleOAuth(signedRequest(), 'calendar');
  const url = new URL(started.url);
  const callback = new Request('https://organizer.example.test/api/google/callback', { headers: { Cookie: started.cookie.split(';')[0] } });
  sessionVersion++;
  await execute('UPDATE owners SET session_version=? WHERE id=?', [sessionVersion, 'owner']);
  await assert.rejects(consumeGoogleOAuthState(callback, url.searchParams.get('state')!), /invalid|expired/);
  const next = await startGoogleOAuth(signedRequest(), 'calendar');
  await assert.rejects(consumeGoogleOAuthState(new Request(callback.url, { headers: { Cookie: next.cookie.split(';')[0] } }), new URL(next.url).searchParams.get('state')!, Date.now() + 601000), /expired/);
});

const firstIdentity = { sub: 'subject-first', email: 'first@example.test' };
const secondIdentity = { sub: 'subject-second', email: 'second@example.test' };
let firstId = ''; let secondId = '';
test('multiple accounts use stable provider identity; separately enabling Gmail preserves calendar permission', async () => {
  firstId = (await connection(firstIdentity, 'calendar')).accountId;
  secondId = (await connection(secondIdentity, 'calendar')).accountId;
  assert.notEqual(firstId, secondId);
  assert.equal((await connection(firstIdentity, 'gmail', firstId, [GOOGLE_SCOPES.calendar, GOOGLE_SCOPES.gmail])).accountId, firstId);
  const status = await getGoogleStatus();
  assert.equal(status.accounts.length, 2);
  assert.equal(status.accounts.find(a => a.id === firstId)?.calendarEnabled, true);
  assert.equal(status.accounts.find(a => a.id === firstId)?.gmailEnabled, true);
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes('refresh-subject'), false);
  assert.equal(serialized.includes('access-subject'), false);
  assert.equal(serialized.includes('subject-first'), false);
  await assert.rejects(connection(secondIdentity, 'gmail', firstId), /different Google account/);
});

function sourceEvent(id: string, fields: object = {}) {
  return { id, summary: id, start: { date: '2026-11-01' }, end: { date: '2026-11-02' }, ...fields };
}
function mail(id: string, date = instant.getTime()) {
  return { id, internalDate: String(date), labelIds: ['UNREAD'], snippet: 'A small excerpt &amp; no attachment.', payload: { headers: [{ name: 'Subject', value: `Subject ${id}` }, { name: 'From', value: 'sender@example.test' }] } };
}

test('all-day semantics preserve dates and exclusive end; timed events preserve their instant', () => {
  const allDay = normalizeGoogleEvent(sourceEvent('all-day'), { id: firstId, email: firstIdentity.email }, 'America/Los_Angeles')!;
  assert.equal(allDay.start, '2026-11-01'); assert.equal(allDay.end, '2026-11-02'); assert.equal(allDay.allDay, true);
  const timed = normalizeGoogleEvent(sourceEvent('timed', { start: { dateTime: '2026-11-01T08:00:00-08:00' }, end: { dateTime: '2026-11-01T09:00:00-08:00' } }), { id: firstId, email: firstIdentity.email })!;
  assert.equal(timed.start, '2026-11-01T16:00:00.000Z');
  assert.equal(normalizeGoogleEvent(sourceEvent('cancelled', { status: 'cancelled' }), { id: firstId, email: firstIdentity.email }), null);
  assert.equal(normalizeGoogleEvent(sourceEvent('declined', { attendees: [{ self: true, responseStatus: 'declined' }] }), { id: firstId, email: firstIdentity.email }), null);
});

test('calendar pagination builds one snapshot and Gmail metadata imports deduplicate', async () => {
  const requested: URL[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); requested.push(url);
    assert.equal(init?.method, undefined); // Read-only provider requests.
    if (url.pathname.includes('/calendar/')) {
      assert.equal(url.searchParams.get('singleEvents'), 'true'); assert.equal(url.searchParams.get('showDeleted'), 'true');
      assert.equal(Date.parse(url.searchParams.get('timeMax')!) - Date.parse(url.searchParams.get('timeMin')!), 97 * 86400000);
      return url.searchParams.has('pageToken') ? json({ items: [sourceEvent('cancelled', { status: 'cancelled' }), sourceEvent('declined', { attendees: [{ self: true, responseStatus: 'declined' }] })] }) : json({ items: [sourceEvent('recurring-instance-1'), sourceEvent('cancelled')], nextPageToken: 'page-two', timeZone: 'America/Los_Angeles' });
    }
    if (url.pathname.endsWith('/messages')) {
      assert.equal(url.searchParams.get('q'), 'is:unread newer_than:30d');
      return url.searchParams.has('pageToken') ? json({ messages: [{ id: 'same-mail-id' }] }) : json({ messages: [{ id: 'old-mail-id' }], nextPageToken: 'mail-page-two' });
    }
    assert.equal(url.searchParams.get('format'), 'full');
    assert.equal(url.searchParams.get('fields'), 'id,internalDate,labelIds,snippet,payload/headers');
    return json(mail(url.pathname.split('/').pop()!, url.pathname.endsWith('old-mail-id') ? instant.getTime() - 40 * 86400000 : instant.getTime()));
  };
  const first = await syncGoogle('owner', firstId, { fetcher, now: instant });
  assert.equal(first.errors.length, 0);
  assert.equal(first.importedNotes, 1);
  assert.deepEqual(first.events.filter(e => e.accountId === firstId).map(e => e.id), [`${firstId}:recurring-instance-1`]);
  assert.equal((await syncGoogle('owner', firstId, { fetcher, now: instant })).importedNotes, 0);
  assert.ok(requested.some(url => url.searchParams.get('pageToken') === 'page-two'));
  const notes = (await listItems()).filter(i => i.source === 'gmail');
  assert.equal(notes.length, 1); assert.ok(notes[0].rawText.includes(firstIdentity.email));
});

test('the same Gmail message ID in a different account does not collide', async () => {
  await connection(secondIdentity, 'gmail', secondId, [GOOGLE_SCOPES.calendar, GOOGLE_SCOPES.gmail]);
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.includes('/calendar/')) return json({ items: [sourceEvent('recurring-instance-1')] });
    if (url.pathname.endsWith('/messages')) return json({ messages: [{ id: 'same-mail-id' }] });
    return json(mail('same-mail-id'));
  };
  const result = await syncGoogle('owner', secondId, { fetcher, now: instant });
  assert.equal(result.importedNotes, 1);
  assert.equal(result.events.filter(event => event.id.endsWith('recurring-instance-1')).length, 2);
  assert.equal((await listItems()).filter(i => i.source === 'gmail').length, 2);
});

test('failed second calendar page preserves the previous complete snapshot and marks it stale', async () => {
  const before = await readGoogleEvents();
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.includes('/calendar/')) return url.searchParams.has('pageToken') ? json({ error: 'raw-error-must-stay-private' }, 500) : json({ items: [sourceEvent('must-not-replace-good-snapshot')], nextPageToken: 'fail-next' });
    return json({ messages: [] });
  };
  const result = await syncGoogle('owner', firstId, { fetcher, now: instant });
  assert.deepEqual(result.events, before.events);
  assert.ok(result.staleAccounts.includes(firstId));
  assert.equal(JSON.stringify(result).includes('raw-error-must-stay-private'), false);
  assert.ok(result.errors.length);
});

test('per-account sync mutex prevents concurrent provider reads and duplicate imports', async () => {
  let release!: () => void; let entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const begun = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  const fetcher: typeof fetch = async input => {
    calls++; entered(); await waiting;
    return String(input).includes('/calendar/') ? json({ items: [] }) : json({ messages: [] });
  };
  const first = syncGoogle('owner', secondId, { fetcher, now: instant });
  await begun;
  const second = await syncGoogle('owner', secondId, { fetcher, now: instant });
  assert.match(second.errors[0].message, /already running/);
  assert.equal(calls, 1);
  release(); await first;
});

test('expired or revoked refresh token preserves snapshots and reports only a safe reconnect message', async () => {
  const record = (await execute('SELECT credentials FROM google_accounts WHERE id=?', [firstId])).rows[0];
  const credentials = decryptGoogleSecret<Record<string, unknown>>(String(record.credentials), `account:owner:${firstId}`);
  await execute('UPDATE google_accounts SET credentials=? WHERE id=?', [encryptGoogleSecret({ ...credentials, expiresAt: 0 }, `account:owner:${firstId}`), firstId]);
  const before = await readGoogleEvents();
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    assert.equal(String(input), 'https://oauth2.googleapis.com/token');
    assert.equal(new URLSearchParams(String(init?.body)).get('grant_type'), 'refresh_token');
    return json({ error: 'invalid_grant', error_description: 'private-account-error-detail' }, 400);
  };
  const result = await syncGoogle('owner', firstId, { fetcher, now: instant });
  assert.equal(calls, 1);
  assert.deepEqual(result.events, before.events);
  assert.match(result.errors[0].message, /Reconnect/);
  assert.equal(JSON.stringify(result).includes('private-account-error-detail'), false);
});

test('the first Gmail batch never fetches more than 25 snippets or any attachments', async () => {
  const list = Array.from({ length: 40 }, (_, i) => ({ id: `bounded-${i}` }));
  let gets = 0;
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname.includes('attachments'), false);
    if (url.pathname.includes('/calendar/')) return json({ items: [] });
    if (url.pathname.endsWith('/messages')) return json({ messages: list, nextPageToken: 'do-not-follow' });
    gets++; return json(mail(url.pathname.split('/').pop()!));
  };
  const result = await syncGoogle('owner', secondId, { fetcher, now: instant });
  assert.equal(gets, 25); assert.equal(result.importedNotes, 25);
});

test('disconnect cancels a callback already exchanging tokens and retains existing imported notes', async () => {
  const started = await startGoogleOAuth(signedRequest(), 'calendar', secondId);
  const state = new URL(started.url).searchParams.get('state');
  const callback = new Request(`https://organizer.example.test/api/google/callback?state=${state}&code=test`, { headers: { Cookie: started.cookie.split(';')[0] } });
  const noteCount = (await listItems()).length;
  const fetcher: typeof fetch = async input => {
    if (String(input).endsWith('/token')) {
      await disconnectGoogle(secondId);
      return json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope: GOOGLE_SCOPES.calendar });
    }
    return json({ ...secondIdentity, email_verified: true });
  };
  await assert.rejects(completeGoogleOAuth(callback, fetcher), /different Google account|connections changed/);
  assert.equal((await getGoogleStatus()).accounts.some(a => a.id === secondId), false);
  assert.equal((await readGoogleEvents()).events.some(e => e.accountId === secondId), false);
  assert.equal((await listItems()).length, noteCount);
});

test('reconnecting the same provider account preserves Gmail import identity across local disconnect', async () => {
  const reconnected = await connection(secondIdentity, 'gmail');
  assert.notEqual(reconnected.accountId, secondId);
  const fetcher: typeof fetch = async input => String(input).includes('/messages?') ? json({ messages: [{ id: 'same-mail-id' }] }) : json(mail('same-mail-id'));
  const result = await syncGoogle('owner', reconnected.accountId, { fetcher, now: instant });
  assert.equal(result.importedNotes, 0);
});

test('large calendar snapshots bulk-save atomically and a failed insert preserves the complete previous snapshot', async () => {
  await connection(firstIdentity, 'calendar', firstId, [GOOGLE_SCOPES.calendar, GOOGLE_SCOPES.gmail]);
  let fail = false;
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    if (!url.pathname.includes('/calendar/')) return json({ messages: [] });
    const page = Number(url.searchParams.get('pageToken') || '0');
    const items = Array.from({ length: 250 }, (_, index) => sourceEvent(fail && page === 3 && index === 249 ? 'atomic-failure' : `large-${page * 250 + index}`));
    return json({ items, ...(page < 3 ? { nextPageToken: String(page + 1) } : {}) });
  };
  const success = await syncGoogle('owner', firstId, { fetcher, now: instant });
  assert.equal(success.errors.length, 0);
  assert.equal(success.events.filter(event => event.accountId === firstId).length, 1000);
  await execute(`CREATE TRIGGER google_test_atomic_failure BEFORE INSERT ON google_events
    WHEN NEW.event_id LIKE '%atomic-failure%' BEGIN SELECT RAISE(ABORT,'injected atomic test failure'); END`);
  try {
    fail = true;
    const result = await syncGoogle('owner', firstId, { fetcher, now: instant });
    assert.ok(result.errors.length);
    assert.deepEqual(result.events, success.events);
    assert.ok(result.staleAccounts.includes(firstId));
    assert.equal(JSON.stringify(result).includes('injected atomic test failure'), false);
  } finally { await execute('DROP TRIGGER google_test_atomic_failure'); }
});

test('successful Google reconnection clears automatic-refresh backoff immediately', async () => {
  await execute(`INSERT INTO google_auto_accounts(account_id,next_due_at,last_attempt_at,failure_count) VALUES(?,?,?,8)
    ON CONFLICT(account_id) DO UPDATE SET next_due_at=excluded.next_due_at,failure_count=8`, [firstId, Date.now() + 6 * 3600000, Date.now()]);
  await connection(firstIdentity, 'calendar', firstId, [GOOGLE_SCOPES.calendar, GOOGLE_SCOPES.gmail]);
  const schedule = (await execute('SELECT next_due_at,failure_count FROM google_auto_accounts WHERE account_id=?', [firstId])).rows[0];
  assert.equal(schedule.next_due_at, 0); assert.equal(schedule.failure_count, 0);
});

test('a stale in-flight failure cannot reinstate backoff after Google reconnects', async () => {
  let reconnected = false;
  const fetcher: typeof fetch = async () => {
    if (!reconnected) {
      reconnected = true;
      await connection(firstIdentity, 'calendar', firstId, [GOOGLE_SCOPES.calendar, GOOGLE_SCOPES.gmail]);
    }
    return json({ error: 'provider-failed-before-reconnection' }, 500);
  };
  const result = await syncGoogle('owner', firstId, { fetcher, now: instant });
  assert.ok(result.errors.length);
  const schedule = (await execute('SELECT next_due_at,failure_count FROM google_auto_accounts WHERE account_id=?', [firstId])).rows[0];
  assert.equal(schedule.next_due_at, 0); assert.equal(schedule.failure_count, 0);
});

test('Gmail backlog progresses beyond the newest25 while checking new mail and preserving reviewed captures', async () => {
  const connected=await connection({sub:'backlog-progress',email:'backlog@example.test'},'gmail');
  const accountId=connected.accountId;
  let phase=0,gets=0;
  const rows=(prefix:string,count:number)=>Array.from({length:count},(_,i)=>({id:`${prefix}-${i}`}));
  const fetcher:typeof fetch=async input=>{
    const url=new URL(String(input));assert.equal(url.pathname.includes('attachments'),false);
    if(url.pathname.endsWith('/messages')){
      assert.equal(url.searchParams.get('q'),'is:unread newer_than:30d');
      const token=url.searchParams.get('pageToken');
      if(token==='backlog-b')return json({messages:rows('tail',5)});
      if(token==='backlog-a')return json({messages:rows('middle',25),nextPageToken:'backlog-b'});
      return json({messages:phase?[{id:'new-arrival'},...rows('head',24)]:rows('head',25),nextPageToken:'backlog-a'});
    }
    gets++;return json(mail(url.pathname.split('/').pop()!));
  };
  const first=await syncGoogle('owner',accountId,{fetcher,now:instant});assert.equal(first.importedNotes,25);assert.equal(gets,25);
  const item=(await listItems()).find(i=>i.title==='Subject head-0')!;
  const edited=await updateItem(item.id,{kind:'task',title:'Chosen follow-up',dueDate:'2026-10-04'});
  phase=1;gets=0;
  const second=await syncGoogle('owner',accountId,{fetcher,now:instant});assert.equal(second.importedNotes,26);assert.equal(gets,50);
  assert.deepEqual(await getItem(item.id),edited);
  assert.equal((await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0].page_token,'backlog-b');
  const third=await syncGoogle('owner',accountId,{fetcher,now:instant});assert.equal(third.importedNotes,5);
  const scan=(await execute('SELECT page_token,cycle_completed_at FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0];assert.equal(scan.page_token,'');assert.ok(scan.cycle_completed_at);
  assert.ok((await execute('SELECT payload FROM email_sources WHERE item_id=?',[item.id])).rows.length);
  assert.equal((await getGoogleStatus()).emailScan.find(s=>s.accountId===accountId)?.continuing,false);
});

test('a failed Gmail page or atomic save retains the checkpoint, and an invalid token restarts safely',async()=>{
  const connected=await connection({sub:'backlog-recovery',email:'recovery@example.test'},'gmail');const accountId=connected.accountId;
  await execute('INSERT INTO google_gmail_scan(account_id,page_token,last_scan_at) VALUES(?,?,?)',[accountId,'saved-page',instant.toISOString()]);
  let failure:'network'|'token'|'none'='network';
  const fetcher:typeof fetch=async input=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/messages')){
      if(url.searchParams.has('pageToken'))return failure==='network'?json({error:'private-failure'},503):failure==='token'?json({error:'private-token'},400):json({messages:[{id:'recover-tail'}]});
      return json({messages:[{id:'recover-head'}]});
    }
    return json(mail(url.pathname.split('/').pop()!));
  };
  assert.ok((await syncGoogle('owner',accountId,{fetcher,now:instant})).errors.length);
  assert.equal((await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0].page_token,'saved-page');
  failure='none';
  await execute("CREATE TRIGGER block_email_source BEFORE INSERT ON email_sources BEGIN SELECT RAISE(FAIL,'test rollback'); END");
  assert.ok((await syncGoogle('owner',accountId,{fetcher,now:instant})).errors.length);
  await execute('DROP TRIGGER block_email_source');
  assert.equal((await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0].page_token,'saved-page');
  assert.equal((await listItems()).some(item=>item.title==='Subject recover-head'),false);
  failure='token';const recovered=await syncGoogle('owner',accountId,{fetcher,now:instant});assert.equal(recovered.errors.length,0);assert.equal(recovered.importedNotes,1);
  assert.equal((await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0].page_token,'');
});

test('an empty saved Gmail page restarts from the fresh head without duplicating or changing reviewed notes',async()=>{
  const {accountId}=await connection({sub:'backlog-no-content',email:'no-content@example.test'},'gmail');
  await execute('INSERT INTO google_gmail_scan(account_id,page_token,last_scan_at) VALUES(?,?,?)',[accountId,'expired-page',instant.toISOString()]);
  const ids=Array.from({length:25},(_,i)=>({id:`no-content-head-${i}`}));
  const fetcher:typeof fetch=async input=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/messages'))return url.searchParams.has('pageToken')?new Response(null,{status:204}):json({messages:ids,nextPageToken:'fresh-checkpoint'});
    return json(mail(url.pathname.split('/').pop()!));
  };
  const first=await syncGoogle('owner',accountId,{fetcher,now:instant});
  assert.equal(first.errors.length,0);assert.equal(first.importedNotes,25);
  const scan=(await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0];
  assert.equal(scan.page_token,'fresh-checkpoint');
  const account=(await execute('SELECT gmail_synced_at,gmail_error FROM google_accounts WHERE id=?',[accountId])).rows[0];
  assert.equal(account.gmail_synced_at,instant.toISOString());assert.equal(account.gmail_error,null);
  const original=(await listItems()).find(item=>item.title==='Subject no-content-head-0')!;
  const reviewed=await updateItem(original.id,{kind:'task',title:'Keep my chosen follow-up',dueDate:'2026-11-02'});
  const repeated=await syncGoogle('owner',accountId,{fetcher,now:instant});
  assert.equal(repeated.errors.length,0);assert.equal(repeated.importedNotes,0);
  assert.deepEqual(await getItem(original.id),reviewed);
});

test('recovery from an empty saved Gmail page commits notes and its replacement checkpoint atomically',async()=>{
  const {accountId}=await connection({sub:'backlog-no-content-atomic',email:'no-content-atomic@example.test'},'gmail');
  await execute('INSERT INTO google_gmail_scan(account_id,page_token,last_scan_at) VALUES(?,?,?)',[accountId,'retain-until-commit',instant.toISOString()]);
  const fetcher:typeof fetch=async input=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/messages'))return url.searchParams.has('pageToken')?new Response(null,{status:204}):json({messages:[{id:'atomic-no-content-head'}]});
    return json(mail('atomic-no-content-head'));
  };
  await execute("CREATE TRIGGER block_no_content_save BEFORE INSERT ON email_sources BEGIN SELECT RAISE(FAIL,'test rollback'); END");
  try {
    assert.ok((await syncGoogle('owner',accountId,{fetcher,now:instant})).errors.length);
    assert.equal((await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0].page_token,'retain-until-commit');
    assert.equal((await listItems()).some(item=>item.title==='Subject atomic-no-content-head'),false);
    assert.equal((await execute('SELECT gmail_synced_at FROM google_accounts WHERE id=?',[accountId])).rows[0].gmail_synced_at,null);
  } finally {await execute('DROP TRIGGER block_no_content_save');}
  const retried=await syncGoogle('owner',accountId,{fetcher,now:instant});
  assert.equal(retried.errors.length,0);assert.equal(retried.importedNotes,1);
  assert.equal((await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0].page_token,'');
});

test('empty fresh Gmail pages and malformed or failed saved pages still preserve the checkpoint',async()=>{
  const {accountId}=await connection({sub:'fail-closed-empty-page',email:'fail-closed@example.test'},'gmail');
  await execute('INSERT INTO google_gmail_scan(account_id,page_token,last_scan_at) VALUES(?,?,?)',[accountId,'saved-checkpoint',instant.toISOString()]);
  for(const failure of ['head-no-content','head-continuation-no-content','saved-malformed','saved-unavailable','saved-unauthorized'] as const){
    let messageReads=0;
    const fetcher:typeof fetch=async input=>{
      const url=new URL(String(input));
      if(url.pathname.endsWith('/messages')){
        const token=url.searchParams.get('pageToken');
        if(!token){
          if(failure==='head-no-content')return new Response(null,{status:204});
          return json({messages:[{id:`blocked-${failure}`}],...(failure==='head-continuation-no-content'?{nextPageToken:'fresh-next'}:{})});
        }
        if(token==='fresh-next')return new Response(null,{status:204});
        if(failure==='saved-malformed')return new Response('',{status:200});
        return failure==='saved-unauthorized'?json({error:'unauthorized'},401):json({error:'unavailable'},503);
      }
      messageReads++;return json(mail(`blocked-${failure}`));
    };
    const failed=await syncGoogle('owner',accountId,{fetcher,now:instant});
    assert.ok(failed.errors.length,failure);assert.equal(failed.importedNotes,0);assert.equal(messageReads,0);
    assert.equal((await execute('SELECT page_token FROM google_gmail_scan WHERE account_id=?',[accountId])).rows[0].page_token,'saved-checkpoint');
    assert.equal((await execute('SELECT gmail_synced_at FROM google_accounts WHERE id=?',[accountId])).rows[0].gmail_synced_at,null);
  }
});

test('messages removed during a Gmail scan do not permanently block later mail',async()=>{
  const connected=await connection({sub:'backlog-removed',email:'removed@example.test'},'gmail');
  const fetcher:typeof fetch=async input=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/messages'))return json({messages:[{id:'deleted-mail'},{id:'remaining-mail'}]});
    return url.pathname.endsWith('deleted-mail')?json({error:'Not found'},404):json(mail('remaining-mail'));
  };
  const result=await syncGoogle('owner',connected.accountId,{fetcher,now:instant});assert.equal(result.errors.length,0);assert.equal(result.importedNotes,1);
});
