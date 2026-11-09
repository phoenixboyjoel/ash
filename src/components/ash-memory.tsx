'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Brain, ChevronDown, FolderOpen, Pencil, Plus, RefreshCw, Search } from 'lucide-react';
import type { AshMemoryDiscussion, AshMemoryEntry, AshMemorySourceRef, AshMemoryView } from '@/lib/ash-memory-types';
import { request, RequestError } from '@/lib/daybook-request';
import AshMemorySyncStatus from './ash-memory-sync-status';
import AshMemoryVaultStatus from './ash-memory-vault-status';
import AshMacMemory from './ash-mac-memory';
import './ash-memory.css';

interface Props {
  sourceOrigin: string;
  selectedProjectId: string | null;
  timezone: string;
  onOpenProject?: (id: string) => void;
  initiallyExpanded?: boolean;
}
interface Draft {
  mode: 'new' | 'edit' | 'correct';
  id: string;
  text: string;
  projectId: string | null;
  expectedRevision?: number;
  source?: AshMemorySourceRef;
}
interface Mutation {
  url: string;
  method: 'POST' | 'PATCH';
  body: string;
  message: string;
  draftId?: string;
  patch?: { id: string; expectedRevision: number; text?: string; projectId?: string | null; forgotten?: boolean };
}

function validView(value: AshMemoryView, sourceOrigin: string) {
  if (!value || typeof value.available !== 'boolean' || !Array.isArray(value.entries)
    || !Array.isArray(value.discussions) || !Array.isArray(value.projects)
    || (value.available && value.sourceOrigin !== sourceOrigin)
    || value.entries.some(entry => !entry || typeof entry.id !== 'string' || typeof entry.text !== 'string'
      || !Number.isInteger(entry.revision) || typeof entry.forgotten !== 'boolean')
    || value.discussions.some(discussion => !discussion || !['chat', 'organizer'].includes(discussion.kind)
      || typeof discussion.id !== 'string' || typeof discussion.userText !== 'string'
      || typeof discussion.assistantText !== 'string' || typeof discussion.forgotten !== 'boolean')
    || value.projects.some(project => !project || typeof project.id !== 'string' || typeof project.title !== 'string')) {
    throw new RequestError('Ash’s memory could not be read. Refresh to try again.', 0);
  }
  return value;
}

function dateLabel(value: string, timezone: string) {
  if (!Number.isFinite(Date.parse(value))) return 'Date unavailable';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
    }).format(new Date(value));
  } catch { return new Date(value).toLocaleDateString('en-US'); }
}

function problem(failure: unknown) {
  if (failure instanceof RequestError && failure.status === 401) return 'Sign in again, then retry. Your unsaved text is still here.';
  if (failure instanceof RequestError && failure.status === 409) return 'This memory changed elsewhere. Your unsaved text is still here. Review the latest saved version before editing again.';
  return failure instanceof RequestError ? failure.message : 'Ash could not save this change. Your unsaved text is still here.';
}

