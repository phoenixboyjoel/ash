import type { AshHomeProject, AshHomeConversation } from './ash-home-types';
import type { AshHomeFolder, AshHomeFolderLayout, AshHomeFolderEntryRef } from './ash-home-folder-types';
import { orderHomeProjects } from './ash-home-view';
import type { OrganizerItem } from './types';

export type AshHomeFolderEntry =
  | { kind: 'folder'; id: string; folder: AshHomeFolder }
  | { kind: 'project'; id: string; project: AshHomeProject }
  | { kind: 'chat'; id: string; chat: AshHomeConversation };

/** Saved order is authoritative. Newly observed projects append at Home; missing ones keep their saved place. */
export function folderEntries(layout: AshHomeFolderLayout, projects: AshHomeProject[], parentId: string | null, chats: AshHomeConversation[] = []): AshHomeFolderEntry[] {
  const byId = new Map(projects.map(project => [project.id, project]));
  const saved = new Set(layout.placements.map(placement => placement.projectId));
  const positioned: { position: number; entry: AshHomeFolderEntry }[] = layout.folders
    .filter(folder => folder.parentId === parentId)
    .map(folder => ({ position: folder.position, entry: { kind: 'folder', id: folder.id, folder } }));
  for (const placement of layout.placements) {
    const project = byId.get(placement.projectId);
    if (project && placement.parentId === parentId) positioned.push({ position: placement.position, entry: { kind: 'project', id: project.id, project } });
  }
  if (parentId !== null) {
    const byKey = new Map(chats.map(chat => [chat.key, chat]));
    for (const placement of layout.conversations) {
      const chat = byKey.get(placement.chatKey);
      if (chat && placement.parentId === parentId) positioned.push({ position: placement.position, entry: { kind: 'chat', id: chat.key, chat } });
    }
  }
  const result = positioned.sort((a, b) => a.position - b.position || a.entry.kind.localeCompare(b.entry.kind) || a.entry.id.localeCompare(b.entry.id)).map(value => value.entry);
  if (parentId === null) for (const project of orderHomeProjects(projects.filter(project => !saved.has(project.id)))) result.push({ kind: 'project', id: project.id, project });
  return result;
}

/** Root is represented by the caller's Home link. The returned chain includes the current folder. */
export function folderBreadcrumbs(layout: AshHomeFolderLayout, parentId: string | null): AshHomeFolder[] {
  const byId = new Map(layout.folders.map(folder => [folder.id, folder])), seen = new Set<string>();
  const result: AshHomeFolder[] = [];
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId); const folder = byId.get(parentId); if (!folder) break;
    result.unshift(folder); parentId = folder.parentId;
  }
  return result;
}

/** Archive is explicit owner organization, never inferred from a label or canonical status. */
export function folderIsArchived(layout: AshHomeFolderLayout, parentId: string | null): boolean {
  return folderBreadcrumbs(layout, parentId).some(folder => folder.disposition === 'archived');
}
export function entryIsArchived(layout: AshHomeFolderLayout, entry: AshHomeFolderEntryRef): boolean {
  const parentId = entry.kind === 'folder' ? entry.id : entry.kind === 'project'
    ? layout.placements.find(value => value.projectId === entry.id)?.parentId
    : layout.conversations.find(value => value.chatKey === entry.id)?.parentId;
  return folderIsArchived(layout, parentId ?? null);
}

/** Retrieval filtering only. All original records remain saved; explicit historical targets remain available. */
export function archiveContextSelection(layout: AshHomeFolderLayout, items: readonly OrganizerItem[], query: string, selectedProjectId: string | null = null) {
  const placements = new Map(layout.placements.map(value => [value.projectId.toLowerCase(), value]));
  const archivedProjects = new Set(layout.placements.filter(value => folderIsArchived(layout, value.parentId)).map(value => value.projectId.toLowerCase()));
  const stop = new Set('about after again also and are ash been before can could for from have help how into just like make memory more need next now only our please project projects remember should some tell that the their them then there these this those through update use want was were what when where which will with work would you your task tasks create set mark add change step'.split(' '));
  const words = [...new Set(query.slice(0, 6000).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,31}/gu) ?? [])].filter(word => !stop.has(word)).slice(0, 32);
  const allArchived = /\barchiv(?:e|ed|es|ing)\b/i.test(query);
  const requestedProjects = new Set<string>();
  if (selectedProjectId) requestedProjects.add(selectedProjectId.toLowerCase());
  for (const project of items.filter(item => item.kind === 'project')) {
    const path = folderBreadcrumbs(layout, placements.get(project.id.toLowerCase())?.parentId ?? null).filter(folder => folder.disposition !== 'archived').map(folder => folder.name).join(' ');
    if (allArchived || query.toLowerCase().includes(project.id.toLowerCase()) || words.some(word => `${project.title} ${path}`.toLowerCase().includes(word))) requestedProjects.add(project.id.toLowerCase());
  }
  const archivedIds = new Set<string>();
  const result = items.filter(item => {
    const projectId = item.kind === 'project' ? item.id : item.projectId;
    if (!projectId || !archivedProjects.has(projectId.toLowerCase())) return true;
    archivedIds.add(item.id.toLowerCase());
    return allArchived || requestedProjects.has(projectId.toLowerCase()) || query.toLowerCase().includes(item.id.toLowerCase()) || words.some(word => item.title.toLowerCase().includes(word));
  });
  return { items: result, archivedIds };
}
