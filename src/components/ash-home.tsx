'use client';

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArrowRight, BookOpen, ChartNoAxesCombined, CalendarDays, Cloud, Gamepad2, Lightbulb, ChevronRight, ExternalLink, FolderOpen, House, LayoutGrid, Leaf, LoaderCircle, LogOut, MessageCircle, Mic, MoveRight, RefreshCw, Search, Settings2, Sparkles, Star, Undo2, X } from 'lucide-react';
import type { DaybookSourceState } from '@/lib/daybook-source';
import type { AshHomeConversation, AshHomeView } from '@/lib/ash-home-types';
import type { AshHomeFolderCommand, AshHomeFolderLayout, AshHomeFolderRequest } from '@/lib/ash-home-folder-types';
import { entryIsArchived, folderIsArchived, folderBreadcrumbs } from '@/lib/ash-home-folder-view';
import { homeConversationIsArchived } from '@/lib/ash-home-archive-view';
import { homeChatHref, homeProjectDescription, orderHomeProjects } from '@/lib/ash-home-view';
import { request, RequestError } from '@/lib/daybook-request';
import { watchAshWorkspaceRefresh } from '@/lib/ash-workspace-refresh';
import { clearFolderPending, folderRejectionIsDefinitive, readFolderPending, saveFolderPending } from '@/lib/ash-folder-pending';
import AshProjectChat from './ash-project-chat';
import AshFundingBoard from './ash-funding-board';
import AshWorkspaceTools, { type AshWorkspaceTab } from './ash-workspace-tools';
import AshHomeFolders from './ash-home-folders';
import AshProjectLibrary from './ash-project-library';
import AshCliActivity, { useCliActivity } from './ash-cli-activity';
import AshHomeChatMove from './ash-home-chat-move';
import AshHistoryReader from './ash-history-reader';
import FolderArt from './ash-folder-art';
import { AshCalendar } from './ash-calendar';
import { AshStudioBoard } from './ash-studio-board';
import { AshOriginal, AshGoogleServices } from './ash-services';
import './ash-home.css';

