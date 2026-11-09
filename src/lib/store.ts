import { createClient, type Client, type InValue } from '@libsql/client';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { OrganizerItem, OrganizerSettings } from './types';
import { isDesktopRuntime, requiresHostedSecurity, runtimeModeValid } from './runtime-mode';

export const OWNER_ID = 'owner';
let client: Client | undefined;
let initialization: Promise<Client> | undefined;
let cliBusyWait = false;
/** Connection-local wait only; no journal, file permission or other persistent setting changes. */
export function configureCliDatabaseWait() {
  if (client || initialization || !isDesktopRuntime()) throw new Error('CLI database wait requires a fresh local desktop connection.');
  cliBusyWait = true;
}

export function validateDatabaseConfig(env: NodeJS.ProcessEnv = process.env) {
  if (!runtimeModeValid(env)) throw new Error('The desktop runtime configuration is invalid.');
  const configuredUrl = env.DATABASE_URL || env.TURSO_DATABASE_URL;
  const url = configuredUrl || 'file:./data/organizer.db';
  if (requiresHostedSecurity(env) && (!configuredUrl || !/^(libsql|https):\/\//.test(url) || !(env.DATABASE_AUTH_TOKEN || env.TURSO_AUTH_TOKEN))) {
    throw new Error('Production requires a remote DATABASE_URL and DATABASE_AUTH_TOKEN (or TURSO_DATABASE_URL and TURSO_AUTH_TOKEN).');
  }
  if (!/^(file:|libsql:\/\/|https:\/\/)/.test(url)) throw new Error('Unsupported database URL.');
  return url;
}

export async function db(): Promise<Client> {
  if (!initialization) initialization = (async () => {
    const url = validateDatabaseConfig();
    if (url.startsWith('file:')) mkdirSync(dirname(resolve(url.slice(5))), { recursive: true });
    client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN });
    if (cliBusyWait && isDesktopRuntime()) await client.execute('PRAGMA busy_timeout = 5000');
    await client.execute('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    // Each migration is an atomic batch. IF NOT EXISTS also tolerates simultaneous cold starts.
    await client.batch([
      'CREATE TABLE IF NOT EXISTS owners (id TEXT PRIMARY KEY CHECK(id = \'owner\'), password_hash TEXT NOT NULL, session_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS items_owner ON items(owner_id, updated_at)',
      'CREATE TABLE IF NOT EXISTS food_visits (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS food_visits_owner ON food_visits(owner_id, created_at)',
      `CREATE TABLE IF NOT EXISTS ash_conversations (
        owner_id TEXT NOT NULL, project_id TEXT NOT NULL, thread_id TEXT,
        updated_at TEXT NOT NULL, PRIMARY KEY(owner_id, project_id))`,
      `CREATE TABLE IF NOT EXISTS ash_turns (
        request_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
        user_text TEXT NOT NULL, assistant_text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('running','completed','failed','interrupted')),
        error_message TEXT, context_snapshot TEXT NOT NULL, context_generated_at TEXT NOT NULL,
        lease_token TEXT NOT NULL, lease_expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      'CREATE INDEX IF NOT EXISTS ash_turns_project ON ash_turns(owner_id, project_id, created_at)',
      "CREATE UNIQUE INDEX IF NOT EXISTS ash_one_active_reply ON ash_turns(owner_id) WHERE status = 'running'",
      `CREATE TABLE IF NOT EXISTS ash_turn_progress (
        request_id TEXT PRIMARY KEY REFERENCES ash_turns(request_id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL, activity_json TEXT NOT NULL DEFAULT '[]', question_json TEXT)`,
      'CREATE TABLE IF NOT EXISTS settings (owner_id TEXT PRIMARY KEY, payload TEXT NOT NULL)',
      `CREATE TABLE IF NOT EXISTS sms_phone_link (owner_id TEXT PRIMARY KEY, phone TEXT NOT NULL,
        app_number TEXT NOT NULL, account_sid TEXT NOT NULL, code_hash TEXT, expires_at TEXT,
        verified_at TEXT, last_received_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`,
      'CREATE TABLE IF NOT EXISTS auth_attempts (bucket TEXT PRIMARY KEY, attempts INTEGER NOT NULL, window_start INTEGER NOT NULL)',
      { sql: 'INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(1, ?)', args: [new Date().toISOString()] },
    ], 'write');
    return client;
  })().catch(error => { client?.close(); client = undefined; initialization = undefined; throw error; });
  return initialization;
}

export async function execute(sql: string, args: InValue[] = []) { return (await db()).execute({ sql, args }); }
/** Used by tests and orderly shutdown; records remain on disk. */
export function closeDatabase() { client?.close(); client = undefined; initialization = undefined; cliBusyWait = false; }

const text = (max: number) => z.string().max(max).refine(value => !value.includes('\0'), 'Null characters are not allowed');
const zone = z.string().max(100).refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; } }, 'Use a valid IANA time zone');
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const parsed = new Date(`${value}T00:00:00Z`); return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value; }, 'Use a real calendar date');
const instant = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
const id = z.uuid();

export const itemSchema = z.object({
  kind: z.enum(['task', 'appointment', 'note', 'person', 'deal', 'project']),
  title: text(300).trim().min(1), body: text(50000).default(''), rawText: text(50000).default(''),
  status: z.enum(['open', 'waiting', 'done', 'archived', 'someday']).default('open'),
  priority: z.number().int().min(1).max(3).default(2),
  dueDate: dateOnly.nullable().default(null), scheduledAt: instant.nullable().default(null),
  deferUntil: dateOnly.nullable().default(null), timezone: zone.default('America/Los_Angeles'),
  contactId: id.nullable().default(null), projectId: id.nullable().default(null),
  nextAction: text(2000).default(''), stage: text(100).default(''),
  email: z.union([z.email(), z.literal('')]).default(''), phone: text(80).default(''),
  company: text(300).default(''), value: z.number().finite().nonnegative().max(1e15).nullable().default(null),
  currency: z.string().regex(/^[A-Z]{3}$/).default('USD'), businessHours: text(1000).default(''),
  source: text(80).default('app'),
}).strict();
export const itemPatchSchema = itemSchema.partial().omit({ rawText: true, source: true }).extend({ expectedUpdatedAt: instant.optional() });

export const settingsSchema = z.object({
  displayName: text(100).trim().min(1), timezone: zone,
  digestTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), digestEnabled: z.boolean(),
  phone: z.union([z.string().regex(/^\+[1-9]\d{7,14}$/), z.literal('')]), smsConsent: z.boolean(),
}).strict();
export const defaultSettings: OrganizerSettings = { displayName: 'Joel', timezone: 'America/Los_Angeles', digestTime: '08:00', digestEnabled: false, phone: '', smsConsent: false };

function assertOwner(ownerId: string) { if (ownerId !== OWNER_ID) throw new Error('Unknown owner.'); }

export async function listItems(ownerId = OWNER_ID): Promise<OrganizerItem[]> {
  assertOwner(ownerId);
  const result = await execute('SELECT payload FROM items WHERE owner_id = ? ORDER BY updated_at DESC', [ownerId]);
  return result.rows.map(row => JSON.parse(String(row.payload)) as OrganizerItem);
}
export async function getItem(itemId: string, ownerId = OWNER_ID): Promise<OrganizerItem | null> {
  assertOwner(ownerId); id.parse(itemId);
  const result = await execute('SELECT payload FROM items WHERE id = ? AND owner_id = ?', [itemId, ownerId]);
  return result.rows[0] ? JSON.parse(String(result.rows[0].payload)) : null;
}
async function validateReferences(item: Pick<OrganizerItem, 'contactId' | 'projectId'>, ownerId: string) {
  for (const [itemId, kind] of [[item.contactId, 'person'], [item.projectId, 'project']] as const) {
    if (itemId && (await getItem(itemId, ownerId))?.kind !== kind) throw new StoreError(`The linked ${kind} does not exist.`, 400);
  }
}
export class StoreError extends Error { constructor(message: string, public status = 400) { super(message); } }

export async function createItem(input: unknown, ownerId = OWNER_ID): Promise<OrganizerItem> {
  assertOwner(ownerId);
  const parsed = itemSchema.parse(input);
  await validateReferences(parsed, ownerId);
  const now = new Date().toISOString();
  const item: OrganizerItem = { ...parsed, rawText: parsed.rawText || parsed.body || parsed.title, id: randomUUID(), createdAt: now, updatedAt: now };
  await execute('INSERT INTO items(id, owner_id, payload, created_at, updated_at) VALUES(?, ?, ?, ?, ?)', [item.id, ownerId, JSON.stringify(item), now, now]);
  return item;
}
export async function updateItem(itemId: string, input: unknown, ownerId = OWNER_ID): Promise<OrganizerItem> {
  assertOwner(ownerId);
  const parsed = itemPatchSchema.parse(input);
  // Zod applies inner defaults even in partial schemas. Only supplied keys are mutations.
  const patch = Object.fromEntries(Object.keys(input as object).filter(key => key !== 'expectedUpdatedAt').map(key => [key, parsed[key as keyof typeof parsed]]));
  const existing = await getItem(itemId, ownerId);
  if (!existing) throw new StoreError('Item not found.', 404);
  if (parsed.expectedUpdatedAt && existing.updatedAt !== parsed.expectedUpdatedAt) throw new StoreError('This item changed elsewhere. Refresh before editing it again.', 409);
  // Deferring only moves resurfacing time. Never rewrite the actual deadline or appointment.
  const now = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString();
  const item: OrganizerItem = { ...existing, ...patch, updatedAt: now };
  if (existing.kind === 'note' && item.kind !== 'note') item.reviewedAt = now;
  await validateReferences(item, ownerId);
  const changingProjectType = existing.kind === 'project' && item.kind !== 'project';
  // Include completed/archived material: changing the parent type must not hide its saved context.
  const referenceGuard = changingProjectType
    ? " AND NOT EXISTS (SELECT 1 FROM items AS linked WHERE linked.owner_id = ? AND json_extract(linked.payload, '$.projectId') = ?) AND NOT EXISTS (SELECT 1 FROM ash_turns WHERE owner_id = ? AND project_id = ?)"
    : '';
  const result = await execute('UPDATE items SET payload = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND payload = ?' + referenceGuard,
    [JSON.stringify(item), item.updatedAt, itemId, ownerId, JSON.stringify(existing), ...(changingProjectType ? [ownerId, itemId, ownerId, itemId] : [])]);
  if (!result.rowsAffected) {
    if (changingProjectType) {
      const linked = await execute("SELECT 1 FROM items WHERE owner_id = ? AND json_extract(payload, '$.projectId') = ? LIMIT 1", [ownerId, itemId]);
      if (linked.rows.length) throw new StoreError('This project has linked items. Unlink them before changing its type.', 409);
      const chats = await execute('SELECT 1 FROM ash_turns WHERE owner_id = ? AND project_id = ? LIMIT 1', [ownerId, itemId]);
      if (chats.rows.length) throw new StoreError('This project has a saved Ash conversation. Archive the project to keep its history, rather than changing its type.', 409);
    }
    throw new StoreError('This item changed elsewhere. Refresh before editing it again.', 409);
  }
  return item;
}
export async function getSettings(ownerId = OWNER_ID): Promise<OrganizerSettings> {
  assertOwner(ownerId);
  const result = await execute('SELECT payload FROM settings WHERE owner_id = ?', [ownerId]);
  return result.rows[0] ? settingsSchema.parse(JSON.parse(String(result.rows[0].payload))) : { ...defaultSettings };
}
export async function updateSettings(input: unknown, ownerId = OWNER_ID): Promise<OrganizerSettings> {
  assertOwner(ownerId);
  const patch = settingsSchema.partial().parse(input);
  const tx = await (await db()).transaction('write');
  try {
    const result = await tx.execute({sql:'SELECT payload FROM settings WHERE owner_id=?',args:[ownerId]});
    const old = result.rows[0] ? settingsSchema.parse(JSON.parse(String(result.rows[0].payload))) : defaultSettings;
    const settings = settingsSchema.parse({ ...old, ...patch });
    if (settings.smsConsent && !settings.phone) throw new StoreError('Add your phone number before enabling SMS consent.');
    if (old.phone !== settings.phone) {
      if (old.phone) settings.smsConsent = false;
      await tx.execute({sql:'DELETE FROM sms_phone_link WHERE owner_id=?',args:[ownerId]});
    }
    await tx.execute({sql:'INSERT INTO settings(owner_id, payload) VALUES(?, ?) ON CONFLICT(owner_id) DO UPDATE SET payload = excluded.payload',args:[ownerId, JSON.stringify(settings)]});
    await tx.commit();
    return settings;
  } catch(error) { await tx.rollback(); throw error; } finally { tx.close(); }
}
