import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { InStatement } from '@libsql/client';
import { ashMemorySyncEnabled, ASH_MEMORY_SYNC_INTERVAL_MS, ASH_MEMORY_SYNC_STALE_MS, createAshMemorySync,
  type AshMemoryPublication, type AshMemoryReceipt } from '../src/lib/ash-memory-sync';
import { createAshMemorySyncWorker } from '../src/lib/ash-memory-sync-auto';
import { closeDatabase, db, itemSchema } from '../src/lib/store';
import type { AshMemorySnapshot } from '../src/lib/ash-memory-snapshot';
import type { DaybookSourceState } from '../src/lib/daybook-source';

type Dependencies = NonNullable<Parameters<typeof createAshMemorySync>[0]>;
const oldEnv = { ...process.env };
const envKeys = ['DATABASE_URL', 'DATABASE_AUTH_TOKEN', 'TURSO_AUTH_TOKEN', 'NODE_ENV', 'VERCEL'] as const;
const origin = 'https://memory-sync.example.test';
const baseline = Date.parse('2026-10-22T18:00:00.000Z');
let directory: string;
let now: number;
let settings: NodeJS.ProcessEnv;
let sends: AshMemoryPublication[];
let sourceReads: number;
let exports: number;
let snapshot: AshMemorySnapshot;
const iso = (time = now) => new Date(time).toISOString();
const project = { ...itemSchema.parse({kind:'project',title:'Synthetic shared project',nextAction:'Test the memory copy.'}),
  id:randomUUID(),createdAt:new Date(baseline).toISOString(),updatedAt:new Date(baseline).toISOString() };
function sourceState(): DaybookSourceState {
  return { configured:true,sourceOrigin:origin,fetchedAt:iso(baseline),generatedAt:iso(baseline),lastAttemptAt:null,
    lastError:null,refreshing:false,stale:false,snapshot:{formatVersion:1,generatedAt:iso(baseline),source:{id:'daybook',origin},
      items:[project],settings:{displayName:'Synthetic owner',timezone:'America/Los_Angeles'},calendar:{events:[],staleAccounts:[]},
      health:{accounts:[],automatic:null}} };
}
function serialized() {
  const value = JSON.stringify(snapshot);
  return { snapshot,serialized:value,contentHash:createHash('sha256').update(value).digest('hex') };
}
function receipt(publication: AshMemoryPublication, overrides: Partial<AshMemoryReceipt> = {}): AshMemoryReceipt {
  return {protocolVersion:1,sequence:publication.sequence,contentHash:publication.contentHash,receivedAt:iso(),changed:true,...overrides};
}
function service(overrides: Dependencies = {}) {
  return createAshMemorySync({ env:()=>settings,now:()=>now,source:async owner=>{assert.equal(owner,'owner');sourceReads++;return sourceState();},
    export:async (input,owner)=>{assert.equal(owner,'owner');assert.equal(input.sourceOrigin,origin);assert.deepEqual(input.projects,[project]);exports++;return serialized();},
    send:async (config,publication)=>{assert.equal(config.binary,settings.ASH_MAC_SSH_BINARY);sends.push(structuredClone(publication));return receipt(publication);},...overrides });
}
async function saved() { return (await (await db()).execute('SELECT * FROM ash_memory_sync')).rows[0]; }
function correction() {
  snapshot = {...snapshot,entries:[{id:randomUUID(),text:'Synthetic corrected preference',projectId:null,revision:1,
    createdAt:iso(),updatedAt:iso(),source:null,isCorrection:false}],coverage:{...snapshot.coverage,entries:1}};
}
function deferred<T>() { let resolve!: (value: T) => void;const promise = new Promise<T>(yes=>{resolve=yes;});return {promise,resolve}; }
async function until(condition:()=>boolean) {
  for(let index=0;index<1000;index++){if(condition())return;await new Promise<void>(yes=>setImmediate(yes));}
  assert.fail('Expected synthetic operation did not begin.');
}

