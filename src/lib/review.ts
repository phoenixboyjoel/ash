import { z } from 'zod';
import { db, execute, getItem, getSettings, OWNER_ID, StoreError } from './store';
import type { OrganizerItem } from './types';

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}, 'Use a real calendar date');
const common = { id: z.uuid(), expectedUpdatedAt: z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString()) };
export const reviewSchema = z.discriminatedUnion('action', [
  z.object({ ...common, action: z.enum(['keep', 'archive', 'undo', 'resurface']) }).strict(),
  z.object({ ...common, action: z.literal('defer'), deferUntil: dateOnly }).strict(),
]);
export type ReviewAction = z.infer<typeof reviewSchema>;

const conflict = () => new StoreError('This capture changed elsewhere. Refresh before reviewing it again.', 409);
async function ensureUndoTable() {
  await execute('CREATE TABLE IF NOT EXISTS review_undo (item_id TEXT NOT NULL, owner_id TEXT NOT NULL, version TEXT NOT NULL, previous_payload TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(item_id, owner_id))');
}

/** Review only changes explicit review state. The capture and its source stay immutable. */
export async function reviewItem(input: unknown, ownerId = OWNER_ID, now = Date.now()): Promise<OrganizerItem> {
  if (ownerId !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
  const request = reviewSchema.parse(input);
  const existing = await getItem(request.id, ownerId);
  if (!existing) throw new StoreError('Capture not found.', 404);
  if (existing.updatedAt !== request.expectedUpdatedAt) throw conflict();
  if (existing.kind !== 'note') throw new StoreError('This capture has already been organized. Open it to make changes.', 409);
  const updatedAt = new Date(Math.max(now, Date.parse(existing.updatedAt) + 1)).toISOString();
  let item: OrganizerItem = { ...existing, updatedAt };

  if (request.action === 'undo') {
    await ensureUndoTable();
    const result = await execute('SELECT previous_payload FROM review_undo WHERE item_id = ? AND owner_id = ? AND version = ? AND expires_at > ?', [existing.id, ownerId, existing.updatedAt, now]);
    if (!result.rows[0] || existing.status !== 'archived') throw new StoreError('This archive can no longer be undone. Open the note to restore it.', 409);
    item = { ...JSON.parse(String(result.rows[0].previous_payload)) as OrganizerItem, updatedAt };
  } else {
    if (existing.status === 'archived' || (existing.status === 'done' && request.action !== 'archive')) throw new StoreError('Open this saved note to change its status before reviewing it.', 409);
    if (request.action === 'keep') item.reviewedAt = updatedAt;
    if (request.action === 'archive') item.status = 'archived';
    if (request.action === 'resurface') item.deferUntil = null;
    if (request.action === 'defer') {
      const settings = await getSettings(ownerId);
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
      if (request.deferUntil <= today) throw new StoreError('Choose a day after today.');
      item.deferUntil = request.deferUntil;
    }
  }

  const mutation = { sql: 'UPDATE items SET payload = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND payload = ? AND updated_at = ? RETURNING payload', args: [JSON.stringify(item), updatedAt, existing.id, ownerId, JSON.stringify(existing), request.expectedUpdatedAt] };
  if (request.action === 'archive') {
    await ensureUndoTable();
    // Keep the previous version only if the guarded mutation succeeded, in the same transaction.
    const result = await (await db()).batch([
      mutation,
      { sql: 'INSERT INTO review_undo(item_id, owner_id, version, previous_payload, expires_at) SELECT ?, ?, ?, ?, ? WHERE changes() > 0 ON CONFLICT(item_id, owner_id) DO UPDATE SET version = excluded.version, previous_payload = excluded.previous_payload, expires_at = excluded.expires_at', args: [existing.id, ownerId, updatedAt, JSON.stringify(existing), now + 10 * 60 * 1000] },
    ], 'write');
    if (!result[0].rows.length) throw conflict();
  } else {
    const result = await (await db()).execute(mutation);
    if (!result.rows.length) throw conflict();
  }
  return item;
}
