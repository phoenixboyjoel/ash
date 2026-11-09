import type { Client } from '@libsql/client';
import { createHash } from 'node:crypto';
import { getDaybookSource, validateDaybookSnapshot } from './daybook-source';
import { readAshStudioRegistry } from './ash-studio-store';
import { organizationLocation, type AshMemoryOrganization } from './ash-memory-organization';
import type { AshMemorySnapshot } from './ash-memory-snapshot';
import type { AshStudioRegistry } from './ash-studio-types';
import { OWNER_ID, StoreError } from './store';

export const ASH_STUDIO_MEMORY_MAX_BYTES = 800_000;
type PortableNote = AshMemorySnapshot['entries'][number];
export interface StudioMemoryNote { note: PortableNote; studioId: string; title: string; archived: boolean; linkedMissing: boolean; }
const configuration = () => JSON.stringify([process.env.DAYBOOK_SOURCE_URL, process.env.DAYBOOK_SOURCE_TOKEN_FILE, process.env.APP_URL, process.env.ASH_DESKTOP_RUNTIME, process.env.NODE_ENV, process.env.VERCEL]);
export interface StudioMemoryScope { origin: string; fingerprint: string; }
/** Resolve the active connection before opening an export read transaction. */
export async function prepareAshStudioMemory(origin: string, owner = OWNER_ID): Promise<StudioMemoryScope | null> {
  if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
  if (origin === 'local') return null;
  const fingerprint = configuration(), source = await getDaybookSource(owner);
  return source.sourceOrigin === origin && source.snapshot && fingerprint === configuration() ? { origin, fingerprint } : null;
}
export function studioMemoryId(origin: string, studioId: string, part: number, owner = OWNER_ID) {
  const bytes = createHash('sha256').update(JSON.stringify(['ash-studio-derived-memory-v1', owner, origin, studioId, part])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80; bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex'); return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/** Full source text is split into portable notes; no canonical fields or stored owner memories are replaced. */
export function projectAshStudioMemory(registry: AshStudioRegistry, origin: string, projectIds: ReadonlySet<string>, organization?: AshMemoryOrganization, owner = OWNER_ID): StudioMemoryNote[] {
  if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
  const result: StudioMemoryNote[] = []; let bytes = 0;
  for (const entry of [...registry.entries].sort((a, b) => a.id.localeCompare(b.id))) {
    const placement = organization?.projects.find(project => project.projectId === entry.linkedProjectId);
    const location = organization && placement ? organizationLocation(organization, placement.parentId) : null;
    const archived = !!location?.archived, held = entry.stage === 'on_hold' || !!location?.onHold;
    const linkedMissing = !!entry.linkedProjectId && !projectIds.has(entry.linkedProjectId);
    const payload = JSON.stringify({ title: entry.title, stage: entry.stage, engine: entry.engine, summary: entry.summary, nextStep: entry.nextStep,
      linkedProjectId: entry.linkedProjectId, linkedProjectAvailable: !linkedMissing, homeArchived: archived, homeOnHold: location?.onHold ?? false });
    const prefix = `Owner-saved Studio record; derived read-only copy, edit in Studio Ops/Pitches. Lifecycle is separate from Daybook status and task changes. Studio ID: ${entry.id}; title: ${entry.title}; stage: ${entry.stage}. ${archived || held ? 'Held/archived reference; do not treat as active production. ' : ''}`;
    const parts: string[] = []; const room = 2000 - prefix.length - 32;
    for (let offset = 0; offset < payload.length;) {
      let end = Math.min(payload.length, offset + room);
      if (end < payload.length && /[\uD800-\uDBFF]/.test(payload[end - 1])) end--;
      parts.push(payload.slice(offset, end)); offset = end;
    }
    parts.forEach((part, index) => {
      const note: PortableNote = { id: studioMemoryId(origin, entry.id, index, owner), text: `${prefix}Part ${index + 1}/${parts.length}:\n${part}`,
        projectId: entry.linkedProjectId, revision: registry.revision, createdAt: entry.createdAt, updatedAt: entry.updatedAt, source: null, isCorrection: false };
      bytes += Buffer.byteLength(JSON.stringify(note), 'utf8');
      if (bytes > ASH_STUDIO_MEMORY_MAX_BYTES) throw new StoreError('Studio memory is too large to sync completely. No partial copy was published.', 503);
      result.push({ note, studioId: entry.id, title: entry.title, archived, linkedMissing });
    });
  }
  return result;
}
/** Reads share the export snapshot. Missing tables mean Studio has never been used; no backfill is performed. */
export async function readAshStudioMemory(client: Pick<Client, 'execute'>, selected: StudioMemoryScope | null, organization?: AshMemoryOrganization, owner = OWNER_ID): Promise<StudioMemoryNote[]> {
  if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
  if (!selected) return [];
  if (selected.fingerprint !== configuration()) throw new StoreError('The Daybook connection changed while reading Studio memory.', 409);
  if (!(await client.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ash_studio_registries'")).rows.length) return [];
  const source = (await client.execute({ sql: 'SELECT source_origin,snapshot_payload FROM daybook_source_state WHERE owner_id=?', args: [owner] })).rows[0];
  if (!source || source.source_origin !== selected.origin || !source.snapshot_payload) throw new StoreError('The Daybook connection changed while reading Studio memory.', 409);
  const snapshot = validateDaybookSnapshot(JSON.parse(String(source.snapshot_payload)), selected.origin);
  const registry = await readAshStudioRegistry(client, selected.origin, owner);
  const result = projectAshStudioMemory(registry, selected.origin, new Set(snapshot.items.filter(item => item.kind === 'project').map(item => item.id)), organization, owner);
  // Include forgotten rows in collision checks: a projection must never replace or resurrect an owner's memory identity.
  const savedIds = new Set((await client.execute({ sql: 'SELECT id FROM ash_memories WHERE owner_id=? AND source_origin=?', args: [owner, selected.origin] })).rows.map(row => String(row.id).toLowerCase()));
  if (result.some(value => savedIds.has(value.note.id.toLowerCase())) || new Set(result.map(value => value.note.id)).size !== result.length) throw new StoreError('A Studio memory identity conflicts with a saved owner memory. The saved copy was kept unchanged.', 409);
  if (selected.fingerprint !== configuration()) throw new StoreError('The Daybook connection changed while reading Studio memory.', 409);
  return result;
}
