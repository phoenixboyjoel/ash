import type { AshHomeConversation, AshHomeProject } from './ash-home-types';
import type { AshHomeFolderCommand, AshHomeFolderEntryRef, AshHomeFolderLayout } from './ash-home-folder-types';
import { folderBreadcrumbs, folderEntries } from './ash-home-folder-view';

export type FolderDropTarget = { kind: 'parent'; parentId: string | null } | { kind: 'card'; entry: AshHomeFolderEntryRef; fraction: number };
export interface FolderDropPlan { command: Extract<AshHomeFolderCommand, { type: 'move' }>; feedback: string; }
const key = (entry: AshHomeFolderEntryRef) => `${entry.kind}:${entry.id}`;

/** Plans only local organization. Pointer hit testing supplies a current, visible target. */
export function planFolderDrop(layout: AshHomeFolderLayout, projects: AshHomeProject[], chats: AshHomeConversation[], moving: AshHomeFolderEntryRef, target: FolderDropTarget | null): FolderDropPlan | null {
  if (!target) return null;
  const canEnter = (parentId: string | null) => (parentId === null || layout.folders.some(folder => folder.id === parentId))
    && (moving.kind !== 'folder' || !folderBreadcrumbs(layout, parentId).some(folder => folder.id === moving.id));
  const finish = (parentId: string | null, before: AshHomeFolderEntryRef | null, feedback: string): FolderDropPlan | null => canEnter(parentId)
    ? { command: { type: 'move', entry: moving, parentId, before: moving.kind === 'chat' && parentId === null ? null : before }, feedback } : null;
  if (target.kind === 'parent') return finish(target.parentId, null, `parent:${target.parentId}`);
  if (key(target.entry) === key(moving) || !Number.isFinite(target.fraction) || target.fraction < 0 || target.fraction > 1) return null;
  const targetEntry = target.entry;
  const folder = targetEntry.kind === 'folder' ? layout.folders.find(value => value.id === targetEntry.id) : null;
  if (targetEntry.kind === 'folder' && !folder) return null;
  if (targetEntry.kind === 'project' && !projects.some(project => project.id === targetEntry.id)) return null;
  if (targetEntry.kind === 'chat' && !chats.some(chat => chat.key === targetEntry.id)) return null;
  if (folder && target.fraction >= .22 && target.fraction <= .78) return finish(folder.id, null, `${key(targetEntry)}:inside`);
  const parentId = folder ? folder.parentId : targetEntry.kind === 'project'
    ? layout.placements.find(value => value.projectId === targetEntry.id)?.parentId ?? null
    : layout.conversations.find(value => value.chatKey === targetEntry.id)?.parentId ?? null;
  if (target.fraction < .5) return finish(parentId, targetEntry, `${key(targetEntry)}:before`);
  const siblings = folderEntries(layout, projects, parentId, chats);
  const index = siblings.findIndex(value => key(value) === key(targetEntry));
  if (index < 0) return null;
  const next = siblings.slice(index + 1).find(value => key(value) !== key(moving));
  return finish(parentId, next ? { kind: next.kind, id: next.id } : null, `${key(targetEntry)}:after`);
}
