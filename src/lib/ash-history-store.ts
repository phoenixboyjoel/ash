import { createHash } from 'node:crypto';
import type { Client, Transaction } from '@libsql/client';
import { z } from 'zod';
import { catalogScope } from './ash-catalog-store';
import type { HistoryConversation } from './ash-history-import';
import { isLocalAshRuntime } from './runtime-mode';
import { db, OWNER_ID, StoreError } from './store';

export interface HistoryMetadata {
  id: string;
  title: string;
  createdAt: string | null;
  updatedAt: string | null;
  projectId: string | null;
  archived: boolean | null;
  messageCount: number;
  warnings: string[];
}
export interface HistoryImportCounts { imported: number; unchanged: number; olderRetained: number; conflicts: number }

const MAX_BATCH_BYTES = 50 * 1024 * 1024;
const text = (max: number) => z.string().max(max).refine(value => !value.includes('\0'));
const identifier = text(512).min(1);
const stamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString()).nullable();
const nodeSchema = z.object({
  id: identifier, parentId: identifier.nullable(), role: z.enum(['user', 'assistant']).nullable(),
  text: text(8 * 1024 * 1024), attachmentNames: z.array(text(2048).min(1)).max(10_000),
  unsupportedParts: z.number().int().min(0).max(1_000_000),
}).strict().refine(value => value.role !== null || (value.text === '' && value.attachmentNames.length === 0));
const conversationSchema = z.object({
  version: z.literal(1), source: z.literal('chatgpt'), id: z.uuid().transform(value => value.toLowerCase()), title: text(2000).min(1),
  createdAt: stamp, updatedAt: stamp, projectId: identifier.nullable(), activeNodeId: identifier.nullable(),
  archived: z.boolean().nullable(), nodes: z.array(nodeSchema).max(100_000), warnings: z.array(text(2000)).max(10_000),
}).strict();
const initialized = new WeakMap<Client, Promise<void>>();
const queues = new WeakMap<Client, Promise<void>>();

