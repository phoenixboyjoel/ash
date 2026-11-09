import type { DaybookSnapshot } from './daybook-source';
import { calendarLink, calendarTime, eventsOnDay, upcomingCalendarEvents } from './calendar-view';
import type { AshHomeProject, AshHomeConversation } from './ash-home-types';
export type { AshHomeProject } from './ash-home-types';

export function orderHomeProjects(projects: AshHomeProject[]) {
  return [...projects].sort((a, b) => Number(['done', 'archived'].includes(a.status)) - Number(['done', 'archived'].includes(b.status)) ||
    a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
}

/** Import envelopes stay in the full record. Home displays the already validated catalog summary. */
export function homeProjectDescription(project: AshHomeProject, preferNextAction = true) {
  if (preferNextAction && project.nextAction.trim()) return project.nextAction.trim();
  const body = project.body.trim();
  const importEnvelope = !!project.catalogId && body.startsWith('Imported for tracking at your request.');
  if (body && !importEnvelope) return body;
  if (project.importedSummary?.trim()) return project.importedSummary.trim();
  return project.catalogId ? 'A connected project. Open it to review the saved context.' : 'A place to continue when you’re ready.';
}

export function homeChatHref(chat: Pick<AshHomeConversation, 'source' | 'url'>) {
  const uuid = '[a-f\\d]{8}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{12}';
  if (!chat.url) return undefined;
  if (chat.source === 'codex' && new RegExp(`^codex://threads/${uuid}$`, 'i').test(chat.url)) return chat.url;
  if (chat.source === 'chatgpt' && new RegExp(`^https://chatgpt\\.com/c/${uuid}$`, 'i').test(chat.url)) return chat.url;
  return undefined;
}

export function homeProjectColor(id: string) {
  const palette = [['#d8c8ef', '#eae0f8'], ['#a8cabc', '#d9e9e0'], ['#e4bf8d', '#f5e6ce'], ['#a9c4e6', '#dce7f6'], ['#e2b5b5', '#f3dede'], ['#beb9a1', '#e8e5d8']];
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return palette[hash % palette.length];
}

export interface AshHomeAgendaEntry { key: string; title: string; day: string; time: string; sortAt: number; kind: 'Calendar' | 'Task' | 'Appointment'; url?: string; projectId?: string; }
export function homeAgenda(snapshot: DaybookSnapshot | null, now: Date, timezone: string): AshHomeAgendaEntry[] {
  if (!snapshot) return [];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const entries: AshHomeAgendaEntry[] = [
    ...eventsOnDay(snapshot.calendar.events, today, timezone).map(event => ({ event, date: today })),
    ...upcomingCalendarEvents(snapshot.calendar.events, today, timezone),
  ].map(({ event, date }) => ({ key: `event:${event.accountId}:${event.id}`, title: event.title, day: date,
    time: calendarTime(event, timezone), sortAt: event.allDay ? 0 : Date.parse(event.start), kind: 'Calendar' as const, url: calendarLink(event.htmlLink) }));
  for (const item of snapshot.items) {
    if (!['task', 'appointment'].includes(item.kind) || !['open', 'waiting'].includes(item.status)) continue;
    const scheduled = item.scheduledAt ? new Date(item.scheduledAt) : null;
    const day = scheduled && Number.isFinite(scheduled.valueOf()) ? new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(scheduled) : item.dueDate;
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < today || (item.deferUntil && item.deferUntil > day)) continue;
    entries.push({ key: `item:${item.id}`, title: item.title, day,
      time: scheduled && Number.isFinite(scheduled.valueOf()) ? new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(scheduled) : 'Due',
      sortAt: scheduled && Number.isFinite(scheduled.valueOf()) ? scheduled.valueOf() : Number.MAX_SAFE_INTEGER,
      kind: item.kind === 'task' ? 'Task' : 'Appointment', ...(item.projectId ? { projectId: item.projectId } : {}) });
  }
  return entries.sort((a, b) => a.day.localeCompare(b.day) || a.sortAt - b.sortAt || a.key.localeCompare(b.key));
}
