'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, CircleHelp, ExternalLink, Folder, FolderOpen, Link2, MessageCircle, Pause, RefreshCw, Search, Star } from 'lucide-react';
import type { CatalogChat, CatalogView } from '@/lib/ash-catalog-types';
import { createDaybookRequest, request, RequestError } from '@/lib/daybook-request';
import { CatalogLinks } from './ash-project-sources';
import { catalogChatHref, catalogDate, catalogEntryStatus, catalogMatches, catalogNeedsReview, catalogProjectChats,
  readCatalogOperation, readCatalogView, readPendingCatalogOperation, type CatalogPendingOperation, type CatalogDisplayEntry, type CatalogFilter, type CatalogTab } from './ash-catalog-client';
import './ash-catalog.css';

interface SavedProject { id: string; title: string; status: string; nextAction: string }
interface Props { sourceOrigin: string; timezone: string; onOpenProject: (id: string) => void; onChanged?: () => void; savedProjects?: SavedProject[] }
type Operation = CatalogPendingOperation;
interface Editing {
  query: string; tab: CatalogTab; filter: CatalogFilter; unassigned: boolean; page: number;
  pending: Operation | null; error: string; notice: string;
}
const sessions = new Map<string, Editing>();
// This installation authenticates one fixed owner. Browser origin and Daybook source scope the saved request.
const pendingKey = (sourceOrigin: string) => `ash-catalog:single-owner:pending:v1:${sourceOrigin}`;
const initial = (): Editing => ({ query: '', tab: 'projects', filter: 'all', unassigned: false, page: 0, pending: null, error: '', notice: '' });
const longRequest = createDaybookRequest({ timeoutMs: 120_000 });
const PAGE_SIZE = 12;
const sourceNames: Record<string, string> = {
  desktop: 'ChatGPT & Codex projects', studio: 'Studio catalog', folders: 'Project folders', local_chats: 'Local Codex chats',
  desktop_projects: 'ChatGPT & Codex projects', desktop_chats: 'Recent and pinned chats', vault: 'Studio catalog', native: 'Local Codex chats',
};
const sourceName = (key: string) => sourceNames[key] ?? key.replaceAll('_', ' ').replaceAll('-', ' ');
const savedStatusLabels: Record<string, string> = {open:'Active',waiting:'Waiting',done:'Completed',archived:'Archived',someday:'Parked'};
const connectable = (entry: CatalogDisplayEntry) => entry.kind === 'project' && !entry.daybookProjectId && entry.available && !entry.sourceMissing && !entry.conflict;
const sourceBadges = (entry: CatalogDisplayEntry) => {
  const result: string[] = [];
  if (entry.sourceKeys.some(key => /chatgpt/i.test(key))) result.push('ChatGPT');
  if (entry.sourceKeys.some(key => /codex|desktop/i.test(key))) result.push('Codex');
  if (entry.sourceKeys.some(key => /studio|vault|PRJ-/i.test(key))) result.push('Studio');
  if (!result.length && entry.paths.length) result.push('Project folder');
  return result;
};

export default function AshCatalog(props: Props) { return <SourceCatalog key={props.sourceOrigin} {...props} />; }

