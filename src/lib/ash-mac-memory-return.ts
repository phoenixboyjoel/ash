import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { Client } from '@libsql/client';
import { getAshMemoryConnection } from './ash-memory-sync';
import { getDaybookSource } from './daybook-source';
import { applyAshMacMemorySnapshot, getAshMacMemoryContextCandidates } from './ash-mac-memory-store';
import { ASH_MAC_MEMORY_MAX_BYTES, validateAshMacMemorySnapshot } from './ash-mac-memory-schema';
import { db, OWNER_ID, StoreError } from './store';

export const ASH_MAC_RETURN_INTERVAL_MS = 5 * 60_000;
export const ASH_MAC_RETURN_STALE_MS = 15 * 60_000;
export const ASH_MAC_RETURN_EXPIRED_MS = 24 * 60 * 60_000;
const REMOTE_COMMAND = '/usr/bin/python3 /Users/joelzachary/.ash/shared-memory/export.py';
const initialized = new WeakMap<Client, Promise<void>>();
const messages = {
  configuration: 'The private Mac memory return connection needs setup.',
  source: 'The Daybook connection changed or has no saved view. The previous Mac memories were kept.',
  transport: 'Ash could not read the Mac memories. It will try again automatically; the last complete copy is kept.',
  invalid: 'The Mac did not provide a complete matching memory copy. Nothing was replaced.',
} as const;
class ReturnFailure extends Error { constructor(readonly code: keyof typeof messages) { super(code); } }
export interface AshMacReturnStatus {
  enabled: boolean; state: 'disabled'|'waiting'|'syncing'|'current'|'stale'|'error';
  lastAttemptAt: string|null; lastSuccessAt: string|null; nextAttemptAt: string|null; reason?: string;
}
export function ashMacReturnConfiguration(env: NodeJS.ProcessEnv = process.env) {
  if (env.ASH_MAC_MEMORY_RETURN !== '1') return null;
  try {
    const connection = getAshMemoryConnection(env);
    return { ...connection, key: createHash('sha256').update(connection.key + REMOTE_COMMAND).digest('hex') };
  } catch { throw new ReturnFailure('configuration'); }
}
export function ashMacMemoryReturnEnabled(env: NodeJS.ProcessEnv = process.env) {
  try { return !!ashMacReturnConfiguration(env); } catch { return false; }
}
type Config = NonNullable<ReturnType<typeof ashMacReturnConfiguration>>;
const ownerOnly = (owner: string) => { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); };
const date = (value: unknown) => value == null ? null : String(value);
const empty = (enabled: boolean, reason?: string): AshMacReturnStatus => ({ enabled,
  state: reason ? 'error' : enabled ? 'waiting' : 'disabled', lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: null,
  ...(reason ? { reason } : {}) });
