'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, ClipboardList, FolderOpen, Lightbulb, Pencil, Plus, RefreshCw, Search, X } from 'lucide-react';
import type { AshHomeProject, AshHomeView } from '@/lib/ash-home-types';
import { folderBreadcrumbs } from '@/lib/ash-home-folder-view';
import { ASH_STUDIO_STAGES, ASH_STUDIO_STAGE_LABELS, type AshStudioEntry, type AshStudioFields, type AshStudioRegistry, type AshStudioRequest, type AshStudioStage, type AshStudioView } from '@/lib/ash-studio-types';
import { studioEntryPlacement, unclassifiedStudioProjects, type AshStudioEffectiveStage } from '@/lib/ash-studio-view';
import { request } from '@/lib/daybook-request';
import { watchAshWorkspaceRefresh } from '@/lib/ash-workspace-refresh';
import './ash-studio-board.css';

export interface AshStudioBoardProps {
  inventory: AshHomeView | null; mode: 'production' | 'pitches';
  onOpenProject: (id: string) => void; onOpenTasks: (id: string) => void;
}
type Draft = { id: string; type: 'create' | 'update'; expectedRevision: number; fields: Omit<AshStudioFields, 'stage'> & { stage: AshStudioStage | '' } };
type Filter = AshStudioEffectiveStage | 'unclassified';
const message = (error: unknown) => error instanceof Error ? error.message : 'Studio could not complete that request. Please try again.';
const clipped = (value: string, size = 220) => value.length > size ? `${value.slice(0, size).trimEnd()}…` : value;

