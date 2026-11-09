import type { DaybookSnapshot } from './daybook-source';
import { calendarLink, eventsOnDay, type CalendarEvent } from './calendar-view';

export type AshCalendarView = 'day' | 'week' | 'month' | 'year';
const DAY = 86_400_000;

/** Calendar arithmetic uses date-only UTC values; it never adds 24 hours to a local day. */
export function validCalendarDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const time = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}
export function calendarDay(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}
export function shiftCalendarDay(day: string, days: number): string {
  if (!validCalendarDay(day) || !Number.isInteger(days)) throw new Error('Choose a valid calendar date.');
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}
export function calendarDays(start: string, end: string): string[] {
  if (!validCalendarDay(start) || !validCalendarDay(end) || start > end) return [];
  const count = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY) + 1;
  if (count > 371) throw new Error('Choose a calendar range of one year or less.');
  return Array.from({ length: count }, (_, index) => shiftCalendarDay(start, index));
}
export function calendarMonthGrid(day: string): string[] {
  const first = `${day.slice(0, 7)}-01`;
  if (!validCalendarDay(first)) return [];
  const weekday = new Date(`${first}T00:00:00Z`).getUTCDay();
  const start = shiftCalendarDay(first, -weekday);
  return calendarDays(start, shiftCalendarDay(start, 41));
}
export function calendarRange(day: string, view: AshCalendarView): string[] {
  if (!validCalendarDay(day)) return [];
  if (view === 'day') return [day];
  if (view === 'month') return calendarMonthGrid(day);
  if (view === 'year') return calendarDays(`${day.slice(0, 4)}-01-01`, `${day.slice(0, 4)}-12-31`);
  const start = shiftCalendarDay(day, -new Date(`${day}T00:00:00Z`).getUTCDay());
  return calendarDays(start, shiftCalendarDay(start, 6));
}
export function moveCalendar(day: string, view: AshCalendarView, direction: -1 | 1): string {
  if (!validCalendarDay(day)) throw new Error('Choose a valid calendar date.');
  if (view === 'day' || view === 'week') return shiftCalendarDay(day, direction * (view === 'day' ? 1 : 7));
  const first = new Date(`${day.slice(0, 7)}-01T00:00:00Z`);
  first.setUTCMonth(first.getUTCMonth() + direction * (view === 'year' ? 12 : 1));
  const end = new Date(first); end.setUTCMonth(end.getUTCMonth() + 1); end.setUTCDate(0);
  first.setUTCDate(Math.min(Number(day.slice(8)), end.getUTCDate()));
  return first.toISOString().slice(0, 10);
}
export function calendarDateLabel(day: string, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));
}
function instant(value: string): number {
  return validCalendarDay(value.slice(0, 10)) && /T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}
function minuteAt(value: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(value);
  return Number(parts.find(part => part.type === 'hour')?.value) * 60 + Number(parts.find(part => part.type === 'minute')?.value);
}
function clockLabel(value: number, timezone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(value);
}
export interface AshCalendarEntry {
  key: string; title: string; day: string; kind: 'Calendar' | 'Task' | 'Appointment'; allDay: boolean;
  time: string; startMinute: number; endMinute: number; sortAt: number; url?: string; projectId?: string; location?: string;
}

