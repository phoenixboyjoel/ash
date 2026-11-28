/** PC mirror only. Never loads a database or a legacy profile, even if central configuration disappears mid-tick. */
import os from 'node:os';
import path from 'node:path';
import { lstat, readFile, realpath, open, rename, unlink } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readCentralConfig, invokeCentral } from './central-client.mjs';
import { runAshMemoryEntrypoint } from '../ash-memory/cli';
import { inspectAshMemoryVault, type AshMemoryVaultInspection } from '../../src/lib/ash-memory-vault';

const STABLE_MS = 30_000, MAX_EDITS = 4, MAX_OBSERVATIONS = 2000, MAX_STATE_BYTES = 512 * 1024;
const NOTE = /^30-Knowledge\/[a-f0-9-]{36}\.md$/;
const HASH = /^[a-f0-9]{64}$/;
const BLOCKED = ['memory_conflict', 'memory_forgotten', 'file_changed', 'saved_vault_pending', 'outcome_uncertain'] as const;
type Blocked = typeof BLOCKED[number];
type Observation = { file: string; hash: string; mtimeMs: number; firstSeen: number; blocked?: Blocked };
type MirrorState = 'disabled' | 'waiting' | 'current' | 'needs_review' | 'error';
export type PcMirrorStatus = { version: 1; state: MirrorState; lastAttemptAt: string; lastSuccessAt: string | null;
  appliedCount: number; pendingCount: number; conflictCount: number; reason?: string; observations: Observation[] };
type Dependencies = { home?: string; now?: () => number; readConfig?: typeof readCentralConfig; invoke?: typeof invokeCentral; ownsSupervisor?: () => boolean };

const comparable = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
async function assertStatusPath(home: string, filename: string) {
  for (const candidate of [home, path.dirname(filename)]) {
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isDirectory() || /onedrive/i.test(candidate) || comparable(await realpath(candidate)) !== comparable(candidate))
      throw new Error('unsafe_status_path');
  }
  try {
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1 || info.size > MAX_STATE_BYTES) throw new Error('unsafe_status_file');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function readStatus(home: string, filename: string): Promise<{ observations: Observation[]; lastSuccessAt: string | null }> {
  await assertStatusPath(home, filename);
  try {
    const bytes = await readFile(filename);
    if (bytes.length > MAX_STATE_BYTES) throw new Error('status_limit');
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (parsed?.version !== 1 || !Array.isArray(parsed.observations)) throw new Error('status_invalid');
    const observations: Observation[] = [];
    const seen = new Set<string>();
    for (const o of parsed.observations.slice(0, MAX_OBSERVATIONS)) {
      if (typeof o?.file !== 'string' || !NOTE.test(o.file) || seen.has(o.file) || typeof o.hash !== 'string' || !HASH.test(o.hash) ||
        !Number.isFinite(o.firstSeen) || o.firstSeen < 0 || !Number.isFinite(o.mtimeMs) || o.mtimeMs < 0) continue;
      observations.push({ file: o.file, hash: o.hash, firstSeen: o.firstSeen, mtimeMs: o.mtimeMs,
        ...(BLOCKED.includes(o.blocked) ? { blocked: o.blocked as Blocked } : {}) }); seen.add(o.file);
    }
    const lastSuccessAt = typeof parsed.lastSuccessAt === 'string' && Number.isFinite(Date.parse(parsed.lastSuccessAt))
      ? new Date(parsed.lastSuccessAt).toISOString() : null;
    return { observations, lastSuccessAt };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError || (error as Error).message === 'status_invalid')
      return { observations: [], lastSuccessAt: null };
    throw error;
  }
}

async function writeStatus(home: string, filename: string, status: PcMirrorStatus) {
  await assertStatusPath(home, filename);
  const temporary = `${filename}.${randomUUID()}.tmp`, data = JSON.stringify(status) + '\n';
  if (Buffer.byteLength(data) > MAX_STATE_BYTES) throw new Error('status_limit');
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(data, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    await assertStatusPath(home, filename); await rename(temporary, filename);
  }
  finally { await unlink(temporary).catch(() => undefined); }
}

async function inspect(vault: string): Promise<AshMemoryVaultInspection> {
  try { await lstat(vault); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { initialized: false, sourceOrigin: null, changes: [] }; throw error; }
  return inspectAshMemoryVault(vault);
}