async function database() {
  const client = await db();
  if (!initialized.has(client)) {
    const ready = client.execute(`CREATE TABLE IF NOT EXISTS ash_mac_memory_return (
      owner_id TEXT PRIMARY KEY,config_key TEXT NOT NULL,last_attempt_at TEXT,last_success_at TEXT,next_attempt_at TEXT,
      failure_count INTEGER NOT NULL DEFAULT 0,error_code TEXT,lease_token TEXT,lease_expires_at TEXT)`)
      .then(() => {}).catch(error => { initialized.delete(client); throw error; });
    initialized.set(client, ready);
  }
  await initialized.get(client); return client;
}
/** Fixed read-only command over the already pinned SSH host. Private stdout is never logged. */
export async function fetchAshMacMemory(config: Pick<Config,'binary'>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.binary, ['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
      '-o','PasswordAuthentication=no','-o','KbdInteractiveAuthentication=no','-o','IdentitiesOnly=yes',
      '-o','ConnectTimeout=10','-o','ConnectionAttempts=1','-o','ServerAliveInterval=5','-o','ServerAliveCountMax=2',
      'macmini-ai',REMOTE_COMMAND], { windowsHide: true, stdio: ['ignore','pipe','pipe'] });
    const chunks: Buffer[] = []; let size = 0; let done = false;
    const finish = (error?: Error, value?: unknown) => {
      if (done) return; done = true; clearTimeout(timer);
      if (error) { child.kill(); reject(error); } else resolve(value);
    };
    const timer = setTimeout(() => finish(new ReturnFailure('transport')),45_000);
    child.on('error', () => finish(new ReturnFailure('transport'))); child.stderr.resume();
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > ASH_MAC_MEMORY_MAX_BYTES) return finish(new ReturnFailure('invalid'));
      chunks.push(chunk);
    });
    child.on('close', code => {
      if (done) return;
      if (code !== 0) return finish(new ReturnFailure('transport'));
      try { finish(undefined, JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))); }
      catch { finish(new ReturnFailure('invalid')); }
    });
  });
}
interface Dependencies {
  env?: () => NodeJS.ProcessEnv; now?: () => number; source?: typeof getDaybookSource;
  fetch?: typeof fetchAshMacMemory; apply?: typeof applyAshMacMemorySnapshot;
}
export function createAshMacMemoryReturn(dependencies: Dependencies = {}) {
  const env = dependencies.env ?? (() => process.env), now = dependencies.now ?? Date.now;
  const source = dependencies.source ?? getDaybookSource, fetch = dependencies.fetch ?? fetchAshMacMemory;
  const apply = dependencies.apply ?? applyAshMacMemorySnapshot;
  const row = async (client: Client, owner: string) => (await client.execute({ sql: 'SELECT * FROM ash_mac_memory_return WHERE owner_id=?', args: [owner] })).rows[0];
  async function connected(config: Config, owner: string) {
    const saved = await source(owner);
    return saved.configured && saved.sourceOrigin === config.origin && saved.snapshot?.source.origin === config.origin;
  }
  async function status(owner = OWNER_ID): Promise<AshMacReturnStatus> {
    ownerOnly(owner);
    let config: Config|null;
    try { config = ashMacReturnConfiguration(env()); } catch { return empty(true,messages.configuration); }
    if (!config) return empty(false);
    const saved = await row(await database(), owner);
    if (!saved || saved.config_key !== config.key) return empty(true);
    const success = date(saved.last_success_at);
    const reason = !await connected(config,owner) ? messages.source
      : saved.error_code ? messages[String(saved.error_code) as keyof typeof messages] ?? messages.transport : undefined;
    return { enabled:true, state: saved.lease_expires_at && Date.parse(String(saved.lease_expires_at)) > now() ? 'syncing'
      : reason ? 'error' : success ? now()-Date.parse(success) <= ASH_MAC_RETURN_STALE_MS ? 'current':'stale' : 'waiting',
      lastAttemptAt: date(saved.last_attempt_at),lastSuccessAt:success,nextAttemptAt:date(saved.next_attempt_at),...(reason?{reason}:{}) };
  }
  async function tick(owner = OWNER_ID) {
    ownerOnly(owner); const config = ashMacReturnConfiguration(env()); if (!config) return;
    const client = await database();
    await client.execute({ sql: `INSERT INTO ash_mac_memory_return(owner_id,config_key) VALUES(?,?)
      ON CONFLICT(owner_id) DO UPDATE SET config_key=excluded.config_key,last_attempt_at=NULL,last_success_at=NULL,
      next_attempt_at=NULL,failure_count=0,error_code=NULL,lease_token=NULL,lease_expires_at=NULL
      WHERE ash_mac_memory_return.config_key<>excluded.config_key`, args:[owner,config.key] });
    const lease = randomUUID(), stamp = new Date(now()).toISOString();
    const claimed = await client.execute({ sql:`UPDATE ash_mac_memory_return SET lease_token=?,lease_expires_at=?
      WHERE owner_id=? AND config_key=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)
      AND (next_attempt_at IS NULL OR next_attempt_at<=?)`,
      args:[lease,new Date(now()+90_000).toISOString(),owner,config.key,stamp,stamp] });
    if (!claimed.rowsAffected) return;
    const saved = await row(client,owner);
    try {
      if (!await connected(config,owner)) throw new ReturnFailure('source');
      await client.execute({sql:'UPDATE ash_mac_memory_return SET last_attempt_at=? WHERE owner_id=? AND config_key=? AND lease_token=?',args:[stamp,owner,config.key,lease]});
      let snapshot;
      const fetched = await fetch(config);
      try { snapshot = validateAshMacMemorySnapshot(fetched); } catch { throw new ReturnFailure('invalid'); }
      if (snapshot.sourceOrigin !== config.origin || snapshot.installationId !== config.installationId ||
        Math.abs(now()-Date.parse(snapshot.generatedAt)) > 5*60_000) throw new ReturnFailure('invalid');
      if (ashMacReturnConfiguration(env())?.key !== config.key || !await connected(config,owner)) throw new ReturnFailure('source');
      const held = await row(client,owner);
      if (held.config_key !== config.key || held.lease_token !== lease || Date.parse(String(held.lease_expires_at)) <= now()) return;
      try { await apply(snapshot,owner); } catch { throw new ReturnFailure('invalid'); }
      await client.execute({sql:`UPDATE ash_mac_memory_return SET last_success_at=?,next_attempt_at=?,failure_count=0,error_code=NULL
        WHERE owner_id=? AND config_key=? AND lease_token=?`,args:[new Date(now()).toISOString(),new Date(now()+ASH_MAC_RETURN_INTERVAL_MS).toISOString(),owner,config.key,lease]});
    } catch (error) {
      const code = error instanceof ReturnFailure ? error.code : 'transport';
      const failures = Number(saved.failure_count)+1;
      const backoff = [30_000,60_000,5*60_000][Math.min(failures-1,2)];
      await client.execute({sql:`UPDATE ash_mac_memory_return SET error_code=?,failure_count=?,last_attempt_at=?,next_attempt_at=?
        WHERE owner_id=? AND config_key=? AND lease_token=?`,args:[code,failures,stamp,new Date(now()+backoff).toISOString(),owner,config.key,lease]});
    } finally {
      await client.execute({sql:'UPDATE ash_mac_memory_return SET lease_token=NULL,lease_expires_at=NULL WHERE owner_id=? AND config_key=? AND lease_token=?',args:[owner,config.key,lease]});
    }
  }
  return {status,tick};
}
const service = createAshMacMemoryReturn();
export const getAshMacMemoryReturnStatus = service.status;
export const tickAshMacMemoryReturn = service.tick;

/** Shared by project chat and organizer. Raw imports never enter the outward replica. */
export async function getAshMacMemoryRecall(sourceOrigin: string, query: string, owner = OWNER_ID) {
  ownerOnly(owner);
  let config: Config|null;
  try { config = ashMacReturnConfiguration(); } catch { return null; }
  if (!config || config.origin !== sourceOrigin) return null;
  const status = await getAshMacMemoryReturnStatus(owner);
  if (!status.lastSuccessAt || Date.now()-Date.parse(status.lastSuccessAt) > ASH_MAC_RETURN_EXPIRED_MS) return null;
  const candidates = await getAshMacMemoryContextCandidates({ sourceOrigin,installationId:config.installationId,query,limit:12 },owner);
  return { ...candidates, lastSuccessAt:status.lastSuccessAt,
    stale:Date.now()-Date.parse(status.lastSuccessAt)>ASH_MAC_RETURN_STALE_MS || status.state==='error' };
}
