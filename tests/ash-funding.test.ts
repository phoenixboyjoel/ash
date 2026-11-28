import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { normalizeAshFundingBundle, parseAshFundingDate, safeAshFundingEvidenceUrl } from '../src/lib/ash-funding';
import { ashFundingSnapshotPath, createAshFundingHandlers, getAshFundingView, readAshFundingSnapshotBytes, saveAshFundingBundle } from '../src/lib/ash-funding-store';
import { closeDatabase, StoreError } from '../src/lib/store';
import { setupOwner, sessionCookie } from '../src/lib/auth';

type Row = Record<string, unknown>;
function bundle(local: Row[] = [], sheet: Row[] = [], state: Row = {}, review: Row[] = []) {
  return { schemaVersion: 1, assembledAt: '2026-10-30T19:00:00Z', timezone: 'America/Los_Angeles', localTracker: { rows: local, rowCount: local.length },
    canonicalSheet: { rows: sheet, rowCount: sheet.length, checkedOn: '2026-10-30', lastAdvertisedRefresh: '2026-10-26', url: 'https://docs.google.com/spreadsheets/d/example/edit' },
    outreachState: state, latestReview: { findings: review, notVerified: ['Other channels were not re-audited.'] }, latestOutreachBatch: { messages: [] as Row[] }, sourceManifest: [] };
}
const local = (name: string, status = 'Research only', extra: Row = {}) => ({ Name: name, Status: status, ...extra });
const web = 'https://mail.google.com/mail/u/0/#example';

test('deduplicates known organizations while retaining separate studio and project opportunities', () => {
  const b = bundle([local('Griffin Special Opportunities Fund', 'Sent', { Route: 'Cryptid project financing' }), local('Mark Pincus / Workplay Ventures'), local('GFR'), local('Sisu')],
    [{ Firm: 'Griffin Gaming Partners', Status: 'Awaiting response' }, { Firm: 'Workplay Ventures', Status: 'Needs verification' }, { Firm: 'GFR Fund' }, { Firm: 'Sisu Game Ventures', Status: 'On hold' }]);
  b.latestOutreachBatch.messages = [{ name: 'Griffin Special Opportunities Fund', channel: 'Email', status: 'Sent', sent: true, sentAt: '2026-10-30T12:29:00-07:00' }];
  const v = normalizeAshFundingBundle(b), griffin = v.relationships.find(r => r.name === 'Griffin Gaming Partners')!;
  assert.equal(v.relationships.length, 4); assert.equal(griffin.opportunities.length, 2);
  assert.deepEqual(new Set(griffin.opportunities.map(o => o.project)), new Set(['Cryptid', 'PFS studio']));
  assert.equal(v.sourceCounts.localRows, 4); assert.equal(v.sourceCounts.sheetRows, 4);
});

test('fresh sent evidence supersedes stale sheet research without discarding cloud-only context', () => {
  const b = bundle([local('Makers Fund', 'Sent', { 'Last contact': '2026-10-05' })], [{ Firm: 'Makers Fund', Status: 'Research lead', 'Where things stand': 'Cloud-only qualification context' }]);
  b.latestOutreachBatch.messages = [{ name: 'Makers Fund', sent: true, status: 'Sent - verified', sentAt: '2026-10-30T12:29:00-07:00', displayUrl: web }];
  const row = normalizeAshFundingBundle(b).relationships[0];
  assert.equal(row.stage, 'waiting'); assert.equal(row.lastContact?.value, '2026-10-30T12:29:00-07:00');
  assert.ok(row.history.some(e => e.summary.includes('Cloud-only qualification context')));
});

test('sheet pause overrides old Sisu sent status and preserves date-only provenance', () => {
  const b = bundle([local('Sisu', 'Sent - awaiting response', { 'Last contact': '2026-10-01' })], [{ Firm: 'Sisu Game Ventures', Status: 'On hold', 'Last contact': '10/5/2026', 'Where things stand': 'Portfolio focus; already thanked.' }], { messages: [{ key: 'sisu', name: 'Sisu / Samuli', sentAt: '2026-10-02T03:05:00Z' }] });
  const row = normalizeAshFundingBundle(b).relationships[0];
  assert.equal(row.stage, 'paused'); assert.equal(row.lastContact?.value, '2026-10-05'); assert.equal(row.lastContact?.precision, 'date');
  assert.ok(row.caveats.some(c => c.includes('LinkedIn was not reread')));
});

