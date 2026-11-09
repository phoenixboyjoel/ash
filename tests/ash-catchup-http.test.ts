import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createAshCatchUpHandlers} from '../src/lib/ash-catchup-http';
import {applyAshMacMemorySnapshot,getAshMacMemoryView} from '../src/lib/ash-mac-memory-store';
import {sessionCookie,setupOwner} from '../src/lib/auth';
import {closeDatabase,db} from '../src/lib/store';
import type {DaybookSourceState} from '../src/lib/daybook-source';
import type {AshMacReturnStatus} from '../src/lib/ash-mac-memory-return';
const original={...process.env},directory=mkdtempSync(join(tmpdir(),'ash-catchup-http-'));
const origin='https://catchup.example.test',app='http://localhost:3047',installationId=randomUUID();
const scope={sourceOrigin:origin,installationId},stamp='2026-10-22T21:00:00.000Z';
let cookie:string;
const env=():NodeJS.ProcessEnv=>({APP_URL:app,NODE_ENV:'development',ASH_MAC_MEMORY_RETURN:'1',ASH_MAC_MEMORY_SOURCE_ORIGIN:origin,
  ASH_MAC_MEMORY_INSTALLATION_ID:installationId,ASH_MAC_SSH_BINARY:join(directory,'never-launched-ssh')});
const source=async():Promise<DaybookSourceState>=>({configured:true,sourceOrigin:origin,generatedAt:stamp,fetchedAt:stamp,lastAttemptAt:null,lastError:null,refreshing:false,stale:false,
  snapshot:{formatVersion:1,generatedAt:stamp,source:{id:'daybook',origin},items:[],settings:{displayName:'Synthetic',timezone:'UTC'},calendar:{events:[],staleAccounts:[]},health:{accounts:[],automatic:null}}});
