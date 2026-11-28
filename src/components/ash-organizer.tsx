'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, CheckCheck, ClipboardCheck, LoaderCircle, MessageCircle, RefreshCw, X } from 'lucide-react';
import type { AshActionProposalView, AshActionStatus, AshActionView } from '@/lib/ash-action-view';
import type { AshMacReference } from '@/lib/ash-selected-memory-types';
import type { AshCatchUpDraftRequest } from './ash-catchup';
import { request, RequestError } from '@/lib/daybook-request';
import './ash-organizer.css';

type Submission = { requestId: string; message: string; projectId: string | null; macReference?: AshMacReference };
interface Props {
  projectId?: string | null; sourceOrigin?: string; onSaved: () => void;
  draftRequest?: AshCatchUpDraftRequest | null; onDraftRequestConsumed?: (id: string) => void;
}
interface DraftReference { title: string; pointer: AshMacReference }
interface DraftState { draft: string; pending: Submission | null; reference: DraftReference | null; offered: AshCatchUpDraftRequest | null }
// Browser-session drafts belong to one source/project. Navigation must not lose an
// unsent reference or the exact request needed to resolve an uncertain submission.
const draftsByContext = new Map<string, DraftState>();
const emptyDraft = (): DraftState => ({ draft: '', pending: null, reference: null, offered: null });
const sameReference = (left: AshMacReference | undefined, right: AshMacReference | undefined) => left?.sourceOrigin === right?.sourceOrigin
  && left?.installationId === right?.installationId && left?.id === right?.id && left?.revision === right?.revision;
type Decision = 'apply' | 'dismiss' | 'check';
const active = (proposal: AshActionProposalView) => proposal.status === 'planning' || proposal.status === 'saving';
const refreshingSavedView = (proposal: AshActionProposalView) => proposal.status === 'saved'
  && proposal.syncWarning === 'Saved in Daybook. Updating this local view…';
const statusLabels: Record<AshActionStatus, string> = {
  planning: 'Preparing changes', ready: 'Ready for your review', clarification: 'One detail needed',
  failed: 'Changes not saved', saving: 'Saving changes', uncertain: 'Save result needs checking',
  saved: 'Saved in Daybook', conflict: 'Records have changed', dismissed: 'Dismissed',
};
const fields: Record<string, string> = { title: 'Name', body: 'Notes', nextAction: 'Next step', status: 'Status',
  priority: 'Priority', dueDate: 'Due date', deferUntil: 'Bring back on', projectId: 'Project' };
function time(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date) : '';
}
function fieldValue(name: string, value: string | null) {
  if (value === null || value === '') return 'Not set';
  if (name === 'status') return ({ open: 'Active', waiting: 'Waiting', done: 'Completed', someday: 'Paused / someday' } as Record<string, string>)[value] || value;
  if (name === 'priority') return ({ '1': 'Low', '2': 'Normal', '3': 'High' } as Record<string, string>)[value] || value;
  return value;
}
function readView(value: AshActionView) {
  if (!value || typeof value.available !== 'boolean' || !Array.isArray(value.proposals)) throw new Error('ASHY’s saved requests could not be read. Please check again.');
  return value;
}

export default function AshOrganizer(props: Props) {
  return <OrganizerDraft key={`${props.sourceOrigin ?? ''}:${props.projectId ?? 'all'}`} {...props} />;
}

