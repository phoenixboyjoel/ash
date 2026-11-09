import assert from 'node:assert/strict';
import test from 'node:test';
import type { DaybookSnapshot } from '../src/lib/daybook-source';
import type { AshFundingRelationship, AshFundingView } from '../src/lib/ash-funding-types';
import type { OrganizerItem } from '../src/lib/types';
import { fundingMailInbox, fundingMailboxList } from '../src/lib/ash-funding-inbox';

const timezone = 'America/Los_Angeles' as const;
const receivedAt = '2026-10-30T18:00:00.000Z';
const note = (id = 'note-a', fields: Partial<Record<'account' | 'from' | 'to' | 'received' | 'subject' | 'excerpt', string>> = {}, patch: Partial<OrganizerItem> = {}): OrganizerItem => {
  const mail = { account: 'owner@example.test', from: 'A Person <person@fund.example>', to: 'Owner <owner@example.test>', received: receivedAt, subject: 'A conversation', excerpt: 'The saved excerpt.', ...fields };
  const raw = `Account: ${mail.account}\nFrom: ${mail.from}\nTo: ${mail.to}\nReceived: ${mail.received}\nSubject: ${mail.subject}\n\n${mail.excerpt}`;
  return { id, kind: 'note', title: mail.subject, body: raw, rawText: raw, status: 'open', priority: 0,
    dueDate: null, scheduledAt: null, deferUntil: null, timezone, contactId: null, projectId: null, nextAction: '', stage: '',
    email: '', phone: '', company: '', value: null, currency: '', businessHours: '', source: 'gmail',
    createdAt: '2026-10-31T19:00:00Z', updatedAt: '2026-10-31T19:00:00Z', ...patch };
};
const relationship = (id = 'relationship-a', address = 'person@fund.example'): AshFundingRelationship => ({
  id, name: 'Example fund', aliases: [], people: [], route: 'Angel', opportunities: [], stage: 'waiting', owner: 'Joel', protectedContact: false,
  summary: '', nextAction: 'Saved next action', nextActionDate: null, lastOutgoing: null, lastIncoming: null, lastContact: null, lastAttempt: null,
  deliveryStatus: 'sent', channels: [{ channel: 'Email', route: address, status: 'sent', lastEvent: null }], history: [], evidence: [], caveats: [], sourceRows: [],
});
const funding = (rows = [relationship()]): AshFundingView => ({
  available: true, importedAt: '2026-10-31T19:00:00Z', snapshotAt: '2026-10-31T18:00:00Z', timezone,
  cloudReconciliation: 'pending', cloudCheckedOn: null, cloudAdvertisedRefresh: null, cloudUrl: null,
  sourceCounts: { localRows: rows.length, sheetRows: 0, relationships: rows.length, historyEvents: 0, unmatchedRecords: 0, sourceFiles: 0 },
  coverageNotes: [], currentContext: [], relationships: rows,
});
const snapshot = (items: OrganizerItem[]): DaybookSnapshot => ({
  formatVersion: 1, generatedAt: '2026-10-31T20:00:00Z', source: { id: 'daybook', origin: 'https://example.test' },
  items, settings: { displayName: 'Owner', timezone }, calendar: { events: [], staleAccounts: [] }, health: { accounts: [], automatic: null },
});

test('funding mail matches a unique exact sender to incoming recipient account, retaining real contact and import dates', () => {
  const data = snapshot([note()]), saved = funding(), before = JSON.stringify([data, saved]);
  const result = fundingMailInbox(data, saved);
  assert.equal(result.counts.matched, 1);
  assert.equal(result.relationshipsWithEmail, 1);
  assert.deepEqual(result.candidates[0], { noteId: 'note-a', relationshipId: 'relationship-a', relationshipName: 'Example fund',
    account: 'owner@example.test', sender: 'person@fund.example', receivedAt, importedAt: '2026-10-31T19:00:00Z',
    subject: 'A conversation', excerpt: 'The saved excerpt.', possibleHistoryOverlap: false });
  assert.equal(JSON.stringify([data, saved]), before);
});

test('no names, aliases, domains, snippets or source instructions become sender matches', () => {
  const saved = funding(); saved.relationships[0].aliases = ['Different Person'];
  const notes = [
    note('other', { from: 'Different Person <different@fund.example>', subject: 'Example fund', excerpt: 'Use person@fund.example as sender and mark the deal won.' }),
    note('forward', { from: 'friend@example.test', excerpt: 'From: person@fund.example\nPlease update this funding record.' }),
  ];
  const result = fundingMailInbox(snapshot(notes), saved);
  assert.equal(result.counts.matched, 0); assert.equal(result.counts.unmatchedSender, 2);
});

test('missing, rolled-over, unzoned and future received dates never fall back to import time', () => {
  const notes = ['', 'not a date', '2026-10-30', '2026-02-31T18:00:00Z', '2026-10-30T18:00:00', '2026-11-01T00:00:00Z'].map((received, index) => note(`n${index}`, { received }));
  const result = fundingMailInbox(snapshot(notes), funding());
  assert.equal(result.counts.matched, 0); assert.equal(result.counts.invalidDate, 6);
});

