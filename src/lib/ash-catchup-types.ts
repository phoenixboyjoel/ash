import type { AshMacMemoryRecord, AshMacMemoryScope } from './ash-mac-memory-types';

/** Review state is local attention management, separate from remembering or forgetting. */
export type AshCatchUpCategory = 'reports' | 'attention' | 'memories';
export type AshCatchUpFilter = 'pending' | 'reviewed' | 'snoozed';
export type AshCatchUpAction = 'review' | 'snooze' | 'restore';
export interface AshCatchUpEntry extends AshMacMemoryRecord {
  category: AshCatchUpCategory;
  reviewRevision: number;
  reviewedRevision: number | null;
  snoozedUntil: string | null;
}
export interface AshCatchUpGroup {
  category: AshCatchUpCategory;
  total: number;
  records: AshCatchUpEntry[];
  offset: number;
  nextOffset: number | null;
  more: boolean;
}
export interface AshCatchUpView {
  filter: AshCatchUpFilter;
  category: 'all' | AshCatchUpCategory;
  groups: AshCatchUpGroup[];
  counts: { pending: number; reviewed: number; snoozed: number };
}
export interface AshCatchUpViewInput extends AshMacMemoryScope {
  filter?: AshCatchUpFilter;
  category?: 'all' | AshCatchUpCategory;
  offset?: number;
}
export interface AshCatchUpChangeInput extends AshMacMemoryScope {
  id: string;
  requestId: string;
  expectedRevision: number;
  expectedReviewRevision: number;
  action: AshCatchUpAction;
}
export interface AshCatchUpChangeResult {
  id: string;
  revision: number;
  reviewRevision: number;
  reviewedRevision: number | null;
  snoozedUntil: string | null;
  action: AshCatchUpAction;
  replayed: boolean;
}
