import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Client, Row, Transaction } from '@libsql/client';
import { z } from 'zod';
import { AuthError, json } from './auth';
import { STUDIO_GOOGLE_EMAIL, withStudioGmailRead } from './google';
import { db, OWNER_ID, StoreError } from './store';

const ENDPOINT = '/api/desktop/funding-mail';
const SCOPE = 'funding_mail:read' as const;
const LIFETIME_MS = 30 * 86400_000;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PROVIDER_REQUESTS = 8;
const MAX_MINUTE_PROVIDER_REQUESTS = 80;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const idSchema = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/);
const budget = { maxProviderRequests: z.number().int().min(1).max(40).optional() };
const requestSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('profile'), ...budget }).strict(),
  z.object({ operation: z.literal('list'), query: z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/), pageToken: z.string().min(1).max(4096).regex(/^[^\x00-\x20\x7f]+$/).optional(), maxResults: z.number().int().min(1).max(100).default(100), ...budget }).strict(),
  z.object({ operation: z.literal('get'), messageId: idSchema, ...budget }).strict(),
  z.object({ operation: z.literal('renew'), requestId: z.uuid() }).strict(),
]);
export type FundingMailRequest = z.input<typeof requestSchema>;
export interface FundingMailDevice { id: string; label: string; scope: 'funding_mail:read'; createdAt: string; expiresAt: string; revokedAt: string | null }
export interface FundingMailPart {
  partId?: string; mimeType: string; filename?: string; headers: Array<{ name: string; value: string }>;
  body: { size: number; data?: string; attachmentId?: string }; parts?: FundingMailPart[];
}
export interface FundingMailMessage {
  id: string; threadId: string; labelIds: string[]; internalDate: string; sizeEstimate: number;
  historyId?: string; snippet?: string; payload: FundingMailPart;
}
export interface FundingMailProfile { emailAddress: string; messagesTotal?: number; threadsTotal?: number; historyId?: string }
export interface FundingMailList { messages: Array<{ id: string; threadId: string }>; nextPageToken?: string; resultSizeEstimate?: number }
export type FundingMailResponse = { accountEmail: typeof STUDIO_GOOGLE_EMAIL; providerRequests: number } & (
  { operation: 'profile'; profile: FundingMailProfile } |
  { operation: 'list'; query: string; includeSpamTrash: true; list: FundingMailList } |
  { operation: 'get'; message: FundingMailMessage } |
  { operation: 'renew'; renewal: { requestId: string; device: FundingMailDevice; replayed: boolean } }
);

const initialized = new WeakMap<Client, Promise<void>>();
async function tables() {
  const client = await db();
  let ready = initialized.get(client);
  if (!ready) {
    ready = client.batch([
      `CREATE TABLE IF NOT EXISTS ash_funding_mail_devices(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,scope TEXT NOT NULL CHECK(scope='funding_mail:read'),created_at TEXT NOT NULL,expires_at TEXT NOT NULL,revoked_at TEXT)`,
      `CREATE TABLE IF NOT EXISTS ash_funding_mail_renewals(device_id TEXT NOT NULL,request_id TEXT NOT NULL,receipt_payload TEXT NOT NULL,PRIMARY KEY(device_id,request_id))`,
      `CREATE TABLE IF NOT EXISTS ash_funding_mail_rate(device_id TEXT PRIMARY KEY,window_start INTEGER NOT NULL,count INTEGER NOT NULL)`,
    ], 'write').then(() => {}).catch(error => { initialized.delete(client); throw error; });
    initialized.set(client, ready);
  }
  await ready; return client;
}
function safeDevice(row: Row): FundingMailDevice {
  return { id: String(row.id), label: String(row.label), scope: SCOPE, createdAt: String(row.created_at), expiresAt: String(row.expires_at), revokedAt: row.revoked_at === null ? null : String(row.revoked_at) };
}
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new AuthError('Unknown owner.', 403); }

/** Trusted server-side operator only. There is deliberately no HTTP issuance route. */
export async function issueFundingMailDevice(owner: string, label: string, now = Date.now()) {
  ownerOnly(owner);
  const cleanLabel = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/).parse(label);
  const client = await tables();
  const token = `ashfm_${randomBytes(32).toString('base64url')}`;
  const device: FundingMailDevice = { id: randomUUID(), label: cleanLabel, scope: SCOPE, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + LIFETIME_MS).toISOString(), revokedAt: null };
  const inserted = await client.execute({ sql: `INSERT INTO ash_funding_mail_devices(id,owner_id,label,token_hash,scope,created_at,expires_at)
    SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM owners WHERE id=?)
    AND (SELECT COUNT(*) FROM ash_funding_mail_devices WHERE owner_id=? AND revoked_at IS NULL AND expires_at>?)<5`,
    args: [device.id, owner, device.label, hash(token), SCOPE, device.createdAt, device.expiresAt, owner, owner, new Date(now).toISOString()] });
  if (!inserted.rowsAffected) throw new StoreError('Set up the owner and revoke an unused funding mail device before connecting another.', 409);
  return { device, token };
}

