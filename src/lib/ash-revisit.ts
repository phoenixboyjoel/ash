import {createHash} from 'node:crypto';
import {z} from 'zod';
import {apiError,assertSameOrigin,json,readJson,requireOwner} from './auth';
import {getDaybookSource,getDaybookSourceStatus,type DaybookSourceState} from './daybook-source';
import {ashMacReturnConfiguration,createAshMacMemoryReturn,ASH_MAC_RETURN_EXPIRED_MS} from './ash-mac-memory-return';
import {getAshMacMemoryStats} from './ash-mac-memory-store';
import {buildAshRevisitProjects,evaluateAshRevisitProjects} from './ash-revisit-engine';
import {getAshRevisitActivity} from './ash-revisit-activity';
import {changeAshRevisitControl,listAshRevisitControls,revisitChangeSchema} from './ash-revisit-store';
import {emptyRevisitControl,revisitKey,type RevisitCard,type RevisitControl,type RevisitFilter,type RevisitView} from './ash-revisit-types';
import {db,OWNER_ID,StoreError} from './store';
import {getAshHomeFolderLayout} from './ash-home-folders';
import {folderIsArchived} from './ash-home-folder-view';

const day=86_400_000;
const originSchema=z.string().max(2048).refine(value=>{try{const url=new URL(value);return url.protocol==='https:'&&url.origin===value&&!url.username&&!url.password;}catch{return false;}});
interface Dependencies {
  env?:()=>NodeJS.ProcessEnv;now?:()=>number;
  source?:typeof getDaybookSource;sourceStatus?:typeof getDaybookSourceStatus;
  activity?:typeof getAshRevisitActivity;
}
const changed=()=>new StoreError('The saved project view changed. Check the suggestions again before deciding.',409);
const ownerOnly=(owner:string)=>{if(owner!==OWNER_ID)throw new StoreError('Unknown owner.',403);};

