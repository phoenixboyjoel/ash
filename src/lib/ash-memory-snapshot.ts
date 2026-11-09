import { z } from 'zod';
import { ashMemoryOrganizationSchema } from './ash-memory-organization';

export const ASH_MEMORY_SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024;
export const ASH_MEMORY_SNAPSHOT_MAX_ENTRIES = 2000;
export const ASH_MEMORY_SNAPSHOT_MAX_DISCUSSIONS = 5000;
export const ASH_MEMORY_SNAPSHOT_MAX_PROJECTS = 20_000;

const text = (maximum: number) => z.string().max(maximum).refine(value => !value.includes('\0'));
const timestamp = z.iso.datetime({ offset: true });
const sourceOrigin = z.string().max(2048).refine(value => {
  if (value === 'local') return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password;
  } catch { return false; }
}, 'Use an exact memory source origin.');
const reference = z.object({ kind: z.enum(['chat', 'organizer']), id: z.uuid() }).strict();
/** Source evidence only; importing a project does not confirm the owner's current intent. */
export const ashMemoryCatalogSchema = z.object({ needsReview: z.boolean(), summary: text(700),
  sourceUpdatedAt: timestamp.nullable(), observedAt: timestamp, sourceMissing: z.boolean() }).strict();
const project = z.object({ id: z.uuid(), title: text(300).min(1),
  status: z.enum(['open', 'waiting', 'done', 'archived', 'someday']), nextAction: text(2000), updatedAt: timestamp,
  catalog: ashMemoryCatalogSchema.optional() }).strict()
  .refine(value => !value.catalog?.needsReview || value.status === 'someday', 'Only unreviewed someday projects can await catalog review.');
const entry = z.object({ id: z.uuid(), text: text(2000).min(1), projectId: z.uuid().nullable(),
  revision: z.number().int().positive(), createdAt: timestamp, updatedAt: timestamp,
  source: reference.nullable(), isCorrection: z.boolean() }).strict()
  .refine(value => !value.isCorrection || value.source !== null, 'Corrections must retain their source reference.');
const discussion = z.object({ kind: z.enum(['chat', 'organizer']), id: z.uuid(), projectId: z.uuid().nullable(),
  projectTitle: text(300).min(1), userText: text(6000), assistantText: text(64000), createdAt: timestamp,
  status: z.enum(['completed', 'ready', 'clarification', 'saved', 'dismissed']) }).strict()
  .refine(value => value.kind === 'chat' ? value.status === 'completed' && value.projectId !== null : value.status !== 'completed',
    'Only eligible completed discussions can be shared.');

/** Portable owner memory data, with no credentials, action payloads, leases or hidden history. */
export const ashMemorySnapshotSchema = z.object({
  formatVersion: z.literal(1), sourceOrigin,
  sourceSnapshot: z.object({ generatedAt: timestamp, fetchedAt: timestamp }).strict(),
  projects: z.array(project).max(ASH_MEMORY_SNAPSHOT_MAX_PROJECTS),
  entries: z.array(entry).max(ASH_MEMORY_SNAPSHOT_MAX_ENTRIES),
  discussions: z.array(discussion).max(ASH_MEMORY_SNAPSHOT_MAX_DISCUSSIONS),
  organization: ashMemoryOrganizationSchema.optional(),
  coverage: z.object({ complete: z.literal(true), projects: z.number().int().nonnegative(),
    entries: z.number().int().nonnegative(), discussions: z.number().int().nonnegative() }).strict(),
}).strict().superRefine((value, context) => {
  for (const key of ['projects', 'entries', 'discussions'] as const) {
    if (value.coverage[key] !== value[key].length) context.addIssue({ code: 'custom', path: ['coverage', key], message: 'Coverage must match the complete snapshot.' });
  }
  if (new Set(value.projects.map(value => value.id.toLowerCase())).size !== value.projects.length ||
      new Set(value.entries.map(value => value.id.toLowerCase())).size !== value.entries.length ||
      new Set(value.discussions.map(value => `${value.kind}:${value.id.toLowerCase()}`)).size !== value.discussions.length) {
    context.addIssue({ code: 'custom', message: 'Duplicate memory records are not allowed.' });
  }
  if (value.organization) {
    const current = new Set(value.projects.map(project => project.id.toLowerCase()));
    const present = new Set(value.organization.projects.filter(project => project.available).map(project => project.projectId.toLowerCase()));
    if (current.size !== present.size || [...current].some(id => !present.has(id)) || value.organization.projects.some(project => !project.available && current.has(project.projectId.toLowerCase()))) {
      context.addIssue({ code: 'custom', path: ['organization', 'projects'], message: 'Organization must cover every current project and mark missing references unavailable.' });
    }
  }
});

export type AshMemorySnapshot = z.infer<typeof ashMemorySnapshotSchema>;
export type AshMemoryCatalog = z.infer<typeof ashMemoryCatalogSchema>;
export function validateAshMemorySnapshot(value: unknown): AshMemorySnapshot {
  return ashMemorySnapshotSchema.parse(value);
}
