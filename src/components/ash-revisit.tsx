'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowRight, Check, Clock3, Compass, MessageCircle, RefreshCw, X } from 'lucide-react';
import { revisitKey, type RevisitAction, type RevisitCadence, type RevisitCard, type RevisitChange, type RevisitControl, type RevisitFilter, type RevisitReceipt, type RevisitView } from '@/lib/ash-revisit-types';
import { request, RequestError } from '@/lib/daybook-request';
import type { AshCatchUpDraftRequest } from './ash-catchup';
import './ash-revisit.css';

interface Props {
  sourceOrigin: string; timezone: string; onOpenProject: (id: string) => void;
  onAskReference: (request: AshCatchUpDraftRequest) => void;
}
interface Operation { body: string; key: string; target: RevisitCard['target']; action: RevisitAction }
interface CadenceDraft { value: RevisitCadence; revision: number; fingerprint: string }
interface Editing { pending: Operation | null; error: string; notice: string; cadences: Record<string, CadenceDraft> }
// Page navigation retains an uncertain request and unsaved interval choice. Reads never resend either.
const editingBySource = new Map<string, Editing>();
const emptyEditing = (): Editing => ({ pending: null, error: '', notice: '', cadences: {} });
const filters: RevisitFilter[] = ['suggested', 'later', 'dismissed'];
const filterNames: Record<RevisitFilter, string> = { suggested: 'Suggested', later: 'Later', dismissed: 'Stopped' };
const cadences: RevisitCadence[] = [7, 14, 30, 60];
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const date = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const optionalDate = (value: unknown) => value === null || date(value);
function validControl(value: RevisitControl, key: string) {
  return !!value && value.key === key && count(value.revision) && cadences.includes(value.thresholdDays)
    && typeof value.dismissed === 'boolean' && optionalDate(value.snoozedUntil) && optionalDate(value.lastReviewedAt);
}
function validCard(value: RevisitCard, sourceOrigin: string, kind: 'project' | 'mac_project_note') {
  if (!value || !value.target || value.target.kind !== kind || !uuid(value.target.id)
    || value.key !== revisitKey(value.target) || !/^[a-f0-9]{64}$/.test(value.fingerprint)
    || typeof value.title !== 'string' || value.title.length > 2000
    || typeof value.nextStep !== 'string' || value.nextStep.length > 12000
    || !['project', 'task', 'suggestion'].includes(value.nextStepSource)
    || !['quiet', 'due', 'current', 'project_note'].includes(value.mode)
    || !Array.isArray(value.reasons) || value.reasons.length > 12 || value.reasons.some(reason => typeof reason !== 'string' || reason.length > 2000)
    || !date(value.attentionAt) || !['saved_change', 'discussion', 'memory_edit', 'saved_record'].includes(value.attentionKind)
    || !count(value.quietDays) || !count(value.openTaskCount) || !optionalDate(value.returnAt)
    || !(value.dueDate === null || typeof value.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.dueDate))
    || !validControl(value.control, value.key)) return false;
  if (kind === 'project') return value.projectId === value.target.id && !value.macReference && value.mode !== 'project_note';
  const reference = value.macReference;
  return value.projectId === null && value.mode === 'project_note' && uuid(value.target.installationId) && !!reference
    && reference.sourceOrigin === sourceOrigin && reference.installationId === value.target.installationId
    && reference.id === value.target.id && count(reference.revision) && reference.revision > 0;
}
function readView(value: RevisitView, sourceOrigin: string, filter: RevisitFilter, projectOffset: number, noteOffset: number) {
  if (!value || typeof value.available !== 'boolean' || value.available && value.sourceOrigin !== sourceOrigin
    || !date(value.generatedAt) || value.filter !== filter || value.projectOffset !== projectOffset || value.noteOffset !== noteOffset
    || !count(value.totalProjects) || !count(value.totalProjectNotes) || !count(value.eligibleProjects) || !count(value.quietProjects)
    || typeof value.moreProjects !== 'boolean' || typeof value.moreProjectNotes !== 'boolean'
    || !value.counts || filters.some(item => !count(value.counts[item]))
    || !Array.isArray(value.projects) || value.projects.length > 3 || value.projects.some(card => !validCard(card, sourceOrigin, 'project'))
    || !Array.isArray(value.projectNotes) || value.projectNotes.length > 2 || value.projectNotes.some(card => !validCard(card, sourceOrigin, 'mac_project_note'))
    || !value.sourceFreshness || !optionalDate(value.sourceFreshness.fetchedAt) || typeof value.sourceFreshness.stale !== 'boolean' || typeof value.sourceFreshness.error !== 'boolean'
    || typeof value.macNotesAvailable !== 'boolean' || !optionalDate(value.macLastSuccessAt)
    || !(value.macInstallationId === null || uuid(value.macInstallationId))
    || value.projectNotes.some(card => card.target.installationId !== value.macInstallationId)) {
    throw new RequestError('Project suggestions could not be read.', 0);
  }
  return value;
}
function dateLabel(value: string | null, timezone: string) {
  if (!value || !date(value)) return 'Not yet confirmed';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value)); }
  catch { return new Date(value).toLocaleString(); }
}
const attentionLabels = { saved_change: 'Last saved change', discussion: 'Last discussion', memory_edit: 'Last memory edit', saved_record: 'Record saved' };

