import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createAshRevisit,createAshRevisitHandlers} from '../src/lib/ash-revisit';
import {ashHomeFolderDatabase} from '../src/lib/ash-home-folders';
import {createAshMacMemoryReturn} from '../src/lib/ash-mac-memory-return';
import {applyAshMacMemorySnapshot} from '../src/lib/ash-mac-memory-store';
import {sessionCookie,setupOwner} from '../src/lib/auth';
import {closeDatabase,db,itemSchema,OWNER_ID} from '../src/lib/store';
import type {DaybookSourceState,DaybookSourceStatus} from '../src/lib/daybook-source';
import type {RevisitCard} from '../src/lib/ash-revisit-types';

const original={...process.env},directory=mkdtempSync(join(tmpdir(),'ash-revisit-http-'));
const app='http://localhost:3047',origin='https://revisit.example.test';
const now=Date.parse('2026-10-22T22:00:00.000Z'),stamp=new Date(now).toISOString(),old='2026-09-20T12:00:00.000Z';
let cookie:string;
function req(method:string,body?:unknown,extra:{anonymous?:boolean;origin?:string;query?:string}={}){
  return new Request(app+'/api/daybook/revisit'+(extra.query??'?sourceOrigin='+encodeURIComponent(origin)),{method,
    headers:{...(extra.anonymous?{}:{Cookie:cookie}),...(method==='GET'?{}:{Origin:extra.origin??app,'Content-Type':'application/json'})},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
}
const change=(card:RevisitCard,action='snooze')=>({sourceOrigin:origin,target:card.target,expectedFingerprint:card.fingerprint,
  expectedRevision:card.control.revision,requestId:randomUUID(),action});
async function fixture(){
  const installationId=randomUUID();
  let settings:NodeJS.ProcessEnv={NODE_ENV:'development',APP_URL:app,ASH_MAC_MEMORY_RETURN:'1',ASH_MAC_MEMORY_SOURCE_ORIGIN:origin,
    ASH_MAC_MEMORY_INSTALLATION_ID:installationId,ASH_MAC_SSH_BINARY:join(directory,'never-launched-ssh')};
  const project={...itemSchema.parse({kind:'project',title:'Synthetic project',nextAction:'Open the saved outline',source:'app'}),id:randomUUID(),createdAt:old,updatedAt:old};
  const state:DaybookSourceState={configured:true,sourceOrigin:origin,generatedAt:stamp,fetchedAt:stamp,lastAttemptAt:null,lastError:null,refreshing:false,stale:false,
    snapshot:{formatVersion:1,generatedAt:stamp,source:{id:'daybook',origin},items:[project],settings:{displayName:'Synthetic',timezone:'America/Los_Angeles'},calendar:{events:[],staleAccounts:[]},health:{accounts:[],automatic:null}}};
  const records=Array.from({length:4},(_,index)=>({id:randomUUID(),kind:'memory_file' as const,title:'Same title is not a project identity',text:'Synthetic source only.',
    occurredAt:old,updatedAt:old,outcome:'saved' as const,sourceLabel:index<3?'Mac memory · Projects':'Mac memory · Preferences'}));
  const snapshot={formatVersion:1 as const,installationId,sourceOrigin:origin,generatedAt:stamp,complete:true as const,records,coverage:{memoryFiles:4,backgroundRuns:0}};
  const source=async()=>state;
  const sourceStatus=async():Promise<DaybookSourceStatus>=>{const {snapshot,...other}=state;return {...other,hasSnapshot:!!snapshot,
    automatic:{enabled:false,active:false,intervalMs:900000,nextRefreshAt:null,lastHeartbeatAt:null,paused:false}};};
  const env=()=>settings;
  await createAshMacMemoryReturn({env,now:()=>now,source,fetch:async()=>snapshot}).tick();
  const svc=createAshRevisit({env,now:()=>now,source,sourceStatus,activity:async()=>[]});
  return {svc,api:createAshRevisitHandlers(svc),state,source,sourceStatus,project,snapshot,env,
    setEnv:(patch:Partial<NodeJS.ProcessEnv>)=>{settings={...settings,...patch};}};
}
before(async()=>{
  Object.assign(process.env,{NODE_ENV:'development',APP_URL:app,DATABASE_URL:`file:${join(directory,'test.db').replaceAll('\\','/')}`,
    SESSION_SECRET:'synthetic-revisit-session-secret-at-least32-chars',SETUP_TOKEN:'synthetic-revisit-setup-token'});
  delete process.env.VERCEL;delete process.env.DATABASE_AUTH_TOKEN;delete process.env.TURSO_AUTH_TOKEN;
  cookie=sessionCookie(await setupOwner(process.env.SETUP_TOKEN!,'synthetic-revisit-password'));
});
after(async()=>{closeDatabase();for(const key of Object.keys(process.env))if(!(key in original))delete process.env[key];Object.assign(process.env,original);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep));await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});});

