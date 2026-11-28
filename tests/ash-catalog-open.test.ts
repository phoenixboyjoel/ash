import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openCatalogLink} from '../src/lib/ash-catalog';
import {OWNER_ID} from '../src/lib/store';
import type {CatalogEntry,CatalogState} from '../src/lib/ash-catalog-types';
import type {DaybookSourceState} from '../src/lib/daybook-source';

const origin='https://catalog-open.example.test',stamp='2026-10-22T12:00:00.000Z';
function fixture(){
 const entry:CatalogEntry={id:randomUUID(),revision:1,sourceKeys:['studio:synthetic'],title:'Synthetic project',kind:'project',paths:[],
  links:[{kind:'note',label:'Source note',target:'C:\\Synthetic\\Projects\\alpha\\project.md'}],summary:'Historical source evidence',sourceUpdatedAt:null,reportedStatus:null,aliases:[],available:true,
  daybookProjectId:null,connectedAt:null,importedUpdatedAt:null,reviewedAt:null,lastSeenAt:stamp,sourceMissing:false,conflict:false};
 const state:CatalogState={sourceOrigin:origin,entries:[entry],chats:[],sources:[],observedAt:stamp,refreshing:false,lastError:null};
 const source:DaybookSourceState={configured:true,sourceOrigin:origin,fetchedAt:stamp,generatedAt:stamp,lastAttemptAt:null,lastError:null,refreshing:false,stale:false,
  snapshot:{formatVersion:1,generatedAt:stamp,source:{id:'daybook',origin},items:[],settings:{displayName:'Synthetic',timezone:'America/Los_Angeles'},calendar:{events:[],staleAccounts:[]},health:{accounts:[],automatic:null}}};
 const environment:NodeJS.ProcessEnv={NODE_ENV:'development',APP_URL:'http://127.0.0.1:3048',ASH_CATALOG_ENABLED:'1',ASH_CATALOG_OPEN_ROOTS:JSON.stringify(['C:\\Synthetic\\Projects'])};
 const opened:{file:string;kind:string}[]=[];
 let reads=0,resolutions=0;
 const deps={env:()=>environment,source:async()=>source,read:async()=>{reads++;return state;},
  realpath:async(file:string)=>{resolutions++;return file;},stat:async()=>({isDirectory:()=>false,isFile:()=>true}),
  open:async(file:string,kind:'note'|'folder')=>{opened.push({file,kind});}};
 return {entry,state,source,environment,deps,opened,reads:()=>reads,resolutions:()=>resolutions,
  body:()=>({sourceOrigin:origin,entryId:entry.id,linkIndex:0,expectedTarget:entry.links[0].target})};
}
test('opens only an exact saved source link after resolving its allowed local path',async()=>{
 const f=fixture();assert.deepEqual(await openCatalogLink(f.body(),OWNER_ID,f.deps),{opened:true});
 assert.deepEqual(f.opened,[{file:f.entry.links[0].target,kind:'note'}]);assert.equal(f.reads(),2);
});
test('Mac central server cannot open a saved Windows location locally',async()=>{
 const f=fixture();f.environment.ASH_DATA_HOST='mac';f.environment.ASH_CATALOG_DISCOVERY_ENABLED='0';
 await assert.rejects(()=>openCatalogLink(f.body(),OWNER_ID,f.deps),/opening saved PC locations is unavailable/i);
 assert.equal(f.resolutions(),0);assert.equal(f.opened.length,0);
});
test('arbitrary paths, unexpected fields, changed link targets and unknown owners cannot open',async()=>{
 const f=fixture();
 await assert.rejects(()=>openCatalogLink({...f.body(),target:'C:\\Other\\secret.md'},OWNER_ID,f.deps));
 await assert.rejects(()=>openCatalogLink({...f.body(),expectedTarget:'C:\\Other\\secret.md'},OWNER_ID,f.deps),/link changed/);
 await assert.rejects(()=>openCatalogLink({...f.body(),entryId:randomUUID()},OWNER_ID,f.deps),/link changed/);
 await assert.rejects(()=>openCatalogLink(f.body(),'another-owner',f.deps),/Unknown owner/);
 assert.equal(f.resolutions(),0);assert.equal(f.opened.length,0);
});
test('source switches and unavailable snapshots fail before resolving any path',async()=>{
 for(const change of [(f:ReturnType<typeof fixture>)=>{f.source.sourceOrigin='https://other.test';},
  (f:ReturnType<typeof fixture>)=>{f.source.snapshot=null;},(f:ReturnType<typeof fixture>)=>{f.source.configured=false;}]){
  const f=fixture();change(f);await assert.rejects(()=>openCatalogLink(f.body(),OWNER_ID,f.deps),/connection changed/);
  assert.equal(f.resolutions(),0);assert.equal(f.opened.length,0);
 }
});
test('traversal, neighboring roots, UNC paths and executable notes are rejected',async()=>{
 for(const target of ['C:\\Synthetic\\Projects\\..\\secret.md','C:\\Synthetic\\Projects-other\\secret.md','\\\\server\\Projects\\secret.md','//server/Projects/secret.md','C:\\Synthetic\\Projects\\run.exe']){
  const f=fixture();f.entry.links[0].target=target;
  await assert.rejects(()=>openCatalogLink(f.body(),OWNER_ID,f.deps));assert.equal(f.opened.length,0);
 }
});
test('a junction or symbolic link escaping configured roots cannot open',async()=>{
 const f=fixture();await assert.rejects(()=>openCatalogLink(f.body(),OWNER_ID,{...f.deps,realpath:async()=> 'C:\\Other\\private.md'}),/not available/);
 assert.equal(f.opened.length,0);
});
test('the local filesystem type must match the selected link',async()=>{
 const f=fixture();f.entry.links[0].kind='folder';
 await assert.rejects(()=>openCatalogLink(f.body(),OWNER_ID,f.deps),/not available/);assert.equal(f.opened.length,0);
 f.entry.links[0].kind='web';await assert.rejects(()=>openCatalogLink(f.body(),OWNER_ID,f.deps),/website link/);assert.equal(f.opened.length,0);
});
test('a source, configuration or saved-link change during filesystem checks cancels opening',async()=>{
 for(const change of [(f:ReturnType<typeof fixture>)=>{f.source.sourceOrigin='https://different.test';},
  (f:ReturnType<typeof fixture>)=>{f.environment.ASH_CATALOG_OPEN_ROOTS='[]';},
  (f:ReturnType<typeof fixture>)=>{f.entry.links[0].target='C:\\Synthetic\\Projects\\replacement.md';},
  (f:ReturnType<typeof fixture>)=>{f.environment.ASH_CATALOG_ENABLED='0';}]){
  const f=fixture();await assert.rejects(()=>openCatalogLink(f.body(),OWNER_ID,{...f.deps,realpath:async(file)=>{change(f);return file;}}));assert.equal(f.opened.length,0);
 }
});
