import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createFundingMonitorStore, migrateFundingMonitoringState } from '../src/lib/ash-funding-monitor-state';
import type { FundingOccurrence } from '../src/lib/ash-funding-monitor-state';
import { createFundingMailClient } from '../src/lib/ash-funding-mail-client';
import { evaluateSentEvidence, classifyDeliveryNotice, deriveFundingFollowups, runFundingRoutine } from '../src/lib/ash-funding-monitor';
import { normalizeAshFundingBundle } from '../src/lib/ash-funding';

const now = '2026-11-21T23:00:00.000Z';
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const original = { account: 'joel@phoenixfeather.games', sender: 'joel@phoenixfeather.games', recipients: ['funder@example.test'], subject: 'A studio', body: 'Full exact body', scheduledAt: '2026-11-20T18:00:00.000Z', scheduledLocal: '2026-11-20T10:00:00-08:00', timezone: 'America/Los_Angeles', sourceIdentity: {key: 'source-original', gmailThreadId:'thread-original', displayUrl:null} };
const occurrence = ():FundingOccurrence => ({ key:'original-key',createdAt:now,fixedCohort:true,original:structuredClone(original),relationshipId:'r',relationshipName:'Funder',sourceRefs:[],enrollmentStatus:'ready',enrollmentIssues:[],lastCheckedAt:null,firstProblemAt:null,sendStatus:'unverified',actualSentAt:null,bounceStatus:'unverified',observations:[] });
const message = (id='message-original', extra: Record<string,unknown> = {}) => ({ id,threadId:'thread-original',labelIds:['SENT'],internalDate:String(Date.parse(original.scheduledAt)),payload:{mimeType:'text/plain',headers:[{name:'From',value:original.sender},{name:'To',value:original.recipients[0]},{name:'Subject',value:original.subject},{name:'Message-ID',value:'<original@example.test>'}],body:{data:Buffer.from(original.body).toString('base64url'),size:original.body.length}},...extra });
const baseBundle = () => ({schemaVersion:1,assembledAt:now,timezone:'America/Los_Angeles',localTracker:{rows:[{Name:'Funder',Status:'Sent',Email:'funder@example.test'}]},canonicalSheet:{rows:[]},latestReview:{},latestOutreachBatch:{messages:[]},outreachState:{scheduledMessages:[]},sourceManifest:[]});
function renewal(requestId:string) {return new Response(JSON.stringify({operation:'renew',accountEmail:original.account,providerRequests:0,renewal:{requestId,device:{scope:'funding_mail:read',expiresAt:'2027-01-01T00:00:00Z',revokedAt:null}}}));}
async function temporary() { return mkdtemp(join(tmpdir(),'ash-funding-monitor-')); }

