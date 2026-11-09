import {after,before,beforeEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {closeDatabase,db,itemSchema,OWNER_ID} from '../src/lib/store';
import {applyCatalogObservation,getCatalogState,getCatalogProjectContext,setCatalogRefreshState} from '../src/lib/ash-catalog-store';
import type {CatalogObservation,CatalogDiscoveredEntry,CatalogChat} from '../src/lib/ash-catalog-types';
import {createDaybookSource,getDaybookSource,type DaybookSnapshot} from '../src/lib/daybook-source';
import {getAshHomeView,setAshHomeStar} from '../src/lib/ash-home';
import {getAshHomeFolderLayout,setAshHomeFolder} from '../src/lib/ash-home-folders';

const original={...process.env},directory=mkdtempSync(join(tmpdir(),'ash-catalog-store-'));
const origin='https://catalog.example.test',other='https://other.example.test',stamp='2026-10-22T12:00:00.000Z';
const entry=(key='studio:alpha',extra:Partial<CatalogDiscoveredEntry>={}):CatalogDiscoveredEntry=>({sourceKeys:[key],title:'Synthetic project',kind:'project',paths:['C:/Synthetic/alpha'],links:[],summary:'Historical source summary',sourceUpdatedAt:'2026-07-31T12:00:00.000Z',reportedStatus:'inferred dormant',aliases:[],available:true,...extra});
const observation=(entries:CatalogDiscoveredEntry[],extra:Partial<CatalogObservation>={}):CatalogObservation=>({formatVersion:1,observedAt:stamp,
  sources:[{key:'studio',state:'current',observedAt:stamp,coverage:'Available catalog entries',count:entries.length,error:null}],entries,chats:[],...extra});
before(async()=>{Object.assign(process.env,{NODE_ENV:'development',DATABASE_URL:`file:${join(directory,'test.db').replaceAll('\\','/')}`});delete process.env.DATABASE_AUTH_TOKEN;delete process.env.TURSO_AUTH_TOKEN;await getCatalogState(origin);});
beforeEach(async()=>{await (await db()).batch(['DELETE FROM ash_catalog_keys','DELETE FROM ash_catalog_entries','DELETE FROM ash_catalog_chats','DELETE FROM ash_catalog_state','DELETE FROM ash_catalog_operations','DELETE FROM ash_catalog_batches'],'write');});
after(async()=>{closeDatabase();for(const key of Object.keys(process.env))if(!(key in original))delete process.env[key];Object.assign(process.env,original);assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep));await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});});

