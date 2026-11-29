import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {Client,Transaction,Row} from '@libsql/client';
import {z} from 'zod';
import {db,OWNER_ID,StoreError} from './store';
import {mergeCatalogChat} from './ash-catalog-chat-merge';
import type {CatalogObservation,CatalogDiscoveredEntry,CatalogEntry,CatalogChat,CatalogState,CatalogProjectContext,CatalogSourceReport} from './ash-catalog-types';

const text=(max:number)=>z.string().max(max).refine(value=>!value.includes('\0'));
const stamp=z.iso.datetime({offset:true});
const optionalStamp=stamp.nullable();
const sourceKey=text(2300).min(1).regex(/^[a-z][a-z_]*:/);
const absolutePath=text(2048).refine(value=>path.win32.isAbsolute(value)||path.posix.isAbsolute(value));
const chatUrl=(value:string)=>/^codex:\/\/threads\/[0-9a-f-]{36}$/i.test(value)||/^https:\/\/chatgpt\.com\/c\/[0-9a-f-]{36}$/i.test(value);
export const catalogLinkSchema=z.object({kind:z.enum(['web','chat','folder','note']),label:text(300).min(1),target:text(4096).min(1)}).strict().superRefine((link,ctx)=>{
  let valid=false;
  if(link.kind==='chat')valid=chatUrl(link.target);
  else if(link.kind==='folder'||link.kind==='note')valid=absolutePath.safeParse(link.target).success;
  else try{const url=new URL(link.target);valid=url.protocol==='https:'&&!url.username&&!url.password;}catch{}
  if(!valid)ctx.addIssue({code:'custom',path:['target'],message:'Unsupported catalog link.'});
});
export const catalogEntrySchema=z.object({sourceKeys:z.array(sourceKey).min(1).max(100),title:text(300).trim().min(1),
  kind:z.enum(['project','collection','worktree','folder']),paths:z.array(absolutePath).max(100),links:z.array(catalogLinkSchema).max(100),
  summary:text(6000),sourceUpdatedAt:optionalStamp,reportedStatus:text(300).nullable(),aliases:z.array(text(300)).max(100),available:z.boolean()}).strict();
export const catalogChatSchema=z.object({key:sourceKey,source:z.enum(['codex','chatgpt']),id:z.uuid(),hostId:text(300).nullable(),
  title:text(300).min(1),summary:text(6000),updatedAt:optionalStamp,projectSourceKeys:z.array(sourceKey).max(100),cwd:absolutePath.nullable(),
  url:text(4096).refine(chatUrl).nullable(),pinned:z.boolean(),available:z.boolean(),
  evidence:z.object({title:stamp.optional(),summary:stamp.optional(),pinned:stamp.optional(),cwd:stamp.optional(),unresolvedProject:stamp.optional(),
    project:z.object({kind:z.enum(['explicit','directory']),observedAt:stamp}).strict().optional()}).strict().optional()}).strict();
export const catalogSourceSchema=z.object({key:text(100).regex(/^[a-z][a-z_]*$/),state:z.enum(['current','partial','unavailable']),observedAt:optionalStamp,
  coverage:text(2000),count:z.number().int().min(0).max(1_000_000),error:text(2000).nullable()}).strict();
