import assert from 'node:assert/strict';
import test from 'node:test';
import type { AshFundingDate, AshFundingEvent, AshFundingRelationship } from '../src/lib/ash-funding-types';
import { compareFundingDates, emptyFundingFilters, filterFundingRows, fundingCalendarDay, fundingDateLabel, fundingDaysSince, fundingEvidenceHref, fundingLatestContact, fundingMethodLabel, fundingNextStep, fundingRecordedMethods, fundingStageCounts, sortFundingRows } from '../src/lib/ash-funding-view';

const day = (value: string): AshFundingDate => ({ value, precision: 'date', timezone: 'America/Los_Angeles' });
const instant = (value: string): AshFundingDate => ({ value, precision: 'instant', timezone: 'America/Los_Angeles' });
const row = (id: string, patch: Partial<AshFundingRelationship> = {}): AshFundingRelationship => ({
  id, name: id, aliases: [], people: [], route: 'Angel', opportunities: [], stage: 'uncontacted', owner: 'Studio', protectedContact: false,
  summary: '', nextAction: '', nextActionDate: null, lastOutgoing: null, lastIncoming: null, lastContact: null, lastAttempt: null,
  deliveryStatus: 'unknown', channels: [], evidence: [], history: [], caveats: [], sourceRows: [], ...patch,
});
const event = (kind: AshFundingEvent['kind'], at: AshFundingDate | null, channel: string): AshFundingEvent => ({
  id: `${kind}-${at?.value}-${channel}`, kind, at, channel, direction: 'none', route: '', summary: '', verification: '', evidence: [], sourceRows: [],
});

test('funding preserves date-only precision and computes Pacific calendar days across DST', () => {
  assert.equal(fundingCalendarDay(day('2026-11-01')), '2026-11-01');
  assert.equal(fundingCalendarDay(instant('2026-11-02T07:30:00Z')), '2026-11-01');
  assert.equal(fundingDaysSince(day('2026-10-31'), new Date('2026-11-02T07:30:00Z')), 1);
  assert.equal(fundingDaysSince(instant('2026-11-01T07:30:00Z'), new Date('2026-11-02T08:30:00Z')), 1);
  assert.equal(fundingDaysSince(day('2026-03-07'), new Date('2026-03-09T07:30:00Z')), 2);
  assert.equal(fundingDateLabel(day('2026-11-01')), 'Nov 1, 2026');
  assert.equal(fundingCalendarDay(day('2026-02-31')), null);
  assert.equal(fundingDaysSince(null, new Date()), null);
});

test('funding filters combine stage, route, owner, opportunity, delivery and search without modifying source', () => {
  const selected = row('Alpha', { aliases: ['Previous name'], people: ['Rae'], route: 'Mixed', stage: 'needs_us', owner: 'Joel', deliveryStatus: 'mixed', opportunities: [{ id: 'one', label: 'Project round', project: 'Small game', route: 'Publisher', sourceRows: [] }] });
  const other = row('Beta', { stage: 'needs_us', owner: 'Someone else' });
  const rows = [selected, other], before = JSON.stringify(rows);
  const filters = { ...emptyFundingFilters, query: 'rae', stage: 'needs_us' as const, route: 'Publisher', owner: 'Joel', project: 'Small game', delivery: 'mixed' };
  assert.deepEqual(filterFundingRows(rows, filters, new Date()).map(item => item.id), ['Alpha']);
  assert.deepEqual(filterFundingRows(rows, { ...emptyFundingFilters, query: 'previous name' }, new Date()).map(item => item.id), ['Alpha']);
  assert.equal(JSON.stringify(rows), before);
});

test('due filters use action dates, never review dates or failed attempts', () => {
  const now = new Date('2026-10-31T00:30:00Z'); // still October 30 Pacific
  const rows = [row('past', { nextActionDate: day('2026-10-29') }), row('today', { nextActionDate: day('2026-10-30') }), row('week', { nextActionDate: day('2026-11-06') }), row('later', { nextActionDate: day('2026-11-07') }), row('unknown', { lastAttempt: day('2026-10-20') })];
  assert.deepEqual(filterFundingRows(rows, { ...emptyFundingFilters, due: 'overdue' }, now).map(item => item.id), ['past']);
  assert.deepEqual(filterFundingRows(rows, { ...emptyFundingFilters, due: 'week' }, now).map(item => item.id), ['today', 'week']);
  assert.deepEqual(filterFundingRows(rows, { ...emptyFundingFilters, due: 'undated' }, now).map(item => item.id), ['unknown']);
});

test('funding sorts missing contact last and keeps failed-attempt dates out of contact order', () => {
  const rows = [row('Unknown', { lastAttempt: day('2026-10-30') }), row('Recent', { lastContact: day('2026-10-29') }), row('Older', { lastContact: day('2026-10-20') })];
  assert.deepEqual(sortFundingRows(rows, 'contact_newest').map(item => item.id), ['Recent', 'Older', 'Unknown']);
  assert.deepEqual(sortFundingRows(rows, 'contact_oldest').map(item => item.id), ['Older', 'Recent', 'Unknown']);
  assert.deepEqual(rows.map(item => item.id), ['Unknown', 'Recent', 'Older']);
});

