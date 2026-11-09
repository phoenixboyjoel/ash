import type { Client } from '@libsql/client';
import { z } from 'zod';
import { db, OWNER_ID, StoreError } from './store';
import { catalogScope } from './ash-catalog-store';
import { getDaybookSource } from './daybook-source';
import { apiError, json, requireOwner } from './auth';
import type { CliActivity, CliEvent, CliStatus } from './ash-cli-activity-types';

const ready = new WeakMap<Client, Promise<unknown>>();
export async function activityDatabase() {
  const client = await db();
  if (!ready.has(client)) {
    const pending = client.execute(`CREATE TABLE IF NOT EXISTS ash_cli_activity (
      owner_id TEXT NOT NULL, id TEXT NOT NULL, source_origin TEXT NOT NULL, command TEXT NOT NULL,
      status TEXT NOT NULL, changed INTEGER NOT NULL DEFAULT 0, input_json TEXT NOT NULL,
      prepared_json TEXT, result_json TEXT, events_json TEXT NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, PRIMARY KEY(owner_id,id))`);
    ready.set(client, pending); pending.catch(() => ready.delete(client));
  }
  await ready.get(client); return client;
}
async function scope(origin: string) {
  catalogScope(origin, OWNER_ID);
  if ((await getDaybookSource()).sourceOrigin !== origin) throw new StoreError('The workspace connection changed.', 409);
}
const event = (phase: string, message: string): CliEvent => ({ at: new Date().toISOString(), phase, message });
export async function claimCliRun(origin: string, id: string, command: string, input: string) {
  await scope(origin); z.uuid().parse(id);
  const now = new Date().toISOString();
  const result = await (await activityDatabase()).execute({ sql: `INSERT OR IGNORE INTO ash_cli_activity
    (owner_id,id,source_origin,command,status,input_json,events_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    args: [OWNER_ID, id, origin, command, 'running', input, JSON.stringify([event('accepted', 'Command accepted from the local CLI.')]), now, now] });
  return result.rowsAffected === 1;
}
export async function readCliRun(origin: string, id: string) {
  await scope(origin); z.uuid().parse(id);
  const row = (await (await activityDatabase()).execute({ sql: 'SELECT * FROM ash_cli_activity WHERE owner_id=? AND source_origin=? AND id=?', args: [OWNER_ID, origin, id] })).rows[0];
  if (!row) throw new StoreError('Command receipt was not found in this workspace.', 404);
  return row;
}
export async function advanceCliRun(origin: string, id: string, phase: string, message: string, options: {
  status?: CliStatus; prepared?: unknown; result?: unknown; changed?: boolean;
} = {}) {
  const row = await readCliRun(origin, id), events: CliEvent[] = JSON.parse(String(row.events_json));
  events.push(event(phase, message));
  await (await activityDatabase()).execute({ sql: `UPDATE ash_cli_activity SET status=?,changed=?,prepared_json=?,result_json=?,events_json=?,updated_at=? WHERE owner_id=? AND source_origin=? AND id=?`,
    args: [options.status ?? String(row.status), options.changed === undefined ? Number(row.changed) : Number(options.changed), options.prepared === undefined ? row.prepared_json : JSON.stringify(options.prepared),
      options.result === undefined ? row.result_json : JSON.stringify(options.result), JSON.stringify(events.slice(-30)), new Date().toISOString(), OWNER_ID, origin, id] });
}
export async function listCliActivity(origin: string, limit = 100) {
  await scope(origin);
  const rows = (await (await activityDatabase()).execute({ sql: `SELECT id,command,status,changed,events_json,created_at,updated_at FROM ash_cli_activity WHERE owner_id=? AND source_origin=? ORDER BY created_at DESC,rowid DESC LIMIT ?`, args: [OWNER_ID, origin, Math.max(1, Math.min(100, limit))] })).rows;
  return { sourceOrigin: origin, checkedAt: new Date().toISOString(), runs: rows.map(row => ({ id: String(row.id), command: String(row.command), status: row.status as CliStatus,
    changed: !!row.changed, createdAt: String(row.created_at), updatedAt: String(row.updated_at), events: JSON.parse(String(row.events_json)) })) as CliActivity[] };
}
export async function cliActivityGET(request: Request) {
  try { await requireOwner(request); const origin = new URL(request.url).searchParams.get('sourceOrigin') ?? ''; return json(await listCliActivity(origin)); }
  catch (error) { return apiError(error); }
}