test('stable source identity survives reordering, new aliases and reopening storage',async()=>{
  const initial=await applyCatalogObservation(origin,observation([entry()])),id=initial.entries[0].id;
  const next=await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['desktop:local:alpha','studio:alpha'],title:'New source title'})]));
  assert.equal(next.entries[0].id,id);assert.equal(next.entries[0].revision,2);
  closeDatabase();assert.equal((await getCatalogState(origin)).entries[0].id,id);
  const repeated=await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['studio:alpha','desktop:local:alpha'],title:'New source title'})]));
  assert.equal(repeated.entries[0].revision,2);
});
test('same titles do not merge different identities and overlapping established identities become conflicts',async()=>{
  const initial=await applyCatalogObservation(origin,observation([entry('studio:alpha'),entry('studio:beta')]));assert.equal(initial.entries.length,2);
  for(const value of initial.entries)await (await db()).execute({sql:'UPDATE ash_catalog_entries SET daybook_project_id=? WHERE id=?',args:[randomUUID(),value.id]});
  const combined=await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['studio:alpha','studio:beta']})]));
  assert.equal(combined.entries.length,2);assert.ok(combined.entries.every(value=>value.conflict));
  assert.deepEqual(combined.entries.map(value=>value.id).sort(),initial.entries.map(value=>value.id).sort());
});
test('explicit new aliases consolidate only never-used source identities and preserve their evidence',async()=>{
  const initial=await applyCatalogObservation(origin,observation([entry('studio:alpha',{title:'Alpha title',links:[{kind:'note',label:'Alpha source',target:'C:/Synthetic/alpha.md'}]}),
    entry('folders:c:/synthetic/alpha',{title:'Folder title',paths:['C:/Synthetic/folder'],summary:'Folder evidence'})]));
  const winner=initial.entries.map(value=>value.id).sort()[0];
  const combined=await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['studio:alpha','folders:c:/synthetic/alpha'],title:'Canonical source title',paths:[],links:[]})]));
  assert.equal(combined.entries.length,1);assert.equal(combined.entries[0].id,winner);assert.equal(combined.entries[0].conflict,false);
  assert.equal(combined.entries[0].links[0].target,'C:/Synthetic/alpha.md');assert.ok(combined.entries[0].paths.includes('C:/Synthetic/folder'));
  assert.ok(combined.entries[0].aliases.includes('Alpha title'));assert.ok(combined.entries[0].aliases.includes('Folder title'));
  closeDatabase();const repeated=await applyCatalogObservation(origin,observation([entry('folders:c:/synthetic/alpha')]));
  assert.equal(repeated.entries.length,1);assert.equal(repeated.entries[0].id,winner);
});
test('an earlier failed batch reference prevents consolidation even after its reservation is gone',async()=>{
  const initial=await applyCatalogObservation(origin,observation([entry('studio:alpha'),entry('studio:beta')]));
  await (await db()).execute({sql:'INSERT INTO ash_catalog_batches(owner_id,operation_id,batch_id,source_origin,entry_ids_json,request_json,status) VALUES(?,?,?,?,?,?,?)',
    args:[OWNER_ID,randomUUID(),randomUUID(),origin,JSON.stringify([initial.entries[0].id]),'{}','failed']});
  const combined=await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['studio:alpha','studio:beta']})]));
  assert.equal(combined.entries.length,2);assert.ok(combined.entries.every(value=>value.conflict));
});
test('a pending reservation or an owner review prevents consolidation',async()=>{
  const initial=await applyCatalogObservation(origin,observation([entry('studio:alpha'),entry('studio:beta')]));
  await (await db()).execute({sql:'UPDATE ash_catalog_entries SET reserved_request_id=? WHERE id=?',args:[randomUUID(),initial.entries[0].id]});
  const joined=()=>observation([entry('studio:alpha',{sourceKeys:['studio:alpha','studio:beta']})]);
  assert.ok((await applyCatalogObservation(origin,joined())).entries.every(value=>value.conflict));
  await (await db()).execute({sql:'UPDATE ash_catalog_entries SET reserved_request_id=NULL,reviewed_at=? WHERE id=?',args:[stamp,initial.entries[0].id]});
  assert.equal((await applyCatalogObservation(origin,joined())).entries.length,2);
});
test('partial and unavailable sources retain prior entries; complete absence marks unavailable without deleting',async()=>{
  const initial=await applyCatalogObservation(origin,observation([entry()]));
  for(const state of ['partial','unavailable'] as const){
    const result=await applyCatalogObservation(origin,observation([],{sources:[{key:'studio',state,observedAt:stamp,coverage:'Incomplete read',count:0,error:'Source could not be read'}]}));
    assert.equal(result.entries[0].id,initial.entries[0].id);assert.equal(result.entries[0].sourceMissing,false);
  }
  const absent=await applyCatalogObservation(origin,observation([]));assert.equal(absent.entries.length,1);assert.equal(absent.entries[0].sourceMissing,true);
  const restored=await applyCatalogObservation(origin,observation([entry()]));assert.equal(restored.entries[0].sourceMissing,false);
});
test('only all complete sources can mark a merged identity missing',async()=>{
  await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['studio:alpha','desktop:local:alpha']})]));
  const partial=await applyCatalogObservation(origin,observation([]));assert.equal(partial.entries[0].sourceMissing,false);
  const all=await applyCatalogObservation(origin,observation([],{sources:[{key:'studio',state:'current',observedAt:stamp,coverage:'All',count:0,error:null},{key:'desktop',state:'current',observedAt:stamp,coverage:'All project registrations',count:0,error:null}]}));
  assert.equal(all.entries[0].sourceMissing,true);
});
test('a partial contributor keeps prior merged metadata while another source stays available',async()=>{
  const source=(key:string,state:'current'|'partial'|'unavailable')=>({key,state,observedAt:stamp,coverage:'Source metadata',count:1,error:null});
  await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['studio:alpha','desktop:local:alpha'],aliases:['Original studio name'],
    links:[{kind:'note',label:'Studio evidence',target:'C:/Synthetic/project.md'}]})],{sources:[source('studio','current'),source('desktop','current')]}));
  const degraded=await applyCatalogObservation(origin,observation([entry('desktop:local:alpha',{title:'Current desktop name',summary:'Desktop context',paths:['C:/Synthetic/desktop'],reportedStatus:null,sourceUpdatedAt:null})],
    {sources:[source('studio','unavailable'),source('desktop','current')]}));
  const saved=degraded.entries[0];
  assert.equal(saved.title,'Current desktop name');assert.deepEqual(saved.paths,['C:/Synthetic/alpha','C:/Synthetic/desktop']);
  assert.equal(saved.links[0].target,'C:/Synthetic/project.md');assert.ok(saved.aliases.includes('Original studio name'));
  assert.match(saved.summary,/Historical source summary/);assert.match(saved.summary,/Desktop context/);
  assert.equal(saved.sourceUpdatedAt,'2026-07-31T12:00:00.000Z');assert.equal(saved.reportedStatus,'inferred dormant');
  const restored=await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['studio:alpha','desktop:local:alpha'],summary:'Fresh complete context',links:[],paths:[]})],
    {sources:[source('studio','current'),source('desktop','current')]}));
  assert.equal(restored.entries[0].summary,'Fresh complete context');assert.deepEqual(restored.entries[0].links,[]);
});
test('split groups for one established identity combine without overwriting each other',async()=>{
  const sources=['studio','folders'].map(key=>({key,state:'current' as const,observedAt:stamp,coverage:'All',count:1,error:null}));
  const initial=await applyCatalogObservation(origin,observation([entry('studio:alpha',{sourceKeys:['studio:alpha','folders:c:/synthetic/alpha']})],{sources}));
  const next=await applyCatalogObservation(origin,observation([
    entry('studio:alpha',{summary:'Studio contributor context',paths:['C:/Synthetic/studio']}),
    entry('folders:c:/synthetic/alpha',{summary:'Folder contributor context',paths:['C:/Synthetic/folder']})
  ],{sources}));
  assert.equal(next.entries.length,1);assert.equal(next.entries[0].id,initial.entries[0].id);
  assert.match(next.entries[0].summary,/Studio contributor context/);assert.match(next.entries[0].summary,/Folder contributor context/);
  assert.deepEqual(next.entries[0].paths,['C:/Synthetic/folder','C:/Synthetic/studio']);
});
test('overlapping incoming identity groups are rejected atomically before overwriting a row',async()=>{
  const before=await applyCatalogObservation(origin,observation([entry()]));
  await assert.rejects(()=>applyCatalogObservation(origin,observation([entry('studio:alpha',{summary:'First overwrite'}),
    entry('desktop:local:alpha',{sourceKeys:['desktop:local:alpha','studio:alpha'],summary:'Second overwrite'})])),/Duplicate catalog identity/);
  assert.deepEqual((await getCatalogState(origin)).entries,before.entries);
});
test('metadata refresh preserves canonical links, import stamps and owner review decisions',async()=>{
  const initial=await applyCatalogObservation(origin,observation([entry()])),saved=initial.entries[0],projectId=randomUUID();
  await (await db()).execute({sql:'UPDATE ash_catalog_entries SET daybook_project_id=?,connected_at=?,imported_updated_at=?,reviewed_at=? WHERE id=?',args:[projectId,stamp,stamp,stamp,saved.id]});
  const updated=await applyCatalogObservation(origin,observation([entry('studio:alpha',{title:'Source renamed',summary:'Changed source evidence'})]));
  assert.equal(updated.entries[0].daybookProjectId,projectId);assert.equal(updated.entries[0].importedUpdatedAt,stamp);assert.equal(updated.entries[0].reviewedAt,stamp);
});
test('recent-chat observations merge without deleting unseen chats and exact source membership drives project context',async()=>{
  const firstId=randomUUID(),secondId=randomUUID(),projectId=randomUUID();
  const chat=(id:string,key:string):CatalogChat=>({key:'codex:local:'+id,source:'codex',id,hostId:'local',title:'Synthetic chat',summary:'Saved chat metadata',updatedAt:stamp,projectSourceKeys:[key],cwd:null,url:'codex://threads/'+id,pinned:false,available:true});
  const initial=await applyCatalogObservation(origin,observation([entry()],{chats:[chat(firstId,'studio:alpha')]}));
  await (await db()).execute({sql:'UPDATE ash_catalog_entries SET daybook_project_id=? WHERE id=?',args:[projectId,initial.entries[0].id]});
  await applyCatalogObservation(origin,observation([entry()],{chats:[chat(secondId,'studio:different')]}));
  assert.equal((await getCatalogState(origin)).chats.length,2);
  const context=await getCatalogProjectContext(origin,projectId);assert.equal(context?.needsReview,true);assert.deepEqual(context?.chats.map(value=>value.id),[firstId]);
});

