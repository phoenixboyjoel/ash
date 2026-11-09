import type { AshHomeFolderRequest } from './ash-home-folder-types';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const folderPendingKey = (sourceOrigin: string) => `ash:folder-change:v1:${encodeURIComponent(sourceOrigin)}`;

/** A pending exact request survives an uncertain response and an app restart. Never replace it with a new create. */
export function readFolderPending(storage: Storage, sourceOrigin: string): AshHomeFolderRequest | null {
  const raw = storage.getItem(folderPendingKey(sourceOrigin));
  if (!raw) return null;
  let value: AshHomeFolderRequest;
  try { value = JSON.parse(raw) as AshHomeFolderRequest; } catch { throw new Error('The saved folder change needs checking before another change can be made.'); }
  if (!value || value.sourceOrigin !== sourceOrigin || !Number.isInteger(value.expectedRevision) || value.expectedRevision < 0
    || typeof value.requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(value.requestId) || !value.command || !['create', 'rename', 'move', 'remove', 'archive', 'restore'].includes(value.command.type)) {
    throw new Error('The saved folder change could not be matched to this workspace.');
  }
  return value;
}

export function saveFolderPending(storage: Storage, value: AshHomeFolderRequest) {
  const existing = readFolderPending(storage, value.sourceOrigin);
  if (existing && JSON.stringify(existing) !== JSON.stringify(value)) throw new Error('Check the previous saved folder change before making another.');
  const raw = JSON.stringify(value);
  storage.setItem(folderPendingKey(value.sourceOrigin), raw);
  if (storage.getItem(folderPendingKey(value.sourceOrigin)) !== raw) throw new Error('Ash could not save the folder-change receipt. No change was sent.');
}

export function clearFolderPending(storage: Storage, sourceOrigin: string, requestId: string) {
  const existing = readFolderPending(storage, sourceOrigin);
  if (existing?.requestId === requestId) {
    storage.removeItem(folderPendingKey(sourceOrigin));
    if (storage.getItem(folderPendingKey(sourceOrigin))) throw new Error('Ash could not clear the confirmed folder-change receipt.');
  }
}

/** An authentication/source failure during replay says nothing about whether the original write committed. */
export function folderRejectionIsDefinitive(status: number, recovering: boolean) {
  return !recovering && [400, 404, 409, 422].includes(status);
}
