import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import twilio from 'twilio';
import { db, execute, getSettings, itemSchema, listItems, OWNER_ID, StoreError } from './store';
import { buildBriefing, digestIsDue, localDate, validDate } from './briefing';
import type { OrganizerItem } from './types';
import { readGoogleEvents } from './google';

export function smsConfigured(): boolean {
  try {
    const app = new URL(process.env.APP_URL || '');
    return /^AC[a-f0-9]{32}$/i.test(process.env.TWILIO_ACCOUNT_SID || '') && !!process.env.TWILIO_AUTH_TOKEN
      && /^\+[1-9]\d{7,14}$/.test(process.env.TWILIO_PHONE_NUMBER || '') && app.protocol === 'https:' && !app.username && !app.password && app.origin.length < 200;
  } catch { return false; }
}

function configuration() {
  if (!smsConfigured()) throw new StoreError('SMS is not configured. Add Twilio credentials, its number, and APP_URL before enabling delivery.', 503);
  const app = new URL(process.env.APP_URL!);
  if (app.protocol !== 'https:') throw new StoreError('Twilio webhooks require a public HTTPS APP_URL.', 503);
  return { account: process.env.TWILIO_ACCOUNT_SID!, token: process.env.TWILIO_AUTH_TOKEN!, number: process.env.TWILIO_PHONE_NUMBER!, app };
}

