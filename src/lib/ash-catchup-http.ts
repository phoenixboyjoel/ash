import {z} from 'zod';
import {apiError,assertSameOrigin,json,readJson,requireOwner} from './auth';
import {getDaybookSource} from './daybook-source';
import {ashMacReturnConfiguration,getAshMacMemoryReturnStatus} from './ash-mac-memory-return';
import {getAshCatchUpView,changeAshCatchUpReview} from './ash-catchup-store';
import {StoreError} from './store';

const changeSchema=z.object({sourceOrigin:z.string().min(1).max(2048),installationId:z.uuid(),id:z.uuid(),
  expectedRevision:z.number().int().positive(),expectedReviewRevision:z.number().int().nonnegative(),
  requestId:z.uuid(),action:z.enum(['review','snooze','restore'])}).strict();
interface Dependencies {
  env?:()=>NodeJS.ProcessEnv;now?:()=>number;source?:typeof getDaybookSource;
  view?:typeof getAshCatchUpView;change?:typeof changeAshCatchUpReview;status?:typeof getAshMacMemoryReturnStatus;
}
/** Reviewing affects only this local inbox. Reads never acknowledge, fetch the Mac or invoke AI. */
export function createAshCatchUpHandlers(dependencies:Dependencies={}) {
  const env=dependencies.env??(()=>process.env),now=dependencies.now??Date.now;
  const source=dependencies.source??getDaybookSource,view=dependencies.view??getAshCatchUpView;
  const change=dependencies.change??changeAshCatchUpReview,status=dependencies.status??getAshMacMemoryReturnStatus;
  async function context(owner:string,expectedOrigin:string,expectedInstallation?:string) {
    let config;
    try {config=ashMacReturnConfiguration(env());} catch {throw new StoreError('Catch up is available in the configured local ASH app.',503);}
    if(!config)return null;
    if(config.origin!==expectedOrigin || expectedInstallation && config.installationId!==expectedInstallation)
      throw new StoreError('The memory connection changed. Reload these updates before continuing.',409);
    const current=await source(owner);
    let currentConfig;
    try {currentConfig=ashMacReturnConfiguration(env());} catch { /* A changed connection invalidates this request. */ }
    if(currentConfig?.key!==config.key)throw new StoreError('The memory connection changed. Reload these updates before continuing.',409);
    if(current.sourceOrigin!==config.origin)throw new StoreError('The Daybook connection changed. Reload these updates before continuing.',409);
    if(!current.configured || current.snapshot?.source.origin!==config.origin)return null;
    return {sourceOrigin:config.origin,installationId:config.installationId};
  }
  return {
    GET:async(request:Request)=>{try{
      const owner=await requireOwner(request),params=new URL(request.url).searchParams;
      const allowed=['sourceOrigin','filter','category','offset'];
      if([...params.keys()].some(key=>!allowed.includes(key)||params.getAll(key).length!==1))throw new StoreError('Invalid catch-up view.');
      const sourceOrigin=z.string().min(1).max(2048).parse(params.get('sourceOrigin'));
      const filter=z.enum(['pending','reviewed','snoozed']).parse(params.get('filter')??'pending');
      const category=z.enum(['all','reports','attention','memories']).parse(params.get('category')??'all');
      const offset=z.string().regex(/^\d{1,5}$/).transform(Number).parse(params.get('offset')??'0');
      const scope=await context(owner,sourceOrigin);
      if(!scope)return json({available:false,sourceOrigin:null,installationId:null,filter,category,groups:[],
        counts:{pending:0,reviewed:0,snoozed:0},status:await status(owner)});
      return json({available:true,...scope,...await view({...scope,filter,category,offset},owner,now()),status:await status(owner)});
    }catch(error){return apiError(error);}},
    PATCH:async(request:Request)=>{try{
      const owner=await requireOwner(request);assertSameOrigin(request);
      const body=changeSchema.parse(await readJson(request));
      const scope=await context(owner,body.sourceOrigin,body.installationId);
      if(!scope)throw new StoreError('Load the connected memory updates before reviewing them.',503);
      return json(await change({...body,...scope},owner,now()));
    }catch(error){return apiError(error);}},
  };
}
