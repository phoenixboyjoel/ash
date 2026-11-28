'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, Clock3, Inbox, MessageCircle, RefreshCw } from 'lucide-react';
import type { AshCatchUpAction, AshCatchUpCategory, AshCatchUpChangeResult, AshCatchUpEntry, AshCatchUpFilter, AshCatchUpView } from '@/lib/ash-catchup-types';
import { request, RequestError } from '@/lib/daybook-request';
import { ashCatchUpPreview } from './ash-catchup-preview';
import './ash-catchup.css';

export interface AshCatchUpDraftRequest {
  id: string; sourceOrigin: string; installationId: string; recordId: string; revision: number; title: string;
}
interface Props { sourceOrigin: string; timezone: string; onAsk: (request: AshCatchUpDraftRequest) => void }
interface View extends AshCatchUpView {
  available: boolean; sourceOrigin: string | null; installationId: string | null;
  status: { enabled: boolean; state: 'disabled' | 'waiting' | 'syncing' | 'current' | 'stale' | 'error'; lastSuccessAt: string | null };
}
interface Mutation { body: string; id: string; installationId: string; action: AshCatchUpAction }
interface Editing { pending: Mutation | null; error: string; notice: string }
// Keep an uncertain operation intact across tab or source changes. Reads never retry it.
const editingBySource = new Map<string, Editing>();
const emptyEditing = (): Editing => ({ pending: null, error: '', notice: '' });
const categories: AshCatchUpCategory[] = ['reports', 'attention', 'memories'];
const categoryNames: Record<AshCatchUpCategory, string> = { reports: 'Background results', attention: 'Needs a look', memories: 'Saved memories' };
const filterNames: Record<AshCatchUpFilter, string> = { pending: 'To review', reviewed: 'Reviewed', snoozed: 'Snoozed' };
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const validDate = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));

function validView(value: View, sourceOrigin: string, filter: AshCatchUpFilter, category: 'all' | AshCatchUpCategory) {
  if (!value || typeof value.available !== 'boolean' || value.filter !== filter || value.category !== category
    || value.available && (value.sourceOrigin !== sourceOrigin || typeof value.installationId !== 'string')
    || !value.counts || !['pending', 'reviewed', 'snoozed'].every(key => count(value.counts[key as keyof typeof value.counts]))
    || !value.status || !['disabled', 'waiting', 'syncing', 'current', 'stale', 'error'].includes(value.status.state)
    || !(value.status.lastSuccessAt === null || validDate(value.status.lastSuccessAt))
    || !Array.isArray(value.groups) || value.groups.length > 3 || value.groups.some(group => !group || !categories.includes(group.category)
      || !count(group.total) || !count(group.offset) || typeof group.more !== 'boolean'
      || !(group.nextOffset === null || count(group.nextOffset) && group.nextOffset > group.offset)
      || !Array.isArray(group.records) || group.records.length > 6 || group.records.some(record => !record
        || typeof record.id !== 'string' || typeof record.title !== 'string' || typeof record.text !== 'string'
        || record.text.length > 1200 || record.category !== group.category || !count(record.revision) || !count(record.reviewRevision)
        || typeof record.sourceLabel !== 'string' || record.evidence !== 'reported_only'
        || !['memory_file', 'background_run'].includes(record.kind)
        || !['saved', 'succeeded', 'failed', 'cancelled', 'timed_out', 'skipped'].includes(record.outcome)
        || typeof record.sourceAvailable !== 'boolean' || typeof record.forgotten !== 'boolean'
        || ![record.occurredAt, record.updatedAt].every(validDate)
        || !(record.snoozedUntil === null || validDate(record.snoozedUntil))))) {
    throw new RequestError('Saved updates could not be read.', 0);
  }
  return value;
}

function dateLabel(value: string | null, timezone: string) {
  if (!value || !validDate(value)) return 'Not yet confirmed';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value)); }
  catch { return new Date(value).toLocaleString(); }
}
function outcomeLabel(record: AshCatchUpEntry) {
  if (record.kind === 'memory_file') return 'Saved on the Mac';
  return ({ saved: 'Report saved', succeeded: 'Run reported success', failed: 'Run failed', cancelled: 'Run cancelled', timed_out: 'Run timed out', skipped: 'Run skipped' })[record.outcome];
}

export default function AshCatchUp(props: Props) { return <SourceCatchUp key={props.sourceOrigin} {...props} />; }

