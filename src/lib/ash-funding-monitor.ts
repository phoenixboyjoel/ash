import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { join } from 'node:path';
import { normalizeAshFundingBundle } from './ash-funding';
import { fundingMailboxList } from './ash-funding-inbox';
import type { AshFundingRelationship, AshFundingView } from './ash-funding-types';
import { createFundingMailClient, FUNDING_MAIL_ACCOUNT, FundingMailLimitError, type FundingGmailMessage, type FundingGmailPart, type FundingMailClient } from './ash-funding-mail-client';
import { createFundingMonitorStore, fundingDigest, readPrivateFundingFile, type FundingOccurrence, type FundingOriginal, type FundingSent, type FundingMonitorState, type FundingIncoming, type FundingMonitorHealth, type FundingInboxTask } from './ash-funding-monitor-state';
import { StoreError } from './store';
import type { RoutineContext, RoutineOutcome } from './ash-routines';

const DAY = 86_400_000;
const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalizeBody = (value:string) => value.replace(/\u00a0/g,' ').replace(/\s+/gu,' ').trim();
const same = (a:unknown,b:unknown) => JSON.stringify(a)===JSON.stringify(b);
const list = (value:unknown): Record<string,unknown>[] => Array.isArray(value)?value.filter((v):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)):[];
function instant(value:unknown) { return typeof value==='string'&&/T.+(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null; }
function header(part:FundingGmailPart|undefined,name:string) { const matches=part?.headers?.filter(h=>h.name.toLowerCase()===name.toLowerCase())??[];return matches.length===1?matches[0].value:null; }
function allParts(part:FundingGmailPart|undefined):FundingGmailPart[] { return part?[part,...(part.parts??[]).flatMap(allParts)]:[]; }
function decoded(part:FundingGmailPart):string|null {
  const data=part.body?.data;if(typeof data!=='string'||data.length>1_500_000||!/^[A-Za-z0-9_-]*={0,2}$/.test(data))return null;
  const bytes=Buffer.from(data,'base64url');if(bytes.length>1_000_000||part.body?.size!==undefined&&part.body.size!==bytes.length)return null;
  const text=bytes.toString('utf8');return text.includes('\ufffd')?null:text;
}
function textBody(message:FundingGmailMessage):string|null {
  const parts=allParts(message.payload).filter(p=>p.mimeType?.toLowerCase()==='text/plain'&&!p.filename);
  // Snippets and missing/truncated attachment bodies never establish exact content.
  if(!parts.length)return null;
  const bodies=parts.map(decoded);return bodies.some(b=>b===null)?null:bodies.join('\n');
}
function hasCompleteBody(message:FundingGmailMessage) {return allParts(message.payload).some(p=>!p.filename&&['text/plain','text/html'].includes(p.mimeType?.toLowerCase()??'')&&decoded(p)!==null);}
function addresses(value:string|null) {return value===null?[]:fundingMailboxList(value).sort();}
function mailTime(message:FundingGmailMessage) { const ms=Number(message.internalDate);return Number.isSafeInteger(ms)&&ms>0?new Date(ms).toISOString():null; }

/** Conservative binding: exact content/roles and the scheduled minute, never a later convenient send. */
export function evaluateSentEvidence(occurrence:FundingOccurrence,messages:FundingGmailMessage[],coverageComplete:boolean,now:string):{status:'verified'|'unverified'|'ambiguous';sent?:FundingSent} {
  if(!coverageComplete)return {status:'unverified'};
  const original=occurrence.original;
  const unique=new Map<string,FundingGmailMessage>();
  for(const message of messages){const prior=unique.get(message.id);if(prior&&!same(prior,message))return {status:'ambiguous'};unique.set(message.id,message);}
  const exact=[...unique.values()].filter(m=>{
    const at=mailTime(m),body=textBody(m);
    return m.labelIds?.includes('SENT')&&at&&Date.parse(at)<=Date.parse(now)&&Math.abs(Date.parse(at)-Date.parse(original.scheduledAt))<=60_000&&
      same(addresses(header(m.payload,'From')),[original.sender.toLowerCase()])&&same(addresses(header(m.payload,'To')),[...original.recipients].sort())&&
      same(addresses(header(m.payload,'Cc')),[...(original.cc??[])].sort())&&same(addresses(header(m.payload,'Bcc')),[...(original.bcc??[])].sort())&&
      header(m.payload,'Subject')===original.subject&&body!==null&&!!normalizeBody(body)&&normalizeBody(body)===normalizeBody(original.body)&&
      (!occurrence.sent||m.id===occurrence.sent.providerMessageId&&at===occurrence.sent.sentAt);
  });
  if(exact.length>1)return {status:'ambiguous'};
  if(exact.length!==1)return {status:'unverified'};
  const m=exact[0];return {status:'verified',sent:{providerMessageId:m.id,threadId:m.threadId,rfcMessageId:header(m.payload,'Message-ID'),sentAt:mailTime(m)!}};
}

export type FundingNotice = {kind:'permanent'|'temporary'|'unrelated'|'ambiguous'|'ordinary';recipient?:string;providerMessageId?:string;receivedAt?:string};
/** RFC delivery-status parts, never prose like “failed” in an ordinary reply. */
export function classifyDeliveryNotice(message:FundingGmailMessage,occurrence:FundingOccurrence,sent:FundingSent):FundingNotice {
  const parts=allParts(message.payload),dsn=parts.filter(p=>p.mimeType?.toLowerCase()==='message/delivery-status');
  if(!dsn.length)return {kind:message.payload?.mimeType?.toLowerCase()==='multipart/report'?'ambiguous':'ordinary'};
  const body=dsn.map(decoded);if(body.some(b=>b===null))return {kind:'ambiguous'};
  const raw=body.join('\n').replace(/\r\n/g,'\n').replace(/\n[ \t]+/g,' ');
  const values=(name:string,text=raw)=>[...text.matchAll(new RegExp('^'+name+':\\s*(.+)$','gmi'))].map(m=>m[1].trim());
  const recipientBlocks=raw.split(/\n\s*\n/).filter(block=>/^Final-Recipient:/mi.test(block));
  const matching=recipientBlocks.filter(block=>values('Final-Recipient',block).some(v=>/^rfc822\s*;/i.test(v)&&occurrence.original.recipients.concat(occurrence.original.cc??[],occurrence.original.bcc??[]).includes(v.replace(/^rfc822\s*;\s*/i,'').toLowerCase())));
  if(!matching.length)return {kind:'unrelated'};
  const originals=values('Original-Message-ID');
  for(const part of parts.filter(p=>['message/rfc822','text/rfc822-headers'].includes(p.mimeType?.toLowerCase()??''))) {
    const rawOriginal=decoded(part);if(rawOriginal)originals.push(...values('Message-ID',rawOriginal));
    const nested=header(part,'Message-ID');if(nested)originals.push(nested);
  }
  const at=mailTime(message);
  if(!sent.rfcMessageId||!originals.length||originals.some(id=>id!==sent.rfcMessageId)||!at||Date.parse(at)<Date.parse(sent.sentAt))return {kind:'ambiguous'};
  const notices=matching.map(block=>{
    const action=values('Action',block),status=values('Status',block),recipient=values('Final-Recipient',block)[0]?.replace(/^rfc822\s*;\s*/i,'').toLowerCase();
    const kind=action.length===1&&status.length===1&&action[0].toLowerCase()==='failed'&&/^5\.\d+\.\d+$/.test(status[0])?'permanent':action.length===1&&status.length===1&&action[0].toLowerCase()==='delayed'&&/^4\.\d+\.\d+$/.test(status[0])?'temporary':'ambiguous';
    return {kind,recipient,providerMessageId:message.id,receivedAt:at} as FundingNotice;
  });
  return notices.find(n=>n.kind==='permanent')??notices.find(n=>n.kind==='ambiguous')??notices[0];
}

export type FundingFollowup = {relationshipId:string;relationshipName:string;source:'owner'|'recorded';dueDate:string;nextAction:string;reason:'due_plan'|'newer_reply_review'};
export function deriveFundingFollowups(view:AshFundingView,incoming:Array<Pick<FundingIncoming,'relationshipId'|'receivedAt'|'classification'>>,now:string):FundingFollowup[] {
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(now));
  return view.relationships.flatMap(r=>{
    if(r.stage==='paused'||/\bclosed\b|\bresolved\b|\bowner.hold\b/i.test(r.summary+' '+(r.ownerFollowup?.notes??''))||/\bon hold\b|\bpaused\b|\bdo not (?:contact|follow ?up|email)\b|\bhold (?:outreach|follow ?up)\b/i.test((r.ownerFollowup?.notes??'')+' '+(r.ownerFollowup?.nextAction??''))||/^\s*hold\b/i.test(r.ownerFollowup?.nextAction??''))return [];
    const plan=r.ownerFollowup,due=plan?plan.dueDate:r.nextActionDate?.value,action=plan?plan.nextAction:r.nextAction;
    if(!due||!action||due.slice(0,10)>day)return [];
    const reference=plan?.updatedAt??r.lastOutgoing?.value??due;
    const newer=incoming.some(m=>m.relationshipId===r.id&&m.classification!=='acknowledgement'&&Date.parse(m.receivedAt)>Date.parse(reference))||r.history.some(e=>e.kind==='incoming'&&e.at&&Date.parse(e.at.value)>Date.parse(reference));
    return [{relationshipId:r.id,relationshipName:r.name,source:plan?'owner':'recorded',dueDate:due,nextAction:action,reason:newer?'newer_reply_review':'due_plan'} as FundingFollowup];
  }).sort((a,b)=>a.dueDate.localeCompare(b.dueDate)||a.relationshipId.localeCompare(b.relationshipId));
}

