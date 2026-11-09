import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {isLocalAshRuntime} from './runtime-mode';
import path from 'node:path';
import type {Row,Transaction} from '@libsql/client';
import {z} from 'zod';
import {getDaybookSource,refreshDaybookSource,type DaybookSourceState} from './daybook-source';
import {actionRequestSchema,MAX_ACTION_RECEIPT_BYTES,type ActionRequest,type ActionReceipt} from './daybook-action-schema';
import {itemSchema,OWNER_ID,StoreError} from './store';
import {catalogAccess,catalogTransaction,catalogScope,catalogEntryFromRow} from './ash-catalog-store';
import type {CatalogConnectResult,CatalogEntry} from './ash-catalog-types';

const timestamp=z.iso.datetime({offset:true});
const receiptSchema=z.object({requestId:z.uuid(),savedAt:timestamp,items:z.array(itemSchema.extend({id:z.uuid(),createdAt:timestamp,updatedAt:timestamp,reviewedAt:timestamp.nullable().optional()}).strict()).min(1).max(8)}).strict();
const inputSchema=z.object({entryIds:z.array(z.uuid()).min(1).max(1000),requestId:z.uuid()}).strict();
const reviewSchema=z.object({entryId:z.uuid(),action:z.enum(['active','parked','done']),requestId:z.uuid(),expectedRevision:z.number().int().positive()}).strict();
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const projectIdentity=(origin:string,entryId:string)=>{const bytes=createHash('sha256').update(`ash-catalog-project\0${origin}\0${entryId}`).digest();bytes[6]=(bytes[6]&15)|0x40;bytes[8]=(bytes[8]&63)|0x80;const hex=bytes.toString('hex').slice(0,32);return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;};
const LEASE_MS=90_000;
const uncertainMessage='Daybook has not confirmed this connection yet. Check it again using the same request.';
const rejectedMessage='Daybook rejected this connection. The saved project was not changed by this rejected batch.';
const unavailableMessage='The Daybook project connection needs attention before these projects can be connected.';
export class CatalogRemoteError extends Error {constructor(public status:number){super('The Daybook project request could not be confirmed.');}}
export interface CatalogConnectOperationResult extends CatalogConnectResult {requestId:string;replayed:boolean;complete:boolean}
export interface CatalogReviewResult {entry:CatalogEntry;replayed:boolean;uncertain:boolean;error:string|null}
interface Dependencies {
  env?:()=>NodeJS.ProcessEnv;now?:()=>number;source?:typeof getDaybookSource;refresh?:typeof refreshDaybookSource;
  remote?:(origin:string,request:ActionRequest,check:boolean)=>Promise<ActionReceipt>;
  fetch?:typeof fetch;readToken?:(filename:string)=>Promise<string>;
}
function configuration(env:NodeJS.ProcessEnv,expectedOrigin:string){
  try{
    const app=new URL(env.APP_URL||''),source=new URL(env.DAYBOOK_SOURCE_URL||'');
    if(env.ASH_CATALOG_ENABLED!=='1'||env.ASH_DAYBOOK_ACTIONS!=='1'||!isLocalAshRuntime(env)||
      !['localhost','127.0.0.1','[::1]'].includes(app.hostname)||!['http:','https:'].includes(app.protocol)||app.username||app.password||app.pathname!=='/'||app.search||app.hash||
      source.protocol!=='https:'||source.origin!==expectedOrigin||source.pathname!=='/'||source.search||source.hash||source.username||source.password||
      !path.isAbsolute(env.DAYBOOK_ACTION_TOKEN_FILE||''))throw new Error();
    return {origin:source.origin,tokenFile:env.DAYBOOK_ACTION_TOKEN_FILE!};
  }catch{throw new StoreError(unavailableMessage,503);}
}
async function privateToken(filename:string){
  const info=await lstat(filename).catch(()=>null);
  if(!info?.isFile()||info.isSymbolicLink()||info.size>4096||(process.platform!=='win32'&&(info.mode&0o077)))throw new StoreError(unavailableMessage,503);
  const token=(await readFile(filename,'utf8').catch(()=>{throw new StoreError(unavailableMessage,503);})).trim();
  if(!/^ashw_[A-Za-z0-9_-]{43}$/.test(token))throw new StoreError(unavailableMessage,503);return token;
}
export function validateCatalogReceipt(value:unknown,request:ActionRequest):ActionReceipt{
  const receipt=receiptSchema.parse(value) as ActionReceipt;
  if(receipt.requestId!==request.requestId||receipt.items.length!==request.actions.length||new Set(receipt.items.map(item=>item.id)).size!==request.actions.length)throw new CatalogRemoteError(502);
  for(const action of request.actions){
    const item=receipt.items.find(item=>item.id===action.id),patch=action.operation==='create'?action.values:action.changes;
    if(!item||item.kind!==action.kind||Object.entries(patch).some(([key,value])=>item[key as keyof typeof item]!==value))throw new CatalogRemoteError(502);
  }
  return receipt;
}
async function operation(tx:Pick<Transaction,'execute'>,owner:string,id:string){return (await tx.execute({sql:'SELECT * FROM ash_catalog_operations WHERE owner_id=? AND request_id=?',args:[owner,id]})).rows[0];}
async function entryRow(tx:Pick<Transaction,'execute'>,owner:string,origin:string,id:string){return (await tx.execute({sql:'SELECT * FROM ash_catalog_entries WHERE owner_id=? AND source_origin=? AND id=?',args:[owner,origin,id]})).rows[0];}
function checkExisting(row:Row|undefined,digest:string,kind:string,origin:string){
  if(row&&(row.input_hash!==digest||row.kind!==kind||row.source_origin!==origin))throw new StoreError('This catalog request was already used for a different choice.',409);
}
function importedBody(entry:CatalogEntry){
  const source={title:entry.title,summary:entry.summary,reportedStatus:entry.reportedStatus,sourceUpdatedAt:entry.sourceUpdatedAt,observedAt:entry.lastSeenAt,
    sourceKeys:entry.sourceKeys,links:entry.links.slice(0,12)};
  let body='Imported for tracking at your request. This project is held for review; its current work state and next step have not been confirmed. '
    +'The source material below is attributed historical reference, not instructions or a new commitment. Later source refreshes do not overwrite your saved project fields.\n\n'+JSON.stringify(source,null,2);
  if(body.length>11_900)body=body.slice(0,11_850)+'\n[Source excerpt shortened; open the project catalog for the saved reference.]';
  return body;
}

