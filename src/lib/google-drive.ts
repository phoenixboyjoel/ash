import { z } from 'zod';
import type { Client, Transaction } from '@libsql/client';
import { StoreError } from './store';

export const DRIVE_METADATA_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';
export const MAX_DRIVE_FILES = 5_000;
export const MAX_DRIVE_BYTES = 4_000_000;
const timestamp = z.iso.datetime({ offset: true });
const googleLink = z.string().max(4000).refine(value => {
  if (!value) return true;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port && ['drive.google.com', 'docs.google.com'].includes(url.hostname); }
  catch { return false; }
});
export const googleDriveFileSchema = z.object({
  id: z.string().min(1).max(200), accountId: z.string().min(1).max(200), accountEmail: z.email().max(320),
  name: z.string().min(1).max(1000), mimeType: z.string().min(1).max(200), modifiedAt: timestamp.nullable(),
  webViewLink: googleLink, parents: z.array(z.string().min(1).max(200)).max(100), starred: z.boolean(),
}).strip();
export type GoogleDriveFile = z.infer<typeof googleDriveFileSchema>;
export const googleDriveAccountSchema = z.object({
  accountId: z.string().min(1).max(200), accountEmail: z.email().max(320), enabled: z.boolean(),
  lastAttemptAt: timestamp.nullable(), lastSuccessAt: timestamp.nullable(), error: z.string().max(1000).nullable(),
  coverage: z.enum(['not_synced', 'complete_user_corpus']), fileCount: z.number().int().min(0).max(MAX_DRIVE_FILES),
  stale: z.boolean(),
}).strip();
export const googleDriveSnapshotSchema = z.object({
  files: z.array(googleDriveFileSchema).max(MAX_DRIVE_FILES * 10),
  accounts: z.array(googleDriveAccountSchema).max(10),
  scope: z.literal('metadata_only'), corpus: z.literal('user'),
}).strip();
export type GoogleDriveSnapshot = z.infer<typeof googleDriveSnapshotSchema>;

const providerFile = z.object({
  id: z.string().min(1).max(200), name: z.string().min(1).max(1000), mimeType: z.string().min(1).max(200),
  modifiedTime: timestamp.optional(), webViewLink: z.string().max(4000).optional(),
  parents: z.array(z.string().min(1).max(200)).max(100).optional(), starred: z.boolean().optional(), trashed: z.boolean().optional(),
});
const providerPage = z.object({ files: z.array(providerFile).max(250).default([]), nextPageToken: z.string().min(1).max(4000).optional(), incompleteSearch: z.boolean().optional() });
function incomplete(message = 'Drive returned incomplete metadata. The last successful file list is retained.'): never { throw new StoreError(message, 502); }

/** Metadata only. A partial listing never replaces a complete saved snapshot. */
export async function fetchDriveMetadata(account: { id: string; email: string }, read: (url: string) => Promise<unknown>): Promise<GoogleDriveFile[]> {
  const files = new Map<string, GoogleDriveFile>();
  const seen = new Set<string>(); let pageToken = '';
  for (let page = 0; page < 20; page++) {
    const url = new URL('https://www.googleapis.com/drive/v3/files');
    Object.entries({ q: 'trashed = false', spaces: 'drive', corpora: 'user', pageSize: '250',
      includeItemsFromAllDrives: 'true', supportsAllDrives: 'true',
      fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,webViewLink,parents,starred,trashed)',
      ...(pageToken ? { pageToken } : {}),
    }).forEach(([key, value]) => url.searchParams.set(key, value));
    const parsed = providerPage.safeParse(await read(url.href));
    if (!parsed.success) incomplete();
    if (parsed.data.incompleteSearch) incomplete('Google could not search the whole selected Drive collection. The previous file list is retained.');
    for (const file of parsed.data.files) {
      if (file.trashed) continue;
      const link = googleLink.safeParse(file.webViewLink || '');
      const normalized = googleDriveFileSchema.parse({ id: file.id, accountId: account.id, accountEmail: account.email,
        name: file.name.replace(/\0/g, ''), mimeType: file.mimeType, modifiedAt: file.modifiedTime || null,
        webViewLink: link.success ? link.data : '', parents: file.parents || [], starred: !!file.starred });
      if (files.has(file.id)) incomplete('Drive changed while its pages were being read. The previous file list is retained; the next refresh will try again.');
      files.set(file.id, normalized);
    }
    if (files.size > MAX_DRIVE_FILES || Buffer.byteLength(JSON.stringify([...files.values()])) > MAX_DRIVE_BYTES) incomplete('Drive metadata exceeds the current import limit. The previous file list is retained.');
    if (!parsed.data.nextPageToken) return [...files.values()];
    if (seen.has(parsed.data.nextPageToken)) incomplete();
    pageToken = parsed.data.nextPageToken; seen.add(pageToken);
  }
  incomplete('Drive has more than 5,000 files or exceeded the page limit. The previous file list is retained.');
}

/** Read only; usable inside the desktop snapshot's consistent read transaction. */
export async function readSavedDrive(client: Pick<Client | Transaction, 'execute'>, ownerId: string, now = Date.now()): Promise<GoogleDriveSnapshot> {
  const tables = new Set((await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('google_drive_accounts','google_drive_files','google_accounts')")).rows.map(row => String(row.name)));
  const empty: GoogleDriveSnapshot = { files: [], accounts: [], scope: 'metadata_only', corpus: 'user' };
  if (!tables.has('google_drive_accounts')) return empty;
  if (!tables.has('google_accounts') || !tables.has('google_drive_files')) throw new StoreError('Saved Drive metadata is unavailable. The prior snapshot can still be used.', 503);
  const rows = (await client.execute({ sql: `SELECT a.id,a.email,d.enabled,d.last_attempt_at,d.last_success_at,d.error,d.coverage,d.file_count
    FROM google_accounts a JOIN google_drive_accounts d ON d.account_id=a.id WHERE a.owner_id=? ORDER BY a.id`, args: [ownerId] })).rows;
  const accounts = rows.map(row => googleDriveAccountSchema.parse({ accountId: row.id, accountEmail: row.email, enabled: !!row.enabled,
    lastAttemptAt: row.last_attempt_at, lastSuccessAt: row.last_success_at, error: row.error, coverage: row.coverage, fileCount: Number(row.file_count),
    stale: !row.enabled || !!row.error || !row.last_success_at || now - Date.parse(String(row.last_success_at)) > 86_400_000 }));
  const files = (await client.execute({ sql: `SELECT f.account_id,f.file_id,f.payload FROM google_drive_files f JOIN google_accounts a ON a.id=f.account_id
    JOIN google_drive_accounts d ON d.account_id=a.id WHERE a.owner_id=? AND d.enabled=1 ORDER BY f.account_id,f.file_id`, args: [ownerId] })).rows.map(row => {
    const file = googleDriveFileSchema.parse(JSON.parse(String(row.payload)));
    if (file.id !== row.file_id || file.accountId !== row.account_id || file.accountEmail !== accounts.find(a => a.accountId === row.account_id)?.accountEmail) {
      throw new StoreError('Saved Drive metadata has inconsistent ownership. The prior snapshot can still be used.', 503);
    }
    return file;
  });
  for (const account of accounts.filter(account => account.enabled)) {
    if (files.filter(file => file.accountId === account.accountId).length !== account.fileCount) {
      throw new StoreError('Saved Drive coverage does not match its file list. The prior snapshot can still be used.', 503);
    }
  }
  return googleDriveSnapshotSchema.parse({ ...empty, files, accounts });
}
