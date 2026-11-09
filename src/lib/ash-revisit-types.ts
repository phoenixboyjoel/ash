import type { OrganizerItem } from './types';
import type { AshMacReference } from './ash-selected-memory-types';

export type RevisitCadence = 7 | 14 | 30 | 60;
export type RevisitFilter = 'suggested' | 'later' | 'dismissed';
export type RevisitAction = 'review' | 'snooze' | 'dismiss' | 'restore' | 'cadence';
export interface RevisitTarget { kind: 'project' | 'mac_project_note'; id: string; installationId?: string }
export interface RevisitControl {
  key: string; revision: number; thresholdDays: RevisitCadence;
  snoozedUntil: string | null; dismissed: boolean; lastReviewedAt: string | null;
}
export interface RevisitActivity {
  projectId: string; at: string; kind: 'saved_change' | 'discussion' | 'memory_edit';
}
export interface RevisitCard {
  key: string; target: RevisitTarget; fingerprint: string; title: string;
  projectId: string | null; mode: 'quiet' | 'due' | 'current' | 'project_note';
  nextStep: string; nextStepSource: 'project' | 'task' | 'suggestion';
  reasons: string[]; attentionAt: string; attentionKind: RevisitActivity['kind'] | 'saved_record';
  quietDays: number; openTaskCount: number; dueDate: string | null;
  control: RevisitControl; returnAt: string | null; macReference?: AshMacReference;
}
export interface RevisitSelection {
  suggestions: RevisitCard[]; later: RevisitCard[]; dismissed: RevisitCard[];
  eligibleCount: number; quietCount: number;
}
export interface RevisitEngineInput {
  items: readonly OrganizerItem[]; activities: readonly RevisitActivity[];
  controls: readonly RevisitControl[]; now: Date; timezone: string;
  archivedProjectIds?: readonly string[];
}
export interface RevisitView {
  available: boolean; sourceOrigin: string | null; generatedAt: string;
  filter: RevisitFilter; projects: RevisitCard[]; projectNotes: RevisitCard[];
  counts: Record<RevisitFilter, number>; moreProjects: boolean; moreProjectNotes: boolean;
  projectOffset: number; noteOffset: number; totalProjects: number; totalProjectNotes: number;
  eligibleProjects: number; quietProjects: number;
  sourceFreshness: { fetchedAt: string | null; stale: boolean; error: boolean };
  macNotesAvailable: boolean; macLastSuccessAt: string | null;
  macInstallationId: string | null;
}
export interface RevisitChange {
  sourceOrigin: string; target: RevisitTarget; expectedFingerprint: string;
  expectedRevision: number; requestId: string; action: RevisitAction; thresholdDays?: RevisitCadence;
}
export interface RevisitReceipt { key: string; control: RevisitControl; action: RevisitAction; replayed: boolean }

export const revisitKey = (target: RevisitTarget) => target.kind === 'project'
  ? `project:${target.id}` : `mac:${target.installationId}:${target.id}`;
export const emptyRevisitControl = (key: string): RevisitControl => ({key, revision:0, thresholdDays:14,
  snoozedUntil:null, dismissed:false, lastReviewedAt:null});
