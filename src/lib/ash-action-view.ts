import type { AshMacReference } from './ash-selected-memory-types';

export type AshActionStatus = 'planning' | 'ready' | 'clarification' | 'failed' | 'saving' | 'uncertain' | 'saved' | 'conflict' | 'dismissed';
export interface AshActionPreview {
  operation: 'create' | 'update'; kind: 'project' | 'task'; id: string; title: string;
  fields: Array<{ name: string; before: string | null; after: string | null }>;
}
export interface AshActionProposalView {
  requestId: string; projectId: string | null; status: AshActionStatus;
  createdAt: string; updatedAt: string; message: string; reply: string; error: string | null;
  previews: AshActionPreview[];
  receipt?: { requestId: string; savedAt: string; items: Array<{ id: string; kind: string; title: string }> };
  syncWarning?: string;
  macReference?: AshMacReference;
}
export interface AshActionView {
  available: boolean; reason?: string; proposals: AshActionProposalView[];
}

