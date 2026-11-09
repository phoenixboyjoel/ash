/** Local Home organization only: these identities never replace a saved project. */
export interface AshHomeFolder { id: string; name: string; parentId: string | null; position: number; disposition?: 'normal' | 'on_hold' | 'archived'; }
export interface AshHomePlacement { projectId: string; parentId: string | null; position: number; }
export interface AshHomeConversationPlacement { chatKey: string; parentId: string | null; position: number; }
export interface AshHomeFolderLayout { revision: number; folders: AshHomeFolder[]; placements: AshHomePlacement[]; conversations: AshHomeConversationPlacement[]; }
export interface AshHomeFolderEntryRef { kind: 'folder' | 'project' | 'chat'; id: string; }
export type AshHomeFolderCommand =
  | { type: 'create'; id: string; name: string; parentId: string | null; disposition?: 'normal' | 'on_hold' }
  | { type: 'rename'; id: string; name: string; disposition?: 'normal' | 'on_hold' }
  | { type: 'move'; entry: AshHomeFolderEntryRef; parentId: string | null; before: AshHomeFolderEntryRef | null }
  | { type: 'archive' | 'restore'; entry: { kind: 'folder' | 'project'; id: string } }
  | { type: 'remove'; id: string };
export interface AshHomeFolderRequest {
  sourceOrigin: string; expectedRevision: number; requestId: string; command: AshHomeFolderCommand;
}
export const ASH_HOME_FOLDER_LIMIT = 200;
export const ASH_HOME_FOLDER_NAME_LIMIT = 80;
export const ASH_HOME_FOLDER_DEPTH_LIMIT = 8;
