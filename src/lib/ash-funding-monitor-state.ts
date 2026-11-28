import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Private evidence only. No provider credentials or model output belong here. */
export type FundingMonitorState = {
  schemaVersion: 2; createdAt: string; occurrences: FundingOccurrence[];
  problems: Array<Record<string, unknown>>; observations: Array<Record<string, unknown>>;
  notificationKeys: string[]; cursor: string | null; legacyState?: unknown;
  baseline?: { startedAt: string; since: string; completedAt: string | null; tasks: FundingInboxTask[]; cursor: number };
  incoming?: FundingIncoming[]; latest?: FundingMonitorHealth; sourceCaptures?: FundingCapture[];
  [key: string]: unknown;
};
export type FundingOriginal = {
  account: string; sender: string; recipients: string[]; cc?: string[]; bcc?: string[];
  subject: string; body: string; scheduledAt: string; scheduledLocal?: string; timezone: string;
  sourceIdentity: { key?: string | null; displayUrl?: string | null; gmailThreadId?: string | null };
};
export type FundingSent = { providerMessageId: string; threadId: string; rfcMessageId: string | null; sentAt: string; evidenceRef?: string };
export type FundingOccurrence = {
  key: string; createdAt: string; fixedCohort: boolean; original: FundingOriginal;
  relationshipId: string | null; relationshipName: string | null; sourceRefs: Array<Record<string, unknown>>;
  enrollmentStatus: string; enrollmentIssues: string[]; lastCheckedAt: string | null; firstProblemAt: string | null;
  sendStatus: string; actualSentAt: string | null; bounceStatus: string; observations: Array<Record<string, unknown>>;
  sent?: FundingSent; [key: string]: unknown;
};
export type FundingIncoming = { providerMessageId: string; threadId: string; relationshipId: string | null; relationshipName?:string;possibleRelationshipIds?: string[]; receivedAt: string;observedAt?:string; sender: string; classification: 'unclassified' | 'acknowledgement' | 'substantive'; baseline: boolean; evidenceRef: string };
export type FundingInboxTask = { key: string; query: string; relationshipIds: string[]; pageToken?: string; pending?: string[]; complete?: boolean; lastCheckedAt?: string };
export type FundingCapture = { label: string; sha256: string; bytes: number; capturedAt: string; evidenceRef: string; complete: boolean };
export type FundingMonitorHealth = { checkedAt: string; status: 'succeeded' | 'needs_attention' | 'waiting_for_pc' | 'uncertain'; summary: string; providerRequests: number;providerAccountingComplete?:boolean; eligible: number; checked: number; deferred: number; inboxBaselineComplete: boolean; sourceComplete: boolean; chartChanged: boolean; coverage: Array<{query:string;complete:boolean;checkedThrough:string;messages:number;evidenceRef?:string}> };
export const fundingDigest = (bytes: string | Buffer | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const MAX_FILE = 20_000_000;

export function fundingMonitorPath(env: NodeJS.ProcessEnv = process.env): string {
  const path = env.ASH_FUNDING_MONITOR_PATH;
  if (!path || !isAbsolute(path) || /[\0\r\n]/.test(path) || /^[\\/]{2}/.test(path) || /(?:^|[\\/])(?:OneDrive|releases|\.next|node_modules)(?:[\\/]|$)/i.test(path)) throw new Error('Private funding monitoring directory is not configured outside the release.');
  return resolve(path);
}
function privateInfo(info: Awaited<ReturnType<typeof lstat>>, directory = false) {
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile()) || !directory && info.size > MAX_FILE || process.platform !== 'win32' && (info.uid !== process.getuid?.() || (Number(info.mode) & 0o077) !== 0)) throw new Error('Private funding evidence permissions are invalid.');
}
export async function readPrivateFundingFile(path: string, max = MAX_FILE): Promise<Buffer> {
  const before = await lstat(path); privateInfo(before);
  if (before.size > max) throw new Error('Private funding input exceeds its bound.');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = await handle.stat(), after = await lstat(path); privateInfo(after);
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.ino !== after.ino || opened.dev !== after.dev) throw new Error('Private funding input changed while opening.');
    const buffer = Buffer.alloc(max + 1); let length = 0;
    while (length < buffer.length) { const part = await handle.read(buffer, length, buffer.length - length, length); if (!part.bytesRead) break; length += part.bytesRead; }
    if (length > max) throw new Error('Private funding input exceeds its bound.');
    return buffer.subarray(0, length);
  } finally { await handle.close(); }
}
async function privateDirectory(path: string) { await mkdir(path, { recursive: true, mode: 0o700 }); privateInfo(await lstat(path), true); }
async function atomic(path: string, bytes: Buffer | string) {
  const temp = path + '.' + randomUUID() + '.tmp'; const file = await open(temp, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  try { await rename(temp, path); } finally { await unlink(temp).catch(() => {}); }
}
function validateState(value: unknown): FundingMonitorState {
  const s = value as FundingMonitorState;
  if (!s || s.schemaVersion !== 2 || !Array.isArray(s.occurrences) || !Array.isArray(s.observations) || !Array.isArray(s.notificationKeys) || !Array.isArray(s.problems)) throw new Error('Funding monitor state is invalid; the prior copy is unchanged.');
  if (new Set(s.occurrences.map(o => o.key)).size !== s.occurrences.length) throw new Error('Funding occurrence identities conflict.');
  return s;
}
export function createFundingMonitorStore(env: NodeJS.ProcessEnv = process.env) {
  const directory = fundingMonitorPath(env), path = join(directory, 'state.private.json');
  const read = async (): Promise<FundingMonitorState> => validateState(JSON.parse((await readPrivateFundingFile(path)).toString('utf8')));
  async function capture(label: string, bytes: Buffer | Uint8Array): Promise<string> {
    if (!/^[a-z0-9-]{1,80}$/.test(label) || bytes.length > MAX_FILE) throw new Error('Funding capture is invalid.');
    const evidenceRef = 'evidence/' + label + '-' + fundingDigest(bytes) + '.private';
    await privateDirectory(join(directory, 'evidence'));
    try { const file = await open(join(directory, evidenceRef), 'wx', 0o600); try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; if (!(await readPrivateFundingFile(join(directory, evidenceRef))).equals(Buffer.from(bytes))) throw new Error('Immutable funding evidence conflicts.'); }
    return evidenceRef;
  }
  async function transaction<T>(work: (state: FundingMonitorState, preserve: (label:string,bytes:Buffer|Uint8Array)=>Promise<string>) => Promise<T>): Promise<T> {
    await privateDirectory(directory);
    const lockPath = join(directory, 'publisher.lock'), lockId = randomUUID();
    let lock; try { lock = await open(lockPath, 'wx', 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another funding monitoring operation owns the lock.'); throw error; }
    try {
      await lock.writeFile(JSON.stringify({lockId,pid:process.pid,startedAt:new Date().toISOString()})); await lock.sync();
      const state = await read(), result = await work(state, capture); validateState(state);
      const bytes = JSON.stringify(state); if (Buffer.byteLength(bytes) > MAX_FILE) throw new Error('Funding monitoring state exceeds its bound.');
      await atomic(path, bytes); return result;
    } finally {
      await lock.close();
      // Delete only our own lock; never steal or remove another operation's lock.
      const owned = JSON.parse((await readPrivateFundingFile(lockPath, 4096)).toString('utf8'));
      if (owned.lockId === lockId) await unlink(lockPath);
    }
  }
  return { directory, read, transaction, capture };
}

/** Explicit maintenance-window operation. Never invoked by the routine or an importer. */
export async function migrateFundingMonitoringState(options: { legacyDirectory: string; destination?: string; env?: NodeJS.ProcessEnv; now?: string; initialEvidenceDirectories?: string[] }) {
  const destination = options.destination ? fundingMonitorPath({...process.env,ASH_FUNDING_MONITOR_PATH:options.destination}) : fundingMonitorPath(options.env), legacyDirectory = resolve(options.legacyDirectory);
  if (destination === legacyDirectory || destination.startsWith(legacyDirectory + sep) || legacyDirectory.startsWith(destination + sep)) throw new Error('Migration requires separate evidence directories.');
  try { await lstat(destination); throw new Error('Funding monitoring destination already exists.'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const raw = await readFile(join(legacyDirectory,'state.private.json')), legacy = JSON.parse(raw.toString('utf8'));
  if (legacy.schemaVersion !== 1 || !Array.isArray(legacy.occurrences) || legacy.occurrences.filter((o:FundingOccurrence) => o.fixedCohort).length !== 4 || !Array.isArray(legacy.observations) || !Array.isArray(legacy.problems) || !Array.isArray(legacy.notificationKeys)) throw new Error('Legacy original-four state is invalid.');
  await privateDirectory(destination);
  const manifest: Array<{path:string;sha256:string;bytes:number}> = []; let total = 0;
  async function copyTree(source: string, target: string) {
    const info = await lstat(source); if (info.isSymbolicLink()) throw new Error('Migration refuses symbolic evidence.');
    if (info.isDirectory()) { await privateDirectory(target); for (const name of (await readdir(source)).sort()) { if (name === 'publisher.lock' || name.endsWith('.tmp')) throw new Error('Legacy funding evidence has an active or interrupted writer.'); await copyTree(join(source,name),join(target,name)); } return; }
    if (!info.isFile() || info.size > MAX_FILE || (total += info.size) > 100_000_000 || manifest.length >= 5000) throw new Error('Legacy funding evidence exceeds migration bounds.');
    const bytes = await readFile(source); if (bytes.length !== info.size) throw new Error('Legacy funding evidence changed during migration.');
    const file = await open(target,'wx',0o600); try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    if (!(await readPrivateFundingFile(target)).equals(bytes) || !(await readFile(source)).equals(bytes)) throw new Error('Legacy funding byte verification failed.');
    manifest.push({path:relative(destination,target).replaceAll('\\','/'),sha256:fundingDigest(bytes),bytes:bytes.length});
  }
  await copyTree(legacyDirectory,join(destination,'legacy'));
  for (const [index,source] of (options.initialEvidenceDirectories ?? []).entries()) await copyTree(resolve(source),join(destination,'initial-'+index));
  if (!(await readFile(join(legacyDirectory,'state.private.json'))).equals(raw)) throw new Error('Legacy funding state changed during migration.');
  const state = { ...structuredClone(legacy), schemaVersion:2, legacyState:structuredClone(legacy), migration:{at:options.now ?? new Date().toISOString(),originalStateSha256:fundingDigest(raw),manifest}, incoming:[] } as FundingMonitorState;
  await atomic(join(destination,'state.private.json'),JSON.stringify(state));
  return { migrated:true, originalOccurrences:4, observations:state.observations.length, files:manifest.length, originalStateSha256:fundingDigest(raw) };
}
