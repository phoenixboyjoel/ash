import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from './auth';
import { getDaybookSource } from './daybook-source';
import { prepareAshMemoryCorrection } from './ash-memory';
import { ashMacReturnConfiguration, getAshMacMemoryReturnStatus } from './ash-mac-memory-return';
import { correctAshMacMemory, getAshMacMemoryView, setAshMacMemoryForgotten } from './ash-mac-memory-store';
import { StoreError } from './store';
const scope = { sourceOrigin:z.string().min(1).max(2048),id:z.uuid(),expectedControlRevision:z.number().int().nonnegative() };
const change = z.object({...scope,forgotten:z.boolean()}).strict();
const correction = z.object({...scope,requestId:z.uuid(),expectedRevision:z.number().int().positive(),
  text:z.string().trim().min(1).max(2000).refine(value=>!value.includes('\0')),projectId:z.uuid().nullable().optional()}).strict();
interface Dependencies {
  env?:()=>NodeJS.ProcessEnv; source?:typeof getDaybookSource; view?:typeof getAshMacMemoryView;
  status?:typeof getAshMacMemoryReturnStatus; change?:typeof setAshMacMemoryForgotten;
  correct?:typeof correctAshMacMemory; prepare?:typeof prepareAshMemoryCorrection;
}
export function createAshMacMemoryHandlers(dependencies:Dependencies={}) {
  const env=dependencies.env??(()=>process.env),source=dependencies.source??getDaybookSource;
  const view=dependencies.view??getAshMacMemoryView,status=dependencies.status??getAshMacMemoryReturnStatus;
  const update=dependencies.change??setAshMacMemoryForgotten,correct=dependencies.correct??correctAshMacMemory;
  const prepare=dependencies.prepare??prepareAshMemoryCorrection;
  async function context(owner:string,expected:string|null) {
    let config; try { config=ashMacReturnConfiguration(env()); } catch { throw new StoreError('Mac memory is available only in the configured local ASH app.',503); }
    if (!config) return null;
    const saved=await source(owner);
    if (expected && (expected!==saved.sourceOrigin || expected!==config.origin)) throw new StoreError('The Daybook connection changed. Reload Mac memories before saving.',409);
    if (!saved.configured || saved.sourceOrigin!==config.origin || saved.snapshot?.source.origin!==config.origin) return null;
    return {sourceOrigin:config.origin,installationId:config.installationId,projects:saved.snapshot.items};
  }
  return {
    GET:async(request:Request)=>{try {
      const owner=await requireOwner(request), params=new URL(request.url).searchParams;
      const allowed=['sourceOrigin','query','includeForgotten','includeUnavailable','offset'];
      if ([...params.keys()].some(key=>!allowed.includes(key)||params.getAll(key).length!==1)) throw new StoreError('Invalid Mac memory search.');
      const query=z.string().max(500).parse(params.get('query')??'');
      const includeForgotten=z.enum(['0','1']).parse(params.get('includeForgotten')??'0')==='1';
      const includeUnavailable=z.enum(['0','1']).parse(params.get('includeUnavailable')??'1')==='1';
      const offset=z.string().regex(/^\d{1,5}$/).transform(Number).parse(params.get('offset')??'0');
      const current=await context(owner,params.get('sourceOrigin'));
      if (!current) return json({available:false,sourceOrigin:null,installationId:null,records:[],more:false,offset:0,nextOffset:null,
        stats:{total:0,available:0,unavailable:0,forgotten:0,memoryFiles:0,backgroundRuns:0,generatedAt:null,importedAt:null},
        reason:'Connect Daybook and enable the private Mac memory connection to see its saved memories.',status:await status(owner)});
      const {projects:_,...scope}=current;
      return json({available:true,...scope,...await view({...scope,query,includeForgotten,includeUnavailable,offset,limit:50},owner),status:await status(owner)});
    }catch(error){return apiError(error);}},
    PATCH:async(request:Request)=>{try {
      const owner=await requireOwner(request);assertSameOrigin(request);
      const body=change.parse(await readJson(request)),current=await context(owner,body.sourceOrigin);
      if (!current) throw new StoreError('Load the connected Mac memories before changing them.',503);
      return json(await update({...body,installationId:current.installationId},owner));
    }catch(error){return apiError(error);}},
    POST:async(request:Request)=>{try {
      const owner=await requireOwner(request);assertSameOrigin(request);
      const body=correction.parse(await readJson(request)),current=await context(owner,body.sourceOrigin);
      if (!current) throw new StoreError('Load the connected Mac memories before correcting them.',503);
      const projectIds=await prepare(current,owner);
      return json(await correct({...body,installationId:current.installationId,projectIds},owner));
    }catch(error){return apiError(error);}},
  };
}
