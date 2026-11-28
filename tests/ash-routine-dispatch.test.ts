import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoutineDispatcher, buildRoutineSpecialistPrompt } from '../src/lib/ash-routine-dispatch';

function fixture() {
  const job={id:'11111111-1111-4111-8111-111111111111',key:'semantic-job',provider:'codex',task:'Exact authorized native work',ownerRequest:'Owner approved native specialist work',routineId:'channel',runId:'parent',status:'queued'};
  let available=true;const results:unknown[]=[];
  const service={claimNextDelegation:async()=>{if(!available)return null;available=false;job.status='running';return job;},
    finishDelegation:async(_id:string,result:unknown)=>{results.push(result);},listDelegations:async()=>[job],
    reconcileDelegation:async()=>{},list:async()=>[{definition:{id:'channel',enabled:true}}]};
  return {job,service,results};
}
test('routine dispatch uses its stable native ID once and does no idle inference',async()=>{
  const f=fixture();let calls=0;
  const dispatcher=createRoutineDispatcher(f.service as never,{prepare:async()=>({prompt:'Task',onBeforeAction:async()=>{}}),receipt:async()=>({state:'not_found'}),
    delegate:async(provider,options,dependency)=>{calls++;assert.equal(provider,'codex');assert.equal(dependency.runId,f.job.id);return{status:'completed',text:'Verified exact work'};}});
  await dispatcher.tick();await dispatcher.tick();assert.equal(calls,1);assert.equal((f.results[0] as {status:string}).status,'succeeded');
});
test('an already-completed original receipt is recovered without a second native call',async()=>{
  const f=fixture();let calls=0;
  const dispatcher=createRoutineDispatcher(f.service as never,{prepare:async()=>({prompt:'unused'}),receipt:async()=>({state:'completed',kind:'delegate',outcome:{status:'completed',text:'Saved result'}}),
    delegate:async()=>{calls++;throw Error('Must not repeat');}});
  await dispatcher.tick();assert.equal(calls,0);assert.equal((f.results[0] as {status:string}).status,'succeeded');
});
test('uncertain native failure does not switch provider or automatically repeat',async()=>{
  const f=fixture();let calls=0,reads=0;
  const dispatcher=createRoutineDispatcher(f.service as never,{prepare:async()=>({prompt:'Task'}),receipt:async()=>++reads===1?{state:'not_found'}:{state:'accepted',kind:'delegate'},
    delegate:async()=>{calls++;throw Error('Connection dropped');}});
  await dispatcher.tick();await dispatcher.tick();assert.equal(calls,1);assert.equal((f.results[0] as {status:string}).status,'uncertain');
});

test('pre-dispatch preparation failure needs attention without claiming unknown execution',async()=>{
 const f=fixture();let calls=0;const dispatcher=createRoutineDispatcher(f.service as never,{receipt:async()=>({state:'not_found'}),prepare:async()=>{throw Error('Complete policy exceeds limit');},delegate:async()=>{calls++;return{status:'completed',text:'Must not run'};}});await dispatcher.tick();assert.equal(calls,0);assert.equal((f.results[0] as {status:string}).status,'needs_attention');
});

test('complete specialist policy is retained and oversized requests fail before dispatch',()=>{
 const policy='P'.repeat(20_000)+'FINAL PROTECTED CONSTRAINT';const prompt=buildRoutineSpecialistPrompt('Saved local memory',policy,'Concrete task');assert.ok(prompt.includes(policy));assert.throws(()=>buildRoutineSpecialistPrompt('M'.repeat(6000),policy,'T'.repeat(30_000)),/complete routine instructions/);
});

test('missing protected policy cannot become a native specialist prompt',()=>{assert.throws(()=>buildRoutineSpecialistPrompt('Memory','','Work'),/prior routine policy/);});
