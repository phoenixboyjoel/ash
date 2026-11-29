import test from 'node:test';
import assert from 'node:assert/strict';
import { db as ownerDatabase, closeDatabase } from '../src/lib/store';
import { createClient } from '@libsql/client';
import { createLocalAssistant } from '../src/lib/ash-local-assistant';
import { routeOwner, type Worker } from '../src/lib/ash-router';
import { recordWorkerRun } from '../src/lib/ash-worker-outcome';
import { AshRuntimeError } from '../src/lib/ash-codex';

const cases = [
  ['chat','ashy','Hello','How are you?','Thanks for helping'],
  ['lookup','ashy','Where is that note?','When did I meet Lee?','Find my saved idea'],
  ['organize','ashy','Move the task','Group the pitches','Archive that reminder'],
  ['build','claude','Create a puzzle','Add an intro screen','Build a dashboard'],
  ['fix','codex','Fix this crash','Run the engine tests','Clean up the shell script'],
  ['refactor','codex','Extract the parser','Split the renderer','Consolidate the handlers'],
  ['write','claude','Draft a devlog','Write the pitch','Compose an outline'],
  ['research','codex','Investigate the market','Research other titles','Find new sources'],
  ['plan','claude','Plan the sprint','Outline release steps','Sequence the milestones'],
  ['review','codex','Check the patch','Review the refactor','Audit the change'],
];

test('30 plain owner turns go through one constrained label call and publish a reason', async () => {
  for (const [kind, handle, ...messages] of cases) for (const message of messages) {
    let labels = 0;
    const events: string[] = [], workers: Worker[] = [];
    const runtime = createLocalAssistant({ request: async (_op, body) => {
      if (body.format) { labels++; assert.deepEqual(body.tools, []); assert.match(JSON.stringify(body.messages), /FixtureProject/); }
      return { version: 1, local: true, model: 'qwen3.5:9b', message: { role: 'assistant',
        content: body.format ? JSON.stringify({ kind, touches_files: kind === 'build' }) : 'local response' } };
    }, delegate: async provider => { workers.push(provider); return { text: 'worker response', status: 'completed' }; } });
    await runtime.run({ prompt: message, ownerRequest: message, routeContext: { projectTitle: 'FixtureProject', lastAuthor: 'claude' },
      onActivity: a => { if (a.type === 'routing') events.push(a.title); } });
    assert.equal(labels, 1); assert.deepEqual(workers, handle === 'ashy' ? [] : [handle]);
    assert.match(events.join(''), new RegExp('^Sent to ' + handle + ' - .+', 'i'));
  }
});
test('overrides bypass inference, unavailable subscriptions never switch, review uses the other author', async () => {
  for (const worker of ['claude','codex'] as const) {
    const route = await routeOwner('/' + worker + ' check it', { availability: { [worker]: false } }, async () => { throw Error(); });
    assert.equal(route.handle, worker); assert.equal(route.blocked, true);
    const review = await routeOwner('review it', { lastAuthor: worker }, async () => ({ version: 1, local: true, model: 'qwen3.5:9b',
      message: { role: 'assistant', content: '{"kind":"review","touches_files":false}' } }));
    assert.notEqual(review.handle, worker); assert.equal(review.review, false);
  }
});
test('persisted worker outcomes preserve identity, uncertainty and empty owner verdict on replay', async () => {
  const db = createClient({ url: ':memory:' }); let starts = 0;
  try {
    for (const worker of ['codex','claude'] as const) {
      const run = () => recordWorkerRun(db, 'owner', worker, worker, 'project', async () => {
        starts++; return { text: 'receipt', model: 'reported', status: worker === 'codex' ? 'completed' : 'interrupted' };
      });
      await run(); await assert.rejects(run(), /already exists/);
    }
    await assert.rejects(recordWorkerRun(db,'owner','lost','claude',null,async () => { throw Error('disconnected'); }));
    const rows = (await db.execute('SELECT * FROM ash_worker_outcome ORDER BY id')).rows;
    assert.equal(starts,2); assert.deepEqual(rows.map(r=>r.state), ['interrupted','completed','uncertain']);
    assert.deepEqual(rows.map(r=>r.worker), ['claude','codex','claude']);
    assert.ok(rows.every(r=>r.started_at && r.finished_at && r.verdict === null && r.tests_passed === null));
    assert.equal(rows[0].model,'reported'); assert.equal(rows[0].project_id,'project');
  } finally { db.close(); }
});

