import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import twilio from 'twilio';
import { basicSuggestion, captureText } from '../src/lib/capture';
import { buildBriefing, digestIsDue, localDate, localTimeToInstant } from '../src/lib/briefing';
import { closeDatabase, createItem, defaultSettings, execute, getItem, getSettings, itemSchema, listItems, updateSettings } from '../src/lib/store';
import { startSMSPairing, ingestSMS, parseSMSCommand, readTwilioRequest, recordDeliveryStatus, requireCron, runDailyDigest, twiml } from '../src/lib/messaging';
import type { OrganizerItem } from '../src/lib/types';

const directory = mkdtempSync(join(tmpdir(), 'organizer-integration-'));
const snapshot = { ...process.env };
const stamp = new Date('2026-09-28T16:00:00Z');
before(() => {
  Object.assign(process.env, { NODE_ENV: 'test' });
  process.env.DATABASE_URL = `file:${join(directory, 'test.db').replace(/\\/g, '/')}`;
  process.env.APP_URL = 'https://organizer.example.test';
  process.env.TWILIO_ACCOUNT_SID = `AC${'1'.repeat(32)}`;
  process.env.TWILIO_AUTH_TOKEN = 'test-auth-token';
  process.env.TWILIO_PHONE_NUMBER = '+15555550101';
  delete process.env.AI_API_KEY;
});
after(async () => {
  closeDatabase();
  for (const key of Object.keys(process.env)) if (!(key in snapshot)) delete process.env[key];
  Object.assign(process.env, snapshot);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function item(id: string, fields: Partial<OrganizerItem> = {}): OrganizerItem {
  return { ...itemSchema.parse({ kind: 'task', title: id, ...fields }), id, createdAt: stamp.toISOString(), updatedAt: stamp.toISOString() };
}
function incoming(body: string, digit: string) {
  return { Body: body, MessageSid: `SM${digit.repeat(32)}`, From: '+15555550102', To: '+15555550101', AccountSid: `AC${'1'.repeat(32)}` };
}

test('capture persists the original text before sorting and survives a failed model', async () => {
  const raw = '  Call dentist tomorrow\nAsk about the appointment.  ';
  let saved = false;
  const result = await captureText(raw, 'America/Los_Angeles', async input => { const created = await createItem(input); saved = true; return created; }, {
    now: stamp,
    suggest: async () => { assert.equal(saved, true); throw new Error('Model timeout'); },
  });
  assert.equal((await getItem(result.item.id))?.rawText, raw);
  assert.equal(result.item.kind, 'note');
  assert.equal(result.item.dueDate, null);
  assert.equal(result.suggestion.kind, 'task');
  assert.equal(result.suggestion.dueDate, '2026-09-29');
});

test('appointment parsing never invents a time, AM/PM, date choice or booking', () => {
  assert.equal(basicSuggestion('Dentist appointment Tuesday', 'America/Los_Angeles', stamp).scheduledAt, null);
  assert.equal(basicSuggestion('Dentist appointment Tuesday at 10', 'America/Los_Angeles', stamp).scheduledAt, null);
  const ambiguous = basicSuggestion('Dentist appointment Tuesday or Wednesday at 10am', 'America/Los_Angeles', stamp);
  assert.equal(ambiguous.scheduledAt, null);
  assert.ok(ambiguous.clarification);
  assert.equal(basicSuggestion('Book dentist appointment Tuesday at 10am', 'America/Los_Angeles', stamp).kind, 'task');
  assert.equal(basicSuggestion('Dentist appointment Tuesday at 10am', 'America/Los_Angeles', stamp).scheduledAt, '2026-09-29T17:00:00.000Z');
});

test('local dates and time conversion handle DST and reject skipped/repeated times', () => {
  assert.equal(localDate(new Date('2026-09-28T02:00:00Z'), 'America/Los_Angeles'), '2026-09-27');
  assert.equal(localTimeToInstant('2026-03-08', '02:30', 'America/Los_Angeles'), null);
  assert.equal(localTimeToInstant('2026-11-01', '01:30', 'America/Los_Angeles'), null);
  assert.equal(localTimeToInstant('2026-03-08', '08:00', 'America/Los_Angeles'), '2026-03-08T15:00:00.000Z');
  assert.equal(localTimeToInstant('2026-11-01', '08:00', 'America/Los_Angeles'), '2026-11-01T16:00:00.000Z');
  const settings = { ...defaultSettings, digestEnabled: true, smsConsent: true, phone: '+15555550102' };
  assert.equal(digestIsDue(settings, new Date('2026-03-08T14:59:00Z')), false);
  assert.equal(digestIsDue(settings, new Date('2026-03-08T15:00:00Z')), true);
  assert.equal(digestIsDue(settings, new Date('2026-11-01T15:59:00Z')), false);
  assert.equal(digestIsDue(settings, new Date('2026-11-01T16:00:00Z')), true);
});

test('briefing retains deferred hard deadlines, filters notes/done/deferred actions and selects only three next actions', () => {
  const records = [
    item('deadline', { dueDate: '2026-09-27', deferUntil: '2026-10-15' }),
    item('appointment', { kind: 'appointment', scheduledAt: '2026-09-28T18:00:00Z' }),
    item('note', { kind: 'note', priority: 3 }), item('done', { status: 'done', dueDate: '2026-09-28' }),
    item('deferred', { deferUntil: '2026-10-01' }), item('project', { kind: 'project' }),
    ...[1, 2, 3, 4, 5].map(n => item(`task${n}`)),
  ];
  const brief = buildBriefing(records, defaultSettings, stamp);
  assert.equal(brief.sections.appointments.length, 1);
  assert.deepEqual(brief.sections.deadlines.map(i => i.id), ['deadline']);
  assert.equal(brief.sections.next.length, 3);
  assert.ok(brief.text.includes('deadline unchanged'));
  assert.equal(brief.items.some(i => ['note', 'done', 'deferred', 'project'].includes(i.id)), false);
});

test('SMS parser requires exact commands and valid unambiguous dates', () => {
  assert.deepEqual(parseSMSCommand('done abc12345'), { type: 'done', prefix: 'abc12345' });
  assert.equal(parseSMSCommand('done dentist').type, 'invalid');
  assert.equal(parseSMSCommand('defer abc12345 2026-02-30').type, 'invalid');
  assert.equal(parseSMSCommand('defer abc12345 tomorrow').type, 'invalid');
});

test('signed webhook uses configured public URL and escapes XML', async () => {
  const params = incoming('A note <tag> & detail', 'a');
  const url = 'https://organizer.example.test/api/webhooks/twilio';
  const signature = twilio.getExpectedTwilioSignature('test-auth-token', url, params);
  const request = new Request('http://internal-proxy/api/webhooks/twilio', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature }, body: new URLSearchParams(params) });
  assert.equal((await readTwilioRequest(request)).Body, params.Body);
  const bad = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': 'invalid' }, body: new URLSearchParams(params) });
  await assert.rejects(readTwilioRequest(bad), /Invalid Twilio signature/);
  const xml = await twiml('<script>&').text();
  assert.ok(xml.includes('&lt;script&gt;&amp;'));
});