function SourceCatalog({ sourceOrigin, timezone, onOpenProject, onChanged, savedProjects = [] }: Props) {
  const headingId = useId();
  const [view, setView] = useState<CatalogView | null>(null), [editing, setEditing] = useState<Editing>(() => sessions.get(sourceOrigin) ?? initial());
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [readError, setReadError] = useState('');
  const editingRef = useRef(editing), viewRef = useRef(view), changedRef = useRef(onChanged);
  changedRef.current = onChanged;
  const generation = useRef(0), sequence = useRef(0), busyRef = useRef(false);
  const readController = useRef<AbortController | null>(null), writeController = useRef<AbortController | null>(null);
  const update = useCallback((patch: Partial<Editing>) => {
    const next = { ...editingRef.current, ...patch }; editingRef.current = next; sessions.set(sourceOrigin, next); setEditing(next);
    if (Object.hasOwn(patch, 'pending')) try {
      if (next.pending) sessionStorage.setItem(pendingKey(sourceOrigin), JSON.stringify(next.pending));
      else sessionStorage.removeItem(pendingKey(sourceOrigin));
    } catch { /* The in-memory copy and server receipt remain available if browser storage is disabled. */ }
  }, [sourceOrigin]);
  useEffect(() => {
    ++generation.current;
    return () => { ++generation.current; ++sequence.current; readController.current?.abort(); writeController.current?.abort(); };
  }, []);
  useEffect(() => {
    if (editingRef.current.pending) return;
    try {
      const key = pendingKey(sourceOrigin), raw = sessionStorage.getItem(key), pending = readPendingCatalogOperation(raw, sourceOrigin);
      if (pending) update({pending,error:'An unconfirmed choice was recovered. After the catalog loads, check this same request below.',notice:''});
      else if (raw) sessionStorage.removeItem(key);
    } catch { /* No stored request is read or replayed when storage is unavailable. */ }
  }, [sourceOrigin, update]);

  const load = useCallback(async () => {
    if (readController.current || busyRef.current || document.visibilityState === 'hidden') return;
    const abort = new AbortController(); readController.current = abort;
    const currentGeneration = generation.current, currentSequence = ++sequence.current; setLoading(true);
    try {
      const result = readCatalogView(await request<unknown>(`/api/daybook/catalog?${new URLSearchParams({ sourceOrigin })}`, { signal: abort.signal }), sourceOrigin);
      if (abort.signal.aborted || currentGeneration !== generation.current || currentSequence !== sequence.current) return;
      viewRef.current = result; setView(result); setReadError('');
    } catch (failure) {
      if (abort.signal.aborted || currentGeneration !== generation.current || currentSequence !== sequence.current) return;
      setReadError(failure instanceof RequestError && failure.status === 401 ? 'Sign in again to see the connected catalog. Any unconfirmed choice is kept here.'
        : 'The catalog could not be checked just now. Your saved projects and current search are kept.');
    } finally {
      if (currentGeneration === generation.current && currentSequence === sequence.current) { readController.current = null; setLoading(false); }
    }
  }, [sourceOrigin]);
  useEffect(() => {
    const resumed = () => {
      if (document.visibilityState === 'hidden') { ++sequence.current; readController.current?.abort(); readController.current = null; setLoading(false); }
      else void load();
    };
    void load(); const timer = setInterval(() => { void load(); }, 30_000);
    window.addEventListener('focus', resumed); window.addEventListener('online', resumed);
    window.addEventListener('ash-catalog-updated', resumed); document.addEventListener('visibilitychange', resumed);
    return () => { ++sequence.current; readController.current?.abort(); readController.current = null; clearInterval(timer);
      window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed);
      window.removeEventListener('ash-catalog-updated', resumed); document.removeEventListener('visibilitychange', resumed); };
  }, [load]);

  async function mutate(operation: Operation) {
    if (busyRef.current) return;
    if (readError || !viewRef.current?.enabled || viewRef.current.sourceOrigin !== sourceOrigin) { update({ error: 'This catalog is not connected right now. Your original choice has been kept.' }); return; }
    const abort = new AbortController(); writeController.current = abort;
    const currentGeneration = generation.current;
    const active = () => !abort.signal.aborted && currentGeneration === generation.current;
    busyRef.current = true; setBusy(true); update({ pending: operation, error: '', notice: '' });
    ++sequence.current; readController.current?.abort(); readController.current = null; setLoading(false);
    try {
      const result = readCatalogOperation(await longRequest<unknown>('/api/daybook/catalog', { method: 'POST', body: operation.body, signal: abort.signal }), operation.requestId);
      if (!active()) return;
      if (result.status === 'pending' || result.status === 'uncertain' || result.result && result.result.uncertain > 0) {
        update({ error: 'This choice has not been fully confirmed. Check the same request below; no new request will be sent automatically.' });
      } else if (result.status === 'failed') {
        update({ pending: null, error: result.message || 'This catalog choice was not completed. Check the current view before trying again.',
          notice: result.result?.connected ? `${result.result.connected} project connections were confirmed. The remaining sources are still available below.` : '' });
        if (result.result?.connected) changedRef.current?.();
      } else {
        const notice = operation.action === 'refresh' ? 'The source check finished. Coverage below shows what was available.'
          : operation.action === 'review' ? 'Your project status was saved.'
            : result.result ? `${result.result.connected} ${result.result.connected === 1 ? 'project connected' : 'projects connected'}${result.result.alreadyConnected ? `; ${result.result.alreadyConnected} already connected` : ''}.${result.result.failed ? ` ${result.result.failed} could not be connected; their saved sources remain available.` : ''}`
              : 'The project connection was confirmed.';
        update({ pending: null, error: '', notice }); changedRef.current?.();
        window.dispatchEvent(new Event('ash-memory-updated'));
      }
    } catch (failure) {
      if (!active()) return;
      const status = failure instanceof RequestError ? failure.status : 0;
      const uncertain = status === 0 || status >= 500 || status === 401;
      update({ pending: uncertain ? operation : null, error: status === 401 ? 'Sign in again, then check this same request.'
        : uncertain ? 'This choice could not be confirmed. Keep its saved request and check it below.'
          : status === 409 ? 'This project or its source changed. Check its current details before choosing again.'
            : 'This choice could not be applied. Check the current catalog before choosing again.' });
    } finally {
      if (active()) { writeController.current = null; busyRef.current = false; setBusy(false); void load(); }
    }
  }
  function choose(action: Operation['action'], fields: Record<string, unknown> = {}) {
    if (busyRef.current || editingRef.current.pending || !viewRef.current?.enabled || readError) return;
    const requestId = crypto.randomUUID();
    void mutate({ action, requestId, body: JSON.stringify({ sourceOrigin, action, requestId, ...fields }) });
  }
  const locked = busy || !!editing.pending || !!readError || !view?.enabled;
  const entries = (view?.entries ?? []) as CatalogDisplayEntry[];
  const connectedIds = new Set(entries.flatMap(entry => entry.daybookProjectId ? [entry.daybookProjectId] : []));
  const additionalProjects = savedProjects.filter(project => !connectedIds.has(project.id));
  const selectedSaved = additionalProjects.filter(project => (!view?.enabled || editing.tab === 'projects' && ['all', 'connected'].includes(editing.filter))
    && catalogMatches(editing.query, [project.title, project.nextAction])).sort((a, b) => a.title.localeCompare(b.title));
  const availableToConnect = entries.filter(connectable);
  const sourceKeyEntries = useMemo(() => {
    const lookup = new Map<string, CatalogDisplayEntry[]>();
    for (const entry of entries) for (const key of entry.sourceKeys) lookup.set(key, [...(lookup.get(key) ?? []), entry]);
    return lookup;
  }, [view?.entries]); // Entries retain source identities even when their source is temporarily unavailable.
  const associations = (chat: CatalogChat) => [...new Map(chat.projectSourceKeys.flatMap(key => sourceKeyEntries.get(key) ?? []).map(entry => [entry.id, entry])).values()];
  const selectedEntries = entries.filter(entry => editing.tab === 'places' ? entry.kind !== 'project' : entry.kind === 'project')
    .filter(entry => editing.tab === 'places' || editing.filter === 'all' || (editing.filter === 'review' ? catalogNeedsReview(entry)
      : editing.filter === 'connected' ? !!entry.daybookProjectId : !entry.daybookProjectId))
    .filter(entry => catalogMatches(editing.query, [entry.title, entry.summary, ...entry.aliases, ...entry.paths]))
    .sort((a, b) => Number(catalogNeedsReview(b)) - Number(catalogNeedsReview(a)) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const selectedChats = (view?.chats ?? []).filter(chat => !editing.unassigned || !associations(chat).some(entry => entry.kind === 'project'))
    .filter(chat => catalogMatches(editing.query, [chat.title, chat.summary, ...associations(chat).map(entry => entry.title)]))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0) || a.title.localeCompare(b.title));
  const total = !view?.enabled ? selectedSaved.length : editing.tab === 'chats' ? selectedChats.length : selectedEntries.length + selectedSaved.length;
  const page = Math.min(editing.page, Math.max(0, Math.ceil(total / PAGE_SIZE) - 1)), start = page * PAGE_SIZE;
  const savedStart = Math.max(0, start - (view?.enabled ? selectedEntries.length : 0));
  const savedEnd = Math.max(0, start + PAGE_SIZE - (view?.enabled ? selectedEntries.length : 0));
  const visibleSaved = selectedSaved.slice(savedStart, savedEnd);
  const chooseTab = (tab: CatalogTab) => update({ tab, page: 0 });
  const pagination = total > PAGE_SIZE && <nav className="ash-catalog-pagination" aria-label="Catalog pages"><button type="button" className="inline-link" disabled={page === 0} onClick={() => update({ page: page - 1 })}>Previous</button><span>{start + 1}–{Math.min(start + PAGE_SIZE, total)} of {total}</span><button type="button" className="inline-link" disabled={start + PAGE_SIZE >= total} onClick={() => update({ page: page + 1 })}>Next</button></nav>;
  function savedList() {
    return visibleSaved.length > 0 && <div className="ash-catalog-saved"><h3>Saved in Daybook</h3><p>These projects are already available to Ash. They have no separate catalog source linked yet.</p><ul>{visibleSaved.map(project => <li key={project.id}><div><h4>{project.title}</h4><span>{savedStatusLabels[project.status] ?? 'Saved project'}</span>{project.nextAction && <p>{project.nextAction}</p>}</div><button type="button" className="inline-link" onClick={() => onOpenProject(project.id)}>Open project<ArrowRight size={13} /></button></li>)}</ul></div>;
  }

  function projectCard(entry: CatalogDisplayEntry) {
    const linkedChats = catalogProjectChats(entry, view?.chats ?? []), badges = sourceBadges(entry);
    return <article className="ash-catalog-card" key={entry.id} aria-label={`Catalog ${entry.kind}: ${entry.title}`}>
      <div className="ash-catalog-card-heading"><span className={`ash-catalog-folder${entry.kind !== 'project' ? ' ash-catalog-other-folder' : ''}`}><Folder size={23} /></span><div><h3>{entry.title}</h3><span className={`ash-catalog-state${catalogNeedsReview(entry) ? ' ash-catalog-state-review' : ''}`}>{catalogEntryStatus(entry)}</span></div></div>
      {entry.summary ? <p className="ash-catalog-card-summary">{entry.summary}</p> : <p className="ash-catalog-card-summary ash-catalog-no-summary">The project is listed, but no description has been imported yet.</p>}
      <div className="ash-catalog-card-meta">{badges.map(badge => <span key={badge}>{badge}</span>)}{linkedChats.length > 0 && <span><MessageCircle size={11} />{linkedChats.length} linked {linkedChats.length === 1 ? 'chat' : 'chats'}</span>}</div>
      {entry.sourceMissing && <p className="ash-catalog-card-warning">Original source unavailable; using its saved context.</p>}
      {entry.conflict && <p className="ash-catalog-card-warning">More than one project connection matches this source. The records have been kept separate.</p>}
      <div className="ash-catalog-card-actions">{entry.daybookProjectId ? <button type="button" className="button secondary small" onClick={() => onOpenProject(entry.daybookProjectId!)}><FolderOpen size={14} />Open project<ArrowRight size={13} /></button>
        : entry.kind === 'project' ? <button type="button" className="button secondary small" disabled={locked || !connectable(entry)} onClick={() => choose('connect', { entryIds: [entry.id] })}><Link2 size={14} />Connect to Ash</button>
          : <span className="ash-catalog-place-label">{entry.kind === 'collection' ? 'Contains projects; not counted as one project.' : entry.kind === 'worktree' ? 'A working copy; not a separate project.' : 'A folder to review before treating it as a project.'}</span>}</div>
      {entry.daybookProjectId && catalogNeedsReview(entry) && <div className="ash-catalog-review-actions" aria-label={`Choose status for ${entry.title}`}><button type="button" disabled={locked || entry.conflict} onClick={() => choose('review', { entryId: entry.id, review: 'active', expectedRevision: entry.revision })}><Check size={13} />Make active</button><button type="button" disabled={locked || entry.conflict} onClick={() => choose('review', { entryId: entry.id, review: 'parked', expectedRevision: entry.revision })}><Pause size={13} />Keep parked</button><button type="button" disabled={locked || entry.conflict} onClick={() => choose('review', { entryId: entry.id, review: 'done', expectedRevision: entry.revision })}>Mark complete</button></div>}
      <details className="ash-catalog-card-details"><summary>Sources & saved context</summary>
        {entry.summary && <p className="ash-catalog-full-summary">{entry.summary}</p>}
        <p className="ash-catalog-source-date">Source date: {catalogDate(entry.sourceUpdatedAt, timezone)}. Connecting or checking a source does not count as work.</p>
        {entry.reportedStatus && <p className="ash-catalog-source-date">Historical source label: <strong>{entry.reportedStatus}</strong>. Its current meaning needs review.</p>}
        <CatalogLinks sourceOrigin={sourceOrigin} entryId={entry.id} links={entry.links} compact />
        {entry.paths.length > 0 && <details className="ash-catalog-paths"><summary>Saved locations</summary><ul>{entry.paths.map(path => <li key={path}>{path}</li>)}</ul></details>}
      </details>
    </article>;
  }
  function chatCard(chat: CatalogChat) {
    const href = catalogChatHref(chat), associated = associations(chat), project = associated.find(entry => entry.kind === 'project' && entry.daybookProjectId);
    return <article className="ash-catalog-chat" key={chat.key} aria-label={`Saved chat: ${chat.title}`}>
      <div className="ash-catalog-chat-heading"><MessageCircle size={18} /><div><h3>{chat.title}{chat.pinned && <Star size={12} aria-label="Pinned chat" />}</h3><p>{chat.source === 'codex' ? 'Codex' : 'ChatGPT'} · {catalogDate(chat.updatedAt, timezone)}</p></div></div>
      {chat.summary && <p className="ash-catalog-chat-summary">{chat.summary}</p>}
      <p className="ash-catalog-chat-association">{associated.length ? `Recorded association: ${associated.map(entry => entry.title).join(' · ')}` : 'No project association is recorded.'}</p>
      {!chat.available && <p className="ash-catalog-card-warning">The original was unavailable at the last check.</p>}
      <div className="ash-catalog-chat-actions">{href ? <a href={href} target="_blank" rel="noopener noreferrer">Open original chat<ExternalLink size={12} /></a> : <span>No direct opening link is available.</span>}{project && <button type="button" className="inline-link" onClick={() => onOpenProject(project.daybookProjectId!)}>Open connected project<ArrowRight size={12} /></button>}</div>
    </article>;
  }

  return <section className="panel ash-catalog" aria-labelledby={`${headingId}-heading`}>
    <div className="ash-catalog-heading"><span className="ash-catalog-heading-icon"><FolderOpen size={24} /></span><div><h2 id={`${headingId}-heading`}>Your projects, together</h2><p>Find a project, see where you left it, and pick it up with Ash.</p></div><button type="button" className="inline-link ash-catalog-refresh" aria-label="Check connected project sources" disabled={locked || loading || !!view?.refreshing} onClick={() => choose('refresh')}><RefreshCw size={16} className={loading || view?.refreshing ? 'spin' : undefined} /><span>{view?.refreshing ? 'Checking…' : 'Check sources'}</span></button></div>
    {readError && <div className="ash-catalog-error" role="alert"><p>{readError}</p><button type="button" className="inline-link" disabled={loading || busy} onClick={() => void load()}>Try reading the saved catalog again</button></div>}
    {editing.error && <p className="ash-catalog-error" role="alert">{editing.error}</p>}
    {editing.notice && <p className="ash-catalog-notice" role="status">{editing.notice}</p>}
    {editing.pending && <div className="ash-catalog-pending"><p>{busy ? 'Keeping your exact request while the result is confirmed…' : 'Your exact request is saved here. Checking it will not create a replacement request.'}</p><button type="button" className="inline-link" disabled={busy || !!readError || !view?.enabled} onClick={() => void mutate(editing.pending!)}>Check the same request</button></div>}
    {!view && !readError && <p className="ash-catalog-empty" role="status">Loading the saved project catalog…</p>}
    {view && !view.enabled && <p className="ash-catalog-empty">Project discovery is not connected on this device yet. Your existing Daybook projects are still available.</p>}
    {view?.enabled && <>
      <div className="ash-catalog-overview"><span><strong>{view.counts.projects + additionalProjects.length}</strong> projects found</span><span><strong>{view.counts.connected + additionalProjects.length}</strong> connected to Ash</span><span><strong>{view.counts.needsReview}</strong> need your review</span></div>
      {view.counts.needsReview > 0 && <p className="ash-catalog-review-intro"><CircleHelp size={15} /><span>New connections are held for review. Choose what is active, parked, or finished when you are ready.</span></p>}
      <div className="ash-catalog-toolbar"><label className="ash-catalog-search"><Search size={17} /><span className="sr-only">Search projects and chats</span><input type="search" aria-label="Search projects and chats" placeholder={editing.tab === 'chats' ? 'Find a chat or project…' : 'Find a project, idea, or folder…'} value={editing.query} onChange={event => update({ query: event.target.value, page: 0 })} /></label>{availableToConnect.length > 0 && <button type="button" className="button secondary small" disabled={locked} onClick={() => choose('connect', { entryIds: availableToConnect.slice(0, 500).map(entry => entry.id) })}><Link2 size={14} />Connect {Math.min(500, availableToConnect.length)} {availableToConnect.length === 1 ? 'project' : 'projects'}</button>}</div>
      <div className="ash-catalog-tabs" aria-label="Catalog views"><button type="button" aria-pressed={editing.tab === 'projects'} onClick={() => chooseTab('projects')}><Folder size={15} />Projects<span>{view.counts.projects + additionalProjects.length}</span></button><button type="button" aria-pressed={editing.tab === 'chats'} onClick={() => chooseTab('chats')}><MessageCircle size={15} />Chats<span>{view.counts.chats}</span></button><button type="button" aria-pressed={editing.tab === 'places'} onClick={() => chooseTab('places')}>Other folders<span>{entries.filter(entry => entry.kind !== 'project').length}</span></button></div>
      {editing.tab === 'projects' && <div className="ash-catalog-filters" aria-label="Project filters">{(['all', 'review', 'connected', 'unconnected'] as const).map(filter => <button type="button" key={filter} aria-pressed={editing.filter === filter} onClick={() => update({ filter, page: 0 })}>{{ all: 'All projects', review: 'Needs review', connected: 'Connected', unconnected: 'Not connected' }[filter]}</button>)}</div>}
      {editing.tab === 'chats' && <div className="ash-catalog-chat-intro"><p>Original-chat links and saved summaries. Coverage depends on the source; this is not a complete copy of every conversation.</p><label><input type="checkbox" checked={editing.unassigned} onChange={event => update({ unassigned: event.target.checked, page: 0 })} />Only chats without a recorded project</label></div>}
      {editing.tab === 'places' && <p className="ash-catalog-places-intro">Collections, working copies, and other folders stay separate so they are not counted as extra projects.</p>}
      {total > 0 ? <div className={editing.tab === 'chats' ? 'ash-catalog-chat-list' : 'ash-catalog-grid'}>{editing.tab === 'chats' ? selectedChats.slice(start, start + PAGE_SIZE).map(chatCard) : selectedEntries.slice(start, start + PAGE_SIZE).map(projectCard)}</div>
        : <div className="ash-catalog-empty"><FolderOpen size={23} /><p>{editing.query ? 'Nothing in this saved catalog matches your search.' : editing.tab === 'chats' ? 'No chats match this view yet.' : editing.tab === 'places' ? 'No other folders are listed.' : editing.filter === 'review' ? 'No connected projects are waiting for your review.' : 'No projects match this view yet.'}</p>{editing.query && <button type="button" className="inline-link" onClick={() => update({ query: '', page: 0 })}>Clear search</button>}</div>}
      {editing.tab === 'projects' && savedList()}
      {pagination}
      <details className="ash-catalog-coverage"><summary><span>Connection coverage</span><span>{view.sources.some(source => source.state !== 'current') ? 'Some sources are partial' : 'Source checks available'}</span></summary><p>Last catalog check: {catalogDate(view.observedAt, timezone)}. {view.automatic ? 'Local sources are checked automatically while Ash is running.' : 'Automatic local source checks are not enabled.'} Source dates and chat update dates do not prove that project work happened.</p>
        {view.lastError && <p className="ash-catalog-coverage-error">{view.lastError}</p>}
        <ul>{view.sources.map(source => <li key={source.key}><div><strong>{sourceName(source.key)}</strong><span className={`ash-catalog-source-${source.state}`}>{source.state === 'current' ? 'Current check' : source.state === 'partial' ? 'Partial coverage' : 'Unavailable'}</span></div><p>{source.coverage}</p><small>{source.count} saved {source.count === 1 ? 'entry' : 'entries'} · {catalogDate(source.observedAt, timezone)}</small>{source.error && <p className="ash-catalog-coverage-error">{source.error}</p>}</li>)}</ul>
      </details>
    </>}
    {!view?.enabled && additionalProjects.length > 0 && <>
      <label className="ash-catalog-search"><Search size={17} /><input type="search" aria-label="Search saved Daybook projects" placeholder="Find a saved project…" value={editing.query} onChange={event => update({ query:event.target.value,page:0 })} /></label>
      {savedList()}{selectedSaved.length === 0 && <p className="ash-catalog-empty">No saved projects match your search.</p>}{pagination}
    </>}
  </section>;
}
