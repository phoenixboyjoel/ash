import { createHash } from 'node:crypto';
import type { RoutineContext, RoutineDefinition, RoutineOutcome } from './ash-routines';
import { probeRemotePcRoutine } from './ash-pc-bridge';

const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
type Probe = (input: unknown) => Promise<{success:boolean;text:string}>;
export function pacificRoutineClock(instant: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(instant));
  const field=(name:string)=>parts.find(p=>p.type===name)!.value;
  return {date:`${field('year')}-${field('month')}-${field('day')}`,time:`${field('hour')}:${field('minute')}`};
}
export function defaultRoutineDefinitions(): RoutineDefinition[] {
  const base={timeZone:'America/Los_Angeles' as const,enabled:false};
  return [
    {...base,id:'check-jim-and-markus-scheduled-sends',sourceAutomationId:'check-jim-and-markus-scheduled-sends',name:'Funding inbox and outreach',kind:'funding',times:['12:15','17:15']},
    {...base,id:'chaos-checkpoint-production-and-results',sourceAutomationId:'chaos-checkpoint-production-and-results',name:'Chaos Checkpoint',kind:'chaos',times:['08:00','15:00']},
    {...base,id:'one-clue-missing-daily-publishing',sourceAutomationId:'one-clue-missing-daily-publishing',name:'Stream Sideways',kind:'stream',times:[6,7,8,9,10,11,12,14,16,18,20,22].flatMap(h=>[`${String(h).padStart(2,'0')}:00`,`${String(h).padStart(2,'0')}:30`])},
    {...base,id:'pokelympics-support-readiness',sourceAutomationId:'pokelympics-support-readiness',name:'Pokelympics support readiness',kind:'pokelympics',times:['12:00'],weekdays:[5]},
  ];
}
/** Every chunk is bound to the exact complete source, never a silently truncated JSON. */
export async function capturePcFundingSource(probe:Probe = probeRemotePcRoutine) {
  let offset=0,total=-1,fingerprint='',capturedAt='';const chunks:Buffer[]=[];
  for(let count=0;count<180;count++) {
    const result=await probe({probe:'funding-source',offset,...(fingerprint?{expectedHash:fingerprint}:{})});
    if(!result.success)throw Error('The complete PC outreach source is unavailable.');
    const data=JSON.parse(result.text);
    if(!Number.isSafeInteger(data.totalBytes)||data.totalBytes<0||data.totalBytes>8*1024*1024||data.offset!==offset||data.completeSourceRead!==true||
      typeof data.sha256!=='string'||!/^[a-f0-9]{64}$/.test(data.sha256)||typeof data.contentBase64!=='string'||data.contentBase64.length>65536||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data.contentBase64)||!Number.isFinite(Date.parse(data.capturedAt)))throw Error('Invalid PC capture.');
    if(!fingerprint){fingerprint=data.sha256;total=data.totalBytes;capturedAt=data.capturedAt;}
    if(data.sha256!==fingerprint||data.totalBytes!==total)throw Error('PC source changed during capture.');
    const raw=Buffer.from(data.contentBase64,'base64');if(raw.toString('base64')!==data.contentBase64||offset+raw.length>total)throw Error('Incomplete PC source chunk.');
    chunks.push(raw);offset+=raw.length;
    if(data.nextOffset===null){const bytes=Buffer.concat(chunks);if(offset!==total||hash(bytes)!==fingerprint)throw Error('PC source integrity differs.');return{bytes,capturedAt,complete:true,sha256:fingerprint};}
    if(data.nextOffset!==offset||raw.length===0)throw Error('PC source cursor differs.');
  }
  throw Error('PC source capture exceeded the bounded chunk count.');
}
type ChannelProbe={sourcePresent?:boolean;sourceRevision?:string;datePacific?:string;channel?:string;recordedShorts?:number;shortTarget?:number;recordedCompilations?:number;
  milestones?:Array<{key:string;timePacific:string;verified:boolean}>;approvedPending?:number;approvedAbsent?:number;uncertainAcceptance?:number;currentHold?:boolean;quotaRetryNotBefore?:string;
  workingDirectory?:string;instructions?:string[];needsReview?:boolean;nativeVerificationPending?:boolean};

