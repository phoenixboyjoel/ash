import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { isLocalAshRuntime } from './runtime-mode';
import path from 'node:path';
import type { Client, Row } from '@libsql/client';
import { z } from 'zod';
import { getDaybookSource } from './daybook-source';
import { exportAshMemorySnapshot } from './ash-memory';
import { db, OWNER_ID, StoreError } from './store';

export const ASH_MEMORY_SYNC_INTERVAL_MS = 5 * 60_000;
export const ASH_MEMORY_SYNC_STALE_MS = 15 * 60_000;
const LEASE_MS = 90_000;
const REMOTE_COMMAND = '/usr/bin/python3 /Users/joelzachary/.ash/shared-memory/receive.py';
const initialized = new WeakMap<Client, Promise<void>>();
export interface AshMemorySyncStatus {
  enabled: boolean; state: 'disabled' | 'waiting' | 'syncing' | 'current' | 'stale' | 'error';
  lastAttemptAt: string | null; lastSuccessAt: string | null; lastChangedAt: string | null;
  nextAttemptAt: string | null; sequence: number | null; reason?: string;
  counts?: { projects: number; entries: number; discussions: number };
}
export interface AshMemoryPublication {
  protocolVersion: 1; installationId: string; sequence: number; contentHash: string;
  snapshotJson: string; publishedAt: string;
}
export interface AshMemoryReceipt {
  protocolVersion: 1; sequence: number; contentHash: string; receivedAt: string; changed: boolean;
}
const receiptSchema = z.object({ protocolVersion: z.literal(1), sequence: z.number().int().positive(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/), receivedAt: z.iso.datetime({ offset: true }), changed: z.boolean() }).strict();
const messages = {
  configuration: 'The private Mac memory connection needs setup.',
  source: 'The connected Daybook source changed or has no saved copy. Mac memory was not replaced.',
  export: 'Ash could not prepare a complete memory copy. The previous Mac copy was kept.',
  transport: 'The Mac could not confirm the memory copy. Ash will retry automatically.',
  receipt: 'The Mac returned an unexpected confirmation. The memory copy is not verified.',
} as const;
class SyncFailure extends Error { constructor(readonly code: keyof typeof messages) { super(code); } }
interface Config { origin: string; installationId: string; binary: string; key: string }
function configuration(env: NodeJS.ProcessEnv): Config | null {
  if (env.ASH_MAC_MEMORY_SYNC !== '1') return null;
  let app: URL, source: URL;
  try { app = new URL(env.APP_URL || ''); source = new URL(env.ASH_MAC_MEMORY_SOURCE_ORIGIN || ''); }
  catch { throw new SyncFailure('configuration'); }
  const installationId = env.ASH_MAC_MEMORY_INSTALLATION_ID || '';
  const binary = env.ASH_MAC_SSH_BINARY || '';
  if (!isLocalAshRuntime(env) || !['127.0.0.1', 'localhost', '[::1]'].includes(app.hostname) ||
      !['http:', 'https:'].includes(app.protocol) || app.username || app.password || app.pathname !== '/' || app.search || app.hash ||
      source.protocol !== 'https:' || source.origin !== env.ASH_MAC_MEMORY_SOURCE_ORIGIN || source.username || source.password ||
      ['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname) || !z.uuid().safeParse(installationId).success || !path.isAbsolute(binary)) {
    throw new SyncFailure('configuration');
  }
  return { origin: source.origin, installationId, binary,
    key: createHash('sha256').update(JSON.stringify([source.origin, installationId, binary, 'macmini-ai', REMOTE_COMMAND])).digest('hex') };
}
export function ashMemorySyncEnabled(env: NodeJS.ProcessEnv = process.env) {
  try { return !!configuration(env); } catch { return false; }
}
/** Both directions use the same pinned private Mac and Daybook origin. */
export function getAshMemoryConnection(env: NodeJS.ProcessEnv = process.env) {
  return configuration({ ...env, ASH_MAC_MEMORY_SYNC: '1' })!;
}
async function database() {
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.execute(`CREATE TABLE IF NOT EXISTS ash_memory_sync (
      owner_id TEXT PRIMARY KEY,config_key TEXT NOT NULL,sequence INTEGER NOT NULL DEFAULT 0,accepted_sequence INTEGER,
      pending_payload TEXT,last_hash TEXT,counts_json TEXT,last_attempt_at TEXT,last_success_at TEXT,last_changed_at TEXT,
      next_attempt_at TEXT,failure_count INTEGER NOT NULL DEFAULT 0,error_code TEXT,lease_token TEXT,lease_expires_at TEXT)`)
      .then(async () => {
        const columns = (await client.execute('PRAGMA table_info(ash_memory_sync)')).rows;
        if (!columns.some(column => column.name === 'accepted_sequence')) await client.execute('ALTER TABLE ash_memory_sync ADD COLUMN accepted_sequence INTEGER');
      }).catch(error => { initialized.delete(client); throw error; });
    initialized.set(client, ready);
  }
  await initialized.get(client); return client;
}