function SourceCatchUp({ sourceOrigin, timezone, onAsk }: Props) {
  const componentId = useId();
  const [view, setView] = useState<View | null>(null);
  const [filter, setFilter] = useState<AshCatchUpFilter>('pending');
  const [category, setCategory] = useState<'all' | AshCatchUpCategory>('all');
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing>(() => editingBySource.get(sourceOrigin) ?? emptyEditing());
  const editingRef = useRef(editing);
  const generation = useRef(0);
  const sequence = useRef(0);
  const readController = useRef<AbortController | null>(null);
  const mutationController = useRef<AbortController | null>(null);
  const busyRef = useRef(false);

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
      const params = new URLSearchParams({ sourceOrigin, filter, category, offset: String(offset) });
      const next = validView(await request<View>(`/api/daybook/memory/catch-up?${params}`, { signal: controller.signal }), sourceOrigin, filter, category);
      if (controller.signal.aborted || generation.current !== currentGeneration || sequence.current !== currentSequence) return;
      setView(next); setReadError('');
      if (category !== 'all' && offset > 0 && next.groups[0]?.records.length === 0) setOffset(Math.max(0, offset - 6));
    } catch (failure) {
      if (controller.signal.aborted || generation.current !== currentGeneration || sequence.current !== currentSequence) return;
      setReadError(failure instanceof RequestError && failure.status === 401 ? 'Sign in again to check saved updates. Any unconfirmed review is kept here.'
        : 'The latest saved updates could not be checked. Any unconfirmed review is kept here.');
    } finally {
      if (generation.current === currentGeneration && sequence.current === currentSequence) { readController.current = null; setLoading(false); }
    }
  }, [sourceOrigin, filter, category, offset]);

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
      ++sequence.current; readController.current?.abort(); readController.current = null;
      clearInterval(timer); window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed);
      window.removeEventListener('ash-memory-updated', resumed); document.removeEventListener('visibilitychange', resumed);
    };
  }, [load]);

  async function mutate(operation: Mutation) {
    if (busyRef.current) return;
    if (!view?.available || view.installationId !== operation.installationId) {
      changeEditing({ error: 'The Mac connection changed. The original review request is kept here until its connection is available.' }); return;
    }
    busyRef.current = true; setBusy(true); changeEditing({ pending: operation, error: '', notice: '' });
    ++sequence.current; readController.current?.abort(); readController.current = null; setLoading(false);
    const controller = new AbortController(); mutationController.current = controller;
    const currentGeneration = generation.current;
    const active = () => !controller.signal.aborted && generation.current === currentGeneration;
    try {
      const result = await request<AshCatchUpChangeResult>('/api/daybook/memory/catch-up', { method: 'PATCH', body: operation.body, signal: controller.signal });
      if (!result || result.id !== operation.id || result.action !== operation.action || !count(result.reviewRevision)) throw new RequestError('Review could not be confirmed.', 0);
      if (!active()) return;
      changeEditing({ pending: null, error: '', notice: operation.action === 'review' ? 'Marked reviewed. Ash can still remember this; the report’s claims are not independently verified.'
        : operation.action === 'snooze' ? 'Snoozed for a day. A changed source will return sooner.' : 'Returned to your review list.' });
    } catch (failure) {
      if (!active()) return;
      const status = failure instanceof RequestError ? failure.status : 0;
      const uncertain = status === 0 || status >= 500 || status === 401;
      changeEditing({ pending: uncertain ? operation : null, error: status === 401 ? 'Sign in again, then retry this same review.'
        : uncertain ? 'This review could not be confirmed. Retry the same request to check it safely.'
          : status === 409 ? 'This update changed elsewhere. Check its current version before reviewing it again.'
            : 'This update is no longer available for that change. Check the list again.' });
    } finally {
      if (active()) { busyRef.current = false; setBusy(false); mutationController.current = null; void load(); }
    }
  }

  function review(record: AshCatchUpEntry, action: AshCatchUpAction) {
    if (!view?.available || !view.installationId || editingRef.current.pending || busyRef.current) return;
    const body = JSON.stringify({ sourceOrigin, installationId: view.installationId, id: record.id, expectedRevision: record.revision,
      expectedReviewRevision: record.reviewRevision, requestId: crypto.randomUUID(), action });
    void mutate({ body, id: record.id, installationId: view.installationId, action });
  }

  const currentView = view?.filter === filter && view.category === category ? view : null;
  const locked = busy || !!editing.pending || loading || !!readError;
  const canAsk = currentView?.available && currentView.status.lastSuccessAt
    && Date.now() - Date.parse(currentView.status.lastSuccessAt) <= 24 * 60 * 60 * 1000;
  return <section className="panel ash-catchup" aria-labelledby={`${componentId}-heading`}>
    <div className="ash-catchup-heading"><Inbox size={21} /><div><h2 id={`${componentId}-heading`}>Catch up with Ash</h2><p>Saved updates to review, whenever you’re ready.</p></div><button className="inline-link" onClick={() => void load()} disabled={loading || busy} aria-label="Check saved updates"><RefreshCw size={16} className={loading ? 'spin' : undefined} /></button></div>
    <div className="ash-catchup-toolbar">
      <div className="ash-catchup-filters" aria-label="Review status">{(['pending', 'reviewed', 'snoozed'] as const).map(item => <button type="button" key={item} aria-pressed={filter === item} disabled={busy} onClick={() => { setFilter(item); setOffset(0); }}>{filterNames[item]}{view && <span>{view.counts[item]}</span>}</button>)}</div>
      <label className="ash-catchup-category"><span className="daybook-sr-only">Update type</span><select value={category} disabled={busy} onChange={event => { setCategory(event.target.value as typeof category); setOffset(0); }}><option value="all">All updates</option>{categories.map(item => <option key={item} value={item}>{categoryNames[item]}</option>)}</select></label>
    </div>
    {readError && <p className="ash-catchup-error" role="alert">{readError}</p>}
    {editing.error && <p className="ash-catchup-error" role="alert">{editing.error}</p>}
    {editing.pending && <div className="ash-catchup-pending"><p>A review request is waiting for confirmation. Opening this panel does not send it again.</p><button type="button" className="inline-link" disabled={busy || !view?.available || view.installationId !== editing.pending.installationId} onClick={() => void mutate(editing.pending!)}>Retry the same review</button></div>}
    {editing.notice && <p className="ash-catchup-notice" role="status">{editing.notice}</p>}
    {!view && loading && <p className="ash-catchup-empty" role="status">Checking saved updates…</p>}
    {currentView && !currentView.available && <p className="ash-catchup-empty">The shared Mac memory connection is not available here yet.</p>}
    {currentView?.available && <>
      {currentView.status.state !== 'current' && <p className="ash-catchup-freshness">Showing the saved copy. Last confirmed sync: {dateLabel(currentView.status.lastSuccessAt, timezone)}.</p>}
      <div className={`ash-catchup-groups ${category === 'all' ? '' : 'ash-catchup-selected'}`}>{currentView.groups.map(group => <section className="ash-catchup-group" key={group.category} aria-label={categoryNames[group.category]}>
        <div className="ash-catchup-group-heading"><h3>{categoryNames[group.category]} <span>{group.total}</span></h3>{category === 'all' && group.total > 1 && <button type="button" className="inline-link" onClick={() => { setCategory(group.category); setOffset(0); }}>View all</button>}</div>
        {group.records.length === 0 && <p className="ash-catchup-empty">No {filterNames[filter].toLowerCase()} updates here.</p>}
        {(category === 'all' ? group.records.slice(0, 1) : group.records).map(record => <article className="ash-catchup-card" key={`${record.id}:${record.revision}`}>
          <div className="ash-catchup-card-meta"><p className={`ash-catchup-outcome ash-catchup-${record.category}`}>{outcomeLabel(record)}</p><p className="ash-catchup-date">Source: <time dateTime={record.updatedAt}>{dateLabel(record.updatedAt, timezone)}</time>{record.shortened && ' · Shortened'}</p></div>
          <h4>{record.title}</h4>
          <p className="ash-catchup-preview">{ashCatchUpPreview(record)}</p>
          <details className="ash-catchup-read"><summary>Read saved update</summary><p>{record.text}</p></details>
          {filter === 'snoozed' && record.snoozedUntil && <p className="ash-catchup-provenance">Returns {dateLabel(record.snoozedUntil, timezone)}</p>}
          <div className="ash-catchup-actions">
            <button type="button" className="inline-link" disabled={locked || !canAsk || !record.sourceAvailable || record.forgotten} onClick={() => { if (currentView.installationId) onAsk({ id: crypto.randomUUID(), sourceOrigin, installationId: currentView.installationId, recordId: record.id, revision: record.revision, title: record.title }); }}><MessageCircle size={14} />Ask ASHY</button>
            {filter === 'pending' ? <><button type="button" className="inline-link" disabled={locked} onClick={() => review(record, 'review')}><Check size={14} />Reviewed</button><button type="button" className="inline-link" disabled={locked} onClick={() => review(record, 'snooze')}><Clock3 size={14} />Snooze for a day</button></> : <button type="button" className="inline-link" disabled={locked} onClick={() => review(record, 'restore')}>Bring back to review</button>}
          </div>
        </article>)}
        {category !== 'all' && (offset > 0 || group.more) && <div className="ash-catchup-pagination"><button type="button" className="inline-link" disabled={offset === 0 || busy || loading} onClick={() => setOffset(Math.max(0, offset - 6))}>Previous</button><span>{group.total ? `${offset + 1}–${Math.min(offset + group.records.length, group.total)} of ${group.total}` : 'No updates'}</span><button type="button" className="inline-link" disabled={!group.more || group.nextOffset === null || busy || loading} onClick={() => setOffset(group.nextOffset!)}>Next</button></div>}
      </section>)}</div>
      <p className="ash-catchup-help">These saved Mac references are not independently verified. Reviewed keeps Ash’s memory. Ask ASHY adds a reference to your draft; you choose when to send.</p>
    </>}
  </section>;
}
