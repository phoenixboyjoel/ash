import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AshHomeFolderLayout } from './ash-home-folder-types';

const safeInteger = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const timestamp = z.iso.datetime({ offset: true });
const text = (maximum: number) => z.string().min(1).max(maximum).refine(value => !!value.trim() && !value.includes('\0'));
const uuid = z.uuid(), parentId = uuid.nullable();
const folder = z.object({ id: uuid, name: text(80).refine(value => !/[\u0000-\u001f\u007f]/.test(value)), parentId, position: safeInteger, disposition: z.enum(['normal', 'on_hold', 'archived']) }).strict();
const project = z.object({ projectId: uuid, parentId, position: safeInteger, title: text(300), available: z.boolean() }).strict();
const conversation = z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), title: text(300), parentId: uuid, position: safeInteger,
  source: z.enum(['codex', 'chatgpt', 'ash', 'unknown']), available: z.boolean(), updatedAt: timestamp.nullable() }).strict();

/** A complete owner-created organizational map, never a project status or instruction channel. */
export const ashMemoryOrganizationSchema = z.object({ revision: safeInteger, updatedAt: timestamp.nullable(),
  folders: z.array(folder).max(200), projects: z.array(project).max(20_000), conversations: z.array(conversation).max(20_000),
  coverage: z.object({ complete: z.literal(true), folders: safeInteger, projects: safeInteger, conversations: safeInteger }).strict(),
}).strict().superRefine((value, context) => {
  const issue = (message: string) => context.addIssue({ code: 'custom', message });
  const archives = value.folders.filter(folder => folder.disposition === 'archived');
  if (archives.length > 1 || archives.some(folder => folder.name !== 'Archive' || folder.parentId !== null)) issue('Organization may have only one protected root Archive.');
  for (const key of ['folders', 'projects', 'conversations'] as const) if (value.coverage[key] !== value[key].length) issue('Organization coverage must match the complete map.');
  const folders = new Map(value.folders.map(folder => [folder.id.toLowerCase(), folder]));
  if (folders.size !== value.folders.length || new Set(value.projects.map(project => project.projectId.toLowerCase())).size !== value.projects.length ||
      new Set(value.conversations.map(conversation => conversation.id)).size !== value.conversations.length) issue('Organization identities must be unique.');
  const positions = new Set<string>();
  for (const record of [...value.folders, ...value.projects, ...value.conversations]) {
    const parent = record.parentId?.toLowerCase() ?? null;
    if (parent !== null && !folders.has(parent)) issue('Organization parent references must exist.');
    const location = JSON.stringify([parent, record.position]);
    if (positions.has(location)) issue('Organization positions must be unique within each folder.');
    positions.add(location);
  }
  for (const folder of value.folders) {
    const seen = new Set<string>(); let cursor: string | null = folder.id.toLowerCase();
    while (cursor !== null) {
      if (seen.has(cursor)) { issue('Organization folders cannot contain cycles.'); break; }
      seen.add(cursor);
      if (seen.size > 8) { issue('Organization folders cannot exceed eight levels.'); break; }
      const current = folders.get(cursor); if (!current) break;
      cursor = current.parentId?.toLowerCase() ?? null;
    }
  }
});
export type AshMemoryOrganization = z.infer<typeof ashMemoryOrganizationSchema>;
export type AshMemoryOrganizationConversation = AshMemoryOrganization['conversations'][number];

export function organizationConversationId(sourceOrigin: string, rawChatKey: string) {
  return createHash('sha256').update(JSON.stringify(['ash-folder-conversation-v1', sourceOrigin, rawChatKey]), 'utf8').digest('hex');
}
export function organizationFolderPath(organization: AshMemoryOrganization, parentId: string | null): AshMemoryOrganization['folders'] {
  const byId = new Map(organization.folders.map(folder => [folder.id.toLowerCase(), folder]));
  const result: AshMemoryOrganization['folders'] = [], seen = new Set<string>();
  let cursor = parentId?.toLowerCase() ?? null;
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor); const folder = byId.get(cursor); if (!folder) break;
    result.unshift(folder); cursor = folder.parentId?.toLowerCase() ?? null;
  }
  return result;
}
export function organizationLocation(organization: AshMemoryOrganization, parentId: string | null) {
  const path = organizationFolderPath(organization, parentId);
  return { folderPath: path.map(({ id, name }) => ({ id, name })), onHold: path.some(folder => folder.disposition === 'on_hold'), archived: path.some(folder => folder.disposition === 'archived') };
}
export interface OrganizationProjectInput { id: string; title: string; status: string; }
export interface OrganizationConversationInput { title: string; source: 'codex' | 'chatgpt' | 'ash' | 'unknown'; available: boolean; updatedAt: string | null; }
/** Unknown/dormant references remain visible without inventing content or exporting raw conversation keys. */
export function buildAshMemoryOrganization(input: { layout: AshHomeFolderLayout; updatedAt: string | null; sourceOrigin: string;
  projects: OrganizationProjectInput[]; conversations: Map<string, OrganizationConversationInput>; missingProjectTitles?: Map<string, string> }): AshMemoryOrganization {
  const { layout } = input;
  const known = new Map(input.projects.map(project => [project.id.toLowerCase(), project]));
  const missingTitles = new Map([...(input.missingProjectTitles ?? [])].map(([id, title]) => [id.toLowerCase(), title]));
  const projects: AshMemoryOrganization['projects'] = layout.placements.map(placement => {
    const current = known.get(placement.projectId.toLowerCase());
    return { ...placement, title: (current?.title ?? missingTitles.get(placement.projectId.toLowerCase()) ?? 'Unavailable saved project').slice(0, 300), available: !!current };
  });
  const placed = new Set(layout.placements.map(placement => placement.projectId.toLowerCase()));
  let rootPosition = Math.max(-1, ...layout.folders.filter(folder => folder.parentId === null).map(folder => folder.position), ...layout.placements.filter(project => project.parentId === null).map(project => project.position)) + 1;
  const unplaced = input.projects.filter(project => !placed.has(project.id.toLowerCase())).sort((a, b) => Number(['done', 'archived'].includes(a.status)) - Number(['done', 'archived'].includes(b.status)) || a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  for (const project of unplaced) projects.push({ projectId: project.id, title: project.title.slice(0, 300), parentId: null, position: rootPosition++, available: true });
  const conversations = layout.conversations.map(placement => {
    const current = input.conversations.get(placement.chatKey);
    return { id: organizationConversationId(input.sourceOrigin, placement.chatKey), title: (current?.title ?? 'Unavailable conversation').slice(0, 300),
      parentId: placement.parentId, position: placement.position, source: current?.source ?? 'unknown', available: current?.available ?? false, updatedAt: current?.updatedAt ?? null };
  });
  return ashMemoryOrganizationSchema.parse({ revision: layout.revision, updatedAt: input.updatedAt,
    folders: layout.folders.map(folder => ({ ...folder, disposition: folder.disposition ?? 'normal' })), projects, conversations,
    coverage: { complete: true, folders: layout.folders.length, projects: projects.length, conversations: conversations.length } });
}