/** Uses the shared calendar day-overlap rule, including exclusive ends, then clips to the visible range. */
export function calendarEntries(snapshot: DaybookSnapshot | null, start: string, end: string, timezone: string): Map<string, AshCalendarEntry[]> {
  const days = calendarDays(start, end), result = new Map(days.map(day => [day, [] as AshCalendarEntry[]]));
  if (!snapshot || !days.length) return result;
  const add = (entry: AshCalendarEntry) => result.get(entry.day)?.push(entry);
  for (const event of snapshot.calendar.events) {
    const startAt = event.allDay ? 0 : instant(event.start), endAt = event.allDay ? 0 : instant(event.end);
    if (event.allDay ? !validCalendarDay(event.start) || !validCalendarDay(event.end) || event.end <= event.start : !Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) continue;
    const first = event.allDay ? event.start : calendarDay(new Date(startAt), timezone);
    const last = event.allDay ? shiftCalendarDay(event.end, -1) : calendarDay(new Date(endAt - 1), timezone);
    if (first > end || last < start) continue;
    for (const day of calendarDays(first < start ? start : first, last > end ? end : last)) {
      if (!eventsOnDay([event as CalendarEvent], day, timezone).length) continue;
      const startMinute = event.allDay || first < day ? 0 : minuteAt(startAt, timezone);
      const finalDay = event.allDay ? event.end : calendarDay(new Date(endAt), timezone);
      const rawEnd = event.allDay || finalDay > day ? 1440 : minuteAt(endAt, timezone);
      // Repeated-clock DST hours may go backward in wall time; keep a visible block and show exact zone labels.
      const endMinute = Math.min(1440, Math.max(startMinute + 15, rawEnd));
      const endsAtNextMidnight = !event.allDay && finalDay === shiftCalendarDay(day, 1) && minuteAt(endAt, timezone) === 0;
      const time = event.allDay ? 'All day' : `${first < day ? 'Continues' : clockLabel(startAt, timezone)} – ${finalDay > day ? endsAtNextMidnight ? 'midnight' : 'continues' : clockLabel(endAt, timezone)}`;
      add({ key: `event:${event.accountId}:${event.id}`, title: event.title, day, kind: 'Calendar', allDay: event.allDay,
        time, startMinute, endMinute, sortAt: startAt, url: calendarLink(event.htmlLink), location: event.location });
    }
  }
  for (const item of snapshot.items) {
    if (!['task', 'appointment'].includes(item.kind) || !['open', 'waiting'].includes(item.status)) continue;
    const scheduled = item.scheduledAt ? instant(item.scheduledAt) : NaN;
    const hasTime = Number.isFinite(scheduled);
    const day = hasTime ? calendarDay(new Date(scheduled), timezone) : item.dueDate;
    if (!day || !validCalendarDay(day) || !result.has(day) || (item.deferUntil && item.deferUntil > day)) continue;
    const startMinute = hasTime ? minuteAt(scheduled, timezone) : 0;
    add({ key: `item:${item.id}`, title: item.title, day, kind: item.kind === 'task' ? 'Task' : 'Appointment', allDay: !hasTime,
      time: hasTime ? `${clockLabel(scheduled, timezone)} · no duration set` : 'Due', startMinute,
      endMinute: Math.min(1440, startMinute + 15), sortAt: hasTime ? scheduled : 0, ...(item.projectId ? { projectId: item.projectId } : {}) });
  }
  for (const entries of result.values()) entries.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.sortAt - b.sortAt || a.key.localeCompare(b.key));
  return result;
}

/** Separate simultaneous entries into columns without moving their actual start time. */
export function calendarEventColumns(entries: AshCalendarEntry[]): Array<{ entry: AshCalendarEntry; column: number; columns: number }> {
  const output: Array<{ entry: AshCalendarEntry; column: number; columns: number }> = [];
  const sorted = entries.filter(entry => !entry.allDay).sort((a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute || a.key.localeCompare(b.key));
  let group: typeof output = [], ends: number[] = [], groupEnd = -1;
  const finish = () => { for (const value of group) value.columns = ends.length; output.push(...group); group = []; ends = []; groupEnd = -1; };
  for (const entry of sorted) {
    if (entry.startMinute >= groupEnd) finish();
    let column = ends.findIndex(end => end <= entry.startMinute);
    if (column < 0) column = ends.length;
    ends[column] = entry.endMinute; groupEnd = Math.max(groupEnd, entry.endMinute);
    group.push({ entry, column, columns: 1 });
  }
  finish(); return output;
}