/** Only local saved evidence is read. Scanning never contacts providers or asks a model. */
export function createAshRevisit(dependencies:Dependencies={}) {
  const env=dependencies.env??(()=>process.env),now=dependencies.now??Date.now;
  const source=dependencies.source??getDaybookSource,sourceStatus=dependencies.sourceStatus??getDaybookSourceStatus;
  const activity=dependencies.activity??getAshRevisitActivity;
  const returned=createAshMacMemoryReturn({env,now,source});
  function macConfig(){try{return ashMacReturnConfiguration(env());}catch{return null;}}
  async function connected(owner:string,origin:string) {
    ownerOnly(owner);originSchema.parse(origin);
    const state=await source(owner);
    if(state.sourceOrigin!==origin)throw changed();
    if(!state.configured||state.snapshot?.source.origin!==origin)return null;
    return state;
  }
  async function verifyConnection(owner:string,state:DaybookSourceState) {
    const current=await sourceStatus(owner);
    if(!current.configured||!current.hasSnapshot||current.sourceOrigin!==state.sourceOrigin||
      current.fetchedAt!==state.fetchedAt||current.generatedAt!==state.generatedAt)throw changed();
  }
  async function projectNotes(owner:string,origin:string,controls:RevisitControl[],time:number) {
    const config=macConfig();
    const empty={configKey:config?.key??null,available:false,installationId:config?.origin===origin?config.installationId:null,lastSuccessAt:null as string|null,cards:[] as RevisitCard[]};
    if(!config||config.origin!==origin)return empty;
    const status=await returned.status(owner),checked=Date.parse(status.lastSuccessAt??'');
    if(!status.enabled||!Number.isFinite(checked)||checked>time||time-checked>ASH_MAC_RETURN_EXPIRED_MS)return {...empty,lastSuccessAt:status.lastSuccessAt};
    const scope={sourceOrigin:origin,installationId:config.installationId};
    await getAshMacMemoryStats(scope,owner);
    const rows=(await (await db()).execute({sql:`SELECT r.id,r.title,r.revision,r.updated_at FROM ash_mac_memory_records r
      LEFT JOIN ash_mac_memory_controls c ON c.owner_id=r.owner_id AND c.source_origin=r.source_origin AND c.installation_id=r.installation_id AND c.id=r.id
      WHERE r.owner_id=? AND r.source_origin=? AND r.installation_id=? AND r.kind='memory_file'
        AND r.source_label='Mac memory · Projects' AND r.source_available=1 AND COALESCE(c.forgotten,0)=0
      ORDER BY r.updated_at,r.id LIMIT 2000`,args:[owner,origin,config.installationId]})).rows;
    if(macConfig()?.key!==config.key)throw changed();
    const cards:RevisitCard[]=[];
    for(const row of rows){
      const updated=Date.parse(String(row.updated_at));if(!Number.isFinite(updated)||updated>time)continue;
      const target={kind:'mac_project_note' as const,id:String(row.id),installationId:config.installationId};
      const key=revisitKey(target),control=controls.find(value=>value.key===key)??emptyRevisitControl(key);
      const quietDays=Math.max(0,Math.floor((time-updated)/day));
      const until=Math.max(Date.parse(control.snoozedUntil??'')||0,(Date.parse(control.lastReviewedAt??'')||0)+control.thresholdDays*day);
      cards.push({key,target,control,title:String(row.title),projectId:null,mode:'project_note',
        fingerprint:createHash('sha256').update(JSON.stringify([origin,target,row.revision,row.updated_at,row.title])).digest('hex'),
        nextStep:'Review this project note with Ash and decide whether it is still something you want to pursue.',nextStepSource:'suggestion',
        reasons:[`This saved project note is ${quietDays} ${quietDays===1?'day':'days'} old. It may be worth another look.`],
        attentionAt:String(row.updated_at),attentionKind:'saved_record',quietDays,openTaskCount:0,dueDate:null,
        returnAt:until>time?new Date(until).toISOString():null,
        macReference:{sourceOrigin:origin,installationId:config.installationId,id:String(row.id),revision:Number(row.revision)}});
    }
    return {configKey:config.key,available:true,installationId:config.installationId,lastSuccessAt:status.lastSuccessAt,cards};
  }
  async function evaluated(owner:string,origin:string) {
    const state=await connected(owner,origin);if(!state)return null;
    const folderLayout=await getAshHomeFolderLayout(origin,owner);
    const time=now(),controls=await listAshRevisitControls(origin,owner);
    const activities=await activity(origin,state.snapshot!.items,owner,time);
    const archivedProjectIds=folderLayout.placements.filter(project=>folderIsArchived(folderLayout,project.parentId)).map(project=>project.projectId);
    const input={items:state.snapshot!.items,activities,controls,now:new Date(time),timezone:state.snapshot!.settings.timezone,archivedProjectIds};
    const selection=buildAshRevisitProjects(input),allProjects=evaluateAshRevisitProjects(input);
    const notes=await projectNotes(owner,origin,controls,time);
    await verifyConnection(owner,state);
    if((await getAshHomeFolderLayout(origin,owner)).revision!==folderLayout.revision)throw changed();
    if((macConfig()?.key??null)!==notes.configKey)throw changed();
    return {state,time,selection,allProjects,notes};
  }
  function noteFilter(card:RevisitCard,filter:RevisitFilter) {
    if(filter==='dismissed')return card.control.dismissed;
    if(card.control.dismissed)return false;
    if(filter==='later')return !!card.returnAt;
    return !card.returnAt&&card.quietDays>=card.control.thresholdDays;
  }
  return {
    view:async(origin:string,filter:RevisitFilter='suggested',projectOffset=0,noteOffset=0,owner=OWNER_ID):Promise<RevisitView>=>{
      z.enum(['suggested','later','dismissed']).parse(filter);
      z.number().int().min(0).max(99999).parse(projectOffset);z.number().int().min(0).max(99999).parse(noteOffset);
      const data=await evaluated(owner,origin);
      if(!data)return {available:false,sourceOrigin:null,generatedAt:new Date(now()).toISOString(),filter,projects:[],projectNotes:[],counts:{suggested:0,later:0,dismissed:0},
        moreProjects:false,moreProjectNotes:false,projectOffset,noteOffset,totalProjects:0,totalProjectNotes:0,eligibleProjects:0,quietProjects:0,
        sourceFreshness:{fetchedAt:null,stale:true,error:false},macNotesAvailable:false,macLastSuccessAt:null,macInstallationId:null};
      const {state,time,selection,notes}=data;
      const groups={suggested:selection.suggestions,later:selection.later,dismissed:selection.dismissed};
      const projectList=groups[filter],noteList=notes.cards.filter(card=>noteFilter(card,filter));
      return {available:true,sourceOrigin:origin,generatedAt:new Date(time).toISOString(),filter,
        projects:projectList.slice(projectOffset,projectOffset+3),projectNotes:noteList.slice(noteOffset,noteOffset+2),
        counts:{suggested:groups.suggested.length+notes.cards.filter(card=>noteFilter(card,'suggested')).length,
          later:groups.later.length+notes.cards.filter(card=>noteFilter(card,'later')).length,
          dismissed:groups.dismissed.length+notes.cards.filter(card=>noteFilter(card,'dismissed')).length},
        moreProjects:projectList.length>projectOffset+3,moreProjectNotes:noteList.length>noteOffset+2,
        projectOffset,noteOffset,totalProjects:projectList.length,totalProjectNotes:noteList.length,
        eligibleProjects:selection.eligibleCount,quietProjects:selection.quietCount,
        sourceFreshness:{fetchedAt:state.fetchedAt,stale:state.stale,error:!!state.lastError},
        macNotesAvailable:notes.available,macLastSuccessAt:notes.lastSuccessAt,macInstallationId:notes.installationId};
    },
    change:async(input:unknown,owner=OWNER_ID)=>{
      const body=revisitChangeSchema.parse(input);
      // Scope must still be connected even for an exact replay. Replays never reapply a decision.
      const initial=await connected(owner,body.sourceOrigin);if(!initial)throw new StoreError('Load your saved Daybook projects first.',503);
      if(body.target.kind==='mac_project_note'){
        const pin=macConfig();if(pin?.origin!==body.sourceOrigin||pin.installationId!==body.target.installationId)throw changed();
      }
      return changeAshRevisitControl(body,async()=>{
        const data=await evaluated(owner,body.sourceOrigin);if(!data)throw changed();
        const card=[...data.allProjects,...data.notes.cards].find(value=>value.key===revisitKey(body.target));
        if(!card)throw new StoreError('This project or reference is no longer available for that suggestion.',404);
        if(card.fingerprint!==body.expectedFingerprint)throw changed();
      },owner,now());
    },
  };
}

export function createAshRevisitHandlers(service=createAshRevisit()) {
  return {
    GET:async(request:Request)=>{try{
      const owner=await requireOwner(request),params=new URL(request.url).searchParams;
      const allowed=['sourceOrigin','filter','projectOffset','noteOffset'];
      if([...params.keys()].some(key=>!allowed.includes(key)||params.getAll(key).length!==1))throw new StoreError('Invalid project suggestion view.');
      const origin=originSchema.parse(params.get('sourceOrigin'));
      const filter=z.enum(['suggested','later','dismissed']).parse(params.get('filter')??'suggested');
      const offset=(key:string)=>z.string().regex(/^\d{1,5}$/).transform(Number).parse(params.get(key)??'0');
      return json(await service.view(origin,filter,offset('projectOffset'),offset('noteOffset'),owner));
    }catch(error){return apiError(error);}},
    PATCH:async(request:Request)=>{try{
      const owner=await requireOwner(request);assertSameOrigin(request);
      return json(await service.change(await readJson(request),owner));
    }catch(error){return apiError(error);}},
  };
}