export default function AshMemory({ sourceOrigin, selectedProjectId, timezone, onOpenProject, initiallyExpanded = false }: Props) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [view, setView] = useState<AshMemoryView | null>(null);
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [includeForgotten, setIncludeForgotten] = useState(false);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Mutation | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [conflicted, setConflicted] = useState(false);
  const generation = useRef(0);
  const readSequence = useRef(0);
  const readController = useRef<AbortController | null>(null);
  const mutationController = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const editor = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    ++generation.current;
    return () => {
      ++generation.current;
      ++readSequence.current;
      readController.current?.abort();
      mutationController.current?.abort();
    };
  }, [sourceOrigin]);

  const load = useCallback(async () => {
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    const sequence = ++readSequence.current;
    const currentGeneration = generation.current;
    setLoading(true);
    const params = new URLSearchParams({ query, includeForgotten: includeForgotten ? '1' : '0' });
    try {
      const next = validView(await request<AshMemoryView>(`/api/daybook/memory?${params}`, { signal: controller.signal }), sourceOrigin);
      if (controller.signal.aborted || sequence !== readSequence.current || currentGeneration !== generation.current) return null;
      setView(next); setReadError('');
      return next;
    } catch (failure) {
      if (controller.signal.aborted || sequence !== readSequence.current || currentGeneration !== generation.current) return null;
      setReadError(failure instanceof RequestError && failure.status === 401
        ? 'Sign in again to see Ash’s memory. Your unsaved text is still here.'
        : failure instanceof RequestError ? failure.message : 'Ash’s memory could not be read. Refresh to try again.');
      return null;
    } finally {
      if (sequence === readSequence.current && currentGeneration === generation.current) {
        setLoading(false); readController.current = null;
      }
    }
  }, [query, includeForgotten, sourceOrigin]);

  useEffect(() => {
    if (!expanded) return;
    void load();
    const resumed = () => { if (document.visibilityState !== 'hidden' && !busyRef.current) void load(); };
    window.addEventListener('focus', resumed);
    window.addEventListener('online', resumed);
    window.addEventListener('ash-memory-updated', resumed);
    document.addEventListener('visibilitychange', resumed);
    return () => {
      ++readSequence.current; readController.current?.abort(); readController.current = null;
      window.removeEventListener('focus', resumed);
      window.removeEventListener('online', resumed);
      window.removeEventListener('ash-memory-updated', resumed);
      document.removeEventListener('visibilitychange', resumed);
    };
  }, [expanded, load]);

  useEffect(() => { if (draft) editor.current?.focus(); }, [draft?.id]);

  async function mutate(operation: Mutation, retry = false) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setSaveError(''); setNotice('');
    ++readSequence.current; readController.current?.abort(); setLoading(false);
    const controller = new AbortController(); mutationController.current = controller;
    const currentGeneration = generation.current;
    const active = () => !controller.signal.aborted && generation.current === currentGeneration;
    try {
      try {
        const result = await request<unknown>(operation.url, { method: operation.method, body: operation.body, signal: controller.signal });
        if (!result || typeof result !== 'object' || !('id' in result || ('ok' in result && result.ok === true))) {
          throw new RequestError('Ash’s save could not be confirmed.', 0);
        }
      } catch (failure) {
        // A timed-out edit may have committed. A retry must not silently adopt a newer revision.
        if (!(retry && operation.patch && failure instanceof RequestError && failure.status === 409)) throw failure;
        const latest = validView(await request<AshMemoryView>('/api/daybook/memory?includeForgotten=1', { signal: controller.signal }), sourceOrigin);
        const wanted = operation.patch;
        const saved = latest.entries.find(entry => entry.id === wanted.id);
        if (!saved || saved.revision <= wanted.expectedRevision
          || (wanted.text !== undefined && saved.text !== wanted.text)
          || (wanted.projectId !== undefined && saved.projectId !== wanted.projectId)
          || (wanted.text !== undefined && wanted.forgotten === undefined && saved.forgotten)
          || (wanted.forgotten !== undefined && saved.forgotten !== wanted.forgotten)) throw failure;
      }
      if (!active()) return;
      setPending(null); setConflicted(false); setNotice(operation.message);
      if (operation.draftId) setDraft(current => current?.id === operation.draftId ? null : current);
      await load();
    } catch (failure) {
      if (!active()) return;
      const uncertain = !(failure instanceof RequestError) || failure.status === 0 || failure.status >= 500;
      // Keep the exact request, including its original create ID, until its result is known.
      setPending(uncertain || (retry && failure instanceof RequestError && failure.status === 401) ? operation : null);
      setConflicted(failure instanceof RequestError && failure.status === 409 && !!operation.draftId);
      setSaveError(uncertain
        ? 'The connection ended before Ash could confirm this change. Retry the same save to check it safely. Your text is kept here.'
        : problem(failure));
    } finally {
      if (active()) { busyRef.current = false; setBusy(false); mutationController.current = null; }
    }
  }

  function startDraft(next: Draft) {
    setDraft(next); setConflicted(false); setSaveError(''); setNotice('');
  }

  function saveDraft(event: FormEvent) {
    event.preventDefault();
    if (!draft || pending || busy || conflicted || !draft.text.trim()) return;
    const text = draft.text.trim();
    if (draft.mode === 'edit') {
      if (draft.expectedRevision === undefined) return;
      const patch = { id: draft.id, expectedRevision: draft.expectedRevision, text, projectId: draft.projectId };
      void mutate({ url: '/api/daybook/memory', method: 'PATCH', body: JSON.stringify({ ...patch, sourceOrigin }),
        patch, draftId: draft.id, message: 'Memory updated. Ash can use it in future replies.' });
    } else {
      const body = { id: draft.id, text, projectId: draft.projectId, sourceOrigin,
        ...(draft.source ? { source: draft.source, replaceSource: true } : {}) };
      void mutate({ url: '/api/daybook/memory', method: 'POST', body: JSON.stringify(body), draftId: draft.id,
        message: draft.mode === 'correct' ? 'Correction saved. The original discussion is excluded from shared recall.' : 'Memory saved. Ash can use it across chats.' });
    }
  }

  function changeEntry(entry: AshMemoryEntry) {
    const patch = { id: entry.id, expectedRevision: entry.revision, forgotten: !entry.forgotten };
    void mutate({ url: '/api/daybook/memory', method: 'PATCH', body: JSON.stringify({ ...patch, sourceOrigin }), patch,
      message: entry.forgotten ? 'This memory is included in shared recall again.' : 'This memory is excluded from shared recall.' });
  }

  function changeDiscussion(discussion: AshMemoryDiscussion) {
    void mutate({ url: '/api/daybook/memory/discussion', method: 'POST',
      body: JSON.stringify({ source: { kind: discussion.kind, id: discussion.id }, forgotten: !discussion.forgotten, sourceOrigin }),
      message: discussion.forgotten ? 'This discussion is included in shared recall again.' : 'This discussion is excluded from shared recall. Its original chat is unchanged.' });
  }

  async function loadLatestDraft() {
    if (!draft || busyRef.current) return;
    busyRef.current = true; setBusy(true);
    const controller = new AbortController(); mutationController.current = controller;
    const currentGeneration = generation.current;
    try {
      const latest = validView(await request<AshMemoryView>('/api/daybook/memory?includeForgotten=1', { signal: controller.signal }), sourceOrigin);
      if (controller.signal.aborted || currentGeneration !== generation.current) return;
      const entry = latest.entries.find(item => item.id === draft.id);
      if (!entry || entry.forgotten) { setSaveError('This memory is no longer active. Your unsaved text is still here; refresh the list to review it.'); return; }
      startDraft({ mode: 'edit', id: entry.id, text: entry.text, projectId: entry.projectId, expectedRevision: entry.revision });
      setNotice('The editor now shows the latest saved version. You can edit it again.');
    } catch (failure) {
      if (!controller.signal.aborted && currentGeneration === generation.current) setSaveError(problem(failure));
    } finally {
      if (!controller.signal.aborted && currentGeneration === generation.current) {
        busyRef.current = false; setBusy(false); mutationController.current = null;
      }
    }
  }

  const projects = view?.projects ?? [];
  const blocked = busy || !!pending;
  const projectTitle = (id: string | null) => id === null ? 'Across all projects' : projects.find(project => project.id === id)?.title ?? 'Previously linked project';
  const projectLink = (id: string | null) => id && onOpenProject && projects.some(project => project.id === id)
    ? <button type="button" className="ash-memory-link" disabled={busy} onClick={() => onOpenProject(id)}><FolderOpen size={14} aria-hidden="true" />Open project</button> : null;

  return <section className="ash-memory panel" aria-labelledby="ash-memory-title">
    <button type="button" className="ash-memory-toggle" disabled={busy} aria-expanded={expanded} aria-controls="ash-memory-content" onClick={() => setExpanded(current => !current)}>
      <Brain size={21} aria-hidden="true" /><span><strong id="ash-memory-title">What Ash remembers</strong><span>Project context, useful decisions, and conversations you can return to.</span></span>
      <ChevronDown size={20} className={expanded ? 'is-open' : ''} aria-hidden="true" />
    </button>
    <div id="ash-memory-content" hidden={!expanded} className="ash-memory-content">
      <p className="ash-memory-intro">Ash can draw on your current Daybook projects, saved memory notes, and completed discussions in this local Ash app across projects. This uses no extra AI call. Other ChatGPT chats are not automatically imported.</p>
      <p className="ash-memory-help">Recall uses a limited selection of relevant context, so it may not include every older discussion. Ash’s past suggestions are not confirmed facts. Saving memory here does not change your Daybook projects or tasks.</p>
      {expanded && <AshMemorySyncStatus timezone={timezone} />}
      {expanded && <AshMemoryVaultStatus timezone={timezone} />}
      {expanded && <AshMacMemory sourceOrigin={sourceOrigin} timezone={timezone} />}
      <div className="ash-memory-toolbar">
        <form className="ash-memory-search" onSubmit={event => { event.preventDefault(); if (query === queryInput.trim()) void load(); else setQuery(queryInput.trim()); }}>
          <label htmlFor="ash-memory-query">Search notes and discussions</label>
          <div><input id="ash-memory-query" type="search" value={queryInput} maxLength={500} disabled={busy} onChange={event => setQueryInput(event.target.value)} placeholder="A project, decision, or idea…" />
            <button type="submit" className="button secondary" disabled={busy || loading}><Search size={16} aria-hidden="true" /><span>Search</span></button></div>
        </form>
        <button type="button" className="button secondary" disabled={busy || loading} onClick={() => void load()}><RefreshCw size={16} className={loading ? 'spin' : ''} aria-hidden="true" />Refresh</button>
      </div>
      <label className="ash-memory-checkbox"><input type="checkbox" checked={includeForgotten} disabled={busy} onChange={event => setIncludeForgotten(event.target.checked)} />Show forgotten memories and discussions</label>
      {loading && <p className="ash-memory-help" role="status">Checking Ash’s memory…</p>}
      {readError && <p className="ash-memory-error" role="alert">{readError}</p>}
      {saveError && <div className="ash-memory-error" role="alert"><p>{saveError}</p>{pending && <button type="button" className="button secondary" disabled={busy} onClick={() => void mutate(pending, true)}>{busy ? 'Checking save…' : 'Retry the same save'}</button>}</div>}
      {notice && <p className="ash-memory-notice" role="status">{notice}</p>}
      {view && !view.available && <p className="ash-memory-help">{view.reason || 'Shared memory is not available on this device yet.'}</p>}
      {view?.available && <>
        <div className="ash-memory-section-heading"><h3>Saved memory notes</h3><button type="button" className="button secondary" disabled={blocked || !!draft} onClick={() => startDraft({ mode: 'new', id: crypto.randomUUID(), text: '', projectId: projects.some(project => project.id === selectedProjectId) ? selectedProjectId : null })}><Plus size={16} aria-hidden="true" />Add memory</button></div>
        <p className="ash-memory-help">Save preferences, decisions, or context you want Ash to carry between chats. A project note is available when that project is relevant; an “all projects” note can apply anywhere.</p>
      </>}
      {draft && <form className="ash-memory-editor" onSubmit={saveDraft}>
        <h4>{draft.mode === 'correct' ? 'Correct what Ash should remember' : draft.mode === 'edit' ? 'Edit memory' : 'Add a memory'}</h4>
        {draft.mode === 'correct' && <p className="ash-memory-help">Write the corrected facts in your own words. Saving this note also excludes the original discussion from shared recall. The original chat stays intact.</p>}
        <label htmlFor="ash-memory-text">What should Ash remember?</label>
        <textarea id="ash-memory-text" ref={editor} value={draft.text} maxLength={2000} rows={5} required disabled={blocked} onChange={event => setDraft(current => current ? { ...current, text: event.target.value } : current)} aria-describedby="ash-memory-length" />
        <span id="ash-memory-length" className="ash-memory-help">{draft.text.length.toLocaleString()} / 2,000 characters</span>
        <label htmlFor="ash-memory-scope">Use this memory for</label>
        <select id="ash-memory-scope" value={draft.projectId ?? ''} disabled={blocked} onChange={event => setDraft(current => current ? { ...current, projectId: event.target.value || null } : current)}>
          <option value="">All projects</option>
          {draft.projectId && !projects.some(project => project.id === draft.projectId) && <option value={draft.projectId}>Previously linked project</option>}
          {projects.map(project => <option key={project.id} value={project.id}>{project.title}</option>)}
        </select>
        {conflicted && <p className="ash-memory-help">Copy any text you want to keep before loading the latest version. Loading it replaces the text in this editor.</p>}
        <div className="ash-memory-actions"><button type="submit" className="button" disabled={blocked || conflicted || !draft.text.trim() || !view?.available}>{busy ? 'Saving…' : 'Save memory'}</button>
          {conflicted && <button type="button" className="button secondary" disabled={blocked} onClick={() => void loadLatestDraft()}>Replace editor with latest saved version</button>}
          <button type="button" className="button secondary" disabled={blocked} onClick={() => { setDraft(null); setConflicted(false); setSaveError(''); }}>Cancel edit</button></div>
      </form>}
      {view?.available && <>
        <div className="ash-memory-list">
          {view.entries.length === 0 && <p className="ash-memory-empty">{query ? 'No saved memory notes match this search.' : 'No memory notes saved yet. Completed local discussions can still be recalled below.'}</p>}
          {view.entries.map(entry => <article className={`ash-memory-entry${entry.forgotten ? ' is-forgotten' : ''}`} key={entry.id}>
            <div className="ash-memory-meta"><strong>{projectTitle(entry.projectId)}</strong><span>{entry.forgotten ? 'Excluded from shared recall' : 'Saved by you'}</span></div>
            <p className="ash-memory-text">{entry.text}</p>
            <p className="ash-memory-help">{entry.source ? `Correction from an Ash ${entry.source.kind === 'chat' ? 'chat' : 'organizer discussion'}` : 'Your memory note'} · Updated {dateLabel(entry.updatedAt, timezone)}</p>
            <div className="ash-memory-actions">{!entry.forgotten && <button type="button" className="ash-memory-link" disabled={blocked || !!draft} onClick={() => startDraft({ mode: 'edit', id: entry.id, text: entry.text, projectId: entry.projectId, expectedRevision: entry.revision })}><Pencil size={14} aria-hidden="true" />Edit</button>}
              <button type="button" className="ash-memory-link" disabled={blocked || draft?.id === entry.id} onClick={() => changeEntry(entry)}>{entry.forgotten ? 'Restore to shared recall' : 'Forget from shared recall'}</button>{projectLink(entry.projectId)}</div>
          </article>)}
        </div>
        {view.moreEntries && <p className="ash-memory-help">Only part of your saved memory is shown here. Search for a project or phrase to find other notes.</p>}
        <div className="ash-memory-section-heading"><h3>Previous discussions</h3></div>
        <p className="ash-memory-help">These excerpts keep what you said separate from what Ash suggested. Forgetting removes a discussion from future shared recall; the original chat and messages already inside an ongoing chat remain.</p>
        <div className="ash-memory-list">
          {view.discussions.length === 0 && <p className="ash-memory-empty">{query ? 'No discussions match this search.' : 'No completed local discussions to show yet.'}</p>}
          {view.discussions.map(discussion => <article className={`ash-memory-entry${discussion.forgotten ? ' is-forgotten' : ''}`} key={`${discussion.kind}:${discussion.id}`}>
            <div className="ash-memory-meta"><strong>{discussion.projectTitle || projectTitle(discussion.projectId)}</strong><span>{discussion.forgotten ? 'Excluded from shared recall' : discussion.kind === 'organizer' ? discussion.status === 'saved' ? 'Organizer · changes saved' : 'Organizer · unsaved suggestion' : 'Ash chat'}</span></div>
            <p className="ash-memory-help">{dateLabel(discussion.createdAt, timezone)}</p>
            <div className="ash-memory-excerpt"><h4>You said</h4><p className="ash-memory-text">{discussion.userText || 'No message excerpt available.'}</p></div>
            {discussion.assistantText && <div className="ash-memory-excerpt"><h4>Ash replied · historical suggestion</h4><p className="ash-memory-text">{discussion.assistantText}</p></div>}
            {discussion.shortened && <p className="ash-memory-help">Excerpt shortened for this view.</p>}
            <div className="ash-memory-actions">{!discussion.forgotten && <button type="button" className="ash-memory-link" disabled={blocked || !!draft} onClick={() => startDraft({ mode: 'correct', id: crypto.randomUUID(), text: '', projectId: discussion.projectId, source: { kind: discussion.kind, id: discussion.id } })}><Pencil size={14} aria-hidden="true" />Correct memory</button>}
              <button type="button" className="ash-memory-link" disabled={blocked} onClick={() => changeDiscussion(discussion)}>{discussion.forgotten ? 'Restore to shared recall' : 'Forget from shared recall'}</button>{projectLink(discussion.projectId)}</div>
          </article>)}
        </div>
        {view.moreDiscussions && <p className="ash-memory-help">This is a limited set of discussions. Search for a project or phrase to find other relevant context.</p>}
      </>}
    </div>
  </section>;
}