/** No shell, password fallback, raw SSH diagnostics, or remotely supplied command is accepted. */
export async function sendAshMemoryPublication(config: Pick<Config, 'binary'>, publication: AshMemoryPublication): Promise<AshMemoryReceipt> {
  const input = JSON.stringify(publication);
  if (Buffer.byteLength(input) > 12 * 1024 * 1024) throw new SyncFailure('export');
  return new Promise((resolve, reject) => {
    const child = spawn(config.binary, ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-o', 'IdentitiesOnly=yes',
      '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
      'macmini-ai', REMOTE_COMMAND], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = ''; let done = false;
    const finish = (error?: Error, value?: AshMemoryReceipt) => {
      if (done) return; done = true; clearTimeout(timer);
      if (error) { child.kill(); reject(error); } else resolve(value!);
    };
    const timer = setTimeout(() => finish(new SyncFailure('transport')), 45_000);
    child.on('error', () => finish(new SyncFailure('transport')));
    child.stdin.on('error', () => finish(new SyncFailure('transport')));
    child.stderr.resume();
    child.stdout.on('data', value => { output += String(value); if (output.length > 16_000) finish(new SyncFailure('receipt')); });
    child.on('close', code => {
      if (code !== 0) return finish(new SyncFailure('transport'));
      try { finish(undefined, receiptSchema.parse(JSON.parse(output))); } catch { finish(new SyncFailure('receipt')); }
    });
    child.stdin.end(input);
  });
}
interface Dependencies {
  env?: () => NodeJS.ProcessEnv; now?: () => number; source?: typeof getDaybookSource;
  export?: typeof exportAshMemorySnapshot;
  send?: (config: Pick<Config, 'binary'>, publication: AshMemoryPublication) => Promise<AshMemoryReceipt>;
}
const date = (value: unknown) => value == null ? null : String(value);
const emptyStatus = (enabled: boolean, reason?: string): AshMemorySyncStatus => ({ enabled,
  state: reason ? 'error' : enabled ? 'waiting' : 'disabled', lastAttemptAt: null, lastSuccessAt: null,
  lastChangedAt: null, nextAttemptAt: null, sequence: null, ...(reason ? { reason } : {}) });
