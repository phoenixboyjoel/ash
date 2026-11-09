import type { ItemStatus } from './types';
import type { AshHomeFolderLayout } from './ash-home-folder-types';

export interface AshHomeProject {
  id: string; title: string; body: string; nextAction: string; status: ItemStatus;
  updatedAt: string; catalogId: string | null; chatKeys: string[]; needsReview: boolean; sourceMissing: boolean;
  importedSummary: string | null;
}
export interface AshHomeConversation {
  key: string; title: string; summary: string; updatedAt: string | null;
  kind: 'catalog' | 'ash-project' | 'ash-home'; source: 'codex' | 'chatgpt' | 'ash';
  projectIds: string[]; starred: boolean; available: boolean; url: string | null; projectId: string | null;
  historyId?: string; historyWarnings?: number; sourceArchived?: boolean;
}
export interface AshHomeView {
  sourceOrigin: string | null; available: boolean; displayName: string; timezone: string;
  fetchedAt: string | null; generatedAt: string | null; stale: boolean; lastError: string | null;
  catalogObservedAt: string | null; projects: AshHomeProject[]; chats: AshHomeConversation[];
  homeChatKey: 'ash-home'; coverage: string;
  folderLayout: AshHomeFolderLayout;
}