test('same-day contact order uses exact instants only when both records supply times', () => {
  const earlier = instant('2026-10-30T12:07:00-07:00'), later = instant('2026-10-30T13:06:00-07:00');
  const rows = [row('Earlier', { lastContact: earlier }), row('Later', { lastContact: later })];
  assert.deepEqual(sortFundingRows(rows, 'contact_newest').map(item => item.id), ['Later', 'Earlier']);
  assert.deepEqual(sortFundingRows(rows, 'contact_oldest').map(item => item.id), ['Earlier', 'Later']);
  assert.equal(compareFundingDates(day('2026-10-30'), later), 0);
  assert.equal(compareFundingDates(later, day('2026-10-30')), 0);
});

test('stage distribution uses relationship counts, including failures and verification unknowns', () => {
  const counts = fundingStageCounts([row('one', { stage: 'needs_us' }), row('two', { stage: 'needs_us' }), row('three', { stage: 'delivery_issue' }), row('four', { stage: 'needs_verification' })]);
  assert.equal(counts.needs_us, 2); assert.equal(counts.delivery_issue, 1); assert.equal(counts.needs_verification, 1);
  assert.equal(Object.values(counts).reduce((sum, count) => sum + count, 0), 4);
  assert.equal(counts.waiting, 0);
});

test('evidence links permit safe web references but never local files, executable schemes or credential URLs', () => {
  assert.equal(fundingEvidenceHref('https://docs.google.com/spreadsheets/d/sample/edit#gid=1'), 'https://docs.google.com/spreadsheets/d/sample/edit#gid=1');
  for (const url of ['file:///Q:/private/mail.txt', 'Q:\\private\\mail.txt', 'javascript:alert(1)', 'data:text/html,x', 'mailto:someone@example.com', '//example.com', 'https://secret:password@example.com/', 'https://example.com/%0a', 'http://localhost:3048/', 'http://127.1/', 'https://example.com\\evil']) assert.equal(fundingEvidenceHref(url), undefined, url);
});

test('latest contact labels the actual reply and channel, excluding newer attempts, plans and source reviews', () => {
  const last = instant('2026-10-30T19:30:00Z');
  const value = row('Example', { lastContact: last, lastOutgoing: day('2026-10-28'), lastIncoming: last, history: [
    event('outgoing', day('2026-10-28'), 'LinkedIn'), event('incoming', last, 'Email'),
    event('attempt', day('2026-10-31'), 'Form'), event('failure', day('2026-10-31'), 'Form'),
    event('scheduled', day('2026-11-02'), 'Meeting'), event('snapshot', day('2026-10-31'), 'Sheet'),
  ] });
  const before = JSON.stringify(value);
  assert.deepEqual(fundingLatestContact(value), { methods: ['Email'], direction: 'They replied', methodBasis: 'Latest contact' });
  assert.equal(JSON.stringify(value), before);
});

test('unknown contact dates and unmatched channels remain unknown rather than inheriting a delivery method', () => {
  const value = row('Example', { lastAttempt: day('2026-10-31'), history: [event('failure', day('2026-10-31'), 'Email')], channels: [{ channel: 'Email', route: '', lastEvent: day('2026-10-31'), status: 'failed' }] });
  assert.deepEqual(fundingLatestContact(value), { methods: [], direction: 'No contact date recorded', methodBasis: 'No dated contact to match' });
  value.lastContact = day('2026-10-30');
  assert.deepEqual(fundingLatestContact(value), { methods: [], direction: 'Direction not recorded', methodBasis: 'Recorded on this date' });
});

test('date-only contacts preserve same-day ambiguity and do not borrow channels from another date', () => {
  const value = row('Example', { lastContact: day('2026-10-30'), history: [
    event('incoming', day('2026-10-30'), 'email'), event('submission', day('2026-10-30'), 'Form'),
    event('contact_record', day('2026-10-30'), 'Unspecified'), event('outgoing', day('2026-10-29'), 'LinkedIn'),
  ] });
  assert.deepEqual(fundingLatestContact(value), { methods: ['Email', 'Intake form'], direction: 'Multiple contact records', methodBasis: 'Recorded on this date' });
});

test('exact contact identity respects instants and distinguishes acknowledgement from a human reply', () => {
  const value = row('Example', { lastContact: instant('2026-10-30T19:30:00Z'), history: [
    event('outgoing', instant('2026-10-30T12:00:00-07:00'), 'LinkedIn'),
    event('acknowledgement', instant('2026-10-30T12:30:00-07:00'), 'Email'),
    event('contact_record', day('2026-10-30'), 'Form'),
  ] });
  assert.deepEqual(fundingLatestContact(value), { methods: ['Email'], direction: 'Automatic acknowledgement', methodBasis: 'Latest contact' });
});

