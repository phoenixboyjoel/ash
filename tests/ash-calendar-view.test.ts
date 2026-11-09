import test from 'node:test';
import assert from 'node:assert/strict';
import type { DaybookSnapshot } from '../src/lib/daybook-source';
import type { CalendarEvent } from '../src/lib/calendar-view';
import type { OrganizerItem } from '../src/lib/types';
import { calendarDay, calendarDays, calendarEntries, calendarEventColumns, calendarMonthGrid, calendarRange, moveCalendar, shiftCalendarDay, validCalendarDay, type AshCalendarEntry } from '../src/lib/ash-calendar-view';

const timezone = 'America/Los_Angeles';
const event = (overrides: Partial<CalendarEvent> = {}): CalendarEvent => ({ id: 'e', accountId: 'a', accountEmail: '', title: 'Saved meeting', start: '2026-11-01T10:00:00-08:00', end: '2026-11-01T11:00:00-08:00', allDay: false, timeZone: timezone, location: '', htmlLink: '', ...overrides });
const item = (overrides: Partial<OrganizerItem>): OrganizerItem => ({ id: 'task', kind: 'task', title: 'Saved task', body: '', rawText: '', status: 'open', priority: 0, dueDate: null, scheduledAt: null, deferUntil: null, timezone, contactId: null, projectId: null, nextAction: '', stage: '', email: '', phone: '', company: '', value: null, currency: '', businessHours: '', source: '', createdAt: '', updatedAt: '', ...overrides });
const snapshot = (events: CalendarEvent[] = [], items: OrganizerItem[] = []): DaybookSnapshot => ({ formatVersion: 1, generatedAt: '2026-10-31T12:00:00Z', source: { id: 'daybook', origin: 'https://example.test' }, items, settings: { displayName: 'Owner', timezone }, calendar: { events, staleAccounts: [] }, health: { accounts: [], automatic: null } });

test('date-only navigation preserves leap days and clamps month ends', () => {
  assert.equal(validCalendarDay('2028-02-29'), true);
  assert.equal(validCalendarDay('2026-02-29'), false);
  assert.equal(validCalendarDay('2026-04-31'), false);
  assert.equal(moveCalendar('2028-01-31', 'month', 1), '2028-02-29');
  assert.equal(moveCalendar('2028-02-29', 'year', 1), '2029-02-28');
  assert.equal(moveCalendar('2026-01-01', 'month', -1), '2025-12-01');
  assert.equal(moveCalendar('2026-12-31', 'day', 1), '2027-01-01');
  assert.equal(calendarRange('2028-02-29', 'year').length, 366);
  assert.equal(calendarRange('2027-02-28', 'year').length, 365);
});

