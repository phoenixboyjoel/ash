'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowRight, Folder, FolderPlus, Library, Plus, RefreshCw, Search, Sparkles, Star, Tv, X } from 'lucide-react';
import type { AshHomeProject, AshHomeView } from '@/lib/ash-home-types';
import { entryIsArchived } from '@/lib/ash-home-folder-view';
import { homeProjectDescription } from '@/lib/ash-home-view';
import { clearLibraryPending, emptyLibrary, libraryStateSchema, readLibraryPending, saveLibraryPending, type AshLibraryCommand, type AshLibraryRequest, type AshLibraryState } from '@/lib/ash-library-types';
import { request, RequestError } from '@/lib/daybook-request';
import styles from './ash-project-library.module.css';
import AshYouTubeChannels from './ash-youtube-channels';
import { watchAshWorkspaceRefresh } from '@/lib/ash-workspace-refresh';

const statusLabel: Record<string, string> = { open: 'Active', waiting: 'Waiting', someday: 'Someday', done: 'Complete', archived: 'Archived' };
function useLibrary(origin: string | null, active: boolean) {
  const [value, setValue] = useState<AshLibraryState | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [locked, setLocked] = useState(false), [refreshed, setRefreshed] = useState('');
  const alive = useRef(true), working = useRef(false), sequence = useRef(0), pending = useRef<AshLibraryRequest | null>(null);
  const load = useCallback(async (keepError = false) => {
    if (!origin || working.current) return;
    const ticket = ++sequence.current;
    try {
      const saved = libraryStateSchema.parse(await request(`/api/daybook/home/library?${new URLSearchParams({ sourceOrigin: origin })}`));
      if (!alive.current || ticket !== sequence.current) return;
      setValue(saved); setRefreshed(new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
      pending.current = readLibraryPending(window.localStorage, origin); setLocked(!!pending.current);
      if (pending.current) setError('A library change has not been confirmed. Check the saved change before editing again.');
      else if (!keepError) setError('');
    } catch (failure) { if (alive.current && ticket === sequence.current) { setLocked(true); setError(failure instanceof RequestError ? failure.message : 'Library organization could not be read. Saved data has been kept.'); } }
  }, [origin]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; sequence.current++; }; }, []);
  useEffect(() => {
    if (!active) return;
    void load();
    const refresh = () => { if (document.visibilityState !== 'hidden') void load(); };
    const timer = setInterval(refresh, 30000); window.addEventListener('focus', refresh); window.addEventListener('online', refresh);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); window.removeEventListener('online', refresh); };
  }, [active, load]);
  useEffect(() => watchAshWorkspaceRefresh(origin, () => load(), { paused: () => working.current }), [origin, load]);
  async function send(payload: AshLibraryRequest, recovering = false): Promise<boolean> {
    if (!origin || working.current || payload.sourceOrigin !== origin) return false;
    try { saveLibraryPending(window.localStorage, payload); }
    catch { setLocked(true); setError('The library change could not be recorded. Nothing new was sent. Check saved change before continuing.'); return false; }
    working.current = true; sequence.current++; pending.current = payload; setBusy(true); setLocked(true); setError('');
    let success = false;
    try {
      const saved = libraryStateSchema.parse(await request('/api/daybook/home/library', { method: 'POST', body: JSON.stringify(payload) }));
      clearLibraryPending(window.localStorage, payload); pending.current = null;
      if (alive.current) { setValue(current => current && current.revision > saved.revision ? current : saved); setLocked(false); }
      success = true;
    } catch (failure) {
      if (!recovering && failure instanceof RequestError && [400, 404, 409, 422].includes(failure.status)) {
        try { clearLibraryPending(window.localStorage, payload); pending.current = null; } catch { /* Keep recovery available. */ }
      }
      if (alive.current) setError(`${failure instanceof RequestError ? failure.message : 'The save could not be confirmed.'}${pending.current ? ' Check saved change before continuing.' : ''}`);
    } finally {
      working.current = false;
      if (alive.current) { setBusy(false); await load(!success); }
    }
    return success;
  }
  async function change(command: AshLibraryCommand) {
    if (!origin || !value || locked || working.current) return false;
    return send({ sourceOrigin: origin, expectedRevision: value.revision, requestId: crypto.randomUUID(), command });
  }
  async function recover() {
    if (!origin) return;
    try { const saved = readLibraryPending(window.localStorage, origin); if (saved) await send(saved, true); else await load(); }
    catch { setError('The saved change cannot be read. It has been kept; no new change was sent.'); }
  }
  return { value: value ?? emptyLibrary(), ready: value !== null && !locked && !busy, busy, error, refreshed, change, reload: () => load(), recover };
}
function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const el = ref.current; el?.showModal(); return () => el?.close(); }, []);
  return <dialog ref={ref} className={styles.dialog} aria-label={title} onCancel={onClose}><header className={styles.dialogHead}><h2>{title}</h2><button type="button" aria-label="Close dialog" onClick={onClose}><X size={21} /></button></header>{children}</dialog>;
}
function artStyle(project: AshHomeProject): CSSProperties {
  let hash = 0; for (const char of project.id) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  const colors = [[188, 216], [24, 351], [267, 222], [151, 196], [348, 26], [42, 172], [210, 260]][Math.abs(hash) % 7];
  const longest = Math.max(...project.title.split(/\s+/).map(word => word.length), 1);
  return { '--cover-hue': colors[0], '--cover-accent': colors[1], '--cover-turn': `${hash % 35}deg`, '--cover-type-size': `${Math.min(15, 100 / longest)}cqw` } as CSSProperties;
}
function Cover({ project }: { project: AshHomeProject }) {
  return <div className={styles.coverArt} style={artStyle(project)} aria-hidden="true"><div className={styles.orbit} /><div className={styles.mountain} /><div className={styles.monolith} /><span className={styles.coverEdition}>{statusLabel[project.status]}</span><div className={styles.coverTitle}><span>YOUR ASH LIBRARY</span><strong>{project.title}</strong><i /></div><span className={styles.coverFoot}>{project.chatKeys.length} conversations</span></div>;
}
export default function AshProjectLibrary({ inventory, active, onOpenProject, onEditProject, onOpenFolder }: { inventory: AshHomeView | null; active: boolean; onOpenProject: (id: string) => void; onEditProject: (id: string) => void; onOpenFolder: (id: string) => void }) {
  const sourceOrigin = inventory?.sourceOrigin ?? null;
  const { value, ready, busy, error, refreshed, change, reload, recover } = useLibrary(sourceOrigin, active);
  const [shelf, setShelf] = useState('all'), [query, setQuery] = useState(''), [status, setStatus] = useState('all'), [sort, setSort] = useState('name');
  const [compact, setCompact] = useState(false), [selectedId, setSelectedId] = useState<string | null>(null), [managing, setManaging] = useState(false);
  const [newName, setNewName] = useState(''), [renameId, setRenameId] = useState<string | null>(null), [rename, setRename] = useState(''), [removeId, setRemoveId] = useState<string | null>(null);
  const projects = inventory?.projects ?? [];
  const archived = (project: AshHomeProject) => project.status === 'archived' || !!inventory && entryIsArchived(inventory.folderLayout, { kind: 'project', id: project.id });
  const visible = projects.filter(project => shelf === 'archive' ? archived(project) : !archived(project));
  const selected = projects.find(project => project.id === selectedId);
  const favorites = visible.filter(project => value.favorites.includes(project.id));
  const collection = value.collections.find(item => shelf === item.id);
  const inShelf = shelf === 'favorites' ? favorites : collection ? visible.filter(project => collection.projectIds.includes(project.id)) : visible;
  const filtered = inShelf.filter(project => (status === 'all' || status === project.status) &&
    `${project.title}\n${project.body}\n${project.nextAction}\n${value.collections.filter(item => item.projectIds.includes(project.id)).map(item => item.name).join(' ')}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((a, b) => (sort === 'updated' ? b.updatedAt.localeCompare(a.updatedAt) : sort === 'status' ? a.status.localeCompare(b.status) : 0) || a.title.localeCompare(b.title));
  const spotlight = shelf === 'all' && !query && status === 'all' ? favorites[0] : null;
  const disabled = !ready || !inventory?.available;
  function choose(value: string) { setShelf(value); setQuery(''); setStatus('all'); }
  async function create(event: React.FormEvent) { event.preventDefault(); if (await change({ type: 'create', id: crypto.randomUUID(), name: newName.trim() })) setNewName(''); }
  const warning = error && <div className={styles.warning} role="alert"><span>{error}</span><button type="button" onClick={() => void recover()} disabled={busy}>Check saved change</button></div>;
  const createForm = <form className={styles.newCollection} onSubmit={event => void create(event)}><label htmlFor="library-new-name">New collection</label><div><input id="library-new-name" maxLength={80} placeholder="e.g. Getting my attention" value={newName} onChange={event => setNewName(event.target.value)} /><button type="submit" aria-label="Create collection" disabled={disabled || !newName.trim()}><Plus size={18} /></button></div></form>;
  return <section className={styles.library} aria-label="Project library">
    <header className={styles.topbar}><div><span className={styles.eyebrow}>Make room for what matters</span><h2>Project library<span>{projects.length}</span></h2></div><button type="button" className={styles.subtleButton} onClick={() => void reload()} disabled={busy || !sourceOrigin}><RefreshCw size={16} />Refresh library</button></header>
    {warning}
    <div className={styles.layout}><aside className={styles.sidebar}><nav aria-label="Library shelves">
      <button type="button" aria-current={shelf === 'all' ? 'page' : undefined} onClick={() => choose('all')}><Library size={17} /><span>All projects</span><b>{projects.filter(project => !archived(project)).length}</b></button>
      <button type="button" aria-current={shelf === 'favorites' ? 'page' : undefined} onClick={() => choose('favorites')}><Star size={17} /><span>Favorites</span><b>{projects.filter(project => !archived(project) && value.favorites.includes(project.id)).length}</b></button>
      <button type="button" aria-current={shelf === 'youtube' ? 'page' : undefined} onClick={() => choose('youtube')}><Tv size={17} /><span>YouTube channels</span></button>
      <button type="button" aria-current={shelf === 'archive' ? 'page' : undefined} onClick={() => choose('archive')}><Folder size={17} /><span>Archived</span><b>{projects.filter(archived).length}</b></button>
    </nav><div className={styles.railHeading}><span>Collections</span><button type="button" aria-label="Manage collections" onClick={() => setManaging(true)}><FolderPlus size={17} /></button></div>
    <nav aria-label="Project collections">{value.collections.map(item => <button type="button" key={item.id} aria-current={shelf === item.id ? 'page' : undefined} onClick={() => choose(item.id)}><Folder size={16} /><span>{item.name}</span><b>{projects.filter(project => !archived(project) && item.projectIds.includes(project.id)).length}</b></button>)}</nav>
    {!value.collections.length && <p className={styles.railHint}>Your next obsession. Your long game. Group projects your way.</p>}
    <button type="button" className={styles.newCollectionButton} onClick={() => setManaging(true)} disabled={disabled}><Plus size={16} />New collection</button><p className={styles.storageNote}>{busy ? 'Saving…' : refreshed ? `Saved in this ASH workspace · checked ${refreshed}` : 'Loading saved organization…'}</p></aside>
    <div className={styles.main}>
      {shelf === 'youtube' ? <AshYouTubeChannels inventory={inventory} saved={value.channels} favorites={value.favorites} disabled={disabled} change={change} onOpenProject={onOpenProject} onOpenFolder={onOpenFolder} onOrganizeProject={setSelectedId} /> : <>
      {spotlight && <section className={styles.spotlight} style={artStyle(spotlight)} aria-label="Favorite spotlight"><div className={styles.spotlightArt}><Cover project={spotlight} /></div><div className={styles.spotlightCopy}><span className={styles.eyebrow}><Sparkles size={14} />In your favorites</span><h3>{spotlight.title}</h3><p>{spotlight.nextAction || homeProjectDescription(spotlight, false).slice(0, 220)}</p><div className={styles.actions}><button type="button" className={styles.primaryButton} onClick={() => onOpenProject(spotlight.id)}>Open project<ArrowRight size={16} /></button></div></div></section>}
      {shelf === 'favorites' && <div className={styles.shelfIntro}><Star size={23} /><div><span className={styles.eyebrow}>A little extra love</span><h3>The projects you want to come back to.</h3></div></div>}
      <div className={styles.toolbar}><div className={styles.shelfTitle}><h3>{shelf === 'favorites' ? 'Favorites' : shelf === 'archive' ? 'Archived projects' : collection?.name || 'All projects'}</h3><span aria-live="polite">{filtered.length} / {inShelf.length}</span></div><label className={styles.search}><Search size={16} /><input aria-label="Search library" type="search" placeholder="Find a project…" value={query} onChange={event => setQuery(event.target.value)} /></label><label className={styles.sort}><span>Sort by</span><select aria-label="Sort projects" value={sort} onChange={event => setSort(event.target.value)}><option value="name">Name</option><option value="updated">Recently updated</option><option value="status">Status</option></select></label></div>
      <div className={styles.filters}><select aria-label="Filter project status" value={status} onChange={event => setStatus(event.target.value)}><option value="all">All statuses</option>{Object.entries(statusLabel).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>{(query || status !== 'all') && <button type="button" onClick={() => { setQuery(''); setStatus('all'); }}>Clear filters<X size={13} /></button>}<button type="button" className={styles.density} aria-pressed={compact} onClick={() => setCompact(value => !value)}>Compact covers</button></div>
      {!inventory?.available && <p className={styles.warning}>Your saved projects are loading or unavailable. Use Home to check the workspace connection.</p>}
      <div className={styles.grid} data-compact={compact}>{filtered.map(project => <article key={project.id} className={styles.capsule} data-project-id={project.id} data-favorite={value.favorites.includes(project.id)}>
        <div className={styles.poster}><button type="button" className={styles.openCover} aria-label={`View ${project.title}`} onClick={() => setSelectedId(project.id)}><Cover project={project} /></button><button type="button" className={styles.favorite} aria-pressed={value.favorites.includes(project.id)} aria-label={`${value.favorites.includes(project.id) ? 'Unfavorite' : 'Favorite'} ${project.title}`} disabled={disabled} onClick={() => void change({ type: 'favorite', projectId: project.id, favorite: !value.favorites.includes(project.id) })}><Star size={18} fill={value.favorites.includes(project.id) ? 'currentColor' : 'none'} /></button><span className={styles.stage}>{archived(project) ? 'Archived' : statusLabel[project.status]}</span></div>
        <div className={styles.caption}><button type="button" onClick={() => setSelectedId(project.id)}>{project.title}</button><span>{project.chatKeys.length} conversations{project.sourceMissing ? ' · Source unavailable' : project.needsReview ? ' · Needs review' : ''}</span></div>
      </article>)}</div>
      {!filtered.length && inventory?.available && <div className={styles.empty}><Star size={30} /><h3>{query || status !== 'all' ? 'No matching projects' : shelf === 'favorites' ? 'Your favorites belong here' : collection ? 'Give this collection its first project' : 'No projects on this shelf'}</h3><p>Star a project to keep it close. Open its cover to add it to one or more collections.</p><button type="button" className={styles.primaryButton} onClick={() => choose('all')}>Browse all projects<ArrowRight size={16} /></button></div>}
      </>}
    </div></div>
    {selected && <Dialog title={selected.title} onClose={() => setSelectedId(null)}>{warning}<div className={styles.detailLayout}><div className={styles.projectSummary}><div className={styles.detailCover}><Cover project={selected} /></div><span className={styles.eyebrow}>{statusLabel[selected.status]}</span><p>{homeProjectDescription(selected, false)}</p>{selected.nextAction && <><h3>Saved next step</h3><p>{selected.nextAction}</p></>}<div className={styles.actions}><button type="button" className={styles.primaryButton} onClick={() => { setSelectedId(null); onOpenProject(selected.id); }}>Open project<ArrowRight size={16} /></button><button type="button" className={styles.subtleButton} onClick={() => { setSelectedId(null); onEditProject(selected.id); }}>Edit project</button></div></div><aside className={styles.organize}><button type="button" className={styles.favoriteDetail} aria-pressed={value.favorites.includes(selected.id)} disabled={disabled} onClick={() => void change({ type: 'favorite', projectId: selected.id, favorite: !value.favorites.includes(selected.id) })}><Star size={18} fill={value.favorites.includes(selected.id) ? 'currentColor' : 'none'} />{value.favorites.includes(selected.id) ? 'In Favorites' : 'Add to Favorites'}</button><h3>Collections</h3><p>A project can belong to several collections. Its Home folder stays as it is.</p>{value.collections.map(item => <label className={styles.membership} key={item.id}><input type="checkbox" checked={item.projectIds.includes(selected.id)} disabled={disabled} onChange={event => void change({ type: 'membership', id: item.id, projectId: selected.id, included: event.target.checked })} /><span>{item.name}</span></label>)}{createForm}</aside></div></Dialog>}
    {managing && <Dialog title="Your collections" onClose={() => { setManaging(false); setRenameId(null); setRemoveId(null); }}>{warning}<div className={styles.manageBody}><p>Collections are labels for your existing projects. Removing one keeps every project and its Home folder.</p>{createForm}<div className={styles.collectionList}>{value.collections.map(item => <div key={item.id} className={styles.collectionRow}>{renameId === item.id ? <form onSubmit={event => { event.preventDefault(); void change({ type: 'rename', id: item.id, name: rename.trim() }).then(ok => { if (ok) setRenameId(null); }); }}><label>Collection name<input aria-label="Rename collection" value={rename} maxLength={80} onChange={event => setRename(event.target.value)} /></label><button disabled={disabled || !rename.trim()} type="submit">Save</button><button type="button" onClick={() => setRenameId(null)}>Cancel</button></form> : <><Folder size={17} /><strong>{item.name}</strong><span>{item.projectIds.length}</span><button type="button" disabled={disabled} onClick={() => { setRenameId(item.id); setRename(item.name); }}>Rename</button><button type="button" disabled={disabled} onClick={() => setRemoveId(item.id)}>Remove</button></>}{removeId === item.id && <div className={styles.deleteConfirm}><p>Remove “{item.name}”? Every project will stay in ASH.</p><button type="button" disabled={disabled} onClick={() => void change({ type: 'remove', id: item.id }).then(ok => { if (ok) { setRemoveId(null); if (shelf === item.id) choose('all'); } })}>Remove collection</button><button type="button" onClick={() => setRemoveId(null)}>Keep collection</button></div>}</div>)}</div></div></Dialog>}
  </section>;
}
