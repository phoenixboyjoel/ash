import type { Client } from '@libsql/client';
import { AshRuntimeError, type AshTurnResult } from './ash-codex';
import type { Worker } from './ash-router';
import type { WorkerFeedback } from './ash-scorecard-types';

const initialized = new WeakMap<Client, Promise<unknown>>();
export async function ensureWorkerOutcomes(client: Client) {
  if (!initialized.has(client)) {
    const ready = (async () => {
      const tx = await client.transaction('write');
      try {
        await tx.execute(`CREATE TABLE IF NOT EXISTS ash_worker_outcome (
      owner_id TEXT NOT NULL, id TEXT NOT NULL, worker TEXT NOT NULL CHECK(worker IN ('codex','claude')),
      model TEXT, effort TEXT, project_id TEXT, task_type TEXT CHECK(task_type IN ('game-logic','engine-scripting','bug-fix','refactor','tooling','writing','research','planning')),
      started_at TEXT NOT NULL, finished_at TEXT, state TEXT NOT NULL CHECK(state IN ('completed','interrupted','uncertain')),
      tests_passed INTEGER CHECK(tests_passed IN (0,1)), verdict TEXT CHECK(verdict IN ('accepted','edited','rejected')),
      rating INTEGER CHECK(rating BETWEEN 1 AND 3), note TEXT, PRIMARY KEY(owner_id,id))`);
        const columns = new Set((await tx.execute('PRAGMA table_info(ash_worker_outcome)')).rows.map(row => row.name));
        if (!columns.has('quota_switch_from')) await tx.execute('ALTER TABLE ash_worker_outcome ADD COLUMN quota_switch_from TEXT');
        if (!columns.has('usage_limited')) await tx.execute('ALTER TABLE ash_worker_outcome ADD COLUMN usage_limited INTEGER NOT NULL DEFAULT 0');
        if (!columns.has('task_type_owner')) await tx.execute('ALTER TABLE ash_worker_outcome ADD COLUMN task_type_owner INTEGER NOT NULL DEFAULT 0');
        if (!columns.has('request_id')) await tx.execute('ALTER TABLE ash_worker_outcome ADD COLUMN request_id TEXT');
        if (!columns.has('run_role')) await tx.execute('ALTER TABLE ash_worker_outcome ADD COLUMN run_role TEXT');
        if (!columns.has('routing_choice')) await tx.execute('ALTER TABLE ash_worker_outcome ADD COLUMN routing_choice INTEGER');
        await tx.execute('CREATE INDEX IF NOT EXISTS ash_outcome_request ON ash_worker_outcome(owner_id,request_id)');
        await tx.commit();
      } finally { tx.close(); }
    })();
    initialized.set(client, ready);
    ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client);
}

export async function recordWorkerRun(client: Client, owner: string, id: string, worker: Worker, project: string | null,
  run: () => Promise<AshTurnResult>, context: {quotaSwitchFrom?: string; requestId?: string; role?: WorkerFeedback['role']; routingChoice?: boolean} = {}): Promise<AshTurnResult> {
  await ensureWorkerOutcomes(client);
  const claim = await client.execute({ sql: `INSERT INTO ash_worker_outcome(owner_id,id,worker,project_id,started_at,state,quota_switch_from,request_id,run_role,routing_choice)
    VALUES (?,?,?,?,?,'uncertain',?,?,?,?) ON CONFLICT(owner_id,id) DO NOTHING`, args: [owner, id, worker, project, new Date().toISOString(),
      context.quotaSwitchFrom ?? null, context.requestId ?? id, context.role ?? null, Number(!!context.routingChoice && !context.quotaSwitchFrom)] });
  if (!claim.rowsAffected) throw new Error('The original worker run already exists. Inspect its receipt before retrying.');
  let result: AshTurnResult | undefined;
  let limited = false;
  try { result = await run(); return result; }
  catch (error) { limited = error instanceof AshRuntimeError && error.code === 'usage_limit'; throw error; }
  finally {
    await client.execute({ sql: 'UPDATE ash_worker_outcome SET state=?,finished_at=?,model=?,effort=?,tests_passed=?,usage_limited=? WHERE owner_id=? AND id=?',
      args: [result?.status ?? (limited ? 'interrupted' : 'uncertain'), new Date().toISOString(), result?.model ?? null, result?.effort ?? null, result?.evidence?.testsPassed == null ? null : Number(result.evidence.testsPassed), Number(limited), owner, id] });
  }
}