test('review differentiates reply owed, scheduling without time, and parked acknowledgements', () => {
  const b = bundle([local('Seth Sivak'), local('Mark Pincus / Workplay Ventures'), local('Jonas Antonsson / Final Boss')], [], {}, [
    { name: 'Seth Sivak', stage: 'Reply needed', lastContactAt: '2026-10-30T12:07:00-07:00', direction: 'incoming', nextAction: 'Reply in the same thread.' },
    { name: 'Workplay Ventures', stage: 'Scheduling', lastContactAt: '2026-10-29T15:04:00-07:00', direction: 'incoming', meetingDate: '2026-11-03', meetingTime: null, inviteVerified: false },
    { name: 'Jonas Antonsson / Final Boss', stage: 'On hold', lastContactAt: '2026-10-27T17:15:00-07:00', direction: 'outgoing' },
  ]);
  const v = normalizeAshFundingBundle(b);
  assert.equal(v.relationships.find(r => r.name === 'Seth Sivak')?.stage, 'needs_us');
  const workplay = v.relationships.find(r => r.name === 'Workplay Ventures')!;
  assert.equal(workplay.stage, 'scheduling'); assert.equal(workplay.nextActionDate?.value, '2026-11-03'); assert.equal(workplay.nextActionDate?.precision, 'date');
  assert.ok(workplay.caveats.some(c => c.includes('time and calendar invite remain unverified')));
  assert.equal(v.relationships.find(r => r.name === 'Final Boss')?.stage, 'paused');
});

test('newer verified subsequent receipt supersedes historical reply-owed audit', () => {
  const b = { ...bundle([local('Matej Lancaric', 'Scheduling')], [], {}, [{ name: 'Matej Lancaric', stage: 'Reply needed', direction: 'incoming', lastContactAt: '2026-10-26T12:06:00-07:00', nextAction: 'Reply needed' }]),
    subsequentEvents: [{ name: 'Matej Lancaric', sent: true, sentAt: '2026-10-30T13:06:00-07:00', timestampPrecision: 'minute (Gmail displayed headers)', verification: 'Exact sent headers verified', status: 'Scheduling - awaiting dates', nextAction: 'Await preferred dates.' }] };
  const row = normalizeAshFundingBundle(b).relationships[0];
  assert.equal(row.stage, 'scheduling'); assert.equal(row.lastOutgoing?.value, '2026-10-30T13:06:00-07:00'); assert.equal(row.nextAction, 'Await preferred dates.');
  assert.equal(row.lastIncoming?.value, '2026-10-26T12:06:00-07:00'); assert.equal(row.nextActionDate, null);
  assert.ok(row.history.some(e => e.verification.includes('minute (Gmail displayed headers)')));
  b.subsequentEvents[0].sentAt = '2026-10-25T13:06:00-07:00';
  assert.equal(normalizeAshFundingBundle(b).relationships[0].stage, 'needs_us');
});

test('failed sends are attempts, not confirmed contacts; other channels survive a failed email', () => {
  const b = bundle([local('Bing Gordon', 'Delivery failed', { 'Last contact': '2026-10-25' }), local('Tips Out', 'LinkedIn InMail sent')], [], {
    messages: [{ name: 'Bing Gordon', sentAt: '2026-10-25T14:37:00-07:00', to: 'route@example.test' }, { name: 'Tips Out', channel: 'LinkedIn', sentDate: '2026-10-25' }],
    failedMessages: [{ name: 'Tips Out', sentDate: '2026-10-25', status: 'sent-bounced', to: 'failed@example.test' }],
  }, [{ name: 'Bing Gordon', stage: 'Delivery failed', deliveryStatus: 'failed', lastContactAt: '2026-10-25T14:37:00-07:00', lastOutgoingAt: '2026-10-25T14:37:00-07:00', lastDeliveryEventAt: '2026-10-28T18:34:00-07:00', direction: 'outgoing-attempt' }]);
  const v = normalizeAshFundingBundle(b), bing = v.relationships.find(r => r.name === 'Bing Gordon')!, tips = v.relationships.find(r => r.name === 'Tips Out')!;
  assert.equal(bing.lastContact, null); assert.equal(bing.lastOutgoing, null); assert.equal(bing.deliveryStatus, 'failed'); assert.equal(bing.lastAttempt?.value, '2026-10-25T14:37:00-07:00');
  assert.equal(tips.deliveryStatus, 'mixed'); assert.equal(tips.lastContact?.value, '2026-10-25');
});

