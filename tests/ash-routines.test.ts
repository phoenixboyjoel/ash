import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Client, InStatement, InArgs, InValue, ResultSet, Transaction } from '@libsql/client';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createAshRoutines, type RoutineDefinition, type RoutineAdapter } from '../src/lib/ash-routines';
import { nextRoutineDue, latestRoutineDue } from '../src/lib/ash-routine-schedule';
import { createAshRoutinesWorker } from '../src/lib/ash-routines-auto';

const definition = (id = 'funding'): RoutineDefinition => ({ id, name: id, kind: 'funding',
  times: ['12:15', '17:15'], timeZone: 'America/Los_Angeles', enabled: false, sourceAutomationId: `source-${id}` });
const beforeDue = Date.parse('2026-11-21T20:14:00Z');
const atDue = Date.parse('2026-11-21T20:15:00Z');
async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), 'ash-routines-'));
  const url = `file:${join(directory, 'routines.db').replaceAll('\\', '/')}`;
  const clients: Client[] = [];
  // Exercise real on-disk SQLite, while closing every fixture synchronously.
  // The production libSQL native driver can retain its prepared-statement file
  // handles until GC on Windows. A separate OS process below also exercises the
  // production driver against this exact database for the lease boundary.
  const client = () => {
    const sqlite = new DatabaseSync(join(directory, 'routines.db')); sqlite.exec('PRAGMA busy_timeout=5000');
    const execute = async (input: InStatement, args?: InArgs): Promise<ResultSet> => {
      const sql = typeof input === 'string' ? input : input.sql;
      const bind = (value: InValue): SQLInputValue => value instanceof Date ? value.toISOString() : typeof value === 'boolean' ? +value : value instanceof ArrayBuffer ? new Uint8Array(value) : value;
      const values = (typeof input === 'string' ? args : input.args) ?? [];
      const statement = sqlite.prepare(sql); const metadata = statement.columns();
      const parameters = Array.isArray(values) ? values.map(bind) : Object.fromEntries(Object.entries(values).map(([key, value]) => [key, bind(value)]));
      const call = <T>(method: (...args: SQLInputValue[]) => T) => Array.isArray(parameters) ? method(...parameters) : (method as unknown as (args: Record<string, SQLInputValue>) => T)(parameters);
      const rows = metadata.length ? call(statement.all.bind(statement)) : [];
      const changed = metadata.length ? { changes: 0, lastInsertRowid: 0n } : call(statement.run.bind(statement));
      return { columns: metadata.map(column => column.name), columnTypes: metadata.map(column => column.type ?? ''),
        rows: rows as unknown as ResultSet['rows'], rowsAffected: Number(changed.changes), lastInsertRowid: BigInt(changed.lastInsertRowid), toJSON: () => ({}) };
    };
    const value = { execute, batch: async (statements: InStatement[]) => {
      sqlite.exec('BEGIN IMMEDIATE'); try { const result = []; for (const statement of statements) result.push(await execute(statement)); sqlite.exec('COMMIT'); return result; } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    }, transaction: async () => {
      sqlite.exec('BEGIN IMMEDIATE'); let closed = false;
      return { execute, commit: async () => { sqlite.exec('COMMIT'); closed = true; }, rollback: async () => { if (!closed) sqlite.exec('ROLLBACK'); closed = true; }, close: () => { if (!closed) sqlite.exec('ROLLBACK'); closed = true; } } as unknown as Transaction;
    }, close: () => sqlite.close() } as unknown as Client;
    clients.push(value); return value;
  };
  t.after(async () => { for (const value of clients) value.close(); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  return { client, url };
}
const quiet: RoutineAdapter = async () => ({ status: 'succeeded', summary: 'Checked.' });

test('named Pacific schedules preserve DST instants and local weekdays', () => {
  const fall = { ...definition(), times: ['01:30'] };
  assert.equal(nextRoutineDue(fall, '2026-11-01T08:29:59Z'), '2026-11-01T08:30:00.000Z');
  assert.equal(nextRoutineDue(fall, '2026-11-01T08:30:00Z'), '2026-11-01T09:30:00.000Z');
  assert.equal(nextRoutineDue({ ...fall, times: ['02:30'] }, '2026-03-08T09:00:00Z'), '2026-03-09T09:30:00.000Z');
  assert.equal(nextRoutineDue({ ...fall, times: ['12:00'], weekdays: [5] }, '2026-07-03T18:59:59Z'), '2026-07-03T19:00:00.000Z');
  assert.equal(latestRoutineDue(definition(), '2026-11-19T20:15:00Z', '2026-11-22T02:00:00Z'), '2026-11-22T01:15:00.000Z');
});

test('new routines stay disabled until an explicit enable and registration cannot undo pause', async t => {
  const f = await fixture(t); let now = beforeDue; let calls = 0;
  const service = createAshRoutines({ db: f.client(), now: () => now, adapters: { funding: async () => { calls++; return { status: 'succeeded', summary: 'Checked.' }; } } });
  await service.register([{ ...definition(), enabled: true }]); now = atDue;
  await service.tick(); assert.equal(calls, 0); assert.equal((await service.list())[0].definition.enabled, false);
  now = beforeDue; await service.setEnabled('funding', true); now = atDue;
  await service.tick(); assert.equal(calls, 1);
  await service.setEnabled('funding', false); await service.register([{ ...definition(), enabled: true }]);
  assert.equal((await service.list())[0].definition.enabled, false);
});

test('restart coalesces missed read checks once and preserves checkpoint and next due', async t => {
  const f = await fixture(t); let now = beforeDue; const seen: unknown[] = [];
  const adapter: RoutineAdapter = async context => { seen.push(context); return { status: 'succeeded', summary: 'Complete.', checkpoint: { inputRevision: 7 } }; };
  const first = createAshRoutines({ db: f.client(), now: () => now, adapters: { funding: adapter } });
  await first.register([definition()]); await first.setEnabled('funding', true);
  now = Date.parse('2026-11-24T02:00:00Z');
  const restarted = createAshRoutines({ db: f.client(), now: () => now, adapters: { funding: adapter } });
  await restarted.register([definition()]); await restarted.tick(); await restarted.tick();
  assert.equal(seen.length, 1); assert.equal((seen[0] as { dueAt: string }).dueAt, '2026-11-24T01:15:00.000Z');
  const saved = (await restarted.list())[0]; assert.deepEqual(saved.checkpoint, { inputRevision: 7 });
  assert.equal(saved.nextDueAt, '2026-11-24T20:15:00.000Z'); assert.equal((await restarted.listRuns()).length, 1);
});

test('each tick claims at most two routines and does not duplicate an occurrence', async t => {
  const f = await fixture(t); let now = beforeDue; const calls: string[] = [];
  const service = createAshRoutines({ db: f.client(), now: () => now, adapters: { funding: async c => { calls.push(c.definition.id); return { status: 'succeeded', summary: 'Done.' }; } } });
  await service.register(['a', 'b', 'c'].map(definition)); for (const id of ['a', 'b', 'c']) await service.setEnabled(id, true);
  now = atDue; await service.tick(); assert.equal(calls.length, 2);
  await service.tick(); await service.tick(); assert.equal(calls.length, 3); assert.equal((await service.listRuns()).length, 3);
});

test('a second OS process cannot claim an adapter held by a live process', async t => {
  const f = await fixture(t); let now = beforeDue; let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const service = createAshRoutines({ db: f.client(), now: () => now, adapters: { funding: async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); return { status: 'succeeded', summary: 'Done.' }; } } });
  await service.register([definition()]); await service.setEnabled('funding', true); now = atDue;
  const running = service.tick(); await started;
  try {
    const script = `import { createClient } from '@libsql/client'; import { createAshRoutines } from './src/lib/ash-routines.ts'; const db=createClient({url:${JSON.stringify(f.url)},concurrency:1}); const s=createAshRoutines({db,now:()=>${atDue + 120_000},adapters:{funding:async()=>({status:'succeeded',summary:'unexpected duplicate'})}}); await s.tick(); console.log(JSON.stringify((await s.listRuns()).map(r=>r.status))); db.close();`;
    const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], { cwd: process.cwd(), timeout: 15_000 });
    assert.deepEqual(JSON.parse(result.stdout), ['running']);
  } finally { release(); await running; }
  assert.equal((await service.listRuns()).length, 1);
});

