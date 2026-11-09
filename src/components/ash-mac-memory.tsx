'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Laptop, Pencil, Search } from 'lucide-react';
import type { AshMacMemoryControlResult, AshMacMemoryCorrectionResult, AshMacMemoryRecord, AshMacMemoryView } from '@/lib/ash-mac-memory-types';
import { request, RequestError } from '@/lib/daybook-request';
import './ash-mac-memory.css';

interface Props { sourceOrigin: string; timezone: string }
interface ReturnStatus {
  enabled: boolean;
  state: 'disabled' | 'waiting' | 'syncing' | 'current' | 'stale' | 'error';
  lastAttemptAt: string | null; lastSuccessAt: string | null; nextAttemptAt: string | null;
}
interface View extends AshMacMemoryView {
  available: boolean; sourceOrigin: string | null; installationId: string | null; status: ReturnStatus;
}
interface Draft {
  id: string; installationId: string; title: string; text: string; expectedRevision: number; expectedControlRevision: number;
}
interface Mutation {
  method: 'POST' | 'PATCH'; body: string; id: string; installationId: string; forgotten?: boolean;
}
interface Editing {
  draft: Draft | null; pending: Mutation | null; conflicted: boolean; error: string; notice: string;
}

// Browser-session only: collapsing the panel or switching sources must not discard an
// unsent draft or the exact request needed to resolve an uncertain save.
const editingBySource = new Map<string, Editing>();
const emptyEditing = (): Editing => ({ draft: null, pending: null, conflicted: false, error: '', notice: '' });
const states = new Set(['disabled', 'waiting', 'syncing', 'current', 'stale', 'error']);
const outcomes = new Set(['saved', 'succeeded', 'failed', 'cancelled', 'timed_out', 'skipped']);
const validDate = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

function validView(value: View, sourceOrigin: string): View {
  const status = value?.status;
  if (!value || typeof value.available !== 'boolean' || (value.available && (value.sourceOrigin !== sourceOrigin || typeof value.installationId !== 'string'))
    || !Array.isArray(value.records) || value.records.length > 50 || typeof value.more !== 'boolean'
    || !count(value.offset) || !(value.nextOffset === null || (count(value.nextOffset) && value.nextOffset > value.offset))
    || !status || typeof status.enabled !== 'boolean' || !states.has(status.state)
    || [status.lastAttemptAt, status.lastSuccessAt, status.nextAttemptAt].some(date => date !== null && !validDate(date))
    || !value.stats || !['total', 'available', 'unavailable', 'forgotten', 'memoryFiles', 'backgroundRuns'].every(key => count(value.stats[key as keyof typeof value.stats]))
    || value.records.some(record => !record || typeof record.id !== 'string' || !['memory_file', 'background_run'].includes(record.kind)
      || typeof record.title !== 'string' || typeof record.text !== 'string' || record.text.length > 1200
      || typeof record.sourceLabel !== 'string' || !outcomes.has(record.outcome) || record.evidence !== 'reported_only'
      || !count(record.revision) || !count(record.controlRevision) || typeof record.shortened !== 'boolean'
      || typeof record.sourceAvailable !== 'boolean' || typeof record.forgotten !== 'boolean'
      || !(record.correctionId === null || typeof record.correctionId === 'string')
      || ![record.occurredAt, record.updatedAt, record.importedAt].every(validDate))) {
    throw new RequestError('Mac references could not be read.', 0);
  }
  return value;
}

function dateLabel(value: string | null | undefined, timezone: string) {
  if (!value || !validDate(value)) return 'Not yet confirmed';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
  } catch { return new Date(value).toLocaleString(); }
}

function outcomeLabel(record: AshMacMemoryRecord) {
  if (record.kind === 'memory_file') return 'Mac saved reference';
  return ({ saved: 'Background report saved', succeeded: 'Background run reported success', failed: 'Background run failed',
    cancelled: 'Background run cancelled', timed_out: 'Background run timed out', skipped: 'Background run skipped' })[record.outcome];
}