test('legacy migration byte-preserves original state, captures, problems and all four occurrences without replacing an existing migration', async () => {
 const root=await temporary(); try {
 const legacy=join(root,'legacy'),destination=join(root,'monitor');await mkdir(join(legacy,'captures'),{recursive:true});
 const state={schemaVersion:1,createdAt:now,occurrences:Array.from({length:4},(_,i)=>({...occurrence(),key:'original-'+i})),observations:[{key:'historical',path:'captures/raw.private'}],problems:[{key:'first-problem',resolvedAt:now}],notificationKeys:['already-reported'],cursor:'original-2'};
 const raw=Buffer.from('immutable original provider capture');await writeFile(join(legacy,'state.private.json'),JSON.stringify(state),{mode:0o600});await writeFile(join(legacy,'captures/raw.private'),raw,{mode:0o600});
 await migrateFundingMonitoringState({legacyDirectory:legacy,destination,now});
 const saved=await createFundingMonitorStore({...process.env,ASH_FUNDING_MONITOR_PATH:destination}).read();assert.deepEqual(saved.occurrences,state.occurrences);assert.deepEqual(saved.legacyState,state);assert.equal(saved.notificationKeys[0],'already-reported');assert.deepEqual(await readFile(join(destination,'legacy/captures/raw.private')),raw);
 await assert.rejects(migrateFundingMonitoringState({legacyDirectory:legacy,destination,now}),/already|exists/i);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('sent verification requires one exact full-body recipient match at the pinned occurrence time', () => {
 assert.equal(evaluateSentEvidence(occurrence(),[message()],true,now).status,'verified');
 assert.equal(evaluateSentEvidence(occurrence(),[message('a'),message('b')],true,now).status,'ambiguous');
 assert.equal(evaluateSentEvidence(occurrence(),[message()],false,now).status,'unverified');
 assert.equal(evaluateSentEvidence(occurrence(),[message('late',{internalDate:String(Date.parse(original.scheduledAt)+86400000)})],true,now).status,'unverified');
 const snippetOnly=message();delete (snippetOnly.payload.body as {data?:string}).data;
 assert.equal(evaluateSentEvidence(occurrence(),[snippetOnly],true,now).status,'unverified');
});

test('DSNs need exact original Message-ID and recipient and retain temporary/permanent distinctions', () => {
 const sent={providerMessageId:'message-original',rfcMessageId:'<original@example.test>',sentAt:original.scheduledAt,threadId:'thread-original'};
 const dsn=(recipient:string,originalId:string,status:string,action:string)=>message('notice',{labelIds:['INBOX'],internalDate:String(Date.parse(original.scheduledAt)+3600000),payload:{mimeType:'multipart/report',headers:[{name:'From',value:'mailer-daemon@example.test'}],parts:[{mimeType:'message/delivery-status',body:{data:Buffer.from(`Original-Message-ID: ${originalId}\r\n\r\nFinal-Recipient: rfc822; ${recipient}\r\nAction: ${action}\r\nStatus: ${status}\r\n`).toString('base64url')}}]}});
 assert.equal(classifyDeliveryNotice(dsn('funder@example.test','<original@example.test>','5.1.1','failed'),occurrence(),sent).kind,'permanent');
 assert.equal(classifyDeliveryNotice(dsn('funder@example.test','<original@example.test>','4.2.0','delayed'),occurrence(),sent).kind,'temporary');
 assert.equal(classifyDeliveryNotice(dsn('other@example.test','<original@example.test>','5.1.1','failed'),occurrence(),sent).kind,'unrelated');
 assert.equal(classifyDeliveryNotice(dsn('funder@example.test','<different@example.test>','5.1.1','failed'),occurrence(),sent).kind,'ambiguous');
});

test('private grant client counts profile overhead against provider budget', async () => {
 const root=await temporary();try {
 const tokenFile=join(root,'grant.private.json');await writeFile(tokenFile,JSON.stringify({formatVersion:1,token:'ashfm_'+ 'a'.repeat(43)}),{mode:0o600});
 let calls=0;const client=createFundingMailClient({env:{...process.env,ASH_FUNDING_MAIL_TOKEN_FILE:tokenFile,DAYBOOK_SOURCE_URL:'https://funding.example.test'},maxProviderRequests:3,transport:async (_url,init)=>{const req=JSON.parse(String(init?.body));if(req.operation==='renew')return renewal(req.requestId);calls++;return new Response(JSON.stringify({operation:req.operation,accountEmail:original.account,providerRequests:2,profile:{emailAddress:original.account},list:{messages:[]},query:req.query,includeSpamTrash:true}),{status:200});}});
 await client.list('in:anywhere');await assert.rejects(client.list('in:anywhere'),/budget/i);assert.equal(calls,1);assert.equal(client.providerRequests,2);
 }finally {await rm(root,{recursive:true,force:true});}
});

test('follow-up review respects owner plans, paused relationships and meaningful replies newer than plans', () => {
 const view=normalizeAshFundingBundle(baseBundle());const r=view.relationships[0];r.stage='waiting';r.ownerFollowup={revision:1,notes:'owner note',nextAction:'Check reply',dueDate:'2026-11-20',updatedAt:'2026-11-19T18:00:00Z',source:'owner'};
 assert.equal(deriveFundingFollowups(view,[],now)[0].source,'owner');
 r.stage='paused';assert.equal(deriveFundingFollowups(view,[],now).length,0);r.stage='waiting';
 assert.equal(deriveFundingFollowups(view,[{relationshipId:r.id,receivedAt:'2026-11-21T18:00:00Z',classification:'unclassified'}],now)[0].reason,'newer_reply_review');
 assert.equal(r.ownerFollowup.nextAction,'Check reply');
 r.ownerFollowup.notes='On hold until Joel revisits this';assert.equal(deriveFundingFollowups(view,[],now).length,0);
});

// These tests catch duplicate publication, false clean searches, lost oldest-unchecked
// progress, repeated 48-hour alerts, and accidental initial-baseline notifications.
async function engineFixture(options: {daysAgo?:number;verified?:boolean} = {}) {
 const root=await temporary(),env={...process.env,ASH_FUNDING_MONITOR_PATH:join(root,'monitor')};await mkdir(env.ASH_FUNDING_MONITOR_PATH,{recursive:true,mode:0o700});
 const bundle=baseBundle();(bundle.outreachState as Record<string,unknown>).messages=[{name:'Funder',channel:'Email',to:'funder@example.test',sent:true,sentAt:'2026-10-01T18:00:00Z',status:'Sent'}];
 let envelope={schemaVersion:1 as const,ownerId:'owner',importedAt:now,cloud:{status:'pending'},bundle};const view=()=>normalizeAshFundingBundle(envelope.bundle,envelope.importedAt),relationshipId=view().relationships[0].id;
 const first=occurrence();first.key='first';first.relationshipId=relationshipId;
 if(options.daysAgo!==undefined){first.original.scheduledAt=new Date(Date.parse(now)-options.daysAgo*86400000).toISOString();first.original.scheduledLocal=first.original.scheduledAt;}
 if(options.verified){first.sendStatus='verified';first.actualSentAt=first.original.scheduledAt;first.sent={providerMessageId:'message-original',threadId:'thread-original',rfcMessageId:'<original@example.test>',sentAt:first.original.scheduledAt};}
 const others=Array.from({length:3},(_,i)=>({...occurrence(),key:'future-'+i,relationshipId,original:{...original,scheduledAt:'2027-01-01T18:00:00Z'}}));
 const state={schemaVersion:2,createdAt:now,occurrences:[first,...others],problems:[],observations:[],notificationKeys:[],cursor:null,incoming:[]};await writeFile(join(env.ASH_FUNDING_MONITOR_PATH,'state.private.json'),JSON.stringify(state),{mode:0o600});
 let writes=0;const source=Buffer.from(JSON.stringify({scheduledMessages:[]}));
 const deps={env,readSnapshot:async()=>Buffer.from(JSON.stringify(envelope)),readView:async()=>view(),saveBundle:async(next:unknown,opts:{expectedSnapshotHash:string;backupPrior:true})=>{assert.equal(opts.expectedSnapshotHash,hash(Buffer.from(JSON.stringify(envelope))));assert.equal(opts.backupPrior,true);envelope={...envelope,bundle:next as typeof bundle};writes++;},captureOutreach:async()=>({bytes:source,capturedAt:now,complete:true,sha256:hash(source)})};
 return {root,env,deps,first,get writes(){return writes;},get envelope(){return envelope;}};
}
const context={definition:{} as never,runId:'synthetic-run',dueAt:now,now,checkpoint:null,shadow:false};
function fakeMail(listing:(query:string,token?:string)=>{messages:Array<{id:string;threadId:string}>;nextPageToken?:string},messages:Record<string,ReturnType<typeof message>>={},max=40) {
 let used=0;const queries:string[]=[];
 return {queries,get providerRequests(){return used;},get remaining(){return max-used;},async profile(){used++;},async list(query:string,token?:string){if(used+2>max)throw new Error('fake budget exceeded');used+=2;queries.push(query);return listing(query,token);},async get(id:string){if(used+2>max)throw new Error('fake budget exceeded');used+=2;assert.ok(messages[id],'unexpected synthetic message request');return messages[id];},async renew(){used++;}};
}

test('routine publishes exact sent evidence once through guarded writer and preserves prior chart history on replay', async () => {
 const f=await engineFixture();try {
 const prior=normalizeAshFundingBundle(f.envelope.bundle).relationships[0].history;
 const mail=()=>fakeMail(q=>({messages:q.startsWith('in:sent')?[{id:'message-original',threadId:'thread-original'}]:[]}),{'message-original':message()});
 const first=await runFundingRoutine(context,{...f.deps,mail:mail()});assert.equal(first.status,'succeeded');assert.equal(f.writes,1);
 const state=await createFundingMonitorStore(f.env).read();assert.equal(state.occurrences[0].sendStatus,'verified');assert.equal(state.occurrences[0].bounceStatus,'none_found');
 const next=normalizeAshFundingBundle(f.envelope.bundle).relationships[0];for(const event of prior)assert.deepEqual(next.history.find(e=>e.id===event.id),event);
 await runFundingRoutine({...context,runId:'second',now:'2026-11-22T00:00:00.000Z'},{...f.deps,mail:mail()});assert.equal(f.writes,1);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('partial provider pagination never becomes clean and the 48-hour uncertainty alert is emitted once', async () => {
 const f=await engineFixture({daysAgo:3});try {
 const mail=()=>fakeMail(()=>({messages:[],nextPageToken:'still-more'}),{},4);
 const a=await runFundingRoutine(context,{...f.deps,mail:mail()});assert.equal(a.status,'needs_attention');assert.equal(a.alerts?.filter(x=>x.key.startsWith('send-attention:')).length,1);assert.equal(f.writes,0);
 const state=await createFundingMonitorStore(f.env).read();assert.equal(state.occurrences[0].bounceStatus,'incomplete');assert.ok(state.latest?.coverage.every(c=>!c.complete));
 const b=await runFundingRoutine({...context,runId:'second'},{...f.deps,mail:mail()});assert.equal(b.alerts?.filter(x=>x.key.startsWith('send-attention:')).length,0);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('incoming read mail is quietly baselined and verified sends retire from bounce polling after 30 days', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 const incoming=message('incoming',{labelIds:['INBOX'],internalDate:String(Date.parse(now)-86400000),payload:{mimeType:'text/plain',headers:[{name:'From',value:'funder@example.test'},{name:'To',value:original.sender},{name:'Subject',value:'Reply'}],body:{data:Buffer.from('Please review this reply.').toString('base64url')}}});
 const mail=fakeMail(q=>({messages:q.includes('from:funder@example.test')?[{id:'incoming',threadId:'thread-original'}]:[]}),{incoming});
 const result=await runFundingRoutine(context,{...f.deps,mail});assert.equal(result.alerts?.length,0);assert.equal(f.writes,1);
 const state=await createFundingMonitorStore(f.env).read();assert.equal(state.incoming?.length,1);assert.equal(state.incoming?.[0].baseline,true);assert.ok(state.baseline?.completedAt);assert.ok(mail.queries.some(q=>q.includes('in:anywhere')&&!q.includes('is:unread')));assert.ok(mail.queries.every(q=>!q.includes('in:sent')));
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('shadow checks do not write private state, evidence, notifications or the funding chart', async () => {
 const f=await engineFixture();try {
 const path=join(f.env.ASH_FUNDING_MONITOR_PATH,'state.private.json'),before=await readFile(path);const mail=fakeMail(q=>({messages:q.startsWith('in:sent')?[{id:'message-original',threadId:'thread-original'}]:[]}),{'message-original':message()});
 const result=await runFundingRoutine({...context,shadow:true},{...f.deps,mail});assert.equal(result.status,'succeeded');assert.deepEqual(await readFile(path),before);assert.equal(f.writes,0);assert.equal(result.alerts?.length,0);await assert.rejects(stat(join(f.env.ASH_FUNDING_MONITOR_PATH,'evidence')),/ENOENT/);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('provider search cannot claim complete coverage when the gateway did not include Spam and Trash', async () => {
 const root=await temporary();try {
 const tokenFile=join(root,'grant.private.json');await writeFile(tokenFile,JSON.stringify({formatVersion:1,token:'ashfm_'+'a'.repeat(43)}),{mode:0o600});
 const client=createFundingMailClient({env:{...process.env,ASH_FUNDING_MAIL_TOKEN_FILE:tokenFile,DAYBOOK_SOURCE_URL:'https://funding.example.test'},transport:async(_url,init)=>{const req=JSON.parse(String(init?.body));if(req.operation==='renew')return renewal(req.requestId);return new Response(JSON.stringify({operation:'list',accountEmail:original.account,providerRequests:2,profile:{emailAddress:original.account},list:{messages:[]},query:req.query,includeSpamTrash:false}));}});
 await assert.rejects(client.list('in:anywhere'),/coverage|Spam|Trash/i);
 }finally {await rm(root,{recursive:true,force:true});}
});

test('original sends older than 30 days still hydrate their exact pinned threads for the quiet baseline', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 const store=createFundingMonitorStore(f.env);await store.transaction(async s=>{s.occurrences[0].sent!.threadId='';s.occurrences[0].sent!.rfcMessageId=null;});
 const pinned=message('message-original',{internalDate:String(Date.parse(f.first.original.scheduledAt))});
 const mail=fakeMail(()=>({messages:[]}),{'message-original':pinned});await runFundingRoutine(context,{...f.deps,mail});
 const state=await store.read();assert.equal(state.occurrences[0].sent?.threadId,'thread-original');assert.ok(state.baseline?.tasks.some(t=>t.key==='thread:thread-original'));
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('live inbox windows advance beyond the initial baseline instead of rescanning its original start forever', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 const store=createFundingMonitorStore(f.env);await store.transaction(async s=>{s.baseline={startedAt:'2026-11-10T00:00:00Z',since:'2026-08-12T00:00:00Z',completedAt:'2026-11-10T00:00:00Z',tasks:[],cursor:0};s.liveInbox={since:'2026-11-20T00:00:00Z',through:'2026-11-20T00:00:00Z',tasks:[]};});
 const mail=fakeMail(()=>({messages:[]}));await runFundingRoutine(context,{...f.deps,mail});
 assert.ok(mail.queries.some(q=>q.includes('after:1795132800')));assert.ok(mail.queries.every(q=>!q.includes('after:1794268800')));
 }finally {await rm(f.root,{recursive:true,force:true});}
});


test('dedicated gateway list and renew responses do not need an invented profile field', async () => {
 const root=await temporary();try {
 const tokenFile=join(root,'grant.private.json');await writeFile(tokenFile,JSON.stringify({formatVersion:1,token:'ashfm_'+'a'.repeat(43)}),{mode:0o600});
 const client=createFundingMailClient({env:{...process.env,ASH_FUNDING_MAIL_TOKEN_FILE:tokenFile,DAYBOOK_SOURCE_URL:'https://funding.example.test'},transport:async(_url,init)=>{const req=JSON.parse(String(init?.body));return new Response(JSON.stringify(req.operation==='renew'?{operation:'renew',accountEmail:original.account,providerRequests:0,renewal:{requestId:req.requestId,device:{id:'device',label:'Mac',scope:'funding_mail:read',createdAt:now,expiresAt:'2026-12-21T23:00:00Z',revokedAt:null},replayed:false}}:{operation:'list',accountEmail:original.account,providerRequests:2,list:{messages:[]},query:req.query,includeSpamTrash:true}));}});
 assert.deepEqual((await client.list('in:anywhere')).messages,[]);await client.renew('11111111-1111-4111-8111-111111111111');assert.equal(client.providerRequests,2);
 }finally {await rm(root,{recursive:true,force:true});}
});

test('a busy occurrence queue reserves bounded provider capacity for broader inbox progress', async () => {
 const f=await engineFixture({daysAgo:3});try {
 await createFundingMonitorStore(f.env).transaction(async s=>{for(const o of s.occurrences)o.original.scheduledAt=f.first.original.scheduledAt;for(let i=0;i<8;i++)s.occurrences.push({...structuredClone(s.occurrences[0]),key:'additional-'+i,fixedCohort:false});});
 const mail=fakeMail(()=>({messages:[]}));await runFundingRoutine(context,{...f.deps,mail});assert.ok(mail.queries.some(q=>q.includes('from:funder@example.test')&&!q.startsWith('in:scheduled')));assert.ok(mail.providerRequests<=40);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('the original reviewed acknowledgement remains reviewed when its provider message appears in the baseline', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 (f.envelope.bundle as Record<string,unknown>).automaticFundingSendWatch={schemaVersion:1,events:[{key:'reviewed',kind:'acknowledgement_classified',classification:'generic_acknowledgement',providerMessageId:'ack',relationshipId:f.first.relationshipId,actualAt:'2026-11-20T18:00:00Z'}]};
 const incoming=message('ack',{labelIds:['INBOX'],internalDate:String(Date.parse('2026-11-20T18:00:00Z')),payload:{mimeType:'text/plain',headers:[{name:'From',value:'funder@example.test'},{name:'To',value:original.sender}],body:{data:Buffer.from('Thanks, we cannot reply to everyone.').toString('base64url')}}});
 await runFundingRoutine(context,{...f.deps,mail:fakeMail(q=>({messages:q.includes('from:funder@example.test')?[{id:'ack',threadId:'thread-original'}]:[]}),{ack:incoming})});
 const state=await createFundingMonitorStore(f.env).read();assert.equal(state.incoming?.[0].classification,'acknowledgement');
 assert.equal(((f.envelope.bundle as Record<string,unknown>).automaticFundingSendWatch as {events:unknown[]}).events.length,1);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('safe monitoring status exposes review context and health without private message identities or source text', async () => {
 const {getFundingMonitoringStatus}=await import('../src/lib/ash-funding-monitor');const f=await engineFixture({daysAgo:31,verified:true});try {
 const incoming=message('secret-provider-id',{labelIds:['INBOX'],internalDate:String(Date.parse(now)-86400000),payload:{mimeType:'text/plain',headers:[{name:'From',value:'funder@example.test'},{name:'To',value:original.sender}],body:{data:Buffer.from('private raw mail body').toString('base64url')}}});
 await runFundingRoutine(context,{...f.deps,mail:fakeMail(q=>({messages:q.includes('from:funder@example.test')?[{id:'secret-provider-id',threadId:'thread-original'}]:[]}),{'secret-provider-id':incoming})});
 const status=await getFundingMonitoringStatus('owner',f.env);assert.equal(status.lastCheckAt,now);assert.equal(status.mailboxIdentityVerified,true);assert.equal(status.incoming[0].relationshipName,'Funder');assert.equal(status.incoming[0].kind,'unclassified');
 const encoded=JSON.stringify(status);assert.ok(!encoded.includes('secret-provider-id'));assert.ok(!encoded.includes('private raw mail body'));assert.ok(!encoded.includes('funder@example.test'));await assert.rejects(getFundingMonitoringStatus('other',f.env),/owner/i);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('inbox messages with a shared exact funding address remain in the unassigned review queue', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 (f.envelope.bundle.localTracker.rows as Record<string,unknown>[]).push({Name:'Second fund',Status:'Sent'});((f.envelope.bundle.outreachState as Record<string,unknown>).messages as Record<string,unknown>[]).push({name:'Second fund',channel:'Email',to:'funder@example.test',sent:true,sentAt:'2026-10-01T18:00:00Z'});
 const incoming=message('shared-incoming',{threadId:'unrelated-thread',labelIds:['INBOX'],internalDate:String(Date.parse(now)-86400000),payload:{mimeType:'text/plain',headers:[{name:'From',value:'funder@example.test'},{name:'To',value:original.sender}],body:{data:Buffer.from('Reply').toString('base64url')}}});
 await runFundingRoutine(context,{...f.deps,mail:fakeMail(q=>({messages:q.includes('from:funder@example.test')?[{id:'shared-incoming',threadId:'unrelated-thread'}]:[]}),{'shared-incoming':incoming})});
 const state=await createFundingMonitorStore(f.env).read();assert.equal(state.incoming?.length,1);assert.equal(state.incoming?.[0].relationshipId,null);assert.equal(state.incoming?.[0].possibleRelationshipIds?.length,2);assert.equal(f.writes,0);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('duplicate references to the same provider message do not invent multiple plausible sends', () => {
 assert.equal(evaluateSentEvidence(occurrence(),[message(),message()],true,now).status,'verified');
});

test('a migrated verified send missing its original provider identity cannot be reported as complete monitoring', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 await createFundingMonitorStore(f.env).transaction(async s=>{delete s.occurrences[0].sent;});
 const result=await runFundingRoutine(context,{...f.deps,mail:fakeMail(()=>({messages:[]}))});assert.notEqual(result.status,'succeeded');const state=await createFundingMonitorStore(f.env).read();assert.equal(state.baseline?.completedAt,null);assert.equal(state.occurrences[0].sendStatus,'verified');
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('HTML-only incoming messages remain review candidates with their complete private evidence', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 const incoming=message('html-incoming',{labelIds:['INBOX'],internalDate:String(Date.parse(now)-86400000),payload:{mimeType:'text/html',headers:[{name:'From',value:'funder@example.test'},{name:'To',value:original.sender}],body:{data:Buffer.from('<p>Please review the request.</p>').toString('base64url')}}});
 await runFundingRoutine(context,{...f.deps,mail:fakeMail(q=>({messages:q.includes('from:funder@example.test')?[{id:'html-incoming',threadId:'thread-original'}]:[]}),{'html-incoming':incoming})});assert.equal((await createFundingMonitorStore(f.env).read()).incoming?.length,1);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('a pinned thread hydrated after baseline initialization is appended to its remaining durable work', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 const store=createFundingMonitorStore(f.env);await store.transaction(async s=>{s.baseline={startedAt:now,since:'2026-08-23T23:00:00Z',completedAt:null,tasks:[],cursor:0};});
 await runFundingRoutine(context,{...f.deps,mail:fakeMail(()=>({messages:[]}))});const state=await store.read();assert.ok(state.baseline?.tasks.some(t=>t.key==='thread:thread-original'));
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('an invalid member of an intended recipient array is never silently dropped to create ready enrollment', async () => {
 const {enrollFundingSchedules}=await import('../src/lib/ash-funding-monitor');const state={schemaVersion:2 as const,createdAt:now,occurrences:[],problems:[],observations:[],notificationKeys:[],cursor:null};const view=normalizeAshFundingBundle(baseBundle());
 enrollFundingSchedules(state,[{name:'Funder',from:original.sender,to:['funder@example.test','not an address'],subject:'Studio',body:'exact',scheduledFor:original.scheduledAt,timezone:'America/Los_Angeles',key:'new-explicit'}],view,{label:'source',sha256:'hash',evidenceRef:'source'},now);
 assert.equal((state.occurrences as FundingOccurrence[])[0].enrollmentStatus,'needs_verification');
});

test('a live owned monitoring lock is never stolen or removed by a concurrent run', async () => {
 const f=await engineFixture();try {
 const path=join(f.env.ASH_FUNDING_MONITOR_PATH,'publisher.lock'),lock='{"lockId":"someone-else","pid":1}';await writeFile(path,lock,{mode:0o600});await assert.rejects(createFundingMonitorStore(f.env).transaction(async()=>null),/lock/i);assert.equal(await readFile(path,'utf8'),lock);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('an explicit established active Gmail thread is backfilled even when its reply is older than 90 days', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 ((f.envelope.bundle.outreachState as Record<string,unknown>).messages as Record<string,unknown>[]).push({name:'Funder',channel:'Email',to:'funder@example.test',sent:true,sentAt:'2026-07-01T18:00:00Z',gmailThreadId:'old-active',subject:'Old studio thread'});
 const incoming=message('older-active-reply',{threadId:'old-active',labelIds:['INBOX'],internalDate:String(Date.parse(now)-100*86400000),payload:{mimeType:'text/plain',headers:[{name:'From',value:'assistant@example.test'},{name:'To',value:original.sender}],body:{data:Buffer.from('An old exact-thread reply.').toString('base64url')}}});
 await runFundingRoutine(context,{...f.deps,mail:fakeMail(q=>({messages:q.includes('subject:"Old studio thread"')?[{id:'older-active-reply',threadId:'old-active'}]:[]}),{'older-active-reply':incoming})});const state=await createFundingMonitorStore(f.env).read();assert.equal(state.incoming?.[0].relationshipId,f.first.relationshipId);assert.equal(state.incoming?.[0].baseline,true);assert.ok(state.baseline?.tasks.some(t=>t.key==='thread:old-active'));
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('a clean later poll never downgrades a known permanent bounce or rewrites the chart', async () => {
 const f=await engineFixture({verified:true});try {
 await createFundingMonitorStore(f.env).transaction(async s=>{s.occurrences[0].bounceStatus='permanent_bounce';s.occurrences[0].firstProblemAt='2026-11-20T20:00:00Z';});await runFundingRoutine(context,{...f.deps,mail:fakeMail(()=>({messages:[]}))});const o=(await createFundingMonitorStore(f.env).read()).occurrences[0];assert.equal(o.bounceStatus,'permanent_bounce');assert.equal(o.firstProblemAt,'2026-11-20T20:00:00Z');assert.equal(f.writes,0);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('an unaccounted provider response closes the run budget instead of permitting repeated unknown-cost reads', async () => {
 const root=await temporary();try {
 const tokenFile=join(root,'grant.private.json');await writeFile(tokenFile,JSON.stringify({formatVersion:1,token:'ashfm_'+'a'.repeat(43)}),{mode:0o600});let reads=0;
 const client=createFundingMailClient({env:{...process.env,ASH_FUNDING_MAIL_TOKEN_FILE:tokenFile,DAYBOOK_SOURCE_URL:'https://funding.example.test'},transport:async(_url,init)=>{const req=JSON.parse(String(init?.body));if(req.operation==='renew')return renewal(req.requestId);reads++;return new Response('not structured evidence',{status:502});}});
 await assert.rejects(client.list('in:anywhere'));await assert.rejects(client.list('in:anywhere'));assert.equal(reads,1);assert.equal(client.remaining,0);
 }finally {await rm(root,{recursive:true,force:true});}
});

test('a resolved mailbox outage can raise one new alert when access fails again later', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 const broken=()=>fakeMail(()=>{throw new Error('synthetic access unavailable');});const a=await runFundingRoutine(context,{...f.deps,mail:broken()});assert.equal(a.alerts?.length,1);
 await runFundingRoutine({...context,runId:'resolved',now:'2026-11-22T00:00:00.000Z'},{...f.deps,mail:fakeMail(()=>({messages:[]}))});
 const b=await runFundingRoutine({...context,runId:'failed-again',now:'2026-11-22T01:00:00.000Z'},{...f.deps,mail:broken()});assert.equal(b.alerts?.length,1);
 const problems=(await createFundingMonitorStore(f.env).read()).problems.filter(p=>p.type==='funding_mail_access');assert.equal(problems.length,2);assert.ok(problems[0].resolvedAt);assert.equal(problems[1].resolvedAt,null);
 }finally {await rm(f.root,{recursive:true,force:true});}
});

test('selected funding review uses an opaque stable key and reads bounded private evidence without exposing provider identities', async () => {
 const monitor=await import('../src/lib/ash-funding-monitor');const f=await engineFixture({daysAgo:31,verified:true});try {
 const body='A private requested-materials reply. '.repeat(1200),incoming=message('private-provider-identity',{threadId:'private-thread-identity',labelIds:['INBOX'],internalDate:String(Date.parse(now)-86400000),payload:{mimeType:'text/plain',headers:[{name:'From',value:'funder@example.test'},{name:'To',value:original.sender},{name:'Subject',value:'Requested materials'}],body:{data:Buffer.from(body).toString('base64url')}}});
 await runFundingRoutine(context,{...f.deps,mail:fakeMail(q=>({messages:q.includes('from:funder@example.test')?[{id:incoming.id,threadId:incoming.threadId}]:[]}),{[incoming.id]:incoming})});
 assert.equal(typeof monitor.readFundingReviewItem,'function');
 const status=await monitor.getFundingMonitoringStatus('owner',f.env),row=status.incoming[0];assert.match(row.reviewId,/^[a-f0-9-]{36}$/);assert.equal((await monitor.getFundingMonitoringStatus('owner',f.env)).incoming[0].reviewId,row.reviewId);
 const before=await readFile(join(f.env.ASH_FUNDING_MONITOR_PATH,'state.private.json'));const review=await monitor.readFundingReviewItem(row.reviewId,'owner',f.env);assert.equal(review.reviewId,row.reviewId);assert.equal(review.relationshipName,'Funder');assert.equal(review.subject,'Requested materials');assert.equal(review.from,'funder@example.test');assert.equal(review.classification,'unclassified');assert.ok(review.bodyText.startsWith('A private requested-materials reply.'));assert.ok(review.bodyText.length<=32000);assert.equal(review.coverage.bodyComplete,false);assert.ok(review.caveat.includes('truncat'));
 const serialized=JSON.stringify(review);assert.ok(!serialized.includes('private-provider-identity'));assert.ok(!serialized.includes('private-thread-identity'));assert.deepEqual(await readFile(join(f.env.ASH_FUNDING_MONITOR_PATH,'state.private.json')),before);
 await assert.rejects(monitor.readFundingReviewItem('../state.private.json','owner',f.env));await assert.rejects(monitor.readFundingReviewItem('11111111-1111-4111-8111-111111111111','owner',f.env));await assert.rejects(monitor.readFundingReviewItem(row.reviewId,'other',f.env),/owner/i);
 const saved=await createFundingMonitorStore(f.env).read(),ref=saved.incoming![0].evidenceRef;await writeFile(join(f.env.ASH_FUNDING_MONITOR_PATH,ref),'tampered private evidence',{mode:0o600});await assert.rejects(monitor.readFundingReviewItem(row.reviewId,'owner',f.env),/unavailable|verif/i);
 }finally {await rm(f.root,{recursive:true,force:true});}
});


test('selected review bounds the final redacted text and refuses unavailable captured evidence', async () => {
 const monitor=await import('../src/lib/ash-funding-monitor');const f=await engineFixture({daysAgo:31,verified:true});try {
 const incoming=message('a',{threadId:'b',labelIds:['INBOX'],internalDate:String(Date.parse(now)-86400000),payload:{mimeType:'text/plain',headers:[{name:'From',value:'funder@example.test'},{name:'To',value:original.sender}],body:{data:Buffer.from('a'.repeat(31000)).toString('base64url')}}});
 await runFundingRoutine(context,{...f.deps,mail:fakeMail(q=>({messages:q.includes('from:funder@example.test')?[{id:'a',threadId:'b'}]:[]}),{a:incoming})});const row=(await monitor.getFundingMonitoringStatus('owner',f.env)).incoming[0];const review=await monitor.readFundingReviewItem(row.reviewId,'owner',f.env);assert.ok(review.bodyText.length<=32000);assert.equal(review.coverage.bodyComplete,false);
 const state=await createFundingMonitorStore(f.env).read();await rm(join(f.env.ASH_FUNDING_MONITOR_PATH,state.incoming![0].evidenceRef));await assert.rejects(monitor.readFundingReviewItem(row.reviewId,'owner',f.env),/unavailable/i);
 }finally {await rm(f.root,{recursive:true,force:true});}
});


test('contradictory scheduled source identities preserve pinned originals and make monitoring need review', async () => {
 const f=await engineFixture({daysAgo:31,verified:true});try {
 const source=Buffer.from(JSON.stringify({scheduledMessages:[{name:'Funder',key:'source-original',from:original.sender,to:original.recipients[0],subject:original.subject,body:original.body,scheduledFor:'2026-11-23T18:00:00Z',timezone:'America/Los_Angeles'}]}));const before=structuredClone(f.first.original);const result=await runFundingRoutine(context,{...f.deps,captureOutreach:async()=>({bytes:source,capturedAt:now,complete:true,sha256:hash(source)}),mail:fakeMail(()=>({messages:[]}))});assert.equal(result.status,'needs_attention');const state=await createFundingMonitorStore(f.env).read();assert.deepEqual(state.occurrences[0].original,before);assert.ok(state.problems.some(p=>p.type==='changed_source_occurrence'));assert.equal(f.writes,0);
 }finally {await rm(f.root,{recursive:true,force:true});}
});


test('occurrence searches resume pending details across runs and retain their frozen coverage through a partial permanent DSN', async () => {
 const f=await engineFixture({verified:true});try {
 const messages:Record<string,ReturnType<typeof message>>={};const ids=Array.from({length:30},(_,i)=>'bounded-result-'+(i+1));for(const id of ids)messages[id]=message(id,{labelIds:['INBOX']});
 messages[ids[12]]=message(ids[12],{labelIds:['INBOX'],internalDate:String(Date.parse(now)-3600000),payload:{mimeType:'multipart/report',headers:[{name:'From',value:'mailer-daemon@example.test'}],parts:[{mimeType:'message/delivery-status',body:{data:Buffer.from('Original-Message-ID: <original@example.test>\r\n\r\nFinal-Recipient: rfc822; funder@example.test\r\nAction: failed\r\nStatus: 5.1.1\r\n').toString('base64url')}}]}});
 const gets=new Map<string,number>(),queries:string[]=[];const mail=()=>{const m=fakeMail((q,t)=>q.includes('from:mailer-daemon')?{messages:(t?ids.slice(5):ids.slice(0,5)).map(id=>({id,threadId:'thread-original'})),...(t?{}:{nextPageToken:'next-page'})}:{messages:[]},messages);const get=m.get;m.get=async id=>{gets.set(id,(gets.get(id)??0)+1);return get(id);};const listing=m.list;m.list=async(q,t)=>{if(q.includes('from:mailer-daemon'))queries.push(q);return listing(q,t);};return m;};
 await runFundingRoutine(context,{...f.deps,mail:mail()});let state=await createFundingMonitorStore(f.env).read();assert.equal(state.occurrences[0].bounceStatus,'incomplete');assert.equal(f.writes,0);
 await runFundingRoutine({...context,runId:'resume-2',now:'2026-11-22T00:00:00.000Z'},{...f.deps,mail:mail()});state=await createFundingMonitorStore(f.env).read();assert.equal(state.occurrences[0].bounceStatus,'permanent_bounce');assert.equal(state.latest?.coverage.find(c=>c.query.includes('from:mailer-daemon'))?.complete,false);assert.equal(f.writes,1);
 await runFundingRoutine({...context,runId:'resume-3',now:'2026-11-22T01:00:00.000Z'},{...f.deps,mail:mail()});state=await createFundingMonitorStore(f.env).read();const coverage=state.latest?.coverage.find(c=>c.query.includes('from:mailer-daemon'));assert.equal(coverage?.complete,true);assert.equal(coverage?.checkedThrough,now);assert.equal(coverage?.messages,30);assert.equal(queries.length,2);assert.equal(gets.size,30);assert.ok([...gets.values()].every(n=>n===1));assert.equal(f.writes,1);
 }finally {await rm(f.root,{recursive:true,force:true});}
});


test('an unfinished Scheduled check resumes before repeating an already complete Sent search', async () => {
 const f=await engineFixture();try {
 const ids=Array.from({length:12},(_,i)=>'other-recipient-'+i),messages:Record<string,ReturnType<typeof message>>={};for(const id of ids){const m=message(id);m.payload.headers=m.payload.headers.map(h=>h.name==='To'?{...h,value:'other@example.test'}:h);messages[id]=m;}messages['pending-schedule']=message('pending-schedule',{labelIds:['SCHEDULED']});let sentLists=0,scheduledLists=0;
 const mail=()=>fakeMail(q=>{if(q.startsWith('in:sent')){sentLists++;return{messages:ids.map(id=>({id,threadId:'thread-original'}))};}if(q.startsWith('in:scheduled')){scheduledLists++;return{messages:[{id:'pending-schedule',threadId:'thread-original'}]};}return{messages:[]};},messages);
 await runFundingRoutine(context,{...f.deps,mail:mail()});await runFundingRoutine({...context,runId:'scheduled-resume',now:'2026-11-22T00:00:00.000Z'},{...f.deps,mail:mail()});assert.equal((await createFundingMonitorStore(f.env).read()).occurrences[0].sendStatus,'still_scheduled');assert.equal(sentLists,1);assert.equal(scheduledLists,1);assert.equal(f.writes,0);
 }finally {await rm(f.root,{recursive:true,force:true});}
});