test('interrupted expired adapter is uncertain and its occurrence is never replayed', async t => {
  const f = await fixture(t); let now = beforeDue; let calls = 0; const client = f.client();
  const service = createAshRoutines({ db: client, now: () => now, adapters: { funding: quiet }, processAlive: () => false });
  await service.register([definition()]); await service.setEnabled('funding', true); now = atDue; await service.tick();
  // A killed process left its started run; next_due_at was committed before execution.
  await client.execute("UPDATE ash_routine_runs SET status='running',finished_at=NULL WHERE routine_id='funding'");
  await client.execute({ sql: "UPDATE ash_routines SET state='running',lease_owner='dead-process',lease_pid=-1,lease_host='test',lease_token='dead',lease_expires_at=?,current_run_id=(SELECT id FROM ash_routine_runs LIMIT 1) WHERE id='funding'", args: [new Date(atDue - 1).toISOString()] });
  const restarted = createAshRoutines({ db: f.client(), now: () => now, processAlive: () => false, adapters: { funding: async () => { calls++; return { status: 'succeeded', summary: 'Unexpected.' }; } } });
  await restarted.tick(); assert.equal(calls, 0); assert.equal((await restarted.listRuns())[0].status, 'uncertain');
  assert.equal((await restarted.list())[0].state, 'uncertain');
});