const status=async():Promise<AshMacReturnStatus>=>({enabled:true,state:'current',lastAttemptAt:stamp,lastSuccessAt:stamp,nextAttemptAt:stamp});
const handlers=()=>createAshCatchUpHandlers({env,source,status,now:()=>Date.parse(stamp)});
const body=(id=randomUUID())=>({...scope,id,requestId:randomUUID(),expectedRevision:1,expectedReviewRevision:0,action:'review'});
function req(method:string,body?:unknown,options:{anonymous?:boolean;origin?:string;query?:string}={}) {
  return new Request(`${app}/api/daybook/memory/catch-up${options.query??'?sourceOrigin='+encodeURIComponent(origin)}`,{method,
    headers:{...(options.anonymous?{}:{Cookie:cookie}),...(method==='GET'?{}:{Origin:options.origin??app,'Content-Type':'application/json'})},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
}
before(async()=>{
  Object.assign(process.env,{NODE_ENV:'development',APP_URL:app,DATABASE_URL:`file:${join(directory,'test.db').replaceAll('\\','/')}`,
    SESSION_SECRET:'synthetic-catchup-test-session-secret-at-least-32-chars',SETUP_TOKEN:'synthetic-catchup-setup-token'});
  delete process.env.VERCEL;delete process.env.DATABASE_AUTH_TOKEN;delete process.env.TURSO_AUTH_TOKEN;
  cookie=sessionCookie(await setupOwner(process.env.SETUP_TOKEN!,'synthetic-catchup-password'));
});
after(async()=>{closeDatabase();for(const key of Object.keys(process.env))if(!(key in original))delete process.env[key];Object.assign(process.env,original);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep));await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});});
test('auth and origin guards precede all private source and review access',async()=>{
  let calls=0;const forbidden=async()=>{calls++;throw new Error('Private access should not happen');};
  const api=createAshCatchUpHandlers({env,source:forbidden,view:forbidden,change:forbidden,status:forbidden});
  assert.equal((await api.GET(req('GET',undefined,{anonymous:true}))).status,401);
  assert.equal((await api.PATCH(req('PATCH',body(),{anonymous:true}))).status,401);
  assert.equal((await api.PATCH(req('PATCH',body(),{origin:'https://other.example'}))).status,403);assert.equal(calls,0);
});
test('strict inputs reject hidden state, arbitrary snooze dates and missing revisions',async()=>{
  const api=handlers();
  for(const patch of [{...body(),owner:'other'},{...body(),snoozedUntil:'2099-01-01'},
    {...body(),expectedRevision:undefined},{...body(),requestId:'bad'},{...body(),action:'forget'}])assert.equal((await api.PATCH(req('PATCH',patch))).status,400);
  for(const query of ['?sourceOrigin='+encodeURIComponent(origin)+'&filter=pending&filter=reviewed','?sourceOrigin='+encodeURIComponent(origin)+'&owner=other',
    '?sourceOrigin='+encodeURIComponent(origin)+'&offset=-1','?sourceOrigin='+encodeURIComponent(origin)+'&category=anything','?filter=pending'])
    assert.equal((await api.GET(req('GET',undefined,{query}))).status,400);
});
test('disabled, hosted, wrong installation and changed source cannot make reviews',async()=>{
  let writes=0;const change=async()=>{writes++;throw new Error('Unexpected write');};
  const disabled=createAshCatchUpHandlers({env:()=>({...env(),ASH_MAC_MEMORY_RETURN:'0'}),source,status,change});
  assert.equal((await (await disabled.GET(req('GET'))).json()).available,false);
  assert.equal((await disabled.PATCH(req('PATCH',body()))).status,503);
  const invalid:Partial<NodeJS.ProcessEnv>[]=[{NODE_ENV:'production'},{VERCEL:'1'},{APP_URL:'https://public.example'},{ASH_MAC_MEMORY_INSTALLATION_ID:'bad'}];
  for(const patch of invalid){const api=createAshCatchUpHandlers({env:()=>({...env(),...patch}),source,status,change});assert.equal((await api.GET(req('GET'))).status,503);}
  const api=createAshCatchUpHandlers({env,source,status,change});
  assert.equal((await api.PATCH(req('PATCH',{...body(),installationId:randomUUID()}))).status,409);
  assert.equal((await api.PATCH(req('PATCH',{...body(),sourceOrigin:'https://other.example'}))).status,409);
  const changed=createAshCatchUpHandlers({env,source:async()=>({...await source(),sourceOrigin:'https://other.example'}),status,change});
  assert.equal((await changed.PATCH(req('PATCH',body()))).status,409);assert.equal(writes,0);
});
test('GET does not acknowledge or change source content; review and undo are explicit, durable and idempotent',async()=>{
  const id=randomUUID();await applyAshMacMemorySnapshot({formatVersion:1,...scope,generatedAt:stamp,complete:true,
    records:[{id,kind:'background_run',title:'Synthetic background report',text:'Reported suggestion only.',occurredAt:stamp,updatedAt:stamp,outcome:'succeeded',sourceLabel:'Mac background work'}],coverage:{memoryFiles:0,backgroundRuns:1}});
  const api=handlers(),response=await api.GET(req('GET')),initial=await response.json();
  assert.equal(response.headers.get('cache-control'),'no-store, private');assert.equal(initial.counts.pending,1);assert.equal(initial.groups[0].records[0].reviewRevision,0);
  const nativeBefore=(await (await db()).execute('SELECT * FROM ash_mac_memory_records')).rows;
  const again=await (await api.GET(req('GET'))).json();assert.equal(again.counts.pending,1);
  const change=body(id);assert.equal((await api.PATCH(req('PATCH',change))).status,200);assert.equal((await (await api.GET(req('GET'))).json()).counts.pending,0);
  assert.equal((await getAshMacMemoryView(scope)).records.length,1);
  const restore={...change,requestId:randomUUID(),action:'restore',expectedReviewRevision:1};assert.equal((await api.PATCH(req('PATCH',restore))).status,200);
  const replay=await (await api.PATCH(req('PATCH',change))).json();assert.equal(replay.replayed,true);assert.equal((await (await api.GET(req('GET'))).json()).counts.pending,1);
  closeDatabase();assert.equal((await (await handlers().GET(req('GET'))).json()).counts.pending,1);
  assert.deepEqual((await (await db()).execute('SELECT * FROM ash_mac_memory_records')).rows,nativeBefore);
});

test('connection changes during source lookup cannot read or mutate the previous installation',async()=>{
  for(const replacement of [{ASH_MAC_MEMORY_INSTALLATION_ID:randomUUID()},{ASH_MAC_MEMORY_RETURN:'0'},{ASH_MAC_MEMORY_SOURCE_ORIGIN:'https://changed.example.test'}]){
    for(const method of ['GET','PATCH'] as const){
      let current=env(),reads=0,writes=0;
      const api=createAshCatchUpHandlers({env:()=>current,status,
        source:async()=>{current={...current,...replacement};return source();},
        view:async()=>{reads++;throw new Error('Old installation must not be read');},
        change:async()=>{writes++;throw new Error('Old installation must not be mutated');}});
      const response=method==='GET'?await api.GET(req('GET')):await api.PATCH(req('PATCH',body()));
      assert.equal(response.status,409);assert.equal(reads,0);assert.equal(writes,0);
    }
  }
});