interface Grant { id: string; tokenHash: string }
async function active(client: Pick<Client | Transaction, 'execute'>, grant: Grant, now = Date.now()) {
  const row = (await client.execute({ sql: `SELECT d.* FROM ash_funding_mail_devices d JOIN owners o ON o.id=d.owner_id
    WHERE d.id=? AND d.token_hash=? AND d.owner_id=? AND d.scope=? AND d.revoked_at IS NULL AND d.expires_at>?`,
    args: [grant.id, grant.tokenHash, OWNER_ID, SCOPE, new Date(now).toISOString()] })).rows[0];
  if (!row || !Number.isFinite(Date.parse(String(row.expires_at)))) throw new AuthError('Reconnect the private funding mail device.');
  return row;
}
async function authenticate(request: Request) {
  const url = new URL(request.url);
  // Native Node/undici adds Sec-Fetch-Mode: cors to server-to-server fetches.
  // Accept that single header only; Origin and all other Fetch Metadata remain blocked.
  const browserMetadata = [...request.headers.keys()].some(name => name.startsWith('sec-fetch-') &&
    (name !== 'sec-fetch-mode' || request.headers.get(name) !== 'cors'));
  if (request.method !== 'POST' || url.pathname !== ENDPOINT || url.search || request.headers.has('origin') || browserMetadata) {
    throw new AuthError('Funding mail accepts private device requests only.', 403);
  }
  const authorization = request.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!/^ashfm_[A-Za-z0-9_-]{43}$/.test(token)) throw new AuthError('Reconnect the private funding mail device.');
  const client = await tables(); const tokenHash = hash(token);
  const row = (await client.execute({ sql: 'SELECT id FROM ash_funding_mail_devices WHERE token_hash=?', args: [tokenHash] })).rows[0];
  if (!row) throw new AuthError('Reconnect the private funding mail device.');
  const grant = { id: String(row.id), tokenHash }; await active(client, grant); return { client, grant };
}

