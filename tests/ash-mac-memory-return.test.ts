import {after,beforeEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ashMacMemoryReturnEnabled,createAshMacMemoryReturn,ASH_MAC_RETURN_INTERVAL_MS} from '../src/lib/ash-mac-memory-return';
import {createAshMacMemoryReturnWorker} from '../src/lib/ash-mac-memory-return-auto';
import {getAshMacMemoryView,setAshMacMemoryForgotten} from '../src/lib/ash-mac-memory-store';
import {buildAshMemoryContext,exportAshMemorySnapshot} from '../src/lib/ash-memory';
import {closeDatabase,db,itemSchema} from '../src/lib/store';
import type {DaybookSourceState} from '../src/lib/daybook-source';
import type {AshMacMemorySnapshot} from '../src/lib/ash-mac-memory-schema';
const original={...process.env},directory=mkdtempSync(join(tmpdir(),'ash-mac-return-'));
const origin='https://synthetic.example.test';
let now:number,settings:NodeJS.ProcessEnv,snapshot:AshMacMemorySnapshot,fetches:number;
const iso=()=>new Date(now).toISOString();
const project={...itemSchema.parse({kind:'project',title:'Synthetic project'}),id:randomUUID(),createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
function source():DaybookSourceState {return {configured:true,sourceOrigin:origin,fetchedAt:iso(),generatedAt:iso(),lastAttemptAt:null,lastError:null,refreshing:false,stale:false,
  snapshot:{formatVersion:1,generatedAt:iso(),source:{id:'daybook',origin},items:[project],settings:{displayName:'Synthetic',timezone:'UTC'},calendar:{events:[],staleAccounts:[]},health:{accounts:[],automatic:null}}};}
type Dependencies=NonNullable<Parameters<typeof createAshMacMemoryReturn>[0]>;
function service(patch:Dependencies={}) {return createAshMacMemoryReturn({env:()=>settings,now:()=>now,source:async()=>source(),fetch:async()=>{fetches++;return {...snapshot,generatedAt:iso()};},...patch});}
const scope=()=>({sourceOrigin:origin,installationId:settings.ASH_MAC_MEMORY_INSTALLATION_ID!});
beforeEach(()=>{
  closeDatabase();now=Date.now();fetches=0;
  Object.assign(process.env,{NODE_ENV:'development',DATABASE_URL:`file:${join(directory,randomUUID()+'.db').replaceAll('\\','/')}`});
  delete process.env.VERCEL;delete process.env.DATABASE_AUTH_TOKEN;delete process.env.TURSO_AUTH_TOKEN;
  settings={NODE_ENV:'development',APP_URL:'http://127.0.0.1:3048',ASH_MAC_MEMORY_RETURN:'1',ASH_MAC_MEMORY_SOURCE_ORIGIN:origin,ASH_MAC_MEMORY_INSTALLATION_ID:randomUUID(),ASH_MAC_SSH_BINARY:join(directory,'ssh')};
  snapshot={formatVersion:1,...scope(),generatedAt:iso(),complete:true,records:[{id:randomUUID(),kind:'background_run',title:'Synthetic overnight check',text:'The synthetic orchard badge is silver pine.',occurredAt:iso(),updatedAt:iso(),outcome:'succeeded',sourceLabel:'Background result'}],coverage:{memoryFiles:0,backgroundRuns:1}};
});
after(async()=>{closeDatabase();for(const key of Object.keys(process.env)){if(!(key in original))delete process.env[key];}Object.assign(process.env,original);await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
test('disabled, hosted and unpinned configurations never fetch private memory',async()=>{
  settings.ASH_MAC_MEMORY_RETURN='0';await service().tick();assert.equal((await service().status()).state,'disabled');
  const invalid:Partial<NodeJS.ProcessEnv>[]=[{NODE_ENV:'production'},{VERCEL:'1'},{APP_URL:'https://public.example'},{ASH_MAC_MEMORY_INSTALLATION_ID:'wrong'},{ASH_MAC_SSH_BINARY:'relative'}];
  for(const patch of invalid){
    const config={...settings,ASH_MAC_MEMORY_RETURN:'1',...patch};assert.equal(ashMacMemoryReturnEnabled(config),false);await assert.rejects(service({env:()=>config}).tick());
  }assert.equal(fetches,0);await assert.rejects(service().tick('other'),/Unknown owner/);
});
test('natural ticks import once, wait five minutes, and preserve a forgotten source across edits',async()=>{
  const engine=service();await engine.status();assert.equal(fetches,0);await engine.tick();assert.equal((await engine.status()).state,'current');
  await setAshMacMemoryForgotten({...scope(),id:snapshot.records[0].id,expectedControlRevision:0,forgotten:true});
  await engine.tick();assert.equal(fetches,1);now+=ASH_MAC_RETURN_INTERVAL_MS;
  snapshot.records[0].text='Changed synthetic orchard badge.';snapshot.records[0].updatedAt=iso();await engine.tick();assert.equal(fetches,2);
  assert.equal((await getAshMacMemoryView({...scope()})).records.length,0);
  const records=(await getAshMacMemoryView({...scope(),includeForgotten:true})).records;
  assert.equal(records.length,1);assert.equal(records[0].revision,2);assert.equal(records[0].forgotten,true);
});
test('partial, wrong identity, old or invalid exports never replace a valid copy',async()=>{
  await service().tick();const success=(await service().status()).lastSuccessAt;
  for(const patch of [{complete:false},{installationId:randomUUID()},{sourceOrigin:'https://other.example'},
    {generatedAt:new Date(now-6*60_000).toISOString()},{coverage:{memoryFiles:0,backgroundRuns:2}}]){
    now+=ASH_MAC_RETURN_INTERVAL_MS;await service({fetch:async()=>({...snapshot,generatedAt:iso(),...patch})}).tick();
    assert.equal((await service().status()).state,'error');assert.equal((await service().status()).lastSuccessAt,success);
    assert.equal((await getAshMacMemoryView(scope())).records.length,1);
  }
});
test('transport failure is sanitized, retried after restart, and old records stay available',async()=>{
  await service().tick();now+=ASH_MAC_RETURN_INTERVAL_MS;
  await service({fetch:async()=>{fetches++;throw new Error('Private credential and report text');}}).tick();
  assert.doesNotMatch(JSON.stringify(await service().status()),/credential|report text/);assert.equal((await getAshMacMemoryView(scope())).records.length,1);
  closeDatabase();await service().tick();assert.equal(fetches,2);now+=30_000;await service().tick();assert.equal(fetches,3);assert.equal((await service().status()).state,'current');
});
test('overlapping workers share a lease and a source switch in flight prevents import',async()=>{
  let resolve!:(value:unknown)=>void,started!:(value?:unknown)=>void;
  const ready=new Promise(yes=>{started=yes;}),pending=new Promise(yes=>{resolve=yes;});
  const first=service({fetch:async()=>{fetches++;started();return pending;}}).tick();await ready;
  await service().tick();assert.equal(fetches,1);settings.ASH_MAC_MEMORY_INSTALLATION_ID=randomUUID();resolve(snapshot);await first;
  assert.equal((await getAshMacMemoryView({sourceOrigin:origin,installationId:snapshot.installationId})).records.length,0);
});
test('worker starts immediately without a browser and never overlaps its own running tick',async()=>{
  let ticks=0,callback:(()=>void)|undefined,release!:()=>void;
  const pending=new Promise<void>(yes=>{release=yes;});
  const worker=createAshMacMemoryReturnWorker({enabled:()=>true,tick:async()=>{ticks++;await pending;},schedule:fn=>{callback=fn;return {};},clear:()=>{callback=undefined;}});
  worker.start();callback!();assert.equal(ticks,1);release();await worker.runNow();worker.stop();assert.equal(callback,undefined);
});
test('Mac recall reaches shared chat context, is quoted as unverified, and never echoes into outward export',async()=>{
  Object.assign(process.env,settings);await service().tick();
  const result=await buildAshMemoryContext({sourceOrigin:origin,projects:[project],query:'orchard badge'});
  assert.match(result.text,/silver pine/);assert.match(result.text,/reported only; not owner-confirmed/);assert.deepEqual(result.macSourceIds,[snapshot.records[0].id]);
  const outward=await exportAshMemorySnapshot({sourceOrigin:origin,projects:[project],sourceGeneratedAt:iso(),sourceFetchedAt:iso()});
  assert.doesNotMatch(outward.serialized,/silver pine|mac_reference/);
  await setAshMacMemoryForgotten({...scope(),id:snapshot.records[0].id,expectedControlRevision:0,forgotten:true});
  assert.doesNotMatch((await buildAshMemoryContext({sourceOrigin:origin,projects:[project],query:'orchard badge'})).text,/silver pine/);
  delete process.env.ASH_MAC_MEMORY_RETURN;
});
