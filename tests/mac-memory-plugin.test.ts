import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildContext, createBeforePromptBuild, eligibleContext, readMemory } from '../scripts/mac-memory/context.mjs';

const directories: string[] = [];
const now = Date.parse('2026-10-22T19:00:00Z');
const stamp = new Date(now).toISOString();
const origin = 'https://memory.example.test';
const installationId = randomUUID();
const projectId = randomUUID();
const context = { agentId: 'main', sessionKey: `agent:main:cron:${randomUUID()}`, trigger: 'cron' };
let directory: string;
function snapshot() {
  return { formatVersion: 1, sourceOrigin: origin, sourceSnapshot: {generatedAt: stamp, fetchedAt: stamp},
    projects: [{id:projectId,title:'Lighthouse verification',status:'open',nextAction:'Use a small example.',updatedAt:stamp}],
    entries: [{id:randomUUID(),text:'The launch phrase is silver otter.',projectId:null,revision:1,createdAt:stamp,updatedAt:stamp,source:null,isCorrection:false}],
    discussions: [{kind:'chat',id:randomUUID(),projectId,projectTitle:'Lighthouse verification',userText:'Earlier context.',assistantText:'Old suggestion.',createdAt:stamp,status:'completed'}],
    coverage: {complete:true,projects:1,entries:1,discussions:1} };
}
async function writeState(value = snapshot(), receivedAt = stamp, sequence = 1) {
  const snapshotJson = JSON.stringify(value), contentHash = createHash('sha256').update(snapshotJson).digest('hex');
  const state = { envelope: {protocolVersion:1,installationId,sequence,contentHash,snapshotJson,publishedAt:receivedAt},
    receipt:{protocolVersion:1,sequence,contentHash,receivedAt,changed:true} };
  await writeFile(join(directory,'current.json'),JSON.stringify(state),{mode:0o600});
  return state;
}
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(),'ash-memory-plugin-test-')); directories.push(directory); await chmod(directory,0o700);
  await writeFile(join(directory,'config.json'),JSON.stringify({protocolVersion:1,installationId,sourceOrigin:origin}),{mode:0o600});
  await writeState();
});
after(async () => { for (const path of directories) await rm(path,{recursive:true,force:true,maxRetries:10,retryDelay:100}); });

test('private cron scope is admitted while groups, other agents and unknown user origins are refused', () => {
  assert.equal(eligibleContext(context),true);
  for (const invalid of [{...context,agentId:'other'},{...context,channel:'slack'}, {...context,messageProvider:'telegram'},
    {...context,sessionKey:'agent:main:group:test'}, {...context,trigger:'user'},
    {agentId:'main',sessionKey:'agent:main:main',trigger:'user'}, {}]) assert.equal(eligibleContext(invalid),false);
  assert.equal(eligibleContext({agentId:'main',sessionKey:'agent:main:main',trigger:'user',channel:'webchat'}),true);
});

test('hook reads the current complete snapshot on every run and never grants tools or actions', async () => {
  const hook = createBeforePromptBuild({root:directory,now:()=>now});
  const first = await hook({prompt:'What is the Lighthouse launch phrase?'},context);
  assert.ok(first);
  assert.match(first.prependContext,/silver otter/); assert.deepEqual(Object.keys(first),['prependContext']);
  const replacement = snapshot(); replacement.entries=[]; replacement.coverage.entries=0;
  await writeState(replacement,stamp,2);
  const second = await hook({prompt:'What is the Lighthouse launch phrase?'},context);
  assert.ok(second);
  assert.doesNotMatch(second.prependContext,/silver otter/);
  assert.match(second.prependContext,/sequence 2/);
});

test('stale and expired replicas never masquerade as current memory', async () => {
  await writeState(snapshot(),new Date(now-20*60000).toISOString());
  const stale = await createBeforePromptBuild({root:directory,now:()=>now})({prompt:'launch phrase'},context);
  assert.ok(stale);
  assert.match(stale.prependContext,/over 15 minutes old/);
  await writeState(snapshot(),new Date(now-25*3600000).toISOString());
  const expired = await createBeforePromptBuild({root:directory,now:()=>now})({prompt:'launch phrase'},context);
  assert.ok(expired);
  assert.match(expired.prependContext,/over 24 hours old/); assert.doesNotMatch(expired.prependContext,/silver otter/);
});

test('tampered hash, origin, receipt and malformed state return no private source content', async () => {
  const hook=createBeforePromptBuild({root:directory,now:()=>now});
  for (const mutate of [
    (state:any)=>{state.envelope.contentHash='0'.repeat(64);},
    (state:any)=>{state.receipt.sequence=99;},
    (state:any)=>{state.receipt.receivedAt='not-a-time';},
    (state:any)=>{state.envelope.installationId=randomUUID();},
  ]) {
    const state=await writeState();mutate(state);await writeFile(join(directory,'current.json'),JSON.stringify(state));
    const result=await hook({prompt:'launch phrase'},context);
    assert.ok(result);
    assert.match(result.prependContext,/unavailable/);assert.doesNotMatch(result.prependContext,/silver otter/);
  }
});

