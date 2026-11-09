import { createHash, randomUUID } from 'node:crypto';
import type { Row } from '@libsql/client';
import { z } from 'zod';
import { db, OWNER_ID, StoreError } from './store';
import { ASH_ACTIVITY_LIMIT, type AshChatActivity, type AshChatQuestion } from './ash-chat-events';

export type AshTurnStatus = 'running' | 'completed' | 'failed' | 'interrupted';
export interface AshMessage {
  id: string; requestId: string; role: 'user' | 'assistant'; text: string;
  createdAt: string; status: AshTurnStatus; error?: string; activity?: AshChatActivity[];
}
export interface AshTurn {
  requestId: string; projectId: string; userText: string; assistantText: string;
  status: AshTurnStatus; error: string | null; createdAt: string; updatedAt: string;
  contextSnapshot: string; contextGeneratedAt: string; leaseToken: string;
  activity?: AshChatActivity[]; question?: AshChatQuestion | null;
}
export const ASH_LEASE_MS = 5 * 60_000;
export interface AshProjectSource { origin: string; projectId: string }
/** A routing key only, never an organizer project. Home's persisted identity also binds its source. */
export const ASH_HOME_CHAT_KEY = '8db11d09-c752-529a-8654-ceb02c16578e';
export function homeConversationId(origin: string) {
  const normalized = new URL(origin);
  if (normalized.protocol !== 'https:' || normalized.origin !== origin || normalized.username || normalized.password) throw new StoreError('Invalid Daybook source.', 400);
  const hex = createHash('sha256').update(`ash-home-conversation-v1\n${origin}`).digest('hex').slice(0, 32).split('');
  hex[12] = '5'; hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
/** Remote records cannot share a conversation identity with local sample records or another source. */
export function daybookConversationId(origin: string, projectId: string) {
  const normalized = new URL(origin);
  if (normalized.protocol !== 'https:' || normalized.origin !== origin) throw new StoreError('Invalid Daybook source.', 400);
  z.uuid().parse(projectId);
  const hex = createHash('sha256').update(`ash-daybook-project-v1\n${origin}\n${projectId}`).digest('hex').slice(0, 32).split('');
  hex[12] = '5'; hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403); }
function rowTurn(row: Row): AshTurn {
  const parse = (value: unknown) => { try { return typeof value === 'string' ? JSON.parse(value) : null; } catch { return null; } };
  const activity = parse(row.activity_json);
  const question = row.status === 'running' ? parse(row.question_json) : null;
  return { requestId: String(row.request_id), projectId: String(row.project_id), userText: String(row.user_text),
    assistantText: String(row.assistant_text), status: String(row.status) as AshTurnStatus,
    error: row.error_message === null ? null : String(row.error_message), createdAt: String(row.created_at),
    updatedAt: String(row.updated_at), contextSnapshot: String(row.context_snapshot),
    contextGeneratedAt: String(row.context_generated_at), leaseToken: String(row.lease_token),
    ...(Array.isArray(activity) && activity.length ? { activity: activity.slice(-ASH_ACTIVITY_LIMIT) } : {}),
    ...(question ? { question } : {}) };
}
const database = db;
const claims = globalThis as typeof globalThis & { __ashClaimQueue?: Promise<void> };
function contention(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code.startsWith('SQLITE_CONSTRAINT');
}

export async function expireAshTurns(owner: string, now = new Date()) {
  ownerOnly(owner);
  const client = await database();
  await client.execute({ sql: `UPDATE ash_turns SET status='interrupted', updated_at=?,
    error_message=? WHERE owner_id=? AND status='running' AND lease_expires_at <= ?`,
    args: [now.toISOString(), 'The connection ended before this reply was confirmed. It was not sent again.', owner, now.toISOString()] });
}

