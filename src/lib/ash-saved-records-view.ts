import type { OrganizerItem } from './types';

export type SavedRecordKind = 'tasks' | 'notes';
export type SavedRecordFilter = 'active' | 'overdue' | 'waiting' | 'deferred' | 'completed' | 'archived' | 'all';
export const UNLINKED_PROJECT = '__unlinked__';
export const SAVED_RECORD_PAGE_SIZE = 20;

/** Date-only values are calendar days, never midnight instants in the viewer's zone. */
export function savedCalendarDay(value: string | null | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function instantValue(value: string | null | undefined): number | null {
  // A timestamp without its zone cannot safely be interpreted as a saved instant.
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) || !savedCalendarDay(value.slice(0, 10))) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function savedLocalDay(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(entry => entry.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function savedDayLabel(value: string | null | undefined): string | null {
  const day = savedCalendarDay(value);
  return day ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(`${day}T12:00:00Z`)) : null;
}

export function savedInstantLabel(value: string | null | undefined, timezone: string): string | null {
  const instant = instantValue(value);
  return instant === null ? null : new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(instant));
}

export function savedRecordState(item: OrganizerItem, today: string) {
  const active = item.status === 'open' || item.status === 'waiting';
  const due = savedCalendarDay(item.dueDate);
  const deferredUntil = savedCalendarDay(item.deferUntil);
  return {
    active,
    overdue: active && due !== null && due < today,
    deferred: item.status === 'someday' || (active && deferredUntil !== null && deferredUntil > today),
    futureDeferral: active && deferredUntil !== null && deferredUntil > today,
  };
}

export function savedRecordSourceLabel(item: OrganizerItem): string {
  if (item.source === 'gmail') return 'Imported Gmail excerpt';
  if (item.source.includes('import')) return 'Imported note';
  return 'Saved note';
}

/** Preserve the saved text byte-for-byte; React renders it as text, never imported HTML. */
export function savedNoteText(item: OrganizerItem): { body: string; original: string | null } {
  const hasBody = item.body.trim().length > 0;
  return { body: hasBody ? item.body : item.rawText, original: hasBody && item.rawText.trim() && item.rawText !== item.body ? item.rawText : null };
}

function matchesFilter(item: OrganizerItem, kind: SavedRecordKind, filter: SavedRecordFilter, today: string): boolean {
  const state = savedRecordState(item, today);
  switch (filter) {
    case 'active': return kind === 'notes' ? item.status !== 'archived' : state.active;
    case 'overdue': return state.overdue;
    case 'waiting': return item.status === 'waiting';
    case 'deferred': return state.deferred;
    case 'completed': return item.status === 'done';
    case 'archived': return item.status === 'archived';
    case 'all': return true;
  }
}

export interface SavedRecordsQuery {
  kind: SavedRecordKind;
  timezone: string;
  now: Date;
  query?: string;
  projectId?: string | null;
  filter?: SavedRecordFilter;
  page?: number;
}

export function savedRecordsView(items: readonly OrganizerItem[], options: SavedRecordsQuery) {
  const today = savedLocalDay(options.now, options.timezone);
  const projects = new Map(items.filter(item => item.kind === 'project').map(item => [item.id, item]));
  const records = items.filter(item => options.kind === 'notes' ? item.kind === 'note' : item.kind === 'task' || item.kind === 'appointment');
  const query = options.query?.trim().toLocaleLowerCase() ?? '';
  const scope = records.filter(item => {
    if (options.projectId === UNLINKED_PROJECT ? item.projectId !== null : options.projectId && item.projectId !== options.projectId) return false;
    return !query || [item.title, item.body, item.rawText, item.nextAction, item.projectId ? projects.get(item.projectId)?.title ?? '' : ''].some(value => value.toLocaleLowerCase().includes(query));
  });
  const filters: SavedRecordFilter[] = ['active', 'overdue', 'waiting', 'deferred', 'completed', 'archived', 'all'];
  const counts = Object.fromEntries(filters.map(filter => [filter, scope.filter(item => matchesFilter(item, options.kind, filter, today)).length])) as Record<SavedRecordFilter, number>;
  const selected = scope.filter(item => matchesFilter(item, options.kind, options.filter ?? 'active', today));
  const recent = (a: OrganizerItem, b: OrganizerItem) => (instantValue(b.updatedAt) ?? -Infinity) - (instantValue(a.updatedAt) ?? -Infinity) || a.id.localeCompare(b.id);
  const taskOrder = new Map(selected.map(item => {
    const due = savedCalendarDay(item.dueDate);
    const scheduled = instantValue(item.scheduledAt);
    const scheduledDay = scheduled === null ? null : savedLocalDay(new Date(scheduled), options.timezone);
    return [item.id, { day: due && scheduledDay ? (due < scheduledDay ? due : scheduledDay) : due ?? scheduledDay ?? '9999-12-31', scheduled: scheduled ?? Infinity }];
  }));
  selected.sort(options.kind === 'notes' ? recent : (a, b) => taskOrder.get(a.id)!.day.localeCompare(taskOrder.get(b.id)!.day) || b.priority - a.priority ||
    taskOrder.get(a.id)!.scheduled - taskOrder.get(b.id)!.scheduled || recent(a, b));
  const pageCount = Math.max(1, Math.ceil(selected.length / SAVED_RECORD_PAGE_SIZE));
  const requestedPage = Number.isFinite(options.page) ? Math.floor(options.page!) : 1;
  const page = Math.max(1, Math.min(pageCount, requestedPage));
  const offset = (page - 1) * SAVED_RECORD_PAGE_SIZE;
  return { items: selected.slice(offset, offset + SAVED_RECORD_PAGE_SIZE), total: selected.length, savedTotal: records.length,
    counts, page, pageCount, first: selected.length ? offset + 1 : 0, last: Math.min(offset + SAVED_RECORD_PAGE_SIZE, selected.length), today };
}
