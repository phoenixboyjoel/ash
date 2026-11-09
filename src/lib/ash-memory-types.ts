/** Browser-safe shared memory shapes. No runtime, database or credentials. */
export type AshMemorySourceKind = 'chat' | 'organizer';
export interface AshMemorySourceRef { kind: AshMemorySourceKind; id: string }
export interface AshMemoryEntry {
  id: string; text: string; projectId: string | null; revision: number;
  forgotten: boolean; createdAt: string; updatedAt: string;
  source: AshMemorySourceRef | null;
}
export interface AshMemoryDiscussion {
  kind: AshMemorySourceKind; id: string; projectId: string | null; projectTitle: string;
  userText: string; assistantText: string; shortened: boolean; createdAt: string;
  status: string; forgotten: boolean;
}
export interface AshMemoryView {
  available: boolean; reason?: string; sourceOrigin: string | null;
  entries: AshMemoryEntry[]; discussions: AshMemoryDiscussion[];
  projects: Array<{ id: string; title: string }>;
  moreDiscussions: boolean;
  moreEntries?: boolean;
}
export interface AshMemoryContext {
  text: string; entryIds: string[]; sources: AshMemorySourceRef[];
  projectCount: number; truncated: boolean;
  macSourceIds?: string[];
}
