import { z } from 'zod';
import { channelKey, youtubeChannelSavedSchema, youtubeChannelSettingsSchema } from './ash-youtube-types';

const id = z.uuid();
const name = z.string().trim().min(1).max(80).refine(value => !/[\u0000-\u001f\u007f]/.test(value), 'Use a single-line collection name.');
export const libraryStateSchema = z.object({ revision: z.number().int().nonnegative(),
  favorites: z.array(id).max(5000), collections: z.array(z.object({ id, name, projectIds: z.array(id).max(5000) }).strict()).max(200),
  channels: z.array(youtubeChannelSavedSchema).max(500).default([]),
}).strict().refine(value => new Set(value.favorites).size === value.favorites.length &&
  new Set(value.collections.map(item => item.id)).size === value.collections.length &&
  new Set(value.collections.map(item => item.name.toLocaleLowerCase())).size === value.collections.length &&
  value.collections.every(item => new Set(item.projectIds).size === item.projectIds.length) &&
  new Set(value.channels.map(channelKey)).size === value.channels.length, 'Saved library organization has duplicate identities.');
export const libraryRequestSchema = z.object({ sourceOrigin: z.string().max(2048), expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1), requestId: id,
  command: z.discriminatedUnion('type', [
    z.object({ type: z.literal('channel'), settings: youtubeChannelSettingsSchema }).strict(),
    z.object({ type: z.literal('favorite'), projectId: id, favorite: z.boolean() }).strict(),
    z.object({ type: z.literal('create'), id, name }).strict(),
    z.object({ type: z.literal('rename'), id, name }).strict(),
    z.object({ type: z.literal('remove'), id }).strict(),
    z.object({ type: z.literal('membership'), id, projectId: id, included: z.boolean() }).strict(),
  ]),
}).strict();
export type AshLibraryState = z.infer<typeof libraryStateSchema>;
export type AshLibraryRequest = z.infer<typeof libraryRequestSchema>;
export type AshLibraryCommand = AshLibraryRequest['command'];
export const emptyLibrary = (): AshLibraryState => ({ revision: 0, favorites: [], collections: [], channels: [] });
export const libraryPendingKey = (origin: string) => `ash:project-library-pending:v1:${encodeURIComponent(origin)}`;
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
export function readLibraryPending(storage: Storage, origin: string): AshLibraryRequest | null {
  const raw = storage.getItem(libraryPendingKey(origin));
  if (raw === null) return null;
  const value = libraryRequestSchema.parse(JSON.parse(raw));
  if (value.sourceOrigin !== origin) throw new Error('Check the saved library change before continuing.');
  return value;
}
export function saveLibraryPending(storage: Storage, value: AshLibraryRequest) {
  const existing = readLibraryPending(storage, value.sourceOrigin), raw = JSON.stringify(value);
  if (existing && JSON.stringify(existing) !== raw) throw new Error('Check the previous library change first.');
  storage.setItem(libraryPendingKey(value.sourceOrigin), raw);
  if (storage.getItem(libraryPendingKey(value.sourceOrigin)) !== raw) throw new Error('The change could not be recorded. Nothing was sent.');
}
export function clearLibraryPending(storage: Storage, value: AshLibraryRequest) {
  if (readLibraryPending(storage, value.sourceOrigin)?.requestId !== value.requestId) return;
  storage.removeItem(libraryPendingKey(value.sourceOrigin));
  if (storage.getItem(libraryPendingKey(value.sourceOrigin)) !== null) throw new Error('The saved library change needs checking.');
}