export function AshStudioBoard({ inventory, mode, onOpenProject, onOpenTasks }: AshStudioBoardProps) {
  const sourceOrigin = inventory?.sourceOrigin ?? null, sourceRef = useRef(sourceOrigin); sourceRef.current = sourceOrigin;
  const modeRef = useRef(mode); modeRef.current = mode;
  const [view, setView] = useState<AshStudioView | null>(null), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [query, setQuery] = useState(''), [filter, setFilter] = useState<Filter>(mode === 'production' ? 'production' : 'idea');
  const [draft, setDraft] = useState<Draft | null>(null), [linkSearch, setLinkSearch] = useState('');
  const [saving, setSaving] = useState(false), [saveError, setSaveError] = useState(''), [notice, setNotice] = useState('');
  const pending = useRef<{ signature: string; request: AshStudioRequest } | null>(null), fetchSequence = useRef(0);
  const savingRef = useRef(saving); savingRef.current = saving;
  const current = view?.sourceOrigin === sourceOrigin ? view : null;
  const entries = current?.registry.entries ?? [], canEdit = !!sourceOrigin && !!current?.available && !loading;

  const load = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++fetchSequence.current;
    if (!sourceOrigin) { setView(null); setLoading(false); return; }
    setLoading(true); setError('');
    try {
      const result = await request<AshStudioView>(`/api/daybook/studio?sourceOrigin=${encodeURIComponent(sourceOrigin)}`, { signal });
      if (sequence === fetchSequence.current && sourceRef.current === sourceOrigin) setView(result);
    } catch (failure) {
      if (!signal?.aborted && sequence === fetchSequence.current && sourceRef.current === sourceOrigin) setError(message(failure));
    } finally { if (!signal?.aborted && sequence === fetchSequence.current && sourceRef.current === sourceOrigin) setLoading(false); }
  }, [sourceOrigin]);
  useEffect(() => {
    const controller = new AbortController(); setDraft(null); setNotice(''); setSaveError(''); pending.current = null;
    void load(controller.signal); return () => { controller.abort(); fetchSequence.current++; };
  }, [load]);
  useEffect(() => watchAshWorkspaceRefresh(sourceOrigin, () => load(), { paused: () => savingRef.current }), [sourceOrigin, load]);
  useEffect(() => { setFilter(mode === 'production' ? 'production' : 'idea'); setQuery(''); }, [mode]);

  function start(entry?: AshStudioEntry, project?: AshHomeProject) {
    if (!current || !canEdit) return;
    pending.current = null; setSaveError(''); setNotice(''); setLinkSearch('');
    setDraft({ id: entry?.id ?? crypto.randomUUID(), type: entry ? 'update' : 'create', expectedRevision: current.registry.revision,
      fields: entry ? { title: entry.title, summary: entry.summary, engine: entry.engine, nextStep: entry.nextStep, stage: entry.stage, linkedProjectId: entry.linkedProjectId }
        : { title: project?.title ?? '', summary: clipped(project?.body || project?.importedSummary || '', 6000), engine: '', nextStep: (project?.nextAction ?? '').slice(0, 2000),
          stage: project ? '' : mode === 'production' ? 'production' : 'idea', linkedProjectId: project?.id ?? null } });
  }
  function patch<K extends keyof Draft['fields']>(key: K, value: Draft['fields'][K]) {
    setDraft(previous => previous ? { ...previous, fields: { ...previous.fields, [key]: value } } : previous);
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || !draft.fields.stage || !sourceOrigin || saving || !canEdit) return;
    const selectedSource = sourceOrigin;
    const command: AshStudioRequest['command'] = { type: draft.type, id: draft.id, fields: { ...draft.fields, stage: draft.fields.stage } };
    const signature = JSON.stringify({ sourceOrigin, expectedRevision: draft.expectedRevision, command });
    if (pending.current?.signature !== signature) pending.current = { signature, request: { sourceOrigin, expectedRevision: draft.expectedRevision, requestId: crypto.randomUUID(), command } };
    setSaving(true); setSaveError('');
    try {
      const registry = await request<AshStudioRegistry>('/api/daybook/studio', { method: 'POST', body: JSON.stringify(pending.current.request) });
      if (sourceRef.current !== selectedSource) return;
      setView(previous => previous?.sourceOrigin === selectedSource ? { ...previous, registry } : previous);
      setDraft(null); pending.current = null;
      const saved = registry.entries.find(entry => entry.id === command.id);
      const destination = saved ? studioEntryPlacement(saved, inventory).effectiveStage : command.fields.stage;
      const currentMode = modeRef.current;
      const belongsHere = destination === 'on_hold' || destination === 'archived' || (currentMode === 'production' ? ['production', 'shipped'].includes(destination) : ['idea', 'prototype'].includes(destination));
      setFilter(belongsHere ? destination : currentMode === 'production' ? 'production' : 'idea');
      setNotice(`${command.fields.title} saved${belongsHere ? '.' : currentMode === 'production' ? ' in Pitches & ideas.' : ' in Studio Ops.'}`);
      // A replay receipt may predate other edits; always reload the current registry.
      await load();
    } catch (failure) { if (sourceRef.current === selectedSource) setSaveError(message(failure)); }
    finally { setSaving(false); }
  }
  const search = query.trim().toLocaleLowerCase();
  const matches = (values: string[]) => !search || values.join(' ').toLocaleLowerCase().includes(search);
  const unclassified = unclassifiedStudioProjects(entries, inventory);
  const placements = entries.map(entry => ({ entry, placement: studioEntryPlacement(entry, inventory) }));
  const filters: { value: Filter; label: string; count: number }[] = [
    ...(mode === 'production' ? [{ value: 'production' as const, label: 'In production' }, { value: 'shipped' as const, label: 'Shipped' }]
      : [{ value: 'idea' as const, label: 'Ideas' }, { value: 'prototype' as const, label: 'Prototypes' }]),
    { value: 'on_hold' as const, label: 'On hold' }, { value: 'archived' as const, label: 'Archive' },
  ].map(item => ({ ...item, count: placements.filter(value => value.placement.effectiveStage === item.value).length }));
  filters.push({ value: 'unclassified', label: 'Review projects', count: unclassified.length });
  const visible = placements.filter(({ entry, placement }) => placement.effectiveStage === filter && matches([entry.title, entry.summary, entry.engine, entry.nextStep, placement.folderPath]));
  const candidates = unclassified.filter(project => matches([project.title, project.body, project.importedSummary ?? '']));
  const linkedIds = new Set(entries.filter(entry => entry.id !== draft?.id).map(entry => entry.linkedProjectId));
  const linkOptions = (inventory?.projects ?? []).filter(project => !linkedIds.has(project.id) && (project.id === draft?.fields.linkedProjectId || project.title.toLocaleLowerCase().includes(linkSearch.trim().toLocaleLowerCase())));

  return <section className="ash-studio" aria-label={mode === 'production' ? 'Studio production' : 'Pitches and ideas'}>
    <header className="studio-heading"><div><p className="studio-eyebrow">{mode === 'production' ? 'MAKE · FINISH · RELEASE' : 'EXPLORE · TEST · DEVELOP'}</p>
      <h1>{mode === 'production' ? 'Studio Ops' : 'Pitches & ideas'}</h1><p>{mode === 'production' ? 'The work you have chosen to make, and the games you have shipped.' : 'Give a promising idea a place to grow into the next game.'}</p></div>
      <button type="button" className="studio-primary" disabled={!canEdit || saving} onClick={() => start()}><Plus size={18} />{mode === 'production' ? 'Add production entry' : 'New pitch'}</button></header>
    <div className="studio-toolbar"><label className="studio-search"><Search size={18} aria-hidden="true" /><span className="studio-sr-only">Search Studio</span><input value={query} onChange={event => setQuery(event.target.value)} placeholder={filter === 'unclassified' ? 'Find a project to classify…' : 'Search titles, engines, next steps…'} /></label>
      <button type="button" className="studio-refresh" onClick={() => void load()} disabled={loading || saving || !sourceOrigin}><RefreshCw size={16} aria-hidden="true" />{loading ? 'Loading…' : 'Reload list'}</button></div>
    <div className="studio-filters" aria-label="Lifecycle views">{filters.map(item => <button type="button" key={item.value} aria-pressed={filter === item.value} onClick={() => setFilter(item.value)}>{item.label}<span>{item.count}</span></button>)}</div>
    {error && <p role="alert" className="studio-error">{error}</p>}
    {notice && <p role="status" className="studio-saved"><Check size={16} aria-hidden="true" />{notice}</p>}
    {draft && current && draft.expectedRevision !== current.registry.revision && <p role="status" className="studio-note">The saved Studio list changed while you were editing. Your unsaved text is still here. Review the latest entry before saving; this draft will not overwrite the newer version.</p>}
    {!sourceOrigin && <div className="studio-empty"><FolderOpen size={28} /><h2>Your workspace is still loading</h2><p>Studio entries will be available when your Daybook workspace is connected.</p></div>}
    {current && !current.available && <p className="studio-note">Your saved Studio list is available to read. Reconnect Daybook before editing entries.</p>}
    {draft && <section className="studio-editor" aria-labelledby="studio-editor-title"><div className="studio-editor-heading"><div><p className="studio-eyebrow">{draft.type === 'create' ? 'ADD TO YOUR STUDIO' : 'UPDATE YOUR STUDIO'}</p><h2 id="studio-editor-title">{draft.type === 'create' ? 'Shape the next step' : 'Edit entry'}</h2></div>
      <button type="button" aria-label="Close editor" disabled={saving} onClick={() => setDraft(null)}><X size={21} /></button></div>
      <form onSubmit={save}><fieldset disabled={saving}><div className="studio-form-grid">
        <label className="studio-wide">Title<input autoFocus required maxLength={300} value={draft.fields.title} onChange={event => patch('title', event.target.value)} placeholder="A working title is enough" /></label>
        <label>Stage<select required value={draft.fields.stage} onChange={event => patch('stage', event.target.value as AshStudioStage)}><option value="">Choose a stage…</option>{ASH_STUDIO_STAGES.map(stage => <option key={stage} value={stage}>{ASH_STUDIO_STAGE_LABELS[stage]}</option>)}</select></label>
        <label>Engine / platform<input maxLength={100} value={draft.fields.engine} onChange={event => patch('engine', event.target.value)} placeholder="Godot, Unity, Roblox…" /></label>
        <label className="studio-wide">The idea<textarea rows={3} maxLength={6000} value={draft.fields.summary} onChange={event => patch('summary', event.target.value)} placeholder="What makes this worth making?" /></label>
        <label className="studio-wide">Next step<textarea rows={2} maxLength={2000} value={draft.fields.nextStep} onChange={event => patch('nextStep', event.target.value)} placeholder="The next concrete thing to try or finish" /></label>
        <div className="studio-link-fields studio-wide"><label>Find an existing project<input value={linkSearch} onChange={event => setLinkSearch(event.target.value)} placeholder="Search project titles…" /></label>
          <label>Linked project<select value={draft.fields.linkedProjectId ?? ''} onChange={event => patch('linkedProjectId', event.target.value || null)}><option value="">Standalone entry — no project linked</option>
            {draft.fields.linkedProjectId && !linkOptions.some(project => project.id === draft.fields.linkedProjectId) && <option value={draft.fields.linkedProjectId}>Previously linked project — unavailable</option>}
            {linkOptions.map(project => <option key={project.id} value={project.id}>{project.title}</option>)}</select></label><p>A pitch can stand on its own. Linking a project keeps its existing tasks and conversations together.</p></div>
      </div></fieldset>
      {saveError && <p role="alert" className="studio-error">{saveError}</p>}
      <div className="studio-editor-actions"><span>Saved in ASH · available to shared memory</span><button type="button" disabled={saving} onClick={() => setDraft(null)}>Cancel</button><button type="submit" className="studio-primary" disabled={saving || !canEdit || !draft.fields.stage}>{saving ? 'Saving…' : 'Save entry'}</button></div></form></section>}
    {loading && !current && <p role="status" className="studio-note">Loading your Studio list…</p>}
    {sourceOrigin && current && filter === 'unclassified' && <>
      <p className="studio-note">Choose which projects belong in your studio and set their stage. Project status and recent activity do not decide this for you.</p>
      <div className="studio-review-list">{candidates.map(project => {
        const parent = inventory?.folderLayout.placements.find(value => value.projectId === project.id)?.parentId ?? null;
        const path = inventory ? folderBreadcrumbs(inventory.folderLayout, parent).map(folder => folder.name).join(' / ') : '';
        return <article key={project.id}><div><h2>{project.title}</h2>{path && <span className="studio-location">{path}</span>}<p>{clipped(project.body || project.importedSummary || 'Choose a stage when this belongs in your studio.')}</p></div><button type="button" disabled={!canEdit || saving} onClick={() => start(undefined, project)}>Choose stage<ArrowUpRight size={16} aria-hidden="true" /></button></article>;
      })}</div>{!candidates.length && <div className="studio-empty"><Check size={28} /><h2>{search ? 'No matching projects' : 'All existing projects have a Studio entry'}</h2><p>{search ? 'Try a different title or clear the search.' : 'Newly imported projects will appear here for you to review.'}</p></div>}
    </>}
    {sourceOrigin && current && filter !== 'unclassified' && <>
      <div className="studio-grid">{visible.map(({ entry, placement }) => <article className="studio-card" key={entry.id}>
        <div className="studio-card-top"><span className={`studio-stage studio-stage-${placement.effectiveStage}`}>{placement.effectiveStage === 'archived' ? 'Archived in Home' : placement.folderHeld ? 'On hold in Home' : ASH_STUDIO_STAGE_LABELS[entry.stage]}</span><button type="button" aria-label={`Edit ${entry.title}`} disabled={!canEdit || saving} onClick={() => start(entry)}><Pencil size={16} /></button></div>
        <h2>{entry.title}</h2><div className="studio-card-meta">{entry.engine && <span>{entry.engine}</span>}<span>{entry.linkedProjectId ? 'Linked project' : 'Standalone entry'}</span></div>
        <p className="studio-summary">{entry.summary || 'Add the idea, the player promise, or what you want to explore.'}</p>
        <div className="studio-next"><span>NEXT STEP</span><p>{entry.nextStep || 'Choose one small move to make next.'}</p></div>
        {(placement.folderHeld || placement.effectiveStage === 'archived') && <p className="studio-location">Saved stage: {ASH_STUDIO_STAGE_LABELS[entry.stage]} · {placement.folderPath}</p>}
        {placement.linkedMissing && <p className="studio-location">Linked project is unavailable in the current workspace.</p>}
        {entry.linkedProjectId && !placement.linkedMissing && <div className="studio-card-actions"><button type="button" onClick={() => onOpenProject(entry.linkedProjectId!)}><FolderOpen size={16} />Open project</button><button type="button" onClick={() => onOpenTasks(entry.linkedProjectId!)}><ClipboardList size={16} />Tasks</button></div>}
      </article>)}</div>
      {!visible.length && <div className="studio-empty"><Lightbulb size={30} /><h2>{search ? 'No matching entries' : filter === 'production' ? 'Choose what is in production' : filter === 'idea' ? 'Room for the next good idea' : `Nothing ${filter === 'archived' ? 'archived' : filter === 'on_hold' ? 'on hold' : filter === 'shipped' ? 'shipped' : 'in prototype'} yet`}</h2>
        <p>{search ? 'Try a title, an engine, or a different next step.' : 'Create an entry or review an existing project to choose its stage.'}</p>{!search && <button type="button" onClick={() => setFilter('unclassified')}>Review existing projects<ArrowUpRight size={16} /></button>}</div>}
    </>}
    {sourceOrigin && <p className="studio-footnote">Your saved stages and ideas are available to ASH and included in shared memory. Mac delivery uses your existing memory connection. Home folders keep their saved hold and archive choices.</p>}
  </section>;
}
export default AshStudioBoard;
