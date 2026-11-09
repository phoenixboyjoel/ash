import {strict as assert} from 'node:assert';
import test from 'node:test';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {MAX_DESKTOP_SNAPSHOT_BYTES,parseDesktopSnapshot,publishDesktopSnapshot} from '../scripts/ash-catalog/publish-desktop';

const now=Date.parse('2026-10-22T23:00:00.000Z');
const chatId='33333333-3333-4333-8333-333333333333';
function observation(){return {observedAt:new Date(now).toISOString(),projects:{schemaVersion:2,projects:[{projectId:'example',projectKind:'local',label:'Private title',path:'Q:\\Projects\\private',unexpectedSecret:'should not be copied'}]},
  threads:{schemaVersion:4,threads:[{id:chatId,kind:'codex',title:'Private chat',summary:'Private context',projectId:'example',updatedAt:now/1000}],pinnedThreads:[],unavailableHosts:[{error:'Private connector diagnostic'}],unavailableSources:[]}};}
async function fixture(run:(destination:string,directory:string)=>Promise<void>){const directory=await mkdtemp(path.join(tmpdir(),'ash-catalog-publish-'));try{await run(path.join(directory,'snapshot.json'),directory);}finally{assert.ok(path.resolve(directory).startsWith(path.resolve(tmpdir())+path.sep));await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});}}

test('publisher validates tool metadata, omits unrelated fields, and returns only sanitized counts',async()=>fixture(async(destination,directory)=>{
  const result=await publishDesktopSnapshot(JSON.stringify(observation()),{destination,now});
  assert.deepEqual(result,{published:true,projects:1,recentChats:1,pinnedChats:0,unavailableSources:1});
  const saved=await readFile(destination,'utf8');assert.ok(saved.includes('Private title'));assert.ok(!saved.includes('should not be copied'));assert.ok(!saved.includes('Private connector diagnostic'));
  assert.deepEqual(await readdir(directory),['snapshot.json']);
}));

test('malformed or oversized source input never replaces the previous snapshot',async()=>fixture(async(destination)=>{
  await writeFile(destination,'previous snapshot');
  for(const input of ['{',JSON.stringify({content:observation()}),'x'.repeat(MAX_DESKTOP_SNAPSHOT_BYTES+1),JSON.stringify({...observation(),projects:{schemaVersion:2,projects:'bad'}})]){
    await assert.rejects(publishDesktopSnapshot(input,{destination,now}));assert.equal(await readFile(destination,'utf8'),'previous snapshot');
  }
}));

test('failed atomic replacement preserves the old file and removes only the attempt files',async()=>fixture(async(destination,directory)=>{
  await writeFile(destination,'previous snapshot');
  await assert.rejects(publishDesktopSnapshot(JSON.stringify(observation()),{destination,now,replace:async()=>{throw new Error('private file-system diagnostic');}}),/previous snapshot was retained/);
  assert.equal(await readFile(destination,'utf8'),'previous snapshot');assert.deepEqual(await readdir(directory),['snapshot.json']);
}));

test('publisher rejects stale out-of-order observations and an active publication lock',async()=>fixture(async(destination)=>{
  const newer=JSON.stringify({...observation(),observedAt:new Date(now+30_000).toISOString()});await writeFile(destination,newer);
  await assert.rejects(publishDesktopSnapshot(JSON.stringify(observation()),{destination,now}),/newer desktop observation/);
  assert.equal(await readFile(destination,'utf8'),newer);
  await writeFile(destination+'.publish.lock','another attempt');
  await assert.rejects(publishDesktopSnapshot(newer,{destination,now}),/Another desktop catalog publication/);
  assert.equal(await readFile(destination+'.publish.lock','utf8'),'another attempt');assert.equal(await readFile(destination,'utf8'),newer);
}));

test('publisher rejects unsupported schemas, duplicates, stale timestamps and excessive recent chat counts',()=>{
  assert.throws(()=>parseDesktopSnapshot(JSON.stringify({...observation(),threads:{...observation().threads,schemaVersion:99}}),now));
  assert.throws(()=>parseDesktopSnapshot(JSON.stringify({...observation(),observedAt:'2026-10-20T00:00:00Z'}),now));
  assert.throws(()=>parseDesktopSnapshot(JSON.stringify({...observation(),observedAt:new Date(now+120_000).toISOString()}),now));
  assert.throws(()=>parseDesktopSnapshot(JSON.stringify({...observation(),projects:{schemaVersion:2,projects:[...observation().projects.projects,...observation().projects.projects]}}),now));
  assert.throws(()=>parseDesktopSnapshot(JSON.stringify({...observation(),threads:{...observation().threads,threads:Array.from({length:51},()=>observation().threads.threads[0])}}),now));
});