test('reobserving empty or inferred chat membership preserves project context through storage reopen',async()=>{
  const id=randomUUID(),projectId=randomUUID(),secondId=randomUUID();
  const original:CatalogChat={key:'codex:local:'+id,source:'codex',id,hostId:'local',title:'Useful saved discussion',summary:'The existing project decision.',updatedAt:stamp,
    projectSourceKeys:['studio:alpha'],cwd:'C:/Synthetic/alpha',url:'codex://threads/'+id,pinned:true,available:true,
    evidence:{project:{kind:'explicit',observedAt:stamp},title:stamp,summary:stamp,pinned:stamp}};
  const initial=await applyCatalogObservation(origin,observation([entry()],{chats:[original]}));
  await (await db()).execute({sql:'UPDATE ash_catalog_entries SET daybook_project_id=? WHERE id=?',args:[projectId,initial.entries[0].id]});
  const empty={...original,projectSourceKeys:[],summary:'',title:'Untitled chat',pinned:false,evidence:undefined};
  await applyCatalogObservation(origin,observation([],{observedAt:'2026-10-23T12:00:00.000Z',sources:[],chats:[empty]}));
  closeDatabase();
  const context=await getCatalogProjectContext(origin,projectId);
  assert.deepEqual(context?.chats.map(value=>value.id),[id]);
  assert.equal(context?.chats[0].title,original.title);assert.equal(context?.chats[0].summary,original.summary);assert.equal(context?.chats[0].pinned,true);
  await applyCatalogObservation(origin,observation([],{observedAt:'2026-10-24T12:00:00.000Z',sources:[],chats:[
    {...empty,projectSourceKeys:['studio:unrelated'],evidence:{project:{kind:'directory',observedAt:'2026-10-24T12:00:00.000Z'}}},
    {...empty,key:'codex:local:'+secondId,id:secondId,url:'codex://threads/'+secondId},
  ]}));
  closeDatabase();
  assert.deepEqual((await getCatalogProjectContext(origin,projectId))?.chats.map(value=>value.id),[id]);
  assert.equal((await getCatalogState(origin)).chats.length,2,'Partial lists must retain unseen prior chats.');
});