export function turnMessages(turn: AshTurn): AshMessage[] {
  return [
    { id: `${turn.requestId}:user`, requestId: turn.requestId, role: 'user', text: turn.userText,
      createdAt: turn.createdAt, status: 'completed' },
    { id: `${turn.requestId}:assistant`, requestId: turn.requestId, role: 'assistant', text: turn.assistantText,
      createdAt: turn.updatedAt, status: turn.status, ...(turn.error ? { error: turn.error } : {}),
      ...(turn.activity?.length ? { activity: turn.activity } : {}) },
  ];
}

export async function readAshConversation(projectId: string, owner = OWNER_ID) {
  ownerOnly(owner); z.uuid().parse(projectId);
  await expireAshTurns(owner);
  const client = await database();
  const rows = await client.execute({ sql: `SELECT t.*, p.activity_json, p.question_json FROM ash_turns t
    LEFT JOIN ash_turn_progress p ON p.request_id=t.request_id AND p.owner_id=t.owner_id
    WHERE t.owner_id=? AND t.project_id=? ORDER BY t.created_at DESC, t.rowid DESC LIMIT 101`, args: [owner, projectId] });
  const turns = rows.rows.slice(0, 100).reverse().map(rowTurn);
  return { messages: turns.flatMap(turnMessages), activeRequestId: turns.find(turn => turn.status === 'running')?.requestId ?? null,
    historyTruncated: rows.rows.length > 100, question: turns.find(turn => turn.status === 'running')?.question ?? null };
}

export async function getAshTurn(requestId: string, projectId: string, owner = OWNER_ID): Promise<AshTurn | null> {
  ownerOnly(owner);
  const rows = await (await database()).execute({ sql: `SELECT t.*, p.activity_json, p.question_json FROM ash_turns t
    LEFT JOIN ash_turn_progress p ON p.request_id=t.request_id AND p.owner_id=t.owner_id
    WHERE t.request_id=? AND t.owner_id=? AND t.project_id=?`,
    args: [requestId, owner, projectId] });
  return rows.rows[0] ? rowTurn(rows.rows[0]) : null;
}

/** Persist input and claim the reply before starting inference. Retries never create another turn. */
export async function claimAshTurn(input: { requestId: string; projectId: string; message: string; contextSnapshot: string; contextGeneratedAt: string; projectSource?: AshProjectSource; homeSource?: string }, owner = OWNER_ID) {
  // libSQL's local client cannot safely overlap interactive write transactions on one connection.
  const previous = claims.__ashClaimQueue ?? Promise.resolve();
  let release!: () => void;
  claims.__ashClaimQueue = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await claimTransaction(input, owner); }
  catch (error) {
    if (contention(error)) throw new StoreError('Ash is saving another request. Check the saved chat before trying again.', 409);
    throw error;
  } finally { release(); }
}