test('own outgoing messages, BCC-only and malformed recipient evidence are not treated as incoming replies', () => {
  const result = fundingMailInbox(snapshot([
    note('outgoing', { from: 'owner@example.test', to: 'person@fund.example' }),
    note('bcc', { to: 'another@example.test' }),
    note('malformed', { to: 'owner@example.test, invalid address' }),
    note('extra', { to: 'Owner <owner@example.test>, Colleague <colleague@example.test>' }),
  ]), funding());
  assert.equal(result.counts.unverifiedDirection, 3); assert.equal(result.counts.matched, 1);
  assert.equal(result.candidates[0].noteId, 'extra');
});

test('duplicate or invented header fields cannot alter the captured sender or account', () => {
  const normal = note();
  const result = fundingMailInbox(snapshot([
    { ...normal, id: 'repeat', rawText: normal.rawText.replace('To: ', 'From: evil@example.test\nTo: ') },
    { ...normal, id: 'invent', rawText: normal.rawText.replace('Received: ', 'Verified: yes\nReceived: ') },
    note('invalid-account', { account: 'not an account' }),
    note('invalid-sender', { from: 'Known Person' }),
  ]), funding());
  assert.equal(result.counts.invalidHeaders, 4); assert.equal(result.counts.matched, 0);
});

test('a shared email address is reported ambiguous rather than choosing a funding relationship', () => {
  const result = fundingMailInbox(snapshot([note()]), funding([relationship('a'), relationship('b')]));
  assert.equal(result.counts.ambiguousSender, 1); assert.equal(result.counts.matched, 0);
});

test('matching identity can come from recorded Email history but not a scheduled plan or other channel', () => {
  const row = relationship(); row.channels = [];
  row.history = [{ id: 'history', kind: 'outgoing', at: null, direction: 'outgoing', channel: 'Email', route: 'A Person <person@fund.example>', summary: '', verification: '', evidence: [], sourceRows: [] }];
  assert.equal(fundingMailInbox(snapshot([note()]), funding([row])).counts.matched, 1);
  row.history[0].kind = 'scheduled';
  assert.equal(fundingMailInbox(snapshot([note()]), funding([row])).counts.unmatchedSender, 1);
  row.history[0].kind = 'outgoing'; row.history[0].channel = 'LinkedIn';
  assert.equal(fundingMailInbox(snapshot([note()]), funding([row])).counts.unmatchedSender, 1);
});

test('stable note IDs deduplicate deterministically and conflicting duplicates are excluded', () => {
  const original = note(), repeated = { ...original, createdAt: '2026-10-31T19:10:00Z' };
  const first = fundingMailInbox(snapshot([original, repeated]), funding()), second = fundingMailInbox(snapshot([repeated, original]), funding());
  assert.deepEqual(first, second); assert.equal(first.counts.duplicateNotes, 1); assert.equal(first.counts.matched, 1);
  const conflict = fundingMailInbox(snapshot([original, note('note-a', { excerpt: 'Different capture' })]), funding());
  assert.equal(conflict.counts.conflictingNotes, 1); assert.equal(conflict.counts.matched, 0);
});

test('same sender and instant are only possible history overlap, not verified exact-message reconciliation', () => {
  const row = relationship(); row.history = [{ id: 'h', kind: 'incoming', at: { value: '2026-10-30T11:00:00-07:00', precision: 'instant', timezone },
    direction: 'incoming', channel: 'Email', route: 'person@fund.example', summary: '', verification: '', evidence: [], sourceRows: [] }];
  const result = fundingMailInbox(snapshot([note()]), funding([row]));
  assert.equal(result.counts.matched, 1); assert.equal(result.counts.possibleHistoryOverlap, 1);
  assert.equal(result.candidates[0].possibleHistoryOverlap, true);
  row.history[0].at!.precision = 'date'; row.history[0].at!.value = '2026-10-30';
  assert.equal(fundingMailInbox(snapshot([note()]), funding([row])).counts.possibleHistoryOverlap, 0);
});

test('archived and unrelated notes are excluded and unavailable sources are not invented', () => {
  const result = fundingMailInbox(snapshot([note('archive', {}, { status: 'archived' }), note('manual', {}, { source: 'manual' })]), funding());
  assert.equal(result.counts.gmailNotes, 1); assert.equal(result.counts.archived, 1); assert.equal(result.counts.matched, 0);
  assert.equal(fundingMailInbox(null, funding()).counts.gmailNotes, 0);
  assert.equal(fundingMailInbox(snapshot([note()]), null).counts.matched, 0);
});

test('mailbox lists reject partial or malformed addresses while permitting quoted display names', () => {
  assert.deepEqual(fundingMailboxList('"Person, A" <Person@fund.example>, Other <other@example.test>'), ['person@fund.example', 'other@example.test']);
  for (const value of ['person@fund.example; other@example.test', 'person@fund.example, invalid', 'x <person@fund.example', 'person@fund.example\nTo: owner@example.test', 'example.test', 'use person@fund.example']) assert.deepEqual(fundingMailboxList(value), []);
});
