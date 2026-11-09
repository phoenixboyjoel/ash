import {after,before,beforeEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {closeDatabase,db,itemSchema} from '../src/lib/store';
import {applyCatalogObservation,getCatalogState} from '../src/lib/ash-catalog-store';
import {createCatalogConnector,CatalogRemoteError,validateCatalogReceipt} from '../src/lib/ash-catalog-connect';
import type {ActionRequest,ActionReceipt} from '../src/lib/daybook-action-schema';
import type {DaybookSourceState} from '../src/lib/daybook-source';
import type {OrganizerItem} from '../src/lib/types';

const original={...process.env},directory=mkdtempSync(join(tmpdir(),'ash-catalog-connect-'));
const origin='https://catalog.example.test',stamp='2026-10-22T12:00:00.000Z';
before(async()=>{Object.assign(process.env,{NODE_ENV:'development',DATABASE_URL:`file:${join(directory,'test.db').replaceAll('\\','/')}`});delete process.env.DATABASE_AUTH_TOKEN;delete process.env.TURSO_AUTH_TOKEN;await getCatalogState(origin);});
beforeEach(async()=>{await (await db()).batch(['DELETE FROM ash_catalog_keys','DELETE FROM ash_catalog_entries','DELETE FROM ash_catalog_chats','DELETE FROM ash_catalog_state','DELETE FROM ash_catalog_operations','DELETE FROM ash_catalog_batches'],'write');});
after(async()=>{closeDatabase();for(const key of Object.keys(process.env))if(!(key in original))delete process.env[key];Object.assign(process.env,original);assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep));await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
async function fixture(count=1){
  const state=await applyCatalogObservation(origin,{formatVersion:1,observedAt:stamp,sources:[{key:'studio',state:'current',observedAt:stamp,coverage:'Synthetic complete catalog',count,error:null}],
    entries:Array.from({length:count},(_,i)=>({sourceKeys:['studio:synthetic-'+i],title:'Synthetic project '+i,kind:'project',paths:[],links:[],summary:'Historical source evidence, not current owner intent.',sourceUpdatedAt:'2026-07-31T00:00:00.000Z',reportedStatus:'inferred dormant',aliases:[],available:true})),chats:[]});
  const items=new Map<string,OrganizerItem>(),receipts=new Map<string,ActionReceipt>(),calls:{check:boolean;request:ActionRequest}[]=[];
  let time=Date.parse(stamp),refreshes=0,connectedOrigin=origin;
  const source=async():Promise<DaybookSourceState>=>({configured:true,sourceOrigin:connectedOrigin,fetchedAt:stamp,generatedAt:stamp,lastAttemptAt:null,lastError:null,refreshing:false,stale:false,
    snapshot:{formatVersion:1,generatedAt:stamp,source:{id:'daybook',origin:connectedOrigin},items:[...items.values()],settings:{displayName:'Synthetic',timezone:'America/Los_Angeles'},calendar:{events:[],staleAccounts:[]},health:{accounts:[],automatic:null}}});
  const remote=async(_origin:string,request:ActionRequest,check:boolean):Promise<ActionReceipt>=>{
    calls.push({check,request:structuredClone(request)});
    const previous=receipts.get(request.requestId);if(previous)return previous;if(check)throw new CatalogRemoteError(404);
    const updated:OrganizerItem[]=[];const savedAt=new Date(++time).toISOString();
    for(const action of request.actions){
      if(action.operation==='create'){
        if(items.has(action.id))throw new CatalogRemoteError(409);
        updated.push({...itemSchema.parse({...action.values,kind:action.kind,source:'ash'}),id:action.id,createdAt:savedAt,updatedAt:savedAt});
      }else{
        const current=items.get(action.id);if(!current||current.updatedAt!==action.expectedUpdatedAt)throw new CatalogRemoteError(409);
        updated.push({...current,...action.changes,updatedAt:savedAt});
      }
    }
    for(const item of updated)items.set(item.id,item);
    const receipt={requestId:request.requestId,savedAt,items:updated};receipts.set(request.requestId,receipt);return receipt;
  };
  const deps={source,now:()=>time,remote,refresh:async()=>{refreshes++;return source();}};
  return {entries:state.entries,items,receipts,calls,remote,deps,connector:createCatalogConnector(deps),refreshes:()=>refreshes,setOrigin:(value:string)=>{connectedOrigin=value;}};
}
test('imports use canonical batches of eight, held-for-review status and durable source mappings',async()=>{
  const f=await fixture(10),requestId=randomUUID();const result=await f.connector.connect(origin,f.entries.map(e=>e.id),requestId);
  assert.equal(result.connected,10);assert.equal(result.heldForReview,10);assert.equal(result.complete,true);assert.equal(f.calls.length,2);
  assert.deepEqual(f.calls.map(call=>call.request.actions.length).sort(),[2,8]);
  assert.ok([...f.items.values()].every(item=>item.status==='someday'&&!item.nextAction&&item.body.includes('current work state')));
  assert.equal(f.refreshes(),1);closeDatabase();const saved=await getCatalogState(origin);
  assert.ok(saved.entries.every(entry=>entry.daybookProjectId&&entry.connectedAt&&entry.importedUpdatedAt&&!entry.reviewedAt));
  assert.equal(saved.entries[0].sourceUpdatedAt,'2026-07-31T00:00:00.000Z');
});
test('exact accepted retry neither duplicates projects nor overwrites later owner edits',async()=>{
  const f=await fixture(),id=randomUUID();await f.connector.connect(origin,[f.entries[0].id],id);
  const project=[...f.items.values()][0];f.items.set(project.id,{...project,title:'Owner title',nextAction:'Owner next step',status:'open',updatedAt:'2026-10-22T13:00:00.000Z'});
  const repeated=await f.connector.connect(origin,[f.entries[0].id],id);assert.equal(repeated.replayed,true);assert.equal(f.calls.length,1);assert.equal(f.items.size,1);
  assert.equal(f.items.get(project.id)?.title,'Owner title');assert.equal(f.items.get(project.id)?.nextAction,'Owner next step');
  const again=await f.connector.connect(origin,[f.entries[0].id],randomUUID());assert.equal(again.alreadyConnected,1);assert.equal(again.connected,0);assert.equal(f.calls.length,1);
});
test('a lost success response is recovered with receipt lookup and never a second create',async()=>{
  const f=await fixture();let lost=true;
  const connector=createCatalogConnector({...f.deps,remote:async(...args)=>{const receipt=await f.remote(...args);if(!args[2]&&lost){lost=false;throw new Error('Synthetic lost response');}return receipt;}});
  const id=randomUUID(),first=await connector.connect(origin,[f.entries[0].id],id);assert.equal(first.uncertain,1);assert.equal(first.connected,0);assert.equal(f.items.size,1);
  assert.equal((await getCatalogState(origin)).entries[0].daybookProjectId,null);
  closeDatabase();const retry=await connector.connect(origin,[f.entries[0].id],id);assert.equal(retry.connected,1);assert.equal(retry.uncertain,0);assert.deepEqual(f.calls.map(call=>call.check),[false,true]);
});
test('an uncertain request with no receipt checks first and retries its identical payload',async()=>{
  const f=await fixture();let fail=true;const attempted:ActionRequest[]=[];
  const connector=createCatalogConnector({...f.deps,remote:async(...args)=>{attempted.push(structuredClone(args[1]));if(!args[2]&&fail){fail=false;throw new Error('Before send');}return f.remote(...args);}});
  const id=randomUUID();await connector.connect(origin,[f.entries[0].id],id);const retried=await connector.connect(origin,[f.entries[0].id],id);
  assert.equal(retried.connected,1);assert.deepEqual(f.calls.map(call=>call.check),[true,false]);assert.deepEqual(attempted[0],attempted.at(-1));
});
test('different request IDs cannot bypass an unresolved reservation, while duplicate requests use one lease',async()=>{
  const f=await fixture();let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const connector=createCatalogConnector({...f.deps,remote:async(...args)=>{await gate;return f.remote(...args);}});
  const id=randomUUID(),running=connector.connect(origin,[f.entries[0].id],id);
  for(let i=0;i<30;i++){if(Number((await (await db()).execute("SELECT COUNT(*) AS n FROM ash_catalog_batches WHERE status='saving'")).rows[0].n))break;await new Promise(resolve=>setTimeout(resolve,5));}
  const repeat=await connector.connect(origin,[f.entries[0].id],id);assert.equal(repeat.uncertain,1);assert.equal(repeat.complete,false);
  await assert.rejects(()=>connector.connect(origin,[f.entries[0].id],randomUUID()),/earlier request/);
  release();assert.equal((await running).connected,1);assert.equal(f.calls.length,1);
});
test('request reuse with changed scope or entries is rejected before provider access',async()=>{
  const f=await fixture(2),id=randomUUID();await f.connector.connect(origin,[f.entries[0].id],id);
  await assert.rejects(()=>f.connector.connect(origin,[f.entries[1].id],id),/different choice/);
  f.setOrigin('https://other.test');await assert.rejects(()=>f.connector.connect(origin,[f.entries[0].id],id),/matching saved Daybook/);assert.equal(f.calls.length,1);
});
test('review uses canonical concurrency and exact replay never reverts a newer owner choice',async()=>{
  const f=await fixture();await f.connector.connect(origin,[f.entries[0].id],randomUUID());let entry=(await getCatalogState(origin)).entries[0];
  const firstId=randomUUID(),first=await f.connector.review(origin,entry.id,'active',firstId,entry.revision);assert.equal(first.uncertain,false);assert.ok(first.entry.reviewedAt);
  assert.equal([...f.items.values()][0].status,'open');entry=first.entry;
  const second=await f.connector.review(origin,entry.id,'parked',randomUUID(),entry.revision);assert.equal([...f.items.values()][0].status,'someday');
  const before=f.calls.length,replayed=await f.connector.review(origin,entry.id,'active',firstId,first.entry.revision-1);
  assert.equal(replayed.replayed,true);assert.equal(f.calls.length,before);assert.equal([...f.items.values()][0].status,'someday');assert.equal(replayed.entry.reviewedAt,second.entry.reviewedAt);
});
test('a rejected review keeps its facts unconfirmed and releases its reservation for a fresh choice',async()=>{
  const f=await fixture();await f.connector.connect(origin,[f.entries[0].id],randomUUID());const entry=(await getCatalogState(origin)).entries[0];
  const bad=createCatalogConnector({...f.deps,remote:async()=>{throw new CatalogRemoteError(409);}});
  const rejected=await bad.review(origin,entry.id,'active',randomUUID(),entry.revision);assert.equal(rejected.uncertain,false);assert.ok(rejected.error);assert.equal(rejected.entry.reviewedAt,null);
  const good=await f.connector.review(origin,entry.id,'active',randomUUID(),entry.revision);assert.equal(good.error,null);assert.ok(good.entry.reviewedAt);
});
test('receipt validation rejects wrong IDs, changed values, missing entries and malformed records',async()=>{
  const f=await fixture();await f.connector.connect(origin,[f.entries[0].id],randomUUID());const call=f.calls[0],receipt=f.receipts.get(call.request.requestId)!;
  assert.throws(()=>validateCatalogReceipt({...receipt,requestId:randomUUID()},call.request));
  assert.throws(()=>validateCatalogReceipt({...receipt,items:[{...receipt.items[0],title:'Unexpected title'}]},call.request));
  assert.throws(()=>validateCatalogReceipt({...receipt,items:[]},call.request));
  assert.throws(()=>validateCatalogReceipt({...receipt,items:[{id:receipt.items[0].id}]},call.request));
});
test('folders, unavailable entries and identity conflicts cannot create canonical projects',async()=>{
  const f=await fixture();const row=f.entries[0];
  for(const patch of [{kind:'folder'},{available:false}]){
    await (await db()).execute({sql:'UPDATE ash_catalog_entries SET payload=? WHERE id=?',args:[JSON.stringify({...row,...patch,id:undefined,revision:undefined,daybookProjectId:undefined,connectedAt:undefined,importedUpdatedAt:undefined,reviewedAt:undefined,lastSeenAt:undefined,sourceMissing:undefined,conflict:undefined}),row.id]});
    await assert.rejects(()=>f.connector.connect(origin,[row.id],randomUUID()),/Only available/);
  }
  assert.equal(f.calls.length,0);
});
test('a definitive rejected import retains its canonical IDs for a fresh accepted request',async()=>{
  const f=await fixture(),requests:ActionRequest[]=[];
  const rejected=createCatalogConnector({...f.deps,remote:async(_origin,request)=>{requests.push(request);throw new CatalogRemoteError(400);}});
  const result=await rejected.connect(origin,[f.entries[0].id],randomUUID());assert.equal(result.failed,1);assert.equal(result.complete,true);
  assert.equal((await getCatalogState(origin)).entries[0].daybookProjectId,null);
  const saved=await f.connector.connect(origin,[f.entries[0].id],randomUUID());assert.equal(saved.connected,1);
  assert.equal(f.calls[0].request.actions[0].id,requests[0].actions[0].id);
});
test('the default transport uses the scoped private writer and disables redirects',async()=>{
  const f=await fixture(),calls:{url:string;init:RequestInit}[]=[];
  const environment:NodeJS.ProcessEnv={NODE_ENV:'development',APP_URL:'http://127.0.0.1:3048',ASH_CATALOG_ENABLED:'1',ASH_DAYBOOK_ACTIONS:'1',DAYBOOK_SOURCE_URL:origin,DAYBOOK_ACTION_TOKEN_FILE:join(directory,'synthetic-token')};
  const connector=createCatalogConnector({...f.deps,remote:undefined,env:()=>environment,readToken:async()=>`ashw_${'x'.repeat(43)}`,
    fetch:async(url,init)=>{calls.push({url:String(url),init:init!});const request=JSON.parse(String(init?.body)) as ActionRequest;
      return Response.json(await f.remote(origin,request,false));}});
  const result=await connector.connect(origin,[f.entries[0].id],randomUUID());assert.equal(result.connected,1);
  assert.equal(calls[0].url,`${origin}/api/desktop/actions`);assert.equal(calls[0].init.redirect,'error');assert.equal(calls[0].init.cache,'no-store');
  assert.equal((calls[0].init.headers as Record<string,string>).Origin,undefined);assert.equal(calls[0].init.method,'POST');
  environment.APP_URL='https://public.example.test';
  await assert.rejects(()=>connector.connect(origin,[f.entries[0].id],randomUUID()),/needs attention/);assert.equal(calls.length,1);
});
test('oversized transport receipts remain unconfirmed without exposing provider content',async()=>{
  const f=await fixture();
  const connector=createCatalogConnector({...f.deps,remote:undefined,
    env:()=>({NODE_ENV:'development',APP_URL:'http://127.0.0.1:3048',ASH_CATALOG_ENABLED:'1',ASH_DAYBOOK_ACTIONS:'1',DAYBOOK_SOURCE_URL:origin,DAYBOOK_ACTION_TOKEN_FILE:join(directory,'synthetic-token')}),
    readToken:async()=>`ashw_${'x'.repeat(43)}`,fetch:async()=>new Response('private-provider-content',{headers:{'content-length':String(8*1024*1024)}})});
  const result=await connector.connect(origin,[f.entries[0].id],randomUUID());assert.equal(result.uncertain,1);assert.equal(result.complete,false);
  assert.equal((await getCatalogState(origin)).entries[0].daybookProjectId,null);assert.doesNotMatch(result.errors.join(' '),/private-provider-content/);
});