before(()=>{ directory=mkdtempSync(join(tmpdir(),'ash-memory-sync-')); });
beforeEach(async()=>{
  closeDatabase();now=baseline;sends=[];sourceReads=0;exports=0;
  Object.assign(process.env,{NODE_ENV:'development',DATABASE_URL:`file:${join(directory,`${randomUUID()}.db`).replaceAll('\\','/')}`});
  delete process.env.VERCEL;delete process.env.DATABASE_AUTH_TOKEN;delete process.env.TURSO_AUTH_TOKEN;
  settings={NODE_ENV:'development',APP_URL:'http://127.0.0.1:3048',ASH_MAC_MEMORY_SYNC:'1',ASH_MAC_MEMORY_SOURCE_ORIGIN:origin,
    ASH_MAC_MEMORY_INSTALLATION_ID:randomUUID(),ASH_MAC_SSH_BINARY:join(directory,'synthetic-ssh')};
  snapshot={formatVersion:1,sourceOrigin:origin,sourceSnapshot:{generatedAt:iso(),fetchedAt:iso()},
    projects:[{id:project.id,title:project.title,status:project.status,nextAction:project.nextAction,updatedAt:project.updatedAt}],
    entries:[],discussions:[],coverage:{complete:true,projects:1,entries:0,discussions:0}};
});
after(async()=>{
  closeDatabase();
  for(const key of envKeys){if(oldEnv[key]===undefined)delete process.env[key];else Object.assign(process.env,{[key]:oldEnv[key]});}
  assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep));
  await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});
});

test('disabled memory sync does not read source, export or publish',async()=>{
  settings.ASH_MAC_MEMORY_SYNC='0';const engine=service();
  assert.equal(ashMemorySyncEnabled(settings),false);await engine.tick();
  assert.equal((await engine.status()).state,'disabled');assert.equal(sourceReads,0);assert.equal(exports,0);assert.equal(sends.length,0);
  await assert.rejects(engine.status('another-owner'),/Unknown owner/);await assert.rejects(engine.tick('another-owner'),/Unknown owner/);
});

test('configuration requires a loopback local app, exact pinned HTTPS origin, identity and absolute SSH path',async()=>{
  const invalid:Array<Partial<NodeJS.ProcessEnv>>=[{VERCEL:'1'},{NODE_ENV:'production'},{APP_URL:'https://public.example'},
    {APP_URL:'http://localhost:3048/private'},{APP_URL:'http://user:secret@localhost:3048'},{APP_URL:'http://localhost:3048/?x=1'},
    {ASH_MAC_MEMORY_SOURCE_ORIGIN:'http://memory.example'},{ASH_MAC_MEMORY_SOURCE_ORIGIN:`${origin}/path`},
    {ASH_MAC_MEMORY_SOURCE_ORIGIN:'https://localhost'},{ASH_MAC_MEMORY_SOURCE_ORIGIN:'https://user:secret@memory.example'},
    {ASH_MAC_MEMORY_INSTALLATION_ID:'not-an-id'},{ASH_MAC_SSH_BINARY:'relative-ssh'}];
  for(const patch of invalid){const changed={...settings,...patch};assert.equal(ashMemorySyncEnabled(changed),false);
    const engine=service({env:()=>changed});assert.equal((await engine.status()).state,'error');await assert.rejects(engine.tick());}
  assert.equal(ashMemorySyncEnabled(settings),true);
  assert.equal(ashMemorySyncEnabled({...settings,APP_URL:'http://[::1]:3048'}),true);
  assert.equal(sourceReads,0);assert.equal(exports,0);assert.equal(sends.length,0);
});

test('status only observes metadata and initial publication is persisted after a matching acknowledgment',async()=>{
  const engine=service();assert.equal((await engine.status()).state,'waiting');assert.equal(sourceReads,0);assert.equal(sends.length,0);
  await engine.tick();assert.equal(sends.length,1);assert.equal(sends[0].sequence,1);assert.equal(sends[0].installationId,settings.ASH_MAC_MEMORY_INSTALLATION_ID);
  const status=await engine.status();assert.equal(status.state,'current');assert.equal(status.lastSuccessAt,iso());
  assert.equal(status.lastChangedAt,iso());assert.equal(status.nextAttemptAt,iso(now+ASH_MEMORY_SYNC_INTERVAL_MS));
  assert.deepEqual(status.counts,{projects:1,entries:0,discussions:0});assert.equal(status.sequence,1);
  assert.equal((await saved()).pending_payload,null);assert.equal((await saved()).lease_token,null);
  assert.doesNotMatch(JSON.stringify(status),/installationId|config_key|contentHash|snapshotJson|synthetic-ssh|example\.test|Synthetic shared/);
  const before=JSON.stringify(await saved());await engine.status();assert.equal(JSON.stringify(await saved()),before);
});

