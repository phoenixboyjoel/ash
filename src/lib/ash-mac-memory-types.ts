/** Browser-safe Mac reference data. Imported agent reports are not owner-confirmed facts. */
export type AshMacMemoryKind = 'memory_file' | 'background_run';
export type AshMacMemoryOutcome = 'saved' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'skipped';
export interface AshMacMemoryScope { sourceOrigin: string; installationId: string }
export interface AshMacMemoryRecord {
  id: string; kind: AshMacMemoryKind; title: string; text: string; shortened: boolean;
  occurredAt: string; updatedAt: string; importedAt: string; sourceLabel: string;
  outcome: AshMacMemoryOutcome; revision: number; controlRevision: number;
  sourceAvailable: boolean; forgotten: boolean; correctionId: string | null;
  evidence: 'reported_only';
}
export interface AshMacMemoryStats {
  total: number; available: number; unavailable: number; forgotten: number;
  memoryFiles: number; backgroundRuns: number;
  generatedAt: string | null; importedAt: string | null;
}
export interface AshMacMemoryView {
  records: AshMacMemoryRecord[]; more: boolean; offset: number; nextOffset: number | null;
  stats: AshMacMemoryStats;
}
export interface AshMacMemoryImportResult {
  applied: boolean; replayed: boolean; changedRecords: number; unavailableRecords: number;
  stats: AshMacMemoryStats;
}
export interface AshMacMemoryControlResult {
  id: string; forgotten: boolean; controlRevision: number; sourceAvailable: boolean; correctionId: string | null;
}
export interface AshMacMemoryCorrectionResult {
  id: string; memoryId: string; revision: number; sourceId: string; sourceRevision: number; replayed: boolean;
}
