import { apiError, json, requireOwner } from './auth';
import { isLocalAshRuntime } from './runtime-mode';
import { createAshRoutines } from './ash-routines';
import { createAshRoutinesWorker, ashRoutinesEnabled } from './ash-routines-auto';
import { defaultRoutineDefinitions, runChannelRoutine, capturePcFundingSource } from './ash-routine-adapters';
import { runFundingRoutine, getFundingMonitoringStatus, readFundingReviewItem } from './ash-funding-monitor';
import { createRoutineDispatcher } from './ash-routine-dispatch';

type Runtime={service:ReturnType<typeof createAshRoutines>;dispatcher:ReturnType<typeof createRoutineDispatcher>};
const registry=globalThis as typeof globalThis&{__ashRoutineRuntime?:Promise<Runtime>;__ashRoutineWorker?:ReturnType<typeof createAshRoutinesWorker>};
export async function getAshRoutineRuntime():Promise<Runtime>{
  if(!isLocalAshRuntime()||process.env.ASH_DATA_HOST!=='mac')throw Error('Routines are owned by the central Mac service.');
  return registry.__ashRoutineRuntime??=(async()=>{
    const service=createAshRoutines({adapters:{funding:context=>runFundingRoutine(context,{captureOutreach:()=>capturePcFundingSource()}),
      stream:runChannelRoutine,chaos:runChannelRoutine,pokelympics:async context=>(await import('./ash-routine-owner')).runPokelympicsRoutine(context)}});
    await service.register(defaultRoutineDefinitions());
    return{service,dispatcher:createRoutineDispatcher(service)};
  })().catch(error=>{registry.__ashRoutineRuntime=undefined;throw error;});
}
export async function getAshRoutineStatus(owner='owner'){
  if(owner!=='owner')throw Error('Unknown owner.');
  if(!ashRoutinesEnabled()||process.env.ASH_DATA_HOST!=='mac')return{configured:false,host:'Mac mini',routines:[],alerts:[],delegations:{queued:0,running:0,uncertain:0}};
  const {service}=await getAshRoutineRuntime(),status=await service.status();
  return{configured:true,host:'Mac mini',routines:status.routines.map(row=>({id:row.definition.id,name:row.definition.name,enabled:row.definition.enabled,
    state:row.state,nextDueAt:row.nextDueAt,lastRun:row.lastRun?{startedAt:row.lastRun.startedAt,finishedAt:row.lastRun.finishedAt,status:row.lastRun.status,summary:row.lastRun.summary}:null})),
    alerts:status.alerts.filter(x=>!x.resolvedAt).map(x=>({key:x.key,routineId:x.routineId,message:x.message,firstSeenAt:x.firstSeenAt})),
    delegations:{queued:status.delegations.queued??0,running:status.delegations.running??0,uncertain:status.delegations.uncertain??0}};
}
export async function startAshRoutineRuntime(){
  if(!ashRoutinesEnabled()||process.env.ASH_DATA_HOST!=='mac')return;
  const runtime=await getAshRoutineRuntime();
  if(registry.__ashRoutineWorker)return;
  const worker=createAshRoutinesWorker({tick:async()=>{
    await runtime.service.tick();
    if(process.env.ASH_ROUTINE_DELEGATION_ENABLED==='1')void runtime.dispatcher.tick().catch(()=>{});
  }});
  registry.__ashRoutineWorker=worker;process.once('exit',()=>worker.stop());worker.start();
}
export function createRoutineReadHandlers(dependencies:{owner?:typeof requireOwner;status?:(owner:string)=>Promise<unknown>;funding?:(owner:string)=>Promise<unknown>;review?:(id:string,owner:string)=>Promise<unknown>}={}){
  const owner=dependencies.owner??requireOwner;
  return{routines:async(request:Request)=>{try{return json(await(dependencies.status??getAshRoutineStatus)(await owner(request)));}catch(error){return apiError(error);}},
    funding:async(request:Request)=>{try{return json(await(dependencies.funding??getFundingMonitoringStatus)(await owner(request)));}catch(error){return apiError(error);}},
    review:async(request:Request,route:{params:Promise<{id:string}>})=>{try{const currentOwner=await owner(request);return json(await(dependencies.review??readFundingReviewItem)((await route.params).id,currentOwner));}catch(error){return apiError(error);}}};
}