test('wrong or missing cached source fails closed before export or transport',async()=>{
  for(const state of [ {...sourceState(),sourceOrigin:'https://other.example'}, {...sourceState(),snapshot:null},
    {...sourceState(),configured:false}, {...sourceState(),fetchedAt:null},
    {...sourceState(),snapshot:{...sourceState().snapshot!,source:{id:'daybook' as const,origin:'https://other.example'}}} ]){
    await service().status();await (await db()).execute('DELETE FROM ash_memory_sync');
    const engine=service({source:async()=>state});await engine.tick();assert.equal((await engine.status()).state,'error');
  }
  assert.equal(exports,0);assert.equal(sends.length,0);
});

test('incomplete or failed export never replaces the last accepted Mac copy',async()=>{
  await service().tick();const old=await service().status();now+=30_000;
  const engine=service({export:async()=>{throw new Error('Private export details and text');}});
  await engine.tick();const status=await engine.status();assert.equal(status.state,'error');assert.equal(sends.length,1);
  assert.equal(status.lastSuccessAt,old.lastSuccessAt);assert.equal(status.lastChangedAt,old.lastChangedAt);
  assert.match(status.reason!,/complete memory copy/);assert.doesNotMatch(JSON.stringify(status),/Private export/);
});

test('unexpected acknowledgment hash, sequence or timestamps is never accepted',async()=>{
  const invalid:Partial<AshMemoryReceipt>[]=[{contentHash:'a'.repeat(64)},{sequence:99},
    {receivedAt:iso(baseline+5*60_000+1)},{receivedAt:iso(baseline-5*60_000-1)}];
  for(const patch of invalid){await (await db()).execute('DELETE FROM ash_memory_sync').catch(()=>{});
    const engine=service({send:async(_config,publication)=>{sends.push(publication);return receipt(publication,patch);}});
    await engine.tick();const status=await engine.status();assert.equal(status.state,'error');assert.equal(status.lastSuccessAt,null);
    assert.ok((await saved()).pending_payload);assert.equal((await saved()).lease_token,null);
  }
});

test('lost acknowledgment retries the exact publication after reopening storage',async()=>{
  let accepted:AshMemoryReceipt|null=null;
  const send:NonNullable<Dependencies['send']>=async(_config,publication)=>{
    sends.push(structuredClone(publication));if(!accepted){accepted=receipt(publication);throw new Error('Private SSH path and content');}return accepted;
  };
  await service({send}).tick();assert.equal((await service().status()).state,'error');assert.equal(sends.length,1);
  closeDatabase();now+=29_999;await service({send}).tick();assert.equal(sends.length,1);
  now++;await service({send}).tick();assert.equal(sends.length,2);assert.deepEqual(sends[1],sends[0]);
  const status=await service().status();assert.equal(status.state,'current');assert.equal(status.lastSuccessAt,iso(baseline));
  assert.equal((await saved()).pending_payload,null);
});

test('a corrected dataset supersedes an ambiguous older publication with a higher sequence',async()=>{
  const failing=service({send:async(_config,publication)=>{sends.push(structuredClone(publication));throw new Error('Lost first acknowledgment');}});
  await failing.tick();const first=sends[0];correction();now+=30_000;await service().tick();
  assert.equal(sends.length,2);assert.equal(sends[1].sequence,first.sequence+1);assert.notEqual(sends[1].contentHash,first.contentHash);
  assert.equal(sends[1].installationId,first.installationId);assert.match(sends[1].snapshotJson,/Synthetic corrected preference/);
  assert.equal((await service().status()).state,'current');assert.equal((await saved()).pending_payload,null);
});

