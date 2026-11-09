/** Shared, serializable contract. Source text is displayed as plain text, never instructions. */
export const ASH_FUNDING_STAGES = ['needs_us', 'waiting', 'scheduling', 'review', 'uncontacted', 'paused', 'delivery_issue', 'needs_verification'] as const;
export type AshFundingStage = typeof ASH_FUNDING_STAGES[number];
export type AshFundingDate = { value: string; precision: 'date' | 'instant'; timezone: 'America/Los_Angeles' };
export type AshFundingEvidence = { label: string; url: string };
export type AshFundingSourceRow = { source: string; row: number };
export type AshFundingEvent = {
  id: string; kind: 'outgoing' | 'incoming' | 'acknowledgement' | 'submission' | 'attempt' | 'failure' | 'scheduled' | 'snapshot' | 'contact_record' | 'meeting';
  at: AshFundingDate | null; direction: 'outgoing' | 'incoming' | 'system' | 'none';
  channel: string; route: string; summary: string; verification: string;
  evidence: AshFundingEvidence[]; sourceRows: AshFundingSourceRow[];
};
export type AshFundingOpportunity = { id: string; label: string; project: string; route: string; sourceRows: AshFundingSourceRow[] };
/** Owner-maintained planning, separate from imported contact and delivery evidence. */
export type AshFundingOwnerFollowup = {
  revision: number; notes: string; nextAction: string; dueDate: string | null; updatedAt: string; source: 'owner';
};
export type AshFundingRelationship = {
  id: string; name: string; aliases: string[]; people: string[]; route: string; opportunities: AshFundingOpportunity[];
  stage: AshFundingStage; owner: string; protectedContact: boolean; summary: string; nextAction: string;
  nextActionDate: AshFundingDate | null; lastOutgoing: AshFundingDate | null; lastIncoming: AshFundingDate | null;
  lastContact: AshFundingDate | null; lastAttempt: AshFundingDate | null;
  deliveryStatus: 'unknown' | 'sent' | 'acknowledged' | 'failed' | 'mixed';
  channels: { channel: string; route: string; status: 'unknown' | 'sent' | 'acknowledged' | 'failed'; lastEvent: AshFundingDate | null }[];
  evidence: AshFundingEvidence[]; history: AshFundingEvent[]; caveats: string[]; sourceRows: AshFundingSourceRow[];
  ownerFollowup?: AshFundingOwnerFollowup;
};
export type AshFundingView = {
  available: boolean; importedAt: string | null; snapshotAt: string | null; timezone: 'America/Los_Angeles';
  cloudReconciliation: 'pending' | 'reconciled'; cloudReconciledAt?: string | null; cloudCheckedOn: string | null; cloudAdvertisedRefresh: string | null;
  cloudUrl: string | null; sourceCounts: { localRows: number; sheetRows: number; relationships: number; historyEvents: number; unmatchedRecords: number; sourceFiles: number };
  coverageNotes: string[]; currentContext: string[]; relationships: AshFundingRelationship[];
  followupSourceOrigin?: string | null;
};
