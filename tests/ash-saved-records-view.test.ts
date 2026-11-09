import assert from 'node:assert/strict';
import test from 'node:test';
import { savedCalendarDay, savedDayLabel, savedInstantLabel, savedLocalDay, savedNoteText, savedRecordsView, savedRecordSourceLabel, savedRecordState, UNLINKED_PROJECT } from '../src/lib/ash-saved-records-view';
import type { OrganizerItem } from '../src/lib/types';

const now = new Date('2026-10-31T06:30:00Z');
const timezone = 'America/Los_Angeles';
const options = { kind: 'tasks' as const, timezone, now };
function item(id: string, fields: Partial<OrganizerItem> = {}): OrganizerItem {
  return { id, kind: 'task', title: `Synthetic ${id}`, body: '', rawText: '', status: 'open', priority: 2,
    dueDate: null, scheduledAt: null, deferUntil: null, timezone, contactId: null, projectId: null,
    nextAction: '', stage: '', email: '', phone: '', company: '', value: null, currency: 'USD', businessHours: '',
    source: 'app', createdAt: '2026-10-20T12:00:00Z', updatedAt: '2026-10-20T12:00:00Z', ...fields };
}

test('default tasks include appointments, waiting and future deferrals without inventing overdue schedules', () => {
  const records = [item('open'), item('waiting', { status: 'waiting' }), item('deferred', { deferUntil: '2026-11-02' }),
    item('appointment', { kind: 'appointment', scheduledAt: '2026-10-01T12:00:00Z' }), item('someday', { status: 'someday' }),
    item('done', { status: 'done' }), item('archived', { status: 'archived' }), item('note', { kind: 'note' }), item('project', { kind: 'project' })];
  const view = savedRecordsView(records, options);
  assert.deepEqual(new Set(view.items.map(record => record.id)), new Set(['open', 'waiting', 'deferred', 'appointment']));
  assert.equal(view.savedTotal, 7);
  assert.equal(view.counts.overdue, 0);
  assert.equal(view.counts.deferred, 2);
  assert.deepEqual(savedRecordsView(records, { ...options, filter: 'completed' }).items.map(record => record.id), ['done']);
  assert.deepEqual(savedRecordsView(records, { ...options, filter: 'archived' }).items.map(record => record.id), ['archived']);
  assert.equal(savedRecordsView(records, { ...options, filter: 'all' }).total, 7);
});

test('overdue boundaries use the workspace day and preserve deferred deadlines', () => {
  const records = [item('yesterday', { dueDate: '2026-10-29', deferUntil: '2026-11-05' }), item('today', { dueDate: '2026-10-30' }),
    item('tomorrow', { dueDate: '2026-10-31' }), item('done-old', { status: 'done', dueDate: '2026-10-01' }),
    item('archived-old', { status: 'archived', dueDate: '2026-10-01' }), item('someday-old', { status: 'someday', dueDate: '2026-10-01' })];
  assert.equal(savedLocalDay(now, timezone), '2026-10-30');
  assert.deepEqual(savedRecordsView(records, { ...options, filter: 'overdue' }).items.map(record => record.id), ['yesterday']);
  assert.deepEqual(savedRecordsView(records, { ...options, timezone: 'UTC', filter: 'overdue' }).items.map(record => record.id), ['yesterday', 'today']);
  assert.deepEqual(savedRecordState(records[0], '2026-10-30'), { active: true, overdue: true, deferred: true, futureDeferral: true });
});

test('date-only deferrals end on the local calendar day, including across DST', () => {
  const deferred = item('release', { deferUntil: '2026-11-01' });
  assert.equal(savedRecordsView([deferred], { ...options, now: new Date('2026-11-01T06:59:59Z'), filter: 'deferred' }).total, 1);
  assert.equal(savedRecordsView([deferred], { ...options, now: new Date('2026-11-01T07:00:00Z'), filter: 'deferred' }).total, 0);
  assert.equal(savedRecordsView([deferred], { ...options, now: new Date('2026-11-01T09:30:00Z'), filter: 'active' }).total, 1);
});

