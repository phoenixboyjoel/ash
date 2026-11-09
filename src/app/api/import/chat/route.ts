import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { db, itemSchema, StoreError } from '@/lib/store';
import { jsonBytes, MAX_IMPORT_REQUEST_BYTES } from '@/lib/chat-import';
import type { OrganizerItem } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const clean = (maximum: number) => z.string().min(1).max(maximum).refine(value => !value.includes('\0'), 'Null characters are not supported');
const schema = z.object({
  source: z.enum(['chatgpt', 'claude', 'paste']), externalId: clean(512), title: clean(200),
  text: clean(50_000).refine(value => value.trim().length > 0, 'Text cannot be empty'),
  part: z.number().int().min(1).max(99_999), parts: z.number().int().min(1).max(99_999),
}).strict().refine(value => value.part <= value.parts, 'Part must not exceed the total parts');

export async function POST(request: Request) {
  try {
    const owner = await requireOwner(request);
    assertSameOrigin(request);
    const input = await readJson(request);
    if (jsonBytes(input) >= MAX_IMPORT_REQUEST_BYTES) throw new StoreError('Import one smaller transcript part per request.', 413);
    const data = schema.parse(input);
    const hash = createHash('sha256').update(data.text).digest('hex');
    const key = createHash('sha256').update(JSON.stringify([owner, data.source, data.externalId, hash, data.part, data.parts])).digest('hex');
    const client = await db();
    await client.execute('CREATE TABLE IF NOT EXISTS chat_imports (import_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, source TEXT NOT NULL, external_id TEXT NOT NULL, content_hash TEXT NOT NULL, part INTEGER NOT NULL, parts INTEGER NOT NULL, item_id TEXT NOT NULL, created_at TEXT NOT NULL)');
    const sourceName = data.source === 'chatgpt' ? 'ChatGPT' : data.source === 'claude' ? 'Claude' : 'Chat';
    const suffix = data.parts > 1 ? ` (part ${data.part}/${data.parts})` : '';
    const now = new Date().toISOString();
    const parsed = itemSchema.parse({ kind: 'note', title: `${sourceName} · ${data.title}${suffix}`, body: data.text, rawText: data.text, source: `${data.source}-import` });
    const item: OrganizerItem = { ...parsed, id: randomUUID(), createdAt: now, updatedAt: now };
    // A single write batch avoids interleaved interactive transactions on a local client.
    // changes() belongs to the immediately preceding ledger insert inside this transaction.
    const result = await client.batch([
      { sql: 'INSERT OR IGNORE INTO chat_imports(import_key, owner_id, source, external_id, content_hash, part, parts, item_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)', args: [key, owner, data.source, data.externalId, hash, data.part, data.parts, item.id, now] },
      { sql: 'INSERT INTO items(id, owner_id, payload, created_at, updated_at) SELECT ?, ?, ?, ?, ? WHERE changes() = 1', args: [item.id, owner, JSON.stringify(item), now, now] },
      { sql: 'SELECT item_id FROM chat_imports WHERE import_key = ? AND owner_id = ?', args: [key, owner] },
    ], 'write');
    const imported = result[0].rowsAffected > 0;
    return json({ status: imported ? 'imported' : 'skipped', itemId: String(result[2].rows[0].item_id) }, imported ? 201 : 200);
  } catch (error) { return apiError(error); }
}