test('status retains the last accepted sequence while a newer publication is unacknowledged',async()=>{
  await service().tick();correction();now+=30_000;
  await service({send:async(_config,publication)=>{sends.push(structuredClone(publication));throw new Error('Lost new acknowledgment');}}).tick();
  assert.equal(sends[1].sequence,2);const status=await service().status();
  assert.equal(status.state,'error');assert.equal(status.sequence,1);assert.equal(status.lastSuccessAt,iso(baseline));
  assert.deepEqual(status.counts,{projects:1,entries:0,discussions:0});
  now+=30_000;await service().tick();assert.equal((await service().status()).sequence,2);
});

test('a long outage replaces an expired pending publication with a fresh higher sequence',async()=>{
  await service({send:async(_config,publication)=>{sends.push(structuredClone(publication));throw new Error('Offline');}}).tick();
  const first=sends[0];now+=5*60_000+1;
  await service({send:async(_config,publication)=>{sends.push(structuredClone(publication));return receipt(publication,{changed:false});}}).tick();
  assert.equal(sends.length,2);assert.equal(sends[1].sequence,first.sequence+1);
  assert.equal(sends[1].contentHash,first.contentHash);assert.equal(sends[1].snapshotJson,first.snapshotJson);
  assert.equal(sends[1].publishedAt,iso());assert.equal((await service().status()).state,'current');
});

test('unchanged snapshots wait five minutes then confirm a heartbeat without changing content time',async()=>{
  const engine=service({send:async(_config,publication)=>{sends.push(structuredClone(publication));return receipt(publication,{changed:sends.length===1});}});
  await engine.tick();now+=30_000;await engine.tick();assert.equal(sends.length,1);
  now=baseline+ASH_MEMORY_SYNC_INTERVAL_MS-1;await engine.tick();assert.equal(sends.length,1);
  now++;await engine.tick();assert.equal(sends.length,2);assert.equal(sends[1].sequence,2);assert.equal(sends[1].contentHash,sends[0].contentHash);
  const status=await engine.status();assert.equal(status.lastSuccessAt,iso());assert.equal(status.lastChangedAt,iso(baseline));
});

test('a changed memory is published on the next tick before the heartbeat is due',async()=>{
  const engine=service();await engine.tick();correction();now+=30_000;await engine.tick();
  assert.equal(sends.length,2);assert.equal(sends[1].sequence,2);assert.notEqual(sends[0].contentHash,sends[1].contentHash);
  assert.equal((await engine.status()).lastChangedAt,iso());assert.deepEqual((await engine.status()).counts,{projects:1,entries:1,discussions:0});
});

test('confirmed state survives database reopen and naturally becomes stale without a new acknowledgment',async()=>{
  await service().tick();closeDatabase();now+=60_000;assert.equal((await service().status()).state,'current');
  await service().tick();assert.equal(sends.length,1);now=baseline+ASH_MEMORY_SYNC_STALE_MS+1;
  assert.equal((await service().status()).state,'stale');assert.equal((await service().status()).lastSuccessAt,iso(baseline));
  await service().tick();assert.equal(sends.length,2);assert.equal(sends[1].sequence,2);
});

test('concurrent service instances acquire a single persisted publication lease',async()=>{
  const gate=deferred<void>();const send:NonNullable<Dependencies['send']>=async(_config,publication)=>{
    sends.push(structuredClone(publication));await gate.promise;return receipt(publication);
  };
  const first=service({send}).tick();await until(()=>sends.length===1);
  assert.equal((await service().status()).state,'syncing');await service({send}).tick();assert.equal(sends.length,1);
  gate.resolve();await first;assert.equal((await service().status()).state,'current');assert.equal((await saved()).lease_token,null);
});

test('a worker rereads the publication counter after another worker wins between read and lease claim',async()=>{
  await service().status();const client=await db();const original=client.execute.bind(client);
  const gate=deferred<void>();let paused=false;
  client.execute=(async(statement:InStatement)=>{
    const sql=typeof statement==='string'?statement:statement.sql;
    if(!paused&&sql.startsWith('UPDATE ash_memory_sync SET lease_token=')){
      paused=true;await gate.promise;
    }
    return original(statement);
  }) as typeof client.execute;
  let first:Promise<void>|undefined;
  try{
    first=service().tick();await until(()=>paused);await service().tick();
    assert.equal(sends.length,1);assert.equal(sends[0].sequence,1);
    correction();now+=30_000;gate.resolve();await first;
    assert.equal(sends.length,2);assert.equal(sends[1].sequence,2);assert.notEqual(sends[0].contentHash,sends[1].contentHash);
    assert.equal((await service().status()).sequence,2);
  }finally{gate.resolve();await first;client.execute=original;}
});