const ownerOnly = (owner: string) => { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); };
export function createAshMemorySync(dependencies: Dependencies = {}) {
  const env = dependencies.env ?? (() => process.env), now = dependencies.now ?? Date.now;
  const source = dependencies.source ?? getDaybookSource, exporter = dependencies.export ?? exportAshMemorySnapshot;
  const send = dependencies.send ?? sendAshMemoryPublication;
  async function row(client: Client, owner: string) {
    return (await client.execute({ sql: 'SELECT * FROM ash_memory_sync WHERE owner_id=?', args: [owner] })).rows[0];
  }
  async function status(owner = OWNER_ID): Promise<AshMemorySyncStatus> {
    ownerOnly(owner);
    let config: Config | null; try { config = configuration(env()); } catch { return emptyStatus(true, messages.configuration); }
    if (!config) return emptyStatus(false);
    const saved = await row(await database(), owner);
    if (!saved || saved.config_key !== config.key) return emptyStatus(true);
    const success = date(saved.last_success_at);
    const connected = await source(owner);
    const error = !connected.configured || connected.sourceOrigin !== config.origin || !connected.snapshot || connected.snapshot.source.origin !== config.origin ? messages.source
      : saved.error_code ? messages[String(saved.error_code) as keyof typeof messages] ?? messages.transport : undefined;
    const current = success && now() - Date.parse(success) <= ASH_MEMORY_SYNC_STALE_MS;
    return { enabled: true, state: saved.lease_expires_at && Date.parse(String(saved.lease_expires_at)) > now() ? 'syncing'
      : error ? 'error' : current ? 'current' : success ? 'stale' : 'waiting',
      lastAttemptAt: date(saved.last_attempt_at), lastSuccessAt: success, lastChangedAt: date(saved.last_changed_at),
      nextAttemptAt: date(saved.next_attempt_at), sequence: saved.accepted_sequence == null ? null : Number(saved.accepted_sequence),
      ...(error ? { reason: error } : {}), ...(saved.counts_json ? { counts: JSON.parse(String(saved.counts_json)) } : {}) };
  }
  async function tick(owner = OWNER_ID) {
    ownerOnly(owner);
    const config = configuration(env()); if (!config) return;
    const client = await database();
    await client.execute({ sql: `INSERT INTO ash_memory_sync(owner_id,config_key) VALUES(?,?) ON CONFLICT(owner_id)
      DO UPDATE SET config_key=excluded.config_key,pending_payload=NULL,last_hash=NULL,counts_json=NULL,accepted_sequence=NULL,
      last_attempt_at=NULL,last_success_at=NULL,last_changed_at=NULL,next_attempt_at=NULL,failure_count=0,error_code=NULL,
      lease_token=NULL,lease_expires_at=NULL WHERE ash_memory_sync.config_key<>excluded.config_key`, args: [owner, config.key] });
    let saved = await row(client, owner);
    if (saved.lease_expires_at && Date.parse(String(saved.lease_expires_at)) > now()) return;
    if (saved.error_code && saved.next_attempt_at && Date.parse(String(saved.next_attempt_at)) > now()) return;
    const lease = randomUUID(), stamp = new Date(now()).toISOString();
    const claimed = await client.execute({ sql: `UPDATE ash_memory_sync SET lease_token=?,lease_expires_at=?
      WHERE owner_id=? AND config_key=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`,
      args: [lease, new Date(now() + LEASE_MS).toISOString(), owner, config.key, stamp] });
    if (!claimed.rowsAffected) return;
    try {
      // Another process may have completed a publication between our read and lease acquisition.
      const owned = await row(client, owner);
      if (!owned || owned.config_key !== config.key || owned.lease_token !== lease) return;
      saved = owned;
      const state = await source(owner);
      if (!state.configured || state.sourceOrigin !== config.origin || !state.snapshot ||
          state.snapshot.source.origin !== config.origin || !state.generatedAt || !state.fetchedAt) throw new SyncFailure('source');
      let exported: Awaited<ReturnType<typeof exporter>>;
      try { exported = await exporter({ sourceOrigin: config.origin, projects: state.snapshot.items,
        sourceGeneratedAt: state.generatedAt, sourceFetchedAt: state.fetchedAt }, owner); }
      catch { throw new SyncFailure('export'); }
      const previous = saved.pending_payload ? JSON.parse(String(saved.pending_payload)) as AshMemoryPublication : null;
      const due = !saved.next_attempt_at || Date.parse(String(saved.next_attempt_at)) <= now();
      if (!previous && exported.contentHash === saved.last_hash && !due) return;
      // A full replacement can safely supersede a packet that never arrived before its freshness window.
      // Higher sequence prevents a delayed older delivery from undoing the newer copy.
      const reusable = previous?.contentHash === exported.contentHash && now() - Date.parse(previous.publishedAt) < 4 * 60_000;
      const publication: AshMemoryPublication = reusable ? previous! : {
        protocolVersion: 1, installationId: config.installationId, sequence: Number(saved.sequence) + 1,
        contentHash: exported.contentHash, snapshotJson: exported.serialized, publishedAt: stamp,
      };
      if (configuration(env())?.key !== config.key || (await source(owner)).sourceOrigin !== config.origin) throw new SyncFailure('source');
      const stored = await client.execute({ sql: `UPDATE ash_memory_sync SET sequence=?,pending_payload=?,last_attempt_at=?
        WHERE owner_id=? AND config_key=? AND lease_token=?`, args: [publication.sequence, JSON.stringify(publication), stamp, owner, config.key, lease] });
      if (!stored.rowsAffected) return;
      const received = await send(config, publication);
      const parsed = receiptSchema.safeParse(received);
      if (!parsed.success) throw new SyncFailure('receipt');
      const receipt = parsed.data;
      if (receipt.sequence !== publication.sequence || receipt.contentHash !== publication.contentHash ||
          Date.parse(receipt.receivedAt) > now() + 5 * 60_000 || Date.parse(receipt.receivedAt) < Date.parse(publication.publishedAt) - 5 * 60_000) throw new SyncFailure('receipt');
      if (configuration(env())?.key !== config.key || (await source(owner)).sourceOrigin !== config.origin) throw new SyncFailure('source');
      const counts = exported.snapshot.coverage;
      await client.execute({ sql: `UPDATE ash_memory_sync SET pending_payload=NULL,accepted_sequence=?,last_hash=?,counts_json=?,last_success_at=?,
        last_changed_at=CASE WHEN ? THEN ? ELSE last_changed_at END,next_attempt_at=?,failure_count=0,error_code=NULL
        WHERE owner_id=? AND config_key=? AND lease_token=?`, args: [receipt.sequence, receipt.contentHash,
          JSON.stringify({ projects: counts.projects, entries: counts.entries, discussions: counts.discussions }), receipt.receivedAt,
          receipt.changed ? 1 : 0, receipt.receivedAt, new Date(now() + ASH_MEMORY_SYNC_INTERVAL_MS).toISOString(), owner, config.key, lease] });
    } catch (error) {
      const code = error instanceof SyncFailure ? error.code : 'transport';
      const failures = Number(saved.failure_count) + 1;
      const backoff = [30_000, 60_000, 5 * 60_000][Math.min(failures - 1, 2)];
      await client.execute({ sql: `UPDATE ash_memory_sync SET error_code=?,failure_count=?,last_attempt_at=?,next_attempt_at=?
        WHERE owner_id=? AND config_key=? AND lease_token=?`, args: [code, failures, stamp, new Date(now() + backoff).toISOString(), owner, config.key, lease] });
    } finally {
      await client.execute({ sql: 'UPDATE ash_memory_sync SET lease_token=NULL,lease_expires_at=NULL WHERE owner_id=? AND config_key=? AND lease_token=?', args: [owner, config.key, lease] });
    }
  }
  return { status, tick };
}
const service = createAshMemorySync();
export const getAshMemorySyncStatus = service.status;
export const tickAshMemorySync = service.tick;