export async function ensureMessagingTables() {
  const client = await db();
  await client.batch([
    `CREATE TABLE IF NOT EXISTS sms_inbound (
      provider_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, raw_text TEXT NOT NULL,
      response_text TEXT NOT NULL, item_id TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sms_deliveries (
      delivery_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, local_day TEXT NOT NULL,
      recipient TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
      provider_id TEXT UNIQUE, error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  ], 'write');
}

function pairingHash(code: string) { return createHash('sha256').update(code.toUpperCase()).digest('hex'); }
function testKeyPrefix(phone: string) {
  const config = configuration();
  return `test:${OWNER_ID}:${pairingHash(`${config.account}:${config.number}:${phone}`).slice(0,16)}:`;
}
async function phoneLink(phone: string) {
  const config = configuration();
  return (await execute('SELECT * FROM sms_phone_link WHERE owner_id=? AND phone=? AND app_number=? AND account_sid=?',
    [OWNER_ID,phone,config.number,config.account])).rows[0];
}
export async function smsPhoneVerified(phone: string): Promise<boolean> {
  return smsConfigured() && !!(await phoneLink(phone))?.verified_at;
}
export async function getSMSConnection() {
  const settings = await getSettings();
  const configured = smsConfigured();
  const link = configured ? await phoneLink(settings.phone) : undefined;
  await ensureMessagingTables();
  const delivery = configured && link?.verified_at ? (await execute('SELECT status,error_code,updated_at FROM sms_deliveries WHERE owner_id=? AND recipient=? AND delivery_key LIKE ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1',[OWNER_ID,settings.phone,`${testKeyPrefix(settings.phone)}%`,String(link.verified_at)])).rows[0] : undefined;
  return {
    configured, assistantNumber: configured ? configuration().number : null,
    phone: settings.phone, consent: settings.smsConsent, phoneVerified: !!link?.verified_at,
    verifiedAt: link?.verified_at ? String(link.verified_at) : null,
    lastReceivedAt: link?.last_received_at ? String(link.last_received_at) : null,
    pairingExpiresAt: link?.code_hash && link.expires_at ? String(link.expires_at) : null,
    testDelivery: delivery ? {status:String(delivery.status),errorCode:delivery.error_code ? String(delivery.error_code) : null,updatedAt:String(delivery.updated_at)} : null,
    schedulerEnabled: process.env.SCHEDULER_ENABLED === 'true' && !!process.env.CRON_SECRET,
    digestEnabled: settings.digestEnabled, digestTime: settings.digestTime, timezone: settings.timezone,
  };
}
export async function startSMSPairing(now = new Date()) {
  const config = configuration();
  const tx = await (await db()).transaction('write');
  try {
    const row = (await tx.execute({sql:'SELECT payload FROM settings WHERE owner_id=?',args:[OWNER_ID]})).rows[0];
    const settings = row ? JSON.parse(String(row.payload)) : null;
    if (!settings?.phone || !settings.smsConsent) throw new StoreError('Save your mobile number and texting consent first.');
    const old = (await tx.execute({sql:'SELECT updated_at FROM sms_phone_link WHERE owner_id=?',args:[OWNER_ID]})).rows[0];
    if (old && now.getTime()-Date.parse(String(old.updated_at))<60000) throw new StoreError('Wait one minute before requesting another connection code.',429);
    const code = randomBytes(4).toString('hex').toUpperCase();
    const expiresAt = new Date(now.getTime()+15*60000).toISOString();
    await tx.execute({sql:`INSERT INTO sms_phone_link(owner_id,phone,app_number,account_sid,code_hash,expires_at,updated_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET phone=excluded.phone,app_number=excluded.app_number,
      account_sid=excluded.account_sid,code_hash=excluded.code_hash,expires_at=excluded.expires_at,verified_at=NULL,
      last_received_at=NULL,attempts=0,updated_at=excluded.updated_at`,args:[OWNER_ID,settings.phone,config.number,config.account,pairingHash(code),expiresAt,now.toISOString()]});
    await tx.commit();
    return {code,expiresAt,assistantNumber:config.number,phone:settings.phone};
  } catch(error) { await tx.rollback(); throw error; } finally { tx.close(); }
}

export async function readTwilioRequest(request: Request): Promise<Record<string, string>> {
  const config = configuration();
  if (!request.headers.get('content-type')?.includes('application/x-www-form-urlencoded')) throw new StoreError('Expected form data.', 415);
  if (Number(request.headers.get('content-length')) > 50000) throw new StoreError('Request is too large.', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new StoreError('Missing request body.', 400);
  const chunks: Uint8Array[] = []; let size = 0;
  while (true) {
    const part = await reader.read(); if (part.done) break;
    size += part.value.byteLength;
    if (size > 50000) { await reader.cancel(); throw new StoreError('Request is too large.', 413); }
    chunks.push(part.value);
  }
  const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const params: Record<string, string> = {};
  for (const [key, value] of body) {
    if (key in params) throw new StoreError('Duplicate form fields are not accepted.', 400);
    params[key] = value;
  }
  const path = new URL(request.url);
  const expectedURL = new URL(path.pathname + path.search, config.app.origin).href;
  if (!twilio.validateRequest(config.token, request.headers.get('x-twilio-signature') || '', expectedURL, params)) throw new StoreError('Invalid Twilio signature.', 403);
  if (params.AccountSid !== config.account) throw new StoreError('Unexpected Twilio account.', 403);
  return params;
}

export function twiml(message?: string): Response {
  const response = new twilio.twiml.MessagingResponse();
  if (message) response.message(message);
  return new Response(response.toString(), { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export type SMSCommand = { type: 'capture' } | { type: 'stop' } | { type: 'help' } | { type: 'invalid'; reason: string }
  | { type: 'connect'; code: string } | { type: 'done'; prefix: string } | { type: 'defer'; prefix: string; date: string };

export function parseSMSCommand(text: string): SMSCommand {
  const body = text.trim();
  if (/^(?:stop|stopall|unsubscribe|cancel|end|quit|revoke|optout)$/i.test(body)) return { type: 'stop' };
  if (/^(?:help|start)$/i.test(body)) return { type: 'help' };
  const connect = /^connect\s+([a-f0-9]{8})$/i.exec(body);
  if (connect) return { type:'connect',code:connect[1].toUpperCase() };
  if (/^connect\b/i.test(body)) return {type:'invalid',reason:'Use CONNECT followed by the current code shown in Daybook Preferences.'};
  const done = /^done\s+([a-f0-9-]{4,36})$/i.exec(body);
  if (done) return { type: 'done', prefix: done[1].toLowerCase() };
  const defer = /^defer\s+([a-f0-9-]{4,36})\s+(\d{4}-\d{2}-\d{2})$/i.exec(body);
  if (defer && validDate(defer[2])) return { type: 'defer', prefix: defer[1].toLowerCase(), date: defer[2] };
  if (/^(done|defer)\b/i.test(body)) return { type: 'invalid', reason: 'Use done ID or defer ID YYYY-MM-DD, using the ID from your briefing. Nothing was changed.' };
  return { type: 'capture' };
}

/** One transaction makes the raw message, command effect and deduplication durable together. */
export async function ingestSMS(params: Record<string, string>, now = new Date()): Promise<{ duplicate: boolean; reply: string; itemId?: string }> {
  const config = configuration();
  let settings = await getSettings();
  if (!settings.phone || params.From !== settings.phone || params.To !== config.number) throw new StoreError('This number only accepts its owner’s messages.', 403);
  if (!/^SM[a-f0-9]{32}$/i.test(params.MessageSid || '')) throw new StoreError('Missing or invalid message identifier.', 400);
  const text = params.Body || '';
  if (text.length > 20000) throw new StoreError('Message is too long.', 413);
  await ensureMessagingTables();
  const transaction = await (await db()).transaction('write');
  try {
    const existing = await transaction.execute({ sql: 'SELECT provider_id FROM sms_inbound WHERE provider_id = ?', args: [params.MessageSid] });
    if (existing.rows.length) { await transaction.commit(); return { duplicate: true, reply: '' }; }
    const latestSettings = (await transaction.execute({sql:'SELECT payload FROM settings WHERE owner_id=?',args:[OWNER_ID]})).rows[0];
    if (latestSettings) settings = JSON.parse(String(latestSettings.payload));
    if (params.From !== settings.phone) throw new StoreError('This number only accepts its owner’s messages.',403);
    const command = params.OptOutType === 'STOP' ? {type:'stop' as const}
      : ['START','HELP'].includes(params.OptOutType) ? {type:'help' as const} : parseSMSCommand(text);
    const link = (await transaction.execute({sql:'SELECT * FROM sms_phone_link WHERE owner_id=? AND phone=? AND app_number=? AND account_sid=?',args:[OWNER_ID,settings.phone,config.number,config.account]})).rows[0];
    let reply = ''; let itemId: string | undefined;
    if (command.type === 'stop') {
      const latest = await transaction.execute({ sql: 'SELECT payload FROM settings WHERE owner_id = ?', args: [OWNER_ID] });
      const stopped = { ...(latest.rows[0] ? JSON.parse(String(latest.rows[0].payload)) : settings), smsConsent: false, digestEnabled: false };
      await transaction.execute({ sql: 'INSERT INTO settings(owner_id, payload) VALUES(?, ?) ON CONFLICT(owner_id) DO UPDATE SET payload = excluded.payload', args: [OWNER_ID, JSON.stringify(stopped)] });
      // Twilio handles the standard STOP confirmation. Do not send another response.
    } else if (command.type === 'connect') {
      if (!settings.smsConsent) reply = '';
      else if (!link?.code_hash || !link.expires_at || String(link.expires_at)<=now.toISOString() || Number(link.attempts)>=5) reply = 'That connection code is expired or unavailable. Open Daybook Preferences for a new one.';
      else if (!timingSafeEqual(Buffer.from(String(link.code_hash)),Buffer.from(pairingHash(command.code)))) {
        await transaction.execute({sql:'UPDATE sms_phone_link SET attempts=attempts+1 WHERE owner_id=?',args:[OWNER_ID]});
        reply = 'That connection code did not match. Check the code in Daybook Preferences.';
      } else {
        await transaction.execute({sql:'UPDATE sms_phone_link SET verified_at=?,last_received_at=?,code_hash=NULL,expires_at=NULL WHERE owner_id=?',args:[now.toISOString(),now.toISOString(),OWNER_ID]});
        reply = 'Daybook: your phone is connected. Text a note to save it. Reply STOP to opt out.';
      }
    } else if (!link?.verified_at) {
      reply = 'Daybook: connect your phone in Preferences before texting notes or commands.';
    } else if (command.type === 'help') {
      reply = `Daybook: text a note, done ID, or defer ID YYYY-MM-DD. For help and texting controls, open ${config.app.origin}/texting. STOP opts out.`;
    } else if (command.type === 'invalid') reply = command.reason;
    else if (command.type === 'done' || command.type === 'defer') {
      const result = await transaction.execute({ sql: 'SELECT payload FROM items WHERE owner_id = ?', args: [OWNER_ID] });
      const matches = result.rows.map(row => JSON.parse(String(row.payload)) as OrganizerItem).filter(item => item.id.startsWith(command.prefix));
      if (matches.length !== 1) reply = matches.length ? 'That ID matches multiple items. Reply with more characters of the ID. Nothing was changed.' : 'I could not find that ID. Check your organizer and reply with its ID. Nothing was changed.';
      else {
        const item = matches[0];
        if (item.status === 'archived' || (command.type === 'defer' && item.status === 'done')) reply = 'That item is completed or archived. Open it in the organizer before changing its reminder.';
        else if (command.type === 'defer' && command.date < localDate(now, settings.timezone)) reply = 'Choose today or a future date for deferral. Nothing was changed.';
        else {
          const updated = { ...item, ...(command.type === 'done' ? { status: 'done' as const } : { deferUntil: command.date }), updatedAt: new Date(Math.max(now.getTime(),Date.parse(item.updatedAt)+1)).toISOString() };
          await transaction.execute({ sql: 'UPDATE items SET payload = ?, updated_at = ? WHERE id = ? AND owner_id = ?', args: [JSON.stringify(updated), updated.updatedAt, item.id, OWNER_ID] });
          itemId = item.id;
          reply = command.type === 'done' ? `Done: ${item.title} [${item.id.slice(0, 8)}]` : `Reminder deferred to ${command.date}: ${item.title}. Deadline${item.dueDate ? ` ${item.dueDate}` : ''} and appointment unchanged.`;
        }
      }
    } else if (!text.trim()) reply = 'Please send a text note. Attachments are not imported yet.';
    else {
      const parsed = itemSchema.parse({ kind: 'note', title: text.trim().split(/\r?\n/)[0].slice(0, 180), rawText: text, body: text, timezone: settings.timezone, source: 'sms' });
      const item: OrganizerItem = { ...parsed, id: randomUUID(), createdAt: now.toISOString(), updatedAt: now.toISOString() };
      await transaction.execute({ sql: 'INSERT INTO items(id, owner_id, payload, created_at, updated_at) VALUES(?, ?, ?, ?, ?)', args: [item.id, OWNER_ID, JSON.stringify(item), item.createdAt, item.updatedAt] });
      itemId = item.id;
      reply = `Saved to your inbox [${item.id.slice(0, 8)}]. Review dates and details in your organizer.`;
    }
    if (link?.verified_at) await transaction.execute({sql:'UPDATE sms_phone_link SET last_received_at=? WHERE owner_id=?',args:[now.toISOString(),OWNER_ID]});
    if (['STOP','START','HELP'].includes(params.OptOutType)) reply = ''; // The service sends its own confirmation.
    await transaction.execute({ sql: 'INSERT INTO sms_inbound(provider_id, owner_id, raw_text, response_text, item_id, created_at) VALUES(?, ?, ?, ?, ?, ?)', args: [params.MessageSid, OWNER_ID, /^connect\b/i.test(text.trim())?'[phone connection attempt]':text, reply, itemId || null, now.toISOString()] });
    await transaction.commit();
    // Without recurring consent, incoming notes are still saved; delivery stays disabled.
    return { duplicate: false, reply: settings.smsConsent ? reply : '', ...(itemId ? { itemId } : {}) };
  } catch (error) { await transaction.rollback(); throw error; }
  finally { transaction.close(); }
}

export function requireCron(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 24) throw new StoreError('A CRON_SECRET of at least 24 characters is required.', 503);
  const actual = Buffer.from(request.headers.get('authorization') || '');
  const expected = Buffer.from(`Bearer ${secret}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new StoreError('Unauthorized scheduler request.', 401);
}

export type SMSDelivery = (args: { to: string; from: string; body: string; statusCallback: string }) => Promise<{ sid: string; status: string }>;

export async function runDailyDigest(now = new Date(), transport?: SMSDelivery) {
  const config = configuration();
  const settings = await getSettings();
  if (!digestIsDue(settings, now)) return { state: 'not-due' as const };
  if (!await smsPhoneVerified(settings.phone)) return {state:'phone-not-connected' as const};
  const calendar = await readGoogleEvents();
  const briefing = buildBriefing(await listItems(), settings, now, calendar.events, calendar.staleAccounts.length > 0);
  const key = `${OWNER_ID}:${briefing.localDay}`;
  const body = compactSMSText(briefing.text,config.app.origin);
  return sendRecordedSMS(key,briefing.localDay,body,settings.phone,true,now,transport);
}

/** ASCII keeps long daily briefs within three GSM-7 segments, including the footer. */
export function compactSMSText(content: string, origin: string) {
  const ascii = (value:string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[‘’`]/g,"'").replace(/[“”]/g,'"').replace(/[–—·]/g,'-').replace(/[^\x20-\x7e\n]/g,'').replace(/[\^{}\\\[\]~|]/g,'');
  const link = origin.length < 200 && ascii(origin) === origin ? `\n${origin}` : '';
  const footer = `${link}\nReply done ID or defer ID YYYY-MM-DD. STOP to opt out.`;
  const room = 459-footer.length-8;
  const plain = ascii(content);
  return `Daybook\n${plain.length>room?plain.slice(0,Math.max(0,room-4))+' ...':plain}${footer}`;
}

export async function sendSMSTest(now = new Date(), transport?: SMSDelivery) {
  const settings = await getSettings();
  if (!settings.smsConsent || !await smsPhoneVerified(settings.phone)) throw new StoreError('Connect your phone and save texting consent before sending a test.');
  const day = localDate(now,settings.timezone);
  return sendRecordedSMS(`${testKeyPrefix(settings.phone)}${day}`,day,
    'Daybook connection test. Reply with a note to save it in your Inbox. Reply STOP to opt out.',settings.phone,false,now,transport);
}

async function sendRecordedSMS(key: string, day: string, body: string, phone: string, daily: boolean, now: Date, transport?: SMSDelivery) {
  const config = configuration();
  await ensureMessagingTables();
  const claimed = await execute(`INSERT OR IGNORE INTO sms_deliveries(delivery_key, owner_id, local_day, recipient, body, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 'pending', ?, ?)`, [key, OWNER_ID, day, phone, body, now.toISOString(), now.toISOString()]);
  if (!claimed.rowsAffected) return { state: 'already-attempted' as const, localDay: day };
  const statusCallback = new URL('/api/webhooks/twilio/status', config.app.origin);
  statusCallback.searchParams.set('key', key);
  try {
    // Recheck consent immediately before external delivery, after building the briefing.
    const current = await getSettings();
    if (!current.smsConsent || (daily && !current.digestEnabled) || current.phone !== phone || !await smsPhoneVerified(phone)) {
      await execute("UPDATE sms_deliveries SET status = 'cancelled', updated_at = ? WHERE delivery_key = ?", [new Date().toISOString(), key]);
      return { state: 'cancelled' as const, localDay: day };
    }
    const send: SMSDelivery = transport || (async args => {
      const message = await twilio(config.account, config.token, { timeout: 10000, autoRetry: false }).messages.create(args);
      return { sid: message.sid, status: message.status };
    });
    const result = await send({ to: phone, from: config.number, body, statusCallback: statusCallback.href });
    await execute(`UPDATE sms_deliveries SET provider_id = COALESCE(provider_id, ?), status = CASE WHEN status = 'pending' THEN ? ELSE status END, updated_at = ? WHERE delivery_key = ?`, [result.sid, result.status, new Date().toISOString(), key]);
    return { state: 'submitted' as const, providerId: result.sid, localDay: day };
  } catch {
    // A timeout may mean the provider accepted the request. Never automatically retry it.
    await execute("UPDATE sms_deliveries SET status = 'unknown', error_code = 'send-outcome-unconfirmed', updated_at = ? WHERE delivery_key = ? AND status = 'pending'", [new Date().toISOString(), key]);
    return { state: 'unknown' as const, localDay: day, error: 'Delivery could not be confirmed. Inspect the provider log before retrying; automatic retry is disabled.' };
  }
}

export async function recordDeliveryStatus(key: string, params: Record<string, string>) {
  const config = configuration();
  const statuses = ['accepted', 'scheduled', 'queued', 'sending', 'sent', 'delivered', 'undelivered', 'failed'];
  if (!/^SM[a-f0-9]{32}$/i.test(params.MessageSid || '') || !statuses.includes(params.MessageStatus)) throw new StoreError('Invalid delivery status.', 400);
  if (params.From && params.From !== config.number) throw new StoreError('Unexpected sender.', 403);
  await ensureMessagingTables();
  const transaction = await (await db()).transaction('write');
  try {
    const result = await transaction.execute({ sql: 'SELECT provider_id, status, recipient FROM sms_deliveries WHERE delivery_key = ? AND owner_id = ?', args: [key, OWNER_ID] });
    const row = result.rows[0];
    if (!row || (row.provider_id && row.provider_id !== params.MessageSid) || (params.To && row.recipient !== params.To)) throw new StoreError('Delivery not found.', 404);
    const previous = String(row.status);
    if (!['delivered', 'undelivered', 'failed', 'cancelled'].includes(previous) && (['pending', 'unknown'].includes(previous) || statuses.indexOf(params.MessageStatus) >= statuses.indexOf(previous))) {
      await transaction.execute({ sql: 'UPDATE sms_deliveries SET provider_id = ?, status = ?, error_code = ?, updated_at = ? WHERE delivery_key = ?', args: [params.MessageSid, params.MessageStatus, params.ErrorCode || null, new Date().toISOString(), key] });
    }
    await transaction.commit();
  } catch (error) { await transaction.rollback(); throw error; }
  finally { transaction.close(); }
}