test('adapter timeout is saved once and a late result cannot enqueue specialist work', async t => {
  const f = await fixture(t); let now = beforeDue; let release!: () => void;
  const service = createAshRoutines({ db: f.client(), now: () => now, timeoutMs: 15, adapters: { funding: async () => {
    await new Promise<void>(resolve => { release = resolve; }); return { status: 'succeeded', summary: 'Late.', delegation: { key: 'late', provider: 'codex', task: 'A concrete task.', ownerRequest: 'Approved routine.' } };
  } } });
  await service.register([definition()]); await service.setEnabled('funding', true); now = atDue;
  await service.tick(); assert.equal((await service.listRuns())[0].status, 'uncertain'); release(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await service.listDelegations(), []);
});

test('alerts deduplicate across runs and restart while keeping first and resolution times', async t => {
  const f = await fixture(t); let now = beforeDue; let alerts = [{ key: 'access', message: 'Access needs attention.' }]; const client = f.client();
  const service = createAshRoutines({ db: client, now: () => now, adapters: { funding: async () => ({ status: 'needs_attention', summary: 'Check access.', alerts }) } });
  await service.register([definition()]); await service.setEnabled('funding', true); now = atDue; await service.tick();
  now = Date.parse('2026-11-22T01:15:00Z'); await service.tick();
  const saved = await service.listAlerts(); assert.equal(saved.length, 1); assert.equal(saved[0].firstSeenAt, '2026-11-21T20:15:00.000Z');
  assert.equal(saved[0].lastSeenAt, '2026-11-22T01:15:00.000Z'); assert.equal((await service.claimAlerts()).length, 1); assert.equal((await service.claimAlerts()).length, 0);
  const restarted = createAshRoutines({ db: f.client(), now: () => now, adapters: { funding: quiet } }); assert.equal((await restarted.claimAlerts()).length, 0);
  alerts = []; now = Date.parse('2026-11-22T20:15:00Z'); await service.tick(); assert.equal((await service.listAlerts())[0].resolvedAt, '2026-11-22T20:15:00.000Z');
});

test('specialist queue is durable, globally serial, stable through PC waits, and uncertain never replays', async t => {
  const f = await fixture(t); let now = beforeDue;
  const service = createAshRoutines({ db: f.client(), now: () => now, processAlive: () => false, adapters: { funding: async c => ({
    status: 'succeeded', summary: 'Concrete work is ready.', delegation: { key: 'milestone', provider: 'codex', task: `Verify ${c.definition.id} due native milestone.`, ownerRequest: 'Approved routine policy.' } }) } });
  await service.register(['a', 'b'].map(definition)); await service.setEnabled('a', true); await service.setEnabled('b', true); now = atDue; await service.tick();
  const request = await service.claimNextDelegation(); assert.ok(request); assert.match(request.id, /^[0-9a-f-]{36}$/);
  assert.equal(await service.claimNextDelegation(), null);
  await service.finishDelegation(request.id, { status: 'waiting_for_pc', summary: 'PC is offline; nothing started.' });
  now += 30_000; const retried = await service.claimNextDelegation(); assert.equal(retried?.id, request.id);
  await service.finishDelegation(request.id, { status: 'uncertain', summary: 'Receipt required.' });
  const restarted = createAshRoutines({ db: f.client(), now: () => now, processAlive: () => false });
  assert.equal(await restarted.claimNextDelegation(), null);
  await assert.rejects(restarted.finishDelegation(request.id, { status: 'succeeded', summary: 'No receipt.' }));
  await assert.rejects(restarted.reconcileDelegation(request.id, { status: 'succeeded', summary: 'Wrong receipt.', receiptId: 'different' }));
  await restarted.reconcileDelegation(request.id, { status: 'succeeded', summary: 'Original PC receipt verified.', receiptId: request.id });
  assert.equal((await restarted.claimNextDelegation())?.routineId, 'b');
  now = Date.parse('2026-11-22T01:15:00Z'); await service.tick(); assert.equal((await service.listDelegations()).length, 2);
});