test('suggestion endpoint authenticates before reading and requires same-origin decisions',async()=>{
  let calls=0;const forbidden=async()=>{calls++;throw new Error('No private read');};
  const api=createAshRevisitHandlers({view:forbidden,change:forbidden});
  assert.equal((await api.GET(req('GET',undefined,{anonymous:true}))).status,401);
  assert.equal((await api.PATCH(req('PATCH',{}, {anonymous:true}))).status,401);
  assert.equal((await api.PATCH(req('PATCH',{}, {origin:'https://other.test'}))).status,403);assert.equal(calls,0);
});
test('queries and decisions reject unknown fields, arbitrary dates, bad targets and offsets',async()=>{
  const {api,svc}=await fixture(),card=(await svc.view(origin)).projects[0];
  for(const query of ['?sourceOrigin='+encodeURIComponent(origin)+'&filter=later&filter=suggested',
    '?sourceOrigin='+encodeURIComponent(origin)+'&projectOffset=-1','?sourceOrigin='+encodeURIComponent(origin)+'&owner=other'])
    assert.equal((await api.GET(req('GET',undefined,{query}))).status,400);
  for(const body of [{...change(card),until:'2099-01-01'},{...change(card),owner:'other'},
    {...change(card),target:{...card.target,installationId:randomUUID()}},{...change(card),action:'cadence',thresholdDays:999},
    {...change(card),expectedFingerprint:'bad'},{...change(card),requestId:'bad'}])assert.equal((await api.PATCH(req('PATCH',body))).status,400);
});
test('reads separate genuine projects from project-labelled Mac references and page without title merging or inference',async()=>{
  const {svc,api}=await fixture();
  const before=(await (await db()).execute('SELECT * FROM ash_mac_memory_return')).rows;
  const response=await api.GET(req('GET')),view=await response.json();
  assert.equal(response.headers.get('cache-control'),'no-store, private');assert.equal(view.available,true);
  assert.equal(view.projects.length,1);assert.equal(view.projects[0].projectId,view.projects[0].target.id);
  assert.equal(view.projectNotes.length,2);assert.equal(view.totalProjectNotes,3);assert.equal(view.moreProjectNotes,true);
  assert.equal(view.projectNotes[0].projectId,null);assert.equal(view.projectNotes[0].mode,'project_note');
  assert.notEqual(view.projectNotes[0].key,view.projectNotes[1].key);
  assert.equal((await svc.view(origin,'suggested',0,2)).projectNotes.length,1);
  assert.deepEqual((await (await db()).execute('SELECT * FROM ash_mac_memory_return')).rows,before);
});
test('decisions are durable and exact replay cannot undo a subsequent restore',async()=>{
  const {svc,api}=await fixture();const initial=await svc.view(origin),card=initial.projectNotes[0];
  const body=change(card);const first=await api.PATCH(req('PATCH',body));assert.equal(first.status,200);
  const later=await svc.view(origin,'later');assert.equal(later.projectNotes.length,1);
  assert.equal(later.projectNotes[0].returnAt,'2026-10-29T22:00:00.000Z');
  await svc.change(change(later.projectNotes[0],'restore'));
  const replay=await svc.change(body);assert.equal(replay.replayed,true);
  assert.equal((await svc.view(origin,'later')).projectNotes.length,0);
  closeDatabase();assert.equal((await svc.view(origin)).projectNotes.length,2);
});
test('revision change, disappearance, repinning and source switch refuse a new decision',async()=>{
  const f=await fixture();const card=(await f.svc.view(origin)).projectNotes[0];
  const edited={...f.snapshot,generatedAt:new Date(now+1000).toISOString(),records:f.snapshot.records.map(row=>row.id===card.target.id?{...row,text:'Changed synthetic text.'}:row)};
  await applyAshMacMemorySnapshot(edited);
  assert.equal((await f.api.PATCH(req('PATCH',change(card)))).status,409);
  const fresh=(await f.svc.view(origin)).projectNotes.find(row=>row.key===card.key)!;
  f.setEnv({ASH_MAC_MEMORY_INSTALLATION_ID:randomUUID()});assert.equal((await f.api.PATCH(req('PATCH',change(fresh)))).status,409);
  f.state.sourceOrigin='https://different.example.test';assert.equal((await f.api.GET(req('GET'))).status,409);
});
test('expired Mac return is withheld, and snapshot staleness stays visible for genuine projects',async()=>{
  const f=await fixture();f.state.stale=true;f.state.lastError='Synthetic disconnected source';
  const svc=createAshRevisit({env:f.env,source:f.source,sourceStatus:f.sourceStatus,now:()=>now+25*60*60_000,activity:async()=>[]});
  const view=await svc.view(origin);assert.equal(view.projectNotes.length,0);assert.equal(view.macNotesAvailable,false);
  assert.equal(view.sourceFreshness.stale,true);assert.equal(view.sourceFreshness.error,true);assert.equal(view.projects.length,1);
});
test('source or Mac pin changing during an awaited status check invalidates the response',async()=>{
  const f=await fixture();
  const changedSource=createAshRevisit({env:f.env,source:f.source,sourceStatus:async()=>({...await f.sourceStatus(),sourceOrigin:'https://other.test'}),now:()=>now,activity:async()=>[]});
  assert.equal((await createAshRevisitHandlers(changedSource).GET(req('GET'))).status,409);
  const changedPin=createAshRevisit({env:f.env,source:f.source,sourceStatus:async()=>{f.setEnv({ASH_MAC_MEMORY_INSTALLATION_ID:randomUUID()});return f.sourceStatus();},now:()=>now,activity:async()=>[]});
  assert.equal((await createAshRevisitHandlers(changedPin).GET(req('GET'))).status,409);
});
test('same-origin snapshot replacement and same-installation connection change invalidate decisions',async()=>{
  const f=await fixture(),card=(await f.svc.view(origin)).projects[0];
  const changedSnapshot=createAshRevisit({env:f.env,source:f.source,sourceStatus:async()=>({...await f.sourceStatus(),
    fetchedAt:new Date(now+1).toISOString(),generatedAt:new Date(now+1).toISOString()}),now:()=>now,activity:async()=>[]});
  assert.equal((await createAshRevisitHandlers(changedSnapshot).PATCH(req('PATCH',change(card)))).status,409);
  const changedOrigin=createAshRevisit({env:f.env,source:f.source,sourceStatus:async()=>{
    f.setEnv({ASH_MAC_MEMORY_SOURCE_ORIGIN:'https://other.test'});return f.sourceStatus();},now:()=>now,activity:async()=>[]});
  assert.equal((await createAshRevisitHandlers(changedOrigin).GET(req('GET'))).status,409);
});