/** One serialized supervisor iteration; observations persist across the isolated process invocations every 30s. */
export async function tickPcMemoryMirror(deps: Dependencies = {}): Promise<PcMirrorStatus> {
  const home = deps.home ?? os.homedir(), now = deps.now ?? Date.now;
  const readConfig = deps.readConfig ?? readCentralConfig, invoke = deps.invoke ?? invokeCentral;
  const ownsSupervisor = deps.ownsSupervisor ?? (() => true);
  const filename = path.join(home, '.ash-desktop', 'pc-memory-mirror-status.json'), vault = path.join(home, 'ASH', 'Memory');
  const status: PcMirrorStatus = { version: 1, state: 'disabled', lastAttemptAt: new Date(now()).toISOString(), lastSuccessAt: null,
    appliedCount: 0, pendingCount: 0, conflictCount: 0, observations: [] };
  let phase = 'configuration';
  try {
    if (!ownsSupervisor()) return { ...status, state: 'error', reason: 'supervisor_unavailable' };
    const selected = readConfig();
    if (!selected) {
      try { await writeStatus(home, filename, status); } catch { /* An uninstalled PC need not have a status directory. */ }
      return status;
    }
    const key = JSON.stringify(selected);
    const guard = () => {
      const config = readConfig();
      if (!config || JSON.stringify(config) !== key) throw new Error('central_configuration_changed');
      return config;
    };
    phase = 'status';
    const prior = await readStatus(home, filename); status.lastSuccessAt = prior.lastSuccessAt;
    const previous = new Map(prior.observations.map(o => [o.file, o]));
    const observations = new Map<string, Observation>();
    phase = 'vault_unavailable';
    const inspected = await inspect(vault);
    const candidates: Observation[] = [];
    for (const change of inspected.changes) {
      if (change.state !== 'editable' || !NOTE.test(change.file) || !change.note || !change.hash || !HASH.test(change.hash)) continue;
      if (observations.size >= MAX_OBSERVATIONS) throw new Error('observation_limit');
      const stat = await lstat(path.join(vault, ...change.file.split('/')));
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) continue;
      const seen = previous.get(change.file), at = now();
      const same = seen && seen.hash === change.hash && seen.mtimeMs === stat.mtimeMs && seen.firstSeen <= at;
      const observation: Observation = same ? { ...seen } : { file: change.file, hash: change.hash, mtimeMs: stat.mtimeMs, firstSeen: at };
      observations.set(change.file, observation);
      if (!observation.blocked && same && at - observation.firstSeen >= STABLE_MS && at - observation.mtimeMs >= STABLE_MS) candidates.push(observation);
    }
    status.observations = [...observations.values()];
    // Existing CLI performs verified local file read, central source/revision check, acknowledgment and conflict-safe publication.
    async function command(action: 'apply' | 'sync', expected?: Observation) {
      let code = '', saved = false, changed = false, dispatched = false, ownershipLost = false;
      const owned = () => {
        if (!ownsSupervisor()) { ownershipLost = true; throw new Error('supervisor_unavailable'); }
      };
      const guarded = () => { owned(); return guard(); };
      const capture = (value: string) => { try { const output = JSON.parse(value); if (typeof output.code === 'string') code = output.code; if (output.saved === true) saved = true; } catch { /* Never retain stdout text. */ } };
      if (!ownsSupervisor()) return { result: 1, code: 'supervisor_unavailable', saved, changed, dispatched, ownershipLost: true };
      const result = await runAshMemoryEntrypoint(['--vault', vault, action, ...(expected ? [expected.file] : [])],
        { out: capture, err: capture }, {
          // Returning null here would let the legacy entrypoint fall back. Throw on any disabled/changed config instead.
          read: guarded,
          invoke: (_config, request) => {
            const current = guarded();
            if (expected) {
              try {
                const info = lstatSync(path.join(vault, ...expected.file.split('/')));
                if (request?.kind !== 'memory-cli' || request.command !== 'apply' || request.file !== expected.file || request.note?.hash !== expected.hash ||
                  info.isSymbolicLink() || !info.isFile() || info.nlink > 1 || info.mtimeMs !== expected.mtimeMs) throw new Error('local_note_changed');
              } catch { changed = true; throw new Error('local_note_changed'); }
            }
            // Ownership is checked again immediately at the only transport dispatch boundary.
            owned(); dispatched = true;
            return invoke(current, request);
          },
        });
      return { result, code, saved, changed, dispatched, ownershipLost: ownershipLost || !ownsSupervisor() };
    }
    phase = 'central_unavailable';
    let commandError = false, stopped = false;
    for (const candidate of candidates.slice(0, MAX_EDITS)) {
      if (!ownsSupervisor()) { stopped = true; break; }
      // An accepted write may outlive a disconnect or abrupt termination. Record its exact managed
      // hash as uncertain *before* dispatch; a restart requires explicit review if no result was recorded.
      candidate.blocked = 'outcome_uncertain';
      status.state = 'waiting'; status.reason = 'apply_in_flight';
      phase = 'status_unavailable'; await writeStatus(home, filename, status);
      phase = 'central_unavailable';
      const result = await command('apply', candidate);
      if (result.changed) observations.delete(candidate.file); // Fresh settling observation next tick.
      else if (result.result === 0 || result.result === 2 && result.saved) {
        status.appliedCount++;
        // When other pending files prevent publication, the successful apply still acknowledges its own exact hash.
        // A retained same-hash edit after a confirmed save instead needs manual conflict resolution.
        candidate.blocked = 'saved_vault_pending';
      } else if (result.code === 'memory_forgotten' || result.code === 'memory_conflict') candidate.blocked = result.code;
      else {
        // A local refusal or a definite central busy receipt never accepted this edit. A dispatched
        // operation without confirmation instead keeps its durable uncertainty marker.
        if (!result.dispatched || result.code === 'central_operation_busy') delete candidate.blocked;
        if (!result.ownershipLost) commandError = true;
      }
      status.observations = [...observations.values()];
      phase = 'status_unavailable'; await writeStatus(home, filename, status);
      if (result.ownershipLost || !ownsSupervisor()) { stopped = true; break; }
      if (commandError) break;
    }
    phase = 'vault_unavailable';
    const remaining = await inspect(vault);
    const byFile = new Map(remaining.changes.map(change => [change.file, change]));
    for (const [file, saved] of observations) if (byFile.get(file)?.hash !== saved.hash) observations.delete(file);
    status.observations = [...observations.values()];
    for (const change of remaining.changes) {
      if (change.state !== 'editable' || !NOTE.test(change.file) || observations.get(change.file)?.blocked) status.conflictCount++;
      else status.pendingCount++;
    }
    if (stopped || !ownsSupervisor()) { status.state = 'error'; status.reason = 'supervisor_unavailable'; }
    else if (commandError) { status.state = 'error'; status.reason = 'central_unavailable'; }
    else if (status.conflictCount) { status.state = 'needs_review'; status.reason = 'managed_conflict'; }
    else if (status.pendingCount) { status.state = 'waiting'; status.reason = 'changes_settling_or_batch_limited'; }
    else {
      phase = 'central_unavailable';
      const result = await command('sync');
      if (result.result === 0) { status.state = result.ownershipLost ? 'error' : 'current'; status.lastSuccessAt = new Date(now()).toISOString();
        if (result.ownershipLost) status.reason = 'supervisor_unavailable'; else delete status.reason; }
      else if (result.ownershipLost) { status.state = 'error'; status.reason = 'supervisor_unavailable'; }
      else { status.state = 'error'; status.reason = 'central_or_publication_unavailable'; }
    }
  } catch {
    status.state = 'error'; status.reason = phase;
  }
  try { await writeStatus(home, filename, status); }
  catch { status.state = 'error'; status.reason = 'status_unavailable'; }
  return status;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  // A mirror tick is a supervised fork, not an independent background writer.
  let stopping = false, deadline: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // Existing SSH dispatch has its own 60s limit; permit a bounded drain for accepted writes.
    deadline = setTimeout(() => process.exit(1), 65_000);
  };
  const message = (value: unknown) => { if (value && typeof value === 'object' && 'type' in value && value.type === 'ash-worker-shutdown') stop(); };
  const ownsSupervisor = () => !stopping && typeof process.send === 'function' && process.connected;
  process.on('disconnect', stop); process.on('message', message); process.on('SIGTERM', stop); process.on('SIGINT', stop);
  void tickPcMemoryMirror({ ownsSupervisor }).then(status => {
    process.exitCode = status.state === 'error' ? 1 : 0;
    // The private status file contains bounded counters/observations. No note contents or command outputs are logged.
    process.stdout.write(JSON.stringify({ state: status.state, appliedCount: status.appliedCount, pendingCount: status.pendingCount, conflictCount: status.conflictCount }) + '\n');
  }).finally(() => {
    if (deadline) clearTimeout(deadline);
    process.removeListener('disconnect', stop); process.removeListener('message', message);
    process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
    if (process.connected) process.disconnect?.();
  });
}