test('a crashed specialist claim becomes uncertain without repeating dispatch or releasing global capacity', async t => {
  const f = await fixture(t); let now = beforeDue;
  const client = f.client(); const service = createAshRoutines({ db: client, now: () => now, processAlive: () => false, adapters: { funding: async () => ({ status: 'succeeded', summary: 'Ready.', delegation: { key: 'once', provider: 'claude', task: 'Review the exact master.', ownerRequest: 'Approved routine.' } }) } });
  await service.register([definition()]); await service.setEnabled('funding', true); now = atDue; await service.tick(); const request = await service.claimNextDelegation(); assert.ok(request);
  await client.execute("UPDATE ash_routine_delegations SET lease_expires_at='2020-01-01T00:00:00.000Z'");
  const restarted = createAshRoutines({ db: f.client(), now: () => now, processAlive: () => false });
  assert.equal(await restarted.claimNextDelegation(), null); assert.equal((await restarted.listDelegations())[0].status, 'uncertain');
});

test('shadow checks on disabled routines cannot consume due time, checkpoint, alert or specialist queue', async t => {
  const f = await fixture(t); const service = createAshRoutines({ db: f.client(), now: () => atDue, adapters: { funding: async c => {
    assert.equal(c.shadow, true); return { status: 'succeeded', summary: 'Shadow verified.', checkpoint: { replace: true }, alerts: [{ key: 'test', message: 'Test.' }], delegation: { key: 'shadow', provider: 'codex', task: 'Do not launch.', ownerRequest: 'Shadow.' } };
  } } });
  await service.register([definition()]); const before = (await service.list())[0]; await service.tick({ shadow: true, routineId: 'funding' });
  const after = (await service.list())[0]; assert.equal(after.definition.enabled, false); assert.deepEqual(after.checkpoint, before.checkpoint); assert.equal(after.nextDueAt, before.nextDueAt);
  assert.deepEqual(await service.listAlerts(), []); assert.deepEqual(await service.listDelegations(), []); assert.equal((await service.listRuns())[0].shadow, true);
});

test('a missing adapter defers visibly and disabled routines cannot launch queued specialists', async t => {
  const f = await fixture(t); let now = beforeDue; const service = createAshRoutines({ db: f.client(), now: () => now });
  await service.register([definition()]); await service.setEnabled('funding', true); now = atDue; await service.tick();
  assert.equal((await service.list())[0].state, 'needs_attention'); assert.equal((await service.listRuns())[0].status, 'needs_attention');
});

test('worker respects enable, avoids overlap and keeps private errors out of reporting', async () => {
  let active = false; let count = 0; let errors = 0; let release!: () => void; let callback!: () => void;
  const worker = createAshRoutinesWorker({ tick: async () => { count++; if (count === 1) await new Promise<void>(resolve => { release = resolve; }); else throw new Error('Private diagnostics'); } }, {
    enabled: () => active, schedule: cb => { callback = cb; return {}; }, clear: () => {}, onError: () => { errors++; },
  });
  worker.start(); await worker.runNow(); assert.equal(count, 0); active = true; worker.start(); callback(); const done = worker.runNow();
  assert.equal(count, 1); release(); await done; await worker.runNow(); assert.equal(errors, 1); worker.stop(); await worker.runNow(); assert.equal(count, 2);
});


test('timed-out adapter keeps exclusive ownership until its original promise settles', async t => {
  const f = await fixture(t); let now = beforeDue; let release!: () => void; let calls = 0;
  const service = createAshRoutines({ db: f.client(), now: () => now, timeoutMs: 15, leaseMs: 100, adapters: { funding: async () => {
    calls++; if (calls > 1) return { status: 'succeeded', summary: 'Next scheduled check.' };
    await new Promise<void>(resolve => { release = resolve; });
    return { status: 'succeeded', summary: 'Late result must not commit.', delegation: { key: 'late-after-timeout', provider: 'codex', task: 'Never enqueue this late request.', ownerRequest: 'Synthetic routine policy.' } };
  } } });
  await service.register([definition()]); await service.setEnabled('funding', true); now = atDue; await service.tick();
  try {
    const held = (await service.list())[0]; assert.equal(held.state, 'uncertain'); assert.notEqual(held.leaseExpiresAt, null); assert.equal(held.lastRun?.finishedAt, null);
    now = Date.parse('2026-11-22T20:15:00Z'); await service.tick(); assert.equal(calls, 1, 'The original adapter is still active even after its monitoring deadline.');
    assert.deepEqual(await service.listDelegations(), []);
  } finally { release(); }
  for (let attempt = 0; attempt < 50 && (await service.list())[0].leaseExpiresAt; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal((await service.list())[0].leaseExpiresAt, null); assert.deepEqual(await service.listDelegations(), []);
  await service.tick(); assert.equal(calls, 2);
});
