import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { capturePcFundingSource, channelRoutineOutcome, defaultRoutineDefinitions } from '../src/lib/ash-routine-adapters';
import type { RoutineContext } from '../src/lib/ash-routines';
const context = (overrides: Partial<RoutineContext> = {}): RoutineContext => ({
  definition: { id: 'stream', name: 'Stream', kind: 'stream', times: ['14:00'], timeZone: 'America/Los_Angeles', sourceAutomationId: 'old-stream', enabled: false },
  runId: 'test', dueAt: '2026-11-21T22:00:00Z', now: '2026-11-21T22:00:00Z', checkpoint: null, shadow: false, ...overrides,
});
const probe = { sourcePresent: true, sourceRevision: 'a'.repeat(64), datePacific: '2026-11-21', channel: 'stream', liveNativeVerified: false,
  recordedShorts: 12, shortTarget: 20, recordedCompilations: 0, compilationTarget: 1, milestones: [{key:'slot',timePacific:'18:00',verified:false}], workingDirectory:'Q:/Projects/one-clue-missing', instructions:['AGENTS.md'] };
test('future publication slots do not spend a subscription just because the daily target is incomplete', () => {
  const result = channelRoutineOutcome(context(), probe);
  assert.equal(result.delegation, undefined);
  assert.equal(result.status, 'succeeded');
});
test('concrete due work delegates once; unchanged blockers are not polled with a specialist', () => {
  const value = {...probe,milestones:[{key:'slot',timePacific:'14:00',verified:false}]};
  const result = channelRoutineOutcome(context(), value);
  assert.equal(result.delegation?.provider, 'codex');
  assert.match(result.delegation!.task, /native|publication/i);
  assert.equal(channelRoutineOutcome(context({checkpoint:result.checkpoint}),value).delegation, undefined);
  const newer = {...value,milestones:[...value.milestones,{key:'next',timePacific:'14:00',verified:false}]};
  assert.ok(channelRoutineOutcome(context({checkpoint:result.checkpoint}),newer).delegation);
});
test('shadow inspection never queues work, and new routines preserve exact schedules disabled', () => {
  assert.equal(channelRoutineOutcome(context({shadow:true}), {...probe,milestones:[{key:'due',timePacific:'13:00',verified:false}]}).delegation,undefined);
  const definitions=defaultRoutineDefinitions();
  assert.equal(definitions.length,4);assert.ok(definitions.every(x=>!x.enabled));
  assert.deepEqual(definitions.find(x=>x.kind==='funding')?.times,['12:15','17:15']);
  assert.equal(definitions.find(x=>x.kind==='stream')?.times.length,24);
});

test('pending native evidence is actionable, malformed evidence is not clean, and metadata alone never repeats a job', () => {
  assert.ok(channelRoutineOutcome(context(), {...probe,nativeVerificationPending:true} as typeof probe).delegation);
  const bad=channelRoutineOutcome(context(),{...probe,milestones:[{key:'slot',timePacific:'14:00',verified:'false'}]} as never);
  assert.equal(bad.status,'needs_attention');
  const due={...probe,milestones:[{key:'slot',timePacific:'14:00',verified:false}]};
  const first=channelRoutineOutcome(context(),due);
  assert.equal(channelRoutineOutcome(context({checkpoint:first.checkpoint}),{...due,sourceRevision:'b'.repeat(64)}).delegation,undefined);
});
test('a quota hold with an invalid retry instant fails closed',()=>{
  const c=context();c.definition={...c.definition,kind:'chaos'};
  const result=channelRoutineOutcome(c,{...probe,channel:'chaos',currentHold:true,quotaRetryNotBefore:'not-a-date'});
  assert.equal(result.status,'needs_attention');assert.equal(result.delegation,undefined);
});
test('PC funding source assembly rejects changed snapshots and verifies full bytes before returning', async () => {
  const raw=Buffer.from(JSON.stringify({scheduledMessages:[],padding:'x'.repeat(295652)})),hash=createHash('sha256').update(raw).digest('hex');
  const fetcher=async(input:unknown)=>{const x=input as {offset:number};const chunk=raw.subarray(x.offset,x.offset+48000),end=x.offset+chunk.length;return{success:true,text:JSON.stringify({capturedAt:'2026-11-21T22:00:00Z',totalBytes:raw.length,sha256:hash,offset:x.offset,nextOffset:end<raw.length?end:null,contentBase64:chunk.toString('base64'),completeSourceRead:true})};};
  const source=await capturePcFundingSource(fetcher);assert.deepEqual(Buffer.from(source.bytes),raw);assert.equal(source.complete,true);
  let calls=0;
  await assert.rejects(capturePcFundingSource(async input=>{const value=await fetcher(input);const data=JSON.parse(value.text);if(++calls>1)data.sha256='b'.repeat(64);return{success:true,text:JSON.stringify(data)};}));
});
