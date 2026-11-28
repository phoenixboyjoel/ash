import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const at = new Date(value + 'T00:00:00Z');
  return Number.isFinite(at.valueOf()) && at.toISOString().slice(0, 10) === value;
});
export const pcRoutineProbeSchema = z.discriminatedUnion('probe', [
  z.object({ probe: z.literal('funding-source'), offset: z.number().int().min(0).max(8 * 1024 * 1024).default(0), expectedHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  z.object({ probe: z.literal('channel'), channel: z.enum(['stream', 'chaos']), date }).strict(),
  z.object({ probe: z.literal('pokelympics-owner'), after: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
]);
export type PcRoutineProbe = z.infer<typeof pcRoutineProbeSchema>;
type Result = { success: boolean; text: string };
interface Dependencies { outreachFile?: string; streamRoot?: string; chaosRoot?: string; ownerSignalFile?: string; now?: () => number }
const MAX_SOURCE = 8 * 1024 * 1024, CHUNK = 48 * 1024;
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

/** Fixed application resources only. This does not grant arbitrary PC reads or shell execution. */
async function bytes(filename: string, limit = MAX_SOURCE) {
  if (!path.isAbsolute(filename) || /(?:^|[\\/])OneDrive(?:[\\/]|$)/i.test(filename)) throw Error('Unavailable');
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > limit) throw Error('Unavailable');
  const canonical = await realpath(filename);
  if (path.normalize(canonical).toLowerCase() !== path.normalize(filename).toLowerCase()) throw Error('Linked source');
  const raw = await readFile(filename);
  const after = await lstat(filename);
  if (raw.length > limit || info.size !== raw.length || info.mtimeMs !== after.mtimeMs || after.isSymbolicLink() || info.ino !== after.ino) throw Error('Changed source');
  return raw;
}
async function object(filename: string) {
  const raw = await bytes(filename);
  const value = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(raw).replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid source');
  return { value: value as Record<string, unknown>, revision: digest(raw) };
}
async function optional(filename: string) {
  try { return await object(filename); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const array = (value: unknown) => Array.isArray(value) ? value : [];

export async function probePcRoutine(input: unknown, dependencies: Dependencies = {}): Promise<Result> {
  try {
    const args = pcRoutineProbeSchema.parse(input);
    const observedAt = new Date((dependencies.now ?? Date.now)()).toISOString();
    if (args.probe === 'funding-source') {
      const raw = await bytes(dependencies.outreachFile ?? 'Q:/Projects/PFS-Funding-Research/outreach-state.json');
      const hash = digest(raw);
      if (args.expectedHash && args.expectedHash !== hash || args.offset > raw.length) throw Error('Changed capture');
      const content = raw.subarray(args.offset, args.offset + CHUNK), end = args.offset + content.length;
      return { success: true, text: JSON.stringify({ capturedAt: observedAt, totalBytes: raw.length, sha256: hash, offset: args.offset,
        nextOffset: end < raw.length ? end : null, contentBase64: content.toString('base64'), completeSourceRead: true }) };
    }
    if (args.probe === 'pokelympics-owner') {
      const helper = await import(new URL('../../scripts/ash-routines/owner-events.mjs', import.meta.url).href);
      return helper.readPcRoutineOwnerEvents({ after: args.after });
    }
    if (args.channel === 'stream') {
      const root = dependencies.streamRoot ?? 'Q:/Projects/one-clue-missing', dir = path.join(root, 'clipping');
      const [daily, lineup, compilation, policy] = await Promise.all([
        optional(path.join(dir, `daily-output-${args.date}.json`)), optional(path.join(dir, `lineup-${args.date}.json`)),
        optional(path.join(dir, 'compilations', `daily-output-${args.date}.json`)), optional(path.join(dir, 'automation.json')),
      ]);
      for (const saved of [daily, lineup, compilation]) {
        if (saved?.value.datePacific && saved.value.datePacific !== args.date) throw Error('Wrong day');
      }
      const ids = array(daily?.value.publicPlayableIds);
      const recorded = count(daily?.value.publicPlayableCount);
      const consistent = recorded === null || ids.length === new Set(ids).size && ids.length === recorded;
      const milestones = [...array(lineup?.value.slots), ...array(lineup?.value.gta6PublicationOpportunities)].map(raw => {
        if (!raw || typeof raw !== 'object') throw Error('Invalid milestone');
        const slot = raw as Record<string, unknown>;
        const timePacific = slot.timePacific ?? slot.plannedTimePacific;
        if (typeof timePacific !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(timePacific)) throw Error('Missing milestone time');
        if (slot.allocatedDatePacific && slot.allocatedDatePacific !== args.date) throw Error('Wrong allocation day');
        const identity = slot.episodeId ?? slot.masterSha256 ?? slot.videoId ?? `${slot.lane ?? 'unassigned'}:${timePacific}`;
        const evidenceReference=(value:unknown)=>typeof value==='string'&&value.trim().length>0&&value.length<1000&&!/[\0\r\n]/.test(value);
        return { key: digest(JSON.stringify([args.date, identity, slot.masterSha256, timePacific, slot.lane])), timePacific,
          verified: consistent && typeof slot.videoId==='string' && ids.includes(slot.videoId) &&
            evidenceReference(slot.nativePublicEvidence) && evidenceReference(slot.publicPlaybackEvidence) && slot.publicPlaybackPending === false &&
            daily?.value.freshNativeVerificationPending === false && daily?.value.nativeInventoryObserved === true,
          assigned: typeof slot.videoId === 'string' && !!slot.videoId, scheduled: slot.nativeScheduleSaved === true,
          uploadRequired: slot.nativeUploadRequired === true, lane: slot.lane === 'gta6' ? 'gta6' : 'backlog' };
      });
      return { success: true, text: JSON.stringify({ observedAt, datePacific: args.date, channel: args.channel, liveNativeVerified: false,
        sourceRevision: digest(JSON.stringify([daily?.revision, lineup?.revision, compilation?.revision, policy?.revision])),
        sourcePresent: !!daily && !!lineup, recordedShorts: consistent ? recorded : null,
        shortTarget: count(daily?.value.targetPublicShorts) ?? 20,
        recordedCompilations: count(compilation?.value.publicPlayableCount), compilationTarget: 1,
        nativeVerificationPending: daily?.value.freshNativeVerificationPending === true || compilation?.value.freshNativeVerificationPending === true,
        compilationScheduled: compilation?.value.nativeScheduleSaved === true,
        milestones,
        duePolicy: 'Current-date source/review, publication slots and native playback milestones require their own evidence.',
        needsReview: !consistent || !daily || !lineup,
        workingDirectory: root, instructions: ['AGENTS.md', 'channel.json', 'clipping/automation.json', `clipping/lineup-${args.date}.json`,
          `clipping/daily-output-${args.date}.json`, `clipping/compilations/daily-output-${args.date}.json`] }) };
    }
    const root = dependencies.chaosRoot ?? 'Q:/Projects/clipwork';
    const current = await bytes(path.join(root, 'CURRENT.md'), 256 * 1024);
    const names = (await readdir(path.join(root, 'records'))).filter(x => /^release-v\d+\.json$/.test(x));
    if (names.length > 2000) throw Error('Bounded listing exceeded');
    names.sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]));
    if (!names.length) throw Error('Missing release');
    const release = await object(path.join(root, 'records', names[0]));
    return { success: true, text: JSON.stringify({ observedAt, datePacific: args.date, channel: args.channel, liveNativeVerified: false,
      sourcePresent: true, sourceRevision: digest(Buffer.concat([current, Buffer.from(release.revision)])),
      acceptedCount: count(release.value.accepted_video_count), approvedPending: array(release.value.approved_pending_ids).length,
      approvedAbsent: array(release.value.approved_absent_ids).length, uncertainAcceptance: array(release.value.uncertain_accepted_ids).length,
      currentHold: release.value.new_quota_rejection === true,
      quotaRetryNotBefore: typeof release.value.quota_retry_not_before_utc === 'string' ? release.value.quota_retry_not_before_utc : null,
      recordedAt: release.value.recorded_at_utc, workingDirectory: root,
      instructions: ['AGENTS.md', 'CURRENT.md', `records/${names[0]}`, 'config/settings.json', 'config/discovery.json'],
      duePolicy: 'Reconcile current policies and exact accepted IDs before any native action; mature metrics are time-based work.' }) };
  } catch {
    return { success: false, text: 'The fixed PC routine source is unavailable, changed, incomplete or invalid. No model or native action was started.' };
  }
}