test('incoming SMS capture is transactional and duplicate delivery creates only one note', async () => {
  await updateSettings({ phone: '+15555550102', smsConsent: true, digestEnabled: true });
  const pairing = await startSMSPairing(stamp);
  await ingestSMS(incoming(`CONNECT ${pairing.code}`, '0'), stamp);
  const result = await ingestSMS(incoming('Remember the conversation with Alice', 'b'), stamp);
  const duplicate = await ingestSMS(incoming('Remember the conversation with Alice', 'b'), stamp);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.reply, '');
  assert.equal((await listItems()).filter(i => i.id === result.itemId).length, 1);
  assert.equal((await getItem(result.itemId!))?.rawText, 'Remember the conversation with Alice');
  await assert.rejects(ingestSMS({ ...incoming('Unauthorized note', 'c'), From: '+15555550999' }), /only accepts/);
});

test('defer preserves deadline, ambiguous ID makes no change, STOP disables digest', async () => {
  const task = await createItem({ kind: 'task', title: 'Send proposal', dueDate: '2026-09-29' });
  await ingestSMS(incoming(`defer ${task.id.slice(0, 8)} 2026-10-02`, 'd'), stamp);
  const changed = await getItem(task.id);
  assert.equal(changed?.deferUntil, '2026-10-02');
  assert.equal(changed?.dueDate, '2026-09-29');
  const first = item('aaaa0000-0000-4000-8000-000000000001');
  const second = item('aaaa0000-0000-4000-8000-000000000002');
  for (const entry of [first, second]) await execute('INSERT INTO items VALUES(?, ?, ?, ?, ?)', [entry.id, 'owner', JSON.stringify(entry), entry.createdAt, entry.updatedAt]);
  const response = await ingestSMS(incoming('done aaaa', 'e'), stamp);
  assert.match(response.reply, /multiple items/);
  assert.equal((await getItem(first.id))?.status, 'open');
  await ingestSMS(incoming('STOP', 'f'), stamp);
  assert.equal((await getSettings()).smsConsent, false);
  assert.equal((await getSettings()).digestEnabled, false);
});