test('quota switches either author once, announces the real worker, and refuses uncertain retries', async () => {
  for (const first of ['codex','claude'] as const) for (const mode of ['switch','both limited','disconnect'] as const) {
    const workers: Worker[] = [], ids: string[] = [], events: string[] = [];
    const alternate = first === 'codex' ? 'claude' : 'codex';
    const runtime = createLocalAssistant({ delegate: async (worker, options) => {
      workers.push(worker); ids.push(options.runId!);
      if (mode === 'disconnect') throw new AshRuntimeError('runtime_unavailable');
      if (worker === first || mode === 'both limited') throw new AshRuntimeError('usage_limit');
      return { text:'Finished', status:'completed' };
    } });
    const job = runtime.run({ prompt:'Research', ownerRequest:'/'+first+' research', onActivity:a=>events.push(a.title) });
    if (mode === 'switch') assert.match((await job).text, /Switched to (Claude|Codex)\.\n\nFinished/);
    else await assert.rejects(job);
    assert.deepEqual(workers,mode === 'disconnect' ? [first] : [first,alternate]);
    assert.equal(new Set(ids).size,ids.length);
    assert.equal(events.filter(title=>title.includes('Switched to')).length,mode === 'disconnect' ? 0 : 1);
  }
});

test('the two quota attempts retain distinct receipts and exclude forced substitutions from routing evidence', async () => {
  const db = createClient({url:':memory:'});
  try {
    await assert.rejects(recordWorkerRun(db,'owner','first','codex',null,async()=>{throw new AshRuntimeError('usage_limit');}));
    await recordWorkerRun(db,'owner','second','claude',null,async()=>({status:'completed',text:'Done'}),{quotaSwitchFrom:'first'});
    const rows=(await db.execute('SELECT state,usage_limited,quota_switch_from FROM ash_worker_outcome ORDER BY rowid')).rows;
    assert.deepEqual(rows.map(row=>[row.state,row.usage_limited,row.quota_switch_from]),[['interrupted',1,null],['completed',0,'first']]);
  } finally {db.close();}
});
test('a quota handoff retains the original branch point and reuses a confirmed scoped write', async () => {
  const runId='cd4b403a-c344-4ec5-9267-c6013d04597a', base='b'.repeat(40);
  let writes=0;
  const runtime=createLocalAssistant({delegate:async (provider,child)=>{
    const receipt=await child.onToolCall!('ash_workspace_save',{title:'fixture'},'first');
    assert.equal(receipt.text,'Saved exactly once');
    if(provider==='codex') {
      const error=new AshRuntimeError('usage_limit');error.usageContext={actionsStarted:true,base};throw error;
    }
    assert.equal(child.workerProfile,'build');assert.notEqual(child.runId,runId);
    assert.deepEqual(child.resumeTask,{id:runId,base});
    assert.match(child.prompt,/Saved exactly once/);
    return {text:'Finished',status:'completed', evidence:{base,disposition:'unchanged',diff:'',testsPassed:null,testOutput:''}};
  }});
  const result=await runtime.run({runId,prompt:'Fix a project',ownerRequest:'/codex fix the project',onToolCall:async()=>{
    writes++;return {success:true,text:'Saved exactly once'};
  }});
  assert.equal(result.status,'completed');assert.equal(writes,1);
});
test('Mac-host owner chat writes correlated author, reviewer and correction rows in disposable storage', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { randomUUID } = await import('node:crypto');
  const root = await mkdtemp(path.join(tmpdir(),'scorecard-'));
  const prior = {...process.env};
  try {
    process.env.DATABASE_URL='file:'+path.join(root,'fixture.db').replaceAll('\\','/');
    process.env.ASH_DATA_HOST='mac';
    const ids:string[]=[];
    const runtime=createLocalAssistant({request:async(_operation,body)=>({version:1,local:true,model:'qwen3.5:9b',
      message:{role:'assistant',content:JSON.stringify(body.format).includes('task_type') ? '{"task_type":"bug-fix"}' : '{"kind":"fix","touches_files":true}'}}), delegate:async (worker,options)=>{
      ids.push(options.runId!);
      if(worker==='claude') {
        assert.equal(options.workerProfile,'review');assert.equal(options.tools,undefined);
        return {text:JSON.stringify({findings:[{file:'a.ts',line:1,severity:'medium',description:'wrong sign'}]}),status:'completed'};
      }
      return {text:ids.length===1?'Changed':'Corrected',status:'completed',model:'native-fixture',
        evidence:{base:'a'.repeat(40),diff:'-1\n+2',disposition:'changed',testsPassed:true,testOutput:'passed'}};
    }});
    const runId=randomUUID();
    const result=await runtime.run({prompt:'Prior context',ownerRequest:'Fix sign handling',runId,routeContext:{projectId:'fixture'}});
    assert.match(result.text,/Corrected/); assert.equal(ids[0],runId); assert.equal(new Set(ids).size,3);
    const rows=(await (await ownerDatabase()).execute('SELECT * FROM ash_worker_outcome ORDER BY rowid')).rows;
    assert.deepEqual(rows.map(r=>r.id),ids);assert.deepEqual(rows.map(r=>r.worker),['codex','claude','codex']);
    assert.deepEqual(rows.map(r=>r.tests_passed),[1,null,1]);assert.ok(rows.every(r=>r.verdict===null && r.project_id==='fixture'));
    assert.ok(rows.every(r=>r.task_type==='bug-fix' && r.request_id===runId));
    assert.deepEqual(rows.map(r=>r.run_role),['author','review','follow-up']);
    assert.deepEqual(rows.map(r=>r.routing_choice),[1,0,0]);
  } finally {closeDatabase();process.env=prior;await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