function problem(state:FundingMonitorState,type:string,details:unknown,now:string) {
  const fingerprint=digest({type,details}),prior=state.problems.filter(p=>p.fingerprint===fingerprint||p.key===fingerprint),active=prior.find(p=>!p.resolvedAt);
  if(active)return String(active.key);
  const key=prior.length?digest({fingerprint,firstObservedAt:now,occurrence:prior.length}):fingerprint;
  state.problems.push({key,fingerprint,type,details,firstObservedAt:now,resolvedAt:null});return key;
}
function intended(record:Record<string,unknown>):{original:FundingOriginal;issues:string[]} {
  const mailboxes=(value:unknown)=>{const parts=typeof value==='string'?[value]:Array.isArray(value)?value:[];if(!parts.length)return [];const parsed=parts.map(v=>typeof v==='string'?fundingMailboxList(v):[]);return parsed.some(p=>!p.length)?[]:parsed.flat().sort();};
  const recipients=mailboxes(record.to);
  const at=instant(record.scheduledFor),utc=record.scheduledForUtc===undefined?at:instant(record.scheduledForUtc);
  const from=typeof record.from==='string'?record.from.toLowerCase():'';
  const original:FundingOriginal={account:from,sender:from,recipients,subject:typeof record.subject==='string'?record.subject:'',body:typeof record.body==='string'?record.body:'',scheduledAt:at??'',scheduledLocal:typeof record.scheduledFor==='string'?record.scheduledFor:'',timezone:typeof record.timezone==='string'?record.timezone:'',sourceIdentity:{key:typeof record.key==='string'?record.key:null,displayUrl:typeof record.displayUrl==='string'?record.displayUrl:null,gmailThreadId:typeof record.gmailThreadId==='string'?record.gmailThreadId:null}};
  if(record.cc!==undefined)original.cc=mailboxes(record.cc);
  if(record.bcc!==undefined)original.bcc=mailboxes(record.bcc);
  const issues=[];if(from!==FUNDING_MAIL_ACCOUNT)issues.push('sender_missing_or_mismatched');if(!recipients.length)issues.push('recipient_identity_incomplete');if(!original.subject||!original.body)issues.push('content_incomplete');if(!at||!original.timezone)issues.push('schedule_incomplete');if(at!==utc)issues.push('schedule_conflict');if(!Object.values(original.sourceIdentity).some(Boolean))issues.push('source_identity_incomplete');
  if(record.cc!==undefined&&!original.cc?.length||record.bcc!==undefined&&!original.bcc?.length)issues.push('copy_recipient_identity_incomplete');
  return {original,issues};
}
export function enrollFundingSchedules(state:FundingMonitorState,records:Record<string,unknown>[],view:AshFundingView,source:{label:string;sha256:string;evidenceRef:string},now:string) {
  for(const [index,m] of records.entries()) {
    if(m.scheduled!==true&&typeof m.scheduledFor!=='string')continue;
    const {original,issues}=intended(m),sameSource=(o:FundingOccurrence)=>Object.entries(original.sourceIdentity).some(([k,v])=>v&&o.original.sourceIdentity[k as keyof FundingOriginal['sourceIdentity']]===v);
    const existing=state.occurrences.filter(sameSource),key=digest(original);
    if(!existing.length&&instant(original.scheduledAt)&&Date.parse(original.scheduledAt)<Date.parse('2026-11-05T08:00:00Z'))continue;
    const exactName=m.trackerName??m.name,matches=view.relationships.filter(r=>r.name===exactName||r.aliases.includes(String(exactName)));
    if(matches.length!==1)issues.push('canonical_relationship_not_unique');
    const ref={...source,index};
    if(existing.length) {if(existing.length!==1||existing[0].key!==key){problem(state,'changed_source_occurrence',{existingKeys:existing.map(o=>o.key),candidateKey:key,source:ref},now);continue;}const o=existing[0];if(matches.length===1&&o.relationshipId!==matches[0].id){problem(state,'relationship_binding_changed',{occurrenceKey:o.key,source:ref},now);continue;}if(!o.sourceRefs.some(r=>r.sha256===ref.sha256&&r.index===index&&r.label===ref.label))o.sourceRefs.push(ref);continue;}
    state.occurrences.push({key,createdAt:now,fixedCohort:false,original,relationshipId:matches[0]?.id??null,relationshipName:matches[0]?.name??null,sourceRefs:[ref],enrollmentStatus:issues.length?'needs_verification':'ready',enrollmentIssues:issues,lastCheckedAt:null,firstProblemAt:null,sendStatus:'unverified',actualSentAt:null,bounceStatus:'unverified',observations:[]});
    if(issues.length)problem(state,'incomplete_occurrence',{occurrenceKey:key,reasons:issues},now);
  }
}

