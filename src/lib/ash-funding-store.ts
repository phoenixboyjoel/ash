import { mkdir, open, readFile, rename, unlink, lstat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { apiError, json, requireOwner } from './auth';
import { OWNER_ID, StoreError } from './store';
import { isLocalAshRuntime } from './runtime-mode';
import { emptyAshFundingView, normalizeAshFundingBundle } from './ash-funding';
import type { AshFundingView } from './ash-funding-types';
import { withAshFundingFollowups } from './ash-funding-followups';

const MAX_BYTES = 4_000_000;
const cloudSchema = z.object({ status: z.enum(['pending', 'reconciled']), reconciledAt: z.string().datetime({ offset: true }).nullable().optional() }).strict()
  .refine(v => v.status !== 'reconciled' || !!v.reconciledAt, 'A verified reconciliation timestamp is required.');
const envelopeSchema = z.object({ schemaVersion: z.literal(1), ownerId: z.literal(OWNER_ID), importedAt: z.string().datetime({ offset: true }), cloud: cloudSchema, bundle: z.unknown() }).strict();
export type AshFundingImportOptions = { env?: NodeJS.ProcessEnv; importedAt?: string; cloud?: z.infer<typeof cloudSchema>; expectedSnapshotHash?: string };
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); }

/** Fixed operator configuration, never a browser/request-supplied path. Private data stays out of builds. */
export function ashFundingSnapshotPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isLocalAshRuntime(env)) return null;
  const configured = env.ASH_FUNDING_SNAPSHOT_PATH;
  if (configured && (!isAbsolute(configured) || /[\0\r\n]/.test(configured) || /^[\\/]{2}/.test(configured))) throw new StoreError('Funding snapshot configuration is invalid.', 503);
  const database = env.DATABASE_URL || 'file:./data/organizer.db';
  if (!configured && !database.startsWith('file:')) return null;
  const path = configured ?? join(dirname(resolve(database.slice(5))), 'ash-funding', 'snapshot.json');
  if (/(?:^|[\\/])OneDrive(?:[\\/]|$)/i.test(path)) throw new StoreError('Funding snapshots cannot be stored in the legacy directory.', 503);
  return resolve(path);
}
async function readEnvelope(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) throw new StoreError('Funding snapshot is invalid.', 503);
  const bytes = await readFile(path);
  if (bytes.length > MAX_BYTES) throw new StoreError('Funding snapshot is too large.', 503);
  return envelopeSchema.parse(JSON.parse(bytes.toString('utf8')));
}
function viewFromEnvelope(envelope: z.infer<typeof envelopeSchema>) {
  const view = normalizeAshFundingBundle(envelope.bundle, envelope.importedAt);
  view.cloudReconciliation = envelope.cloud.status; view.cloudReconciledAt = envelope.cloud.reconciledAt ?? null;
  if (envelope.cloud.status === 'reconciled') view.coverageNotes = view.coverageNotes.map(note => note.startsWith('Cloud reconciliation is pending.')
    ? `One-time cloud reconciliation verified ${envelope.cloud.reconciledAt}. This is not continuous cloud synchronization.` : note);
  return view;
}
export async function getAshFundingBaseView(owner = OWNER_ID, env: NodeJS.ProcessEnv = process.env): Promise<AshFundingView> {
  ownerOnly(owner);
  const path = ashFundingSnapshotPath(env);
  if (!path) return emptyAshFundingView();
  try { return viewFromEnvelope(await readEnvelope(path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyAshFundingView();
    throw new StoreError('The private funding snapshot could not be read. Its saved data has not been changed.', 503);
  }
}
export async function getAshFundingView(owner = OWNER_ID, env: NodeJS.ProcessEnv = process.env): Promise<AshFundingView> {
  const view = await getAshFundingBaseView(owner, env);
  // Empty/unavailable imports do not initialize the owner's local annotation store.
  return view.available ? withAshFundingFollowups(view, owner) : view;
}
/** Explicit local ingest only. No HTTP mutation endpoint and no cloud writes. */
export async function saveAshFundingBundle(input: unknown, owner = OWNER_ID, options: AshFundingImportOptions = {}): Promise<AshFundingView> {
  ownerOnly(owner);
  const expectedSnapshotHash = options.expectedSnapshotHash;
  if (expectedSnapshotHash !== undefined && (typeof expectedSnapshotHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSnapshotHash)))
    throw new StoreError('The funding snapshot version check is invalid.', 400);
  const path = ashFundingSnapshotPath(options.env ?? process.env);
  if (!path) throw new StoreError('A private local funding snapshot must be configured.', 503);
  const envelope = envelopeSchema.parse({ schemaVersion: 1, ownerId: owner, importedAt: options.importedAt ?? new Date().toISOString(), cloud: options.cloud ?? { status: 'pending' }, bundle: input });
  const view = viewFromEnvelope(envelope); // Validate before touching the last good snapshot.
  const serialized = JSON.stringify(envelope);
  if (Buffer.byteLength(serialized) > MAX_BYTES) throw new StoreError('Funding snapshot is too large.', 413);
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`, temp = `${path}.${randomUUID()}.tmp`;
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StoreError('Another funding import is active. The previous snapshot is unchanged.', 409); throw error; }
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    // Compare after obtaining the writer lock: a merge prepared from older bytes
    // must not overwrite evidence published by another importer in the meantime.
    if (expectedSnapshotHash !== undefined) {
      let bytes: Buffer;
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES)
          throw new StoreError('The funding snapshot changed. Read its latest copy before importing.', 409);
        // This operator-selected private snapshot is runtime data, never a build asset.
        bytes = await readFile(/* turbopackIgnore: true */ path);
      } catch (error) {
        if (error instanceof StoreError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new StoreError('The funding snapshot changed. Read its latest copy before importing.', 409);
        throw new StoreError('The current funding snapshot could not be verified. Its saved data has not been changed.', 503);
      }
      if (bytes.length > MAX_BYTES || createHash('sha256').update(bytes).digest('hex') !== expectedSnapshotHash.toLowerCase())
        throw new StoreError('The funding snapshot changed. Read its latest copy before importing.', 409);
    }
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(serialized, 'utf8'); await file.sync(); } finally { await file.close(); }
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {}); await lock.close(); await unlink(lockPath);
  }
  return view;
}
export function createAshFundingHandlers(service = { view: getAshFundingView }) {
  return { async GET(request: Request) {
    try { const owner = await requireOwner(request); return json(await service.view(owner)); }
    catch (error) { return apiError(error); }
  } };
}
