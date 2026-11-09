'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, FolderOpen, Plus, Search, Star, Tv, X } from 'lucide-react';
import type { AshHomeView } from '@/lib/ash-home-types';
import type { AshLibraryCommand } from '@/lib/ash-library-types';
import { buildYouTubeChannels, type YouTubeChannelView } from '@/lib/ash-youtube-view';
import { channelKey, youtubeChannelSettingsSchema, youtubeChannelUrl, youtubeStatusLabels, type YouTubeChannelSaved, type YouTubeChannelSettings } from '@/lib/ash-youtube-types';
import styles from './ash-youtube-channels.module.css';

type Filter = 'all' | 'archived' | keyof typeof youtubeStatusLabels;
const date = (value: string | null) => value ? new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'Unknown';
export default function AshYouTubeChannels({ inventory, saved, favorites, disabled, change, onOpenProject, onOpenFolder, onOrganizeProject }: {
  inventory: AshHomeView | null; saved: YouTubeChannelSaved[]; favorites: string[]; disabled: boolean;
  change: (command: AshLibraryCommand) => Promise<boolean>; onOpenProject: (id: string) => void;
  onOpenFolder: (id: string) => void; onOrganizeProject: (id: string) => void;
}) {
  const { channels, relatedProjects } = useMemo(() => buildYouTubeChannels(inventory, saved), [inventory, saved]);
  const [filter, setFilter] = useState<Filter>('all'), [query, setQuery] = useState('');
  const [draft, setDraft] = useState<YouTubeChannelSettings | null>(null), [editing, setEditing] = useState<string | null>(null), [initialUpdate, setInitialUpdate] = useState<string | null>(null);
  const [adding, setAdding] = useState(false), [projectId, setProjectId] = useState(''), [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const open = adding || !!draft;
  useEffect(() => { if (open) dialog.current?.showModal(); else dialog.current?.close(); }, [open]);
  const selectable = (inventory?.projects || []).filter(project => !channels.some(channel => channel.projects.some(member => member.id === project.id)) && project.status !== 'archived');
  const matchesFilter = (channel: YouTubeChannelView, choice: Filter) => choice === 'archived' ? channel.archived : !channel.archived && (choice === 'all' ? channel.status !== 'hidden' : channel.status === choice && (choice !== 'active' || !channel.missing));
  const shown = channels.filter(channel => matchesFilter(channel, filter) && `${channel.name} ${channel.focus} ${channel.projects.map(project => project.title).join(' ')}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const changed = !!editing && (saved.find(value => channelKey(value) === editing)?.updatedAt || null) !== initialUpdate;
  function close() { if (!saving) { setAdding(false); setDraft(null); setEditing(null); setError(''); } }
  function edit(channel: YouTubeChannelView) {
    setEditing(channel.key); setInitialUpdate(channel.updatedAt); setError('');
    setDraft({ kind: channel.kind, id: channel.id, status: channel.status, name: channel.name, url: channel.url, focus: channel.focus });
  }
  async function save(event: React.FormEvent) {
    event.preventDefault(); if (!draft || disabled || saving || changed) return;
    const parsed = youtubeChannelSettingsSchema.safeParse(draft);
    if (!parsed.success) { setError(parsed.error.issues[0].message); return; }
    setSaving(true); setError('');
    const ok = await change({ type: 'channel', settings: { ...parsed.data, url: parsed.data.url ? youtubeChannelUrl(parsed.data.url)! : '' } });
    setSaving(false);
    if (ok) { setDraft(null); setEditing(null); setAdding(false); }
    else setError('The channel change was not confirmed. Your draft is still here. Check the library message before trying again.');
  }
  return <section className={styles.channels} aria-label="YouTube channels">
    <header className={styles.hero}><div className={styles.brand}><Tv size={26} /><span>YOUR CHANNEL DESK</span></div><h3>A home for every channel.</h3><p>Keep each channel’s projects, conversations and next focus together.</p><div className={styles.summary}><strong>{channels.filter(channel => matchesFilter(channel, 'active')).length}<span>marked active</span></strong><strong>{channels.filter(channel => matchesFilter(channel, 'unknown')).length}<span>need confirmation</span></strong><button type="button" disabled={disabled} onClick={() => { setAdding(true); setProjectId(''); setError(''); }}><Plus size={16} />Add existing project</button></div></header>
    <p className={styles.source}>From your saved ASH projects and channel folders. Activity is set by you; it is not live YouTube activity.</p>
    <div className={styles.freshness} role="status">{!inventory ? 'Loading channel projects…' : !inventory.available ? 'Project source unavailable. Saved organization is kept.' : inventory.stale ? 'Showing cached project records.' : 'Showing the latest ASH project snapshot.'} <span>Projects checked: {date(inventory?.fetchedAt || null)}. Saved channel context: {date(inventory?.catalogObservedAt || null)}.</span>{inventory?.lastError && <span>Source refresh: {inventory.lastError}</span>}</div>
    <div className={styles.toolbar}><div className={styles.tabs} aria-label="Channel activity filters">{(['all', 'active', 'unknown', 'paused', 'planned', 'hidden', 'archived'] as Filter[]).map(choice => <button type="button" key={choice} aria-pressed={choice === filter} onClick={() => setFilter(choice)}>{choice === 'all' ? 'All channels' : choice === 'archived' ? 'Archived' : youtubeStatusLabels[choice]}<span>{channels.filter(channel => matchesFilter(channel, choice)).length}</span></button>)}</div><label className={styles.search}><Search size={16} /><input aria-label="Search channels" type="search" placeholder="Find a channel or project" value={query} onChange={event => setQuery(event.target.value)} /></label></div>
    <div className={styles.grid}>{shown.map(channel => <article key={channel.key} className={styles.card} data-status={channel.status}>
      <div className={styles.cardTop}><span className={styles.avatar} aria-hidden="true">{channel.name.split(/[\s_-]+/).slice(0, 2).map(word => word[0]).join('').toUpperCase()}</span><span className={styles.badge}>{channel.archived ? 'Archived' : channel.missing ? 'Source unavailable' : youtubeStatusLabels[channel.status]}</span></div>
      <h4>{channel.name}</h4><p className={styles.evidence}>{channel.evidence}</p><p className={styles.focus}>{channel.focus || 'Give this channel a next focus.'}</p>
      <div className={styles.meta}><span>{channel.projects.length} {channel.projects.length === 1 ? 'project' : 'projects'}</span><span>{channel.conversationCount} saved conversations</span></div>
      <div className={styles.projects}>{channel.projects.map(project => <div key={project.id}><button type="button" className={styles.projectLink} onClick={() => onOpenProject(project.id)}>{project.title}<ArrowUpRight size={14} /></button><button type="button" aria-label={`${favorites.includes(project.id) ? 'Unfavorite' : 'Favorite'} ${project.title}`} aria-pressed={favorites.includes(project.id)} disabled={disabled} onClick={() => void change({ type: 'favorite', projectId: project.id, favorite: !favorites.includes(project.id) })}><Star size={15} fill={favorites.includes(project.id) ? 'currentColor' : 'none'} /></button><button type="button" aria-label={`Organize ${project.title}`} onClick={() => onOrganizeProject(project.id)}>Details</button></div>)}</div>
      <div className={styles.cardActions}><button type="button" disabled={disabled} onClick={() => edit(channel)}>Manage channel</button>{channel.kind === 'folder' && !channel.missing && <button type="button" onClick={() => onOpenFolder(channel.id)}><FolderOpen size={15} />Folder</button>}{channel.url && <a href={channel.url} target="_blank" rel="noreferrer">YouTube<ArrowUpRight size={14} /></a>}</div>
      <p className={styles.saved}>{channel.updatedAt ? `Organization saved ${date(channel.updatedAt)}` : 'Activity not yet confirmed'}{channel.url && !saved.find(value => channelKey(value) === channel.key)?.url ? ' · Link from saved source context' : ''}</p>
    </article>)}</div>
    {!shown.length && <div className={styles.empty}><Tv size={32} /><h4>{filter === 'active' ? 'Choose which channels are active.' : 'No channels in this view.'}</h4><p>{filter === 'active' ? 'Open a channel under All channels, then use Manage channel to mark it Active.' : 'Try another filter, or add an existing project as a channel.'}</p><button type="button" onClick={() => { setFilter('all'); setQuery(''); }}>Show all channels</button></div>}
    {!!relatedProjects.length && <aside className={styles.related}><h4>Related production projects</h4><p>These projects are in your YouTube folder but do not identify a channel in their saved context.</p>{relatedProjects.map(project => <button key={project.id} type="button" onClick={() => onOpenProject(project.id)}>{project.title}<ArrowUpRight size={14} /></button>)}</aside>}
    <dialog ref={dialog} className={styles.dialog} aria-label={draft ? 'Manage channel' : 'Add a channel project'} onCancel={event => { event.preventDefault(); close(); }}><header><h3>{draft ? 'Manage channel' : 'Add a channel project'}</h3><button type="button" aria-label="Close channel dialog" disabled={saving} onClick={close}><X size={20} /></button></header>
      {draft ? <form onSubmit={event => void save(event)}><p>Channel organization is saved in this ASH workspace. It does not change your project’s status or YouTube account.</p><label>Channel name<input autoFocus value={draft.name} maxLength={80} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label><label>Channel activity<select value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as YouTubeChannelSettings['status'] })}>{Object.entries(youtubeStatusLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label><label>YouTube channel URL <span>(optional)</span><input type="url" placeholder="https://www.youtube.com/@yourchannel" maxLength={300} value={draft.url} onChange={event => setDraft({ ...draft, url: event.target.value })} /></label><p className={styles.hint}>Use a recorded or confirmed channel link. Leave blank to use the link in saved project context, if available.</p><label>Next focus <span>(optional)</span><textarea rows={3} maxLength={600} placeholder="What deserves attention next?" value={draft.focus} onChange={event => setDraft({ ...draft, focus: event.target.value })} /></label>{changed && <p role="alert">This channel was changed in another window. Close and reopen it to review the latest version before saving.</p>}{error && <p role="alert">{error}</p>}<footer><button type="button" disabled={saving} onClick={close}>Cancel</button><button type="submit" disabled={disabled || saving || changed}>{saving ? 'Saving…' : 'Save channel'}</button></footer></form> : <form onSubmit={event => { event.preventDefault(); const project = selectable.find(value => value.id === projectId); if (project) { setDraft({ kind: 'project', id: project.id, name: project.title, status: 'unknown', url: '', focus: '' }); setInitialUpdate(null); setEditing(null); } }}><p>Choose an existing project. Its files, conversations and project details stay together.</p><label>Existing project<select required value={projectId} onChange={event => setProjectId(event.target.value)}><option value="">Choose a project</option>{selectable.map(project => <option key={project.id} value={project.id}>{project.title}</option>)}</select></label><footer><button type="button" onClick={close}>Cancel</button><button type="submit" disabled={disabled || !projectId}>Continue</button></footer></form>}
    </dialog>
  </section>;
}