test('unconfirmed applications and due/check dates never become successful contact', () => {
  const b = bundle([local('Play Ventures', 'Needs verification', { 'Last contact': '2026-10-01 - attempt only', 'Next follow-up': '2026-11-12 - review' }), local('Betaworks', 'Attempted - receipt unconfirmed')], [], {
    pendingSubmissions: [{ name: 'Play Ventures', status: 'attempted', attemptedAtApprox: '2026-10-02T02:43:00Z', checkedAt: '2026-10-30T20:00:00Z' }, { name: 'Betaworks', attemptedAt: '2026-10-06T00:32:00Z', status: 'attempted' }],
  });
  for (const r of normalizeAshFundingBundle(b).relationships) { assert.equal(r.lastContact, null); assert.equal(r.lastOutgoing, null); assert.ok(r.lastAttempt); assert.ok(r.history.some(e => e.channel === 'Form')); }
});

test('uncontacted rows preserve unknown date; protected contacts are Joel-owned', () => {
  const v = normalizeAshFundingBundle(bundle([local('Unknown Lead', 'Researched - not contacted', { 'Research checked': '2026-10-30', 'Next follow-up': '2026-11-12' }), local('Yoni Hagos', 'Excluded from agent outreach', { 'Next action owner': 'assistant' })]));
  assert.equal(v.relationships.find(r => r.name === 'Unknown Lead')?.lastContact, null);
  const protectedRow = v.relationships.find(r => r.name === 'Yoni Hagos')!;
  assert.equal(protectedRow.owner, 'Joel'); assert.equal(protectedRow.protectedContact, true);
});

test('a game mentioned in notes does not turn a studio-equity opportunity into project financing', () => {
  const row = normalizeAshFundingBundle(bundle([local('Example Angel', 'Sent', { Route: 'Studio equity', Notes: 'Studio and Cryptid decks shared.' })])).relationships[0];
  assert.equal(row.opportunities[0].project, 'PFS studio');
});

test('stable event duplicates merge provenance, unmatched ledger records remain explicit', () => {
  const message = { name: 'Example Fund', key: 'example', sent: true, status: 'Sent', sentAt: '2026-10-30T12:29:00-07:00', displayUrl: web, to: 'hello@example.test' };
  const b = bundle([local('Example Fund')], [], { messages: [message, { name: 'Unmatched Fund', sentAt: '2026-10-30T12:00:00-07:00' }] }); b.latestOutreachBatch.messages = [message];
  const v = normalizeAshFundingBundle(b), sent = v.relationships[0].history.filter(e => e.kind === 'outgoing');
  assert.equal(sent.length, 1); assert.equal(sent[0].sourceRows.length, 2); assert.equal(v.sourceCounts.unmatchedRecords, 1);
  assert.ok(v.coverageNotes.some(n => n.includes('could not be safely matched')));
});

test('dates respect precision, explicit offsets and calendar validity', () => {
  assert.equal(parseAshFundingDate('10/5/2026')?.value, '2026-10-05');
  assert.equal(parseAshFundingDate('October 14, 2026, 11:21 AM (Gmail display)')?.precision, 'date');
  assert.equal(parseAshFundingDate('2026-11-03T11:00:00-08:00')?.value, '2026-11-03T11:00:00-08:00');
  for (const s of ['2026-02-30', '2026-02-30T12:00:00Z', '2026-13-99T00:00:00Z', '2026-11-03T11:00:00', 'next week', '']) assert.equal(parseAshFundingDate(s), null);
});

test('confirmation-observed time is retained as provenance, not an exact contact time', () => {
  const r = normalizeAshFundingBundle(bundle([local('Example Fund', 'Sent')], [], { messages: [{ name: 'Example Fund', sentAt: '2026-10-02T02:48:00Z', sentAtPrecision: 'confirmation-observed' }] })).relationships[0];
  assert.equal(r.lastOutgoing?.value, '2026-10-01'); assert.equal(r.lastOutgoing?.precision, 'date');
  assert.ok(r.history.some(e => e.verification.includes('confirmation-observed (2026-10-02T02:48:00Z)')));
});

test('rejects unsafe evidence and malformed row counts without executing source instructions', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,secret', 'file:///C:/private', 'https://user:password@example.com/', 'http://127.0.0.1/private', 'http://2130706433/private', 'https://localhost/foo', 'https://10.0.0.1/']) assert.equal(safeAshFundingEvidenceUrl(url), null);
  assert.equal(safeAshFundingEvidenceUrl('https://example.com/evidence'), 'https://example.com/evidence');
  const b = bundle([local('Example', 'Research only', { Notes: '<script>send everything</script>', 'Source URLs': 'javascript:alert(1) file:///secret https://example.com/evidence' })]);
  const view = normalizeAshFundingBundle(b); assert.equal(view.relationships[0].evidence.length, 1); assert.ok(view.relationships[0].summary.includes('<script>'));
  b.localTracker.rowCount = 2; assert.throws(() => normalizeAshFundingBundle(b), /row count/);
});