export const catalogObservationSchema=z.object({formatVersion:z.literal(1),observedAt:stamp,sources:z.array(catalogSourceSchema).max(30),
  entries:z.array(catalogEntrySchema).max(10_000),chats:z.array(catalogChatSchema).max(20_000)}).strict().superRefine((value,ctx)=>{
  const keys=value.entries.flatMap(entry=>entry.sourceKeys);
  if(new Set(keys).size!==keys.length||new Set(value.chats.map(chat=>chat.key)).size!==value.chats.length||new Set(value.sources.map(source=>source.key)).size!==value.sources.length)
    ctx.addIssue({code:'custom',message:'Duplicate catalog identity.'});
  for(const chat of value.chats){
    const evidence=chat.evidence;
    if(evidence&&[evidence.title,evidence.summary,evidence.pinned,evidence.cwd,evidence.unresolvedProject,evidence.project?.observedAt].some(stamp=>stamp&&Date.parse(stamp)>Date.parse(value.observedAt)+60_000))
      ctx.addIssue({code:'custom',message:'Catalog evidence is newer than its observation.'});
  }
});
const initialized=new WeakMap<Client,Promise<void>>(),queues=new WeakMap<Client,Promise<void>>();
export function catalogScope(origin:string,owner:string=OWNER_ID){
  if(owner!==OWNER_ID)throw new StoreError('Unknown owner.',403);
  return z.string().max(2048).refine(value=>{try{const url=new URL(value);return url.protocol==='https:'&&url.origin===value&&!url.username&&!url.password;}catch{return false;}}).parse(origin);
}
export async function catalogDatabase(){
  const client=await db();
  if(!initialized.has(client)){
    const ready=client.batch([
      `CREATE TABLE IF NOT EXISTS ash_catalog_state(owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,observed_at TEXT,sources_json TEXT NOT NULL DEFAULT '[]',refresh_until TEXT,last_error TEXT,PRIMARY KEY(owner_id,source_origin))`,
      `CREATE TABLE IF NOT EXISTS ash_catalog_entries(owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,payload TEXT NOT NULL,
        daybook_project_id TEXT,connected_at TEXT,imported_updated_at TEXT,reviewed_at TEXT,last_seen_at TEXT NOT NULL,source_missing INTEGER NOT NULL DEFAULT 0,conflict INTEGER NOT NULL DEFAULT 0,
        reserved_project_id TEXT,reserved_request_id TEXT,PRIMARY KEY(owner_id,source_origin,id))`,
      `CREATE UNIQUE INDEX IF NOT EXISTS ash_catalog_daybook_identity ON ash_catalog_entries(owner_id,source_origin,daybook_project_id) WHERE daybook_project_id IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS ash_catalog_keys(owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,source_key TEXT NOT NULL,entry_id TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin,source_key))`,
      `CREATE TABLE IF NOT EXISTS ash_catalog_chats(owner_id TEXT NOT NULL,source_origin TEXT NOT NULL,chat_key TEXT NOT NULL,payload TEXT NOT NULL,last_seen_at TEXT NOT NULL,PRIMARY KEY(owner_id,source_origin,chat_key))`,
      `CREATE TABLE IF NOT EXISTS ash_catalog_operations(owner_id TEXT NOT NULL,request_id TEXT NOT NULL,source_origin TEXT NOT NULL,kind TEXT NOT NULL,input_hash TEXT NOT NULL,input_json TEXT NOT NULL,result_json TEXT,complete INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,PRIMARY KEY(owner_id,request_id))`,
      `CREATE TABLE IF NOT EXISTS ash_catalog_batches(owner_id TEXT NOT NULL,operation_id TEXT NOT NULL,batch_id TEXT NOT NULL,source_origin TEXT NOT NULL,entry_ids_json TEXT NOT NULL,request_json TEXT NOT NULL,
        status TEXT NOT NULL,receipt_json TEXT,error TEXT,lease_token TEXT,lease_until TEXT,PRIMARY KEY(owner_id,batch_id))`,
    ],'write').then(()=>{});
    initialized.set(client,ready);ready.catch(()=>initialized.delete(client));
  }
  await initialized.get(client);return client;
}
/** Serializes this module's SQLite work; never await provider I/O inside the callback. */
export async function catalogAccess<T>(work:(client:Client)=>Promise<T>):Promise<T>{
  const client=await catalogDatabase(),before=queues.get(client)??Promise.resolve();let release!:()=>void;
  const after=new Promise<void>(resolve=>{release=resolve;});queues.set(client,after);await before;
  try{return await work(client);}finally{release();if(queues.get(client)===after)queues.delete(client);}
}
export async function catalogTransaction<T>(work:(tx:Transaction)=>Promise<T>):Promise<T>{return catalogAccess(async client=>{
  const tx=await client.transaction('write');try{const result=await work(tx);await tx.commit();return result;}catch(error){await tx.rollback().catch(()=>{});throw error;}finally{tx.close();}
});}
export function catalogEntryFromRow(row:Row):CatalogEntry{
  return {...catalogEntrySchema.parse(JSON.parse(String(row.payload))),id:String(row.id),revision:Number(row.revision),
    daybookProjectId:row.daybook_project_id==null?null:String(row.daybook_project_id),connectedAt:row.connected_at==null?null:String(row.connected_at),
    importedUpdatedAt:row.imported_updated_at==null?null:String(row.imported_updated_at),reviewedAt:row.reviewed_at==null?null:String(row.reviewed_at),
    lastSeenAt:String(row.last_seen_at),sourceMissing:Boolean(row.source_missing),conflict:Boolean(row.conflict)};
}
const unique=(values:string[])=>[...new Set(values)].sort();
const prefix=(value:string)=>value.slice(0,value.indexOf(':'));
function combineObservedMetadata(previous:CatalogDiscoveredEntry,incoming:CatalogDiscoveredEntry):CatalogDiscoveredEntry{
  const oldSummary=previous.summary.trim(),newSummary=incoming.summary.trim();
  const summary=!oldSummary?newSummary:!newSummary||oldSummary.includes(newSummary)?oldSummary:newSummary.includes(oldSummary)?newSummary:
    `${oldSummary}\n\nAdditional observed source context:\n${newSummary}`.slice(0,6000);
  const links=[...new Map([...previous.links,...incoming.links].map(link=>[`${link.kind}\0${link.target}`,link])).values()]
    .sort((a,b)=>`${a.kind}\0${a.target}`.localeCompare(`${b.kind}\0${b.target}`));
  // A degraded source read cannot erase the other contributor's last useful evidence.
  // Scalar values remain explicitly source metadata, not inferred owner decisions.
  return catalogEntrySchema.parse({title:incoming.title,kind:incoming.kind,available:incoming.available,sourceKeys:unique([...previous.sourceKeys,...incoming.sourceKeys]),
    paths:unique([...previous.paths,...incoming.paths]),links,summary,
    aliases:unique([...previous.aliases,...incoming.aliases,...(previous.title!==incoming.title?[previous.title]:[])]),
    reportedStatus:incoming.reportedStatus??previous.reportedStatus,
    sourceUpdatedAt:!incoming.sourceUpdatedAt?previous.sourceUpdatedAt:!previous.sourceUpdatedAt?incoming.sourceUpdatedAt:
      Date.parse(previous.sourceUpdatedAt)>Date.parse(incoming.sourceUpdatedAt)?previous.sourceUpdatedAt:incoming.sourceUpdatedAt});
}