async function claimTransaction(input: { requestId: string; projectId: string; message: string; contextSnapshot: string; contextGeneratedAt: string; projectSource?: AshProjectSource; homeSource?: string }, owner: string) {
  ownerOnly(owner); z.uuid().parse(input.requestId); z.uuid().parse(input.projectId);
  if (input.projectSource && daybookConversationId(input.projectSource.origin, input.projectSource.projectId) !== input.projectId) throw new StoreError('Invalid Daybook conversation identity.', 400);
  if (input.homeSource && (input.projectSource || homeConversationId(input.homeSource) !== input.projectId)) throw new StoreError('Invalid Home conversation identity.', 400);
  const client = await database();
  const tx = await client.transaction('write');
  const now = new Date().toISOString();
  try {
    await tx.execute({ sql: `UPDATE ash_turns SET status='interrupted',error_message=?,updated_at=?
      WHERE owner_id=? AND status='running' AND lease_expires_at <= ?`,
      args: ['The connection ended before this reply was confirmed. It was not sent again.', now, owner, now] });
    const existing = await tx.execute({ sql: 'SELECT * FROM ash_turns WHERE request_id=?', args: [input.requestId] });
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (row.owner_id !== owner || row.project_id !== input.projectId || row.user_text !== input.message) {
        throw new StoreError('That message identifier has already been used.', 409);
      }
      await tx.commit();
      return { created: false as const, turn: rowTurn(row), threadId: undefined };
    }
    const busy = await tx.execute({ sql: "SELECT request_id FROM ash_turns WHERE owner_id=? AND status='running'", args: [owner] });
    if (busy.rows.length) throw new StoreError('Ash is already replying. Let that reply finish, or stop it in its project.', 409);
    // Recheck project identity inside the claim transaction.
    const project = input.homeSource
      ? await tx.execute({ sql: 'SELECT owner_id FROM daybook_source_state WHERE owner_id=? AND source_origin=? AND snapshot_payload IS NOT NULL', args: [owner, input.homeSource] })
      : input.projectSource
      ? await tx.execute({ sql: "SELECT item_id FROM daybook_items WHERE owner_id=? AND source_origin=? AND item_id=? AND json_extract(payload,'$.kind')='project'",
        args: [owner, input.projectSource.origin, input.projectSource.projectId] })
      : await tx.execute({ sql: "SELECT id FROM items WHERE owner_id=? AND id=? AND json_extract(payload,'$.kind')='project'", args: [owner, input.projectId] });
    if (!project.rows.length) throw new StoreError(input.homeSource ? 'Home source is unavailable.' : 'Project not found.', 404);
    await tx.execute({ sql: 'INSERT OR IGNORE INTO ash_conversations(owner_id,project_id,updated_at) VALUES(?,?,?)', args: [owner, input.projectId, now] });
    const conversation = await tx.execute({ sql: 'SELECT thread_id FROM ash_conversations WHERE owner_id=? AND project_id=?', args: [owner, input.projectId] });
    const leaseToken = randomUUID();
    await tx.execute({ sql: `INSERT INTO ash_turns(request_id,owner_id,project_id,user_text,status,context_snapshot,
      context_generated_at,lease_token,lease_expires_at,created_at,updated_at) VALUES(?,?,?,?,'running',?,?,?,?,?,?)`,
      args: [input.requestId, owner, input.projectId, input.message, input.contextSnapshot, input.contextGeneratedAt,
        leaseToken, new Date(Date.now() + ASH_LEASE_MS).toISOString(), now, now] });
    await tx.commit();
    const turn: AshTurn = { requestId: input.requestId, projectId: input.projectId, userText: input.message, assistantText: '',
      status: 'running', error: null, createdAt: now, updatedAt: now, contextSnapshot: input.contextSnapshot,
      contextGeneratedAt: input.contextGeneratedAt, leaseToken };
    return { created: true as const, turn, threadId: conversation.rows[0]?.thread_id ? String(conversation.rows[0].thread_id) : undefined };
  } catch (error) { await tx.rollback().catch(() => {}); throw error; } finally { tx.close(); }
}

export async function saveAshThread(turn: AshTurn, threadId: string, owner = OWNER_ID) {
  ownerOnly(owner);
  if (!threadId || threadId.length > 200) throw new StoreError('Ash returned an invalid conversation identifier.', 502);
  const result = await (await database()).execute({ sql: `UPDATE ash_conversations SET thread_id=?,updated_at=?
    WHERE owner_id=? AND project_id=? AND EXISTS(SELECT 1 FROM ash_turns WHERE request_id=? AND owner_id=?
    AND status='running' AND lease_token=? AND lease_expires_at>?)`,
    args: [threadId, new Date().toISOString(), owner, turn.projectId, turn.requestId, owner, turn.leaseToken, new Date().toISOString()] });
  if (!result.rowsAffected) throw new StoreError('This reply is no longer active. Refresh the conversation.', 409);
}

export async function saveAshProgress(turn: AshTurn, text: string, owner = OWNER_ID) {
  ownerOnly(owner);
  if (text.length > 64_000) throw new StoreError('Ash’s reply exceeded the supported length.', 502);
  const now = new Date().toISOString();
  await (await database()).execute({ sql: `UPDATE ash_turns SET assistant_text=?,updated_at=?
    WHERE request_id=? AND owner_id=? AND lease_token=? AND status='running' AND lease_expires_at>?`,
    args: [text, now, turn.requestId, owner, turn.leaseToken, now] });
}