export interface AshHomeProps {
  state: DaybookSourceState | null; timezone: string; authBusy: boolean; onLogout: () => void;
  desktopAccess?: boolean;
  onRefresh: () => void; refreshing: boolean; loading: boolean; error: string; statusError: string;
  onRecordsChanged: () => void;
  onOpenWorkspace: (projectId?: string, section?: 'memory' | 'notes' | 'connections' | 'organize') => void;
}
type ChatContext = { scope: 'home' } | { scope: 'project'; projectId: string; title: string };
const clipped = (text: string, max = 130) => text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`;

function Empty({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="home-empty"><FolderOpen size={26} aria-hidden="true" /><h3>{title}</h3><p>{children}</p></div>;
}
function dateText(value: string | null | undefined, timezone: string, time = false) {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', ...(time ? { hour: 'numeric', minute: '2-digit' } : {}) }).format(new Date(value));
}

export default function AshHome(props: AshHomeProps) {
  const { state, timezone, authBusy, desktopAccess = false, onLogout, onRefresh, refreshing, loading, error, statusError, onOpenWorkspace, onRecordsChanged } = props;
  const sourceOrigin = state?.sourceOrigin ?? null;
  const cliActivity = useCliActivity(sourceOrigin, desktopAccess);
  const [inventory, setInventory] = useState<AshHomeView | null>(null);
  const [inventoryError, setInventoryError] = useState('');
  const [inventoryLoading, setInventoryLoading] = useState(false);
  const [view, setView] = useState<'home' | 'activity' | 'library' | 'calendar' | 'project' | 'funding' | 'workspace' | 'studio' | 'pitches' | 'google' | 'original-ash'>('home');
  const [libraryOpened, setLibraryOpened] = useState(false);
  const [workspaceOpened, setWorkspaceOpened] = useState(false);
  const [studioOpened, setStudioOpened] = useState(false);
  const [studioMode, setStudioMode] = useState<'production' | 'pitches'>('production');
  const [workspaceTab, setWorkspaceTab] = useState<AshWorkspaceTab>('tasks');
  const [workspaceProjectId, setWorkspaceProjectId] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [folderId, setFolderId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const search = useDeferredValue(query.trim().toLocaleLowerCase());
  const [folderLimit, setFolderLimit] = useState(6);
  const [chatLimit, setChatLimit] = useState(8);
  const [chatContext, setChatContext] = useState<ChatContext>({ scope: 'home' });
  const [starBusy, setStarBusy] = useState<string | null>(null);
  const [starError, setStarError] = useState('');
  const [folderBusy, setFolderBusy] = useState(false);
  const [movingChat, setMovingChat] = useState<AshHomeConversation | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [folderError, setFolderError] = useState('');
  const [folderNeedsRefresh, setFolderNeedsRefresh] = useState(false);
  const [notice, setNotice] = useState('');
  const [clock, setClock] = useState(() => new Date());
  const [ashVisible, setAshVisible] = useState(false);
  const content = useRef<HTMLElement>(null);
  const ashPanel = useRef<HTMLElement>(null);
  const accountMenu = useRef<HTMLDetailsElement>(null);
  const alive = useRef(false);
  const fetchController = useRef<AbortController | null>(null);
  const starController = useRef<AbortController | null>(null);
  const folderController = useRef<AbortController | null>(null);
  const folderUncertain = useRef(false);
  const pendingFolder = useRef<AshHomeFolderRequest | null>(null);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const recordsChanged = useRef(onRecordsChanged); recordsChanged.current = onRecordsChanged;
  const projects = useMemo(() => orderHomeProjects(inventory?.projects ?? []), [inventory?.projects]);
  const chats = inventory?.chats ?? [];
  const folderLayout: AshHomeFolderLayout = inventory?.folderLayout ?? { revision: 0, folders: [], placements: [], conversations: [] };
  const inArchive = folderIsArchived(folderLayout, folderId);
  const matchedFolders = search ? folderLayout.folders.filter(folder => folder.name.toLocaleLowerCase().includes(search) && (inArchive ? folderIsArchived(folderLayout, folder.id) : folder.disposition === 'archived' || !folderIsArchived(folderLayout, folder.id))) : folderLayout.folders;
  const project = projects.find(value => value.id === projectId);
  const projectArchived = !!project && entryIsArchived(folderLayout, { kind: 'project', id: project.id });
  const matchedProjects = search ? projects.filter(p => `${p.title}\n${p.body}\n${p.nextAction}`.toLocaleLowerCase().includes(search) && entryIsArchived(folderLayout, { kind: 'project', id: p.id }) === inArchive) : projects;
  const activeChats = chats.filter(chat => !homeConversationIsArchived(folderLayout, chat, projects));
  const matchedChats = chats.filter(chat => homeConversationIsArchived(folderLayout, chat, projects) === inArchive && (!search || `${chat.title}\n${chat.summary}`.toLocaleLowerCase().includes(search)));
  const stars = activeChats.filter(chat => chat.starred);
  const projectChats = project ? chats.filter(chat => chat.projectIds.includes(project.id)) : [];
  const displayName = inventory?.displayName || state?.snapshot?.settings.displayName || 'Joel';
  const firstName = displayName.trim().split(/\s+/)[0];
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' }).format(clock));
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  const loadInventory = useCallback(async (quiet = false) => {
    if (!sourceOrigin || mutating.current) return;
    const current = ++sequence.current;
    fetchController.current?.abort();
    const controller = new AbortController(); fetchController.current = controller;
    if (!quiet) setInventoryLoading(true);
    try {
      const value = await request<AshHomeView>(`/api/daybook/home?${new URLSearchParams({ sourceOrigin })}`, { signal: controller.signal });
      if (!alive.current || controller.signal.aborted || current !== sequence.current) return;
      if (value.sourceOrigin !== sourceOrigin || !Array.isArray(value.projects) || !Array.isArray(value.chats)) throw new Error('The project view could not be matched to this workspace.');
      setInventory(value); setInventoryError('');
      try {
        pendingFolder.current = readFolderPending(window.localStorage, sourceOrigin);
        folderUncertain.current = !!pendingFolder.current; setFolderNeedsRefresh(!!pendingFolder.current);
        if (pendingFolder.current) setFolderError('A previous folder change has not been confirmed. Check the saved change before making another.');
      } catch { folderUncertain.current = true; setFolderNeedsRefresh(true); setFolderError('Ash cannot read the saved folder-change receipt. Folder changes are paused until storage is available.'); }
    } catch (failure) {
      if (!alive.current || controller.signal.aborted || current !== sequence.current) return;
      setInventoryError(failure instanceof Error ? failure.message : 'The saved project view could not be loaded.');
    } finally { if (alive.current && current === sequence.current) setInventoryLoading(false); }
  }, [sourceOrigin]);

  useEffect(() => {
    alive.current = true;
    void loadInventory();
    const poll = () => { if (document.visibilityState !== 'hidden') void loadInventory(true); };
    const timer = setInterval(poll, 30_000);
    window.addEventListener('focus', poll); window.addEventListener('online', poll); document.addEventListener('visibilitychange', poll);
    return () => { alive.current = false; ++sequence.current; fetchController.current?.abort(); starController.current?.abort(); folderController.current?.abort(); clearInterval(timer); window.removeEventListener('focus', poll); window.removeEventListener('online', poll); document.removeEventListener('visibilitychange', poll); };
  }, [loadInventory]);
  useEffect(() => { if (alive.current) void loadInventory(true); }, [state?.fetchedAt, state?.generatedAt, loadInventory]);
  useEffect(() => watchAshWorkspaceRefresh(sourceOrigin, async () => {
    recordsChanged.current();
    window.dispatchEvent(new Event('ash-memory-updated'));
    await loadInventory(true);
  }, { paused: () => mutating.current }), [sourceOrigin, loadInventory]);
  useEffect(() => { const timer = setInterval(() => setClock(new Date()), 60_000); return () => clearInterval(timer); }, []);
  useEffect(() => { setFolderLimit(6); setChatLimit(8); }, [search, view, projectId, folderId]);
  useEffect(() => { if (folderId && inventory && !inventory.folderLayout.folders.some(folder => folder.id === folderId)) setFolderId(null); }, [folderId, inventory]);
  useEffect(() => {
    if (!ashPanel.current) return;
    const observer = new IntersectionObserver(entries => setAshVisible(entries[0]?.isIntersecting ?? false));
    observer.observe(ashPanel.current);
    return () => observer.disconnect();
  }, [sourceOrigin]);

  function navigate(next: 'home' | 'activity' | 'library' | 'calendar' | 'project' | 'funding' | 'studio' | 'pitches' | 'google' | 'original-ash', id: string | null = null) {
    if (next === 'library') setLibraryOpened(true);
    if (next === 'studio' || next === 'pitches') { setStudioOpened(true); setStudioMode(next === 'studio' ? 'production' : 'pitches'); }
    setView(next); setProjectId(id); setQuery(''); if (next === 'home') setFolderId(null);
    requestAnimationFrame(() => { content.current?.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'instant' }); });
  }
  function openOriginalAsh() {
    if (desktopAccess) {
      window.open('/desktop/original-ash', '_blank', 'noopener,noreferrer');
      return;
    }
    navigate('original-ash');
  }
  function openTools(tab: AshWorkspaceTab, id?: string) {
    setWorkspaceOpened(true); setWorkspaceTab(tab); setWorkspaceProjectId(id ?? null); setView('workspace'); setQuery('');
    if (accountMenu.current) accountMenu.current.open = false;
    requestAnimationFrame(() => { content.current?.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'instant' }); });
  }
  function openFolder(id: string | null) {
    setFolderId(id); setView('home'); setProjectId(null); setQuery('');
    requestAnimationFrame(() => { content.current?.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'instant' }); });
  }
  async function sendFolderChange(payload: AshHomeFolderRequest, recovering = false): Promise<string | null> {
    if (mutating.current || payload.sourceOrigin !== sourceOrigin) return 'Wait for the current folder change to finish.';
    try { saveFolderPending(window.localStorage, payload); }
    catch {
      folderUncertain.current = true; setFolderNeedsRefresh(true);
      const message = 'Ash could not save the folder-change receipt. No new change was sent. Check the saved change before continuing.';
      setFolderError(message); return message;
    }
    pendingFolder.current = payload; mutating.current = true; ++sequence.current; fetchController.current?.abort(); setInventoryLoading(false);
    setFolderBusy(true); setFolderError('');
    const controller = new AbortController(); folderController.current = controller;
    try {
      const layout = await request<AshHomeFolderLayout>('/api/daybook/home/folders', { method: 'POST', body: JSON.stringify(payload), signal: controller.signal });
      if (!alive.current || controller.signal.aborted) return 'The folder change could not be confirmed. Check the saved change before trying again.';
      if (!Number.isInteger(layout.revision) || !Array.isArray(layout.folders) || !Array.isArray(layout.placements) || !Array.isArray(layout.conversations)) throw new Error('The folder change could not be confirmed.');
      clearFolderPending(window.localStorage, payload.sourceOrigin, payload.requestId); pendingFolder.current = null;
      // A replay can return an earlier accepted revision. Keep writes paused until a fresh inventory arrives.
      folderUncertain.current = true; setFolderNeedsRefresh(true);
      if (!recovering) setInventory(value => value?.sourceOrigin === sourceOrigin ? { ...value, folderLayout: layout } : value);
      setNotice(payload.command.type === 'archive' ? 'Saved in Archive. You can restore it from there.' : payload.command.type === 'restore' ? 'Restored to Home.' : 'Your folder change is saved.');
      if (payload.command.type === 'create') openFolder(payload.command.id);
      return null;
    } catch (failure) {
      const definite = failure instanceof RequestError && folderRejectionIsDefinitive(failure.status, recovering);
      if (definite) {
        try { clearFolderPending(window.localStorage, payload.sourceOrigin, payload.requestId); pendingFolder.current = null; } catch { /* Preserve recovery until storage works. */ }
      }
      const message = failure instanceof Error ? failure.message : 'The folder change could not be confirmed.';
      folderUncertain.current = true;
      if (alive.current) { setFolderNeedsRefresh(true); setFolderError(pendingFolder.current ? `${message} Check the saved change before making another.` : `${message} The saved layout is being refreshed.`); }
      return message;
    } finally {
      mutating.current = false;
      if (alive.current) { setFolderBusy(false); void loadInventory(true); }
    }
  }
  async function changeFolder(command: AshHomeFolderCommand): Promise<string | null> {
    if (!sourceOrigin || !inventory || mutating.current || folderUncertain.current) return 'Wait for the saved folder layout to finish loading.';
    return sendFolderChange({ sourceOrigin, expectedRevision: inventory.folderLayout.revision, requestId: crypto.randomUUID(), command });
  }
  async function checkFolderChange() {
    if (!sourceOrigin || mutating.current) return;
    try {
      const pending = readFolderPending(window.localStorage, sourceOrigin);
      if (pending) await sendFolderChange(pending, true); else await loadInventory();
    } catch { setFolderError('Ash cannot read the saved folder-change receipt. Close and reopen Ash after local storage is available.'); }
  }
  function showAsh() {
    ashPanel.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
    ashPanel.current?.focus({ preventScroll: true });
  }
  function chooseContext(next: ChatContext) {
    setChatContext(next);
    setNotice('Your draft stays with its conversation.');
    requestAnimationFrame(showAsh);
  }
  function openAshChat(chat: AshHomeConversation) {
    if (!chat.available) return;
    if (chat.historyId) { setHistoryId(chat.historyId); return; }
    if (chat.kind === 'ash-home') chooseContext({ scope: 'home' });
    else if (chat.kind === 'ash-project' && chat.projectId) {
      const target = projects.find(p => p.id === chat.projectId);
      chooseContext({ scope: 'project', projectId: chat.projectId, title: target?.title || chat.title });
    }
  }
  async function toggleStar(chat: AshHomeConversation) {
    if (!sourceOrigin || mutating.current) return;
    mutating.current = true; ++sequence.current; fetchController.current?.abort();
    setStarBusy(chat.key); setStarError('');
    const controller = new AbortController(); starController.current = controller;
    try {
      const result = await request<{ chatKey: string; starred: boolean }>('/api/daybook/home/stars', { method: 'POST', body: JSON.stringify({ sourceOrigin, chatKey: chat.key, starred: !chat.starred }), signal: controller.signal });
      if (!alive.current || controller.signal.aborted) return;
      if (result.chatKey !== chat.key || result.starred !== !chat.starred) throw new Error('The star change could not be confirmed.');
      setInventory(value => value?.sourceOrigin === sourceOrigin ? { ...value, chats: value.chats.map(row => row.key === result.chatKey ? { ...row, starred: result.starred } : row) } : value);
      setNotice(result.starred ? homeConversationIsArchived(folderLayout, chat, projects) ? 'Star saved. It returns to Home when this work is restored.' : 'Starred in Ash. Find this conversation on Home.' : 'Star removed. The conversation is still available.');
    } catch (failure) {
      if (alive.current && !controller.signal.aborted) setStarError(failure instanceof Error ? failure.message : 'The star change could not be confirmed. Reload the saved view to check.');
    } finally { mutating.current = false; if (alive.current) { setStarBusy(null); setInventoryLoading(false); void loadInventory(true); } }
  }
  function heading(title: string, count?: number, aside?: string, starred = false) {
    return <div className="home-section-heading"><div className="home-section-title">{starred && <Star size={21} aria-hidden="true" />}<h2>{title}</h2>{count !== undefined && <span className="home-count">{count}</span>}</div>{aside && <p>{aside}</p>}</div>;
  }
  function folders() {
    return <AshHomeFolders layout={folderLayout} projects={projects} chats={chats} parentId={folderId} search={search} busy={folderBusy} recovering={folderNeedsRefresh} disabled={!sourceOrigin || !inventory || !inventory.available || !!starBusy || folderNeedsRefresh} limit={folderLimit} loading={loading || inventoryLoading} onLimit={setFolderLimit} onOpenFolder={openFolder} onOpenProject={id => navigate('project', id)} onOpenChat={openAshChat} onCommand={changeFolder} />;
  }
  function chatList(list: AshHomeConversation[], limit = chatLimit) {
    return <><div className="home-chat-list">{list.slice(0, limit).map(chat => {
      const href = homeChatHref(chat);
      const original = chat.kind === 'catalog' && !chat.historyId;
      const label = chat.historyId ? 'Read saved conversation in Ash' : original ? `Open in ${chat.source === 'codex' ? 'Codex' : 'ChatGPT'}` : 'Continue in Ash';
      const projectName = chat.projectIds.map(id => projects.find(p => p.id === id)?.title).filter(Boolean).join(' · ');
      const row = <><span className="home-chat-symbol"><MessageCircle size={22} aria-hidden="true" /></span><span className="home-chat-copy"><span className="home-chat-name">{chat.title}</span><span className="home-chat-meta">{projectName || (chat.kind === 'ash-home' ? 'All projects' : 'Connected conversation')}<span aria-hidden="true">·</span>{chat.available ? label : 'Currently unavailable'}{original && <ExternalLink size={12} aria-hidden="true" />}</span></span><span className="home-chat-time">{dateText(chat.updatedAt, timezone)}</span></>;
      return <div className="home-chat-row" key={chat.key}>{original && href && chat.available ? <a className="home-chat-open" href={href} target="_blank" rel="noreferrer" aria-label={`${chat.title} — ${label}`}>{row}</a> : <button className="home-chat-open" disabled={!chat.available || original} onClick={() => openAshChat(chat)}>{row}</button>}<button className="home-chat-move" disabled={!!starBusy || folderBusy || folderNeedsRefresh || !inventory?.available} aria-label={`Move ${chat.title} to a folder`} title="Move to a folder" onClick={() => setMovingChat(chat)}><MoveRight size={18} /></button><button className={`home-star ${chat.starred ? 'is-starred' : ''}`} disabled={!!starBusy || folderBusy || (!chat.available && !chat.starred)} onClick={() => void toggleStar(chat)} aria-pressed={chat.starred} aria-label={`${chat.starred ? 'Unstar' : 'Star'} ${chat.title}`}>{starBusy === chat.key ? <LoaderCircle className="spin" size={21} /> : <Star size={21} />}</button></div>;
    })}</div>{list.length > limit && <button className="home-text-action" onClick={() => setChatLimit(value => value + 12)}>Show more conversations ({list.length - limit} remaining)<ArrowRight size={16} /></button>}</>;
  }
  const currentChatProject = chatContext.scope === 'project' ? projects.find(p => p.id === chatContext.projectId) : null;
  const hasSavedProjectChat = chatContext.scope === 'project' && chats.some(chat => chat.kind === 'ash-project' && chat.projectId === chatContext.projectId && chat.available);
  const browseProject = view === 'workspace' && workspaceProjectId ? projects.find(value => value.id === workspaceProjectId) : view === 'project' ? project : null;
  const contextMatchesBrowse = browseProject ? chatContext.scope === 'project' && chatContext.projectId === browseProject.id : chatContext.scope === 'home';
  const problem = error || inventoryError || statusError || state?.lastError || inventory?.lastError;
  const savedAt = inventory?.fetchedAt || state?.fetchedAt;

  return <div className="ash-home">
    {historyId && sourceOrigin && <AshHistoryReader key={historyId} id={historyId} sourceOrigin={sourceOrigin} onClose={() => setHistoryId(null)} />}
    <header className="home-topbar"><div className="home-topbar-inner"><button className="home-brand" onClick={() => navigate('home')} aria-label="Ash Home"><span className="home-brand-mark">A</span>ASH</button><nav className="home-nav" aria-label="Main navigation"><button className={(view === 'home' || view === 'project') ? 'active' : ''} aria-current={(view === 'home' || view === 'project') ? 'page' : undefined} onClick={() => navigate('home')}><House size={22} />Home</button><button className={view === 'library' ? 'active' : ''} aria-current={view === 'library' ? 'page' : undefined} onClick={() => navigate('library')}><LayoutGrid size={22} />Projects</button><button className={view === 'calendar' ? 'active' : ''} aria-current={view === 'calendar' ? 'page' : undefined} onClick={() => navigate('calendar')}><CalendarDays size={22} />Calendar</button><button className={view === 'workspace' && workspaceTab === 'meetings' ? 'active' : ''} aria-current={view === 'workspace' && workspaceTab === 'meetings' ? 'page' : undefined} onClick={() => openTools('meetings')}><Mic size={22} />Meetings</button><button className={view === 'funding' ? 'active' : ''} aria-current={view === 'funding' ? 'page' : undefined} onClick={() => navigate('funding')}><ChartNoAxesCombined size={22} />Funding</button><button className={view === 'google' ? 'active' : ''} aria-current={view === 'google' ? 'page' : undefined} onClick={() => navigate('google')}><Cloud size={21} />Google</button><button className={view === 'studio' ? 'active' : ''} aria-current={view === 'studio' ? 'page' : undefined} onClick={() => navigate('studio')}><Gamepad2 size={21} />Studio Ops</button><button className={view === 'pitches' ? 'active' : ''} aria-current={view === 'pitches' ? 'page' : undefined} onClick={() => navigate('pitches')}><Lightbulb size={21} />Pitches</button><button className={`home-dot-nav ${view === 'original-ash' ? 'active' : ''}`} aria-current={view === 'original-ash' ? 'page' : undefined} onClick={openOriginalAsh}><Sparkles size={21} />Ash · your dot</button>{desktopAccess && <button className={view === 'activity' ? 'active' : ''} aria-current={view === 'activity' ? 'page' : undefined} onClick={() => navigate('activity')}><ChartNoAxesCombined size={22} />Activity</button>}</nav><div className={`home-topbar-tools ${view === 'workspace' ? 'is-workspace' : ''}`}>{(view === 'home' || view === 'project' || view === 'funding') && <div className="home-search"><Search size={22} aria-hidden="true" /><label className="home-sr" htmlFor="ash-home-search">{view === 'funding' ? 'Find a funding organization, person or next action' : 'Find a project or conversation'}</label><input id="ash-home-search" type="search" placeholder={view === 'funding' ? 'Find an organization or person…' : 'Find a project or conversation…'} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setQuery(''); }} />{query && <button aria-label="Clear search" onClick={() => setQuery('')}><X size={17} /></button>}</div>}<button className={`home-workspace-link ${view === 'workspace' ? 'active' : ''}`} aria-label="Workspace" aria-current={view === 'workspace' ? 'page' : undefined} onClick={() => openTools(workspaceTab, workspaceProjectId ?? undefined)}><LayoutGrid size={19} />Workspace</button><details ref={accountMenu} className="home-account"><summary aria-label="Your profile and settings"><span>{displayName.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase() || 'J'}</span></summary><div><button onClick={() => openTools('memory')}><BookOpen size={17} />Memory</button><button onClick={() => openTools('notes')}><BookOpen size={17} />Saved notes</button><button onClick={() => onOpenWorkspace(undefined, 'connections')}><Settings2 size={17} />Connections (classic)</button>{!desktopAccess && <button disabled={authBusy} onClick={onLogout}><LogOut size={17} />Sign out</button>}</div></details></div></div></header>
    <div className="home-shell">{view !== 'funding' && !(view === 'workspace' && workspaceTab === 'meetings') && <div className={`home-source-bar ${problem ? 'has-error' : ''}`}><span role={problem ? 'status' : undefined}>{problem || (state?.stale || inventory?.stale ? 'Showing your saved workspace. Updates may be delayed.' : savedAt ? `Updated ${dateText(savedAt, timezone, true)}` : 'Opening your workspace…')}</span><div><button onClick={() => { onRefresh(); void loadInventory(); }} disabled={loading || refreshing || inventoryLoading || !state?.configured}>{refreshing || inventoryLoading ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}{refreshing ? 'Refreshing…' : 'Refresh'}</button>{problem && <button onClick={() => onOpenWorkspace(undefined, 'connections')}>Check connection</button>}</div></div>}
      <main ref={content} tabIndex={-1} className="home-content" aria-label="Ash workspace">
        {folderError && <div className="home-error" role="alert"><p>{folderError}</p><button disabled={folderBusy} onClick={() => void checkFolderChange()}>Check saved change</button></div>}
        {view === 'activity' ? <AshCliActivity feed={cliActivity} /> : view === 'workspace' || view === 'library' ? null : view === 'original-ash' ? <AshOriginal desktopAccess={desktopAccess} onWorkspaceAssistant={showAsh} onMemory={() => openTools('memory')} /> : view === 'google' ? <AshGoogleServices state={state} timezone={timezone} onConnections={() => onOpenWorkspace(undefined, 'connections')} /> : (view === 'studio' || view === 'pitches') ? null : view === 'funding' ? <AshFundingBoard query={query} onClearQuery={() => setQuery('')} snapshot={state?.snapshot ?? null} /> : search ? <><section className="home-intro"><p className="home-eyebrow">Find your place</p><h1>Results for “{query.trim()}”</h1><p>{matchedFolders.length} folders · {matchedProjects.length} projects · {matchedChats.length} conversations</p></section>{folders()}{matchedChats.length > 0 && <section className="home-section">{heading('Conversations', matchedChats.length)}{chatList(matchedChats)}</section>}{!matchedProjects.length && !matchedFolders.length && !matchedChats.length && <Empty title="Nothing here by that name">Try a project title, a conversation or a word you remember.</Empty>}</> : view === 'calendar' ? <AshCalendar snapshot={state?.snapshot ?? null} timezone={timezone} onOpenTasks={id => openTools('tasks', id)} /> : view === 'project' ? <>{project ? <><nav className="home-breadcrumb" aria-label="Project location"><button onClick={() => openFolder(null)}>Home</button>{folderBreadcrumbs(folderLayout, folderLayout.placements.find(value => value.projectId === project.id)?.parentId ?? null).map(folder => <span key={folder.id}><ChevronRight size={15} /><button onClick={() => openFolder(folder.id)}>{folder.name}</button></span>)}<ChevronRight size={15} /><span>{project.title}</span></nav><section className="home-project-header"><FolderArt id={project.id} /><div><h1>{project.title}</h1>{projectArchived && <span className="home-project-state">Archived in Ash</span>}<p>{clipped(homeProjectDescription(project, false), 350)}</p>{project.catalogId && <p className="home-project-caveat">{project.sourceMissing ? 'The original source is currently unavailable. This is a saved project reference.' : project.needsReview ? 'This connected project’s context has not been reviewed yet. Its saved summary may be historical.' : 'Connected project reference. Open an original conversation for its full discussion.'}</p>}</div></section>{project.nextAction && <section className="home-next-step"><span className="home-eyebrow">Saved next step</span><p>{project.nextAction}</p><button onClick={() => openTools('tasks', project.id)}>Review tasks<ArrowRight size={16} /></button></section>}<section className="home-section">{heading('Conversations', projectChats.length, projectArchived ? 'Saved stars return to Home when this work is restored' : 'Stars keep them on Home')}<p className="home-history-coverage">History is not yet verified complete. {projectChats.filter(chat => chat.kind === 'catalog').length} original chat links · {projectChats.filter(chat => chat.historyId).length} saved transcripts. Older chats and missing project links may still need importing.</p>{projectChats.length ? chatList(projectChats) : <Empty title="This project’s history hasn’t arrived yet">The project is connected, but its older conversations still need to be imported and matched. This does not mean the original project is empty.</Empty>}</section><div className="home-project-actions"><button className="home-text-action" disabled={folderBusy || folderNeedsRefresh || !inventory?.available} onClick={() => void changeFolder({ type: projectArchived ? 'restore' : 'archive', entry: { kind: 'project', id: project.id } })}>{projectArchived ? <Undo2 size={18} /> : <Archive size={18} />}{projectArchived ? 'Restore to Home' : 'Archive project'}</button><button className="home-primary-action" onClick={() => chooseContext({ scope: 'project', projectId: project.id, title: project.title })}><Sparkles size={18} />Think this through with Ash</button><button className="home-text-action" onClick={() => onOpenWorkspace(project.id)}>Project details (classic)<ArrowRight size={16} /></button><button className="home-text-action" onClick={() => openTools('organize', project.id)}>Organize with Ash<ArrowRight size={16} /></button></div></> : <Empty title="This project is no longer in the current saved view">Return Home or refresh your workspace. Its previous conversation has not been retargeted.</Empty>}</> : <><section className="home-intro"><div className="home-intro-top"><span>{new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'long', month: 'long', day: 'numeric' }).format(clock)}</span><span><LayoutGrid size={17} />{folderId ? 'Your folders' : 'All projects'}</span></div><h1>{folderId ? folderLayout.folders.find(folder => folder.id === folderId)?.name || 'Your folders' : `${greeting}, ${firstName}.`}</h1><p>{folderId ? 'Related ideas, together in one place.' : 'Your ideas are here when you’re ready.'}</p></section>{!folderId && <button className="home-primary-action" style={{ marginBottom: 24 }} onClick={() => navigate('library')}><Star size={18} />Open project library<ArrowRight size={17} /></button>}{folders()}{!folderId && <><section className="home-section">{heading('Starred conversations', stars.length, 'Keep the useful ones close', true)}{stars.length ? chatList(stars) : <Empty title="Keep a conversation close">Open a folder and tap the star beside a conversation. Your choices stay saved in Ash.</Empty>}</section><section className="home-section">{heading('Conversations', activeChats.length, 'Pick up a thread or start with Ash')}{activeChats.length ? chatList(activeChats) : <Empty title="Start with what’s on your mind">Talk to Ash about your projects or the next thing you’d like to organize.</Empty>}</section></>}</>}
        
        {libraryOpened && <div hidden={view !== 'library'}><AshProjectLibrary key={sourceOrigin} inventory={inventory} active={view === 'library'} onOpenProject={id => navigate('project', id)} onEditProject={id => onOpenWorkspace(id)} onOpenFolder={openFolder} /></div>}
        {studioOpened && <div hidden={view !== 'studio' && view !== 'pitches'}><AshStudioBoard inventory={inventory} mode={studioMode} onOpenProject={id => navigate('project', id)} onOpenTasks={id => openTools('tasks', id)} /></div>}
        {workspaceOpened && <div className="home-retained-workspace" hidden={view !== 'workspace'}>
          <AshWorkspaceTools snapshot={state?.snapshot ?? null} sourceOrigin={sourceOrigin} timezone={timezone} now={clock}
            tab={workspaceTab} projectId={workspaceProjectId} onTabChange={setWorkspaceTab}
            onClearProject={() => openTools(workspaceTab)} onOpenProject={id => navigate('project', id)}
            onOrganize={id => openTools('organize', id)} onRecordsChanged={onRecordsChanged}
            onConnections={() => onOpenWorkspace(undefined, 'connections')} onOpenMeetings={() => openTools('meetings')} />
        </div>}
        {starError && <div className="home-error" role="alert"><p>{starError}</p><button onClick={() => void loadInventory()}>Check saved stars</button></div>}
        {(view === 'home' || view === 'project') && <p className="home-quiet-note"><Leaf size={18} aria-hidden="true" />Pick a folder, return to a conversation, or start with Ash.</p>}
      </main>
      <aside ref={ashPanel} tabIndex={-1} className="home-ash-panel" id="ash-home-conversation" aria-label="Workspace assistant"><div className="home-assistant-identity">Workspace assistant · separate from your ChatGPT dot. <button onClick={openOriginalAsh}>Open your original Ash</button></div><div className="home-ash-scope"><span><Sparkles size={20} />{chatContext.scope === 'home' ? 'All projects' : chatContext.title}</span>{chatContext.scope === 'project' && <button onClick={() => chooseContext({ scope: 'home' })}>Switch to all projects</button>}<button onClick={() => openTools('organize', chatContext.scope === 'project' ? chatContext.projectId : undefined)}>Organize with Ash<ArrowRight size={15} /></button></div>{!contextMatchesBrowse && <div className="home-context-offer"><p>You’re browsing {view === 'funding' ? 'funding' : browseProject ? browseProject.title : view === 'workspace' ? 'Workspace' : 'all projects'}. This conversation still belongs to {chatContext.scope === 'home' ? 'all projects' : chatContext.title}.</p><button onClick={() => chooseContext(browseProject ? { scope: 'project', projectId: browseProject.id, title: browseProject.title } : { scope: 'home' })}>Use {browseProject ? 'this project’s' : 'all-projects'} context</button></div>}{sourceOrigin && state?.snapshot && (chatContext.scope === 'home' || currentChatProject || hasSavedProjectChat) ? <AshProjectChat projectId={chatContext.scope === 'home' ? 'home' : chatContext.projectId} projectTitle={chatContext.scope === 'home' ? 'all your projects' : chatContext.title} linkedCount={chatContext.scope === 'project' ? state.snapshot.items.filter(item => item.projectId === chatContext.projectId).length : 0} source="daybook" sourceOrigin={sourceOrigin} scope={chatContext.scope} /> : <Empty title={chatContext.scope === 'project' ? 'This project needs checking' : 'Your saved context is not ready yet'}>Open Workspace to check the connection. Your saved draft stays with its original conversation.</Empty>}</aside>
      <footer className="home-footer"><p>{inventory?.coverage || 'ASH brings your saved projects, memory and supported connections together.'}</p><div><button onClick={() => openTools('memory')}><BookOpen size={16} />Memory</button><button onClick={() => onOpenWorkspace(undefined, 'connections')}><Settings2 size={16} />Connections (classic)</button><button onClick={() => openTools(workspaceTab, workspaceProjectId ?? undefined)}>Open Workspace<ArrowRight size={16} /></button></div></footer>
    </div>
    {!ashVisible && view !== 'original-ash' && <button className="home-floating-ash" onClick={openOriginalAsh}><Sparkles size={21} />Your Ash</button>}
    <AshHomeChatMove chat={movingChat} layout={folderLayout} busy={folderBusy} recovering={folderNeedsRefresh} disabled={!!starBusy || folderNeedsRefresh || !inventory?.available} onClose={() => setMovingChat(null)} onCommand={changeFolder} />
    <div className="home-sr" role="status" aria-live="polite">{notice}</div>
  </div>;
}