test('cron requires a secret; configured-but-unconsented never invokes transport', async () => {
  delete process.env.CRON_SECRET;
  assert.throws(() => requireCron(new Request('https://example.test')), /CRON_SECRET/);
  process.env.CRON_SECRET = 'a-test-secret-longer-than-24-characters';
  assert.throws(() => requireCron(new Request('https://example.test')), /Unauthorized/);
  requireCron(new Request('https://example.test', { headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } }));
  const result = await runDailyDigest(stamp, async () => { throw new Error('MUST NOT CALL'); });
  assert.equal(result.state, 'not-due');
});

test('daily ledger prevents repeat sends and callbacks never regress a delivered status', async () => {
  await updateSettings({ smsConsent: true, digestEnabled: true });
  let calls = 0;
  const transport = async () => { calls++; return { sid: `SM${'2'.repeat(32)}`, status: 'queued' }; };
  const first = await runDailyDigest(stamp, transport);
  const second = await runDailyDigest(new Date('2026-09-29T02:00:00Z'), transport);
  assert.equal(first.state, 'submitted');
  assert.equal(second.state, 'already-attempted');
  assert.equal(calls, 1);
  const callback = { MessageSid: `SM${'2'.repeat(32)}`, MessageStatus: 'delivered', From: '+15555550101', To: '+15555550102' };
  await recordDeliveryStatus('owner:2026-09-28', callback);
  await recordDeliveryStatus('owner:2026-09-28', { ...callback, MessageStatus: 'sent' });
  const status = await execute('SELECT status FROM sms_deliveries WHERE delivery_key = ?', ['owner:2026-09-28']);
  assert.equal(status.rows[0].status, 'delivered');
});

test('uncertain provider result stays unknown and is never automatically retried', async () => {
  const tomorrow = new Date('2026-09-29T16:00:00Z');
  let calls = 0;
  const failed = async () => { calls++; throw new Error('Timeout after acceptance'); };
  assert.equal((await runDailyDigest(tomorrow, failed)).state, 'unknown');
  assert.equal((await runDailyDigest(tomorrow, failed)).state, 'already-attempted');
  assert.equal(calls, 1);
  const original = process.env.TWILIO_AUTH_TOKEN;
  delete process.env.TWILIO_AUTH_TOKEN;
  await assert.rejects(runDailyDigest(tomorrow, failed), /not configured/);
  process.env.TWILIO_AUTH_TOKEN = original;
});