test('a confirmed newer chat move survives a later observation replaying older source membership',async()=>{
  const id=randomUUID(),alpha=randomUUID(),beta=randomUUID(),moveTime='2026-10-23T12:00:00.000Z';
  const original:CatalogChat={key:'codex:local:'+id,source:'codex',id,hostId:'local',title:'A saved conversation',summary:'Saved context',updatedAt:stamp,
    projectSourceKeys:['studio:alpha'],cwd:null,url:'codex://threads/'+id,pinned:false,available:true,evidence:{project:{kind:'explicit',observedAt:stamp}}};
  const first=await applyCatalogObservation(origin,observation([entry(),entry('studio:beta')],{chats:[original]}));
  for(const [sourceKey,projectId] of [['studio:alpha',alpha],['studio:beta',beta]]){
    const saved=first.entries.find(value=>value.sourceKeys.includes(sourceKey))!;
    await (await db()).execute({sql:'UPDATE ash_catalog_entries SET daybook_project_id=? WHERE id=?',args:[projectId,saved.id]});
  }
  await applyCatalogObservation(origin,observation([],{observedAt:moveTime,sources:[],chats:[{...original,projectSourceKeys:['studio:beta'],evidence:{project:{kind:'explicit',observedAt:moveTime}}}]}));
  closeDatabase();
  assert.deepEqual((await getCatalogProjectContext(origin,alpha))?.chats,[]);
  assert.deepEqual((await getCatalogProjectContext(origin,beta))?.chats.map(chat=>chat.id),[id]);
  await applyCatalogObservation(origin,observation([],{observedAt:'2026-10-25T12:00:00.000Z',sources:[],chats:[{...original,updatedAt:'2026-10-25T12:00:00.000Z'}]}));
  closeDatabase();
  assert.deepEqual((await getCatalogProjectContext(origin,alpha))?.chats,[]);
  assert.deepEqual((await getCatalogProjectContext(origin,beta))?.chats.map(chat=>chat.id),[id]);
});