export function channelRoutineOutcome(context:RoutineContext,probe:ChannelProbe):RoutineOutcome {
  const now=pacificRoutineClock(context.now),due=pacificRoutineClock(context.dueAt),kind=context.definition.kind;
  const checkpoint=context.checkpoint as {requestedWorkKey?:string}|null;
  if(!['stream','chaos'].includes(kind)||!probe.sourcePresent||probe.datePacific!==now.date||!probe.sourceRevision||!/^[a-f0-9]{64}$/.test(probe.sourceRevision))return{
    status:'needs_attention',summary:'Current channel records are incomplete; native publication is unverified.',alerts:[{key:`${kind}:source`,message:'A channel routine needs its current PC records checked.'}]};
  if(probe.milestones?.some(slot=>typeof slot.key!=='string'||typeof slot.verified!=='boolean'||typeof slot.timePacific!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(slot.timePacific)))return{
    status:'needs_attention',summary:'Saved publication milestone evidence is malformed; native state remains unverified.'};
  if(kind==='chaos'&&probe.currentHold&&(!probe.quotaRetryNotBefore||!Number.isFinite(Date.parse(probe.quotaRetryNotBefore))||Date.parse(probe.quotaRetryNotBefore)>Date.parse(context.now)))return{
    status:'needs_attention',summary:'The saved channel quota hold remains in effect; no specialist was started.',checkpoint:context.checkpoint};
  const reasons:string[]=[];const work:string[]=[];
  if(kind==='stream') {
    if(probe.nativeVerificationPending===true){reasons.push('the saved ledger explicitly requires fresh native verification');work.push('native-ledger-verification');}
    const dueSlots=(probe.milestones??[]).filter(slot=>!slot.verified&&/^([01]\d|2[0-3]):[0-5]\d$/.test(slot.timePacific)&&slot.timePacific<=now.time);
    if(dueSlots.length){reasons.push(`${dueSlots.length} current-date publication/playback milestones need exact native verification`);work.push(...dueSlots.map(slot=>slot.key));}
    if(['06:00','07:00'].includes(due.time)&&((probe.recordedShorts??0)<(probe.shortTarget??20))){reasons.push('the daily source/review window needs the current lineup replenished');work.push(`source:${due.time}`);}
    if(now.time>='18:00'&&(probe.recordedCompilations??0)<1){reasons.push('the separate reviewed landscape compilation is due');work.push('compilation:18:00');}
    if(probe.needsReview){reasons.push('the current local ledger is inconsistent and needs reconciliation');work.push('ledger-review');}
  }else{
    if((probe.approvedPending??0)+(probe.approvedAbsent??0)>0){reasons.push('approved masters require exact native reconciliation before publishing');work.push('approved-masters');}
    if((probe.uncertainAcceptance??0)>0){reasons.push('uncertain prior acceptance must be reconciled without repeating an upload');work.push('uncertain-acceptance');}
    // The twice-daily policy includes time-maturing analytics and fresh source
    // selection. This is a concrete specialist checkpoint, not an idle poll.
    reasons.push('the current source/review and mature native analytics checkpoint is due');work.push(`editorial:${due.time}`);
  }
  if(!work.length)return{status:'succeeded',summary:'Saved channel state checked. No new due native work; no subscription was used.',checkpoint:context.checkpoint};
  const workKey=`${kind}:${now.date}:${hash(JSON.stringify(work.sort()))}`;
  if(checkpoint?.requestedWorkKey===workKey)return{status:'succeeded',summary:'The same specialist work is already recorded. No duplicate or unchanged-blocker poll was started.',checkpoint};
  const task=[`Continue only the authorized ${context.definition.name} work in ${probe.workingDirectory}.`,
    `Current Pacific date ${now.date}; checkpoint ${due.time}. Concrete reason: ${reasons.join('; ')}.`,
    `Read the current AGENTS.md, current policy and dated source/release ledgers before acting. Paths: ${(probe.instructions??[]).join(', ')}.`,
    'Preserve original owner instructions, exact assigned IDs, source rights, holds, target lane counts, allocations, quality gates and native verification. No duplicate uploads, backlog flood, automatic rights decisions, purchases, API model credits or paid fallback.',
    'A local prepared file is not a native upload, saved schedule, publication or advancing playback. Inspect uncertain original acceptance before retry. Read-only reconcile first; do only the exact already-authorized current work and save its ledgers/evidence.',
    'Use the shared ASH memory guide C:/Users/phoen/ASH/AGENTS.md and current supplied context. End with completed work, pending exact milestones, blocking conditions and whether a follow-up native action is actually needed.',
    'Do not alter Codex/ASH schedules, restart services or send messages to other chats. Authentication and new permissions remain owner steps.',
  ].join('\n');
  return{status:'succeeded',summary:context.shadow?'Shadow check found concrete specialist work; nothing was dispatched.':`Queued one specialist checkpoint: ${reasons.join('; ')}.`,
    checkpoint:context.shadow?context.checkpoint:{requestedWorkKey:workKey,requestedAt:context.now,inputRevision:probe.sourceRevision},
    ...(context.shadow?{}:{delegation:{key:workKey,provider:'codex' as const,task,ownerRequest:'Joel approved Mac-local routine checks and subscription delegation only for necessary existing channel production, native verification and specialist work. No API credits.'}})};
}

export async function runChannelRoutine(context:RoutineContext,probe:Probe=probeRemotePcRoutine):Promise<RoutineOutcome> {
  try{const result=await probe({probe:'channel',channel:context.definition.kind==='stream'?'stream':'chaos',date:pacificRoutineClock(context.now).date});
    if(!result.success)throw Error('Unavailable');return channelRoutineOutcome(context,JSON.parse(result.text));
  }catch{return{status:'waiting_for_pc',summary:'The PC channel records could not be checked. No specialist or native action was started.'};}
}
