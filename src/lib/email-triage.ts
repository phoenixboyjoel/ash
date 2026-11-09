import { z } from 'zod';
import { db, execute, getItem, listItems, OWNER_ID, StoreError } from './store';
import { assessEmail, legacyEmailSource, type EmailPriority, type EmailSenderRule, type EmailSource, type EmailTriageState } from './email-priority';

export async function ensureEmailTables() {
  await (await db()).batch([
    'CREATE TABLE IF NOT EXISTS email_sources (item_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, payload TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS email_choices (item_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, priority TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS email_sender_rules (owner_id TEXT NOT NULL, account TEXT NOT NULL, sender TEXT NOT NULL, priority TEXT NOT NULL, PRIMARY KEY(owner_id,account,sender))',
    'CREATE TABLE IF NOT EXISTS email_control (owner_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0)',
    {sql:'INSERT OR IGNORE INTO email_control(owner_id) VALUES(?)',args:[OWNER_ID]},
  ], 'write');
}
function ownerOnly(owner: string) { if (owner !== OWNER_ID) throw new StoreError('Unknown owner.',403); }
export async function getEmailTriage(owner = OWNER_ID): Promise<EmailTriageState> {
  ownerOnly(owner); await ensureEmailTables();
  // One read transaction keeps revision and corrections from different devices consistent.
  const results = await (await db()).batch([
    {sql:'SELECT revision FROM email_control WHERE owner_id=?',args:[owner]},
    {sql:'SELECT * FROM email_sources WHERE owner_id=?',args:[owner]},
    {sql:'SELECT item_id,priority FROM email_choices WHERE owner_id=?',args:[owner]},
    {sql:'SELECT account,sender,priority FROM email_sender_rules WHERE owner_id=?',args:[owner]},
    {sql:'SELECT payload FROM items WHERE owner_id=?',args:[owner]},
  ], 'read');
  const items = results[4].rows.map(row=>JSON.parse(String(row.payload))) as Awaited<ReturnType<typeof listItems>>;
  const sources = new Map(results[1].rows.map(row=>[String(row.item_id),JSON.parse(String(row.payload)) as EmailSource]));
  const choices = new Map(results[2].rows.map(row=>[String(row.item_id),String(row.priority) as EmailPriority]));
  const rules = results[3].rows.map(row=>({account:String(row.account),sender:String(row.sender),priority:String(row.priority) as EmailPriority}));
  const assessments: EmailTriageState['assessments'] = {};
  for (const item of items.filter(item=>item.source === 'gmail')) {
    const source = sources.get(item.id), identity = source || legacyEmailSource(item);
    assessments[item.id] = assessEmail(item,source,items,rules.find(rule=>rule.account===identity.account&&rule.sender===identity.sender),choices.get(item.id));
  }
  return {revision:Number(results[0].rows[0].revision),assessments,rules,mode:'signals'};
}
const priority = z.enum(['important','review','routine']);
export const emailDecisionSchema = z.discriminatedUnion('action',[
  z.object({action:z.literal('classify'),id:z.uuid(),expectedUpdatedAt:z.iso.datetime(),revision:z.number().int().nonnegative(),priority:priority.nullable(),rememberSender:z.boolean().default(false)}).strict(),
  z.object({action:z.literal('remove-rule'),account:z.email(),sender:z.email(),revision:z.number().int().nonnegative()}).strict(),
]);
export async function decideEmail(input: unknown, owner = OWNER_ID) {
  ownerOnly(owner); const decision=emailDecisionSchema.parse(input); await ensureEmailTables();
  const item=decision.action==='classify'?await getItem(decision.id,owner):null;
  if(decision.action==='classify' && (!item || item.source!=='gmail'))throw new StoreError('Email capture not found.',404);
  if(item && decision.action==='classify' && item.updatedAt!==decision.expectedUpdatedAt)throw new StoreError('This capture changed. Refresh before sorting it again.',409);
  const sourceRow=item?(await execute('SELECT payload FROM email_sources WHERE item_id=? AND owner_id=?',[item.id,owner])).rows[0]:null;
  const identity=item?(sourceRow?JSON.parse(String(sourceRow.payload)) as EmailSource:legacyEmailSource(item)):null;
  if(decision.action==='classify'&&decision.rememberSender&&(!sourceRow||!identity?.sender||!identity.account||!decision.priority))throw new StoreError('Refresh this email before saving a sender preference.');
  const tx=await (await db()).transaction('write');
  try {
    const current=await tx.execute({sql:'UPDATE email_control SET revision=revision+1 WHERE owner_id=? AND revision=? RETURNING revision',args:[owner,decision.revision]});
    if(!current.rows.length)throw new StoreError('Sorting preferences changed elsewhere. Refresh and try again.',409);
    if(decision.action==='remove-rule')await tx.execute({sql:'DELETE FROM email_sender_rules WHERE owner_id=? AND account=? AND sender=?',args:[owner,decision.account,decision.sender]});
    else {
      const existing=await tx.execute({sql:'SELECT updated_at FROM items WHERE id=? AND owner_id=?',args:[decision.id,owner]});
      if(String(existing.rows[0]?.updated_at)!==decision.expectedUpdatedAt)throw new StoreError('This capture changed. Refresh before sorting it again.',409);
      if(decision.priority)await tx.execute({sql:'INSERT INTO email_choices VALUES(?,?,?) ON CONFLICT(item_id) DO UPDATE SET priority=excluded.priority',args:[decision.id,owner,decision.priority]});
      else await tx.execute({sql:'DELETE FROM email_choices WHERE item_id=? AND owner_id=?',args:[decision.id,owner]});
      if(decision.rememberSender)await tx.execute({sql:'INSERT INTO email_sender_rules VALUES(?,?,?,?) ON CONFLICT(owner_id,account,sender) DO UPDATE SET priority=excluded.priority',args:[owner,identity!.account,identity!.sender,decision.priority!]});
    }
    await tx.commit();
  }catch(error){await tx.rollback();throw error;}finally{tx.close();}
  return getEmailTriage(owner);
}
export async function exportEmailSorting(owner = OWNER_ID) {
  ownerOnly(owner); await ensureEmailTables();
  const [choices,sources,rules]=await Promise.all([
    execute('SELECT item_id,priority FROM email_choices WHERE owner_id=?',[owner]),
    execute('SELECT item_id,payload FROM email_sources WHERE owner_id=?',[owner]),
    execute('SELECT account,sender,priority FROM email_sender_rules WHERE owner_id=?',[owner]),
  ]);
  return {choices:choices.rows,sources:sources.rows.map(row=>({itemId:row.item_id,...JSON.parse(String(row.payload))})),senderRules:rules.rows};
}
