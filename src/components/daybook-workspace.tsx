'use client';

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, CalendarDays, Clock3, ExternalLink, FolderOpen, LoaderCircle, LogOut, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import type { DaybookSourceState, DaybookSourceStatus } from '@/lib/daybook-source';
import type { OrganizerItem } from '@/lib/types';
import type { ProjectContext } from '@/lib/project-context';
import { calendarTime, eventsOnDay, upcomingCalendarEvents } from '@/lib/calendar-view';
import { request, RequestError } from '@/lib/daybook-request';
import ProjectResume from './project-resume';
import AshOrganizer from './ash-organizer';
import AshConnectionStatus from './ash-connection-status';
import AshMemory from './ash-memory';
import AshCatchUp, { type AshCatchUpDraftRequest } from './ash-catchup';
import AshRevisit from './ash-revisit';
import AshCatalog from './ash-catalog';
import AshHome from './ash-home';
import './daybook-workspace.css';

type AuthState = { authenticated: boolean; setupRequired: boolean; desktopAccess?: boolean };
function instant(value: string | null | undefined, timezone: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Not available yet';
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}
function dayLabel(value: string) {
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(date) : 'Date unavailable';
}
function ReadOnlyRecord({ item, timezone }: { item: OrganizerItem; timezone: string }) {
  return <article className="daybook-record">
    <div><strong>{item.title}</strong><span>{item.kind === 'appointment' ? 'Appointment' : 'Task'}{item.status === 'waiting' ? ' · Waiting' : ''}{item.dueDate ? ` · Due ${dayLabel(item.dueDate)}` : ''}</span></div>
    {item.scheduledAt && <p>{instant(item.scheduledAt, timezone)}</p>}
    {item.nextAction && <p>{item.nextAction}</p>}
    {item.body && <details><summary>Saved notes</summary><p className="daybook-saved-text">{item.body}</p></details>}
  </article>;
}