function OrganizerDraft({ projectId = null, sourceOrigin, onSaved, draftRequest, onDraftRequestConsumed }: Props) {
  const contextKey = `${sourceOrigin ?? ''}:${projectId ?? 'all'}`;
  const endpoint = `/api/daybook/actions${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`;
  const [view, setView] = useState<AshActionView | null>(null);
  const [editing, setEditing] = useState<DraftState>(() => draftsByContext.get(contextKey) ?? emptyDraft());
  const editingRef = useRef(editing);
  const { draft, pending, reference, offered } = editing;
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [decision, setDecision] = useState<{ id: string; action: Decision } | null>(null);
  const [error, setError] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const generation = useRef(0);
  const sequence = useRef(0);
  const alive = useRef(false);
  const viewRef = useRef<AshActionView | null>(null);
  const pendingRef = useRef<Submission | null>(editing.pending);
  const readController = useRef<AbortController | null>(null);
  const mutationController = useRef<AbortController | null>(null);
  const mutating = useRef(false);
  const seenReceipts = useRef(new Set<string>());
  const seenSourceResults = useRef(new Set<string>());
  const requestInput = useRef<HTMLTextAreaElement>(null);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onConsumedRef = useRef(onDraftRequestConsumed);
  onConsumedRef.current = onDraftRequestConsumed;
  const seenHandoffs = useRef(new Set<string>());
  const hasActive = !!view?.proposals.some(active);
  const needsPolling = hasActive || !!view?.proposals.some(refreshingSavedView);

  const changeEditing = useCallback((patch: Partial<DraftState>) => {
    const next = { ...editingRef.current, ...patch };
    editingRef.current = next; pendingRef.current = next.pending;
    draftsByContext.set(contextKey, next); setEditing(next);
  }, [contextKey]);
  const setDraft = useCallback((text: string) => changeEditing({ draft: text }), [changeEditing]);

  const accept = useCallback((next: AshActionView) => {
    viewRef.current = next; setView(next);
    const waiting = pendingRef.current;
    if (waiting && next.proposals.some(proposal => proposal.requestId === waiting.requestId)) {
      const received = next.proposals.find(proposal => proposal.requestId === waiting.requestId)!;
      if (received.status === 'ready') setAnnouncement('Your changes are ready to review. Nothing has been saved.');
      else if (received.status === 'clarification') setAnnouncement('ASHY needs one more detail. Nothing has been saved.');
      else if (received.status === 'failed') setAnnouncement('ASHY could not prepare this request. Nothing has been saved.');
      const current = editingRef.current;
      const clear = current.draft.trim() === waiting.message && sameReference(current.reference?.pointer, waiting.macReference);
      changeEditing({ pending: null, ...(clear ? { draft: '', reference: null } : {}) });
    }
    let saved = false;
    let refreshSource = false;
    for (const proposal of next.proposals) {
      if (proposal.status === 'saved' && proposal.receipt) {
        const key = `${proposal.requestId}:${proposal.receipt.savedAt}`;
        if (!seenReceipts.current.has(key)) { seenReceipts.current.add(key); saved = true; }
        // The receipt arrives before the refreshed records. Wait for that fetch to settle,
        // but continue checking proposals so its final result cannot be missed.
        const sourceKey = `${key}:${proposal.syncWarning ?? ''}`;
        if (!refreshingSavedView(proposal) && !seenSourceResults.current.has(sourceKey)) {
          seenSourceResults.current.add(sourceKey); refreshSource = true;
        }
      }
    }
    if (saved) setAnnouncement('Your changes were saved in Daybook.');
    if (refreshSource) onSavedRef.current();
  }, [changeEditing]);

  const load = useCallback(async (quiet = false) => {
    if (quiet && (readController.current || mutating.current)) return;
    const currentGeneration = generation.current;
    const currentSequence = ++sequence.current;
    readController.current?.abort();
    const controller = new AbortController(); readController.current = controller;
    if (!quiet) { setLoading(true); setError(''); }
    try {
      const next = readView(await request<AshActionView>(endpoint, { signal: controller.signal }));
      if (!alive.current || controller.signal.aborted || currentGeneration !== generation.current || currentSequence !== sequence.current) return;
      accept(next); setError('');
    } catch (failure) {
      if (!alive.current || controller.signal.aborted || currentGeneration !== generation.current || currentSequence !== sequence.current) return;
      setError(failure instanceof Error ? failure.message : 'ASHY’s saved requests could not be read.');
    } finally {
      if (alive.current && currentGeneration === generation.current && currentSequence === sequence.current) {
        readController.current = null; setLoading(false);
      }
    }
  }, [accept, endpoint]);

  useEffect(() => {
    alive.current = true; ++generation.current;
    viewRef.current = null; seenReceipts.current.clear(); seenSourceResults.current.clear();
    setView(null); setSubmitting(false); setDecision(null); setError(''); setAnnouncement('');
    void load();
    return () => {
      alive.current = false; ++generation.current; ++sequence.current;
      readController.current?.abort(); readController.current = null;
      mutationController.current?.abort(); mutationController.current = null; mutating.current = false;
    };
  }, [load]);

  const attachReference = useCallback((incoming: AshCatchUpDraftRequest) => {
    if (!sourceOrigin || incoming.sourceOrigin !== sourceOrigin || pendingRef.current || mutating.current) return;
    const current = editingRef.current;
    changeEditing({ offered: null, reference: { title: incoming.title, pointer: { sourceOrigin: incoming.sourceOrigin,
      installationId: incoming.installationId, id: incoming.recordId, revision: incoming.revision } },
      draft: current.draft.trim() ? current.draft : 'Using this saved update as context, suggest any project or task changes I should review. Ask me if anything is unclear.' });
    onConsumedRef.current?.(incoming.id);
    setAnnouncement('The saved update is attached to your draft. Nothing has been sent.');
    requestInput.current?.focus();
  }, [changeEditing, sourceOrigin]);

  useEffect(() => {
    if (!draftRequest || seenHandoffs.current.has(draftRequest.id)) return;
    seenHandoffs.current.add(draftRequest.id);
    if (!sourceOrigin || draftRequest.sourceOrigin !== sourceOrigin) {
      setAnnouncement('This saved update belongs to a different connection. Your draft is unchanged.');
      onConsumedRef.current?.(draftRequest.id); return;
    }
    const current = editingRef.current;
    if (current.draft.trim() || current.reference || current.pending || mutating.current) changeEditing({ offered: draftRequest });
    else attachReference(draftRequest);
  }, [draftRequest, sourceOrigin, changeEditing, attachReference]);
  useEffect(() => {
    if (!needsPolling) return;
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void load(true); }, 2_000);
    return () => clearInterval(timer);
  }, [needsPolling, load]);
  useEffect(() => {
    const resumed = () => { if (document.visibilityState !== 'hidden') void load(true); };
    window.addEventListener('focus', resumed); window.addEventListener('online', resumed); document.addEventListener('visibilitychange', resumed);
    return () => { window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed); document.removeEventListener('visibilitychange', resumed); };
  }, [load]);

  async function submit(event?: FormEvent, retry?: Submission) {
    event?.preventDefault();
    if (mutating.current || loading || hasActive || !view?.available || (!retry && pendingRef.current)) return;
    const message = retry?.message ?? draft.trim();
    if (!message || message.length > 6_000) return;
    const submission = retry ?? { requestId: crypto.randomUUID(), message, projectId,
      ...(editingRef.current.reference ? { macReference: editingRef.current.reference.pointer } : {}) };
    const currentGeneration = generation.current;
    mutating.current = true; ++sequence.current; readController.current?.abort(); readController.current = null;
    const controller = new AbortController(); mutationController.current = controller;
    changeEditing({ pending: submission }); setSubmitting(true); setError('');
    setAnnouncement('ASHY is preparing changes for you to review.');
    try {
      const result = await request<{ proposal: AshActionProposalView }>('/api/daybook/actions', { method: 'POST', body: JSON.stringify(submission), signal: controller.signal });
      if (!alive.current || controller.signal.aborted || currentGeneration !== generation.current) return;
      if (!result?.proposal || result.proposal.requestId !== submission.requestId) throw new Error('This request needs checking before you send it again.');
      const current = viewRef.current!;
      accept({ ...current, proposals: [result.proposal, ...current.proposals.filter(proposal => proposal.requestId !== submission.requestId)].slice(0, 20) });
    } catch (failure) {
      if (!alive.current || controller.signal.aborted || currentGeneration !== generation.current) return;
      setError(failure instanceof Error ? failure.message : 'This request needs checking before you send it again.');
      if (failure instanceof RequestError && [400, 401, 403, 404, 413, 422].includes(failure.status)) {
        changeEditing({ pending: null });
        setAnnouncement('This request could not be accepted. Your words are still here.');
      } else setAnnouncement('Your request needs checking. It has not been sent again.');
    } finally {
      if (alive.current && currentGeneration === generation.current) { mutating.current = false; mutationController.current = null; setSubmitting(false); }
    }
  }

  async function decide(proposal: AshActionProposalView, action: Decision) {
    if (mutating.current || loading || hasActive) return;
    const currentGeneration = generation.current;
    mutating.current = true; ++sequence.current; readController.current?.abort(); readController.current = null;
    const controller = new AbortController(); mutationController.current = controller;
    setDecision({ id: proposal.requestId, action }); setError('');
    try {
      const result = await request<{ proposal: AshActionProposalView }>(`/api/daybook/actions/${encodeURIComponent(proposal.requestId)}`, { method: 'POST', body: JSON.stringify({ action }), signal: controller.signal });
      if (!alive.current || controller.signal.aborted || currentGeneration !== generation.current) return;
      if (!result?.proposal || result.proposal.requestId !== proposal.requestId) throw new Error('The saved result needs checking.');
      const current = viewRef.current!;
      accept({ ...current, proposals: current.proposals.map(item => item.requestId === proposal.requestId ? result.proposal : item) });
      setAnnouncement(action === 'apply' ? 'Saving the changes you reviewed.' : action === 'dismiss' ? 'The proposed changes were dismissed.' : 'The saved result has been checked.');
    } catch (failure) {
      if (!alive.current || controller.signal.aborted || currentGeneration !== generation.current) return;
      setError(failure instanceof Error ? failure.message : 'The saved result needs checking.');
      // An interrupted save may already have committed. Disable Save and offer receipt checking.
      if (action === 'apply') {
        const current = viewRef.current!;
        accept({ ...current, proposals: current.proposals.map(item => item.requestId === proposal.requestId ? { ...item, status: 'uncertain', error: 'Daybook has not confirmed the result here. Check the saved result before trying again.' } : item) });
      }
    } finally {
      if (alive.current && currentGeneration === generation.current) { mutating.current = false; mutationController.current = null; setDecision(null); }
    }
  }

  const busy = submitting || !!decision || hasActive || loading;
  const examples = [
    { label: 'New project', message: 'Create a project called ' },
    { label: 'Add tasks', message: projectId ? 'Add these tasks to this project: ' : 'Add these tasks to the project named ' },
    { label: 'Next step', message: projectId ? 'Change this project’s next step to ' : 'Change the next step for the project named ' },
    { label: 'Due date', message: 'Change the due date for the task named ' },
    { label: 'Complete a task', message: 'Mark this task as complete: ' },
  ];
  return <section className="panel ash-organizer" aria-labelledby="ash-organizer-heading">
    <div className="ash-organizer-heading"><span className="ash-organizer-avatar"><ClipboardCheck size={22} /></span><div><h2 id="ash-organizer-heading">Organize with ASHY</h2><p>{projectId ? 'Create or update projects and tasks, with this project as context.' : 'Give an idea a project, add tasks, or update your next steps.'}</p></div><span className="ash-organizer-review-label">Review before saving</span></div>
    <p className="ash-organizer-intro">Tell ASHY what you want changed. It will show the exact project and task changes below. Nothing is saved until you choose <strong>Save changes</strong>.</p>
    {!loading && view && !view.available && <p className="ash-organizer-notice" role="status">{view.reason || 'The project and task connection needs attention before ASHY can prepare changes.'}</p>}
    {error && <div className="ash-organizer-error" role="alert"><p>{error}</p><button className="inline-link" disabled={busy || loading} onClick={() => void load()}><RefreshCw size={14} />Check saved requests</button></div>}
    {offered && <div className="ash-organizer-reference-offer" role="status">
      <p><strong>{offered.title}</strong>{pending ? 'Your current request is still waiting for confirmation. This reference is ready when that is settled.'
        : reference ? 'Your draft already has a saved reference. Replace that attachment with this one? Your words will stay as they are.'
          : 'You already have a draft. Attach this saved reference while keeping your words?'}</p>
      <div className="ash-organizer-buttons"><button type="button" className="button secondary small" disabled={submitting || !!pending || !!decision} onClick={() => attachReference(offered)}>{reference ? 'Replace attachment' : 'Attach to my draft'}</button><button type="button" className="inline-link" onClick={() => { changeEditing({ offered: null }); onConsumedRef.current?.(offered.id); }}>Keep my draft as it is</button></div>
    </div>}
    <form className="ash-organizer-form" onSubmit={event => void submit(event)}>
      <label htmlFor="ash-organizer-request">What would you like organized?</label>
      {reference && <div className="ash-organizer-reference"><div><span>Saved Mac reference</span><strong>{reference.title}</strong><small>Attached as context. The report’s claims still need judgment.</small></div><button type="button" className="inline-link" disabled={submitting || !!pending} aria-label="Remove saved reference from draft" onClick={() => changeEditing({ reference: null })}><X size={16} />Remove</button></div>}
      <textarea ref={requestInput} id="ash-organizer-request" value={draft} onChange={event => setDraft(event.target.value)} maxLength={6_000} rows={3} disabled={!view?.available || submitting || !!pending} placeholder={projectId ? 'Add a task to this project, change its next step, or mark a task complete…' : 'Create a project called Home repairs, with tasks to check the roof and get a quote…'} aria-describedby="ash-organizer-help" />
      <div className="ash-organizer-examples" aria-label="Start an organizing request">{examples.map(example => <button key={example.label} type="button" disabled={!view?.available || submitting || !!pending} onClick={() => { setDraft(example.message); requestInput.current?.focus(); }}>{example.label}</button>)}</div>
      <div className="ash-organizer-form-bottom"><p id="ash-organizer-help">Projects and tasks only. Uses your ChatGPT subscription to prepare the review.</p><button className="button" disabled={!view?.available || busy || !!pending || !draft.trim()}>{submitting ? <LoaderCircle size={16} className="spin" /> : <MessageCircle size={16} />}{submitting ? 'Sending request…' : 'Prepare changes'}</button></div>
    </form>
    {pending && !submitting && <div className="ash-organizer-notice"><p>This request has not been confirmed here. Check saved requests first. If it is still missing, you can safely retry the same request.</p><div className="ash-organizer-buttons"><button className="button secondary small" disabled={busy} onClick={() => void load()}><RefreshCw size={15} />Check saved requests</button><button className="inline-link" disabled={busy} onClick={() => void submit(undefined, pending)}>Retry request</button></div></div>}
    {loading && !view && <p className="ash-organizer-loading" role="status"><LoaderCircle size={16} className="spin" />Opening saved requests…</p>}
    <div className="ash-organizer-history">
      {view?.proposals.map(proposal => {
        const status = proposal.status === 'saved' && !proposal.receipt ? 'uncertain' : proposal.status;
        const isBusy = decision?.id === proposal.requestId;
        const canDismiss = ['ready', 'clarification', 'conflict', 'failed'].includes(status);
        return <article className={`ash-organizer-proposal ash-organizer-${status}`} key={proposal.requestId} aria-label={`Organizing request: ${proposal.message}`}>
          <div className="ash-organizer-request-heading"><span className="ash-organizer-state">{active(proposal) && <LoaderCircle size={14} className="spin" />}{status === 'saved' && <CheckCheck size={15} />}{statusLabels[status]}</span><time dateTime={proposal.createdAt}>{time(proposal.createdAt)}</time></div>
          <p className="ash-organizer-owner-request"><strong>You asked</strong>{proposal.message}</p>
          {proposal.macReference && <p className="ash-organizer-reference-history">A saved Mac reference was attached as context.</p>}
          {proposal.reply && status !== 'saved' && <p className="ash-organizer-reply">{proposal.reply}</p>}
          {status === 'planning' && <p className="ash-organizer-detail" role="status">ASHY is preparing a review. You can leave this page and check the saved request later.</p>}
          {proposal.previews.length > 0 && status !== 'dismissed' && <div className="ash-organizer-previews">{proposal.previews.map(preview => <section className="ash-organizer-change" key={preview.id}>
            <h3><span>{preview.operation === 'create' ? 'Create' : 'Update'} {preview.kind}</span>{preview.title}</h3>
            <dl>{preview.fields.map(field => <div className="ash-organizer-field" key={field.name}><dt>{fields[field.name] || field.name}</dt><dd>{preview.operation === 'update' && <><span className="ash-organizer-before"><span className="daybook-sr-only">Before: </span>{fieldValue(field.name, field.before)}</span><ArrowRight size={13} aria-hidden="true" /></>}<span className="ash-organizer-after"><span className="daybook-sr-only">{preview.operation === 'create' ? 'Value: ' : 'After: '}</span>{fieldValue(field.name, field.after)}</span></dd></div>)}</dl>
          </section>)}</div>}
          {proposal.error && <p className="ash-organizer-detail ash-organizer-problem" role="status">{proposal.error}</p>}
          {status === 'clarification' && <p className="ash-organizer-detail">Send a new request with the missing detail. No changes have been saved.</p>}
          {status === 'conflict' && <p className="ash-organizer-detail">Ask ASHY to prepare the changes again using the latest records.</p>}
          {status === 'saving' && <p className="ash-organizer-detail" role="status">Waiting for Daybook to confirm these changes…</p>}
          {status === 'uncertain' && <p className="ash-organizer-detail">Check the saved result before asking for these changes again.</p>}
          {status === 'saved' && proposal.receipt && <div className="ash-organizer-receipt"><strong><CheckCheck size={16} />Saved in Daybook · {time(proposal.receipt.savedAt)}</strong><ul>{proposal.receipt.items.map(item => <li key={item.id}>{item.title}</li>)}</ul>{proposal.syncWarning && <p>{proposal.syncWarning}</p>}</div>}
          {(status === 'ready' || canDismiss || status === 'uncertain') && <div className="ash-organizer-buttons">
            {status === 'ready' && proposal.previews.length > 0 && <button className="button small" disabled={busy || !view.available} onClick={() => void decide(proposal, 'apply')}>{isBusy ? <LoaderCircle size={15} className="spin" /> : <CheckCheck size={15} />}Save changes</button>}
            {status === 'uncertain' && <button className="button secondary small" disabled={busy} onClick={() => void decide(proposal, 'check')}>{isBusy ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}Check saved result</button>}
            {canDismiss && <button className="inline-link" disabled={busy} onClick={() => void decide(proposal, 'dismiss')}><X size={14} />Dismiss</button>}
          </div>}
        </article>;
      })}
    </div>
    <p className="ash-organizer-boundary">These actions update Daybook projects and tasks. Email, calendar events, imported notes and appointments stay unchanged.</p>
    <p className="daybook-sr-only" aria-live="polite" role="status">{announcement}</p>
  </section>;
}