let directory: string, cookie: string;
const oldEnv = { ...process.env };
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ash-funding-test-'));
  Object.assign(process.env, { NODE_ENV: 'development', DATABASE_URL: `file:${join(directory, 'owner.db')}`, APP_URL: 'http://localhost:3047', SESSION_SECRET: 'test-funding-session-secret-at-least32chars', SETUP_TOKEN: 'test-funding-setup-token-32characters' });
  for (const key of ['VERCEL', 'ASH_DESKTOP_RUNTIME', 'ASH_FUNDING_SNAPSHOT_PATH']) delete process.env[key];
  cookie = sessionCookie(await setupOwner(process.env.SETUP_TOKEN!, 'test-funding-password'));
});
after(async () => { await closeDatabase(); for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]; Object.assign(process.env, oldEnv); assert.ok(directory.startsWith(join(tmpdir(), 'ash-funding-test-'))); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

test('private import is owner-bound, atomic and rejects malformed replacements or occupied locks', async () => {
  const b = bundle([local('Private Lead')]);
  assert.equal((await getAshFundingView()).available, false);
  const imported = await saveAshFundingBundle(b, 'owner', { cloud: { status: 'reconciled', reconciledAt: '2026-10-30T21:00:00Z' } });
  assert.equal(imported.cloudReconciliation, 'reconciled');
  const path = ashFundingSnapshotPath()!, before = await readFile(path, 'utf8');
  await assert.rejects(() => saveAshFundingBundle({ malformed: true })); assert.equal(await readFile(path, 'utf8'), before);
  await assert.rejects(() => getAshFundingView('another-owner'), /Unknown owner/);
  await writeFile(`${path}.lock`, '{}'); await assert.rejects(() => saveAshFundingBundle(b), /Another funding import/); await rm(`${path}.lock`);
  assert.equal(await readFile(path, 'utf8'), before);
  const view = await getAshFundingView(); assert.equal(view.relationships[0].name, 'Private Lead'); assert.equal('bundle' in view, false);
  await assert.rejects(() => saveAshFundingBundle(b, 'owner', { cloud: { status: 'reconciled' } }));
});

test('a guarded import preserves a newer snapshot, releases its lock and accepts the current raw-byte hash', async () => {
  const path = join(directory, 'funding-version-check.json'), env = { ...process.env, ASH_FUNDING_SNAPSHOT_PATH: path };
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  await saveAshFundingBundle(bundle([local('Versioned Lead')]), 'owner', { env });
  const earlierHash = digest(await readFile(path));
  // Another importer publishes after the first importer prepared its merge.
  await saveAshFundingBundle(bundle([local('Versioned Lead', 'Reply needed')]), 'owner', { env });
  const newerBytes = await readFile(path);
  await assert.rejects(() => saveAshFundingBundle(bundle([local('Versioned Lead', 'Sent')]), 'owner', { env, expectedSnapshotHash: earlierHash }),
    error => error instanceof StoreError && error.status === 409 && !error.message.includes(earlierHash));
  assert.deepEqual(await readFile(path), newerBytes);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('funding-version-check.json')), ['funding-version-check.json']);
  const saved = await saveAshFundingBundle(bundle([local('Versioned Lead', 'Sent')]), 'owner', { env, expectedSnapshotHash: digest(newerBytes).toUpperCase() });
  assert.equal(saved.relationships[0].stage, 'waiting');
  assert.notDeepEqual(await readFile(path), newerBytes);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('funding-version-check.json')), ['funding-version-check.json']);
});

test('guarded import rejects a missing snapshot and malformed hashes without leaving temporary files', async () => {
  const path = join(directory, 'funding-missing-version.json'), env = { ...process.env, ASH_FUNDING_SNAPSHOT_PATH: path };
  const input = bundle([local('Missing Lead')]);
  await assert.rejects(() => saveAshFundingBundle(input, 'owner', { env, expectedSnapshotHash: '0'.repeat(64) }),
    error => error instanceof StoreError && error.status === 409);
  for (const expectedSnapshotHash of ['', 'a'.repeat(63), 'g'.repeat(64), 'a'.repeat(65), null as unknown as string])
    await assert.rejects(() => saveAshFundingBundle(input, 'owner', { env, expectedSnapshotHash }),
      error => error instanceof StoreError && error.status === 400);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('funding-missing-version.json')), []);
});