export default function AshRevisit(props: Props) { return <SourceRevisit key={props.sourceOrigin} {...props} />; }

function SourceRevisit({ sourceOrigin, timezone, onOpenProject, onAskReference }: Props) {
  const componentId = useId();
  const [view, setView] = useState<RevisitView | null>(null);
  const [filter, setFilter] = useState<RevisitFilter>('suggested');
  const [projectOffset, setProjectOffset] = useState(0);
  const [noteOffset, setNoteOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing>(() => editingBySource.get(sourceOrigin) ?? emptyEditing());
  const editingRef = useRef(editing), viewRef = useRef(view);
  const generation = useRef(0), sequence = useRef(0), busyRef = useRef(false);
  const readController = useRef<AbortController | null>(null), mutationController = useRef<AbortController | null>(null);

  const changeEditing = useCallback((patch: Partial<Editing>) => {
    const next = { ...editingRef.current, ...patch };
    editingRef.current = next; editingBySource.set(sourceOrigin, next); setEditing(next);
  }, [sourceOrigin]);
  useEffect(() => {
    ++generation.current;
    return () => { ++generation.current; ++sequence.current; readController.current?.abort(); mutationController.current?.abort(); };
  }, []);

  const load = useCallback(async () => {
    if (readController.current || busyRef.current || document.visibilityState === 'hidden') return;
    const controller = new AbortController(); readController.current = controller;
    const currentGeneration = generation.current, currentSequence = ++sequence.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({ sourceOrigin, filter, projectOffset: String(projectOffset), noteOffset: String(noteOffset) });
      const next = readView(await request<RevisitView>(`/api/daybook/revisit?${params}`, { signal: controller.signal }), sourceOrigin, filter, projectOffset, noteOffset);
      if (controller.signal.aborted || generation.current !== currentGeneration || sequence.current !== currentSequence) return;
      viewRef.current = next; setView(next); setReadError('');
      if (projectOffset > 0 && !next.projects.length) setProjectOffset(Math.max(0, projectOffset - 3));
      if (noteOffset > 0 && !next.projectNotes.length) setNoteOffset(Math.max(0, noteOffset - 2));
    } catch (failure) {
      if (controller.signal.aborted || generation.current !== currentGeneration || sequence.current !== currentSequence) return;
      setReadError(failure instanceof RequestError && failure.status === 401 ? 'Sign in again to check suggestions. Your unconfirmed choice is kept here.'
        : 'Suggestions could not be checked just now. Your saved choices are kept.');
    } finally {
      if (generation.current === currentGeneration && sequence.current === currentSequence) { readController.current = null; setLoading(false); }
    }
  }, [sourceOrigin, filter, projectOffset, noteOffset]);
  useEffect(() => {
    const resumed = () => {
      if (document.visibilityState === 'hidden') { ++sequence.current; readController.current?.abort(); readController.current = null; setLoading(false); }
      else void load();
    };
    void load();
    const timer = setInterval(() => { void load(); }, 30_000);
    window.addEventListener('focus', resumed); window.addEventListener('online', resumed);
    window.addEventListener('ash-memory-updated', resumed); document.addEventListener('visibilitychange', resumed);
    return () => {
      ++sequence.current; readController.current?.abort(); readController.current = null; clearInterval(timer);
      window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed);
      window.removeEventListener('ash-memory-updated', resumed); document.removeEventListener('visibilitychange', resumed);
    };
  }, [load]);

  const correctConnection = (operation: Operation) => !!viewRef.current?.available && viewRef.current.sourceOrigin === sourceOrigin
    && (operation.target.kind === 'project' || operation.target.installationId === viewRef.current.macInstallationId);
  async function mutate(operation: Operation) {
    if (busyRef.current) return;
    if (!correctConnection(operation)) { changeEditing({ error: 'The connection changed. Your original choice is kept until that connection is available.' }); return; }
    busyRef.current = true; setBusy(true); changeEditing({ pending: operation, error: '', notice: '' });
    ++sequence.current; readController.current?.abort(); readController.current = null; setLoading(false);
    const controller = new AbortController(); mutationController.current = controller;
    const currentGeneration = generation.current;
    const active = () => !controller.signal.aborted && generation.current === currentGeneration;
    try {
      const result = await request<RevisitReceipt>('/api/daybook/revisit', { method: 'PATCH', body: operation.body, signal: controller.signal });
      if (!result || result.key !== operation.key || result.action !== operation.action || !validControl(result.control, operation.key)
        || typeof result.replayed !== 'boolean') throw new RequestError('This choice could not be confirmed.', 0);
      if (!active()) return;
      const nextCadences = { ...editingRef.current.cadences }; if (operation.action === 'cadence') delete nextCadences[operation.key];
      const notices: Record<RevisitAction, string> = {
        review: 'Reviewed today. This will stay quiet for its review interval.', snooze: 'Snoozed for seven days.',
        dismiss: 'Suggestions stopped for this item. You can bring it back under Stopped.',
        restore: 'This item can be suggested again when it is due for a review.', cadence: 'Review interval saved.',
      };
      changeEditing({ pending: null, error: '', cadences: nextCadences, notice: result.replayed ? 'Your earlier choice was confirmed. The list will show its current state.' : notices[operation.action] });
    } catch (failure) {
      if (!active()) return;
      const status = failure instanceof RequestError ? failure.status : 0;
      const uncertain = status === 0 || status >= 500 || status === 401;
      changeEditing({ pending: uncertain ? operation : null, error: status === 401 ? 'Sign in again, then retry this same choice.'
        : uncertain ? 'This choice could not be confirmed. Retry the same request to check it safely.'
          : status === 409 ? 'This project or its review setting changed. Check the current suggestion before choosing again.'
            : 'This item is no longer available for that choice. Check the suggestions again.' });
    } finally {
      if (active()) { busyRef.current = false; setBusy(false); mutationController.current = null; void load(); }
    }
  }
  function choose(card: RevisitCard, action: RevisitAction, thresholdDays?: RevisitCadence) {
    if (busyRef.current || editingRef.current.pending || loading || readError) return;
    const cadence = editingRef.current.cadences[card.key];
    if (action === 'cadence' && cadence && (cadence.revision !== card.control.revision || cadence.fingerprint !== card.fingerprint)) {
      changeEditing({ error: 'This item changed while you chose an interval. Use its current interval, then choose again.' }); return;
    }
    const body: RevisitChange = { sourceOrigin, target: card.target, expectedFingerprint: card.fingerprint,
      expectedRevision: card.control.revision, requestId: crypto.randomUUID(), action,
      ...(action === 'cadence' ? { thresholdDays } : {}) };
    void mutate({ body: JSON.stringify(body), key: card.key, target: card.target, action });
  }
  function changeCadence(card: RevisitCard, value: RevisitCadence) {
    changeEditing({ cadences: { ...editingRef.current.cadences, [card.key]: { value, revision: card.control.revision, fingerprint: card.fingerprint } } });
  }
  function resetCadence(key: string) { const next = { ...editingRef.current.cadences }; delete next[key]; changeEditing({ cadences: next, error: '' }); }
  const currentView = view?.filter === filter && view.projectOffset === projectOffset && view.noteOffset === noteOffset ? view : null;
  const locked = busy || !!editing.pending || loading || !!readError;
  const copyAge = Date.now() - Date.parse(currentView?.macLastSuccessAt || '');
  const canAsk = currentView?.macNotesAvailable && Number.isFinite(copyAge) && copyAge >= 0 && copyAge <= 24 * 60 * 60_000;

  function cardView(card: RevisitCard, index: number) {
    const isNote = card.target.kind === 'mac_project_note';
    const cadenceDraft = editing.cadences[card.key];
    const cadence = cadenceDraft?.value ?? card.control.thresholdDays;
    const cadenceStale = !!cadenceDraft && (cadenceDraft.revision !== card.control.revision || cadenceDraft.fingerprint !== card.fingerprint);
    return <article className={`ash-revisit-card ${!isNote && filter === 'suggested' && index === 0 && projectOffset === 0 ? 'ash-revisit-first' : ''}`} key={card.key} aria-label={`${isNote ? 'Project note' : 'Project to revisit'}: ${card.title}`}>
      <div className="ash-revisit-card-top"><div>{!isNote && filter === 'suggested' && index === 0 && projectOffset === 0 && <span className="ash-revisit-pick">A place to start</span>}<h4>{card.title}</h4></div>
        {!isNote && <button className="button secondary small" disabled={locked} onClick={() => onOpenProject(card.projectId!)}>Open project<ArrowRight size={14} /></button>}
        {isNote && <button className="button secondary small" disabled={locked || !canAsk} onClick={() => { const reference = card.macReference!; onAskReference({ id: crypto.randomUUID(), sourceOrigin: reference.sourceOrigin, installationId: reference.installationId, recordId: reference.id, revision: reference.revision, title: card.title }); }}><MessageCircle size={14} />Ask ASHY about this</button>}
      </div>
      <ul className="ash-revisit-reasons">{card.reasons.map((reason, reasonIndex) => <li key={reasonIndex}>{reason}</li>)}</ul>
      <p className="ash-revisit-attention">{attentionLabels[card.attentionKind]}: <time dateTime={card.attentionAt}>{dateLabel(card.attentionAt, timezone)}</time>{card.quietDays > 0 ? ` · ${card.quietDays} ${card.quietDays === 1 ? 'day' : 'days'} ago` : ' · Less than a day ago'}</p>
      <div className="ash-revisit-next"><span>{card.nextStepSource === 'project' ? 'Saved next step' : card.nextStepSource === 'task' ? 'Saved task to start with' : 'Suggested first step'}</span><p>{card.nextStep}</p></div>
      {filter === 'later' && card.returnAt && <p className="ash-revisit-return">Review again after {dateLabel(card.returnAt, timezone)}</p>}
      <div className="ash-revisit-actions">{filter === 'suggested' ? <>
        <button className="inline-link" disabled={locked} onClick={() => choose(card, 'review')}><Check size={14} />Reviewed today</button>
        <button className="inline-link" disabled={locked} onClick={() => choose(card, 'snooze')}><Clock3 size={14} />Snooze 7 days</button>
        <button className="inline-link" disabled={locked} onClick={() => choose(card, 'dismiss')}><X size={14} />Stop suggesting</button>
      </> : <button className="inline-link" disabled={locked} onClick={() => choose(card, 'restore')}>Bring back to suggestions</button>}</div>
      <details className="ash-revisit-settings"><summary>Review settings · every {card.control.thresholdDays} days</summary>
        <div className="ash-revisit-cadence"><label>Review interval<select aria-label={`Review interval for ${card.title}`} value={cadence} disabled={busy || !!editing.pending} onChange={event => changeCadence(card, Number(event.target.value) as RevisitCadence)}>{cadences.map(days => <option key={days} value={days}>Every {days} days</option>)}</select></label><button className="button secondary small" disabled={locked || cadence === card.control.thresholdDays || cadenceStale} onClick={() => choose(card, 'cadence', cadence)}>Save interval</button></div>
        {cadenceStale && <p className="ash-revisit-setting-conflict">This item changed while you chose an interval. <button className="inline-link" disabled={busy} onClick={() => resetCadence(card.key)}>Use current interval</button></p>}
        <p>A review sets the next check from today. Stopping suggestions lasts until you bring this item back.</p>
      </details>
    </article>;
  }
  function pagination(kind: 'projects' | 'notes', total: number, length: number, more: boolean) {
    const offset = kind === 'projects' ? projectOffset : noteOffset, size = kind === 'projects' ? 3 : 2;
    const update = kind === 'projects' ? setProjectOffset : setNoteOffset;
    return offset > 0 || more ? <div className="ash-revisit-pagination" aria-label={kind === 'projects' ? 'Saved project pages' : 'Mac project note pages'}><button className="inline-link" disabled={locked || offset === 0} onClick={() => update(Math.max(0, offset - size))}>Previous</button><span>{total ? `${offset + 1}–${Math.min(offset + length, total)} of ${total}` : 'No suggestions'}</span><button className="inline-link" disabled={locked || !more} onClick={() => update(offset + size)}>Next</button></div> : null;
  }

  return <section className="panel ash-revisit" aria-labelledby={`${componentId}-heading`}>
    <div className="ash-revisit-heading"><Compass size={22} /><div><h2 id={`${componentId}-heading`}>What to pick back up</h2><p>A few places to restart, with a reason for each suggestion.</p></div><button className="inline-link" aria-label="Check project suggestions" disabled={loading || busy} onClick={() => void load()}><RefreshCw size={16} className={loading ? 'spin' : undefined} /></button></div>
    <div className="ash-revisit-filters" aria-label="Project suggestion views">{filters.map(item => <button key={item} type="button" aria-pressed={filter === item} disabled={busy} onClick={() => { setFilter(item); setProjectOffset(0); setNoteOffset(0); }}>{filterNames[item]}{view && <span>{view.counts[item]}</span>}</button>)}</div>
    {readError && <p className="ash-revisit-error" role="alert">{readError}</p>}
    {editing.error && <p className="ash-revisit-error" role="alert">{editing.error}</p>}
    {editing.pending && <div className="ash-revisit-pending"><p>A choice is waiting for confirmation. It will only be retried when you choose.</p><button className="inline-link" disabled={busy || !correctConnection(editing.pending)} onClick={() => void mutate(editing.pending!)}>Retry the same choice</button></div>}
    {editing.notice && <p className="ash-revisit-notice" role="status">{editing.notice}</p>}
    {!view && loading && <p className="ash-revisit-empty" role="status">Checking saved project activity…</p>}
    {currentView && !currentView.available && <p className="ash-revisit-empty">Connect a saved Daybook view to see project suggestions here.</p>}
    {currentView?.available && <>
      {(currentView.sourceFreshness.stale || currentView.sourceFreshness.error) && <p className="ash-revisit-freshness">These suggestions use the saved copy from {dateLabel(currentView.sourceFreshness.fetchedAt, timezone)}. Some details may have changed.</p>}
      <section className="ash-revisit-projects" aria-label="Saved projects"><h3>Saved projects</h3>
        {filter === 'suggested' && currentView.projects.length > 0 && currentView.projects.every(card => card.mode === 'current') && <p className="ash-revisit-summary">No quiet projects are due for a suggestion right now. Here is a current project you could continue.</p>}
        {currentView.projects.map(cardView)}
        {!currentView.projects.length && <p className="ash-revisit-empty">{filter === 'suggested' ? currentView.eligibleProjects > 0 ? 'No saved projects need another review right now. Your chosen dates and stopped suggestions are respected.' : 'No active, undeferred projects are available in the saved Daybook view.' : filter === 'later' ? 'No saved projects are waiting for a later review.' : 'No saved project suggestions have been stopped.'}</p>}
        {pagination('projects', currentView.totalProjects, currentView.projects.length, currentView.moreProjects)}
      </section>
      {(currentView.projectNotes.length > 0 || currentView.totalProjectNotes > 0) && <section className="ash-revisit-notes" aria-label="Project notes from the Mac"><h3>Project notes from the Mac</h3><p className="ash-revisit-summary">These are saved references to revisit. A note may describe work that is already finished or a project listed above.</p>{currentView.projectNotes.map(cardView)}{pagination('notes', currentView.totalProjectNotes, currentView.projectNotes.length, currentView.moreProjectNotes)}</section>}
      {!currentView.macNotesAvailable && currentView.macLastSuccessAt && <p className="ash-revisit-freshness">Mac project notes will return when their memory connection has a current copy. Last confirmed: {dateLabel(currentView.macLastSuccessAt, timezone)}.</p>}
      <p className="ash-revisit-help">Based on recorded changes, discussions and saved memories. Sync checks and new email imports do not count as work. Opening a suggestion changes nothing.</p>
    </>}
  </section>;
}