test('legacy chat membership survives repeated empty snapshots and only a demonstrably newer explicit move replaces it',async()=>{
  const id=randomUUID(),original:CatalogChat={key:'codex:local:'+id,source:'codex',id,hostId:'local',title:'Legacy chat',summary:'Retained history',updatedAt:null,
    projectSourceKeys:['studio:alpha'],cwd:null,url:'codex://threads/'+id,pinned:false,available:true};
  await applyCatalogObservation(origin,observation([],{sources:[],chats:[original]}));
  await applyCatalogObservation(origin,observation([],{observedAt:'2026-10-24T12:00:00.000Z',sources:[],chats:[{...original,projectSourceKeys:[]}]}));
  closeDatabase();
  await applyCatalogObservation(origin,observation([],{observedAt:'2026-10-25T12:00:00.000Z',sources:[],chats:[{...original,projectSourceKeys:['studio:beta'],
    evidence:{project:{kind:'explicit',observedAt:'2026-10-23T12:00:00.000Z'}}}]}));
  assert.deepEqual((await getCatalogState(origin)).chats[0].projectSourceKeys,['studio:alpha']);
  await applyCatalogObservation(origin,observation([],{observedAt:'2026-10-26T12:00:00.000Z',sources:[],chats:[{...original,projectSourceKeys:['studio:beta'],
    evidence:{project:{kind:'explicit',observedAt:'2026-10-26T12:00:00.000Z'}}}]}));
  assert.deepEqual((await getCatalogState(origin)).chats[0].projectSourceKeys,['studio:beta']);
});

