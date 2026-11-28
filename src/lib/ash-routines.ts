import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Client, Row, Transaction } from '@libsql/client';
import { db, OWNER_ID } from './store';
import { latestRoutineDue, nextRoutineDue, validateRoutineSchedule } from './ash-routine-schedule';
export interface RoutineDefinition { id: string; name: string; kind: 'funding' | 'chaos' | 'stream' | 'pokelympics'; times: string[]; weekdays?: number[]; timeZone: 'America/Los_Angeles'; enabled: boolean; sourceAutomationId: string }
export type RoutineOutcomeStatus = 'succeeded' | 'needs_attention' | 'waiting_for_pc' | 'uncertain';
export interface RoutineAlertInput { key: string; message: string }
export interface RoutineDelegationInput { key: string; provider: 'codex' | 'claude'; task: string; ownerRequest: string }
export interface RoutineOutcome { status: RoutineOutcomeStatus; summary: string; checkpoint?: unknown; alerts?: RoutineAlertInput[]; delegation?: RoutineDelegationInput }
export interface RoutineContext { definition: RoutineDefinition; runId: string; dueAt: string; now: string; checkpoint: unknown; shadow: boolean }
export type RoutineAdapter = (context: RoutineContext) => Promise<RoutineOutcome>;
export interface RoutineRun {
  id: string; routineId: string; dueAt: string; startedAt: string; finishedAt: string | null;
  status: RoutineOutcomeStatus | 'running'; summary: string; shadow: boolean; checkpoint: unknown;
}
export interface RoutineStatus {
  definition: RoutineDefinition; nextDueAt: string; state: RoutineOutcomeStatus | 'scheduled' | 'running' | 'disabled';
  lastRun: RoutineRun | null; checkpoint: unknown; heartbeatAt: string | null; leaseExpiresAt: string | null;
}
export interface RoutineAlert extends RoutineAlertInput {
  routineId: string; firstSeenAt: string; lastSeenAt: string; resolvedAt: string | null; notifiedAt: string | null;
}
export interface RoutineDelegation extends RoutineDelegationInput {
  id: string; routineId: string; runId: string; status: RoutineOutcomeStatus | 'queued' | 'running';
  createdAt: string; updatedAt: string; nextAttemptAt: string | null; summary: string; checkpoint: unknown;
}
export interface AshRoutineDependencies {
  db?: Client | (() => Client | Promise<Client>); now?: () => number;
  adapters?: Partial<Record<RoutineDefinition['kind'], RoutineAdapter>>; owner?: string;
  timeoutMs?: number; leaseMs?: number;
  /** A false result must establish that the recorded process is dead. Unknown
   * hosts/PID access failures are alive, so an existing live lease is not stolen. */
  processAlive?: (pid: number, host: string) => boolean;
}
const LEASE_MS = 60_000;
const OUTCOME_STATUSES = new Set(['succeeded', 'needs_attention', 'waiting_for_pc', 'uncertain']);
const initialized = new WeakMap<Client, Promise<void>>();
const parse = (value: unknown): unknown => value === null || value === undefined ? null : JSON.parse(String(value));
const nullable = (value: unknown) => value === null || value === undefined ? null : String(value);
function boundedText(value: unknown, limit: number) { return typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !value.includes('\0'); }
function encode(value: unknown) {
  const json = JSON.stringify(value);
  if (json === undefined || Buffer.byteLength(json) > 256 * 1024) throw new Error('Routine checkpoint exceeds the saved-data bound.');
  return json;
}
function validOutcome(value: RoutineOutcome): RoutineOutcome {
  if (!value || !OUTCOME_STATUSES.has(value.status) || !boundedText(value.summary, 4000) ||
    value.alerts !== undefined && (!Array.isArray(value.alerts) || value.alerts.length > 100 || value.alerts.some(alert => !boundedText(alert?.key, 300) || !boundedText(alert?.message, 4000))) ||
    value.delegation !== undefined && (!boundedText(value.delegation.key, 300) || !['codex', 'claude'].includes(value.delegation.provider) ||
      !boundedText(value.delegation.task, 48_000) || !boundedText(value.delegation.ownerRequest, 16_000))) throw new Error('Routine outcome was not accepted.');
  if (value.checkpoint !== undefined) encode(value.checkpoint);
  return value;
}
function definitionFrom(row: Row): RoutineDefinition {
  return { ...JSON.parse(String(row.definition_json)), enabled: !!row.enabled };
}
function runFrom(row: Row): RoutineRun {
  return { id: String(row.id), routineId: String(row.routine_id), dueAt: String(row.due_at), startedAt: String(row.started_at),
    finishedAt: nullable(row.finished_at), status: String(row.status) as RoutineRun['status'], summary: String(row.summary), shadow: !!row.shadow, checkpoint: parse(row.checkpoint_json) };
}
function alertFrom(row: Row): RoutineAlert {
  return { routineId: String(row.routine_id), key: String(row.alert_key), message: String(row.message), firstSeenAt: String(row.first_seen_at),
    lastSeenAt: String(row.last_seen_at), resolvedAt: nullable(row.resolved_at), notifiedAt: nullable(row.notified_at) };
}
function delegationFrom(row: Row): RoutineDelegation {
  return { id: String(row.id), routineId: String(row.routine_id), runId: String(row.run_id), key: String(row.request_key),
    provider: String(row.provider) as RoutineDelegation['provider'], task: String(row.task), ownerRequest: String(row.owner_request),
    status: String(row.status) as RoutineDelegation['status'], createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    nextAttemptAt: nullable(row.next_attempt_at), summary: String(row.summary), checkpoint: parse(row.checkpoint_json) };
}
async function transaction<T>(client: Client, work: (tx: Transaction) => Promise<T>) {
  const tx = await client.transaction('write');
  try { const result = await work(tx); await tx.commit(); return result; }
  catch (error) { await tx.rollback().catch(() => {}); throw error; }
  finally { tx.close(); }
}
function processAlive(pid: number, host: string) {
  if (host !== hostname()) return true;
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/**
 * Durable deterministic routine/queue service. Production uses store.db() and
 * its owner, never a second authority. Tests may inject a private SQLite Client.
 * register() installs NEW definitions disabled regardless of their supplied flag;
 * saved enable/pause state survives registration. setEnabled() is the explicit
 * ownership-cutover operation. It never interrupts an already claimed run.
 *
 * tick() coalesces read-only checks and claims at most two; shadow accepts a
 * disabled exact routine, records its result, and changes no production due,
 * checkpoint, alert or delegation state. Adapters must honor shadow scope.
 *
 * Delegations are requests only: this module starts no model or specialist.
 * A request's UUID is its permanent PC receipt/run ID. claimNextDelegation()
 * reserves one globally. finishDelegation() requires this instance's claim;
 * waiting_for_pc means confirmed NOT STARTED and retries the same ID after 30s.
 * uncertain (including a dead claimant) blocks all further specialist dispatch.
 * Only reconcileDelegation() with an inspected matching receipt ID clears it.
 * listDelegations() is private: task/ownerRequest must not enter generic status.
 */
export function createAshRoutines(dependencies: AshRoutineDependencies = {}) {
  const owner = dependencies.owner ?? OWNER_ID;
  if (owner !== OWNER_ID) throw new Error('Unknown routine owner.');
  const clock = dependencies.now ?? Date.now;
  const instance = randomUUID(); const host = hostname(); const pid = process.pid;
  const alive = dependencies.processAlive ?? processAlive;
  const leaseMs = Math.max(100, dependencies.leaseMs ?? LEASE_MS);
  const timeoutMs = Math.max(1, dependencies.timeoutMs ?? 180_000);
  async function database() {
    const source = dependencies.db ?? db;
    const client = typeof source === 'function' ? await source() : source;
    let ready = initialized.get(client);
    if (!ready) {
      ready = client.batch([
        `CREATE TABLE IF NOT EXISTS ash_routines (owner_id TEXT NOT NULL,id TEXT NOT NULL,definition_json TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 0,next_due_at TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'scheduled',checkpoint_json TEXT,
          current_run_id TEXT,lease_owner TEXT,lease_pid INTEGER,lease_host TEXT,lease_token TEXT,lease_expires_at TEXT,heartbeat_at TEXT,
          PRIMARY KEY(owner_id,id))`,
        `CREATE TABLE IF NOT EXISTS ash_routine_runs (owner_id TEXT NOT NULL,id TEXT PRIMARY KEY,routine_id TEXT NOT NULL,due_at TEXT NOT NULL,
          shadow INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL,summary TEXT NOT NULL DEFAULT '',checkpoint_json TEXT,
          started_at TEXT NOT NULL,finished_at TEXT,UNIQUE(owner_id,routine_id,due_at,shadow))`,
        'CREATE INDEX IF NOT EXISTS ash_routine_runs_history ON ash_routine_runs(owner_id,routine_id,started_at)',
        `CREATE TABLE IF NOT EXISTS ash_routine_alerts (owner_id TEXT NOT NULL,routine_id TEXT NOT NULL,alert_key TEXT NOT NULL,message TEXT NOT NULL,
          first_seen_at TEXT NOT NULL,last_seen_at TEXT NOT NULL,resolved_at TEXT,notified_at TEXT,PRIMARY KEY(owner_id,routine_id,alert_key))`,
        `CREATE TABLE IF NOT EXISTS ash_routine_delegations (owner_id TEXT NOT NULL,id TEXT PRIMARY KEY,routine_id TEXT NOT NULL,run_id TEXT NOT NULL,
          request_key TEXT NOT NULL,provider TEXT NOT NULL,task TEXT NOT NULL,owner_request TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'queued',
          summary TEXT NOT NULL DEFAULT '',checkpoint_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,next_attempt_at TEXT,
          lease_owner TEXT,lease_pid INTEGER,lease_host TEXT,lease_expires_at TEXT,UNIQUE(owner_id,routine_id,request_key))`,
        "CREATE UNIQUE INDEX IF NOT EXISTS ash_routine_one_specialist ON ash_routine_delegations(owner_id) WHERE status IN ('running','uncertain')",
      ], 'write').then(() => {}).catch(error => { initialized.delete(client); throw error; });
      initialized.set(client, ready);
    }
    await ready; return client;
  }
  async function register(definitions: RoutineDefinition[]) {
    const ids = new Set<string>();
    for (const definition of definitions) {
      if (!boundedText(definition.id, 150) || !/^[a-z0-9][a-z0-9_-]*$/i.test(definition.id) || !boundedText(definition.name, 200) ||
        !['funding', 'chaos', 'stream', 'pokelympics'].includes(definition.kind) || !boundedText(definition.sourceAutomationId, 200) || ids.has(definition.id))
        throw new Error('Routine definition was not accepted.');
      validateRoutineSchedule(definition); ids.add(definition.id);
    }
    const client = await database();
    await transaction(client, async tx => {
      for (const definition of definitions) {
        const old = (await tx.execute({ sql: 'SELECT * FROM ash_routines WHERE owner_id=? AND id=?', args: [owner, definition.id] })).rows[0];
        const saved = { ...definition, enabled: old ? !!old.enabled : false };
        if (old && (String(old.lease_owner ?? '') || JSON.parse(String(old.definition_json)).sourceAutomationId !== definition.sourceAutomationId)) {
          // Never relabel ownership or switch a live adapter beneath its claim.
          if (encode({ ...definition, enabled: false }) !== encode({ ...JSON.parse(String(old.definition_json)), enabled: false }))
            throw new Error('A live routine or automation identity cannot be replaced.');
        }
        const scheduleChanged = old && encode({ times: definition.times, weekdays: definition.weekdays, timeZone: definition.timeZone }) !==
          encode((({ times, weekdays, timeZone }) => ({ times, weekdays, timeZone }))(JSON.parse(String(old.definition_json))));
        await tx.execute({ sql: `INSERT INTO ash_routines(owner_id,id,definition_json,enabled,next_due_at) VALUES(?,?,?,?,?)
          ON CONFLICT(owner_id,id) DO UPDATE SET definition_json=excluded.definition_json,
          next_due_at=CASE WHEN ? THEN excluded.next_due_at ELSE ash_routines.next_due_at END`,
          args: [owner, definition.id, encode(saved), saved.enabled ? 1 : 0, nextRoutineDue(definition, clock()), scheduleChanged ? 1 : 0] });
      }
    });
  }
  async function setEnabled(id: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new Error('A routine enable state is required.');
    const client = await database();
    await transaction(client, async tx => {
      const row = (await tx.execute({ sql: 'SELECT * FROM ash_routines WHERE owner_id=? AND id=?', args: [owner, id] })).rows[0];
      if (!row) throw new Error('Routine was not found.');
      if (!!row.enabled === enabled) return;
      await tx.execute({ sql: 'UPDATE ash_routines SET enabled=?,next_due_at=? WHERE owner_id=? AND id=?',
        args: [enabled ? 1 : 0, enabled ? nextRoutineDue(definitionFrom(row), clock()) : String(row.next_due_at), owner, id] });
    });
  }
  async function listRuns(options: { routineId?: string; limit?: number } = {}): Promise<RoutineRun[]> {
    const result = await (await database()).execute({ sql: `SELECT * FROM ash_routine_runs WHERE owner_id=? ${options.routineId ? 'AND routine_id=?' : ''}
      ORDER BY started_at DESC,id DESC LIMIT ?`, args: [owner, ...(options.routineId ? [options.routineId] : []), Math.max(1, Math.min(500, options.limit ?? 100))] });
    return result.rows.map(runFrom);
  }
  async function list(): Promise<RoutineStatus[]> {
    const client = await database();
    const rows = (await client.execute({ sql: 'SELECT * FROM ash_routines WHERE owner_id=? ORDER BY id', args: [owner] })).rows;
    const result: RoutineStatus[] = [];
    for (const row of rows) {
      const run = (await client.execute({ sql: 'SELECT * FROM ash_routine_runs WHERE owner_id=? AND routine_id=? AND shadow=0 ORDER BY started_at DESC,id DESC LIMIT 1', args: [owner, String(row.id)] })).rows[0];
      result.push({ definition: definitionFrom(row), nextDueAt: String(row.next_due_at), state: !row.enabled ? 'disabled' : String(row.state) as RoutineStatus['state'],
        lastRun: run ? runFrom(run) : null, checkpoint: parse(row.checkpoint_json), heartbeatAt: nullable(row.heartbeat_at), leaseExpiresAt: nullable(row.lease_expires_at) });
    }
    return result;
  }
  async function listAlerts(): Promise<RoutineAlert[]> {
    return (await (await database()).execute({ sql: 'SELECT * FROM ash_routine_alerts WHERE owner_id=? ORDER BY first_seen_at,routine_id,alert_key', args: [owner] })).rows.map(alertFrom);
  }
  async function claimAlerts(): Promise<RoutineAlert[]> {
    return transaction(await database(), async tx => {
      const stamp = new Date(clock()).toISOString();
      const rows = (await tx.execute({ sql: `UPDATE ash_routine_alerts SET notified_at=? WHERE owner_id=? AND notified_at IS NULL AND resolved_at IS NULL RETURNING *`, args: [stamp, owner] })).rows;
      return rows.map(alertFrom);
    });
  }
  async function saveAlerts(tx: Transaction, id: string, alerts: RoutineAlertInput[], stamp: string) {
    const keys = [...new Set(alerts.map(alert => alert.key))];
    await tx.execute({ sql: `UPDATE ash_routine_alerts SET resolved_at=? WHERE owner_id=? AND routine_id=? AND resolved_at IS NULL
      ${keys.length ? `AND alert_key NOT IN (${keys.map(() => '?').join(',')})` : ''}`, args: [stamp, owner, id, ...keys] });
    for (const alert of alerts) await tx.execute({ sql: `INSERT INTO ash_routine_alerts(owner_id,routine_id,alert_key,message,first_seen_at,last_seen_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,routine_id,alert_key) DO UPDATE SET message=excluded.message,last_seen_at=excluded.last_seen_at,resolved_at=NULL`,
      args: [owner, id, alert.key, alert.message, stamp, stamp] });
  }
  async function recover(tx: Transaction, stamp: string) {
    const routines = (await tx.execute({ sql: 'SELECT * FROM ash_routines WHERE owner_id=? AND lease_owner IS NOT NULL AND lease_expires_at<=?', args: [owner, stamp] })).rows;
    for (const row of routines) {
      if (alive(Number(row.lease_pid), String(row.lease_host))) continue;
      const current = row.current_run_id ? (await tx.execute({ sql: 'SELECT * FROM ash_routine_runs WHERE owner_id=? AND id=?', args: [owner, String(row.current_run_id)] })).rows[0] : null;
      if (current) await tx.execute({ sql: "UPDATE ash_routine_runs SET status='uncertain',summary='The routine stopped before its result was confirmed.',finished_at=? WHERE owner_id=? AND id=? AND status='running'", args: [stamp, owner, String(current.id)] });
      await tx.execute({ sql: `UPDATE ash_routines SET state=?,current_run_id=NULL,lease_owner=NULL,lease_token=NULL,lease_pid=NULL,lease_host=NULL,lease_expires_at=NULL
        WHERE owner_id=? AND id=? AND lease_token=?`, args: [current?.shadow ? String(row.state) === 'running' ? 'scheduled' : String(row.state) : 'uncertain', owner, String(row.id), String(row.lease_token)] });
    }
    const delegations = (await tx.execute({ sql: "SELECT * FROM ash_routine_delegations WHERE owner_id=? AND status='running' AND lease_expires_at<=?", args: [owner, stamp] })).rows;
    for (const row of delegations) if (!alive(Number(row.lease_pid), String(row.lease_host)))
      await tx.execute({ sql: "UPDATE ash_routine_delegations SET status='uncertain',summary='The specialist receipt must be inspected before more work starts.',updated_at=? WHERE owner_id=? AND id=? AND status='running' AND lease_owner=?", args: [stamp, owner, String(row.id), String(row.lease_owner)] });
  }
  async function claim(id: string, at: number, shadow: boolean) {
    const client = await database(); const stamp = new Date(at).toISOString();
    return transaction(client, async tx => {
      await recover(tx, stamp);
      const row = (await tx.execute({ sql: 'SELECT * FROM ash_routines WHERE owner_id=? AND id=?', args: [owner, id] })).rows[0];
      if (!row || row.lease_owner || !shadow && (!row.enabled || String(row.next_due_at) > stamp)) return null;
      const definition = definitionFrom(row);
      const dueAt = shadow ? stamp : latestRoutineDue(definition, String(row.next_due_at), at);
      if (!dueAt) return null;
      const runId = randomUUID(); const lease = randomUUID();
      const inserted = await tx.execute({ sql: `INSERT OR IGNORE INTO ash_routine_runs(owner_id,id,routine_id,due_at,shadow,status,started_at,checkpoint_json)
        VALUES(?,?,?,?,?,'running',?,?)`, args: [owner, runId, id, dueAt, shadow ? 1 : 0, stamp, nullable(row.checkpoint_json)] });
      if (!inserted.rowsAffected) return null;
      await tx.execute({ sql: `UPDATE ash_routines SET state='running',current_run_id=?,lease_owner=?,lease_token=?,lease_pid=?,lease_host=?,lease_expires_at=?,heartbeat_at=?,next_due_at=? WHERE owner_id=? AND id=?`,
        args: [runId, instance, lease, pid, host, new Date(at + leaseMs).toISOString(), stamp, shadow ? String(row.next_due_at) : nextRoutineDue(definition, at), owner, id] });
      return { definition, runId, dueAt, now: stamp, checkpoint: parse(row.checkpoint_json), shadow, lease, priorState: String(row.state) };
    });
  }
  async function finish(context: NonNullable<Awaited<ReturnType<typeof claim>>>, outcome: RoutineOutcome, at: number, retainLease = false) {
    const client = await database(); const stamp = new Date(at).toISOString();
    await transaction(client, async tx => {
      const row = (await tx.execute({ sql: 'SELECT * FROM ash_routines WHERE owner_id=? AND id=? AND lease_owner=? AND lease_token=? AND current_run_id=?', args: [owner, context.definition.id, instance, context.lease, context.runId] })).rows[0];
      if (!row) return;
      const checkpoint = outcome.checkpoint !== undefined ? encode(outcome.checkpoint) : nullable(row.checkpoint_json);
      await tx.execute({ sql: "UPDATE ash_routine_runs SET status=?,summary=?,checkpoint_json=?,finished_at=? WHERE owner_id=? AND id=? AND status IN ('running','uncertain')", args: [outcome.status, outcome.summary, checkpoint, retainLease ? null : stamp, owner, context.runId] });
      if (retainLease) {
        // A deadline ends our wait, not the adapter. Retain its exact process
        // claim and keep heartbeating until the original promise settles.
        await tx.execute({ sql: 'UPDATE ash_routines SET state=?,heartbeat_at=? WHERE owner_id=? AND id=? AND lease_owner=? AND lease_token=?', args: [context.shadow ? context.priorState : outcome.status, stamp, owner, context.definition.id, instance, context.lease] });
        return;
      }
      if (!context.shadow) {
        if (outcome.alerts !== undefined) await saveAlerts(tx, context.definition.id, outcome.alerts, stamp);
        if (outcome.delegation) {
          const request = outcome.delegation;
          await tx.execute({ sql: 'INSERT OR IGNORE INTO ash_routine_delegations(owner_id,id,routine_id,run_id,request_key,provider,task,owner_request,created_at,updated_at,next_attempt_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', args: [owner, randomUUID(), context.definition.id, context.runId, request.key, request.provider, request.task, request.ownerRequest, stamp, stamp, stamp] });
        }
      }
      await tx.execute({ sql: 'UPDATE ash_routines SET state=?,checkpoint_json=?,current_run_id=NULL,lease_owner=NULL,lease_token=NULL,lease_pid=NULL,lease_host=NULL,lease_expires_at=NULL,heartbeat_at=? WHERE owner_id=? AND id=? AND lease_owner=? AND lease_token=?', args: [context.shadow ? context.priorState : outcome.status, context.shadow ? nullable(row.checkpoint_json) : checkpoint, stamp, owner, context.definition.id, instance, context.lease] });
    });
  }
  async function execute(context: NonNullable<Awaited<ReturnType<typeof claim>>>, at: number, explicitNow: boolean) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retainUntilSettled = false;
    const currentTime = () => explicitNow ? at : clock();
    const client = await database();
    const heartbeats = new Set<Promise<unknown>>();
    const heartbeat = setInterval(() => {
      const pending = client.execute({ sql: 'UPDATE ash_routines SET heartbeat_at=?,lease_expires_at=? WHERE owner_id=? AND id=? AND lease_owner=? AND lease_token=?', args: [new Date(currentTime()).toISOString(), new Date(currentTime() + leaseMs).toISOString(), owner, context.definition.id, instance, context.lease] }).catch(() => {});
      heartbeats.add(pending); void pending.finally(() => heartbeats.delete(pending));
    }, Math.max(20, Math.floor(leaseMs / 3)));
    heartbeat.unref();
    const stopHeartbeat = async () => { clearInterval(heartbeat); if (timer) clearTimeout(timer); await Promise.allSettled([...heartbeats]); };
    try {
      const adapter = dependencies.adapters?.[context.definition.kind];
      if (!adapter) { await finish(context, { status: 'needs_attention', summary: 'The routine adapter has not been configured.' }, currentTime()); return; }
      const original = Promise.resolve().then(() => adapter({ definition: context.definition, runId: context.runId, dueAt: context.dueAt, now: context.now, checkpoint: context.checkpoint, shadow: context.shadow })).then(validOutcome);
      const result = await Promise.race([
        original.then(outcome => ({ timedOut: false as const, outcome })),
        new Promise<{ timedOut: true }>(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs); }),
      ]);
      if (result.timedOut) {
        retainUntilSettled = true;
        try {
          await finish(context, { status: 'uncertain', summary: 'The routine timed out. Its original adapter is still active and retains exclusive ownership.' }, currentTime(), true);
        } finally {
          // Never accept the late result/checkpoint/alerts/delegation. The
          // adapter may still finish its own authorized work, so nothing else
          // may own this routine until its promise has actually settled.
          const release = async () => {
            try { await finish(context, { status: 'uncertain', summary: 'The original adapter has settled after its deadline. Its late result remains unconfirmed.' }, currentTime()); }
            finally { await stopHeartbeat(); }
          };
          void original.then(release, release).catch(() => {});
        }
        return;
      }
      await finish(context, result.outcome, currentTime());
    } catch (error) {
      // If persistence failed while an adapter is still active, keep its claim
      // rather than treating the monitoring deadline as cancellation.
      if (retainUntilSettled) throw error;
      await finish(context, { status: 'uncertain', summary: 'The routine stopped before its result was confirmed.' }, currentTime());
    } finally { if (!retainUntilSettled) await stopHeartbeat(); }
  }
  async function tick(options: { now?: number; shadow?: boolean; routineId?: string } = {}) {
    const at = options.now ?? clock(); if (!Number.isFinite(at)) throw new Error('A routine needs a valid instant.');
    const client = await database(); const stamp = new Date(at).toISOString();
    await transaction(client, tx => recover(tx, stamp));
    if (options.shadow && !options.routineId) throw new Error('A shadow run requires one exact routine.');
    const rows = (await client.execute({ sql: `SELECT id FROM ash_routines WHERE owner_id=? ${options.routineId ? 'AND id=?' : ''}
      ${options.shadow ? '' : 'AND enabled=1 AND next_due_at<=?'} ORDER BY next_due_at,id LIMIT 2`,
      args: [owner, ...(options.routineId ? [options.routineId] : []), ...(options.shadow ? [] : [stamp])] })).rows;
    for (const row of rows) { const held = await claim(String(row.id), at, options.shadow ?? false); if (held) await execute(held, at, options.now !== undefined); }
  }
  async function listDelegations(): Promise<RoutineDelegation[]> {
    return (await (await database()).execute({ sql: 'SELECT * FROM ash_routine_delegations WHERE owner_id=? ORDER BY created_at,routine_id,id', args: [owner] })).rows.map(delegationFrom);
  }
  async function claimNextDelegation(options: { now?: number } = {}): Promise<RoutineDelegation | null> {
    const at = options.now ?? clock(); const stamp = new Date(at).toISOString();
    return transaction(await database(), async tx => {
      await recover(tx, stamp);
      if ((await tx.execute({ sql: "SELECT id FROM ash_routine_delegations WHERE owner_id=? AND status IN ('running','uncertain') LIMIT 1", args: [owner] })).rows.length) return null;
      const row = (await tx.execute({ sql: `SELECT d.* FROM ash_routine_delegations d JOIN ash_routines r ON r.owner_id=d.owner_id AND r.id=d.routine_id
        WHERE d.owner_id=? AND r.enabled=1 AND d.status IN ('queued','waiting_for_pc') AND d.next_attempt_at<=? ORDER BY d.created_at,d.routine_id,d.id LIMIT 1`, args: [owner, stamp] })).rows[0];
      if (!row) return null;
      await tx.execute({ sql: "UPDATE ash_routine_delegations SET status='running',updated_at=?,lease_owner=?,lease_pid=?,lease_host=?,lease_expires_at=? WHERE owner_id=? AND id=?", args: [stamp, instance, pid, host, new Date(at + leaseMs).toISOString(), owner, String(row.id)] });
      return delegationFrom({ ...row, status: 'running', updated_at: stamp });
    });
  }
  async function finishDelegation(id: string, input: RoutineOutcome) {
    const outcome = validOutcome(input); const stamp = new Date(clock()).toISOString();
    const result = await (await database()).execute({ sql: `UPDATE ash_routine_delegations SET status=?,summary=?,checkpoint_json=?,updated_at=?,next_attempt_at=?,
      lease_owner=NULL,lease_pid=NULL,lease_host=NULL,lease_expires_at=NULL WHERE owner_id=? AND id=? AND status='running' AND lease_owner=?`,
      args: [outcome.status, outcome.summary, outcome.checkpoint === undefined ? null : encode(outcome.checkpoint), stamp,
        outcome.status === 'waiting_for_pc' ? new Date(clock() + 30_000).toISOString() : null, owner, id, instance] });
    if (!result.rowsAffected) throw new Error('The specialist claim is no longer owned by this process. Inspect its original receipt.');
  }
  async function reconcileDelegation(id: string, outcome: { status: 'succeeded' | 'needs_attention'; summary: string; receiptId: string }) {
    if (outcome.receiptId !== id || !['succeeded', 'needs_attention'].includes(outcome.status) || !boundedText(outcome.summary, 4000)) throw new Error('An exact verified specialist receipt is required.');
    const result = await (await database()).execute({ sql: `UPDATE ash_routine_delegations SET status=?,summary=?,updated_at=?,lease_owner=NULL,lease_pid=NULL,lease_host=NULL,lease_expires_at=NULL
      WHERE owner_id=? AND id=? AND status='uncertain'`, args: [outcome.status, outcome.summary, new Date(clock()).toISOString(), owner, id] });
    if (!result.rowsAffected) throw new Error('That specialist request does not await reconciliation.');
  }
  async function status() {
    const routines = (await list()).map(({ checkpoint: _checkpoint, lastRun, ...routine }) => ({ ...routine,
      lastRun: lastRun ? (({ checkpoint: _saved, ...run }) => run)(lastRun) : null }));
    const client = await database();
    const counts = (await client.execute({ sql: 'SELECT status,COUNT(*) AS count FROM ash_routine_delegations WHERE owner_id=? GROUP BY status', args: [owner] })).rows;
    return { routines, alerts: await listAlerts(), delegations: Object.fromEntries(counts.map(row => [String(row.status), Number(row.count)])) };
  }
  return { register, list, tick, setEnabled, listRuns, listAlerts, claimAlerts, listDelegations, claimNextDelegation, finishDelegation, reconcileDelegation, status };
}
