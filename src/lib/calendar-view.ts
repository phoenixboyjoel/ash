export interface CalendarEvent {
  id: string; accountId: string; accountEmail: string; title: string;
  start: string; end: string; allDay: boolean; timeZone: string;
  location: string; htmlLink: string;
}

function dayOf(date: Date, timezone: string) {
  return new Intl.DateTimeFormat('en-CA', {timeZone: timezone, year:'numeric', month:'2-digit', day:'2-digit'}).format(date);
}

function validDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function eventInstant(value: string): number {
  // Calendar timestamps carry an offset; reject ambiguous dates and normalized impossible dates.
  if (!validDateOnly(value.slice(0, 10)) || !/T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  return new Date(value).valueOf();
}

/** Future starts only; ongoing events remain in the day view. All-day dates stay date-only. */
export function upcomingCalendarEvents(events: CalendarEvent[], today: string, timezone: string): {event: CalendarEvent; date: string}[] {
  if (!validDateOnly(today)) return [];
  try { dayOf(new Date(0), timezone); } catch { return []; }

  const upcoming: {event: CalendarEvent; date: string; instant: number}[] = [];
  for (const event of events) {
    if (event.allDay) {
      if (validDateOnly(event.start) && validDateOnly(event.end) && event.end > event.start && event.start > today) {
        upcoming.push({event, date: event.start, instant: 0});
      }
      continue;
    }
    const start = eventInstant(event.start), end = eventInstant(event.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const date = dayOf(new Date(start), timezone);
    if (date > today) upcoming.push({event, date, instant: start});
  }
  return upcoming.sort((a, b) => a.date.localeCompare(b.date)
    || Number(b.event.allDay) - Number(a.event.allDay)
    || a.instant - b.instant
    || a.event.accountId.localeCompare(b.event.accountId)
    || a.event.id.localeCompare(b.event.id))
    .map(({event, date}) => ({event, date}));
}

/** Google all-day end dates are exclusive and must never be converted to UTC instants. */
export function eventsOnDay(events: CalendarEvent[], day: string, timezone: string): CalendarEvent[] {
  return events.filter(event => {
    if (event.allDay) return event.start <= day && event.end > day;
    const start = new Date(event.start), end = new Date(event.end);
    if (!Number.isFinite(start.valueOf()) || !Number.isFinite(end.valueOf()) || end <= start) return false;
    return dayOf(start, timezone) <= day && dayOf(new Date(end.valueOf() - 1), timezone) >= day;
  }).sort((a,b) => Number(b.allDay)-Number(a.allDay) || a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
}

export function calendarTime(event: CalendarEvent, timezone: string) {
  return event.allDay ? 'All day' : new Intl.DateTimeFormat('en-US',{timeZone:timezone,hour:'numeric',minute:'2-digit'}).format(new Date(event.start));
}

export function calendarLink(value: string): string | undefined {
  try { const url = new URL(value); if (url.protocol==='https:' && ['calendar.google.com','www.google.com'].includes(url.hostname)) return url.href; } catch {}
  return undefined;
}