/** Renew only a live lease held by this process. Expired or replaced work is never resurrected. */
export async function renewAshTurnLease(turn: AshTurn, owner = OWNER_ID, now = new Date()) {
  ownerOnly(owner);
  const result = await (await database()).execute({ sql: `UPDATE ash_turns SET lease_expires_at=?
    WHERE request_id=? AND owner_id=? AND project_id=? AND lease_token=? AND status='running' AND lease_expires_at>?`,
    args: [new Date(now.valueOf() + ASH_LEASE_MS).toISOString(), turn.requestId, owner, turn.projectId, turn.leaseToken, now.toISOString()] });
  if (!result.rowsAffected) throw new StoreError('This work is no longer active. Check the saved conversation before continuing.', 409);
}

/** Store bounded visible activity and the current question, never replies to secret inputs. */
export async function saveAshActivity(turn: AshTurn, activity: AshChatActivity[], question: AshChatQuestion | null, owner = OWNER_ID) {
  ownerOnly(owner);
  const activityJson = JSON.stringify(activity.slice(-ASH_ACTIVITY_LIMIT));
  const questionJson = question ? JSON.stringify(question) : null;
  if (activityJson.length > 350_000 || (questionJson?.length ?? 0) > 32_000) throw new StoreError('Ash returned too much activity to save.', 502);
  const result = await (await database()).execute({ sql: `INSERT INTO ash_turn_progress(request_id,owner_id,activity_json,question_json)
    SELECT request_id,owner_id,?,? FROM ash_turns WHERE request_id=? AND owner_id=? AND project_id=?
    AND lease_token=? AND status='running' AND lease_expires_at>?
    ON CONFLICT(request_id) DO UPDATE SET activity_json=excluded.activity_json,question_json=excluded.question_json
    WHERE ash_turn_progress.owner_id=excluded.owner_id`,
    args: [activityJson, questionJson, turn.requestId, owner, turn.projectId, turn.leaseToken, new Date().toISOString()] });
  if (!result.rowsAffected) throw new StoreError('This work is no longer active. Check the saved conversation before continuing.', 409);
}

export async function finishAshTurn(turn: AshTurn, text: string, status: Exclude<AshTurnStatus, 'running'>, error: string | null, owner = OWNER_ID) {
  ownerOnly(owner);
  if (text.length > 64_000) throw new StoreError('Ash’s reply exceeded the supported length.', 502);
  const now = new Date();
  await expireAshTurns(owner, now);
  await (await database()).execute({ sql: `UPDATE ash_turns SET assistant_text=?,status=?,error_message=?,updated_at=?
    WHERE request_id=? AND owner_id=? AND lease_token=? AND status='running' AND lease_expires_at>?`,
    args: [text, status, error, now.toISOString(), turn.requestId, owner, turn.leaseToken, now.toISOString()] });
  await (await database()).execute({ sql: `UPDATE ash_turn_progress SET question_json=NULL WHERE request_id=? AND owner_id=?
    AND EXISTS(SELECT 1 FROM ash_turns WHERE request_id=? AND owner_id=? AND status<>'running')`,
    args: [turn.requestId, owner, turn.requestId, owner] });
  return getAshTurn(turn.requestId, turn.projectId, owner);
}

export async function exportAshConversations(owner = OWNER_ID) {
  ownerOnly(owner);
  const rows = await (await database()).execute({ sql: `SELECT t.*,p.activity_json FROM ash_turns t
    LEFT JOIN ash_turn_progress p ON p.request_id=t.request_id AND p.owner_id=t.owner_id
    WHERE t.owner_id=? ORDER BY t.created_at,t.rowid`, args: [owner] });
  return rows.rows.map(rowTurn).map(({ leaseToken: _leaseToken, ...turn }) => turn);
}