test('automatic revisit reads inherited source-bound archive placements and refuses a layout race',async()=>{
  const f=await fixture(),card=(await f.svc.view(origin)).projects[0],client=await ashHomeFolderDatabase();
  const archive=randomUUID(),child=randomUUID();
  const layout={revision:1,folders:[{id:archive,name:'Archive',parentId:null,position:0,disposition:'archived'},
    {id:child,name:'Preserved work',parentId:archive,position:0}],placements:[{projectId:f.project.id,parentId:child,position:0}],conversations:[]};
  const save=async(source:string,value=layout)=>client.execute({sql:`INSERT INTO ash_home_folder_layouts(owner_id,source_origin,revision,payload,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(owner_id,source_origin) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,updated_at=excluded.updated_at`,args:[OWNER_ID,source,value.revision,JSON.stringify(value),stamp]});
  try {
    await save('https://foreign-revisit.test');
    assert.equal((await f.svc.view(origin)).projects.length,1);
    await save(origin);
    assert.equal((await f.svc.view(origin)).projects.length,0);
    assert.equal((await f.api.PATCH(req('PATCH',change(card)))).status,404);
    const restored={...layout,revision:2,placements:[{...layout.placements[0],parentId:null as string|null}]};
    await save(origin,restored as typeof layout);
    assert.equal((await f.svc.view(origin)).projects.length,1);
    const racing=createAshRevisit({env:f.env,source:f.source,sourceStatus:async()=>{
      await save(origin,{...layout,revision:3});return f.sourceStatus();
    },now:()=>now,activity:async()=>[]});
    assert.equal((await createAshRevisitHandlers(racing).GET(req('GET'))).status,409);
    assert.equal(f.project.status,'open');
  } finally {await client.execute({sql:'DELETE FROM ash_home_folder_layouts WHERE owner_id=?',args:[OWNER_ID]});}
});