test('date-only labels never shift, timestamps retain the exact local time and DST zone', () => {
  assert.equal(savedDayLabel('2026-11-01'), 'Nov 1, 2026');
  assert.equal(savedCalendarDay('2028-02-29'), '2028-02-29');
  for (const invalid of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-10-31T00:00:00Z', '10/31/2026']) assert.equal(savedDayLabel(invalid), null);
  assert.match(savedInstantLabel('2026-11-01T08:30:00Z', timezone)!, /1:30 AM PDT/);
  assert.match(savedInstantLabel('2026-11-01T09:30:00Z', timezone)!, /1:30 AM PST/);
  assert.match(savedInstantLabel('2026-10-31T01:00:00Z', timezone)!, /Oct 30, 2026/);
  for (const ambiguous of ['2026-10-31', '2026-10-31T08:00:00', '2026-02-30T08:00:00Z']) assert.equal(savedInstantLabel(ambiguous, timezone), null);
});

test('project filters and case-insensitive search apply before status counts', () => {
  const records = [item('project', { kind: 'project', title: 'Lantern garden' }), item('linked', { projectId: 'project', status: 'waiting', nextAction: 'Review the budget' }),
    item('other', { nextAction: 'Review the budget' }), item('linked-done', { projectId: 'project', status: 'done', body: 'Budget finalized' })];
  const scoped = savedRecordsView(records, { ...options, projectId: 'project', query: ' BUDGET ' });
  assert.deepEqual(scoped.items.map(record => record.id), ['linked']);
  assert.equal(scoped.counts.completed, 1);
  assert.equal(scoped.counts.all, 2);
  assert.equal(savedRecordsView(records, { ...options, query: 'lantern', filter: 'all' }).total, 2);
  assert.deepEqual(savedRecordsView(records, { ...options, projectId: UNLINKED_PROJECT }).items.map(record => record.id), ['other']);
  assert.equal(savedRecordsView(records, { ...options, projectId: 'absent' }).total, 0);
});

test('notes search original captures as well as titles and body, and archived notes require their filter', () => {
  const records = [item('note', { kind: 'note', title: 'Meeting', body: 'Edited summary', rawText: 'Original UNIQUE phrase', source: 'gmail' }),
    item('archive', { kind: 'note', status: 'archived', rawText: 'UNIQUE archived phrase' }), item('task', { rawText: 'UNIQUE task phrase' })];
  const noteOptions = { ...options, kind: 'notes' as const, query: 'unique' };
  assert.deepEqual(savedRecordsView(records, noteOptions).items.map(record => record.id), ['note']);
  assert.equal(savedRecordsView(records, noteOptions).counts.archived, 1);
  assert.deepEqual(savedRecordsView(records, { ...noteOptions, filter: 'archived' }).items.map(record => record.id), ['archive']);
  assert.equal(savedRecordsView(records, { ...noteOptions, filter: 'all' }).total, 2);
  assert.equal(savedRecordSourceLabel(records[0]), 'Imported Gmail excerpt');
  assert.equal(savedRecordSourceLabel(records[1]), 'Saved note');
});

test('note text preserves original whitespace and untrusted markup as literal text', () => {
  const original = '  <img src=x onerror=alert(1)>\n\nOriginal\r\n capture  ';
  assert.deepEqual(savedNoteText(item('raw', { body: '  \n ', rawText: original })), { body: original, original: null });
  assert.deepEqual(savedNoteText(item('both', { body: '  Edited\nsummary ', rawText: original })), { body: '  Edited\nsummary ', original });
  assert.deepEqual(savedNoteText(item('same', { body: original, rawText: original })), { body: original, original: null });
});

test('notes sort by actual updated instants, with stable ties and pagination that clamps after filtering', () => {
  const records = Array.from({ length: 43 }, (_, index) => item(`note-${String(index).padStart(2, '0')}`, { kind: 'note' }));
  records[0].updatedAt = '2026-10-31T09:00:00+09:00';
  records[1].updatedAt = '2026-10-31T01:00:00Z';
  const initialIds = records.map(record => record.id);
  const noteOptions = { ...options, kind: 'notes' as const };
  const first = savedRecordsView(records, noteOptions);
  assert.deepEqual(first.items.slice(0, 2).map(record => record.id), ['note-01', 'note-00']);
  assert.equal(first.pageCount, 3);
  const second = savedRecordsView([...records].reverse(), { ...noteOptions, page: 2 });
  const last = savedRecordsView(records, { ...noteOptions, page: 99 });
  assert.equal(last.page, 3);
  assert.equal(last.first, 41);
  assert.equal(last.last, 43);
  assert.equal(new Set([...first.items, ...second.items, ...last.items].map(record => record.id)).size, 43);
  assert.deepEqual(savedRecordsView([...records].reverse(), noteOptions).items, first.items);
  assert.deepEqual(records.map(record => record.id), initialIds);
  const filtered = savedRecordsView(records, { ...noteOptions, page: 3, query: 'note-01' });
  assert.equal(filtered.page, 1);
  assert.equal(filtered.total, 1);
  assert.equal(savedRecordsView(records, { ...noteOptions, page: -10 }).page, 1);
});

test('task ordering respects scheduled day in the workspace zone and numeric priority without changing saved data', () => {
  const records = [item('due', { dueDate: '2026-10-31', priority: 1 }), item('scheduled', { kind: 'appointment', scheduledAt: '2026-10-31T01:00:00Z' }),
    item('high', { dueDate: '2026-10-31', priority: 3 }), item('undated')];
  assert.deepEqual(savedRecordsView(records, options).items.map(record => record.id), ['scheduled', 'high', 'due', 'undated']);
  assert.equal(records[1].dueDate, null);
  assert.equal(records[1].scheduledAt, '2026-10-31T01:00:00Z');
  assert.equal(savedRecordsView([item('invalid', { dueDate: '2026-02-30' })], { ...options, filter: 'overdue' }).total, 0);
});