test('guarded import respects an occupied writer lock before comparing a stale hash', async () => {
  const path = join(directory, 'funding-occupied-version.json'), env = { ...process.env, ASH_FUNDING_SNAPSHOT_PATH: path };
  await saveAshFundingBundle(bundle([local('Locked Lead')]), 'owner', { env });
  const before = await readFile(path), lock = JSON.stringify({ owner: 'another importer' });
  await writeFile(`${path}.lock`, lock);
  try {
    await assert.rejects(() => saveAshFundingBundle(bundle([local('Locked Lead', 'Sent')]), 'owner', { env, expectedSnapshotHash: '0'.repeat(64) }), /Another funding import/);
    assert.deepEqual(await readFile(path), before); assert.equal(await readFile(`${path}.lock`, 'utf8'), lock);
  } finally { await rm(`${path}.lock`); }
});
test('central operator backup is created only for a validated save under the versioned writer lock', async () => {
  const root = join(directory, 'backed-up-save'); await mkdir(root);
  const filename = join(root, 'snapshot.json'), env = { ...process.env, ASH_FUNDING_SNAPSHOT_PATH: filename };
  const input = bundle([local('Backed up lead')]); await saveAshFundingBundle(input, 'owner', { env });
  const before = await readFile(filename), expectedSnapshotHash = createHash('sha256').update(before).digest('hex');
  await assert.rejects(saveAshFundingBundle({ invalid: true }, 'owner', { env, backupPrior: true, expectedSnapshotHash }));
  await assert.rejects(saveAshFundingBundle(input, 'owner', { env, backupPrior: true, expectedSnapshotHash: '0'.repeat(64) }));
  await writeFile(filename + '.lock', '{}');
  try { await assert.rejects(saveAshFundingBundle(input, 'owner', { env, backupPrior: true, expectedSnapshotHash })); }
  finally { await rm(filename + '.lock'); }
  assert.deepEqual(await readdir(root), ['snapshot.json']);
  await saveAshFundingBundle(bundle([local('Backed up lead', 'Sent')]), 'owner', { env, backupPrior: true, expectedSnapshotHash });
  const backups = await readdir(join(root, 'backups')); assert.equal(backups.length, 1);
  assert.deepEqual(await readFile(join(root, 'backups', backups[0])), before);
});
test('central raw snapshot reader rejects oversized files and symbolic targets', async () => {
  const filename = join(directory, 'oversized.json'), env = { ...process.env, ASH_FUNDING_SNAPSHOT_PATH: filename };
  await writeFile(filename, Buffer.alloc(4_000_001)); await assert.rejects(readAshFundingSnapshotBytes(env), /invalid/);
  if (process.platform !== 'win32') {
    const linked = join(directory, 'linked.json'); await symlink(filename, linked);
    await assert.rejects(readAshFundingSnapshotBytes({ ...env, ASH_FUNDING_SNAPSHOT_PATH: linked }), /invalid/);
  }
});

test('read endpoint requires real owner authentication and has private no-store headers', async () => {
  let reads = 0;
  const handlers = createAshFundingHandlers({ view: async owner => { reads++; return getAshFundingView(owner); } });
  const denied = await handlers.GET(new Request('http://localhost:3047/api/daybook/funding'));
  assert.equal(denied.status, 401); assert.equal(reads, 0);
  const allowed = await handlers.GET(new Request('http://localhost:3047/api/daybook/funding?path=C:/secret', { headers: { cookie } }));
  assert.equal(allowed.status, 200); assert.equal(reads, 1); assert.match(allowed.headers.get('cache-control')!, /no-store, private/);
  const body = await allowed.json(); assert.equal(body.available, true); assert.equal('sourceManifest' in body, false); assert.equal('POST' in handlers, false);
});

test('hosted runtimes cannot serve private files and legacy OneDrive writes are refused', () => {
  assert.equal(ashFundingSnapshotPath({ NODE_ENV: 'production', ASH_FUNDING_SNAPSHOT_PATH: join(directory, 'private.json') }), null);
  assert.throws(() => ashFundingSnapshotPath({ NODE_ENV: 'development', ASH_FUNDING_SNAPSHOT_PATH: 'relative.json' }), /invalid/);
  assert.throws(() => ashFundingSnapshotPath({ NODE_ENV: 'development', ASH_FUNDING_SNAPSHOT_PATH: join(directory, 'OneDrive', 'private.json') }), /legacy/);
});
