export const ASH_STUDIO_STAGES = ['idea', 'prototype', 'production', 'shipped', 'on_hold'] as const;
export type AshStudioStage = typeof ASH_STUDIO_STAGES[number];
export const ASH_STUDIO_STAGE_LABELS: Record<AshStudioStage, string> = {
  idea: 'Idea', prototype: 'Prototype', production: 'In production', shipped: 'Shipped', on_hold: 'On hold',
};
export interface AshStudioFields {
  title: string; summary: string; engine: string; nextStep: string;
  stage: AshStudioStage; linkedProjectId: string | null;
}
export interface AshStudioEntry extends AshStudioFields { id: string; createdAt: string; updatedAt: string; }
export interface AshStudioRegistry { revision: number; entries: AshStudioEntry[]; }
export interface AshStudioView {
  sourceOrigin: string | null; available: boolean; registry: AshStudioRegistry; memoryStatus: 'recall_and_export';
}
export interface AshStudioRequest {
  sourceOrigin: string; requestId: string; expectedRevision: number;
  command: { type: 'create' | 'update'; id: string; fields: AshStudioFields };
}