test('source or configuration changes during export prevent publication',async()=>{
  for(const configurationChanged of [false,true]){
    await (await db()).execute('DELETE FROM ash_memory_sync').catch(()=>{});let changed=false;
    const engine=service({source:async()=>changed&&!configurationChanged?{...sourceState(),sourceOrigin:'https://other.example'}:sourceState(),
      export:async()=>{changed=true;if(configurationChanged)settings.ASH_MAC_MEMORY_INSTALLATION_ID=randomUUID();return serialized();}});
    await engine.tick();assert.equal(sends.length,0);assert.equal((await saved()).last_hash,null);assert.equal((await saved()).lease_token,null);
  }
});

test('source changes during transport cannot turn an old-source acknowledgment into current status',async()=>{
  let changed=false;
  const source:NonNullable<Dependencies['source']>=async()=>changed?{...sourceState(),sourceOrigin:'https://other.example'}:sourceState();
  const engine=service({source,send:async(_config,publication)=>{sends.push(structuredClone(publication));changed=true;return receipt(publication);}});
  await engine.tick();const status=await engine.status();assert.equal(sends.length,1);
  assert.equal(status.state,'error');assert.equal(status.sequence,null);assert.equal(status.lastSuccessAt,null);
  assert.ok((await saved()).pending_payload);assert.match(status.reason!,/source changed/);
});

test('status notices a changed source without publishing or exporting anything',async()=>{
  await service().tick();const sent=sends.length;const exported=exports;
  const status=await service({source:async()=>({...sourceState(),sourceOrigin:'https://other.example'})}).status();
  assert.equal(status.state,'error');assert.equal(sends.length,sent);assert.equal(exports,exported);
});

test('transport failures back off automatically and status never exposes private diagnostics',async()=>{
  const engine=service({send:async(_config,publication)=>{sends.push(structuredClone(publication));throw new Error('PRIVATE_MEMORY secret/path personal text');}});
  for(const delay of [30_000,60_000,300_000,300_000]){
    await engine.tick();const status=await engine.status();assert.equal(status.state,'error');assert.equal(status.nextAttemptAt,iso(now+delay));
    assert.doesNotMatch(JSON.stringify(status),/PRIVATE_MEMORY|secret|personal text|snapshotJson|installationId/);
    const count=sends.length;now+=delay-1;await engine.tick();assert.equal(sends.length,count);now++;
  }
  assert.deepEqual(sends[1],sends[0]);assert.deepEqual(sends[2],sends[0]);
  assert.equal(sends[3].sequence,sends[0].sequence+1);assert.notEqual(sends[3].publishedAt,sends[0].publishedAt);
});

test('background worker starts without a browser, prevents overlap, and respects stop and disabled states',async()=>{
  let enabled=false,calls=0,timers=0,cleared=0,errors=0;let callback!:()=>void;const gate=deferred<void>();
  const worker=createAshMemorySyncWorker({enabled:()=>enabled,tick:async()=>{calls++;if(calls===1)await gate.promise;else if(calls===2)throw new Error('Private worker detail');},
    schedule:(action,milliseconds)=>{assert.equal(milliseconds,30_000);timers++;callback=action;return {unref(){}};},
    clear:()=>{cleared++;},onError:()=>{errors++;}});
  worker.start();await worker.runNow();assert.equal(calls,0);assert.equal(timers,0);
  enabled=true;worker.start();worker.start();callback();const pending=worker.runNow();assert.equal(calls,1);assert.equal(timers,1);
  gate.resolve();await pending;await worker.runNow();assert.equal(calls,2);assert.equal(errors,1);
  enabled=false;await worker.runNow();assert.equal(calls,2);enabled=true;await worker.runNow();assert.equal(calls,3);
  worker.stop();callback();await worker.runNow();assert.equal(calls,3);assert.equal(cleared,1);
});
