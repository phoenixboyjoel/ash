import { createHash } from 'node:crypto';
import { localDate, validDate } from './briefing';
import { emptyRevisitControl, revisitKey, type RevisitActivity, type RevisitCard, type RevisitEngineInput, type RevisitSelection } from './ash-revisit-types';
import type { OrganizerItem } from './types';

const DAY = 86_400_000;
const manualSources = new Set(['app', 'ash']);
// These adapters only create notes (google.saveSync, captureText, messaging and chat import).
// A reviewed task/project therefore records an owner conversion; later edits cannot be import refreshes.
const captureSources = new Set(['gmail', 'capture', 'sms', 'chatgpt-import', 'claude-import', 'paste-import']);
const convertedCapture = (item: OrganizerItem) => captureSources.has(item.source) && (item.kind === 'project' || item.kind === 'task')
  && !!item.reviewedAt && Number.isFinite(Date.parse(item.reviewedAt));
const manualUpdates = (item: OrganizerItem) => manualSources.has(item.source) || convertedCapture(item);
const validInstant = (value: string, now: number) => Number.isFinite(Date.parse(value)) && Date.parse(value) <= now;
const bounded = (value: string, limit: number) => Array.from(value).length > limit ? Array.from(value).slice(0, limit - 1).join('') + '…' : value;
const priority = (item: OrganizerItem) => Math.max(1, Math.min(3, item.priority));
const readyTask = (item: OrganizerItem, today: string) => item.kind === 'task' && item.status === 'open' && (!item.deferUntil || item.deferUntil <= today);
const explicitDate = (date: string | null) => date && validDate(date) ? date : null;
function taskOrder(a: OrganizerItem, b: OrganizerItem) {
  return (explicitDate(a.dueDate) ?? '9999').localeCompare(explicitDate(b.dueDate) ?? '9999') || priority(b) - priority(a) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}
function sourceFields(item: OrganizerItem) {
  return { id: item.id, kind: item.kind, title: item.title, status: item.status, priority: item.priority, source: item.source,
    dueDate: item.dueDate, deferUntil: item.deferUntil, projectId: item.projectId, nextAction: item.nextAction,
    createdAt: item.createdAt, reviewedAt: item.reviewedAt ?? null, ...(manualUpdates(item) ? { updatedAt: item.updatedAt } : {}) };
}
/** Source fingerprint does not depend on evaluation time, control choices or fresh imports. */
export function buildProjectRevisitFingerprint(project: OrganizerItem, linked: readonly OrganizerItem[], activities: readonly RevisitActivity[]) {
  return createHash('sha256').update(JSON.stringify({ project: sourceFields(project),
    linked: linked.filter(item => item.kind === 'task' || manualSources.has(item.source) || !!item.reviewedAt).map(sourceFields).sort((a, b) => a.id.localeCompare(b.id)),
    activities: activities.map(value => ({ ...value })).sort((a, b) => a.kind.localeCompare(b.kind) || a.at.localeCompare(b.at)),
  })).digest('hex');
}

