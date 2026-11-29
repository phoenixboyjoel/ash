import type { Client } from '@libsql/client';
import type { AshTurnResult } from './ash-codex';
import type { Worker } from './ash-router';

const initialized = new WeakMap<Client, Promise<unknown>>();
export async function recordWorkerRun(client: Client, owner: string, id: string, worker: Worker, project: string | null,
  run: () => Promise<AshTurnResult>): Promise<AshTurnResult> {
  if (!initialized.has(client)) {
    const ready = client.execute(`CREATE TABLE IF NOT EXISTS ash_worker_outcome (
      owner_id TEXT NOT NULL, id TEXT NOT NULL, worker TEXT NOT NULL CHECK(worker IN ('codex','claude')),
      model TEXT, effort TEXT, project_id TEXT, task_type TEXT CHECK(task_type IN ('game-logic','engine-scripting','bug-fix','refactor','tooling','writing','research','planning')),
      started_at TEXT NOT NULL, finished_at TEXT, state TEXT NOT NULL CHECK(state IN ('completed','interrupted','uncertain')),
      tests_passed INTEGER CHECK(tests_passed IN (0,1)), verdict TEXT CHECK(verdict IN ('accepted','edited','rejected')),
      rating INTEGER CHECK(rating BETWEEN 1 AND 3), note TEXT, PRIMARY KEY(owner_id,id))`);
    initialized.set(client, ready);
    ready.catch(() => initialized.delete(client));
  }
  await initialized.get(client);
  const claim = await client.execute({ sql: `INSERT INTO ash_worker_outcome(owner_id,id,worker,project_id,started_at,state)
    VALUES (?,?,?,?,?,'uncertain') ON CONFLICT(owner_id,id) DO NOTHING`, args: [owner, id, worker, project, new Date().toISOString()] });
  if (!claim.rowsAffected) throw new Error('The original worker run already exists. Inspect its receipt before retrying.');
  let result: AshTurnResult | undefined;
  try { result = await run(); return result; }
  finally {
    await client.execute({ sql: 'UPDATE ash_worker_outcome SET state=?,finished_at=?,model=?,effort=?,tests_passed=? WHERE owner_id=? AND id=?',
      args: [result?.status ?? 'uncertain', new Date().toISOString(), result?.model ?? null, result?.effort ?? null, result?.evidence?.testsPassed == null ? null : Number(result.evidence.testsPassed), owner, id] });
  }
}
