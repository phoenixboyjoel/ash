import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,stat} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {getGameInventory} from '../src/lib/ash-game-inventory';
import {getAshToolkit} from '../src/lib/ash-toolkit';
import {readAshReference,createStudioResourceHandlers} from '../src/lib/ash-studio-reference';
import {createLocalAssistant} from '../src/lib/ash-local-assistant';
import type {GameInventoryView} from '../src/lib/ash-studio-resources-types';

const fixture=():GameInventoryView=>({schemaVersion:1,compiledAt:'2026-11-20T05:45:00Z',coverage:{sources:[{label:'Synthetic chats',count:2,scope:'Two explicitly selected records'}],limitations:['Not complete account history.']},entries:[
  {id:'dream',title:'DREAMHEIST',aliases:[],hook:'Dream-layer heist pitch.',engine:null,status:'concept',ownerStatus:null,asOf:null,locations:[],reusableAssets:[],unknowns:['No verified prototype.'],notes:'Historical idea.',tags:['heist'],sources:[{kind:'chat',label:'Owner pitch',ref:'synthetic/dream.md'}]},
  {id:'golf',title:'Infinigolf',aliases:[],hook:'Golf prototype.',engine:'Godot',status:'prototype',ownerStatus:'Archived reference',asOf:'2026-09-01',locations:['Q:/Projects/synthetic-golf'],reusableAssets:['Trajectory preview'],unknowns:['Current runnable build unverified.'],notes:'Do not revive automatically.',tags:['golf'],sources:[{kind:'folder',label:'Manifest',ref:'Q:/Projects/synthetic-golf/project.godot'}]},
]});

