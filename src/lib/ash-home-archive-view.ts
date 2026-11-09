import type { AshHomeConversation, AshHomeProject } from './ash-home-types';
import type { AshHomeFolderLayout } from './ash-home-folder-types';
import { entryIsArchived } from './ash-home-folder-view';

/** Explicit chat placement wins; otherwise retain a shared chat if any linked project is active. */
export function homeConversationIsArchived(layout: AshHomeFolderLayout, chat: AshHomeConversation, projects: AshHomeProject[]) {
  if (entryIsArchived(layout, { kind: 'chat', id: chat.key })) return true;
  return chat.projectIds.length > 0 && chat.projectIds.every(id =>
    entryIsArchived(layout, { kind: 'project', id }) || projects.find(project => project.id === id)?.status === 'archived');
}