function localStorage() {
  const configured = process.env.DATABASE_URL || process.env.TURSO_DATABASE_URL || 'file:./data/organizer.db';
  return isLocalAshRuntime() && configured.startsWith('file:');
}
function scope(origin: string, owner: string) {
  try { catalogScope(origin, owner); }
  catch { throw new StoreError('The conversation archive scope is invalid.', 403); }
  const configured = process.env.DAYBOOK_SOURCE_URL;
  if (configured !== undefined) {
    let valid = false;
    try {
      const source = new URL(configured);
      valid = source.origin === origin && source.protocol === 'https:' && source.pathname === '/' &&
        !source.username && !source.password && !source.search && !source.hash;
    } catch { /* Report only the scope failure, never configuration text. */ }
    if (!valid) throw new StoreError('The workspace connection changed. Reopen the archive from the current workspace.', 409);
  }
}
async function guard(client: Client | Transaction, origin: string, owner: string) {
  scope(origin, owner);
  const existingOwner = await client.execute({ sql: 'SELECT 1 FROM owners WHERE id=?', args: [owner] });
  if (!existingOwner.rows.length) throw new StoreError('An existing workspace owner is required.', 403);
  const table = await client.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='daybook_source_state'");
  if (!table.rows.length) throw new StoreError('Connect the existing workspace before importing conversations.', 409);
  const source = await client.execute({ sql: 'SELECT source_origin FROM daybook_source_state WHERE owner_id=?', args: [owner] });
  if (source.rows[0]?.source_origin !== origin) throw new StoreError('The workspace connection changed. Reopen the archive from the current workspace.', 409);
}
async function initialize(client: Client) {
  if (!initialized.has(client)) {
    const ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_history_versions (
        owner_id TEXT NOT NULL, source_origin TEXT NOT NULL, chat_id TEXT NOT NULL, content_hash TEXT NOT NULL,
        payload TEXT NOT NULL, metadata_json TEXT NOT NULL, source_updated_at TEXT, imported_at TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_origin,chat_id,content_hash))`,
      `CREATE TABLE IF NOT EXISTS ash_history_current (
        owner_id TEXT NOT NULL, source_origin TEXT NOT NULL, chat_id TEXT NOT NULL, content_hash TEXT NOT NULL,
        PRIMARY KEY(owner_id,source_origin,chat_id),
        FOREIGN KEY(owner_id,source_origin,chat_id,content_hash)
          REFERENCES ash_history_versions(owner_id,source_origin,chat_id,content_hash))`,
    ], 'write').then(() => {});
    initialized.set(client, ready);
    ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client);
}
async function access<T>(client: Client, work: () => Promise<T>): Promise<T> {
  const before = queues.get(client) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  queues.set(client, pending);
  await before;
  try { return await work(); }
  finally { release(); if (queues.get(client) === pending) queues.delete(client); }
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + canonical(object[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
function validate(input: HistoryConversation[]): HistoryConversation[] {
  try {
    if (Buffer.byteLength(JSON.stringify(input), 'utf8') > MAX_BATCH_BYTES) throw new StoreError('The conversation import is too large for one batch.', 413);
    const conversations = z.array(conversationSchema).max(10_000).parse(input);
    const identities = new Set<string>();
    for (const conversation of conversations) {
      if (conversation.nodes.reduce((bytes, node) => bytes + Buffer.byteLength(node.text, 'utf8'), 0) > 32 * 1024 * 1024 ||
          conversation.nodes.some(node => Buffer.byteLength(node.text, 'utf8') > 8 * 1024 * 1024)) throw new Error();
      if (identities.has(conversation.id)) throw new Error();
      identities.add(conversation.id);
      const nodes = new Map(conversation.nodes.map(node => [node.id, node]));
      if (nodes.size !== conversation.nodes.length || (conversation.activeNodeId !== null && !nodes.has(conversation.activeNodeId))) throw new Error();
      // Structural placeholders may retain missing source parents, but cannot carry hidden text.
      // A cycle has no safe branch interpretation and is rejected before any writes.
      const complete = new Set<string>();
      for (const node of conversation.nodes) {
        const visiting = new Set<string>();
        let cursor: string | null = node.id;
        while (cursor !== null && nodes.has(cursor) && !complete.has(cursor)) {
          if (visiting.has(cursor)) throw new Error();
          visiting.add(cursor); cursor = nodes.get(cursor)!.parentId;
        }
        for (const visited of visiting) complete.add(visited);
      }
    }
    return conversations;
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw new StoreError('The conversation import has invalid or unsupported records.', 400);
  }
}
function metadata(value: HistoryConversation): HistoryMetadata {
  return {
    id: value.id, title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt,
    projectId: value.projectId, archived: value.archived,
    messageCount: value.nodes.filter(node => node.role !== null).length, warnings: value.warnings,
  };
}

/** Source history is reference data. It never modifies organizer records or source membership. */
export async function importHistory(origin: string, conversations: HistoryConversation[], owner = OWNER_ID): Promise<HistoryImportCounts> {
  if (!localStorage()) throw new StoreError('Conversation history can only be imported into the local ASH workspace.', 403);
  scope(origin, owner);
  const validated = validate(conversations), client = await db();
  return access(client, async () => {
    await guard(client, origin, owner);
    await initialize(client);
    const transaction = await client.transaction('write');
    try {
      await guard(transaction, origin, owner);
      const counts: HistoryImportCounts = { imported: 0, unchanged: 0, olderRetained: 0, conflicts: 0 };
      for (const conversation of validated) {
        const payload = canonical(conversation), hash = createHash('sha256').update(payload).digest('hex');
        const args = [owner, origin, conversation.id];
        const current = (await transaction.execute({ sql: `SELECT v.content_hash,v.source_updated_at FROM ash_history_current c
          JOIN ash_history_versions v ON v.owner_id=c.owner_id AND v.source_origin=c.source_origin AND v.chat_id=c.chat_id AND v.content_hash=c.content_hash
          WHERE c.owner_id=? AND c.source_origin=? AND c.chat_id=?`, args })).rows[0];
        if (current?.content_hash === hash) { counts.unchanged++; continue; }
        await transaction.execute({ sql: `INSERT OR IGNORE INTO ash_history_versions
          (owner_id,source_origin,chat_id,content_hash,payload,metadata_json,source_updated_at,imported_at) VALUES(?,?,?,?,?,?,?,?)`,
        args: [...args, hash, payload, canonical(metadata(conversation)), conversation.updatedAt, new Date().toISOString()] });
        if (current) {
          const incomingDate = conversation.updatedAt === null ? null : Date.parse(conversation.updatedAt);
          const currentDate = current.source_updated_at === null ? null : Date.parse(String(current.source_updated_at));
          if (incomingDate === null || currentDate === null || incomingDate === currentDate) { counts.conflicts++; continue; }
          if (incomingDate < currentDate) { counts.olderRetained++; continue; }
        }
        await transaction.execute({ sql: `INSERT INTO ash_history_current(owner_id,source_origin,chat_id,content_hash) VALUES(?,?,?,?)
          ON CONFLICT(owner_id,source_origin,chat_id) DO UPDATE SET content_hash=excluded.content_hash`, args: [...args, hash] });
        counts.imported++;
      }
      await transaction.commit();
      return counts;
    } catch (error) {
      await transaction.rollback().catch(() => {});
      if (error instanceof StoreError) throw error;
      throw new StoreError('The conversation import could not be saved. No conversations in this batch were changed.', 500);
    } finally { transaction.close(); }
  });
}
async function readable(origin: string, owner: string): Promise<Client | null> {
  if (!localStorage()) return null;
  scope(origin, owner);
  const client = await db();
  const tables = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ash_history_current','ash_history_versions')");
  if (!tables.rows.length) return null;
  if (tables.rows.length !== 2) throw new StoreError('The conversation archive needs repair before it can be read.', 500);
  return client;
}
export async function listHistory(origin: string, owner = OWNER_ID): Promise<HistoryMetadata[]> {
  const client = await readable(origin, owner);
  if (!client) return [];
  return access(client, async () => {
    await guard(client, origin, owner);
    const result = await client.execute({ sql: `SELECT v.metadata_json FROM ash_history_current c
      JOIN ash_history_versions v ON v.owner_id=c.owner_id AND v.source_origin=c.source_origin AND v.chat_id=c.chat_id AND v.content_hash=c.content_hash
      WHERE c.owner_id=? AND c.source_origin=? ORDER BY v.source_updated_at DESC,c.chat_id`, args: [owner, origin] });
    return result.rows.map(row => JSON.parse(String(row.metadata_json)) as HistoryMetadata);
  });
}
export async function readHistory(origin: string, id: string, owner = OWNER_ID): Promise<HistoryConversation | null> {
  const parsedId = z.uuid().transform(value => value.toLowerCase()).safeParse(id);
  if (!parsedId.success) throw new StoreError('The conversation identity is invalid.', 400);
  const client = await readable(origin, owner);
  if (!client) return null;
  return access(client, async () => {
    await guard(client, origin, owner);
    const result = await client.execute({ sql: `SELECT v.payload FROM ash_history_current c
      JOIN ash_history_versions v ON v.owner_id=c.owner_id AND v.source_origin=c.source_origin AND v.chat_id=c.chat_id AND v.content_hash=c.content_hash
      WHERE c.owner_id=? AND c.source_origin=? AND c.chat_id=?`, args: [owner, origin, parsedId.data] });
    return result.rows[0] ? JSON.parse(String(result.rows[0].payload)) as HistoryConversation : null;
  });
}
