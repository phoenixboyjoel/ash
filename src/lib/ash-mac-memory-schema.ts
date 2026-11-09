import { z } from 'zod';
import { StoreError } from './store';

export const ASH_MAC_MEMORY_MAX_BYTES = 5 * 1024 * 1024;
export const ASH_MAC_MEMORY_MAX_RECORDS = 2000;
const text = (max: number) => z.string().max(max).refine(value => !value.includes('\0'));
const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
export const ashMacMemoryScopeSchema = z.object({
  installationId: z.uuid(),
  sourceOrigin: z.string().max(2048).refine(value => {
    try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value && !url.username && !url.password; }
    catch { return false; }
  }, 'Use an exact HTTPS source origin.'),
}).strict();
export const ashMacMemoryNativeRecordSchema = z.object({
  id: z.uuid(), kind: z.enum(['memory_file', 'background_run']), title: text(300).min(1),
  text: text(262144).min(1), occurredAt: timestamp, updatedAt: timestamp,
  outcome: z.enum(['saved', 'succeeded', 'failed', 'cancelled', 'timed_out', 'skipped']),
  sourceLabel: text(300).min(1),
}).strict().refine(value => value.kind === 'memory_file' ? value.outcome === 'saved' : value.outcome !== 'saved',
  'Memory files and completed background attempts have different outcome labels.')
  .refine(value => value.kind !== 'background_run' || value.text.length <= 65536, 'Background reports must fit their complete text limit.');
export const ashMacMemorySnapshotSchema = z.object({
  formatVersion: z.literal(1), ...ashMacMemoryScopeSchema.shape,
  generatedAt: timestamp, complete: z.literal(true),
  records: z.array(ashMacMemoryNativeRecordSchema).max(ASH_MAC_MEMORY_MAX_RECORDS),
  coverage: z.object({ memoryFiles: z.number().int().nonnegative(), backgroundRuns: z.number().int().nonnegative() }).strict(),
}).strict().superRefine((value, context) => {
  if (new Set(value.records.map(record => record.id)).size !== value.records.length) {
    context.addIssue({ code: 'custom', path: ['records'], message: 'Duplicate source identifiers are not allowed.' });
  }
  if (value.coverage.memoryFiles !== value.records.filter(record => record.kind === 'memory_file').length ||
    value.coverage.backgroundRuns !== value.records.filter(record => record.kind === 'background_run').length) {
    context.addIssue({ code: 'custom', path: ['coverage'], message: 'Coverage must match the complete selected source inventory.' });
  }
});
export type AshMacMemorySnapshot = z.infer<typeof ashMacMemorySnapshotSchema>;
export type AshMacMemoryNativeRecord = z.infer<typeof ashMacMemoryNativeRecordSchema>;
/** Transport must additionally bind the configured installation/origin and bound raw response bytes. */
export function validateAshMacMemorySnapshot(value: unknown): AshMacMemorySnapshot {
  const parsed = ashMacMemorySnapshotSchema.parse(value);
  if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > ASH_MAC_MEMORY_MAX_BYTES) {
    throw new StoreError('Mac memory exceeds the complete import limit. Nothing was imported.', 503);
  }
  return parsed;
}