test('grids are Sunday-aligned and day arithmetic remains stable through both DST changes', () => {
  const grid = calendarMonthGrid('2026-11-15');
  assert.equal(grid.length, 42);
  assert.equal(grid[0], '2026-11-01');
  assert.equal(grid[41], '2026-12-12');
  assert.deepEqual(calendarRange('2026-11-03', 'week'), ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07']);
  assert.equal(shiftCalendarDay('2026-03-08', 1), '2026-03-09');
  assert.equal(shiftCalendarDay('2026-11-01', 1), '2026-11-02');
  assert.equal(calendarDay(new Date('2026-11-01T06:30:00Z'), timezone), '2026-10-31');
  assert.equal(calendarDay(new Date('2026-11-01T06:30:00Z'), 'Pacific/Auckland'), '2026-11-01');
});

test('range requests reject invalid dates and do not expand unbounded spans', () => {
  assert.deepEqual(calendarDays('2026-02-30', '2026-03-01'), []);
  assert.deepEqual(calendarRange('bad-date', 'month'), []);
  assert.deepEqual(calendarDays('2026-11-02', '2026-11-01'), []);
  assert.throws(() => calendarDays('2025-01-01', '2027-01-01'), /one year/);
  assert.throws(() => shiftCalendarDay('2026-02-30', 1), /valid/);
  assert.equal(calendarEntries(null, '2026-11-01', '2026-11-02', timezone).size, 2);
});

test('all-day and overnight events appear only on covered days with exclusive midnight ends', () => {
  const data = snapshot([
    event({ id: 'all', allDay: true, start: '2026-10-31', end: '2026-11-03' }),
    event({ id: 'overnight', start: '2026-11-01T23:00:00-08:00', end: '2026-11-02T01:00:00-08:00' }),
    event({ id: 'midnight', start: '2026-11-01T23:00:00-08:00', end: '2026-11-02T00:00:00-08:00' }),
    event({ id: 'long', allDay: true, start: '2000-01-01', end: '2090-01-01' }),
  ]);
  const result = calendarEntries(data, '2026-11-01', '2026-11-03', timezone);
  assert.equal(result.get('2026-11-01')?.length, 4);
  assert.deepEqual(result.get('2026-11-02')?.map(entry => entry.key), ['event:a:all', 'event:a:long', 'event:a:overnight']);
  assert.deepEqual(result.get('2026-11-03')?.map(entry => entry.key), ['event:a:long']);
  const continuation = result.get('2026-11-02')!.find(entry => entry.key.endsWith('overnight'))!;
  assert.equal(continuation.startMinute, 0);
  assert.equal(continuation.endMinute, 60);
  assert.match(continuation.time, /^Continues/);
  assert.equal(result.get('2026-11-01')!.find(entry => entry.key.endsWith('midnight'))!.endMinute, 1440);
  assert.match(result.get('2026-11-01')!.find(entry => entry.key.endsWith('midnight'))!.time, /– midnight$/);
});

test('fall-back repeated hour stays visible with distinct timezone labels and spring-forward uses local hours', () => {
  const fall = calendarEntries(snapshot([event({ start: '2026-11-01T01:45:00-07:00', end: '2026-11-01T01:15:00-08:00' })]), '2026-11-01', '2026-11-01', timezone).get('2026-11-01')![0];
  assert.equal(fall.startMinute, 105);
  assert.ok(fall.endMinute > fall.startMinute);
  assert.match(fall.time, /PDT/);
  assert.match(fall.time, /PST/);
  const spring = calendarEntries(snapshot([event({ start: '2026-03-08T01:30:00-08:00', end: '2026-03-08T03:30:00-07:00' })]), '2026-03-08', '2026-03-08', timezone).get('2026-03-08')![0];
  assert.equal(spring.startMinute, 90);
  assert.equal(spring.endMinute, 210);
});

test('saved dated tasks include past dates, preserve due dates, and omit completed/deferred/undated items', () => {
  const result = calendarEntries(snapshot([], [
    item({ id: 'due', dueDate: '2026-10-01', projectId: 'project' }),
    item({ id: 'scheduled', scheduledAt: '2026-10-02T02:00:00Z' }),
    item({ id: 'done', dueDate: '2026-10-01', status: 'done' }),
    item({ id: 'someday', dueDate: '2026-10-01', status: 'someday' }),
    item({ id: 'deferred', dueDate: '2026-10-01', deferUntil: '2026-10-02' }),
    item({ id: 'undated' }),
  ]), '2026-10-01', '2026-10-02', timezone);
  const values = result.get('2026-10-01')!;
  assert.deepEqual(values.map(entry => entry.key), ['item:due', 'item:scheduled']);
  assert.equal(values[0].allDay, true);
  assert.equal(values[0].projectId, 'project');
  assert.equal(values[1].startMinute, 19 * 60);
  assert.match(values[1].time, /no duration set/);
  assert.equal(result.get('2026-10-02')?.length, 0);
});

test('malformed dates, ambiguous instants, reversed intervals and unsafe links cannot create false entries', () => {
  const result = calendarEntries(snapshot([
    event({ id: 'bad', start: '2026-02-30T10:00:00Z', end: '2026-03-03T11:00:00Z' }),
    event({ id: 'ambiguous', start: '2026-11-01T10:00:00', end: '2026-11-01T11:00:00' }),
    event({ id: 'reverse', end: '2026-11-01T09:00:00-08:00' }),
    event({ id: 'zero', allDay: true, start: '2026-11-01', end: '2026-11-01' }),
    event({ id: 'good', htmlLink: 'javascript:alert(1)' }),
  ]), '2026-01-01', '2026-12-31', timezone);
  const values = [...result.values()].flat();
  assert.equal(values.length, 1);
  assert.equal(values[0].key, 'event:a:good');
  assert.equal(values[0].url, undefined);
});

test('overlapping entries get distinct columns, adjacent events can reuse a column, later groups regain width', () => {
  const entry = (key: string, startMinute: number, endMinute: number): AshCalendarEntry => ({ key, startMinute, endMinute, title: key, day: '2026-11-01', time: '', kind: 'Calendar', allDay: false, sortAt: 0 });
  const input = [entry('a', 540, 600), entry('b', 570, 660), entry('c', 600, 630), entry('d', 660, 690)];
  const placed = calendarEventColumns(input);
  assert.deepEqual(placed.map(({ entry: value, column, columns }) => [value.key, column, columns]), [['a', 0, 2], ['b', 1, 2], ['c', 0, 2], ['d', 0, 1]]);
  for (const first of placed) for (const second of placed) if (first !== second && first.entry.startMinute < second.entry.endMinute && second.entry.startMinute < first.entry.endMinute) assert.notEqual(first.column, second.column);
  assert.deepEqual(input.map(value => value.key), ['a', 'b', 'c', 'd']);
});