type Fact = {key:string;kind:'sent'|'permanent'|'temporary'|'incoming_unclassified';occurrenceKey?:string;relationshipId:string;providerMessageId:string;actualAt:string;evidenceRef:string;sent?:FundingSent;recipient?:string;recipients?:string[]};
type FundingEnvelope = {schemaVersion:1;ownerId:string;importedAt:string;cloud:unknown;bundle:Record<string,unknown>};
/** Append verified observations; leave owner plans and established status projections intact. */
export function prepareFundingFacts(envelope:FundingEnvelope,facts:Fact[],view:AshFundingView,now:string) {
  const bundle=structuredClone(envelope.bundle),before=normalizeAshFundingBundle(envelope.bundle,envelope.importedAt),outreach=bundle.outreachState as Record<string,unknown>;
  const journal=(structuredClone(bundle.automaticFundingSendWatch??{schemaVersion:1,events:[]}) as {schemaVersion:number;events:Array<Record<string,unknown>>});if(journal.schemaVersion!==1)throw new Error('Funding journal schema changed.');
  const seen=new Set(journal.events.map(e=>e.key));let changed=false;
  for(const fact of facts) {
    if(seen.has(fact.key))continue;
    const relationship=before.relationships.filter(r=>r.id===fact.relationshipId);if(relationship.length!==1)throw new Error('Verified funding fact requires one canonical relationship.');const r=relationship[0];
    if(fact.kind==='sent') {
      const known=journal.events.filter(e=>e.kind==='sent'&&e.occurrenceKey===fact.occurrenceKey);
      if(known.length>1||known.length===1&&(known[0].providerMessageId!==fact.providerMessageId||Date.parse(String(known[0].actualAt))!==Date.parse(fact.actualAt)))throw new Error('Pinned original funding dispatch cannot be replaced.');
      if(known.length)continue;
      const row={key:'automatic-send-'+fact.key,name:r.name,channel:'Email',to:(fact.recipients??[]).join(', '),sent:true,sentAt:fact.actualAt,status:'Sent — awaiting response',summary:'Verified scheduled funding email in Gmail Sent.',verification:'Exact full message evidence verified. Sending does not establish delivery, reading or investor interest.',displayUrl:'https://mail.google.com/mail/u/0/#all/'+fact.providerMessageId};
      (outreach.messages??=[] as unknown[]);(outreach.messages as unknown[]).push(row);
    } else {
      const label=fact.kind==='permanent'?'Permanent delivery notice':fact.kind==='temporary'?'Temporary delivery delay':'Incoming funding message — review needed';
      // Snapshot narrative avoids inventing acknowledgement/interest or regressing a newer resolved status.
      (outreach.additionalChannelHistory??=[] as unknown[]);(outreach.additionalChannelHistory as unknown[]).push({name:r.name,status:`${label} observed ${fact.actualAt}. Exact provider evidence retained. No delivery, reading or investment-interest inference. https://mail.google.com/mail/u/0/#all/${fact.providerMessageId}`});
    }
    journal.events.push({...fact,observedAt:now});seen.add(fact.key);changed=true;
  }
  if(changed){bundle.automaticFundingSendWatch=journal;bundle.assembledAt=now;}
  const prepared=normalizeAshFundingBundle(bundle,envelope.importedAt);
  assert.equal(prepared.relationships.length,before.relationships.length);assert.equal(prepared.sourceCounts.unmatchedRecords,before.sourceCounts.unmatchedRecords);
  for(const r of before.relationships) {const saved=prepared.relationships.find(n=>n.id===r.id);assert.ok(saved);for(const event of r.history)assert.deepEqual(saved.history.find(e=>e.id===event.id),event);}
  for(const field of ['localTracker','canonicalSheet','latestReview','latestOutreachBatch','sourceManifest'])assert.deepEqual(bundle[field],envelope.bundle[field]);
  for(const [key,rows] of Object.entries(envelope.bundle.outreachState as Record<string,unknown>))assert.deepEqual(Array.isArray(rows)?(outreach[key] as unknown[]).slice(0,rows.length):outreach[key],rows);
  // The imported bundle has no authority over the separate owner overlay store.
  assert.ok(view.relationships.every(r=>!r.ownerFollowup||r.ownerFollowup.source==='owner'));
  return {bundle,prepared,changed};
}

export type FundingMonitorDependencies = {
  env?:NodeJS.ProcessEnv;mail?:FundingMailClient;captureOutreach?:()=>Promise<{bytes:Buffer|Uint8Array;capturedAt:string;complete:boolean;sha256:string}>;
  readSnapshot?:()=>Promise<Buffer>;readView?:()=>Promise<AshFundingView>;
  saveBundle?:(bundle:unknown,options:{expectedSnapshotHash:string;backupPrior:true;importedAt:string;cloud:unknown})=>Promise<unknown>;
  maxOccurrences?:number;maxProviderRequests?:number;deadlineMs?:number;clock?:()=>number;
};

