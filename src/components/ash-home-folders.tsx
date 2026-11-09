'use client';

import { useEffect, useRef, useState } from 'react';
import { Archive, ArrowDown, ArrowRight, ArrowUp, ChevronRight, ExternalLink, FolderOpen, FolderPlus, GripVertical, LoaderCircle, MessageCircle, MoreHorizontal, MoveRight, Pencil, Trash2, Undo2, X } from 'lucide-react';
import type { AshHomeConversation, AshHomeProject } from '@/lib/ash-home-types';
import type { AshHomeFolderCommand, AshHomeFolderEntryRef, AshHomeFolderLayout } from '@/lib/ash-home-folder-types';
import { entryIsArchived, folderIsArchived, folderBreadcrumbs, folderEntries } from '@/lib/ash-home-folder-view';
import { homeChatHref, homeProjectDescription } from '@/lib/ash-home-view';
import { planFolderDrop } from '@/lib/ash-folder-drop';
import FolderArt from './ash-folder-art';
import AshFolderDestination from './ash-folder-destination';

type Entry = ReturnType<typeof folderEntries>[number];
type Editor = { type: 'create' } | { type: 'rename' | 'remove'; entry: Extract<Entry, { kind: 'folder' }> } | { type: 'move'; entry: Entry };
interface Props {
  layout: AshHomeFolderLayout; projects: AshHomeProject[]; chats: AshHomeConversation[]; parentId: string | null; search: string;
  busy: boolean; recovering: boolean; disabled: boolean; limit: number; loading: boolean;
  onLimit: (value: number) => void; onOpenFolder: (id: string | null) => void; onOpenProject: (id: string) => void;
  onOpenChat: (chat: AshHomeConversation) => void;
  onCommand: (command: AshHomeFolderCommand) => Promise<string | null>;
}
const entryKey = (entry: AshHomeFolderEntryRef) => `${entry.kind}:${entry.id}`;
const entryName = (entry: Entry) => entry.kind === 'folder' ? entry.folder.name : entry.kind === 'project' ? entry.project.title : entry.chat.title;
const entryRef = ({ kind, id }: Entry): AshHomeFolderEntryRef => ({ kind, id });
const clipped = (text: string, max = 130) => text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`;

export default function AshHomeFolders({ layout, projects, chats, parentId, search, busy, recovering, disabled, limit, loading, onLimit, onOpenFolder, onOpenProject, onOpenChat, onCommand }: Props) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const [name, setName] = useState('');
  const [onHold, setOnHold] = useState(false);
  const [destination, setDestination] = useState('');
  const [editorError, setEditorError] = useState('');
  const [dragging, setDragging] = useState<Entry | null>(null);
  const [dropTarget, setDropTarget] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const section = useRef<HTMLElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number; lastX: number; lastY: number; revision: number; parentId: string | null; search: string; entry: Entry; handle: HTMLButtonElement; active: boolean } | null>(null);
  const suppressClickUntil = useRef(0);
  const [dragPoint, setDragPoint] = useState({ x: 0, y: 0 });
  const refreshPointerTarget = useRef<(x: number, y: number) => void>(() => {});
  const folders = layout.folders;
  const current = folders.find(folder => folder.id === parentId);
  const inArchive = folderIsArchived(layout, parentId);
  const trail = folderBreadcrumbs(layout, parentId);
  const normalEntries = folderEntries(layout, projects, parentId, chats);
  const missingCount = (id: string | null) => layout.placements.filter(value => value.parentId === id && !projects.some(project => project.id === value.projectId)).length + layout.conversations.filter(value => value.parentId === id && !chats.some(chat => chat.key === value.chatKey)).length;
  const unavailableCount = missingCount(parentId);
  const entries: Entry[] = search ? [
    ...folders.filter(folder => folder.name.toLocaleLowerCase().includes(search) && (inArchive ? folderIsArchived(layout, folder.id) : folder.disposition === 'archived' || !folderIsArchived(layout, folder.id))).map(folder => ({ kind: 'folder' as const, id: folder.id, folder })),
    ...projects.filter(project => `${project.title}\n${project.body}\n${project.nextAction}`.toLocaleLowerCase().includes(search) && entryIsArchived(layout, { kind: 'project', id: project.id }) === inArchive).map(project => ({ kind: 'project' as const, id: project.id, project })),
  ] : normalEntries;
  const getParent = (entry: Entry) => entry.kind === 'folder' ? entry.folder.parentId : entry.kind === 'project' ? layout.placements.find(value => value.projectId === entry.id)?.parentId ?? null : layout.conversations.find(value => value.chatKey === entry.id)?.parentId ?? null;
  const pathLabel = (id: string | null) => ['Home', ...folderBreadcrumbs(layout, id).map(folder => folder.name)].join(' / ');
  const canMoveInto = (entry: Entry, target: string | null) => entry.kind !== 'folder' || !folderBreadcrumbs(layout, target).some(folder => folder.id === entry.id);

  useEffect(() => {
    if (editor && dialog.current && !dialog.current.open) dialog.current.showModal();
    if (!editor && dialog.current?.open) dialog.current.close();
  }, [editor]);
  useEffect(() => { cancelPointer(); }, [disabled, busy, parentId, search, layout.revision]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && pointer.current) { event.preventDefault(); cancelPointer(); } };
    const blur = () => cancelPointer();
    window.addEventListener('keydown', escape); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', escape); window.removeEventListener('blur', blur); cancelPointer(false); };
  }, []);
  useEffect(() => {
    if (!dragging) return;
    let frame: number;
    const tick = () => {
      const gesture = pointer.current;
      if (!gesture?.active) return;
      const delta = gesture.lastY < 65 ? -14 : gesture.lastY > window.innerHeight - 65 ? 14 : 0;
      if (delta) { window.scrollBy(0, delta); refreshPointerTarget.current(gesture.lastX, gesture.lastY); }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [dragging]);
  useEffect(() => { if (recovering) setEditor(null); }, [recovering]);

  function edit(next: Editor) {
    setEditorError(''); setName(next.type === 'rename' ? next.entry.folder.name : '');
    setOnHold(next.type === 'rename' && next.entry.folder.disposition === 'on_hold');
    setDestination(next.type === 'move' ? getParent(next.entry) ?? '' : parentId ?? ''); setEditor(next);
  }
  async function submit() {
    if (!editor || disabled || busy) return;
    const command: AshHomeFolderCommand = editor.type === 'create'
      ? { type: 'create', id: crypto.randomUUID(), name: name.trim(), parentId, disposition: onHold ? 'on_hold' : 'normal' }
      : editor.type === 'rename' ? { type: 'rename', id: editor.entry.id, name: name.trim(), disposition: onHold ? 'on_hold' : 'normal' }
        : editor.type === 'remove' ? { type: 'remove', id: editor.entry.id }
          : { type: 'move', entry: entryRef(editor.entry), parentId: destination || null, before: null };
    const error = await onCommand(command);
    if (error) setEditorError(error); else setEditor(null);
  }
  function move(entry: Entry, parent: string | null, before: AshHomeFolderEntryRef | null) {
    if (disabled || busy || !canMoveInto(entry, parent) || (before && entryKey(before) === entryKey(entry))) return;
    void onCommand({ type: 'move', entry: entryRef(entry), parentId: parent, before: entry.kind === 'chat' && parent === null ? null : before });
  }
  function moveStep(entry: Entry, direction: -1 | 1) {
    const parent = getParent(entry); const siblings = folderEntries(layout, projects, parent, chats);
    const index = siblings.findIndex(value => entryKey(value) === entryKey(entry));
    if (index < 0 || index + direction < 0 || index + direction >= siblings.length) return;
    move(entry, parent, direction === -1 ? entryRef(siblings[index - 1]) : siblings[index + 2] ? entryRef(siblings[index + 2]) : null);
  }
  function cancelPointer(update = true) {
    const gesture = pointer.current; pointer.current = null;
    if (gesture?.active) suppressClickUntil.current = performance.now() + 600;
    if (gesture?.handle.hasPointerCapture(gesture.id)) gesture.handle.releasePointerCapture(gesture.id);
    if (update) { setDragging(null); setDropTarget(''); }
  }
  function pointPlan(x: number, y: number) {
    const gesture = pointer.current;
    if (!gesture || gesture.revision !== layout.revision || gesture.parentId !== parentId || gesture.search !== search || disabled || busy) return null;
    const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-ash-drop-card], [data-ash-drop-parent]');
    if (!hit || !section.current?.contains(hit)) return null;
    if (hit.hasAttribute('data-ash-drop-parent')) return planFolderDrop(layout, projects, chats, entryRef(gesture.entry), { kind: 'parent', parentId: hit.dataset.ashDropParent || null });
    const target = entries.find(entry => entryKey(entry) === hit.dataset.ashDropCard);
    if (!target) return null;
    const bounds = hit.getBoundingClientRect();
    return planFolderDrop(layout, projects, chats, entryRef(gesture.entry), { kind: 'card', entry: entryRef(target), fraction: (x - bounds.left) / bounds.width });
  }
  refreshPointerTarget.current = (x, y) => {
    setDropTarget(pointPlan(x, y)?.feedback ?? '');
    setDragPoint({ x: Math.min(x + 16, window.innerWidth - 230), y: Math.min(y + 18, window.innerHeight - 54) });
  };
  function pointerDown(event: React.PointerEvent<HTMLButtonElement>, entry: Entry) {
    if (disabled || busy || !event.isPrimary || event.button !== 0 || pointer.current) return;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, revision: layout.revision, parentId, search, entry, handle, active: false };
  }
  function pointerMove(event: React.PointerEvent<HTMLButtonElement>) {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    gesture.lastX = event.clientX; gesture.lastY = event.clientY;
    if (!gesture.active && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 6) { gesture.active = true; setDragging(gesture.entry); }
    if (gesture.active) { event.preventDefault(); refreshPointerTarget.current(event.clientX, event.clientY); }
  }
  function pointerUp(event: React.PointerEvent<HTMLButtonElement>) {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    // Fast pointer sequences may deliver only their final coordinate; use the same threshold here.
    const moved = gesture.active || Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 6;
    const plan = moved ? pointPlan(event.clientX, event.clientY) : null;
    gesture.active = moved;
    if (moved) event.preventDefault();
    cancelPointer();
    if (plan) void onCommand(plan.command);
  }
  function breadcrumb(id: string | null, label: string, active: boolean) {
    return <button key={id ?? 'root'} data-ash-drop-parent={id ?? ''} className={`home-folder-crumb ${dropTarget === `parent:${id}` ? 'is-drop-target' : ''}`} aria-current={active ? 'location' : undefined} onClick={() => onOpenFolder(id)}>{label}</button>;
  }
  function card(entry: Entry) {
    const isFolder = entry.kind === 'folder'; const title = entryName(entry); const parent = getParent(entry);
    const archiveRoot = isFolder && entry.folder.disposition === 'archived';
    const archived = entryIsArchived(layout, entryRef(entry));
    const siblings = folderEntries(layout, projects, parent, chats); const index = siblings.findIndex(value => entryKey(value) === entryKey(entry));
    const children = isFolder ? folderEntries(layout, projects, entry.id, chats) : [];
    const childCount = children.length + (isFolder ? missingCount(entry.id) : 0);
    const empty = isFolder && !folders.some(folder => folder.parentId === entry.id) && !layout.placements.some(value => value.parentId === entry.id) && !layout.conversations.some(value => value.parentId === entry.id);
    const key = entryKey(entry); const activeDrop = dropTarget.startsWith(`${key}:`) ? dropTarget.slice(key.length + 1) : '';
    const href = entry.kind === 'chat' && entry.chat.kind === 'catalog' && !entry.chat.historyId ? homeChatHref(entry.chat) : null;
    const body = <><span className="home-folder-top">{entry.kind === 'chat' ? <span className="home-folder-chat-art"><MessageCircle size={30} /></span> : <FolderArt id={entry.id} />}<span>{isFolder ? `${childCount} ${childCount === 1 ? 'item' : 'items'}` : entry.kind === 'project' ? `${entry.project.chatKeys.length} ${entry.project.chatKeys.length === 1 ? 'chat' : 'chats'}` : 'Conversation'}</span></span>
      <span className="home-folder-title">{title}</span><span className="home-folder-context">{isFolder ? children.length ? 'A place for related projects, chats and folders.' : 'Move projects, chats or folders here whenever you’re ready.' : entry.kind === 'project' ? clipped(homeProjectDescription(entry.project)) : clipped(entry.chat.summary || 'Pick up this conversation where you left off.')}</span>
      {search && <span className="home-folder-location">{pathLabel(parent)}</span>}
      {archived && !archiveRoot && <span className="home-project-state">Archived in Ash</span>}
      {folderBreadcrumbs(layout, isFolder ? entry.id : parent).some(folder => folder.disposition === 'on_hold') && <span className="home-project-state">On hold</span>}
      {entry.kind === 'project' && (entry.project.needsReview || entry.project.sourceMissing) && <span className="home-project-state">{entry.project.sourceMissing ? 'Source unavailable' : 'Context needs review'}</span>}
      {entry.kind === 'project' && ['done', 'archived'].includes(entry.project.status) && <span className="home-project-state">{entry.project.status === 'done' ? 'Completed' : 'Archived'}</span>}
      {entry.kind === 'chat' && <span className="home-folder-location">{!entry.chat.available ? 'Currently unavailable' : entry.chat.historyId ? 'Read saved conversation in Ash' : entry.chat.kind === 'catalog' ? `Opens in ${entry.chat.source === 'codex' ? 'Codex' : 'ChatGPT'}` : 'Continue in Ash'}</span>}
      {href ? <ExternalLink className="home-folder-arrow" size={16} aria-hidden="true" /> : <ArrowRight className="home-folder-arrow" size={18} aria-hidden="true" />}</>;
    return <article key={key} data-ash-drop-card={key} className={`home-folder-card ${isFolder ? 'is-group' : ''} ${dragging && entryKey(dragging) === key ? 'is-dragging' : ''} ${activeDrop ? `drop-${activeDrop}` : ''}`}>
      {entry.kind === 'chat' && href && entry.chat.available ? <a className="home-folder home-folder-open" href={href} target="_blank" rel="noreferrer" aria-label={`Open ${title} in ${entry.chat.source === 'codex' ? 'Codex' : 'ChatGPT'}`}>{body}</a> : <button className="home-folder home-folder-open" disabled={entry.kind === 'chat' && (!entry.chat.available || (entry.chat.kind === 'catalog' && !entry.chat.historyId))} onClick={() => isFolder ? onOpenFolder(entry.id) : entry.kind === 'project' ? onOpenProject(entry.id) : onOpenChat(entry.chat)} aria-label={`Open ${title}`}>{body}</button>}
      <div className="home-folder-tools"><button className="home-folder-grip" disabled={disabled || busy || archiveRoot} draggable={false} title={archiveRoot ? 'Archive stays at Home' : `Drag ${title}, or choose where to move it`} aria-label={`Move ${title}`} onClick={() => edit({ type: 'move', entry })}
        onPointerDown={event => pointerDown(event, entry)} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={() => cancelPointer()} onLostPointerCapture={() => { if (pointer.current) cancelPointer(); }} onDragStart={event => event.preventDefault()}><GripVertical size={19} /></button>
        {!archiveRoot && <details className="home-folder-menu"><summary aria-label={`Options for ${title}`}><MoreHorizontal size={19} /></summary><div>
          {!archiveRoot && entry.kind !== 'chat' && <button disabled={disabled || busy} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); void onCommand({ type: archived ? 'restore' : 'archive', entry: { kind: entry.kind, id: entry.id } }); }}>{archived ? <Undo2 size={16} /> : <Archive size={16} />}{archived ? 'Restore to Home' : isFolder ? 'Archive folder' : 'Archive project'}</button>}
          <button disabled={disabled || busy || archiveRoot} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); edit({ type: 'move', entry }); }}><MoveRight size={16} />Move to…</button>
          <button disabled={disabled || busy || archiveRoot || index <= 0} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); moveStep(entry, -1); }}><ArrowUp size={16} />Move earlier</button>
          <button disabled={disabled || busy || archiveRoot || index < 0 || index >= siblings.length - 1} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); moveStep(entry, 1); }}><ArrowDown size={16} />Move later</button>
          <button disabled={disabled || busy || archiveRoot || index <= 0} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); move(entry, parent, siblings[0] ? entryRef(siblings[0]) : null); }}><ArrowUp size={16} />Move to beginning</button>
          <button disabled={disabled || busy || archiveRoot || index < 0 || index >= siblings.length - 1} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); move(entry, parent, null); }}><ArrowDown size={16} />Move to end</button>
          {isFolder && !archiveRoot && <><button disabled={disabled || busy} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); edit({ type: 'rename', entry }); }}><Pencil size={16} />Folder settings</button><button disabled={disabled || busy || !empty} title={empty ? 'Remove this empty folder' : 'Move everything out before removing this folder'} onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); edit({ type: 'remove', entry }); }}><Trash2 size={16} />Remove empty folder</button></>}
        </div></details>}
        {isFolder && <span className="home-folder-kind">{archiveRoot ? 'Archive' : entry.folder.disposition === 'on_hold' ? 'On hold folder' : 'Folder'}</span>}
      </div>{activeDrop && <span className="home-drop-feedback">{activeDrop === 'inside' ? `Move into ${title}` : activeDrop === 'before' ? 'Place before' : 'Place after'}</span>}
    </article>;
  }

  return <section ref={section} onClickCapture={event => { if (event.detail !== 0 && performance.now() < suppressClickUntil.current) { event.preventDefault(); event.stopPropagation(); suppressClickUntil.current = 0; } }} className={`home-section home-folders-section ${dragging ? 'is-pointer-dragging' : ''}`} aria-label={search ? 'Matching folders and projects' : current?.name || 'Your folders and projects'}>
    {!search && <nav className={`home-folder-breadcrumbs ${dragging ? 'is-dragging' : ''}`} aria-label="Folder location">{breadcrumb(null, 'Home', !parentId)}{trail.map((folder, index) => <span key={folder.id}><ChevronRight size={14} aria-hidden="true" />{breadcrumb(folder.id, folder.name, index === trail.length - 1)}</span>)}{dragging && <span className="home-drop-hint">Drop on a location to move there</span>}</nav>}
    <div className="home-section-heading"><div className="home-section-title"><h2>{search ? 'Folders & projects' : current ? 'Inside this folder' : 'Your projects'}</h2><span className="home-count">{entries.length + (search ? 0 : unavailableCount)}</span></div>{!search && <button className="home-new-folder" disabled={disabled || busy} onClick={() => edit({ type: 'create' })}><FolderPlus size={18} />New folder</button>}</div>
    {!search && <p className="home-folder-help">Drag the handle to arrange things. Drop in the middle of a folder to group them, or use <span>•••</span> to move with a menu.</p>}
    {!search && unavailableCount > 0 && <p className="home-folder-missing">This folder has {unavailableCount} saved {unavailableCount === 1 ? 'reference' : 'references'} currently unavailable in the workspace. Their places are preserved for when they return. A folder can only be removed once all its saved references have been moved out.</p>}
    {inArchive && <p className="home-unavailable-folders">Archived work stays available here and is left out of active suggestions. Use Restore to Home or Move to when you want it back. Existing tasks and schedules keep their own settings.</p>}
    {entries.length ? <><div className="home-folder-grid">{entries.slice(0, limit).map(card)}</div>{entries.length > limit && <button className="home-text-action" onClick={() => onLimit(limit + 12)}>Show more ({entries.length - limit} remaining)<ArrowRight size={16} /></button>}{limit > 6 && <button className="home-text-action" onClick={() => onLimit(6)}>Show fewer</button>}</> : <div className="home-empty" data-ash-drop-parent={parentId ?? ''}>{loading ? <LoaderCircle className="spin" size={25} /> : <FolderOpen size={26} />}<h3>{loading ? 'Opening your folders…' : search ? 'No matching folders or projects' : current ? 'A little room to organize' : 'Your projects belong here'}</h3><p>{loading ? 'Your saved layout is on its way.' : search ? 'Try a name or a word you remember.' : current ? 'Use a project’s Move to menu to bring it here. You can also create another folder inside this one.' : 'Connect your projects in Workspace, or create a folder to get started.'}</p></div>}
    {dragging && <div className="home-folder-drag-label" style={{ left: dragPoint.x, top: dragPoint.y }} aria-hidden="true"><GripVertical size={16} />{entryName(dragging)}</div>}
    <dialog ref={dialog} className="home-folder-dialog" onCancel={event => { event.preventDefault(); if (!busy) setEditor(null); }}>
      {editor && <form onSubmit={event => { event.preventDefault(); void submit(); }}><div className="home-folder-dialog-heading"><h2>{editor.type === 'create' ? 'A new folder' : editor.type === 'rename' ? 'Folder settings' : editor.type === 'remove' ? 'Remove this empty folder?' : 'Move to a folder'}</h2><button type="button" disabled={busy} aria-label="Close folder editor" onClick={() => setEditor(null)}><X size={21} /></button></div>
        {editor.type === 'create' || editor.type === 'rename' ? <><p>{editor.type === 'create' ? `Create inside ${pathLabel(parentId)}.` : 'Give this group a name that makes sense to you.'}</p><label htmlFor="ash-folder-name">Folder name</label><input id="ash-folder-name" name="name" autoFocus required maxLength={80} value={name} onChange={event => setName(event.target.value)} placeholder="For example, AI YouTube Channels" disabled={busy} /></> : editor.type === 'move' ? <><p>Choose where to keep <strong>{entryName(editor.entry)}</strong>. It will appear at the end of that folder.</p><AshFolderDestination key={entryKey(editor.entry)} layout={layout} destination={destination} onChange={setDestination} disabled={busy || disabled} excludeFolderId={editor.entry.kind === 'folder' ? editor.entry.id : undefined} /></> : <p><strong>{editor.entry.folder.name}</strong> is empty. Removing it leaves your projects and conversations unchanged.</p>}
        {(editor.type === 'create' || editor.type === 'rename') && <div className="home-folder-disposition"><label><input type="checkbox" checked={onHold} onChange={event => setOnHold(event.target.checked)} disabled={busy} />Treat this folder and everything inside as on hold</label><p>Ash will remember this work is parked, including nested folders. Existing tasks and schedules keep their own settings.</p></div>}
        {editorError && <p className="home-folder-dialog-error" role="alert">{editorError}</p>}<div className="home-folder-dialog-actions"><button type="button" disabled={busy} onClick={() => setEditor(null)}>Cancel</button><button className="home-primary-action" type="submit" disabled={disabled || busy || ((editor.type === 'create' || editor.type === 'rename') && !name.trim())}>{busy ? <LoaderCircle className="spin" size={17} /> : null}{busy ? 'Saving…' : editor.type === 'remove' ? 'Remove folder' : editor.type === 'move' ? 'Move here' : 'Save folder'}</button></div>
      </form>}
    </dialog>
  </section>;
}
