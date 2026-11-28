import {after,before,beforeEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createAshCatalog,createAshCatalogHandlers,ashCatalogEnabled,CATALOG_REFRESH_INTERVAL_MS} from '../src/lib/ash-catalog';
import {applyCatalogObservation,getCatalogState} from '../src/lib/ash-catalog-store';
import {sessionCookie,setupOwner} from '../src/lib/auth';
import {closeDatabase,db,itemSchema} from '../src/lib/store';
import type {DaybookSourceState} from '../src/lib/daybook-source';
import type {CatalogObservation} from '../src/lib/ash-catalog-types';

const directory=mkdtempSync(join(tmpdir(),'ash-catalog-service-')),original={...process.env};
const app='http://localhost:3047',origin='https://catalog-service.example.test';
const stamp='2026-10-22T22:00:00.000Z';let cookie:string;
const obs=():CatalogObservation=>({formatVersion:1,observedAt:stamp,sources:[{key:'studio',state:'current',count:1,observedAt:stamp,coverage:'Fixture',error:null}],chats:[],entries:[{
 sourceKeys:['studio:service'],title:'Source title',kind:'project',paths:[],links:[],summary:'Historical evidence',sourceUpdatedAt:null,reportedStatus:null,aliases:[],available:true}]});
function req(method:string,body?:unknown,anonymous=false,from=app,query='?sourceOrigin='+encodeURIComponent(origin)){
 return new Request(app+'/api/daybook/catalog'+query,{method,headers:{...(anonymous?{}:{Cookie:cookie}),...(method==='GET'?{}:{Origin:from,'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
}
async function fixture(){
 const saved=await applyCatalogObservation(origin,obs());const project={...itemSchema.parse({kind:'project',title:'Owner title',source:'ash',status:'someday'}),id:randomUUID(),createdAt:stamp,updatedAt:stamp};
 await (await db()).execute({sql:'UPDATE ash_catalog_entries SET daybook_project_id=? WHERE id=?',args:[project.id,saved.entries[0].id]});
 const state:DaybookSourceState={configured:true,sourceOrigin:origin,fetchedAt:stamp,generatedAt:stamp,lastAttemptAt:null,lastError:null,refreshing:false,stale:false,
  snapshot:{formatVersion:1,generatedAt:stamp,source:{id:'daybook',origin},items:[project],settings:{displayName:'Test',timezone:'America/Los_Angeles'},calendar:{events:[],staleAccounts:[]},health:{accounts:[],automatic:null}}};
 const environment:NodeJS.ProcessEnv={APP_URL:app,NODE_ENV:'development',ASH_CATALOG_ENABLED:'1'};
 return {state,project,environment,source:async()=>state};
}
before(async()=>{Object.assign(process.env,{NODE_ENV:'development',APP_URL:app,DATABASE_URL:`file:${join(directory,'test.db').replaceAll('\\','/')}`,SESSION_SECRET:'synthetic-catalog-session-secret-at-least32',SETUP_TOKEN:'synthetic-catalog-setup-token'});delete process.env.VERCEL;delete process.env.DATABASE_AUTH_TOKEN;delete process.env.TURSO_AUTH_TOKEN;cookie=sessionCookie(await setupOwner(process.env.SETUP_TOKEN!,'synthetic-catalog-password'));});
after(async()=>{closeDatabase();for(const key of Object.keys(process.env))if(!(key in original))delete process.env[key];Object.assign(process.env,original);assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep));await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
beforeEach(async()=>{await getCatalogState(origin);await (await db()).batch(['DELETE FROM ash_catalog_keys','DELETE FROM ash_catalog_entries','DELETE FROM ash_catalog_chats','DELETE FROM ash_catalog_state'],'write');});

test('catalog is local-only and authenticates before reading or opening anything',async()=>{
 for(const env of [{},{APP_URL:'https://remote.test',ASH_CATALOG_ENABLED:'1'},{APP_URL:app,ASH_CATALOG_ENABLED:'1',VERCEL:'1'},{APP_URL:app,ASH_CATALOG_ENABLED:'1',NODE_ENV:'production'}] as NodeJS.ProcessEnv[])assert.equal(ashCatalogEnabled(env),false);
 let calls=0;const forbidden=async()=>{calls++;throw Error('Private');};const api=createAshCatalogHandlers({view:forbidden,refresh:forbidden,tick:forbidden,mutate:forbidden},forbidden);
 assert.equal((await api.GET(req('GET',undefined,true))).status,401);
 assert.equal((await api.POST(req('POST',{},true))).status,401);
 assert.equal((await api.OPEN(req('POST',{},false,'https://elsewhere.test'))).status,403);
 assert.equal((await api.POST(req('POST',{},false,'https://elsewhere.test'))).status,403);assert.equal(calls,0);
});
test('view uses canonical owner choices to resolve holding status and rejects switched origins',async()=>{
 const f=await fixture(),service=createAshCatalog({env:()=>f.environment,source:f.source});
 assert.equal((await service.view(origin)).counts.needsReview,1);
 f.project.status='open';const view=await service.view(origin);assert.equal(view.counts.needsReview,0);assert.equal(view.entries[0].projectStatus,'open');assert.equal(f.project.title,'Owner title');
 f.state.sourceOrigin='https://different.test';await assert.rejects(()=>service.view(origin),/connection changed/);
});
test('automatic checking waits for its interval and never connects projects',async()=>{
 const f=await fixture();let time=Date.parse(stamp)+1000,discoveries=0,connections=0;
 const service=createAshCatalog({env:()=>f.environment,now:()=>time,source:f.source,discover:async()=>{discoveries++;return {...obs(),observedAt:new Date(time).toISOString()};},connect:async()=>{connections++;throw Error('No writes');}});
 await service.tick();assert.equal(discoveries,0);time+=CATALOG_REFRESH_INTERVAL_MS;await service.tick();assert.equal(discoveries,1);assert.equal(connections,0);
});
test('Mac catalog discovery disabled retains saved views and declines both automatic and manual checks',async()=>{
 const f=await fixture();f.environment.ASH_DATA_HOST='mac';f.environment.ASH_CATALOG_DISCOVERY_ENABLED='0';
 let discovery=0,applies=0,writeRefresh=0;
 const service=createAshCatalog({env:()=>f.environment,now:()=>Date.parse(stamp)+CATALOG_REFRESH_INTERVAL_MS+1,source:f.source,
  discover:async()=>{discovery++;return obs();},apply:async(...args)=>{applies++;return applyCatalogObservation(...args);},
  setRefresh:async()=>{writeRefresh++;throw Error('Should not write refresh state');}});
 const before=await getCatalogState(origin),view=await service.view(origin);
 assert.equal(view.enabled,true);assert.equal(view.automatic,false);assert.equal(view.refreshing,false);assert.equal(view.nextRefreshAt,null);
 assert.equal(view.counts.connected,1);assert.equal(view.entries[0].summary,'Historical evidence');assert.match(view.lastError??'',/PC discovery is unavailable/i);
 await service.tick();await assert.rejects(()=>service.refresh(origin),/PC discovery is unavailable/i);
 const requestId=randomUUID(),response=await createAshCatalogHandlers(service).POST(req('POST',{action:'refresh',sourceOrigin:origin,requestId}));
 assert.equal(response.status,200);const reply=await response.json();assert.equal(reply.requestId,requestId);assert.equal(reply.status,'failed');assert.match(reply.message,/PC discovery is unavailable/i);
 assert.equal(discovery,0);assert.equal(applies,0);assert.equal(writeRefresh,0);assert.deepEqual(await getCatalogState(origin),before);
});
test('disabling discovery during a source read preserves its previous observation',async()=>{
 const f=await fixture();let release!:()=>void,started!:()=>void,applies=0;const gate=new Promise<void>(resolve=>release=resolve),ready=new Promise<void>(resolve=>started=resolve);
 const service=createAshCatalog({env:()=>f.environment,source:f.source,discover:async()=>{started();await gate;return obs();},apply:async(...args)=>{applies++;return applyCatalogObservation(...args);}});
 const pending=service.refresh(origin);await ready;f.environment.ASH_CATALOG_DISCOVERY_ENABLED='0';release();
 await assert.rejects(pending,/PC discovery is unavailable/i);assert.equal(applies,0);
 assert.equal((await getCatalogState(origin)).entries[0].summary,'Historical evidence');
});
test('failed refresh preserves last good metadata and records a sanitized error',async()=>{
 const f=await fixture();const service=createAshCatalog({env:()=>f.environment,source:f.source,discover:async()=>{throw Error('private content must not become status');}});
 const before=await getCatalogState(origin);await assert.rejects(()=>service.refresh(origin));const after=await getCatalogState(origin);
 assert.deepEqual(after.entries,before.entries);assert.equal(after.refreshing,false);assert.doesNotMatch(after.lastError!,/private content/);
});
test('refresh is single flight and a source switch prevents publishing the read',async()=>{
 const f=await fixture();let release!:()=>void,calls=0,applies=0;const gate=new Promise<void>(resolve=>release=resolve);
 const service=createAshCatalog({env:()=>f.environment,source:f.source,discover:async()=>{calls++;await gate;return obs();},apply:async(...args)=>{applies++;return applyCatalogObservation(...args);}});
 const first=service.refresh(origin),second=service.refresh(origin);await new Promise(resolve=>setTimeout(resolve,25));f.state.sourceOrigin='https://changed.test';release();
 const results=await Promise.allSettled([first,second]);assert.ok(results.every(result=>result.status==='rejected'));assert.equal(calls,1);assert.equal(applies,0);
});
test('HTTP rejects extra scope fields and preserves pending connection outcomes',async()=>{
 const f=await fixture(),service=createAshCatalog({env:()=>f.environment,source:f.source,connect:async(_origin,_ids,requestId)=>({requestId,replayed:true,complete:false,connected:0,alreadyConnected:0,heldForReview:0,uncertain:0,failed:0,errors:[]})});
 const api=createAshCatalogHandlers(service);assert.equal((await api.GET(req('GET',undefined,false,app,'?sourceOrigin='+encodeURIComponent(origin)+'&owner=other'))).status,400);
 const body={action:'connect',sourceOrigin:origin,entryIds:[randomUUID()],requestId:randomUUID()};
 assert.equal((await api.POST(req('POST',{...body,owner:'other'}))).status,400);
 const response=await api.POST(req('POST',body));assert.equal(response.status,200);assert.equal((await response.json()).status,'pending');assert.equal(response.headers.get('cache-control'),'no-store, private');
});
test('a definitively rejected review is failed instead of claiming completion',async()=>{
 const f=await fixture(),entry=(await getCatalogState(origin)).entries[0];
 const service=createAshCatalog({env:()=>f.environment,source:f.source,refreshSource:async()=>f.state,
  review:async()=>({entry,replayed:false,uncertain:false,error:'The saved project changed before this review was applied.'})});
 const result=await service.mutate({action:'review',sourceOrigin:origin,entryId:entry.id,requestId:randomUUID(),review:'active',expectedRevision:entry.revision});
 assert.equal(result.status,'failed');assert.equal(entry.reviewedAt,null);
});
test('separate service instances sharing the worker coordination discover only once',async()=>{
 const f=await fixture();let release!:()=>void,calls=0;const gate=new Promise<void>(resolve=>release=resolve);
 const coordination={running:null},dependencies={env:()=>f.environment,source:f.source,coordination,discover:async()=>{calls++;await gate;return obs();}};
 const first=createAshCatalog(dependencies).refresh(origin),second=createAshCatalog(dependencies).refresh(origin);
 await new Promise(resolve=>setTimeout(resolve,25));release();await Promise.all([first,second]);assert.equal(calls,1);
});