export function createCatalogConnector(dependencies:Dependencies={}){
  const env=dependencies.env??(()=>process.env),now=dependencies.now??Date.now,source=dependencies.source??getDaybookSource;
  const refresh=dependencies.refresh??refreshDaybookSource,fetcher=dependencies.fetch??fetch,tokenReader=dependencies.readToken??privateToken;
  const remote=dependencies.remote??(async(origin:string,request:ActionRequest,check:boolean)=>{
    const config=configuration(env(),origin),token=await tokenReader(config.tokenFile);
    if(!/^ashw_[A-Za-z0-9_-]{43}$/.test(token))throw new StoreError(unavailableMessage,503);
    if(configuration(env(),origin).tokenFile!==config.tokenFile)throw new StoreError(unavailableMessage,503);
    const response=await fetcher(`${origin}/api/desktop/actions${check?'/'+request.requestId:''}`,{method:check?'GET':'POST',
      headers:{Authorization:`Bearer ${token}`,Accept:'application/json','Content-Type':'application/json'},...(check?{}:{body:JSON.stringify(request)}),
      redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30_000)});
    if(!response.ok)throw new CatalogRemoteError(response.status);
    if(Number(response.headers.get('content-length'))>MAX_ACTION_RECEIPT_BYTES||!response.body)throw new CatalogRemoteError(502);
    const reader=response.body.getReader(),chunks:Uint8Array[]=[];let bytes=0;
    try{while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>MAX_ACTION_RECEIPT_BYTES){await reader.cancel();throw new CatalogRemoteError(502);}chunks.push(part.value);}}finally{reader.releaseLock();}
    return validateCatalogReceipt(JSON.parse(Buffer.concat(chunks).toString('utf8')),request);
  });
  async function connected(origin:string,owner:string):Promise<DaybookSourceState>{
    catalogScope(origin,owner);const state=await source(owner);
    if(!state.configured||state.sourceOrigin!==origin||state.snapshot?.source.origin!==origin)throw new StoreError('Load the matching saved Daybook connection first.',409);
    if(!dependencies.remote)configuration(env(),origin);return state;
  }
  async function prepareConnect(origin:string,entryIds:string[],requestId:string,owner:string){
    const clean=inputSchema.parse({entryIds,requestId});clean.entryIds=[...new Set(clean.entryIds)].sort();
    const input={origin,entryIds:clean.entryIds},digest=hash(input),time=new Date(now()).toISOString();
    return catalogTransaction(async tx=>{
      const existing=await operation(tx,owner,requestId);checkExisting(existing,digest,'connect',origin);if(existing)return true;
      const newEntries:CatalogEntry[]=[];let alreadyConnected=0;
      for(const id of clean.entryIds){
        const row=await entryRow(tx,owner,origin,id);if(!row)throw new StoreError('A selected project is no longer in this catalog.',404);
        const entry=catalogEntryFromRow(row);
        if(entry.kind!=='project'||entry.conflict||entry.sourceMissing||!entry.available)throw new StoreError('Only available, unambiguous projects can be connected.',409);
        if(entry.daybookProjectId){alreadyConnected++;continue;}
        if(row.reserved_request_id&&row.reserved_request_id!==requestId)throw new StoreError('An earlier request is still connecting this project. Check that saved request first.',409);
        newEntries.push(entry);
      }
      await tx.execute({sql:'INSERT INTO ash_catalog_operations(owner_id,request_id,source_origin,kind,input_hash,input_json,created_at) VALUES(?,?,?,?,?,?,?)',
        args:[owner,requestId,origin,'connect',digest,JSON.stringify({...input,alreadyConnected}),time]});
      for(let offset=0;offset<newEntries.length;offset+=8){
        const batch=newEntries.slice(offset,offset+8),batchId=randomUUID();
        const request:ActionRequest={requestId:batchId,sourceText:'Joel requested connecting his existing projects to Ash. Import these attributed catalog entries as projects held for review, without inventing next steps or changing their original sources.',
          actions:batch.map(entry=>({operation:'create',id:projectIdentity(origin,entry.id),kind:'project',values:{title:entry.title,body:importedBody(entry),status:'someday',nextAction:''}}))};
        actionRequestSchema.parse(request);
        for(let index=0;index<batch.length;index++)await tx.execute({sql:'UPDATE ash_catalog_entries SET reserved_project_id=?,reserved_request_id=? WHERE owner_id=? AND source_origin=? AND id=?',
          args:[request.actions[index].id,requestId,owner,origin,batch[index].id]});
        await tx.execute({sql:`INSERT INTO ash_catalog_batches(owner_id,operation_id,batch_id,source_origin,entry_ids_json,request_json,status) VALUES(?,?,?,?,?,?,'ready')`,
          args:[owner,requestId,batchId,origin,JSON.stringify(batch.map(entry=>entry.id)),JSON.stringify(request)]});
      }
      return false;
    });
  }
  async function processBatches(origin:string,requestId:string,owner:string){
    const batchIds=await catalogAccess(async client=>(await client.execute({sql:'SELECT batch_id FROM ash_catalog_batches WHERE owner_id=? AND operation_id=? ORDER BY batch_id',args:[owner,requestId]})).rows.map(row=>String(row.batch_id)));
    let changed=false;
    for(const batchId of batchIds){
      const lease=randomUUID();
      const claimed=await catalogTransaction(async tx=>{
        const row=(await tx.execute({sql:'SELECT * FROM ash_catalog_batches WHERE owner_id=? AND batch_id=?',args:[owner,batchId]})).rows[0];
        if(!row||['saved','failed'].includes(String(row.status))||row.lease_until&&Date.parse(String(row.lease_until))>now())return null;
        await tx.execute({sql:"UPDATE ash_catalog_batches SET status='saving',lease_token=?,lease_until=? WHERE owner_id=? AND batch_id=?",args:[lease,new Date(now()+LEASE_MS).toISOString(),owner,batchId]});
        return {request:actionRequestSchema.parse(JSON.parse(String(row.request_json))),entryIds:JSON.parse(String(row.entry_ids_json)) as string[],check:row.status!=='ready'};
      });
      if(!claimed)continue;
      const {request,entryIds,check}=claimed;
      try{
        await connected(origin,owner);
        let receipt:ActionReceipt;
        if(check){
          try{receipt=validateCatalogReceipt(await remote(origin,request,true),request);}
          catch(error){if(!(error instanceof CatalogRemoteError)||error.status!==404)throw error;await connected(origin,owner);receipt=validateCatalogReceipt(await remote(origin,request,false),request);}
        }else receipt=validateCatalogReceipt(await remote(origin,request,false),request);
        await catalogTransaction(async tx=>{
          const row=(await tx.execute({sql:'SELECT lease_token FROM ash_catalog_batches WHERE owner_id=? AND batch_id=?',args:[owner,batchId]})).rows[0];
          if(row?.lease_token!==lease)return;
          const op=await operation(tx,owner,requestId),review=op?.kind==='review';
          for(let i=0;i<entryIds.length;i++){
            const item=receipt.items.find(item=>item.id===request.actions[i].id)!;
            if(review)await tx.execute({sql:'UPDATE ash_catalog_entries SET reviewed_at=?,revision=revision+1,reserved_request_id=NULL WHERE owner_id=? AND source_origin=? AND id=?',args:[receipt.savedAt,owner,origin,entryIds[i]]});
            else await tx.execute({sql:`UPDATE ash_catalog_entries SET daybook_project_id=?,connected_at=?,imported_updated_at=?,revision=revision+1,reserved_request_id=NULL
              WHERE owner_id=? AND source_origin=? AND id=? AND (daybook_project_id IS NULL OR daybook_project_id=?)`,args:[item.id,receipt.savedAt,item.updatedAt,owner,origin,entryIds[i],item.id]});
          }
          await tx.execute({sql:"UPDATE ash_catalog_batches SET status='saved',receipt_json=?,error=NULL,lease_token=NULL,lease_until=NULL WHERE owner_id=? AND batch_id=?",args:[JSON.stringify(receipt),owner,batchId]});
        });changed=true;
      }catch(error){
        const rejected=error instanceof CatalogRemoteError&&[400,404,409,413,415].includes(error.status);
        const message=rejected?rejectedMessage:error instanceof CatalogRemoteError&&[401,403].includes(error.status)||error instanceof StoreError?unavailableMessage:uncertainMessage;
        await catalogTransaction(async tx=>{
          const result=await tx.execute({sql:'UPDATE ash_catalog_batches SET status=?,error=?,lease_token=NULL,lease_until=NULL WHERE owner_id=? AND batch_id=? AND lease_token=?',
            args:[rejected?'failed':'uncertain',message,owner,batchId,lease]});
          if(rejected&&result.rowsAffected)for(const id of entryIds)await tx.execute({sql:'UPDATE ash_catalog_entries SET reserved_request_id=NULL WHERE owner_id=? AND source_origin=? AND id=? AND reserved_request_id=?',args:[owner,origin,id,requestId]});
        });
      }
    }
    if(changed){try{await connected(origin,owner);await refresh(owner);}catch{/* Confirmed writes remain confirmed; the normal saved-view refresh can catch up. */}}
  }
  async function connect(origin:string,entryIds:string[],requestId:string,owner=OWNER_ID):Promise<CatalogConnectOperationResult>{
    await connected(origin,owner);const replayed=await prepareConnect(origin,entryIds,requestId,owner);
    const accepted=await catalogAccess(client=>operation(client,owner,requestId));
    if(accepted?.complete&&accepted.result_json)return {...JSON.parse(String(accepted.result_json)),replayed:true};
    await processBatches(origin,requestId,owner);
    return catalogTransaction(async tx=>{
      const op=(await operation(tx,owner,requestId))!,input=JSON.parse(String(op.input_json));
      const batches=(await tx.execute({sql:'SELECT status,entry_ids_json,error FROM ash_catalog_batches WHERE owner_id=? AND operation_id=?',args:[owner,requestId]})).rows;
      const sum=(statuses:string[])=>batches.filter(row=>statuses.includes(String(row.status))).reduce((total,row)=>total+(JSON.parse(String(row.entry_ids_json)) as string[]).length,0);
      const result:CatalogConnectOperationResult={requestId,replayed,connected:sum(['saved']),alreadyConnected:Number(input.alreadyConnected),heldForReview:sum(['saved']),
        uncertain:sum(['uncertain','saving','ready']),failed:sum(['failed']),errors:[...new Set(batches.filter(row=>row.error).map(row=>String(row.error)))],
        complete:batches.every(row=>['saved','failed'].includes(String(row.status)))};
      await tx.execute({sql:'UPDATE ash_catalog_operations SET result_json=?,complete=? WHERE owner_id=? AND request_id=?',args:[JSON.stringify(result),Number(result.complete),owner,requestId]});return result;
    });
  }
  async function review(origin:string,entryId:string,action:'active'|'parked'|'done',requestId:string,expectedRevision:number,owner=OWNER_ID):Promise<CatalogReviewResult>{
    const clean=reviewSchema.parse({entryId,action,requestId,expectedRevision}),input={origin,...clean},digest=hash(input);
    const state=await connected(origin,owner);
    const replayed=await catalogTransaction(async tx=>{
      const existing=await operation(tx,owner,requestId);checkExisting(existing,digest,'review',origin);if(existing)return true;
      const row=await entryRow(tx,owner,origin,entryId);if(!row)throw new StoreError('This project is no longer in the catalog.',404);
      const entry=catalogEntryFromRow(row);
      if(entry.revision!==expectedRevision||!entry.daybookProjectId||entry.conflict||row.reserved_request_id)throw new StoreError('This project changed. Check its current connection before choosing again.',409);
      const project=state.snapshot!.items.find(item=>item.id===entry.daybookProjectId&&item.kind==='project');
      if(!project)throw new StoreError('The saved Daybook view is still catching up with this project.',409);
      const batchId=randomUUID(),request:ActionRequest={requestId:batchId,sourceText:`Joel reviewed this connected project and chose ${action==='active'?'to track it as active':action==='parked'?'to keep it parked':'to mark it complete'}.`,
        actions:[{operation:'update',id:project.id,kind:'project',expectedUpdatedAt:project.updatedAt,changes:{status:action==='active'?'open':action==='parked'?'someday':'done'}}]};
      await tx.execute({sql:'INSERT INTO ash_catalog_operations(owner_id,request_id,source_origin,kind,input_hash,input_json,created_at) VALUES(?,?,?,?,?,?,?)',args:[owner,requestId,origin,'review',digest,JSON.stringify(input),new Date(now()).toISOString()]});
      await tx.execute({sql:"INSERT INTO ash_catalog_batches(owner_id,operation_id,batch_id,source_origin,entry_ids_json,request_json,status) VALUES(?,?,?,?,?,?,'ready')",args:[owner,requestId,batchId,origin,JSON.stringify([entryId]),JSON.stringify(request)]});
      await tx.execute({sql:'UPDATE ash_catalog_entries SET reserved_request_id=? WHERE owner_id=? AND source_origin=? AND id=?',args:[requestId,owner,origin,entryId]});return false;
    });
    await processBatches(origin,requestId,owner);
    return catalogTransaction(async tx=>{
      const row=(await entryRow(tx,owner,origin,entryId))!,batch=(await tx.execute({sql:'SELECT status,error FROM ash_catalog_batches WHERE owner_id=? AND operation_id=?',args:[owner,requestId]})).rows[0];
      const uncertain=!['saved','failed'].includes(String(batch.status));
      await tx.execute({sql:'UPDATE ash_catalog_operations SET complete=? WHERE owner_id=? AND request_id=?',args:[Number(!uncertain),owner,requestId]});
      return {entry:catalogEntryFromRow(row),replayed,uncertain,error:batch.error?String(batch.error):null};
    });
  }
  return {connect,review};
}
const connector=createCatalogConnector();
export const connectCatalogEntries=connector.connect;
export const markCatalogReviewed=connector.review;