function relationshipAddresses(r:AshFundingRelationship) {return [...new Set([...r.channels.filter(c=>/email/i.test(c.channel)).map(c=>c.route),...r.history.filter(e=>/email/i.test(e.channel)&&e.kind!=='snapshot').map(e=>e.route)].flatMap(fundingMailboxList))].filter(a=>a!==FUNDING_MAIL_ACCOUNT);}
function quoted(value:string) {return '"'+value.replace(/["\\\r\n]/g,' ')+'"';}
type ActiveThread={threadId:string;relationshipId:string;subject:string;sourceRefs:Array<{label:string;sha256:string;index:number}>};
function discoverActiveThreads(state:FundingMonitorState,records:Record<string,unknown>[],view:AshFundingView,source:{label:string;sha256:string},now:string) {
  const threads=(state.activeThreads??=[]) as ActiveThread[];
  for(const [index,m] of records.entries()){
    if(typeof m.gmailThreadId!=='string')continue;
    const pinned=state.occurrences.find(o=>m.key&&o.original.sourceIdentity.key===m.key);
    if(pinned&&!pinned.sent?.threadId)continue;
    const threadId=pinned?.sent?.threadId??m.gmailThreadId,subject=typeof m.subject==='string'?m.subject:'',name=m.trackerName??m.name;
    const matches=view.relationships.filter(r=>r.name===name||r.aliases.includes(String(name)));
    if(!/^[A-Za-z0-9_-]{1,1024}$/.test(threadId)||!subject||matches.length!==1){problem(state,'active_thread_input_incomplete',{source,index},now);continue;}
    const ref={...source,index},existing=threads.find(t=>t.threadId===threadId&&t.relationshipId===matches[0].id);
    if(existing){if(!existing.sourceRefs.some(r=>same(r,ref)))existing.sourceRefs.push(ref);}
    else threads.push({threadId,relationshipId:matches[0].id,subject,sourceRefs:[ref]});
  }
}
function baselineTasks(view:AshFundingView,state:FundingMonitorState,since:string,until:string):FundingInboxTask[] {
  const tasks:FundingInboxTask[]=[],addresses=new Map<string,string[]>();
  for(const r of view.relationships)for(const address of relationshipAddresses(r))addresses.set(address,[...(addresses.get(address)??[]),r.id]);
  for(const [address,ids] of [...addresses].sort(([a],[b])=>a.localeCompare(b)))tasks.push({key:'address:'+address,query:`in:anywhere after:${Math.floor(Date.parse(since)/1000)} before:${Math.ceil(Date.parse(until)/1000)+1} from:${address} -from:${FUNDING_MAIL_ACCOUNT}`,relationshipIds:ids});
  const threads=state.occurrences.filter(o=>o.sent?.threadId&&o.relationshipId).map(o=>({threadId:o.sent!.threadId,subject:o.original.subject,relationshipId:o.relationshipId!})).concat((state.activeThreads??[]) as ActiveThread[]);
  for(const thread of threads){const key='thread:'+thread.threadId,existing=tasks.find(t=>t.key===key);if(existing){if(!existing.relationshipIds.includes(thread.relationshipId))existing.relationshipIds.push(thread.relationshipId);}else tasks.push({key,query:'in:anywhere subject:'+quoted(thread.subject),relationshipIds:[thread.relationshipId]});}
  return tasks;
}

/** Deterministic read-only mailbox checks; publication is restricted to guarded funding facts. */
export async function runFundingRoutine(context:RoutineContext,dependencies:FundingMonitorDependencies = {}):Promise<RoutineOutcome> {
  const env=dependencies.env??process.env,clock=dependencies.clock??Date.now,start=clock(),deadline=dependencies.deadlineMs??180_000,maxOccurrences=Math.min(12,dependencies.maxOccurrences??12);
  let store;try {store=createFundingMonitorStore(env);}catch {return {status:'uncertain',summary:'Funding monitor private migration/configuration is unavailable.'};}
  const readSnapshot=dependencies.readSnapshot??(async()=>{const {readAshFundingSnapshotBytes}=await import('./ash-funding-store');return readAshFundingSnapshotBytes(env);});
  const readView=dependencies.readView??(async()=>{const {getAshFundingView}=await import('./ash-funding-store');return getAshFundingView('owner',env);});
  const saveBundle=dependencies.saveBundle??(async(bundle,options)=>{const {saveAshFundingBundle}=await import('./ash-funding-store');return saveAshFundingBundle(bundle,'owner',{...options,cloud:options.cloud as {status:'pending'|'reconciled';reconciledAt?:string|null},env});});
  const mail=dependencies.mail??createFundingMailClient({env,maxProviderRequests:dependencies.maxProviderRequests??40,deadlineMs:deadline,clock});
  const now=context.now,coverage:FundingMonitorHealth['coverage']=[],alerts:Array<{key:string;message:string}>=[];
  async function work(state:FundingMonitorState,capture:(label:string,bytes:Buffer|Uint8Array)=>Promise<string>):Promise<RoutineOutcome> {
    if(state.occurrences.filter(o=>o.fixedCohort).length!==4)throw new Error('Immutable original-four funding migration is incomplete.');
    const bytes=await readSnapshot(),envelope=JSON.parse(bytes.toString('utf8')) as FundingEnvelope,view=await readView();if(!view.available)throw new Error('Production funding snapshot is unavailable.');
    const snapshotRef=await capture('funding-snapshot',bytes);enrollFundingSchedules(state,list((envelope.bundle.outreachState as Record<string,unknown>)?.scheduledMessages),view,{label:'funding-snapshot',sha256:fundingDigest(bytes),evidenceRef:snapshotRef},now);
    const threadSources=[{records:Object.values(envelope.bundle.outreachState as Record<string,unknown>).flatMap(list).concat(list((envelope.bundle.latestOutreachBatch as Record<string,unknown>)?.messages),list(envelope.bundle.subsequentEvents)),source:{label:'funding-snapshot',sha256:fundingDigest(bytes)}}];
    let sourceComplete=false;
    try {
      const source=await dependencies.captureOutreach?.();
      if(source) {const raw=Buffer.from(source.bytes),evidenceRef=await capture('pc-outreach',raw);if(!source.complete||fundingDigest(raw)!==source.sha256||!instant(source.capturedAt)||Date.parse(source.capturedAt)>Date.parse(now)+60_000||Date.parse(now)-Date.parse(source.capturedAt)>DAY)throw new Error('PC funding source is incomplete or stale.');const parsed=JSON.parse(raw.toString('utf8'));if(!Array.isArray(parsed.scheduledMessages))throw new Error('PC funding schedule schema changed.');enrollFundingSchedules(state,list(parsed.scheduledMessages),view,{label:'pc-outreach',sha256:source.sha256,evidenceRef},now);threadSources.push({records:Object.values(parsed).flatMap(list),source:{label:'pc-outreach',sha256:source.sha256}});state.sourceCaptures=[{label:'pc-outreach',sha256:source.sha256,bytes:raw.length,capturedAt:source.capturedAt,evidenceRef,complete:true}];sourceComplete=true;}
    }catch {problem(state,'pc_source_unavailable',{source:'fixed-outreach-state'},now);}
    if(sourceComplete)for(const p of state.problems.filter(p=>p.type==='pc_source_unavailable'&&!p.resolvedAt))p.resolvedAt=now;
    const facts=(state.facts??=[]) as Fact[],journal=list((envelope.bundle.automaticFundingSendWatch as Record<string,unknown>)?.events);
    for(const o of state.occurrences) {
      const known=journal.filter(e=>e.kind==='sent'&&e.occurrenceKey===o.key);
      if(known.length>1)throw new Error('Pinned funding journal has conflicting original sends.');
      if(known.length===1&&!o.sent) {
        if(o.actualSentAt&&Date.parse(o.actualSentAt)!==Date.parse(String(known[0].actualAt)))throw new Error('Original funding dispatch conflicts with its journal.');
        o.sent={providerMessageId:String(known[0].providerMessageId),sentAt:String(known[0].actualAt),threadId:'',rfcMessageId:null};o.sendStatus='verified';o.actualSentAt=o.sent.sentAt;
      }
    }
    let cutoff=false,accessFailure=false,checked=0;
    const notify=(key:string,message:string)=>{if(!state.notificationKeys.includes(key)){state.notificationKeys.push(key);alerts.push({key,message});}};
    const providerLimit=Math.min(40,dependencies.maxProviderRequests??40);
    // Both domains advance even when many scheduled occurrences remain due.
    let phaseLimit=Math.max(2,Math.floor(providerLimit*0.65));
    const canContinue=()=>clock()-start<deadline&&mail.remaining>=2&&mail.providerRequests+2<=phaseLimit;
    type SearchCheckpoint={schemaVersion:1;query:string;checkedThrough:string;startedAt:string;pageToken?:string;pageLoaded:boolean;nextPageToken?:string;pendingIds:string[];seenPageTokens:string[];evidence:Array<{providerMessageId:string;evidenceRef:string}>;listEvidenceRefs:string[];providerComplete:boolean;delivered:boolean;sentCandidates:FundingSent[];scheduledMatch:boolean;notices:Fact[];ambiguousNotice:boolean;permanentNotice:boolean;temporaryNotice:boolean};
    const searches=(state.queryCheckpoints??={}) as Record<string,SearchCheckpoint>;
    async function fullSearch(query:string,scope:string,inspect:(message:FundingGmailMessage,evidenceRef:string,checkpoint:SearchCheckpoint)=>void):Promise<{complete:boolean;checkpoint:SearchCheckpoint}> {
      let checkpoint=searches[scope];
      // Continue the original frozen scope before opening a newer observation.
      if(!checkpoint||checkpoint.delivered)checkpoint=searches[scope]={schemaVersion:1,query,checkedThrough:now,startedAt:now,pageLoaded:false,pendingIds:[],seenPageTokens:[],evidence:[],listEvidenceRefs:[],providerComplete:false,delivered:false,sentCandidates:[],scheduledMatch:false,notices:[],ambiguousNotice:false,permanentNotice:false,temporaryNotice:false};
      let complete=false;
      try {
        if(checkpoint.schemaVersion!==1||!Array.isArray(checkpoint.pendingIds)||!Array.isArray(checkpoint.evidence)||!instant(checkpoint.checkedThrough))throw new Error('Funding search checkpoint is invalid.');
        while(!checkpoint.providerComplete){
          if(checkpoint.pageLoaded&&!checkpoint.pendingIds.length){
            if(checkpoint.nextPageToken){checkpoint.pageToken=checkpoint.nextPageToken;checkpoint.nextPageToken=undefined;checkpoint.pageLoaded=false;}
            else{checkpoint.providerComplete=true;break;}
          }
          if(!checkpoint.pageLoaded){
            if(!canContinue())throw new FundingMailLimitError();
            const tokenKey='page:'+(checkpoint.pageToken??'');
            if(checkpoint.seenPageTokens.includes(tokenKey))throw new Error('Funding search pagination repeated.');
            const page=await mail.list(checkpoint.query,checkpoint.pageToken);
            checkpoint.listEvidenceRefs.push(await capture('mail-list',Buffer.from(JSON.stringify({query:checkpoint.query,pageToken:checkpoint.pageToken??null,checkedThrough:checkpoint.checkedThrough,page}))));
            checkpoint.seenPageTokens.push(tokenKey);checkpoint.nextPageToken=page.nextPageToken;
            const seen=new Set(checkpoint.evidence.map(e=>e.providerMessageId));checkpoint.pendingIds=[...new Set(page.messages.map(m=>m.id))].filter(id=>!seen.has(id));checkpoint.pageLoaded=true;
          }
          while(checkpoint.pendingIds.length){
            if(!canContinue())throw new FundingMailLimitError();
            const id=checkpoint.pendingIds[0],message=await mail.get(id),evidenceRef=await capture('mail-message',Buffer.from(JSON.stringify(message)));
            // Persist summaries of exact evidence, never cumulative raw bodies.
            inspect(message,evidenceRef,checkpoint);checkpoint.evidence.push({providerMessageId:id,evidenceRef});checkpoint.pendingIds.shift();
          }
        }
        complete=checkpoint.providerComplete;
      }catch(error){if(error instanceof FundingMailLimitError)cutoff=true;else accessFailure=true;}
      checkpoint.delivered=complete;
      const evidenceRef=await capture('mail-search',Buffer.from(JSON.stringify(checkpoint)));
      coverage.push({query:checkpoint.query,complete,checkedThrough:checkpoint.checkedThrough,messages:checkpoint.evidence.length,evidenceRef});
      return {complete,checkpoint};
    }
    // Retired sends still anchor the older exact-thread baseline. Fetch only the
    // pinned original identity; never search for a replacement message.
    for(const o of state.occurrences.filter(o=>o.sent&&!o.sent.threadId&&o.actualSentAt&&Date.parse(now)-Date.parse(o.actualSentAt)>30*DAY)) {
      if(!canContinue()){cutoff=true;break;}
      try {const message=await mail.get(o.sent!.providerMessageId),at=mailTime(message);if(!at||Math.abs(Date.parse(at)-Date.parse(o.sent!.sentAt))>60_000)throw new Error('Pinned original dispatch conflicted.');const evidenceRef=await capture('mail-message',Buffer.from(JSON.stringify(message)));o.sent={...o.sent!,threadId:message.threadId,rfcMessageId:header(message.payload,'Message-ID'),evidenceRef};}
      catch(error){if(error instanceof FundingMailLimitError)cutoff=true;else accessFailure=true;}
    }
    const eligible=state.occurrences.filter(o=>o.enrollmentStatus==='ready'&&Date.parse(o.original.scheduledAt)<=Date.parse(now)&&(o.sendStatus!=='verified'||o.actualSentAt&&(Date.parse(now)-Date.parse(o.actualSentAt)<=30*DAY||searches[o.key+':bounce']&&!searches[o.key+':bounce'].delivered))).sort((a,b)=>Date.parse(a.lastCheckedAt??'1970-01-01')-Date.parse(b.lastCheckedAt??'1970-01-01')||Date.parse(a.original.scheduledAt)-Date.parse(b.original.scheduledAt)||a.key.localeCompare(b.key));
    for(const o of eligible.slice(0,maxOccurrences)) {
      if(!canContinue()){cutoff=true;break;}
      let sendStatus=o.sendStatus,bounceStatus='incomplete';
      if(o.sent&&!o.sent.rfcMessageId) {
        try {const message=await mail.get(o.sent.providerMessageId),at=mailTime(message);if(message.id!==o.sent.providerMessageId||!at||Math.abs(Date.parse(at)-Date.parse(o.sent.sentAt))>60_000)throw new Error('Pinned original message identity conflicted.');const ref=await capture('mail-message',Buffer.from(JSON.stringify(message)));o.sent={...o.sent,threadId:message.threadId,rfcMessageId:header(message.payload,'Message-ID'),evidenceRef:ref};}catch(error){if(error instanceof FundingMailLimitError)cutoff=true;else accessFailure=true;}
      }
      if(o.sendStatus!=='verified') {
        const at=Math.floor(Date.parse(o.original.scheduledAt)/1000),query=`in:sent from:${FUNDING_MAIL_ACCOUNT} after:${at-61} before:${at+61} subject:${quoted(o.original.subject)}`;
        const pendingScheduled=searches[o.key+':scheduled'],priorSent=searches[o.key+':sent'];
        const found=pendingScheduled&&!pendingScheduled.delivered&&priorSent?.delivered?{complete:true,checkpoint:priorSent}:await fullSearch(query,o.key+':sent',(message,evidenceRef,checkpoint)=>{const candidate=evaluateSentEvidence(o,[message],true,checkpoint.checkedThrough).sent;if(candidate&&!checkpoint.sentCandidates.some(s=>s.providerMessageId===candidate.providerMessageId)&&checkpoint.sentCandidates.length<2)checkpoint.sentCandidates.push({...candidate,evidenceRef});});
        const candidates=found.checkpoint.sentCandidates,result={status:(candidates.length>1?'ambiguous':found.complete&&candidates.length===1?'verified':'unverified') as 'ambiguous'|'verified'|'unverified',sent:found.complete&&candidates.length===1?candidates[0]:undefined};sendStatus=result.status;
        if(result.sent) {const ref=result.sent.evidenceRef!;o.sent={...result.sent,evidenceRef:ref};o.actualSentAt=o.sent.sentAt;o.sendStatus='verified';const key=digest({kind:'sent',occurrence:o.key,message:o.sent.providerMessageId});if(!facts.some(f=>f.key===key))facts.push({key,kind:'sent',occurrenceKey:o.key,relationshipId:o.relationshipId!,providerMessageId:o.sent.providerMessageId,actualAt:o.sent.sentAt,evidenceRef:ref,sent:o.sent,recipients:o.original.recipients.concat(o.original.cc??[],o.original.bcc??[])});}
        else {
          o.sendStatus=result.status;o.firstProblemAt??=now;
          if(found.complete&&result.status==='unverified') {const scheduled=await fullSearch(`in:scheduled from:${FUNDING_MAIL_ACCOUNT} subject:${quoted(o.original.subject)}`,o.key+':scheduled',(m,_ref,checkpoint)=>{if(header(m.payload,'Subject')===o.original.subject&&textBody(m)!==null&&normalizeBody(textBody(m)!)===normalizeBody(o.original.body)&&same(addresses(header(m.payload,'To')),o.original.recipients))checkpoint.scheduledMatch=true;});if(scheduled.complete&&scheduled.checkpoint.scheduledMatch)o.sendStatus=sendStatus='still_scheduled';}
          if(Date.parse(now)-Date.parse(o.original.scheduledAt)>=48*3_600_000)notify('send-attention:'+o.key,'A scheduled funding occurrence remains unverified after 48 hours; review is needed.');
        }
      }
      if(o.sent&&canContinue()) {
        const recipientQuery=o.original.recipients.concat(o.original.cc??[],o.original.bcc??[]).map(quoted).join(' '),query=`in:anywhere after:${Math.floor(Date.parse(o.sent.sentAt)/1000)-1} before:${Math.ceil(Date.parse(now)/1000)+1} {${recipientQuery} from:mailer-daemon from:postmaster "delivery status" "delivery failure"}`;
        const found=await fullSearch(query,o.key+':bounce',(message,evidenceRef,checkpoint)=>{
          if(!mailTime(message)||Date.parse(mailTime(message)!)>Date.parse(checkpoint.checkedThrough))return;
          const notice=classifyDeliveryNotice(message,o,o.sent!);
          if(notice.kind==='ambiguous'){problem(state,'ambiguous_delivery_notice',{occurrenceKey:o.key,message:message.id},now);checkpoint.ambiguousNotice=true;return;}
          if(notice.kind!=='permanent'&&notice.kind!=='temporary')return;
          if(notice.kind==='permanent')checkpoint.permanentNotice=true;else checkpoint.temporaryNotice=true;
          const key=digest({kind:notice.kind,occurrence:o.key,message:message.id});if(!checkpoint.notices.some(f=>f.key===key))checkpoint.notices.push({key,kind:notice.kind,occurrenceKey:o.key,relationshipId:o.relationshipId!,providerMessageId:message.id,actualAt:notice.receivedAt!,evidenceRef,recipient:notice.recipient});
        });
        const checkpoint=found.checkpoint;
        bounceStatus=checkpoint.permanentNotice?'permanent_bounce':checkpoint.temporaryNotice?'temporary_delay':!found.complete||checkpoint.ambiguousNotice?'incomplete':'none_found';
        for(const notice of checkpoint.notices){if(!facts.some(f=>f.key===notice.key))facts.push(notice);if(notice.kind==='permanent')notify('permanent:'+o.key+':'+notice.providerMessageId,'A permanent delivery notice matched a verified funding send.');}
      }
      if(o.bounceStatus!=='permanent_bounce'&&(bounceStatus==='permanent_bounce'||o.bounceStatus!=='temporary_delay'))o.bounceStatus=bounceStatus;
      const observation={observedAt:now,occurrenceKey:o.key,sendStatus,bounceStatus,coverage:coverage.slice(),evidenceRef:o.sent?.evidenceRef??null};const key=digest(observation),ref=await capture('observation',Buffer.from(JSON.stringify(observation)));state.observations.push({key,observedAt:now,path:ref,status:bounceStatus==='incomplete'?'partial':'verified'});o.observations.push({key,observedAt:now});o.lastCheckedAt=now;state.cursor=o.key;checked++;
    }
    phaseLimit=providerLimit;
    state.incoming??=[];
    for(const source of threadSources)discoverActiveThreads(state,source.records,view,source.source,now);
    function reviewedClassification(id:string,relationshipId:string|null):FundingIncoming['classification'] {
      const reviewed=journal.filter(e=>e.providerMessageId===id&&e.relationshipId===relationshipId);
      if(reviewed.some(e=>e.kind==='acknowledgement_classified'&&e.classification==='generic_acknowledgement'))return 'acknowledgement';
      if(reviewed.some(e=>e.kind==='response_classified'&&e.classification==='substantive'&&e.reviewedBy==='owner'))return 'substantive';
      return 'unclassified';
    }
    for(const incoming of state.incoming){const reviewed=reviewedClassification(incoming.providerMessageId,incoming.relationshipId);if(reviewed!=='unclassified')incoming.classification=reviewed;}
    if(!state.baseline) {const since=new Date(Date.parse(now)-90*DAY).toISOString();state.baseline={startedAt:now,since,completedAt:null,tasks:baselineTasks(view,state,since,now),cursor:0};}
    const baseline=state.baseline;
    if(!baseline.completedAt)for(const task of baselineTasks(view,state,baseline.since,baseline.startedAt))if(!baseline.tasks.some(t=>t.key===task.key))baseline.tasks.push(task);
    // A completed baseline transitions to one live window; baseline progress and pinned history remain durable.
    if(baseline.completedAt&&!(state.liveInbox as {tasks?:FundingInboxTask[]}|undefined)?.tasks?.length){const since=(state.liveInbox as {since?:string}|undefined)?.since??baseline.completedAt;state.liveInbox={since,through:now,tasks:baselineTasks(view,state,since,now)};}
    const live=state.liveInbox as {since:string;through:string;tasks:FundingInboxTask[]}|undefined,tasks=baseline.completedAt?live?.tasks??[]:baseline.tasks,isBaseline=!baseline.completedAt;
    let taskCount=0;
    for(const task of tasks.filter(t=>!t.complete)) {
      if(!canContinue()||taskCount>=12){cutoff=true;break;}taskCount++;
      try {
        if(!task.pending?.length) {const page=await mail.list(task.query,task.pageToken);task.pending=page.messages.map(m=>m.id);task.pageToken=page.nextPageToken;if(!task.pending.length&&!task.pageToken)task.complete=true;}
        while(task.pending?.length) {
          if(!canContinue())throw new FundingMailLimitError();const id=task.pending[0],message=await mail.get(id);const evidenceRef=await capture('mail-message',Buffer.from(JSON.stringify(message)));
          const sender=addresses(header(message.payload,'From')),recipients=addresses(header(message.payload,'To')).concat(addresses(header(message.payload,'Cc'))),receivedAt=mailTime(message);
          if(sender.length===1&&sender[0]!==FUNDING_MAIL_ACCOUNT&&recipients.includes(FUNDING_MAIL_ACCOUNT)&&receivedAt&&Date.parse(receivedAt)<=Date.parse(now)&&hasCompleteBody(message)&&!allParts(message.payload).some(p=>p.mimeType==='message/delivery-status')) {
            const exact=view.relationships.filter(r=>relationshipAddresses(r).includes(sender[0])||state.occurrences.some(o=>o.relationshipId===r.id&&o.sent?.threadId===message.threadId)||((state.activeThreads??[]) as ActiveThread[]).some(t=>t.relationshipId===r.id&&t.threadId===message.threadId));
            const pinnedTask=!task.key.startsWith('thread:')||task.key==='thread:'+message.threadId;
            if(exact.length&&pinnedTask&&!state.incoming.some(i=>i.providerMessageId===message.id)) {
              const relationshipId=exact.length===1?exact[0].id:null;
              const incoming:FundingIncoming={providerMessageId:message.id,threadId:message.threadId,relationshipId,relationshipName:exact.length===1?exact[0].name:'Unassigned funding message',possibleRelationshipIds:exact.map(r=>r.id),receivedAt,observedAt:now,sender:sender[0],classification:reviewedClassification(message.id,relationshipId),baseline:isBaseline,evidenceRef};state.incoming.push(incoming);
              const alreadyRecorded=journal.some(e=>e.providerMessageId===message.id&&e.relationshipId===relationshipId&&['incoming_unclassified','acknowledgement_classified','response_classified'].includes(String(e.kind)));
              if(incoming.relationshipId&&!alreadyRecorded){const key=digest({kind:'incoming_unclassified',message:message.id});if(!facts.some(f=>f.key===key))facts.push({key,kind:'incoming_unclassified',relationshipId:incoming.relationshipId,providerMessageId:message.id,actualAt:receivedAt,evidenceRef});}
              if(!isBaseline&&incoming.classification!=='acknowledgement')notify('incoming:'+message.id,'A new funding message needs review; its intent has not been classified.');
            }
          }
          task.pending.shift();
        }
        if(!task.pageToken)task.complete=true;task.lastCheckedAt=now;
        coverage.push({query:task.query,complete:!!task.complete,checkedThrough:now,messages:0});
      }catch(error){if(error instanceof FundingMailLimitError)cutoff=true;else accessFailure=true;coverage.push({query:task.query,complete:false,checkedThrough:now,messages:0});break;}
    }
    const missingPinnedIdentity=state.occurrences.some(o=>o.fixedCohort&&o.sendStatus==='verified'&&!o.sent?.threadId);
    if(missingPinnedIdentity)problem(state,'pinned_provider_identity_unavailable',{scope:'original-four'},now);
    else for(const p of state.problems.filter(p=>p.type==='pinned_provider_identity_unavailable'&&!p.resolvedAt))p.resolvedAt=now;
    if(isBaseline&&baseline.tasks.every(t=>t.complete)&&!missingPinnedIdentity){baseline.completedAt=now;baseline.cursor=baseline.tasks.length;}
    else if(isBaseline)baseline.cursor=baseline.tasks.findIndex(t=>!t.complete);
    if(!isBaseline&&live&&live.tasks.every(t=>t.complete))state.liveInbox={since:live.through,through:now,tasks:[]};
    if(tasks.some(t=>!t.complete))cutoff=true;
    let chartChanged=false;
    if(!context.shadow&&facts.length) {
      // Recompute from the latest production snapshot after a conflict; never replay an importer.
      for(let attempt=0;attempt<3;attempt++) {
        const latestBytes=await readSnapshot(),latest=JSON.parse(latestBytes.toString('utf8')) as FundingEnvelope,latestView=await readView(),prepared=prepareFundingFacts(latest,facts,latestView,now);
        if(!prepared.changed)break;
        assert.equal(prepareFundingFacts({...latest,bundle:prepared.bundle},facts,latestView,now).changed,false);
        try {await saveBundle(prepared.bundle,{expectedSnapshotHash:fundingDigest(latestBytes),backupPrior:true,importedAt:latest.importedAt,cloud:latest.cloud});const saved=JSON.parse((await readSnapshot()).toString('utf8')) as FundingEnvelope;assert.deepEqual(saved.bundle,prepared.bundle);const savedView=await readView();for(const r of latestView.relationships.filter(r=>r.ownerFollowup))assert.deepEqual(savedView.relationships.find(n=>n.id===r.id)?.ownerFollowup,r.ownerFollowup);chartChanged=true;break;}
        catch(error){if((error as {status?:number}).status===409&&attempt<2)continue;throw error;}
      }
    }
    state.followups=deriveFundingFollowups(view,state.incoming,now);
    state.mailboxIdentityVerified=mail.providerRequests>0&&!accessFailure&&mail.accountingComplete!==false;
    if(accessFailure){const key=problem(state,'funding_mail_access',{source:'dedicated-readonly-gateway'},now);notify('funding-mail-access:'+key,'Funding mail evidence access failed; recipient delivery status is unchanged.');}
    else if(mail.providerRequests>0)for(const p of state.problems.filter(p=>p.type==='funding_mail_access'&&!p.resolvedAt))p.resolvedAt=now;
    const unresolved=state.occurrences.some(o=>o.enrollmentStatus!=='ready'||o.sendStatus!=='verified'&&Date.parse(now)-Date.parse(o.original.scheduledAt)>=48*3_600_000||o.bounceStatus==='permanent_bounce')||state.problems.some(p=>!p.resolvedAt&&!['pc_source_unavailable','funding_mail_access','pinned_provider_identity_unavailable'].includes(String(p.type)));
    const status:RoutineOutcome['status']=accessFailure||missingPinnedIdentity?'uncertain':unresolved?'needs_attention':!sourceComplete?'waiting_for_pc':cutoff?'uncertain':'succeeded';
    const summary=accessFailure?'Funding mailbox coverage is incomplete because access failed.':`Checked ${checked} funding occurrences; ${Math.max(0,eligible.length-checked)} deferred. Inbox baseline ${baseline.completedAt?'complete':'in progress'}. ${sourceComplete?'PC source captured.':'PC source unavailable; enrollment coverage is incomplete.'}`;
    state.latest={checkedAt:now,status,summary,providerRequests:mail.providerRequests,providerAccountingComplete:mail.accountingComplete!==false,eligible:eligible.length,checked,deferred:Math.max(0,eligible.length-checked),inboxBaselineComplete:!!baseline.completedAt,sourceComplete,chartChanged,coverage};
    return {status,summary,checkpoint:{cursor:state.cursor,baselineCursor:baseline.cursor,baselineComplete:!!baseline.completedAt},alerts:context.shadow?[]:alerts};
  }
  try {if(context.shadow){const state=structuredClone(await store.read());return await work(state,async(label,bytes)=>'shadow/'+label+'-'+fundingDigest(bytes));}return await store.transaction(work);}
  catch {return {status:'uncertain',summary:'Funding monitoring could not complete; prior private evidence and funding records were retained.'};}
}

/** Sanitized owner-only status; provider IDs, raw mail, evidence paths and credentials stay private. */
export async function getFundingMonitoringStatus(owner='owner',env:NodeJS.ProcessEnv=process.env) {
  if(owner!=='owner')throw new Error('Unknown owner.');
  try {const state=await createFundingMonitorStore(env).read();const latest=state.latest?{...state.latest,coverage:state.latest.coverage.map(c=>({complete:c.complete,checkedThrough:c.checkedThrough,messages:c.messages}))}:null;
    const reviewNamespace=fundingReviewNamespace(state);
    const incoming=(state.incoming??[]).map(i=>({reviewId:fundingReviewId(state,i,reviewNamespace),relationshipId:i.relationshipId,relationshipName:i.relationshipName??state.occurrences.find(o=>o.relationshipId===i.relationshipId)?.relationshipName??'Funding relationship',receivedAt:i.receivedAt,observedAt:i.observedAt??i.receivedAt,kind:i.classification,summary:i.classification==='acknowledgement'?'Reviewed generic acknowledgement; no substantive response established.':i.classification==='substantive'?'Reviewed substantive response; inspect the linked relationship.':'Incoming funding message needs review; requests, deadlines and intent are unclassified.'}));
    const issues=state.problems.map(p=>({kind:typeof p.type==='string'?p.type:'verification_needed',firstObservedAt:typeof p.firstObservedAt==='string'?p.firstObservedAt:state.createdAt,resolvedAt:typeof p.resolvedAt==='string'?p.resolvedAt:null}));
    return {available:true,migrated:!!state.legacyState,lastCheckAt:latest?.checkedAt??null,mailboxIdentityVerified:state.mailboxIdentityVerified===true,coverageComplete:!!latest&&latest.sourceComplete&&latest.inboxBaselineComplete&&latest.deferred===0&&latest.coverage.every(c=>c.complete)&&latest.status!=='uncertain',latest,counts:{occurrences:state.occurrences.length,originalOccurrences:state.occurrences.filter(o=>o.fixedCohort).length,verifiedSends:state.occurrences.filter(o=>o.sendStatus==='verified').length,deliveryIssues:state.occurrences.filter(o=>o.bounceStatus==='permanent_bounce').length,incomingReview:state.incoming?.filter(i=>i.classification==='unclassified').length??0,unassignedReview:state.incoming?.filter(i=>!i.relationshipId).length??0,problems:state.problems.filter(p=>!p.resolvedAt).length},incoming,issues,followups:(state.followups??[]) as FundingFollowup[],baseline:state.baseline?{since:state.baseline.since,startedAt:state.baseline.startedAt,completedAt:state.baseline.completedAt,completed:state.baseline.tasks.filter(t=>t.complete).length,total:state.baseline.tasks.length}:null};
  }catch {return {available:false,migrated:false,lastCheckAt:null,mailboxIdentityVerified:false,coverageComplete:false,latest:null,counts:null,incoming:[] as Array<{reviewId:string;relationshipId:string|null;relationshipName:string;receivedAt:string;observedAt:string;kind:FundingIncoming['classification'];summary:string}>,issues:[] as Array<{kind:string;firstObservedAt:string;resolvedAt:string|null}>,followups:[] as FundingFollowup[],baseline:null};}
}

function fundingReviewNamespace(state:FundingMonitorState):string {
  return fundingDigest(JSON.stringify(state.legacyState??state.occurrences.filter(o=>o.fixedCohort).map(o=>({key:o.key,original:o.original}))));
}
function fundingReviewId(state:FundingMonitorState,incoming:FundingIncoming,namespace=fundingReviewNamespace(state)):string {
  // The private immutable original cohort is a local namespace. HMAC keeps a
  // provider identity out of public URLs; unchanged captures retain one key.
  const hex=createHmac('sha256',namespace).update(incoming.providerMessageId).digest('hex');
  return hex.slice(0,8)+'-'+hex.slice(8,12)+'-5'+hex.slice(13,16)+'-8'+hex.slice(17,20)+'-'+hex.slice(20,32);
}

export type FundingReviewItem={reviewId:string;relationshipId:string|null;relationshipName:string;receivedAt:string;classification:FundingIncoming['classification'];from:string;subject:string;bodyText:string;coverage:{capturedAt:string;bodyComplete:boolean;attachmentsIncluded:false;baseline:boolean};caveat:string};
/** Selected private evidence only: no mailbox request, mutation, provider IDs or arbitrary path input. */
export async function readFundingReviewItem(reviewId:string,owner='owner',env:NodeJS.ProcessEnv=process.env):Promise<FundingReviewItem> {
  if(owner!=='owner')throw new StoreError('Unknown owner.',403);
  if(typeof reviewId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/.test(reviewId))throw new StoreError('Selected funding evidence is unavailable.',404);
  try {
    const store=createFundingMonitorStore(env),state=await store.read(),namespace=fundingReviewNamespace(state),matches=(state.incoming??[]).filter(i=>fundingReviewId(state,i,namespace)===reviewId);
    if(matches.length!==1)throw new Error('No unique selected evidence.');
    const incoming=matches[0],ref=/^evidence\/mail-message-([a-f0-9]{64})\.private$/.exec(incoming.evidenceRef);
    if(!ref)throw new Error('Evidence reference is invalid.');
    const bytes=await readPrivateFundingFile(join(store.directory,incoming.evidenceRef),2_500_000);
    if(fundingDigest(bytes)!==ref[1])throw new Error('Immutable evidence hash did not match.');
    const message=JSON.parse(bytes.toString('utf8')) as FundingGmailMessage;
    if(message.id!==incoming.providerMessageId||message.threadId!==incoming.threadId||mailTime(message)!==incoming.receivedAt||!same(addresses(header(message.payload,'From')),[incoming.sender]))throw new Error('Selected evidence identity did not match.');
    let body=textBody(message),htmlConverted=false;
    if(body===null){
      const html=allParts(message.payload).filter(p=>p.mimeType?.toLowerCase()==='text/html'&&!p.filename).map(decoded);
      if(!html.length||html.some(p=>p===null))throw new Error('Selected message body is incomplete.');
      htmlConverted=true;
      body=html.join('\n').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'').replace(/<(?:br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi,'\n').replace(/<[^>]{0,4096}>/g,'').replace(/&(?:amp|lt|gt|quot|apos|nbsp);|&#(?:x[0-9a-f]{1,6}|\d{1,7});/gi,entity=>{
        const named:Record<string,string>={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&nbsp;':' '};if(named[entity.toLowerCase()]!==undefined)return named[entity.toLowerCase()];
        const code=entity.toLowerCase().startsWith('&#x')?parseInt(entity.slice(3,-1),16):parseInt(entity.slice(2,-1),10);return code>0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):'';
      });
    }
    let truncated=body.length>32_000;
    let bodyText=body.slice(0,32_000).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'');
    for(const id of [message.id,message.threadId])if(id)bodyText=bodyText.split(id).join('[private identifier]');
    if(bodyText.length>32_000)truncated=true;bodyText=bodyText.slice(0,32_000);
    const caveat=['Captured mailbox evidence; sender authentication, human reading, intent and investment interest are not established. Attachments are not included.',htmlConverted?'HTML was converted conservatively to plain text; formatting may differ.':'',truncated?'Body truncated to 32,000 characters.':''].filter(Boolean).join(' ');
    return {reviewId,relationshipId:incoming.relationshipId,relationshipName:incoming.relationshipName??state.occurrences.find(o=>o.relationshipId===incoming.relationshipId)?.relationshipName??'Funding relationship',receivedAt:incoming.receivedAt,classification:incoming.classification,from:incoming.sender,subject:(header(message.payload,'Subject')??'(Subject unavailable)').replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,2000),bodyText,coverage:{capturedAt:incoming.observedAt??incoming.receivedAt,bodyComplete:!truncated,attachmentsIncluded:false,baseline:incoming.baseline},caveat};
  }catch {throw new StoreError('Selected funding evidence is unavailable or could not be verified.',404);}
}