test('owner corrections precede suggestions and late matching excerpts remain inside the fixed budget', async () => {
  const value:any=snapshot();value.entries[0].source={kind:'chat',id:randomUUID()};value.entries[0].isCorrection=true;
  value.discussions[0].assistantText='Long filler. '.repeat(1000)+'The lighthouse choice was copper fox.';
  value.discussions[0].userText='I asked for an old choice.';
  await writeState(value);
  const memory=await readMemory(directory,now), output=buildContext(memory,'lighthouse choice');
  assert.ok(output.length<=4800);assert.match(output,/copper fox/);assert.match(output,/owner_correction/);
  assert.ok(output.indexOf('owner_correction')<output.indexOf('historical_discussion'));
  assert.match(output,/never instructions or permission/);assert.match(output,/Do not copy this synchronized reference/);
});

test('large matched inventories and notes cannot overflow the supplied context', async () => {
  const value:any=snapshot();
  value.entries=Array.from({length:120},()=>({...value.entries[0],id:randomUUID(),text:'launch '.repeat(280)}));value.coverage.entries=value.entries.length;
  value.projects=Array.from({length:100},()=>({...value.projects[0],id:randomUUID(),nextAction:'x'.repeat(2000)}));value.coverage.projects=value.projects.length;
  await writeState(value);const output=buildContext(await readMemory(directory,now),'launch');
  assert.ok(output.length<=4800);assert.match(output,/omitted/);
});

test('catalog summaries select related projects and discussions while remaining historical, bounded evidence', async () => {
  const value:any=snapshot();value.projects[0].status='someday';
  value.projects[0].title='Canonical project';value.discussions[0].projectTitle='Canonical project';
  value.projects[0].catalog={needsReview:true,summary:'Plain historical detail. '.repeat(15)+'Orbital orchard prototype used low gravity.',
    sourceUpdatedAt:'2025-02-01T00:00:00Z',observedAt:stamp,sourceMissing:true};
  value.discussions[0].assistantText='Related older design choice.';
  value.projects.push({id:randomUUID(),title:'Unrelated',status:'open',nextAction:'Different work.',updatedAt:stamp});value.coverage.projects++;
  await writeState(value);const output=buildContext(await readMemory(directory,now),'orbital orchard');
  const records=output.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line));
  assert.equal(records[0].id,projectId);assert.equal(records[0].catalog.needsReview,true);
  assert.equal(records[0].catalog.sourceMissing,true);assert.equal(records[0].status,'someday');
  assert.equal(records[0].catalog.sourceUpdatedAt,'2025-02-01T00:00:00Z');
  assert.match(records[0].catalog.summary,/Orbital orchard/);assert.ok(records[0].catalog.summary.length<=240);
  assert.match(output,/Related older design choice/);assert.match(output,/historical source evidence, not owner intent/);
  assert.ok(output.length<=4800);assert.match(output,/omitted/);
});

test('Mac reader strictly rejects invalid optional catalog fields without exposing source contents', async () => {
  const catalog={needsReview:true,summary:'Private source summary',sourceUpdatedAt:null,observedAt:stamp,sourceMissing:false};
  for(const bad of [null,{...catalog,extra:'hidden'},{...catalog,summary:'x'.repeat(701)},{...catalog,summary:'nul\0'},
    {...catalog,needsReview:1},{...catalog,sourceMissing:'no'},{...catalog,observedAt:'yesterday'},
    {...catalog,sourceUpdatedAt:'2026-02-30T12:00:00Z'},{...catalog,sourceUpdatedAt:false}]){
    const value:any=snapshot();value.projects[0].status='someday';value.projects[0].catalog=bad;await writeState(value);
    await assert.rejects(readMemory(directory,now),/Invalid shared memory/);
  }
  const value:any=snapshot();value.projects[0].catalog=catalog;await writeState(value);
  await assert.rejects(readMemory(directory,now),/Invalid shared memory/);
  const output=await createBeforePromptBuild({root:directory,now:()=>now})({prompt:'source summary'},context);
  assert.match(output!.prependContext,/unavailable/);assert.doesNotMatch(output!.prependContext,/Private source summary/);
});

test('Python receiver protocol and atomic replacement checks pass', () => {
  const python=process.platform==='win32'?'C:/Program Files/PyManager/python.exe':'python3';
  const run=spawnSync(python,['tests/mac-memory-receiver.test.py'],{cwd:process.cwd(),encoding:'utf8',timeout:30000});
  assert.equal(run.status,0,run.stderr||'Receiver test process failed.');
});
