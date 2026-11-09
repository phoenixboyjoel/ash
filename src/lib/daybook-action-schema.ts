import { z } from 'zod';
import type { OrganizerItem } from './types';

// Full receipts preserve original captures as well as the narrowly editable fields.
// Keep below the hosted function's 4.5 MB response limit, including JSON escaping.
export const MAX_ACTION_RECEIPT_BYTES = 4 * 1024 * 1024;

const text = (length: number) => z.string().max(length).refine(value => !value.includes('\0'), 'Null characters are not allowed.');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}, 'Use a real calendar date.');

/** Deliberately narrower than the general organizer record schema. No source, raw capture or appointment fields. */
export const changesSchema = z.object({
  title: text(300).trim().min(1).optional(),
  body: text(12_000).optional(),
  nextAction: text(2_000).optional(),
  status: z.enum(['open', 'waiting', 'done', 'someday']).optional(),
  priority: z.number().int().min(1).max(3).optional(),
  dueDate: date.nullable().optional(),
  deferUntil: date.nullable().optional(),
  projectId: z.uuid().nullable().optional(),
}).strict();

const kind = z.enum(['project', 'task']);
const createSchema = z.object({
  operation: z.literal('create'), id: z.uuid(), kind,
  values: changesSchema.refine(value => typeof value.title === 'string', 'New records need a title.'),
}).strict();
const updateSchema = z.object({
  operation: z.literal('update'), id: z.uuid(), kind,
  expectedUpdatedAt: z.iso.datetime({ offset: true }),
  changes: changesSchema.refine(value => Object.keys(value).length > 0, 'Choose at least one change.'),
}).strict();

export const actionRequestSchema = z.object({
  requestId: z.uuid(), sourceText: text(6_000).min(1).refine(value => !!value.trim(), 'Describe the requested change.'),
  actions: z.array(z.discriminatedUnion('operation', [createSchema, updateSchema])).min(1).max(8),
}).strict().superRefine((request, context) => {
  const seen = new Set<string>();
  request.actions.forEach((action, index) => {
    if (seen.has(action.id)) context.addIssue({ code: 'custom', path: ['actions', index, 'id'], message: 'Each target can appear only once.' });
    seen.add(action.id);
    const fields = action.operation === 'create' ? action.values : action.changes;
    if (action.kind === 'project' && fields.projectId != null) context.addIssue({ code: 'custom', path: ['actions', index], message: 'Only a task can be linked to a project.' });
    if (fields.projectId === action.id) context.addIssue({ code: 'custom', path: ['actions', index], message: 'A record cannot link to itself.' });
  });
});

export type ActionChanges = z.infer<typeof changesSchema>;
export type ActionRequest = z.infer<typeof actionRequestSchema>;
export interface ActionReceipt { requestId: string; savedAt: string; items: OrganizerItem[] }