export async function applyCatalogObservation(origin:string,input:CatalogObservation,owner=OWNER_ID):Promise<CatalogState>{
  catalogScope(origin,owner);
  if(Buffer.byteLength(JSON.stringify(input),'utf8')>24*1024*1024)throw new StoreError('The project catalog is too large to save completely.',413);
  const observation=catalogObservationSchema.parse(input);
  if(Date.parse(observation.observedAt)>Date.now()+5*60_000)throw new StoreError('The project catalog has an invalid observation time.');
  await catalogTransaction(async tx=>{
    const existingState=(await tx.execute({sql:'SELECT * FROM ash_catalog_state WHERE owner_id=? AND source_origin=?',args:[owner,origin]})).rows[0];
    if(existingState?.observed_at&&Date.parse(String(existingState.observed_at))>Date.parse(observation.observedAt))throw new StoreError('A newer project catalog is already saved.',409);
    const oldSources:CatalogSourceReport[]=existingState?JSON.parse(String(existingState.sources_json)):[];
    const sources=[...new Map([...oldSources,...observation.sources].map(source=>[source.key,source])).values()];
    const rows=(await tx.execute({sql:'SELECT * FROM ash_catalog_entries WHERE owner_id=? AND source_origin=?',args:[owner,origin]})).rows;
    const byId=new Map(rows.map(row=>[String(row.id),row]));
    const keys=(await tx.execute({sql:'SELECT source_key,entry_id FROM ash_catalog_keys WHERE owner_id=? AND source_origin=?',args:[owner,origin]})).rows;
    const byKey=new Map(keys.map(row=>[String(row.source_key),String(row.entry_id)]));
    const seen=new Set<string>();
    const completeSources=new Set(observation.sources.filter(source=>source.state==='current').map(source=>source.key));
    for(const incoming of observation.entries){
      let matches=unique(incoming.sourceKeys.map(key=>byKey.get(key)).filter((id):id is string=>!!id));
      let consolidated=false;
      if(matches.length>1){
        const candidates=matches.map(id=>byId.get(id)!);
        const unused=candidates.every(row=>!row.daybook_project_id&&!row.connected_at&&!row.imported_updated_at&&!row.reviewed_at&&!row.reserved_project_id&&!row.reserved_request_id);
        const referenced=unused?(await tx.execute({sql:`SELECT 1 FROM ash_catalog_batches AS batch,json_each(batch.entry_ids_json) AS entry
          WHERE batch.owner_id=? AND batch.source_origin=? AND entry.value IN (${matches.map(()=>'?').join(',')}) LIMIT 1`,args:[owner,origin,...matches]})).rows.length:true;
        if(!unused||referenced){
          for(const id of matches){seen.add(id);await tx.execute({sql:'UPDATE ash_catalog_entries SET conflict=1,revision=revision+1,last_seen_at=? WHERE owner_id=? AND source_origin=? AND id=?',args:[observation.observedAt,owner,origin,id]});}
          continue;
        }
        // Explicit source aliases may join discoveries made before either was used.
        // Never move an identity that any accepted write, even a failed one, referred to.
        const winner=matches[0],winnerRow=byId.get(winner)!;
        let merged:CatalogDiscoveredEntry=catalogEntryFromRow(winnerRow);
        for(const id of matches.slice(1))merged=combineObservedMetadata(merged,catalogEntryFromRow(byId.get(id)!));
        byId.set(winner,{...winnerRow,payload:JSON.stringify(catalogEntrySchema.parse({sourceKeys:merged.sourceKeys,title:merged.title,kind:merged.kind,
          paths:merged.paths,links:merged.links,summary:merged.summary,sourceUpdatedAt:merged.sourceUpdatedAt,reportedStatus:merged.reportedStatus,aliases:merged.aliases,available:merged.available})),
          revision:Math.max(...candidates.map(row=>Number(row.revision))),conflict:0});
        for(const id of matches.slice(1)){
          await tx.execute({sql:'UPDATE ash_catalog_keys SET entry_id=? WHERE owner_id=? AND source_origin=? AND entry_id=?',args:[winner,owner,origin,id]});
          await tx.execute({sql:'DELETE FROM ash_catalog_entries WHERE owner_id=? AND source_origin=? AND id=?',args:[owner,origin,id]});
          byId.delete(id);seen.add(id);
        }
        for(const [key,id] of byKey)if(matches.includes(id))byKey.set(key,winner);
        matches=[winner];consolidated=true;
      }
      const id=matches[0]??randomUUID(),old=byId.get(id),previous=old?catalogEntryFromRow(old):null;
      const retainPrevious=previous&&(consolidated||seen.has(id)||previous.sourceKeys.some(key=>!completeSources.has(prefix(key))));
      const metadata=retainPrevious?combineObservedMetadata(previous,incoming):incoming;
      const payload={...metadata,sourceKeys:unique([...(previous?.sourceKeys??[]),...metadata.sourceKeys])};
      const serialized=JSON.stringify(payload),changed=consolidated||!old||String(old.payload)!==serialized||Boolean(old.source_missing);
      const revision=old?Number(old.revision)+Number(changed):1;
      await tx.execute({sql:`INSERT INTO ash_catalog_entries(owner_id,source_origin,id,revision,payload,last_seen_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(owner_id,source_origin,id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,last_seen_at=excluded.last_seen_at,source_missing=0${consolidated?',conflict=0':''}`,
        args:[owner,origin,id,revision,serialized,observation.observedAt]});
      // Two previously joined identities can arrive as separate groups in a later read.
      // Keep the just-saved payload available so the second group cannot replace the first.
      byId.set(id,{...(old??{}),length:old?.length??0,id,revision,payload:serialized,last_seen_at:observation.observedAt,source_missing:0});
      for(const key of payload.sourceKeys){await tx.execute({sql:'INSERT OR IGNORE INTO ash_catalog_keys(owner_id,source_origin,source_key,entry_id) VALUES(?,?,?,?)',args:[owner,origin,key,id]});byKey.set(key,id);}
      seen.add(id);
    }
    for(const row of rows){
      if(seen.has(String(row.id)))continue;
      const entry=catalogEntryFromRow(row);
      if(entry.sourceKeys.every(key=>completeSources.has(prefix(key)))&&!entry.sourceMissing)
        await tx.execute({sql:'UPDATE ash_catalog_entries SET source_missing=1,revision=revision+1 WHERE owner_id=? AND source_origin=? AND id=?',args:[owner,origin,entry.id]});
    }
    const savedChats=new Map((await tx.execute({sql:'SELECT chat_key,payload,last_seen_at FROM ash_catalog_chats WHERE owner_id=? AND source_origin=?',args:[owner,origin]})).rows
      .map(row=>[String(row.chat_key),row]));
    for(const chat of observation.chats){
      const previous=savedChats.get(chat.key);
      const merged=previous?mergeCatalogChat(catalogChatSchema.parse(JSON.parse(String(previous.payload))),chat,String(previous.last_seen_at)):chat;
      await tx.execute({sql:`INSERT INTO ash_catalog_chats(owner_id,source_origin,chat_key,payload,last_seen_at) VALUES(?,?,?,?,?)
        ON CONFLICT(owner_id,source_origin,chat_key) DO UPDATE SET payload=excluded.payload,last_seen_at=excluded.last_seen_at`,args:[owner,origin,chat.key,JSON.stringify(merged),observation.observedAt]});
    }
    // Desktop recent-chat listings are partial. An absent chat is never deleted or inferred archived here.
    await tx.execute({sql:`INSERT INTO ash_catalog_state(owner_id,source_origin,observed_at,sources_json,refresh_until,last_error) VALUES(?,?,?,?,NULL,NULL)
      ON CONFLICT(owner_id,source_origin) DO UPDATE SET observed_at=excluded.observed_at,sources_json=excluded.sources_json,refresh_until=NULL,last_error=NULL`,
      args:[owner,origin,observation.observedAt,JSON.stringify(sources)]});
  });
  return getCatalogState(origin,owner);
}
export async function getCatalogState(origin:string,owner=OWNER_ID):Promise<CatalogState>{
  catalogScope(origin,owner);return catalogAccess(async client=>{
    const row=(await client.execute({sql:'SELECT * FROM ash_catalog_state WHERE owner_id=? AND source_origin=?',args:[owner,origin]})).rows[0];
    const entries=(await client.execute({sql:'SELECT * FROM ash_catalog_entries WHERE owner_id=? AND source_origin=? ORDER BY id',args:[owner,origin]})).rows.map(catalogEntryFromRow);
    const chats=(await client.execute({sql:'SELECT payload FROM ash_catalog_chats WHERE owner_id=? AND source_origin=? ORDER BY chat_key',args:[owner,origin]})).rows.map(row=>catalogChatSchema.parse(JSON.parse(String(row.payload))));
    return {sourceOrigin:origin,entries,chats,sources:row?JSON.parse(String(row.sources_json)):[],observedAt:row?.observed_at?String(row.observed_at):null,
      refreshing:!!row?.refresh_until&&Date.parse(String(row.refresh_until))>Date.now(),lastError:row?.last_error?String(row.last_error):null};
  });
}
export async function setCatalogRefreshState(origin:string,value:{refreshing:boolean;lastError:string|null},owner=OWNER_ID){
  catalogScope(origin,owner);z.object({refreshing:z.boolean(),lastError:text(2000).nullable()}).strict().parse(value);
  await catalogAccess(client=>client.execute({sql:`INSERT INTO ash_catalog_state(owner_id,source_origin,refresh_until,last_error) VALUES(?,?,?,?)
    ON CONFLICT(owner_id,source_origin) DO UPDATE SET refresh_until=excluded.refresh_until,last_error=excluded.last_error`,
    args:[owner,origin,value.refreshing?new Date(Date.now()+120_000).toISOString():null,value.lastError]}));
}
export async function getCatalogProjectContext(origin:string,projectId:string,owner=OWNER_ID):Promise<CatalogProjectContext|null>{
  catalogScope(origin,owner);z.uuid().parse(projectId);const state=await getCatalogState(origin,owner);
  const entry=state.entries.find(entry=>entry.daybookProjectId===projectId);if(!entry)return null;
  const keys=new Set(entry.sourceKeys);
  return {paths:entry.conflict ? [] : entry.paths,catalogId:entry.id,needsReview:!entry.reviewedAt,summary:entry.summary,reportedStatus:entry.reportedStatus,sourceUpdatedAt:entry.sourceUpdatedAt,
    observedAt:entry.lastSeenAt,links:entry.links,chats:state.chats.filter(chat=>chat.projectSourceKeys.some(key=>keys.has(key))),sourceMissing:entry.sourceMissing||!entry.available};
}