export default function DaybookWorkspace() {
  const [homeVisible, setHomeVisible] = useState(true);
  const [workspaceDestination, setWorkspaceDestination] = useState<'memory' | 'notes' | 'connections' | 'organize' | null>(null);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [password, setPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [state, setState] = useState<DaybookSourceState | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [query, setQuery] = useState('');
  const search = useDeferredValue(query.trim().toLocaleLowerCase());
  const [noteLimit, setNoteLimit] = useState(20);
  const [tab, setTab] = useState<'overview' | 'notes'>('overview');
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [catchUpDraft, setCatchUpDraft] = useState<AshCatchUpDraftRequest | null>(null);
  const [context, setContext] = useState<ProjectContext | null>(null);
  const [projectLoading, setProjectLoading] = useState(false);
  const [projectError, setProjectError] = useState('');
  const [clock, setClock] = useState(() => new Date());
  const generation = useRef(0);
  const sourceSequence = useRef(0);
  const sourceRequest = useRef<AbortController | null>(null);
  const sourceState = useRef<DaybookSourceState | null>(null);
  const overviewHeading = useRef<HTMLDivElement>(null);
  const noteHeading = useRef<HTMLHeadingElement>(null);
  const projectView = useRef<HTMLDivElement>(null);
  const focusSuggestedProject = useRef(false);
  const snapshot = state?.snapshot ?? null;
  const timezone = snapshot?.settings.timezone || 'America/Los_Angeles';
  const stale = !!state?.stale || [state?.fetchedAt, state?.generatedAt].some(value => !!value && clock.valueOf() - Date.parse(value) > 15 * 60_000);
  const contextMatchesSnapshot = context?.sourceSnapshot?.origin === state?.sourceOrigin && context?.sourceSnapshot?.fetchedAt === state?.fetchedAt && context?.sourceSnapshot?.generatedAt === state?.generatedAt;
  const displayContext = context?.sourceSnapshot ? {
    ...context,
    sourceSnapshot: { ...context.sourceSnapshot, stale: stale || !contextMatchesSnapshot, refreshFailed: !!state?.lastError },
  } : context;
  function openSuggestedProject(id: string) {
    if (selectedProject === id && projectView.current) { projectView.current.focus(); return; }
    focusSuggestedProject.current = true;
    setSelectedProject(id);
  }
  useEffect(() => {
    if (focusSuggestedProject.current && context?.project.id === selectedProject && projectView.current) {
      focusSuggestedProject.current = false;
      projectView.current.focus();
    }
  }, [context, selectedProject]);
  useEffect(() => {
    if (homeVisible || !workspaceDestination) return;
    const handle = requestAnimationFrame(() => {
      const target = document.getElementById(`ash-workspace-${workspaceDestination}`);
      target?.scrollIntoView({ block: 'start', behavior: 'instant' });
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(handle);
  }, [homeVisible, workspaceDestination]);

  const signedOut = useCallback(() => {
    ++generation.current; ++sourceSequence.current; sourceRequest.current?.abort();
    sourceRequest.current = null; sourceState.current = null;
    setAuth(current => ({ authenticated: false, setupRequired: false, desktopAccess: current?.desktopAccess })); setState(null); setContext(null); setStatusError('');
    setSelectedProject(null); setCatchUpDraft(null); setQuery(''); setProjectError(''); setLoading(false); setRefreshing(false);
    setHomeVisible(true);
  }, []);

  const loadSource = useCallback(async (refresh = false, quiet = false) => {
    if (quiet && sourceRequest.current) return;
    const currentGeneration = generation.current;
    const sequence = ++sourceSequence.current;
    sourceRequest.current?.abort();
    const controller = new AbortController(); sourceRequest.current = controller;
    if (!quiet) setError(''); if (refresh) setRefreshing(true); else if (!quiet) setLoading(true);
    try {
      const next = await request<DaybookSourceState>('/api/daybook', { method: refresh ? 'POST' : 'GET', ...(refresh ? { body: '{}' } : {}), signal: controller.signal });
      if (currentGeneration !== generation.current || sequence !== sourceSequence.current) return;
      if (!next || typeof next.configured !== 'boolean') throw new Error('The saved Daybook view could not be read.');
      sourceState.current = next; setState(next); setError(''); setStatusError('');
    } catch (failure) {
      if (controller.signal.aborted || currentGeneration !== generation.current || sequence !== sourceSequence.current) return;
      if (failure instanceof RequestError && failure.status === 401) signedOut();
      setError(failure instanceof Error ? failure.message : 'Daybook could not be reached.');
    } finally {
      if (currentGeneration === generation.current && sequence === sourceSequence.current) {
        sourceRequest.current = null; setLoading(false); setRefreshing(false);
      }
    }
  }, [signedOut]);

  const reloadAfterActions = useCallback(() => { void loadSource(false, true); }, [loadSource]);
  const consumeCatchUpDraft = useCallback((id: string) => {
    setCatchUpDraft(current => current?.id === id ? null : current);
  }, []);
  useEffect(() => {
    setCatchUpDraft(current => current && current.sourceOrigin !== state?.sourceOrigin ? null : current);
  }, [state?.sourceOrigin]);

  useEffect(() => {
    const controller = new AbortController();
    request<AuthState>('/api/auth/status', { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setAuth(value); }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => { controller.abort(); ++generation.current; sourceRequest.current?.abort(); };
  }, []);
  useEffect(() => { if (auth?.authenticated) void loadSource(); }, [auth?.authenticated, loadSource]);
  useEffect(() => {
    if (!auth?.authenticated) return;
    let disposed = false;
    let inFlight = false;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (disposed || inFlight || document.visibilityState === 'hidden') return;
      inFlight = true;
      const currentGeneration = generation.current;
      const sequence = sourceSequence.current;
      controller = new AbortController();
      try {
        const next = await request<DaybookSourceStatus>('/api/daybook/status', { signal: controller.signal });
        if (disposed || currentGeneration !== generation.current || sequence !== sourceSequence.current || sourceRequest.current) return;
        const current = sourceState.current;
        if (!next || typeof next.hasSnapshot !== 'boolean') throw new Error('The automatic refresh status could not be read.');
        setStatusError('');
        if (!current || next.sourceOrigin !== current.sourceOrigin || next.fetchedAt !== current.fetchedAt || next.generatedAt !== current.generatedAt || next.hasSnapshot !== !!current.snapshot) {
          // A source change must never leave another source's records visible while loading.
          if (current && next.sourceOrigin !== current.sourceOrigin) {
            const cleared = { ...current, ...next, snapshot: null };
            sourceState.current = cleared; setState(cleared); setContext(null);
          }
          await loadSource(false, true);
        } else {
          // Small status reads update freshness without replacing notes, focus or a chat draft.
          const updated = { ...current, ...next };
          sourceState.current = updated; setState(updated);
        }
      } catch (failure) {
        if (disposed || controller.signal.aborted || currentGeneration !== generation.current || sequence !== sourceSequence.current) return;
        if (failure instanceof RequestError && failure.status === 401) signedOut();
        else setStatusError('ASH could not check for updates. Your saved view is still here; it will try again automatically.');
      } finally {
        inFlight = false;
        if (!disposed) {
          clearTimeout(timer);
          timer = setTimeout(poll, sourceState.current?.refreshing ? 2_500 : 30_000);
        }
      }
    };
    const resumed = () => { if (document.visibilityState !== 'hidden') { clearTimeout(timer); void poll(); } };
    timer = setTimeout(poll, 1_000);
    document.addEventListener('visibilitychange', resumed);
    window.addEventListener('focus', resumed);
    window.addEventListener('online', resumed);
    return () => { disposed = true; clearTimeout(timer); controller?.abort(); document.removeEventListener('visibilitychange', resumed); window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed); };
  }, [auth?.authenticated, loadSource, signedOut]);
  useEffect(() => { const timer = setInterval(() => setClock(new Date()), 60_000); return () => clearInterval(timer); }, []);
  useEffect(() => { setNoteLimit(20); }, [search]);
  useEffect(() => {
    if (!auth?.authenticated || !selectedProject) { setContext(null); return; }
    const controller = new AbortController(); const currentGeneration = generation.current;
    setProjectError(''); setProjectLoading(true);
    request<{ context: ProjectContext }>(`/api/daybook/projects/${encodeURIComponent(selectedProject)}/context`, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted && currentGeneration === generation.current) setContext(result.context);
    }).catch(failure => {
      if (controller.signal.aborted || currentGeneration !== generation.current) return;
      if (failure instanceof RequestError && failure.status === 401) signedOut();
      setProjectError(failure.message);
    }).finally(() => { if (!controller.signal.aborted && currentGeneration === generation.current) setProjectLoading(false); });
    return () => controller.abort();
  }, [auth?.authenticated, selectedProject, state?.fetchedAt, state?.generatedAt, state?.sourceOrigin, state?.lastError, stale, signedOut]);

  const projects = useMemo(() => (snapshot?.items ?? []).filter(item => item.kind === 'project').sort((a, b) => Number(['done', 'archived'].includes(a.status)) - Number(['done', 'archived'].includes(b.status)) || a.title.localeCompare(b.title)), [snapshot]);
  const notes = useMemo(() => (snapshot?.items ?? []).filter(item => item.kind === 'note').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)), [snapshot]);
  const filteredNotes = useMemo(() => search ? notes.filter(item => `${item.title}\n${item.body}`.toLocaleLowerCase().includes(search)) : notes, [notes, search]);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(clock);
  const tasks = useMemo(() => (snapshot?.items ?? []).filter(item => ['task', 'appointment'].includes(item.kind) && ['open', 'waiting'].includes(item.status) && (!item.deferUntil || item.deferUntil <= today)).sort((a, b) => (a.dueDate || a.scheduledAt || '9999').localeCompare(b.dueDate || b.scheduledAt || '9999') || b.priority - a.priority), [snapshot, today]);
  const calendar = useMemo(() => snapshot ? [...eventsOnDay(snapshot.calendar.events, today, timezone).map(event => ({ event, date: today })), ...upcomingCalendarEvents(snapshot.calendar.events, today, timezone)].slice(0, 8) : [], [snapshot, today, timezone]);

  async function login(event: FormEvent) {
    event.preventDefault(); setAuthBusy(true); setError('');
    try { await request('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) }); setPassword(''); setAuth({ authenticated: true, setupRequired: false }); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Sign-in failed.'); }
    finally { setAuthBusy(false); }
  }
  async function logout() {
    if (auth?.desktopAccess) return;
    setAuthBusy(true); setError('');
    try { await request('/api/auth/logout', { method: 'POST', body: '{}' }); signedOut(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Sign-out could not be confirmed.'); }
    finally { setAuthBusy(false); }
  }
  function showOverview() { setSelectedProject(null); setTab('overview'); requestAnimationFrame(() => overviewHeading.current?.focus()); }
  function openWorkspace(projectId?: string, section?: 'memory' | 'notes' | 'connections' | 'organize') {
    setSelectedProject(projectId ?? null); setTab(section === 'notes' ? 'notes' : 'overview');
    setWorkspaceDestination(section ?? null); setHomeVisible(false);
    if (!section) requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  }

  if (!auth) return <main className="auth-screen"><span className="brand-mark">A</span><p>{error || 'Opening your private Daybook view…'}</p>{error && <button className="button" onClick={() => window.location.reload()}>Try again</button>}</main>;
  if (!auth.authenticated && auth.desktopAccess) return <main className="auth-screen"><section className="auth-card"><div className="brand"><span className="brand-mark">A</span><span>ASH</span></div><h1>Reconnect your workspace.</h1><p>Ash could not verify its connection to your existing workspace. Try opening it again.</p><button className="button full" onClick={() => window.location.reload()}>Try again<RefreshCw size={17} /></button></section></main>;
  if (!auth.authenticated) return <main className="auth-screen"><section className="auth-card"><div className="brand"><span className="brand-mark">A</span><span>ASH</span></div><span className="eyebrow">YOUR DAYBOOK CONNECTION</span><h1>{auth.setupRequired ? 'Set up this device first.' : 'Welcome back.'}</h1><p>{auth.setupRequired ? 'The local organizer needs its private owner sign-in before Daybook can be opened here.' : 'Sign in to this local organizer to open your saved Daybook projects and chat with Ash.'}</p>{auth.setupRequired ? <a className="button full" href="/">Open local setup<ArrowRight size={17} /></a> : <form onSubmit={login}><label>Password<input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required autoFocus /></label>{error && <p className="error-text" role="alert">{error}</p>}<button className="button full" disabled={authBusy}>{authBusy && <LoaderCircle size={18} className="spin" />}Open Daybook<ArrowRight size={17} /></button></form>}<div className="auth-foot"><ShieldCheck size={16} />Your private workspace.</div></section></main>;

  if (homeVisible) return <AshHome key={state?.sourceOrigin ?? 'unconfigured'} state={state} timezone={timezone}
    authBusy={authBusy} desktopAccess={auth.desktopAccess} onLogout={() => void logout()} onRefresh={() => void loadSource(true)}
    refreshing={refreshing || !!state?.refreshing} loading={loading} error={error} statusError={statusError}
    onRecordsChanged={() => void loadSource(false, true)}
    onOpenWorkspace={openWorkspace} />;

  return <main className="daybook-workspace">
    <header className="daybook-topbar"><button type="button" className="brand" onClick={() => setHomeVisible(true)} style={{ border: 0, background: 'none' }} aria-label="Ash Home"><span className="brand-mark">A</span><span>ASH</span></button><nav aria-label="Daybook workspace"><button onClick={() => setHomeVisible(true)}><ArrowLeft size={16} />Back to Home</button><a href="/">Local workspace</a>{!auth.desktopAccess && <button onClick={() => void logout()} disabled={authBusy}><LogOut size={16} />Sign out</button>}</nav></header>
    <div className="daybook-main">
      <div className="daybook-page-heading"><div><span className="eyebrow">YOUR CONNECTED WORK</span><h1>Daybook<span className="heading-period">.</span></h1><p>Your saved projects, notes and next steps, with Ash close by.</p></div><button className="button" onClick={() => void loadSource(true)} disabled={!state?.configured || refreshing || loading || state?.refreshing}>{refreshing || state?.refreshing ? <LoaderCircle size={17} className="spin" /> : <RefreshCw size={17} />}{refreshing || state?.refreshing ? 'Refreshing…' : 'Refresh Daybook'}</button></div>
      {error && <div className="daybook-error"><p role="alert">{error}{snapshot ? ' Your last saved view is still here.' : ''}</p>{!state && <button className="inline-link" disabled={loading} onClick={() => void loadSource()}>Try loading again</button>}</div>}
      {loading && !state && <div className="panel daybook-empty" role="status"><LoaderCircle size={23} className="spin" /><p>Loading the saved Daybook view…</p></div>}
      {state && <section className={`panel daybook-source ${stale ? 'needs-refresh' : ''}`} id="ash-workspace-connections" tabIndex={-1} aria-labelledby="daybook-source-heading">
        <div className="daybook-source-top"><div><h2 id="daybook-source-heading"><ShieldCheck size={18} />{snapshot ? 'Saved from Daybook' : state.configured ? 'Getting Daybook ready' : 'Daybook connection needed'}</h2>
          <p>{snapshot ? `Last updated ${instant(state.fetchedAt, timezone)}${stale ? ' · This saved copy may be out of date.' : ''}` : state.configured ? state.automatic?.enabled ? 'Your saved records will appear after the automatic refresh.' : 'Refresh to bring your existing saved records into this view.' : 'This device has not been connected to the saved Daybook records yet.'}</p></div>
          {state.sourceOrigin && <a className="daybook-original" href={state.sourceOrigin} target="_blank" rel="noreferrer">Open Daybook<ExternalLink size={14} /></a>}
        </div>
        <AutomaticRefresh state={state} timezone={timezone} now={clock.valueOf()} statusError={statusError} />
        <AshConnectionStatus key={state.sourceOrigin ?? 'unconfigured'} timezone={timezone} />
        <p className="daybook-readonly">{state.automatic?.enabled ? 'Updates arrive while the local ASH app is running, even with this page closed. ASH catches up when it starts again.' : 'This view reads your saved Daybook records. Changes made in Daybook arrive here after Refresh.'} Use Organize with ASHY to review and save project or task changes. ASHY’s conversations stay in your saved ASH workspace.</p>
        {state.lastError && <p className="daybook-source-error" role="status">{state.lastError}{snapshot ? ' Showing the last successful fetch.' : ''}</p>}
        {state.lastAttemptAt && state.lastError && <p className="daybook-source-attempt">Last check: {instant(state.lastAttemptAt, timezone)}</p>}
        {snapshot && <SourceHealth state={state} timezone={timezone} />}
      </section>}
      {snapshot && state?.sourceOrigin && <div id="ash-workspace-memory" tabIndex={-1}><AshMemory key={state.sourceOrigin} sourceOrigin={state.sourceOrigin} selectedProjectId={selectedProject} timezone={timezone} onOpenProject={id => { setTab('overview'); setSelectedProject(id); }} /></div>}
      {snapshot && <>
        <div className="daybook-tabs" role="group" aria-label="Saved Daybook views"><button id="daybook-overview-tab" aria-pressed={tab === 'overview'} aria-controls="daybook-overview" onClick={showOverview}><FolderOpen size={17} />Projects & today<span>{projects.length}</span></button><button id="daybook-notes-tab" aria-pressed={tab === 'notes'} aria-controls="daybook-notes" onClick={() => { setSelectedProject(null); setTab('notes'); requestAnimationFrame(() => noteHeading.current?.focus()); }}><BookOpen size={17} />Saved notes<span>{notes.length.toLocaleString()}</span></button></div>
        {tab === 'overview' && <section id="daybook-overview" aria-labelledby="daybook-overview-tab">{!selectedProject && <div ref={overviewHeading} tabIndex={-1} aria-label="Your project catalog">{state?.sourceOrigin && <AshCatalog sourceOrigin={state.sourceOrigin} timezone={timezone} savedProjects={projects} onOpenProject={openSuggestedProject} onChanged={reloadAfterActions} />}</div>}<>{!selectedProject && state?.sourceOrigin && <><details className="panel daybook-helper-details"><summary>Suggestions for what to pick back up</summary><AshRevisit key={`revisit:${state.sourceOrigin}`} sourceOrigin={state.sourceOrigin} timezone={timezone} onOpenProject={openSuggestedProject} onAskReference={setCatchUpDraft} /></details><details className="panel daybook-helper-details"><summary>What happened while you were away</summary><AshCatchUp key={state.sourceOrigin} sourceOrigin={state.sourceOrigin} timezone={timezone} onAsk={setCatchUpDraft} /></details></>}<div id="ash-workspace-organize" tabIndex={-1}><AshOrganizer key={`${state?.sourceOrigin}:${selectedProject ?? 'all'}`} sourceOrigin={state?.sourceOrigin ?? undefined} projectId={selectedProject} onSaved={reloadAfterActions} draftRequest={catchUpDraft} onDraftRequestConsumed={consumeCatchUpDraft} /></div></>{selectedProject ? <>{projectLoading && displayContext?.project.id !== selectedProject && <div className="panel daybook-empty" role="status"><LoaderCircle className="spin" size={22} /><p>Opening this project’s saved context…</p></div>}{projectError && <div className="panel daybook-empty"><p role="alert">{projectError}</p><button className="button secondary" onClick={showOverview}><ArrowLeft size={16} />All projects</button></div>}{displayContext?.project.id === selectedProject && <div ref={projectView} tabIndex={-1}><ProjectResume key={`${state?.sourceOrigin}:${selectedProject}`} context={displayContext} readOnly source="daybook" sourceOrigin={state?.sourceOrigin ?? undefined} busy={refreshing} onBack={showOverview} onEdit={() => {}} onAdd={() => {}} onComplete={() => {}} /></div>}</> : <>

          <div className="daybook-overview-grid"><section className="panel daybook-summary-list"><div className="daybook-section-heading"><h2><Clock3 size={19} />Saved tasks</h2><p>Open and waiting tasks that have not been deferred.</p></div>{tasks.length ? tasks.slice(0, 12).map(item => <ReadOnlyRecord item={item} timezone={timezone} key={item.id} />) : <p className="daybook-empty-text">No open tasks in this saved view.</p>}{tasks.length > 12 && <p className="daybook-list-note">Showing 12 of {tasks.length} saved tasks. Open Daybook for the full task list.</p>}</section><section className="panel daybook-summary-list"><div className="daybook-section-heading"><h2><CalendarDays size={19} />Today and coming up</h2><p>Saved calendar events · {timezone.replaceAll('_', ' ')}</p></div>{calendar.length ? calendar.map(({ event, date }) => <article className="daybook-record" key={`${event.accountId}:${event.id}`}><strong>{event.title || 'Untitled event'}</strong><span>{date === today ? 'Today' : dayLabel(date)} · {calendarTime(event, timezone)}</span>{event.location && <p>{event.location}</p>}</article>) : <p className="daybook-empty-text">No upcoming events in this saved calendar view.</p>}{snapshot.calendar.staleAccounts.length > 0 && <p className="daybook-source-error">Some saved calendars need a fresh check in Daybook. This list may be out of date.</p>}</section></div>
        </>}</section>}
        {tab === 'notes' && <section id="daybook-notes" aria-labelledby="daybook-notes-tab" className="panel daybook-notes"><div className="daybook-section-heading"><h2 id="ash-workspace-notes" ref={noteHeading} tabIndex={-1}>Saved notes</h2><p>Notes and imported email excerpts already saved in Daybook.</p></div><label className="daybook-search"><Search size={18} /><span className="daybook-sr-only">Search saved notes</span><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Find a note, project name or phrase…" /></label><p className="daybook-list-note" role="status">{filteredNotes.length.toLocaleString()} {filteredNotes.length === 1 ? 'note' : 'notes'}{search ? ' match your search' : ' saved'} · showing {Math.min(noteLimit, filteredNotes.length).toLocaleString()}</p>{filteredNotes.slice(0, noteLimit).map(item => <details className="daybook-note" key={item.id}><summary><span><strong>{item.title}</strong><small>{item.source === 'gmail' ? 'Saved email excerpt' : item.source.includes('import') ? 'Imported copy' : 'Daybook note'} · {instant(item.updatedAt, timezone)}{item.status === 'archived' ? ' · Archived' : ''}</small></span><BookOpen size={17} /></summary><div className="daybook-note-body" tabIndex={0} aria-label={`Saved text for ${item.title}`}>{item.body || item.rawText || 'This note has no saved body text.'}</div>{item.projectId && <button className="inline-link" onClick={() => { setTab('overview'); setSelectedProject(item.projectId); }}>Open linked project<ArrowRight size={14} /></button>}</details>)}{!filteredNotes.length && <p className="daybook-empty-text">{search ? 'No saved notes match this search.' : 'No notes are present in this saved data.'}</p>}{filteredNotes.length > noteLimit && <button className="button secondary" onClick={() => setNoteLimit(limit => limit + 20)}>Show 20 more notes</button>}</section>}
      </>}
      <footer className="daybook-footer"><ShieldCheck size={14} />Private local view · Daybook remains the source for saved records.</footer>
    </div>
  </main>;
}

function AutomaticRefresh({ state, timezone, now, statusError }: { state: DaybookSourceState; timezone: string; now: number; statusError: string }) {
  const automatic = state.automatic;
  if (statusError) return <p className="daybook-source-error" role="status">{statusError}</p>;
  if (!automatic?.enabled) return null;
  const active = automatic.active && !!automatic.lastHeartbeatAt && now - Date.parse(automatic.lastHeartbeatAt) <= 90_000;
  const title = automatic.paused ? 'Automatic refresh paused' : !active ? 'Automatic refresh needs attention' : state.refreshing ? 'Updating from Daybook…' : 'Automatic refresh on';
  const detail = automatic.paused ? automatic.reason || 'The Daybook connection needs attention before automatic updates can continue.'
    : !active ? 'Reopen ASH to reconnect background refresh. Your saved view is still available.'
    : state.refreshing ? 'You can keep reading and chatting while this finishes.'
    : automatic.nextRefreshAt ? `${state.lastError ? 'Trying again' : 'Next check'} ${instant(automatic.nextRefreshAt, timezone)}.` : 'Checking for newer saved data shortly.';
  return <div className={`daybook-automatic ${automatic.paused || !active ? 'needs-attention' : ''}`} role="status">
    {state.refreshing ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
    <div><strong>{title}</strong><span>{active && !automatic.paused && !state.refreshing && !state.lastError ? `Every ${Math.round(automatic.intervalMs / 60_000)} minutes · ` : ''}{detail}</span></div>
  </div>;
}

function SourceHealth({ state, timezone }: { state: DaybookSourceState; timezone: string }) {
  // The server supplies provider health independently from the local fetch timestamp.
  const accounts = state.snapshot?.health.accounts ?? [];
  const automatic = state.snapshot?.health.automatic;
  return <details className="daybook-health"><summary>When email and calendars last refreshed</summary><p>Daybook prepared this saved view: {instant(state.generatedAt, timezone)}</p>{accounts.length ? accounts.map(account => <div className="daybook-health-account" key={account.account}><strong>Google account {account.account}</strong>{account.gmailEnabled && <p>Gmail last imported: {instant(account.gmailLastSuccess, timezone)}{account.gmailHasError ? ' · Daybook reported a refresh problem' : ''}</p>}{account.calendarEnabled && <p>Calendar last imported: {instant(account.calendarLastSuccess, timezone)}{account.calendarHasError ? ' · Daybook reported a refresh problem' : ''}</p>}{!account.gmailEnabled && !account.calendarEnabled && <p>Email and calendar imports are turned off for this account.</p>}</div>) : <p>No connected Google accounts were reported in this saved view.</p>}{automatic && <p>Daybook’s email and calendar refresh last succeeded: {instant(automatic.lastSuccessAt, timezone)}{automatic.hasError ? ' · The latest check reported a problem' : ''}</p>}<p>Fetching Daybook here does not refresh Gmail or Google Calendar. These times come from Daybook’s existing importer.</p></details>;
}