test('compiled inventory reads evidence and archived owner state without creating or rewriting source files',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'ashy-ref-'));try{const file=path.join(root,'compiled.json'),data=fixture();await writeFile(file,JSON.stringify(data));const before=await stat(file);assert.deepEqual(await getGameInventory(file),data);assert.equal((await stat(file)).mtimeMs,before.mtimeMs);
    const absent=path.join(root,'missing.json');await assert.rejects(getGameInventory(absent),/unavailable/);await assert.rejects(stat(absent));
    data.entries.push({...data.entries[0]});await writeFile(file,JSON.stringify(data));await assert.rejects(getGameInventory(file),/unavailable/);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('reference search is paginated, includes archive evidence and makes no action or model call',async()=>{
  const data=fixture(),deps={games:async()=>data};const first=await readAshReference({area:'games',limit:1},deps);const page=JSON.parse(first.text);assert.equal(first.success,true);assert.equal(page.nextOffset,1);assert.equal(page.entries[0].status,'concept');assert.match(page.coverage.limitations[0],/Not complete/);
  const second=JSON.parse((await readAshReference({area:'games',offset:1,limit:1},deps)).text);assert.equal(second.entries[0].ownerStatus,'Archived reference');assert.equal(second.nextOffset,null);
  assert.equal((await readAshReference({area:'games',filename:'C:/secret',query:''},deps)).success,false);
  assert.equal((await readAshReference({area:'toolkit',limit:21})).success,false);
});
test('large evidence pages stay bounded and make pagination progress',async()=>{
  const data=fixture();data.entries[0].notes='x'.repeat(12000);data.entries[0].sources=Array.from({length:100},()=>({kind:'chat',label:'source',ref:'x'.repeat(2400)}));data.entries=Array.from({length:20},(_,i)=>({...data.entries[0],id:String(i)}));
  const result=await readAshReference({area:'games',limit:20},{games:async()=>data});const page=JSON.parse(result.text);assert.ok(JSON.stringify(result).length<=23000);assert.ok(page.returned>0);assert.equal(page.nextOffset,page.returned);assert.equal(page.entries[0].detailsShortened,true);
  const noisy='"\\\n\u0001'.repeat(400);data.coverage.sources=Array.from({length:20},()=>({label:noisy.slice(0,500),count:100,scope:noisy,limitation:noisy}));data.coverage.limitations=[noisy];
  data.entries[0]={...data.entries[0],notes:noisy,hook:noisy,locations:Array(100).fill(noisy),unknowns:Array(100).fill(noisy),reusableAssets:Array(100).fill(noisy)};
  const extreme=await readAshReference({area:'games',limit:20},{games:async()=>data});assert.equal(extreme.success,true);assert.ok(JSON.stringify(extreme).length<=23000);const next=JSON.parse(extreme.text);assert.ok(next.returned>0);assert.ok(next.nextOffset>0);assert.equal(JSON.parse(JSON.stringify(extreme).slice(0,24000)).success,true);
  const empty=await readAshReference({area:'games',query:'no such title anywhere'},{games:async()=>data});assert.equal(empty.success,true);assert.equal(JSON.parse(empty.text).returned,0);assert.equal(JSON.parse(empty.text).nextOffset,null);
});
test('toolkit separates configured/research-only tools and keeps credit policy explicit',()=>{
  const view=getAshToolkit();assert.equal(view.policy.apiCreditsAllowed,false);assert.equal(view.policy.externalSpendAllowed,false);
  assert.equal(view.entries.find(e=>e.id==='godot-mcp')?.availability,'research-only');assert.equal(view.entries.find(e=>e.id==='godot-mcp')?.route,'not-connected');
  assert.match(view.entries.find(e=>e.id==='pixellab')!.cost,/credits|allowance/);assert.equal(view.entries.find(e=>e.id==='unity-cli')?.where,'pc');
  view.entries[0].name='changed';assert.notEqual(getAshToolkit().entries[0].name,'changed');
});
test('studio HTTP resources authenticate before reading compiled owner data',async()=>{
  const prior={secret:process.env.SESSION_SECRET,url:process.env.APP_URL};process.env.SESSION_SECRET='synthetic-reference-secret-at-least32-characters';process.env.APP_URL='https://ashy.test';
  try{let reads=0;const h=createStudioResourceHandlers({games:async()=>{reads++;return fixture();}});const r=await h.games(new Request('https://ashy.test/api/daybook/game-inventory'));assert.equal(r.status,401);assert.equal(reads,0);
    assert.equal((await h.toolkit(new Request('https://ashy.test/api/daybook/toolkit'))).status,401);
  }finally{for(const[key,value]of Object.entries({SESSION_SECRET:prior.secret,APP_URL:prior.url})){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});
test('ASHY consults references directly and delegated workers retain the same central reference route',async()=>{
  let reads=0,delegates=0;const referenceRead:typeof readAshReference=async input=>{reads++;return{success:true,text:JSON.stringify({area:(input as {area:string}).area,entry:'Godot CLI',apiCreditsAllowed:false})};};
  const local=createLocalAssistant({referenceRead,request:async(_op,body)=>{
    const messages=body.messages as {role:string;content:string}[];assert.match(messages[0].content,/Your name is ASHY/);assert.ok((body.tools as {function:{name:string}}[]).some(t=>t.function.name==='ash_reference_read'));
    return messages.some(m=>m.role==='tool')?{version:1,local:true,model:'qwen3.5:9b',done:true,message:{role:'assistant',content:'Use the PC Godot CLI.'}}:{version:1,local:true,model:'qwen3.5:9b',done:true,message:{role:'assistant',content:'',tool_calls:[{id:'ref',function:{name:'ash_reference_read',arguments:{area:'toolkit',query:'Godot'}}}]}};
  }});assert.equal((await local.run({prompt:'Which Godot tool?'})).status,'completed');assert.equal(reads,1);
  const delegated=createLocalAssistant({referenceRead,delegate:async(_provider,options)=>{delegates++;assert.ok(options.tools?.some(t=>t.name==='ash_reference_read'));const result=await options.onToolCall!('ash_reference_read',{area:'games',query:'DREAMHEIST'},'child-ref');assert.equal(result.success,true);return{text:'Central reference checked.',status:'completed'};}});
  const result=await delegated.run({prompt:'Owner task',ownerRequest:'/codex Check prior ideas only.'});assert.equal(result.text,'Central reference checked.');assert.equal(delegates,1);assert.equal(reads,2);
});
