import { ASH_FUNDING_STAGES, type AshFundingDate, type AshFundingEvent, type AshFundingRelationship, type AshFundingStage } from './ash-funding-types';

export const fundingStageLabels: Record<AshFundingStage, string> = {
  needs_us: 'Needs us', waiting: 'Waiting on them', scheduling: 'Scheduling', review: 'Review',
  uncontacted: 'Uncontacted', paused: 'Paused', delivery_issue: 'Failed delivery', needs_verification: 'Needs verification',
};
export const fundingDeliveryLabels: Record<AshFundingRelationship['deliveryStatus'], string> = {
  unknown: 'Not verified', sent: 'Sent', acknowledged: 'Acknowledged', failed: 'Failed', mixed: 'Mixed outcomes',
};
export type FundingFilters = { query: string; stage: AshFundingStage | 'all'; method: string; route: string; owner: string; project: string; delivery: string; due: 'all' | 'overdue' | 'week' | 'undated' };
export type FundingSort = 'attention' | 'name' | 'contact_newest' | 'contact_oldest' | 'next_action';
export const emptyFundingFilters: FundingFilters = { query: '', stage: 'all', method: '', route: '', owner: '', project: '', delivery: '', due: 'all' };

/** An owner plan replaces the displayed plan only. Empty text or a cleared date is intentional;
 * imported contact evidence and its original next step remain intact for reference. */
export function fundingNextStep(row: AshFundingRelationship): { text: string; date: AshFundingDate | null; ownerSaved: boolean } {
  const plan = row.ownerFollowup;
  return plan ? { text: plan.nextAction, date: plan.dueDate ? { value: plan.dueDate, precision: 'date', timezone: 'America/Los_Angeles' } : null, ownerSaved: true }
    : { text: row.nextAction, date: row.nextActionDate, ownerSaved: false };
}

export function fundingMethodLabel(value: string): string {
  const channel = value.trim();
  if (!channel || /^(unspecified|unknown|not recorded)$/i.test(channel)) return '';
  if (/^(e-?mail|gmail)$/i.test(channel)) return 'Email';
  if (/^linked\s?in$/i.test(channel)) return 'LinkedIn';
  if (/^(form|intake form|application form|web form)$/i.test(channel)) return 'Intake form';
  return channel;
}

const contactKinds = new Set<AshFundingEvent['kind']>(['outgoing', 'incoming', 'acknowledgement', 'submission', 'contact_record', 'meeting']);
const contactKindLabels: Partial<Record<AshFundingEvent['kind'], string>> = {
  outgoing: 'We sent', incoming: 'They replied', acknowledgement: 'Automatic acknowledgement',
  submission: 'We submitted', contact_record: 'Direction not recorded', meeting: 'Meeting recorded',
};

/** Method filters include recorded attempts, but never turn them into successful contact. */
export function fundingRecordedMethods(row: AshFundingRelationship): string[] {
  return [...new Set(row.history.filter(event => event.kind !== 'snapshot' && event.kind !== 'scheduled')
    .map(event => fundingMethodLabel(event.channel)).filter(Boolean))].sort();
}

/** Tie the row's channel and direction to its actual last-contact date, not a newer review,
 * failed attempt, scheduled event, or unrelated channel. Same-day date-only records stay ambiguous. */
export function fundingLatestContact(row: AshFundingRelationship, timezone = 'America/Los_Angeles') {
  const date = row.lastContact, day = fundingCalendarDay(date, timezone);
  const matches = !date || !day ? [] : row.history.filter(event => {
    if (!contactKinds.has(event.kind) || !event.at || fundingCalendarDay(event.at, timezone) !== day) return false;
    return date.precision === 'date'
      ? event.at.precision === 'date'
      : event.at.precision === 'instant' && Date.parse(event.at.value) === Date.parse(date.value);
  });
  const methods = [...new Set(matches.map(event => fundingMethodLabel(event.channel)).filter(Boolean))].sort();
  const kinds = [...new Set(matches.map(event => event.kind))];
  return {
    methods,
    direction: !day ? 'No contact date recorded' : !kinds.length ? 'Direction not recorded'
      : kinds.length === 1 ? contactKindLabels[kinds[0]]! : 'Multiple contact records',
    methodBasis: !day ? 'No dated contact to match' : date?.precision === 'date' ? 'Recorded on this date' : 'Latest contact',
  };
}

