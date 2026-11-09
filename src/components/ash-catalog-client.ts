import type { CatalogChat, CatalogEntry, CatalogLink, CatalogView } from '@/lib/ash-catalog-types';
import type { ItemStatus } from '@/lib/types';

export type CatalogDisplayEntry = CatalogEntry & { needsReview?: boolean; projectStatus?: ItemStatus };
export type CatalogTab = 'projects' | 'chats' | 'places';
export type CatalogFilter = 'all' | 'review' | 'connected' | 'unconnected';
export interface CatalogPendingOperation { requestId: string; action: 'refresh' | 'connect' | 'review'; body: string }
export interface CatalogOperationReply {
  requestId: string; status: 'completed' | 'pending' | 'uncertain' | 'failed';
  result?: { connected: number; alreadyConnected: number; heldForReview: number; uncertain: number; failed: number; errors: string[] };
  message?: string;
}
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const plain = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !value.includes('\0');
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const optionalDate = (value: unknown) => value === null || date(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const strings = (value: unknown, maxItems: number, maxLength: number): value is string[] => Array.isArray(value) && value.length <= maxItems && value.every(item => plain(item, maxLength));
const link = (value: CatalogLink) => !!value && ['web', 'chat', 'folder', 'note'].includes(value.kind) && plain(value.label, 500) && plain(value.target, 4096);
const chat = (value: CatalogChat) => !!value && plain(value.key, 500) && ['codex', 'chatgpt'].includes(value.source) && uuid(value.id)
  && (value.hostId === null || plain(value.hostId, 300)) && plain(value.title, 1000) && plain(value.summary, 20000)
  && optionalDate(value.updatedAt) && strings(value.projectSourceKeys, 100, 1000) && (value.cwd === null || plain(value.cwd, 4096))
  && (value.url === null || plain(value.url, 4096)) && typeof value.pinned === 'boolean' && typeof value.available === 'boolean';
function entry(value: CatalogDisplayEntry) {
  return !!value && uuid(value.id) && count(value.revision) && strings(value.sourceKeys, 100, 1000) && value.sourceKeys.length > 0
    && plain(value.title, 1000) && ['project', 'collection', 'worktree', 'folder'].includes(value.kind)
    && strings(value.paths, 100, 4096) && Array.isArray(value.links) && value.links.length <= 100 && value.links.every(link)
    && plain(value.summary, 20000) && optionalDate(value.sourceUpdatedAt) && (value.reportedStatus === null || plain(value.reportedStatus, 1000))
    && strings(value.aliases, 100, 1000) && typeof value.available === 'boolean'
    && (value.daybookProjectId === null || uuid(value.daybookProjectId)) && optionalDate(value.connectedAt)
    && optionalDate(value.importedUpdatedAt) && optionalDate(value.reviewedAt) && date(value.lastSeenAt)
    && typeof value.sourceMissing === 'boolean' && typeof value.conflict === 'boolean'
    && (value.needsReview === undefined || typeof value.needsReview === 'boolean')
    && (value.projectStatus === undefined || ['open', 'waiting', 'done', 'archived', 'someday'].includes(value.projectStatus));
}

export function readCatalogView(value: unknown, sourceOrigin: string): CatalogView {
  const view = value as CatalogView;
  if (!view || view.sourceOrigin !== sourceOrigin || !optionalDate(view.observedAt) || !optionalDate(view.nextRefreshAt)
    || typeof view.enabled !== 'boolean' || typeof view.automatic !== 'boolean' || typeof view.refreshing !== 'boolean'
    || !(view.lastError === null || plain(view.lastError, 1000))
    || !Array.isArray(view.entries) || view.entries.length > 5000 || !view.entries.every(entry)
    || new Set(view.entries.map(item => item.id)).size !== view.entries.length
    || !Array.isArray(view.chats) || view.chats.length > 10000 || !view.chats.every(chat)
    || new Set(view.chats.map(item => item.key)).size !== view.chats.length
    || !Array.isArray(view.sources) || view.sources.length > 100 || view.sources.some(source => !source || !plain(source.key, 200)
      || !['current', 'partial', 'unavailable'].includes(source.state) || !optionalDate(source.observedAt)
      || !plain(source.coverage, 2000) || !count(source.count) || !(source.error === null || plain(source.error, 1000)))
    || !view.counts || ['projects', 'connected', 'needsReview', 'collections', 'folders', 'chats'].some(key => !count(view.counts[key as keyof typeof view.counts]))) {
    throw new Error('The project catalog could not be read.');
  }
  return view;
}

export function readCatalogOperation(value: unknown, requestId: string): CatalogOperationReply {
  const reply = value as CatalogOperationReply;
  if (!reply || reply.requestId !== requestId || !['completed', 'pending', 'uncertain', 'failed'].includes(reply.status)
    || !(reply.message === undefined || plain(reply.message, 1000))
    || reply.result && (!['connected', 'alreadyConnected', 'heldForReview', 'uncertain', 'failed'].every(key => count(reply.result![key as keyof NonNullable<typeof reply.result>]))
      || !strings(reply.result.errors, 500, 1000))) throw new Error('This catalog choice could not be confirmed.');
  return reply;
}

/** Storage only keeps a bounded action identity, never credentials, prompts, or source content. */
export function readPendingCatalogOperation(raw: string | null, sourceOrigin: string): CatalogPendingOperation | null {
  if (!raw || raw.length > 60_000) return null;
  try {
    const operation: unknown = JSON.parse(raw);
    if (!record(operation) || !exactKeys(operation, ['requestId','action','body']) || !uuid(operation.requestId)
      || !['refresh','connect','review'].includes(String(operation.action)) || !plain(operation.body, 50_000)) return null;
    const body: unknown = JSON.parse(operation.body);
    if (!record(body) || body.sourceOrigin !== sourceOrigin || body.requestId !== operation.requestId || body.action !== operation.action) return null;
    const baseKeys = ['sourceOrigin','requestId','action'];
    if (body.action === 'refresh' && !exactKeys(body, baseKeys)) return null;
    if (body.action === 'connect' && (!exactKeys(body, [...baseKeys,'entryIds']) || !Array.isArray(body.entryIds)
      || body.entryIds.length < 1 || body.entryIds.length > 500 || !body.entryIds.every(uuid) || new Set(body.entryIds).size !== body.entryIds.length)) return null;
    if (body.action === 'review' && (!exactKeys(body, [...baseKeys,'entryId','review','expectedRevision']) || !uuid(body.entryId)
      || !['active','parked','done'].includes(String(body.review)) || !count(body.expectedRevision))) return null;
    return operation as unknown as CatalogPendingOperation;
  } catch { return null; }
}

/** Only exact chat identities become original-chat links. Local paths never become file URLs. */
export function catalogChatHref(value: CatalogChat): string | null {
  if (!uuid(value.id) || !value.url || /[\u0000-\u001f\u007f]/u.test(value.url)) return null;
  try {
    const url = new URL(value.url);
    if (url.username || url.password || url.search || url.hash || url.port) return null;
    if (value.source === 'codex' && url.protocol === 'codex:' && url.hostname === 'threads' && url.pathname === `/${value.id}`) return url.href;
    if (value.source === 'chatgpt' && url.protocol === 'https:' && url.hostname === 'chatgpt.com' && url.pathname === `/c/${value.id}`) return url.href;
  } catch { /* A malformed reference remains plain source material. */ }
  return null;
}
export function catalogLinkHref(value: CatalogLink): string | null {
  if (value.kind === 'folder' || value.kind === 'note') return null;
  try {
    const url = new URL(value.target);
    if (url.username || url.password || /[\u0000-\u001f\u007f]/u.test(value.target)) return null;
    if (value.kind === 'chat') {
      if (url.protocol === 'codex:' && url.hostname === 'threads' && uuid(url.pathname.slice(1)) && !url.search && !url.hash && !url.port) return url.href;
      if (url.protocol === 'https:' && url.hostname === 'chatgpt.com' && /^\/c\/[a-f\d-]{36}$/i.test(url.pathname) && uuid(url.pathname.slice(3)) && !url.search && !url.hash && !url.port) return url.href;
      return null;
    }
    return url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}
export function catalogNeedsReview(value: CatalogDisplayEntry) { return value.needsReview ?? (!!value.daybookProjectId && !value.reviewedAt); }
export function catalogEntryStatus(value: CatalogDisplayEntry) {
  if (value.conflict) return 'Needs a link check';
  if (!value.daybookProjectId) return value.kind === 'project' ? 'Not connected yet' : value.kind === 'collection' ? 'Project collection' : value.kind === 'worktree' ? 'Working copy' : 'Folder';
  if (catalogNeedsReview(value)) return 'Needs review';
  return value.projectStatus ? ({ open: 'Active', waiting: 'Waiting', someday: 'Parked', done: 'Completed', archived: 'Archived' })[value.projectStatus] : 'Connected';
}
const searchable = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase();
export function catalogMatches(query: string, values: readonly string[]) {
  const words = searchable(query).trim().split(/\s+/u).filter(Boolean);
  const haystack = searchable(values.join(' '));
  return words.every(word => haystack.includes(word));
}
export function catalogProjectChats(value: CatalogEntry, chats: readonly CatalogChat[]) {
  const keys = new Set(value.sourceKeys);
  return chats.filter(item => item.projectSourceKeys.some(key => keys.has(key)));
}
export function catalogDate(value: string | null, timezone: string) {
  if (!value || !date(value)) return 'No source date';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(value)); }
  catch { return new Date(value).toISOString().slice(0, 10); }
}
