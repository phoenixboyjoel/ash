import { z } from 'zod';
import { daybookConversationId } from './ash-chat-store';
import { db, OWNER_ID, StoreError } from './store';
import type { OrganizerItem } from './types';
import type { RevisitActivity } from './ash-revisit-types';

const receiptSchema = z.object({ requestId: z.uuid(), savedAt: z.iso.datetime({ offset: true }),
  items: z.array(z.object({ id: z.uuid(), kind: z.enum(['project', 'task']), projectId: z.uuid().nullable() }).passthrough()).min(1).max(8),
}).passthrough();

/** Complete scoped attention metadata; no transcript text, model calls or source writes. */
export async function getAshRevisitActivity(sourceOrigin: string, items: readonly OrganizerItem[], owner = OWNER_ID, nowMs = Date.now()): Promise<RevisitActivity[]> {
  if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
  let origin: URL;
  try { origin = new URL(sourceOrigin); } catch { throw new StoreError('Invalid Daybook source.'); }
  if (origin.protocol !== 'https:' || origin.origin !== sourceOrigin || origin.username || origin.password) throw new StoreError('Invalid Daybook source.');
  const cutoff = new Date(nowMs).toISOString();
  const projects = [...new Map(items.filter(item => item.kind === 'project').map(item => [z.uuid().parse(item.id), item])).values()];
  if (!projects.length) return [];
  const ids = new Set(projects.map(project => project.id));
  const byItem = new Map(items.map(item => [item.id, item]));
  const client = await db();
  const tables = new Set((await client.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(row => String(row.name)));
  const latest = new Map<string, RevisitActivity>();
  const add = (projectId: string, kind: RevisitActivity['kind'], value: unknown) => {
    if (!ids.has(projectId) || typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || Date.parse(value) > nowMs) return;
    const at = new Date(value).toISOString(), key = `${projectId}:${kind}`, previous = latest.get(key);
    if (!previous || at > previous.at) latest.set(key, { projectId, kind, at });
  };
  const hasExclusions = tables.has('ash_memory_exclusions');
  const excluded = (alias: string, kind: string) => hasExclusions
    ? ` AND NOT EXISTS (SELECT 1 FROM ash_memory_exclusions e WHERE e.owner_id=${alias}.owner_id AND e.source_origin=? AND e.source_kind='${kind}' AND e.source_id=${alias}.request_id AND e.forgotten=1)` : '';

  // Every current project is included; no recent-conversation or view-page limit applies.
  const conversations = new Map(projects.map(project => [daybookConversationId(sourceOrigin, project.id), project.id]));
  const conversationIds = [...conversations.keys()];
  for (let offset = 0; offset < conversationIds.length; offset += 100) {
    const batch = conversationIds.slice(offset, offset + 100);
    const rows = await client.execute({ sql: `SELECT t.project_id,MAX(strftime('%Y-%m-%dT%H:%M:%fZ',t.created_at)) AS at FROM ash_turns t
      WHERE t.owner_id=? AND t.status='completed' AND julianday(t.created_at)<=julianday(?) AND t.project_id IN (${batch.map(() => '?').join(',')})${excluded('t', 'chat')} GROUP BY t.project_id`,
      args: [owner, cutoff, ...batch, ...(hasExclusions ? [sourceOrigin] : [])] });
    for (const row of rows.rows) add(conversations.get(String(row.project_id))!, 'discussion', row.at);
  }
  if (tables.has('ash_memories')) {
    const rows = await client.execute({ sql: `SELECT project_id,MAX(strftime('%Y-%m-%dT%H:%M:%fZ',updated_at)) AS at FROM ash_memories
      WHERE owner_id=? AND source_origin=? AND forgotten=0 AND project_id IS NOT NULL AND julianday(updated_at)<=julianday(?) GROUP BY project_id`, args: [owner, sourceOrigin, cutoff] });
    for (const row of rows.rows) add(String(row.project_id), 'memory_edit', row.at);
  }
  if (tables.has('ash_action_proposals')) {
    const exclusion = excluded('a', 'organizer');
    const args = [owner, sourceOrigin, ...(hasExclusions ? [sourceOrigin] : [])];
    const columns = new Set((await client.execute('PRAGMA table_info(ash_action_proposals)')).rows.map(row => String(row.name)));
    // Dismissing an unsuccessful planner request must not turn it into a completed discussion.
    // A nonblank reply is persisted only after the planner output passes validation.
    const completedStatus = columns.has('reply')
      ? "(a.status IN ('ready','clarification','saved') OR (a.status='dismissed' AND length(trim(COALESCE(a.reply,'')))>0))"
      : "a.status IN ('ready','clarification','saved')";
    const discussions = await client.execute({ sql: `SELECT a.project_id,MAX(strftime('%Y-%m-%dT%H:%M:%fZ',a.created_at)) AS at FROM ash_action_proposals a
      WHERE a.owner_id=? AND a.source_origin=? AND a.project_id IS NOT NULL
      AND ${completedStatus} AND julianday(a.created_at)<=julianday(?)${exclusion} GROUP BY a.project_id`,
      args: [owner, sourceOrigin, cutoff, ...(hasExclusions ? [sourceOrigin] : [])] });
    for (const row of discussions.rows) add(String(row.project_id), 'discussion', row.at);
    if (columns.has('receipt_payload')) {
      const receipts = await client.execute({ sql: `SELECT a.request_id,a.receipt_payload FROM ash_action_proposals a
        WHERE a.owner_id=? AND a.source_origin=? AND a.status='saved' AND a.receipt_payload IS NOT NULL${exclusion}`, args });
      for (const row of receipts.rows) {
        let value: unknown;
        try { value = JSON.parse(String(row.receipt_payload)); } catch { continue; }
        const parsed = receiptSchema.safeParse(value);
        if (!parsed.success || parsed.data.requestId !== row.request_id || new Set(parsed.data.items.map(item => item.id)).size !== parsed.data.items.length) continue;
        for (const saved of parsed.data.items) {
          if (byItem.has(saved.id) && byItem.get(saved.id)!.kind !== saved.kind) continue;
          if (saved.kind === 'project' && saved.projectId === null) add(saved.id, 'saved_change', parsed.data.savedAt);
          if (saved.kind === 'task') {
            // A validated receipt's explicit project link works even before the next snapshot arrives.
            if (saved.projectId) add(saved.projectId, 'saved_change', parsed.data.savedAt);
            // Also credit the previous parent when a saved change unlinks or moves a known task.
            const previous = byItem.get(saved.id);
            if (previous?.kind === 'task' && previous.projectId) add(previous.projectId, 'saved_change', parsed.data.savedAt);
          }
        }
      }
    }
  }
  return [...latest.values()].sort((a, b) => a.projectId.localeCompare(b.projectId) || a.kind.localeCompare(b.kind));
}