/** Evaluates every explicitly saved, eligible project. All timestamps mean recorded attention, never proof of work. */
export function evaluateAshRevisitProjects(input: RevisitEngineInput): RevisitCard[] {
  const now = input.now.valueOf(), today = localDate(input.now, input.timezone);
  if (!Number.isFinite(now)) throw new Error('A valid evaluation time is required.');
  const soon = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * DAY).toISOString().slice(0, 10);
  const controls = new Map(input.controls.map(control => [control.key, control]));
  const archived = new Set(input.archivedProjectIds?.map(id => id.toLowerCase()));
  const projects = input.items.filter(item => item.kind === 'project' && item.status === 'open' && !archived.has(item.id.toLowerCase()) && (!item.deferUntil || item.deferUntil <= today));
  return projects.map(project => {
    const target = { kind: 'project' as const, id: project.id }, key = revisitKey(target);
    const control = controls.get(key) ?? emptyRevisitControl(key);
    const linked = input.items.filter(item => item.id !== project.id && item.projectId === project.id);
    const activities = input.activities.filter(activity => activity.projectId === project.id && validInstant(activity.at, now));
    const records = [project, ...linked];
    const manual = records.filter(item => manualUpdates(item) && validInstant(item.updatedAt, now)
      && (manualSources.has(item.source) || validInstant(item.reviewedAt!, now)))
      .map(item => ({ at: item.updatedAt, kind: 'saved_change' as const }));
    const reviewed = records.filter(item => item.reviewedAt && validInstant(item.reviewedAt, now))
      .map(item => ({ at: item.reviewedAt!, kind: 'saved_change' as const }));
    const attention = [...manual, ...reviewed, ...activities].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.kind.localeCompare(b.kind)).at(0);
    // A saved-record anchor lets old imports be reviewed without calling their import date work.
    const anchor = validInstant(project.createdAt, now) ? project.createdAt : input.now.toISOString();
    const attentionAt = attention?.at ?? anchor, attentionKind = attention?.kind ?? 'saved_record';
    const quietDays = Math.max(0, Math.floor((now - Date.parse(attentionAt)) / DAY));
    const tasks = linked.filter(item => readyTask(item, today)).sort(taskOrder);
    const dueDates = [explicitDate(project.dueDate), ...tasks.map(task => explicitDate(task.dueDate))].filter((value): value is string => !!value).sort();
    const dueDate = dueDates[0] ?? null;
    const dueSoon = !!dueDate && dueDate <= soon;
    const quiet = quietDays >= control.thresholdDays;
    const mode = dueSoon ? 'due' : quiet ? 'quiet' : 'current';
    const nextStep = project.nextAction.trim() ? bounded(project.nextAction, 700) : tasks.length
      ? bounded(tasks[0].nextAction.trim() || tasks[0].title, 700) : 'Open this project with Ash and choose one small next step.';
    const reasons: string[] = [];
    if (dueDate && dueSoon) reasons.push(dueDate < today ? `A saved deadline was ${dueDate}; check whether it still applies.`
      : dueDate === today ? 'A saved deadline is today.' : `A saved deadline is coming up on ${dueDate}.`);
    if (quiet) reasons.push(attentionKind === 'saved_record'
      ? `This project was saved ${quietDays} days ago, with no later attention recorded here.`
      : `No newer project attention is recorded here for ${quietDays} days.`);
    else if (!dueSoon) reasons.push('No quiet or near-deadline project is ahead of this one; it is a current place to continue.');
    if (attentionKind === 'discussion') reasons.push('The latest recorded attention was your discussion with Ash.');
    else if (attentionKind === 'memory_edit') reasons.push('The latest recorded attention was an edit to a project memory.');
    else if (attentionKind === 'saved_change') reasons.push('The latest recorded attention was a saved project or linked-record change.');
    if (tasks.length) reasons.push(`${tasks.length} open ${tasks.length === 1 ? 'task is' : 'tasks are'} ready in this saved project.`);
    if (priority(project) === 3) reasons.push('This project is marked high priority.');
    if (!project.nextAction.trim() && !tasks.length) reasons.push('No next step is saved yet.');
    const reviewReturn = control.lastReviewedAt && Number.isFinite(Date.parse(control.lastReviewedAt))
      ? Date.parse(control.lastReviewedAt) + control.thresholdDays * DAY : 0;
    const snoozeReturn = control.snoozedUntil && Number.isFinite(Date.parse(control.snoozedUntil)) ? Date.parse(control.snoozedUntil) : 0;
    const returnTime = Math.max(reviewReturn, snoozeReturn);
    return { key, target, fingerprint: buildProjectRevisitFingerprint(project, linked, activities), title: project.title,
      projectId: project.id, mode, nextStep, nextStepSource: project.nextAction.trim() ? 'project' : tasks.length ? 'task' : 'suggestion',
      reasons, attentionAt, attentionKind, quietDays, openTaskCount: tasks.length, dueDate, control,
      returnAt: returnTime > now ? new Date(returnTime).toISOString() : null } satisfies RevisitCard;
  });
}

export function buildAshRevisitProjects(input: RevisitEngineInput): RevisitSelection {
  const projects = new Map(input.items.filter(item => item.kind === 'project').map(item => [item.id, item]));
  const today = localDate(input.now, input.timezone);
  const urgency = (card: RevisitCard) => card.mode !== 'due' ? 3 : card.dueDate! < today ? 0 : card.dueDate === today ? 1 : 2;
  const compare = (a: RevisitCard, b: RevisitCard) => urgency(a) - urgency(b)
    || (a.mode === 'due' && b.mode === 'due' ? a.dueDate!.localeCompare(b.dueDate!) : 0)
    || Number(b.quietDays >= b.control.thresholdDays) - Number(a.quietDays >= a.control.thresholdDays)
    || priority(projects.get(b.projectId!)!) - priority(projects.get(a.projectId!)!)
    || Date.parse(a.attentionAt) - Date.parse(b.attentionAt) || a.key.localeCompare(b.key);
  const cards = evaluateAshRevisitProjects(input).sort(compare);
  const available = cards.filter(card => !card.control.dismissed && !card.returnAt);
  const resurfaced = available.filter(card => card.mode !== 'current');
  return { suggestions: resurfaced.length ? resurfaced : available.slice(0, 1),
    later: cards.filter(card => !card.control.dismissed && !!card.returnAt),
    dismissed: cards.filter(card => card.control.dismissed), eligibleCount: cards.length,
    quietCount: cards.filter(card => card.quietDays >= card.control.thresholdDays).length };
}