/** Calendar dates are compared as calendar dates, never as local midnight instants. */
export function fundingCalendarDay(value: AshFundingDate | null, timezone = 'America/Los_Angeles'): string | null {
  if (!value) return null;
  if (value.precision === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value.value)) return null;
    const parsed = new Date(`${value.value}T12:00:00Z`);
    return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value.value ? value.value : null;
  }
  const date = new Date(value.value);
  if (!Number.isFinite(date.valueOf())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
export function fundingToday(now: Date, timezone = 'America/Los_Angeles') {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
export function fundingDaysSince(value: AshFundingDate | null, now: Date, timezone = 'America/Los_Angeles') {
  const day = fundingCalendarDay(value, timezone);
  if (!day) return null;
  return Math.round((Date.parse(`${fundingToday(now, timezone)}T12:00:00Z`) - Date.parse(`${day}T12:00:00Z`)) / 86_400_000);
}
export function fundingDateLabel(value: AshFundingDate | null, timezone = 'America/Los_Angeles') {
  if (!value) return 'Not recorded';
  const day = fundingCalendarDay(value, timezone);
  if (!day) return 'Date needs checking';
  if (value.precision === 'date') return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(`${day}T12:00:00Z`));
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(value.value));
}
/** Only compare clock times when both sources actually recorded them. Unknown dates stay last. */
export function compareFundingDates(a: AshFundingDate | null, b: AshFundingDate | null, reverse = false, timezone = 'America/Los_Angeles') {
  const first = fundingCalendarDay(a, timezone), second = fundingCalendarDay(b, timezone);
  if (!first || !second) return first ? -1 : second ? 1 : 0;
  const dayOrder = first.localeCompare(second);
  const timeOrder = !dayOrder && a?.precision === 'instant' && b?.precision === 'instant' ? Date.parse(a.value) - Date.parse(b.value) : 0;
  return (dayOrder || timeOrder) * (reverse ? -1 : 1);
}
export function fundingEvidenceHref(value: string): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u0020\u007f\\]|%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !url.hostname || ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(url.hostname) || url.hostname.endsWith('.localhost') || /^127\./.test(url.hostname)) return undefined;
    return url.href;
  } catch { return undefined; }
}
export function fundingStageCounts(rows: AshFundingRelationship[]) {
  const counts = Object.fromEntries(ASH_FUNDING_STAGES.map(stage => [stage, 0])) as Record<AshFundingStage, number>;
  for (const row of rows) counts[row.stage]++;
  return counts;
}
export function filterFundingRows(rows: AshFundingRelationship[], filters: FundingFilters, now: Date, timezone = 'America/Los_Angeles') {
  const query = filters.query.trim().toLocaleLowerCase(), today = fundingToday(now, timezone);
  const weekEnd = new Date(Date.parse(`${today}T12:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
  return rows.filter(row => {
    const day = fundingCalendarDay(fundingNextStep(row).date, timezone);
    if (filters.stage !== 'all' && row.stage !== filters.stage) return false;
    if (filters.method && !fundingRecordedMethods(row).includes(filters.method)) return false;
    if (filters.route && row.route !== filters.route && !row.opportunities.some(item => item.route === filters.route)) return false;
    if (filters.project && !row.opportunities.some(item => item.project === filters.project)) return false;
    if (filters.owner && row.owner !== filters.owner) return false;
    if (filters.delivery && row.deliveryStatus !== filters.delivery) return false;
    if (filters.due === 'overdue' && (!day || day >= today)) return false;
    if (filters.due === 'week' && (!day || day < today || day > weekEnd)) return false;
    if (filters.due === 'undated' && day) return false;
    if (!query) return true;
    return [row.name, ...row.aliases, ...row.people, row.route, row.owner, row.summary, row.nextAction,
      row.ownerFollowup?.nextAction ?? '', row.ownerFollowup?.notes ?? '',
      ...row.opportunities.flatMap(item => [item.label, item.project, item.route])].join('\n').toLocaleLowerCase().includes(query);
  });
}
export function sortFundingRows(rows: AshFundingRelationship[], sort: FundingSort, timezone = 'America/Los_Angeles') {
  const stageRank: Record<AshFundingStage, number> = { needs_us: 0, scheduling: 1, delivery_issue: 2, review: 3, needs_verification: 4, waiting: 5, uncontacted: 6, paused: 7 };
  const dateCompare = (a: AshFundingDate | null, b: AshFundingDate | null, reverse = false) => compareFundingDates(a, b, reverse, timezone);
  return [...rows].sort((a, b) => {
    const delta = sort === 'attention' ? stageRank[a.stage] - stageRank[b.stage] || dateCompare(fundingNextStep(a).date, fundingNextStep(b).date)
      : sort === 'contact_newest' ? dateCompare(a.lastContact, b.lastContact, true)
      : sort === 'contact_oldest' ? dateCompare(a.lastContact, b.lastContact)
      : sort === 'next_action' ? dateCompare(fundingNextStep(a).date, fundingNextStep(b).date) : 0;
    return delta || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id);
  });
}
