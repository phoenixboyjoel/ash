import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createClient } from '@libsql/client';
import { GET, POST } from '../src/app/api/daybook/home/scorecard/route';
import { feedbackForTurn, labelWorkerTask, readScorecard, saveWorkerFeedback } from '../src/lib/ash-scorecard';
import { ensureWorkerOutcomes, recordWorkerRun } from '../src/lib/ash-worker-outcome';
import { db, closeDatabase } from '../src/lib/store';
import { signSession } from '../src/lib/auth';

const completed = async () => ({text:'Done',status:'completed' as const});

test('a first-pass database keeps its original run, verdict and null label through lazy migration', async () => {
  const client=createClient({url:':memory:'}), id=randomUUID();
  try {
    await client.execute(`CREATE TABLE ash_worker_outcome(owner_id TEXT,id TEXT,worker TEXT,model TEXT,effort TEXT,project_id TEXT,
      task_type TEXT,started_at TEXT,finished_at TEXT,state TEXT,tests_passed INTEGER,verdict TEXT,rating INTEGER,note TEXT,PRIMARY KEY(owner_id,id))`);
    await client.execute({sql:"INSERT INTO ash_worker_outcome(owner_id,id,worker,state,finished_at,verdict,note) VALUES('owner',?,'codex','completed','2026-11-28','edited','Earlier note')",args:[id]});
    const [row]=await feedbackForTurn(client,'owner',id);
    assert.deepEqual([row.id,row.taskType,row.note,row.verdict],[id,null,'Earlier note','edited']);
    assert.equal((await saveWorkerFeedback(client,'owner',{kind:'verdict',id,verdict:'accepted'})).note,'Earlier note');
    await assert.rejects(recordWorkerRun(client,'owner',id,'claude',null,completed),/already exists/);
  } finally {client.close();}
});

test('late local labels cannot overwrite owner corrections or change another owner’s rows', async () => {
  const client = createClient({url:':memory:'}), author = randomUUID(), review = randomUUID();
  try {
    await recordWorkerRun(client,'owner',author,'codex',null,completed);
    await recordWorkerRun(client,'owner',review,'claude',null,completed,{requestId:author,role:'review'});
    await recordWorkerRun(client,'other',author,'claude',null,completed);
    await labelWorkerTask(client,'owner',author,'Fix movement',async(operation,body)=>{
      assert.equal(operation,'chat'); assert.deepEqual(body.tools,[]);
      assert.match(JSON.stringify(body.format),/engine-scripting/);
      await saveWorkerFeedback(client,'owner',{kind:'label',id:author,taskType:'engine-scripting'});
      return {version:1,local:true,model:'qwen3.5:9b',message:{role:'assistant',content:'{"task_type":"bug-fix"}'}};
    });
    const rows = await feedbackForTurn(client,'owner',author);
    assert.equal(rows.find(row=>row.id===author)?.taskType,'engine-scripting');
    assert.equal(rows.find(row=>row.id===review)?.taskType,'bug-fix');
    assert.equal((await feedbackForTurn(client,'other',author))[0].taskType,null);
    await assert.rejects(labelWorkerTask(client,'other',author,'task',async()=>({version:1,local:true,model:'qwen3.5:9b',
      message:{role:'assistant',content:'{"task_type":"invented"}'}})));
    assert.equal((await feedbackForTurn(client,'other',author))[0].taskType,null);
  } finally {client.close();}
});

test('scorecard matches a hand count and changes both workers at the twentieth lifetime verdict', async () => {
  const client=createClient({url:':memory:'});
  try {
    await ensureWorkerOutcomes(client);
    // 18 old accepted Codex rows, one weekly edited Claude row, two unanswered weekly Codex rows.
    const ids=Array.from({length:21},()=>randomUUID());
    for (const [i,id] of ids.entries()) {
      const old=i<18, claude=i===18;
      await client.execute({sql:`INSERT INTO ash_worker_outcome(owner_id,id,worker,task_type,state,started_at,finished_at,verdict,routing_choice,quota_switch_from,usage_limited)
        VALUES('owner',?,?,'writing','completed','2026-01-01',?,?,?,?,?)`,
        args:[id,claude?'claude':'codex',old?'2026-01-01':'2026-11-28',old?'accepted':claude?'edited':null,1,claude?'quota-id':null,i===20?1:0]});
    }
    const weekly=async()=> (await readScorecard(client,'owner','2026-11-22')).filter(r=>r.taskType==='writing');
    assert.deepEqual((await weekly()).map(r=>[r.worker,r.tasks,r.routingChoices,r.accepted,r.edited,r.rejected,r.noVerdict,r.typeVerdicts]),
      [['codex',2,1,0,0,0,2,19],['claude',1,0,0,1,0,0,19]]);
    await saveWorkerFeedback(client,'owner',{kind:'verdict',id:ids[19],verdict:'rejected'});
    assert.deepEqual((await weekly()).map(r=>[r.rejected,r.noVerdict,r.typeVerdicts]),[[1,1,20],[0,0,20]]);
    assert.equal((await readScorecard(client,'owner','')).find(r=>r.worker==='codex' && r.taskType==='writing')?.accepted,18);
  } finally {client.close();}
});

test('authenticated chat verdicts and label edits persist by run, with origin, input and authority checks', async () => {
  const before={...process.env}, root=await mkdtemp(path.join(tmpdir(),'ash-scorecard-api-'));
  const origin='http://localhost:3047', url=origin+'/api/daybook/home/scorecard', id=randomUUID();
  try {
    Object.assign(process.env,{DATABASE_URL:'file:'+path.join(root,'test.db').replaceAll('\\','/'),ASH_DATA_HOST:'mac',
      APP_URL:origin,SESSION_SECRET:'temporary-scorecard-session-secret-0123456789'});
    const client=await db();
    await client.execute("INSERT INTO owners VALUES('owner','fixture',1,'today')");
    await recordWorkerRun(client,'owner',id,'claude',null,completed);
    const cookie='organizer_session='+signSession('owner',1);
    const get=()=>GET(new Request(url+'?requestId='+id,{headers:{cookie}}));
    const post=(body:unknown,from=origin)=>POST(new Request(url,{method:'POST',headers:{origin:from,cookie,'Content-Type':'application/json'},body:JSON.stringify(body)}));
    assert.equal((await GET(new Request(url))).status,401);
    assert.equal((await (await get()).json())[0].verdict,null);
    for (const verdict of ['accepted','edited','rejected']) {
      const result=await post({kind:'verdict',id,verdict,rating:2,note:'Owner note'});
      assert.equal(result.status,200); assert.equal((await result.json()).verdict,verdict);
    }
    assert.equal((await post({kind:'label',id,taskType:'planning'})).status,200);
    const row=(await (await get()).json())[0];
    assert.deepEqual([row.taskType,row.verdict,row.rating,row.note],['planning','rejected',2,'Owner note']);
    assert.equal((await post({kind:'verdict',id,verdict:'edited',rating:4})).status,400);
    assert.equal((await post({kind:'label',id,taskType:'writing'},'https://other.invalid')).status,403);
    assert.equal((await post({kind:'label',id:randomUUID(),taskType:'writing'})).status,404);
    process.env.ASH_DATA_HOST='pc-client';
    assert.equal((await get()).status,503);
  } finally {closeDatabase();process.env=before;await rm(root,{recursive:true,force:true,maxRetries:5});}
});
