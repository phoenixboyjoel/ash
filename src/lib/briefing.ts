import type { OrganizerItem, OrganizerSettings } from './types';
import { eventsOnDay, calendarTime, type CalendarEvent } from './calendar-view';

export function localParts(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const read = (part: string) => Number(parts.find(p => p.type === part)?.value);
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute'), second: read('second') };
}

export function localDate(date: Date, timezone: string): string {
  const p = localParts(date, timezone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Returns no instant when a local time is skipped or repeated at a DST transition. */
export function localTimeToInstant(date: string, time: string, timezone: string): string | null {
  if (!validDate(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const nominal = Date.UTC(year, month - 1, day, hour, minute);
  const candidates = new Set<number>();
  for (const offset of [-36, -12, 0, 12, 36]) {
    const probe = new Date(nominal + offset * 60 * 60 * 1000);
    const p = localParts(probe, timezone);
    const zoneOffset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - probe.getTime();
    const candidate = nominal - zoneOffset;
    const actual = localParts(new Date(candidate), timezone);
    if (actual.year === year && actual.month === month && actual.day === day && actual.hour === hour && actual.minute === minute) candidates.add(candidate);
  }
  return candidates.size === 1 ? new Date([...candidates][0]).toISOString() : null;
}

export interface Briefing {
  text: string; items: OrganizerItem[]; generatedAt: string;
  localDay: string; sections: { appointments: OrganizerItem[]; deadlines: OrganizerItem[]; next: OrganizerItem[] };
}

export function buildBriefing(items: OrganizerItem[], settings: Pick<OrganizerSettings, 'timezone' | 'displayName'>, now = new Date(), calendar: CalendarEvent[] = [], calendarStale = false): Briefing {
  const today = localDate(now, settings.timezone);
  const active = items.filter(i => !['done', 'archived', 'someday'].includes(i.status));
  const appointments = active.filter(i => i.scheduledAt && localDate(new Date(i.scheduledAt), settings.timezone) === today)
    .sort((a, b) => a.scheduledAt!.localeCompare(b.scheduledAt!));
  // Deferral never suppresses a real deadline. Show it even when its reminder was deferred.
  const deadlines = active.filter(i => i.dueDate && i.dueDate <= today)
    .sort((a, b) => a.dueDate!.localeCompare(b.dueDate!) || b.priority - a.priority || a.id.localeCompare(b.id));
  const already = new Set([...appointments, ...deadlines].map(i => i.id));
  const next = active.filter(i => !already.has(i.id) && i.status === 'open' && (!i.deferUntil || i.deferUntil <= today)
    && (i.kind === 'task' || (['deal', 'project'].includes(i.kind) && !!i.nextAction.trim())))
    .sort((a, b) => b.priority - a.priority || (a.dueDate || '9999').localeCompare(b.dueDate || '9999') || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(0, 3);
  const lines = [`${settings.displayName || 'Your'} briefing · ${today}`];
  const id = (item: OrganizerItem) => item.id.slice(0, 8);
  if (appointments.length) lines.push('Today', ...appointments.map(i => `${new Intl.DateTimeFormat('en-US', { timeZone: settings.timezone, hour: 'numeric', minute: '2-digit' }).format(new Date(i.scheduledAt!))} ${i.title} [${id(i)}]`));
  const calendarToday = eventsOnDay(calendar, today, settings.timezone);
  if (calendarStale) lines.push('Google Calendar needs a refresh. Saved events may have changed.');
  if (calendarToday.length) lines.push('Google Calendar', ...calendarToday.map(event=>`${calendarTime(event, settings.timezone)} ${event.title} (${event.accountEmail})`));
  if (deadlines.length) lines.push('Deadlines', ...deadlines.map(i => `${i.dueDate! < today ? `Overdue ${i.dueDate}` : 'Due today'}: ${i.title}${i.deferUntil && i.deferUntil > today ? ` (reminder deferred to ${i.deferUntil}; deadline unchanged)` : ''} [${id(i)}]`));
  if (next.length) lines.push('Next 3', ...next.map(i => `${i.nextAction || i.title} [${id(i)}]`));
  if (!appointments.length && !calendarToday.length && !deadlines.length && !next.length) lines.push('No appointments, hard deadlines, or ready actions to show. Your captured notes are still in your inbox.');
  return { text: lines.join('\n'), items: [...new Map([...appointments, ...deadlines, ...next].map(i => [i.id, i])).values()], generatedAt: now.toISOString(), localDay: today, sections: { appointments, deadlines, next } };
}

export function digestIsDue(settings: OrganizerSettings, now = new Date()): boolean {
  if (!settings.digestEnabled || !settings.smsConsent || !settings.phone || !/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.digestTime)) return false;
  const p = localParts(now, settings.timezone);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}` >= settings.digestTime;
}