const renewalRegistry = globalThis as typeof globalThis & { __ashFundingMailRenewal?: Promise<void> };
async function renew(client: Client, grant: Grant, requestId: string) {
  const previous = renewalRegistry.__ashFundingMailRenewal ?? Promise.resolve(); let release!: () => void;
  renewalRegistry.__ashFundingMailRenewal = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    const tx = await client.transaction('write');
    try {
      const row = await active(tx, grant);
      const prior = (await tx.execute({ sql: 'SELECT receipt_payload FROM ash_funding_mail_renewals WHERE device_id=? AND request_id=?', args: [grant.id, requestId] })).rows[0];
      if (prior) {
        const receipt = z.object({ requestId: z.uuid(), device: z.object({ id: z.uuid(), label: z.string(), scope: z.literal(SCOPE), createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(), revokedAt: z.null() }) }).parse(JSON.parse(String(prior.receipt_payload)));
        if (receipt.device.id !== grant.id || receipt.requestId !== requestId) throw new StoreError('The renewal receipt needs verification. Retry the same request later.', 503);
        await active(tx, grant); await tx.rollback(); return { ...receipt, replayed: true };
      }
      const expiresAt = new Date(Math.max(Date.parse(String(row.expires_at)), Date.now() + LIFETIME_MS)).toISOString();
      const updated = await tx.execute({ sql: 'UPDATE ash_funding_mail_devices SET expires_at=? WHERE id=? AND token_hash=? AND revoked_at IS NULL AND expires_at=?', args: [expiresAt, grant.id, grant.tokenHash, String(row.expires_at)] });
      if (updated.rowsAffected !== 1) throw new AuthError('Reconnect the private funding mail device.');
      const receipt = { requestId, device: { ...safeDevice(row), expiresAt } };
      await tx.execute({ sql: 'INSERT INTO ash_funding_mail_renewals(device_id,request_id,receipt_payload) VALUES(?,?,?)', args: [grant.id, requestId, JSON.stringify(receipt)] });
      await active(tx, grant); await tx.commit(); return { ...receipt, replayed: false };
    } catch (error) { await tx.rollback().catch(() => {}); throw error; }
    finally { tx.close(); }
  } finally { release(); }
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new StoreError('Funding mail evidence timed out; coverage is incomplete.', 504));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
async function readBytes(body: ReadableStream<Uint8Array> | null, maximum: number, signal: AbortSignal) {
  if (!body) throw new StoreError('Funding mail returned incomplete evidence.', 502);
  const reader = body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const part = await abortable(reader.read(), signal); if (part.done) break;
      size += part.value.byteLength;
      if (size > maximum) throw new StoreError('Funding mail evidence exceeds the bounded response limit; coverage is incomplete.', 413);
      chunks.push(part.value);
    }
  } catch (error) { void reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
async function requestBody(request: Request) {
  if (!request.headers.get('content-type')?.includes('application/json')) throw new StoreError('Send funding mail JSON.', 400);
  if (Number(request.headers.get('content-length')) > 12000) throw new StoreError('Funding mail request is too large.', 413);
  const body = await readBytes(request.body, 12000, AbortSignal.timeout(5000));
  try { return requestSchema.parse(JSON.parse(body.toString('utf8'))); }
  catch { throw new StoreError('Invalid funding mail request.', 400); }
}
const profileSchema = z.object({ emailAddress: z.email(), messagesTotal: z.number().int().nonnegative().optional(), threadsTotal: z.number().int().nonnegative().optional(), historyId: z.string().max(1024).optional() });
const listSchema = z.object({ messages: z.array(z.object({ id: idSchema, threadId: idSchema })).max(100).default([]), nextPageToken: z.string().min(1).max(4096).optional(), resultSizeEstimate: z.number().int().nonnegative().optional() });
const bodySchema = z.object({ size: z.number().int().min(0).max(MAX_BYTES), data: z.string().max(MAX_BYTES).regex(/^[A-Za-z0-9_-]*={0,2}$/).optional(), attachmentId: idSchema.optional() });
const partSchema: z.ZodType<FundingMailPart> = z.lazy(() => z.object({
  partId: z.string().max(1024).optional(), mimeType: z.string().min(1).max(200), filename: z.string().max(4096).optional(),
  headers: z.array(z.object({ name: z.string().min(1).max(1024), value: z.string().max(262144) })).max(1000).default([]),
  body: bodySchema, parts: z.array(partSchema).max(100).optional(),
}));
const messageSchema = z.object({ id: idSchema, threadId: idSchema, labelIds: z.array(z.string().max(1024)).max(1000).default([]), internalDate: z.string().regex(/^\d{1,20}$/), sizeEstimate: z.number().int().nonnegative(),
  historyId: z.string().max(1024).optional(), snippet: z.string().max(262144).optional(), payload: partSchema });

/** Private bearer-only boundary; every failure carries the consumed provider budget. */
export async function handleFundingMailRequest(request: Request): Promise<Response> {
  let providerRequests = 0; let transportFailure: StoreError | AuthError | undefined;
  try {
    const { client, grant } = await authenticate(request);
    const input = await requestBody(request);
    if (input.operation === 'renew') return json({ operation: 'renew', accountEmail: STUDIO_GOOGLE_EMAIL, providerRequests, renewal: await renew(client, grant, input.requestId) } satisfies FundingMailResponse);
    const maximum = Math.min(MAX_PROVIDER_REQUESTS, input.maxProviderRequests ?? MAX_PROVIDER_REQUESTS);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30000)]); let providerBytes = 0;
    const fetcher: typeof fetch = async (url, init) => {
      try {
        if (providerRequests >= maximum) throw new StoreError('Funding mail provider budget reached; coverage is incomplete.', 429);
        await active(client, grant);
        const window = Math.floor(Date.now() / 60000);
        const used = await client.execute({ sql: `INSERT INTO ash_funding_mail_rate(device_id,window_start,count) VALUES(?,?,1)
          ON CONFLICT(device_id) DO UPDATE SET window_start=excluded.window_start,count=CASE WHEN window_start=excluded.window_start THEN count+1 ELSE 1 END
          WHERE window_start<>excluded.window_start OR count<? RETURNING count`, args: [grant.id, window, MAX_MINUTE_PROVIDER_REQUESTS] });
        if (!used.rows.length) throw new StoreError('Funding mail request rate reached; coverage is incomplete.', 429);
        const target = new URL(String(url));
        if (!((target.origin === 'https://gmail.googleapis.com' && init?.method === 'GET' && target.pathname.startsWith('/gmail/v1/users/me/')) || (target.href === 'https://oauth2.googleapis.com/token' && init?.method === 'POST'))) throw new StoreError('Unsupported funding provider operation.', 403);
        providerRequests++;
        const callSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
        const response = await abortable(fetch(url, { ...init, signal: callSignal, redirect: 'error', cache: 'no-store' }), callSignal);
        const bytes = await readBytes(response.body, MAX_BYTES - providerBytes, callSignal); providerBytes += bytes.byteLength;
        return new Response(bytes, { status: response.status, headers: response.headers });
      } catch (error) {
        transportFailure = error instanceof AuthError || error instanceof StoreError ? error : new StoreError('Funding mail provider could not be reached; coverage is incomplete.', 502);
        throw transportFailure;
      }
    };
    const result = await withStudioGmailRead(OWNER_ID, fetcher, signal, Date.now(), async get => {
      async function providerJSON<T>(path: string, schema: z.ZodType<T>, parameters?: Record<string, string>): Promise<T> {
        const response = await get(path, parameters);
        if (!response.ok) throw new StoreError('Funding mail provider rejected the evidence read; coverage is incomplete.', response.status === 429 ? 429 : 502);
        try { return schema.parse(await response.json()); }
        catch { throw new StoreError('Funding mail provider returned incomplete evidence.', 502); }
      }
      const profile = await providerJSON('profile', profileSchema);
      if (profile.emailAddress !== STUDIO_GOOGLE_EMAIL) throw new AuthError('Funding mail live profile does not match the studio mailbox.', 403);
      if (input.operation === 'profile') return { operation: 'profile' as const, profile };
      if (input.operation === 'list') {
        const list = await providerJSON('messages', listSchema, { q: input.query, maxResults: String(input.maxResults), includeSpamTrash: 'true', ...(input.pageToken ? { pageToken: input.pageToken } : {}) });
        if (list.messages.length > input.maxResults) throw new StoreError('Funding mail returned an invalid result page.', 502);
        return { operation: 'list' as const, query: input.query, includeSpamTrash: true as const, list };
      }
      const message = await providerJSON(`messages/${input.messageId}`, messageSchema, { format: 'full' });
      if (message.id !== input.messageId) throw new StoreError('Funding mail message identity did not match the requested evidence.', 502);
      const messageId = input.messageId;
      let partCount = 0;
      const dsn = message.payload.headers.some(header => header.name.toLowerCase() === 'content-type' && /report-type\s*=\s*"?delivery-status(?:[";\s]|$)/i.test(header.value));
      async function hydrate(part: FundingMailPart, depth: number) {
        if (depth > 20 || ++partCount > 500) throw new StoreError('Funding mail MIME evidence exceeds its structural limit.', 413);
        const mime = part.mimeType.toLowerCase();
        const evidence = (['text/plain', 'text/html'].includes(mime) && !part.filename) || (dsn && ['message/delivery-status', 'message/rfc822', 'text/rfc822-headers'].includes(mime));
        if (evidence && part.body.attachmentId && part.body.data === undefined) {
          const body = await providerJSON(`messages/${messageId}/attachments/${part.body.attachmentId}`, bodySchema);
          if (body.data === undefined) throw new StoreError('Funding mail body evidence is incomplete.', 502);
          part.body = { ...part.body, ...body };
        }
        if (evidence && part.body.size > 0 && part.body.data === undefined && !part.parts?.length) throw new StoreError('Funding mail body evidence is incomplete.', 502);
        for (const child of part.parts || []) await hydrate(child, depth + 1);
      }
      await hydrate(message.payload, 0);
      return { operation: 'get' as const, message };
    });
    await active(client, grant);
    const response = { ...result, accountEmail: STUDIO_GOOGLE_EMAIL, providerRequests } satisfies FundingMailResponse;
    if (Buffer.byteLength(JSON.stringify(response)) > MAX_BYTES) throw new StoreError('Funding mail evidence exceeds the bounded response limit; coverage is incomplete.', 413);
    return json(response);
  } catch (error) {
    const failure = transportFailure || error;
    const status = failure instanceof AuthError || failure instanceof StoreError ? failure.status : 502;
    const message = failure instanceof AuthError || failure instanceof StoreError ? failure.message : 'Funding mail could not complete the private evidence request; coverage is incomplete.';
    return json({ error: message, providerRequests }, status);
  }
}