test('catalog metadata refresh cannot change owner folder placement, archive decisions, stars or source records',async()=>{
  const projectId=randomUUID(),chatId=randomUUID(),folderId=randomUUID(),now=new Date().toISOString();
  const project={...itemSchema.parse({kind:'project',title:'Synthetic owner project'}),id:projectId,createdAt:now,updatedAt:now};
  const snapshot:DaybookSnapshot={formatVersion:1,generatedAt:now,source:{id:'daybook',origin},items:[project],settings:{displayName:'Synthetic owner',timezone:'America/Los_Angeles'},
    calendar:{events:[],staleAccounts:[]},health:{accounts:[],automatic:null}};
  Object.assign(process.env,{APP_URL:'http://127.0.0.1:3047',DAYBOOK_SOURCE_URL:origin,DAYBOOK_SOURCE_TOKEN_FILE:join(directory,'synthetic-token')});
  delete process.env.VERCEL;
  await createDaybookSource({readToken:async()=>`ashd_${'a'.repeat(43)}`,fetch:async()=>Response.json(snapshot)}).refreshDaybookSource();
  const chat:CatalogChat={key:'codex:local:'+chatId,source:'codex',id:chatId,hostId:'local',title:'Owner-organized discussion',summary:'Saved metadata',updatedAt:stamp,
    projectSourceKeys:['studio:alpha'],cwd:null,url:'codex://threads/'+chatId,pinned:true,available:true,evidence:{project:{kind:'explicit',observedAt:stamp},pinned:stamp}};
  const state=await applyCatalogObservation(origin,observation([entry()],{chats:[chat]}));
  await (await db()).execute({sql:'UPDATE ash_catalog_entries SET daybook_project_id=? WHERE id=?',args:[projectId,state.entries[0].id]});
  const change=async(command:unknown)=>setAshHomeFolder({sourceOrigin:origin,
    expectedRevision:(await getAshHomeFolderLayout(origin)).revision,requestId:randomUUID(),command});
  await getAshHomeView();
  await change({type:'create',id:folderId,name:'Keep for later',parentId:null});
  await change({type:'move',entry:{kind:'project',id:projectId},parentId:folderId,before:null});
  await change({type:'move',entry:{kind:'chat',id:`catalog:${chat.key}`},parentId:folderId,before:null});
  await change({type:'archive',entry:{kind:'folder',id:folderId}});
  await setAshHomeStar({sourceOrigin:origin,chatKey:`catalog:${chat.key}`,starred:false});
  const protectedTables=['ash_home_folder_layouts','ash_home_folder_requests','ash_home_stars','daybook_items','daybook_source_state'];
  const rows=async()=>Object.fromEntries(await Promise.all(protectedTables.map(async table=>[table,(await (await db()).execute(`SELECT * FROM ${table} ORDER BY rowid`)).rows])));
  const before=await rows(),layout=await getAshHomeFolderLayout(origin),sourceBefore=JSON.stringify((await getDaybookSource()).snapshot);
  await applyCatalogObservation(origin,observation([entry('studio:alpha',{title:'Renamed source project'})],{observedAt:'2026-10-24T12:00:00.000Z',chats:[{...chat,projectSourceKeys:[],
    title:'Untitled chat',summary:'',pinned:true,evidence:{pinned:'2026-10-24T12:00:00.000Z'}}]}));
  closeDatabase();
  assert.deepEqual(await rows(),before);assert.deepEqual(await getAshHomeFolderLayout(origin),layout);
  assert.equal(JSON.stringify((await getDaybookSource()).snapshot),sourceBefore);
  const view=await getAshHomeView(),saved=view.chats.find(value=>value.key===`catalog:${chat.key}`);
  assert.equal(saved?.starred,false,'The owner override wins over imported pins.');assert.deepEqual(saved?.projectIds,[projectId]);
  assert.ok(view.folderLayout.folders.some(folder=>folder.disposition==='archived'));
});
test('owner and origin isolate metadata; unsafe links, relative paths, duplicates and older snapshots are rejected',async()=>{
  await applyCatalogObservation(origin,observation([entry()]));assert.equal((await getCatalogState(other)).entries.length,0);
  await assert.rejects(()=>getCatalogState(origin,'not-owner'),/Unknown owner/);
  await assert.rejects(()=>getCatalogState('http://example.test'));
  for(const bad of [entry('studio:alpha',{links:[{kind:'web',label:'Bad',target:'javascript:alert(1)'}]}),entry('studio:alpha',{paths:['../secret']}),entry('studio:alpha',{sourceKeys:['studio:alpha','studio:alpha']})])
    await assert.rejects(()=>applyCatalogObservation(origin,observation([bad])));
  await assert.rejects(()=>applyCatalogObservation(origin,observation([],{observedAt:'2026-10-21T12:00:00.000Z'})),/newer project catalog/);
  assert.equal((await getCatalogState(origin)).entries.length,1);
});
test('refresh state is explicit and successful observations clear its error',async()=>{
  await setCatalogRefreshState(origin,{refreshing:true,lastError:null});assert.equal((await getCatalogState(origin)).refreshing,true);
  await setCatalogRefreshState(origin,{refreshing:false,lastError:'The source could not be checked'});assert.equal((await getCatalogState(origin)).lastError,'The source could not be checked');
  await applyCatalogObservation(origin,observation([entry()]));assert.equal((await getCatalogState(origin)).lastError,null);assert.equal((await getCatalogState(origin)).refreshing,false);
});
