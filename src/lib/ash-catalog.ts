import {spawn} from 'node:child_process';
import {isLocalAshRuntime} from './runtime-mode';
import {realpath,stat} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {apiError,assertSameOrigin,json,readJson,requireOwner} from './auth';
import {getDaybookSource,refreshDaybookSource} from './daybook-source';
import {discoverAshCatalog} from './ash-catalog-discovery';
import {catalogLocalEnvironment} from './ash-catalog-native';
import {applyCatalogObservation,getCatalogState,setCatalogRefreshState} from './ash-catalog-store';
import {connectCatalogEntries,markCatalogReviewed} from './ash-catalog-connect';
import type {CatalogState,CatalogView} from './ash-catalog-types';
import {OWNER_ID,StoreError} from './store';

export const CATALOG_REFRESH_INTERVAL_MS=15*60_000;
const originSchema=z.string().max(2048).refine(value=>{try{const u=new URL(value);return u.protocol==='https:'&&u.origin===value&&!u.username&&!u.password;}catch{return false;}});
const base={sourceOrigin:originSchema,requestId:z.uuid()};
const mutationSchema=z.discriminatedUnion('action',[
 z.object({...base,action:z.literal('refresh')}).strict(),
 z.object({...base,action:z.literal('connect'),entryIds:z.array(z.uuid()).min(1).max(500)}).strict(),
 z.object({...base,action:z.literal('review'),entryId:z.uuid(),review:z.enum(['active','parked','done']),expectedRevision:z.number().int().nonnegative()}).strict(),
]);
export function ashCatalogEnabled(env:NodeJS.ProcessEnv=process.env){
 try{const u=new URL(env.APP_URL??'');return env.ASH_CATALOG_ENABLED==='1'&&isLocalAshRuntime(env)
   &&['127.0.0.1','localhost','[::1]'].includes(u.hostname)&&['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash;}catch{return false;}
}
export function ashCatalogDiscoveryEnabled(env:NodeJS.ProcessEnv=process.env){return catalogLocalEnvironment(env);}
const discoveryUnavailable='PC discovery is unavailable from this server. The last saved project catalog is still available; its source dates have not been changed.';
function scoped(owner:string){if(owner!==OWNER_ID)throw new StoreError('Unknown owner.',403);}
interface RefreshCoordination {running:{origin:string;promise:Promise<void>}|null}
interface Dependencies{
 env?:()=>NodeJS.ProcessEnv;now?:()=>number;source?:typeof getDaybookSource;refreshSource?:typeof refreshDaybookSource;
 discover?:typeof discoverAshCatalog;read?:typeof getCatalogState;apply?:typeof applyCatalogObservation;setRefresh?:typeof setCatalogRefreshState;
 connect?:typeof connectCatalogEntries;review?:typeof markCatalogReviewed;
 coordination?:RefreshCoordination;
}
export function createAshCatalog(deps:Dependencies={}){
 const env=deps.env??(()=>process.env),now=deps.now??Date.now,source=deps.source??getDaybookSource;
 const read=deps.read??getCatalogState,apply=deps.apply??applyCatalogObservation,setRefresh=deps.setRefresh??setCatalogRefreshState;
 const discover=deps.discover??discoverAshCatalog,refreshSource=deps.refreshSource??refreshDaybookSource;
 const connect=deps.connect??connectCatalogEntries,review=deps.review??markCatalogReviewed;
 const coordination=deps.coordination??{running:null};
 async function connected(origin:string,owner:string){
  scoped(owner);originSchema.parse(origin);
  if(!ashCatalogEnabled(env()))throw new StoreError('The project catalog is not enabled on this device.',503);
  const state=await source(owner);
  if(!state.configured||state.sourceOrigin!==origin||state.snapshot?.source.origin!==origin)throw new StoreError('The Daybook connection changed. Check your project catalog again.',409);
  return state;
 }
 async function view(origin:string,owner=OWNER_ID):Promise<CatalogView>{
  const sourceState=await connected(origin,owner),saved=await read(origin,owner);
  const projects=new Map(sourceState.snapshot!.items.filter(item=>item.kind==='project').map(item=>[item.id,item]));
  const entries=saved.entries.map(entry=>{
   const project=entry.daybookProjectId?projects.get(entry.daybookProjectId):undefined;
   return {...entry,needsReview:!!entry.daybookProjectId&&!entry.reviewedAt&&(!project||project.status==='someday'),projectStatus:project?.status};
  });
  const automatic=ashCatalogDiscoveryEnabled(env());
  return {...saved,entries,enabled:true,automatic,refreshing:automatic&&(coordination.running?.origin===origin||saved.refreshing),
   nextRefreshAt:automatic&&saved.observedAt?new Date(Date.parse(saved.observedAt)+CATALOG_REFRESH_INTERVAL_MS).toISOString():null,
   lastError:automatic?saved.lastError:discoveryUnavailable,
   counts:{projects:entries.filter(e=>e.kind==='project').length,connected:entries.filter(e=>!!e.daybookProjectId).length,
    needsReview:entries.filter(e=>e.needsReview).length,collections:entries.filter(e=>e.kind==='collection').length,
    folders:entries.filter(e=>e.kind==='folder'||e.kind==='worktree').length,chats:saved.chats.length}};
 }
 async function refresh(origin:string,owner=OWNER_ID){
  await connected(origin,owner);
  if(!ashCatalogDiscoveryEnabled(env()))throw new StoreError(discoveryUnavailable,503);
  if(coordination.running){if(coordination.running.origin!==origin)throw new StoreError('A different source is being checked. Try again shortly.',409);await coordination.running.promise;return view(origin,owner);}
  const captured=JSON.stringify([env().ASH_CATALOG_DESKTOP_FILE,env().ASH_CATALOG_VAULT_ROOT,env().ASH_CATALOG_PROJECT_ROOTS]);
  const promise=(async()=>{
   await setRefresh(origin,{refreshing:true,lastError:null},owner);
   try{
    const observation=await discover({env,now});
    await connected(origin,owner);
    if(!ashCatalogDiscoveryEnabled(env()))throw new StoreError(discoveryUnavailable,503);
    if(captured!==JSON.stringify([env().ASH_CATALOG_DESKTOP_FILE,env().ASH_CATALOG_VAULT_ROOT,env().ASH_CATALOG_PROJECT_ROOTS]))throw new StoreError('The catalog sources changed during the check.',409);
    await apply(origin,observation,owner);
    await setRefresh(origin,{refreshing:false,lastError:null},owner);
   }catch(error){await setRefresh(origin,{refreshing:false,lastError:'The catalog could not finish checking its sources. Your last saved catalog is still here.'},owner);throw error;}
  })();
  coordination.running={origin,promise};try{await promise;}finally{if(coordination.running?.promise===promise)coordination.running=null;}
  return view(origin,owner);
 }
 async function tick(owner=OWNER_ID){
  if(!ashCatalogDiscoveryEnabled(env()))return;
  const state=await source(owner);if(!state.sourceOrigin||!state.snapshot)return;
  const saved=await read(state.sourceOrigin,owner);
  if(!saved.observedAt||now()-Date.parse(saved.observedAt)>=CATALOG_REFRESH_INTERVAL_MS)await refresh(state.sourceOrigin,owner);
 }
 async function mutate(input:unknown,owner=OWNER_ID){
  const body=mutationSchema.parse(input);await connected(body.sourceOrigin,owner);
  if(body.action==='refresh'){
   // A disabled check has a definite, non-mutating outcome. Report it explicitly
   // instead of surfacing an ambiguous HTTP 5xx to the client's receipt recovery.
   if(!ashCatalogDiscoveryEnabled(env()))return {requestId:body.requestId,status:'failed' as const,message:discoveryUnavailable};
   return {requestId:body.requestId,status:'completed' as const,view:await refresh(body.sourceOrigin,owner)};
  }
  if(body.action==='connect'){
   const result=await connect(body.sourceOrigin,body.entryIds,body.requestId,owner);
   if(result.connected)await refreshSource(owner).catch(()=>{});
   return {requestId:body.requestId,status:result.uncertain?'uncertain' as const:!result.complete?'pending' as const:result.failed?'failed' as const:'completed' as const,result,
    message:result.uncertain?'Some project connections need their saved result checked. Retry this same request.':result.failed?'Some projects could not be connected. Their source records remain available.':undefined};
  }
  const result=await review(body.sourceOrigin,body.entryId,body.review,body.requestId,body.expectedRevision,owner);
  if(!result.uncertain)await refreshSource(owner).catch(()=>{});
  return {requestId:body.requestId,status:result.uncertain?'uncertain' as const:result.error?'failed' as const:'completed' as const,entry:result.entry,message:result.error??undefined};
 }
 return {view,refresh,tick,mutate};
}
// Next's route and instrumentation bundles can load separate copies of this module.
// Share only the production instance's coordination; injected test services remain isolated.
const registry=globalThis as typeof globalThis&{__ashCatalogRefreshCoordination?:RefreshCoordination};
export const ashCatalog=createAshCatalog({coordination:registry.__ashCatalogRefreshCoordination??=( {running:null} )});

function inside(file:string,root:string){const p=path.win32.normalize(file).toLowerCase(),r=path.win32.normalize(root).toLowerCase();return p===r||p.startsWith(r.replace(/[\\/]+$/,'')+'\\');}
/** The browser selects a saved link; it cannot supply an arbitrary executable or filesystem path. */
export async function openCatalogLink(input:unknown,owner=OWNER_ID,dependencies:{env?:()=>NodeJS.ProcessEnv;read?:typeof getCatalogState;source?:typeof getDaybookSource;
 realpath?:(file:string)=>Promise<string>;stat?:(file:string)=>Promise<{isDirectory:()=>boolean;isFile:()=>boolean}>;open?:(file:string,kind:'folder'|'note')=>Promise<void>}={}){
 scoped(owner);const environment=dependencies.env??(()=>process.env),env=environment();
 if(!ashCatalogEnabled(env))throw new StoreError('Local project opening is unavailable.',503);
 const body=z.object({sourceOrigin:originSchema,entryId:z.uuid(),linkIndex:z.number().int().min(0).max(100),expectedTarget:z.string().min(1).max(4096)}).strict().parse(input);
 const source=dependencies.source??getDaybookSource,read=dependencies.read??getCatalogState;
 const checkSource=async()=>{const current=await source(owner);if(!current.configured||current.sourceOrigin!==body.sourceOrigin||current.snapshot?.source.origin!==body.sourceOrigin)throw new StoreError('The connection changed.',409);};
 await checkSource();
 const state=await read(body.sourceOrigin,owner),entry=state.entries.find(e=>e.id===body.entryId),link=entry?.links[body.linkIndex];
 if(!link||link.target!==body.expectedTarget)throw new StoreError('This project link changed. Check it again before opening.',409);
 if(link.kind!=='folder'&&link.kind!=='note')throw new StoreError('Use the original chat or website link directly.');
 if(env.ASH_DATA_HOST==='mac')throw new StoreError('Opening saved PC locations is unavailable from this server. The saved path is still shown in the catalog.',503);
 let roots:string[];try{roots=z.array(z.string().min(3)).max(20).parse(JSON.parse(env.ASH_CATALOG_OPEN_ROOTS??'[]'));}catch{throw new StoreError('Local project locations are not configured.',503);}
 const capturedRoots=env.ASH_CATALOG_OPEN_ROOTS;
 if(!path.win32.isAbsolute(link.target)||/^(?:\\\\|\/\/)/.test(link.target)||!roots.some(root=>inside(link.target,root)))throw new StoreError('This location is outside the connected project folders.',403);
 let file:string;try{file=await (dependencies.realpath??realpath)(link.target);const info=await (dependencies.stat??stat)(file);
  if(!roots.some(root=>inside(file,root))||(link.kind==='folder'?!info.isDirectory():!info.isFile())||
    (link.kind==='note'&&!['.md','.txt','.json','.toml'].includes(path.extname(file).toLowerCase())))throw new Error();
 }catch{throw new StoreError('That saved project location is not available here.',404);}
 const latest=(await read(body.sourceOrigin,owner)).entries.find(value=>value.id===body.entryId)?.links[body.linkIndex];
 if(!latest||latest.kind!==link.kind||latest.target!==body.expectedTarget)throw new StoreError('This project link changed. Check it again before opening.',409);
 await checkSource();
 if(!ashCatalogEnabled(environment())||environment().ASH_CATALOG_OPEN_ROOTS!==capturedRoots)throw new StoreError('The connected project locations changed. Check this link again.',409);
 if(dependencies.open)await dependencies.open(file,link.kind);
 else{if(process.platform!=='win32')throw new StoreError('Opening local locations is supported on this Windows demo.',503);
  await new Promise<void>((resolve,reject)=>{const systemRoot=process.env.SystemRoot??'C:\\Windows';
   const binary=link.kind==='folder'?path.join(systemRoot,'explorer.exe'):path.join(systemRoot,'System32','notepad.exe');
   const child=spawn(binary,[file],{windowsHide:true,detached:true,stdio:'ignore'});child.once('error',()=>reject(new StoreError('The project location could not be opened.',503)));child.once('spawn',()=>{child.unref();resolve();});});}
 return {opened:true};
}
export function createAshCatalogHandlers(service=ashCatalog,open=openCatalogLink){return{
 GET:async(request:Request)=>{try{const owner=await requireOwner(request),params=new URL(request.url).searchParams;
  if([...params.keys()].some(key=>key!=='sourceOrigin'||params.getAll(key).length!==1))throw new StoreError('Invalid project catalog view.');
  return json(await service.view(originSchema.parse(params.get('sourceOrigin')),owner));}catch(error){return apiError(error);}},
 POST:async(request:Request)=>{try{const owner=await requireOwner(request);assertSameOrigin(request);return json(await service.mutate(await readJson(request),owner));}catch(error){return apiError(error);}},
 OPEN:async(request:Request)=>{try{const owner=await requireOwner(request);assertSameOrigin(request);return json(await open(await readJson(request),owner));}catch(error){return apiError(error);}},
};}