test('method filters find recorded contacts and attempts but exclude plans and imported source labels', () => {
  const submitted = row('Submitted', { history: [event('submission', day('2026-10-20'), 'Form')] });
  const attempted = row('Attempted', { history: [event('attempt', null, 'intake form')] });
  const planned = row('Planned', { history: [event('scheduled', day('2026-11-02'), 'Form'), event('snapshot', null, 'Sheet')] });
  assert.deepEqual(filterFundingRows([submitted, attempted, planned], { ...emptyFundingFilters, method: 'Intake form' }, new Date()).map(value => value.id), ['Submitted', 'Attempted']);
  assert.deepEqual(fundingRecordedMethods(planned), []);
  assert.equal(fundingMethodLabel(' linkedin '), 'LinkedIn');
  assert.equal(fundingMethodLabel('Not recorded'), '');
  assert.equal(fundingMethodLabel('Phone'), 'Phone');
});

test('owner follow-up replaces the visible next step and date without rewriting imported evidence', () => {
  const importedContact = instant('2026-10-20T17:00:00Z');
  const value = row('Planned', { nextAction: 'Imported original plan', nextActionDate: day('2026-10-25'),
    lastContact: importedContact, lastOutgoing: importedContact, history: [event('outgoing', importedContact, 'Email')],
    ownerFollowup: { revision: 2, notes: 'Keep the deck concise.', nextAction: 'Prepare a short update', dueDate: '2026-11-03', updatedAt: '2026-10-30T22:00:00Z', source: 'owner' } });
  const before = JSON.stringify(value);
  assert.deepEqual(fundingNextStep(value), { text: 'Prepare a short update', date: day('2026-11-03'), ownerSaved: true });
  assert.deepEqual(fundingLatestContact(value), { methods: ['Email'], direction: 'We sent', methodBasis: 'Latest contact' });
  assert.deepEqual(fundingRecordedMethods(value), ['Email']);
  assert.equal(JSON.stringify(value), before);
  assert.deepEqual(fundingNextStep(row('Imported', { nextAction: 'Original next step', nextActionDate: day('2026-11-01') })),
    { text: 'Original next step', date: day('2026-11-01'), ownerSaved: false });
});

test('explicitly cleared owner steps and dates stay cleared instead of reviving the imported plan', () => {
  const value = row('Cleared', { nextAction: 'Old imported step', nextActionDate: day('2026-10-01'), ownerFollowup: {
    revision: 3, notes: '', nextAction: '', dueDate: null, updatedAt: '2026-10-30T22:00:00Z', source: 'owner',
  } });
  assert.deepEqual(fundingNextStep(value), { text: '', date: null, ownerSaved: true });
  const now = new Date('2026-10-31T00:30:00Z');
  assert.deepEqual(filterFundingRows([value], { ...emptyFundingFilters, due: 'overdue' }, now), []);
  assert.deepEqual(filterFundingRows([value], { ...emptyFundingFilters, due: 'undated' }, now).map(item => item.id), ['Cleared']);
});

test('date filtering, next-action sorting and search follow owner plans while contact sorting stays historical', () => {
  const now = new Date('2026-10-31T00:30:00Z');
  const own = row('Owner plan', { stage: 'needs_us', nextActionDate: day('2026-10-01'), lastContact: day('2026-10-10'), ownerFollowup: {
    revision: 1, notes: 'Use the cobalt prototype.', nextAction: 'Send a concise update', dueDate: '2026-11-02', updatedAt: '2026-10-30T22:00:00Z', source: 'owner',
  } });
  const earlier = row('Imported plan', { stage: 'needs_us', nextActionDate: day('2026-10-31'), lastContact: day('2026-10-29') });
  const before = JSON.stringify([own, earlier]);
  assert.deepEqual(filterFundingRows([own, earlier], { ...emptyFundingFilters, due: 'overdue' }, now), []);
  assert.deepEqual(filterFundingRows([own, earlier], { ...emptyFundingFilters, due: 'week' }, now).map(item => item.id), ['Owner plan', 'Imported plan']);
  assert.deepEqual(filterFundingRows([own, earlier], { ...emptyFundingFilters, query: 'cobalt prototype' }, now).map(item => item.id), ['Owner plan']);
  assert.deepEqual(filterFundingRows([own, earlier], { ...emptyFundingFilters, query: 'concise update' }, now).map(item => item.id), ['Owner plan']);
  for (const sort of ['next_action', 'attention', 'contact_newest'] as const) assert.deepEqual(sortFundingRows([own, earlier], sort).map(item => item.id), ['Imported plan', 'Owner plan']);
  assert.deepEqual(sortFundingRows([own, earlier], 'contact_oldest').map(item => item.id), ['Owner plan', 'Imported plan']);
  assert.equal(JSON.stringify([own, earlier]), before);
});