export default function AshMacMemory(props: Props) {
  return <SourceMemory key={props.sourceOrigin} {...props} />;
}

function SourceMemory({ sourceOrigin, timezone }: Props) {
  const componentId = useId();
  const [view, setView] = useState<View | null>(null);
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [includeForgotten, setIncludeForgotten] = useState(false);
  const [includeUnavailable, setIncludeUnavailable] = useState(false);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing>(() => editingBySource.get(sourceOrigin) ?? emptyEditing());
  const editingRef = useRef(editing);
  const generation = useRef(0);
  const readSequence = useRef(0);
  const readController = useRef<AbortController | null>(null);
  const mutationController = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const editor = useRef<HTMLTextAreaElement | null>(null);

  const changeEditing = useCallback((patch: Partial<Editing>) => {
    const next = { ...editingRef.current, ...patch };
    editingRef.current = next;
    editingBySource.set(sourceOrigin, next);
    setEditing(next);
  }, [sourceOrigin]);

  useEffect(() => {
    ++generation.current;
    return () => {
      ++generation.current; ++readSequence.current;
      readController.current?.abort(); mutationController.current?.abort();
    };
  }, []);

  const load = useCallback(async () => {
    if (readController.current || busyRef.current || document.visibilityState === 'hidden') return;
    const controller = new AbortController(); readController.current = controller;
    const currentGeneration = generation.current, sequence = ++readSequence.current;
    setLoading(true);
    const params = new URLSearchParams({ sourceOrigin, query, includeForgotten: includeForgotten ? '1' : '0',
      includeUnavailable: includeUnavailable ? '1' : '0', offset: String(offset) });
    try {
      const next = validView(await request<View>(`/api/daybook/memory/mac?${params}`, { signal: controller.signal }), sourceOrigin);
      if (controller.signal.aborted || generation.current !== currentGeneration || sequence !== readSequence.current) return;
      setView(next); setReadError('');
    } catch (failure) {
      if (controller.signal.aborted || generation.current !== currentGeneration || sequence !== readSequence.current) return;
      setReadError(failure instanceof RequestError && failure.status === 401
        ? 'Sign in again to see memories from the Mac. Your unsaved correction is kept here.'
        : 'The latest Mac references could not be checked. Ash will try again automatically; your correction is kept here.');
    } finally {
      if (generation.current === currentGeneration && sequence === readSequence.current) {
        readController.current = null; setLoading(false);
      }
    }
  }, [sourceOrigin, query, includeForgotten, includeUnavailable, offset]);

  useEffect(() => {
    const resumed = () => {
      if (document.visibilityState === 'hidden') {
        ++readSequence.current; readController.current?.abort(); readController.current = null; setLoading(false);
      } else void load();
    };
    void load();
    const timer = setInterval(() => { void load(); }, 30_000);
    window.addEventListener('focus', resumed); window.addEventListener('online', resumed);
    document.addEventListener('visibilitychange', resumed);
    return () => {
      ++readSequence.current; readController.current?.abort(); readController.current = null;
      clearInterval(timer); window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed);
      document.removeEventListener('visibilitychange', resumed);
    };
  }, [load]);

  useEffect(() => { if (editing.draft) editor.current?.focus(); }, [editing.draft?.id]);

  async function mutate(operation: Mutation, retry = false) {
    if (busyRef.current) return;
    if (!view?.available || view.installationId !== operation.installationId) {
      changeEditing({ error: 'Wait for the original Mac connection before saving this change. Your correction and any unconfirmed save are kept here.' });
      return;
    }
    busyRef.current = true; setBusy(true);
    // Store before dispatch; an unmount or lost reply must leave the same request available.
    changeEditing({ pending: operation, error: '', notice: '' });
    ++readSequence.current; readController.current?.abort(); readController.current = null; setLoading(false);
    const controller = new AbortController(); mutationController.current = controller;
    const currentGeneration = generation.current;
    const active = () => !controller.signal.aborted && currentGeneration === generation.current;
    try {
      if (operation.method === 'POST') {
        const result = await request<AshMacMemoryCorrectionResult>('/api/daybook/memory/mac', { method: operation.method, body: operation.body, signal: controller.signal });
        if (!result || result.sourceId !== operation.id || typeof result.memoryId !== 'string' || !count(result.revision)) throw new RequestError('Save could not be confirmed.', 0);
      } else {
        const result = await request<AshMacMemoryControlResult>('/api/daybook/memory/mac', { method: operation.method, body: operation.body, signal: controller.signal });
        if (!result || result.id !== operation.id || result.forgotten !== operation.forgotten || !count(result.controlRevision)) throw new RequestError('Save could not be confirmed.', 0);
      }
      if (!active()) return;
      changeEditing({ pending: null, conflicted: false, error: '',
        ...(operation.method === 'POST' ? { draft: null } : {}),
        notice: operation.method === 'POST' ? 'Your correction is saved in Saved memory notes. The original Mac reference is excluded from shared recall.'
          : operation.forgotten ? 'This Mac reference is excluded from shared recall. The original on the Mac is unchanged.'
            : 'This reference can be recalled again when its Mac source is available.' });
      window.dispatchEvent(new Event('ash-memory-updated'));
    } catch (failure) {
      if (!active()) return;
      const status = failure instanceof RequestError ? failure.status : 0;
      const uncertain = status === 0 || status >= 500;
      changeEditing({ pending: uncertain || (retry && status === 401) ? operation : null,
        conflicted: status === 409 && operation.method === 'POST',
        error: uncertain ? 'The connection ended before this change could be confirmed. Retry the same save to check it safely. Your correction is kept here.'
          : status === 401 ? 'Sign in again, then retry. Your correction is kept here.'
            : status === 409 ? 'This reference changed elsewhere. Review its current version before saving again. Your correction text is kept here.'
              : status === 404 ? 'This reference is no longer available for this change. Your correction text is kept here.'
                : 'This change could not be saved. Your correction text is kept here.' });
    } finally {
      if (active()) {
        busyRef.current = false; setBusy(false); mutationController.current = null;
        void load();
      }
    }
  }

  function saveCorrection(event: FormEvent) {
    event.preventDefault();
    const draft = editingRef.current.draft;
    if (!draft || busyRef.current || editingRef.current.pending || editingRef.current.conflicted || !draft.text.trim() || !view?.available) return;
    void mutate({ method: 'POST', id: draft.id, installationId: draft.installationId, body: JSON.stringify({ sourceOrigin, id: draft.id,
      requestId: crypto.randomUUID(), expectedRevision: draft.expectedRevision, expectedControlRevision: draft.expectedControlRevision,
      text: draft.text.trim(), projectId: null }) });
  }

  function toggleForgotten(record: AshMacMemoryRecord) {
    if (!view?.available || !view.installationId) return;
    const forgotten = !record.forgotten;
    void mutate({ method: 'PATCH', id: record.id, installationId: view.installationId, forgotten,
      body: JSON.stringify({ sourceOrigin, id: record.id, expectedControlRevision: record.controlRevision, forgotten }) });
  }

  const { draft, pending, conflicted } = editing;
  const blocked = busy || !!pending;
  const latestDraftRecord = draft ? view?.records.find(record => record.id === draft.id) : null;
  const canReviewDraft = latestDraftRecord?.sourceAvailable && !latestDraftRecord.forgotten && !latestDraftRecord.correctionId;
  const status = view?.status;
  const stateLabel = readError ? 'Status unavailable' : !status ? 'Checking…' : !status.enabled ? 'Not connected'
    : status.state === 'current' ? 'Copy received' : status.state === 'syncing' ? 'Checking the Mac…'
      : status.state === 'error' || status.state === 'stale' ? 'Waiting for a fresh copy' : 'Waiting for the first copy';

  return <section className="ash-mac-memory" aria-labelledby={`${componentId}-heading`}>
    <div className="ash-mac-memory-heading"><Laptop size={18} aria-hidden="true" /><h3 id={`${componentId}-heading`}>Memories from the Mac</h3><span role="status">{stateLabel}</span></div>
    <p className="ash-memory-help">Saved references and background reports return here automatically. They are information reported by the Mac, not confirmation that every claim or action is correct.</p>
    {status?.lastSuccessAt && <p className="ash-memory-help">Last successful copy: {dateLabel(status.lastSuccessAt, timezone)}</p>}
    {status && (!status.enabled || status.state === 'disabled') && <p className="ash-memory-help">The return connection is not available yet.</p>}
    {status && ['stale', 'error', 'waiting'].includes(status.state) && status.enabled && <p className="ash-memory-help">Ash will check again automatically while this app is running and the Mac is reachable. Any saved copy below may be older.</p>}
    <details className="ash-mac-memory-explanation"><summary>About these references</summary><p>Forgetting excludes this reference from Ash’s shared recall here. Correcting saves your own memory note and excludes the original report. Your replacement note reaches the Mac with its next successful memory copy. The Mac’s original files, native memory and work already underway stay intact.</p></details>
    <form className="ash-memory-search ash-mac-memory-search" onSubmit={event => { event.preventDefault(); setOffset(0); if (query === queryInput.trim() && offset === 0) void load(); else setQuery(queryInput.trim()); }}>
      <label htmlFor={`${componentId}-query`}>Search Mac references</label><div><input id={`${componentId}-query`} type="search" maxLength={500} value={queryInput} disabled={busy} onChange={event => setQueryInput(event.target.value)} placeholder="A project, decision, or background task…" /><button className="button secondary" type="submit" disabled={busy || loading}><Search size={16} aria-hidden="true" />Search</button></div>
    </form>
    <div className="ash-mac-memory-filters"><label className="ash-memory-checkbox"><input type="checkbox" checked={includeForgotten} disabled={busy} onChange={event => { setOffset(0); setIncludeForgotten(event.target.checked); }} />Show forgotten references</label><label className="ash-memory-checkbox"><input type="checkbox" checked={includeUnavailable} disabled={busy} onChange={event => { setOffset(0); setIncludeUnavailable(event.target.checked); }} />Show references no longer available from the Mac</label></div>
    {loading && !view && <p className="ash-memory-help" role="status">Reading the last saved Mac copy…</p>}
    {readError && <p className="ash-memory-error" role="alert">{readError}</p>}
    {editing.error && <p className="ash-memory-error" role="alert">{editing.error}</p>}
    {pending && <div className="ash-mac-memory-pending"><p className="ash-memory-help">{busy ? 'Confirming this change…' : 'One save is awaiting confirmation. Its exact request is kept here so a correction is not created twice.'}</p><button className="button secondary" type="button" disabled={busy || !view?.available} onClick={() => void mutate(pending, true)}>Retry the same save</button></div>}
    {editing.notice && <p className="ash-memory-notice" role="status">{editing.notice}</p>}
    {draft && <form className="ash-memory-editor" onSubmit={saveCorrection}>
      <h4>Correct what Ash should remember</h4><p className="ash-memory-help">For: {draft.title}. Write the facts in your own words. Your correction becomes a saved memory note across chats; you can edit it or link it to a project under Saved memory notes.</p>
      <label htmlFor={`${componentId}-correction`}>Your correction</label><textarea id={`${componentId}-correction`} ref={editor} value={draft.text} maxLength={2000} rows={5} disabled={blocked} aria-describedby={`${componentId}-length`} onChange={event => changeEditing({ draft: { ...draft, text: event.target.value } })} />
      <span className="ash-memory-help" id={`${componentId}-length`}>{draft.text.length.toLocaleString()} / 2,000 characters</span>
      {conflicted && <p className="ash-memory-help">Review the current reference in the list. You can keep your text and apply it to that version if it is still available.</p>}
      <div className="ash-memory-actions"><button className="button" type="submit" disabled={blocked || conflicted || !draft.text.trim() || !view?.available}>Save correction</button>
        {conflicted && canReviewDraft && <button className="button secondary" type="button" disabled={blocked} onClick={() => { if (latestDraftRecord) changeEditing({ draft: { ...draft, title: latestDraftRecord.title, expectedRevision: latestDraftRecord.revision, expectedControlRevision: latestDraftRecord.controlRevision }, conflicted: false, error: '' }); }}>Keep my text and use the current reference</button>}
        <button className="button secondary" type="button" disabled={blocked} onClick={() => changeEditing({ draft: null, conflicted: false, error: '' })}>Cancel correction</button></div>
    </form>}
    {view?.available && <div className="ash-memory-list">
      {view.records.length === 0 && <p className="ash-memory-empty">{query ? 'No Mac references match this search.' : 'No Mac references to show with these filters. New references appear after a successful automatic copy.'}</p>}
      {view.records.map(record => <article key={record.id} className={`ash-memory-entry${record.forgotten ? ' is-forgotten' : ''}`}>
        <div className="ash-memory-meta"><strong>{record.title}</strong><span className={record.kind === 'background_run' && ['failed', 'cancelled', 'timed_out'].includes(record.outcome) ? 'ash-mac-memory-outcome-warning' : ''}>{outcomeLabel(record)}</span></div>
        <p className="ash-memory-help">{record.sourceLabel} · {dateLabel(record.occurredAt, timezone)}</p>
        {record.correctionId && <p className="ash-mac-memory-label">Corrected by you · edit the correction in Saved memory notes. Restoring this original reference keeps your correction too.</p>}
        {record.forgotten && <p className="ash-mac-memory-label">Excluded from shared recall</p>}
        {!record.sourceAvailable && <p className="ash-mac-memory-label">No longer available from the Mac · kept here for reference</p>}
        <p className="ash-memory-text">{record.text.slice(0, 240)}{record.text.length > 240 ? '…' : ''}</p>
        {record.text.length > 240 && <details className="ash-mac-memory-excerpt"><summary>Read the saved excerpt</summary><p className="ash-memory-text">{record.text}</p></details>}
        {record.shortened && <p className="ash-memory-help">This is a shortened excerpt from the Mac reference.</p>}
        <div className="ash-memory-actions">
          {!record.forgotten && record.sourceAvailable && !record.correctionId && <button className="ash-memory-link" type="button" disabled={blocked || !!draft} onClick={() => { if (view.installationId) changeEditing({ draft: { id: record.id, installationId: view.installationId, title: record.title, text: '', expectedRevision: record.revision, expectedControlRevision: record.controlRevision }, conflicted: false, error: '', notice: '' }); }}><Pencil size={14} aria-hidden="true" />Correct memory</button>}
          <button className="ash-memory-link" type="button" disabled={blocked || draft?.id === record.id} onClick={() => toggleForgotten(record)}>{record.forgotten ? record.correctionId ? 'Restore original reference' : 'Restore to shared recall' : 'Forget from shared recall'}</button>
        </div>
      </article>)}
    </div>}
    {view?.available && (offset > 0 || view.more) && <div className="ash-mac-memory-pages"><button className="button secondary" type="button" disabled={busy || loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous references</button><span className="ash-memory-help">{view.records.length ? `${offset + 1}–${offset + view.records.length}` : 'No references on this page'}</span><button className="button secondary" type="button" disabled={busy || loading || view.nextOffset === null} onClick={() => { if (view.nextOffset !== null) setOffset(view.nextOffset); }}>More references</button></div>}
  </section>;
}
