import assert from 'node:assert/strict';
import { after,before,test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve,sep } from 'node:path';
import { closeDatabase,createItem,execute,listItems } from '../src/lib/store';
import { createFoodVisit,listFoodVisits,updateFoodVisit } from '../src/lib/food';
import { filterFoodVisits,foodInput,type FoodVisitInput } from '../src/lib/food-types';
import { sessionCookie,setupOwner } from '../src/lib/auth';
import { GET,POST } from '../src/app/api/food/route';
import { PATCH } from '../src/app/api/food/[id]/route';
import { GET as exportOrganizer } from '../src/app/api/export/route';

const directory=mkdtempSync(join(tmpdir(),'daybook-food-'));
const saved={...process.env};
let cookie='';
const base:FoodVisitInput={channel:'restaurant',restaurant:'Café Test',location:'Santa Monica, CA',cuisine:'Thai',status:'visited',visitedOn:'2026-09-29',rating:4,wouldReturn:'yes',dishes:[{name:'Basil noodles',orderAgain:'yes',notes:'Ask for extra lime.'},{name:'Spring rolls',orderAgain:'no',notes:'Too oily.'}],notes:'Window table.',archived:false};
before(async()=>{
  Object.assign(process.env,{NODE_ENV:'test',DATABASE_URL:`file:${join(directory,'test.db').replaceAll('\\','/')}`,SESSION_SECRET:'test-food-session-secret-at-least-32-characters',SETUP_TOKEN:'test-food-setup-token-at-least-24-characters',APP_URL:'https://daybook.example.test'});
  cookie=sessionCookie(await setupOwner(process.env.SETUP_TOKEN!,'test-food-only-owner-password'));
});
after(async()=>{
  closeDatabase();for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];Object.assign(process.env,saved);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep));await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});
});
const request=(method='GET',body?:unknown,auth=true,origin='https://daybook.example.test')=>new Request('https://daybook.example.test/api/food',{method,headers:{...(auth?{cookie}:{}),origin,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});

test('food endpoints reject unauthenticated access and foreign-origin writes',async()=>{
  assert.equal((await GET(request('GET',undefined,false))).status,401);
  assert.equal((await POST(request('POST',{id:randomUUID(),visit:base},false))).status,401);
  assert.equal((await POST(request('POST',{id:randomUUID(),visit:base},true,'https://foreign.test'))).status,403);
  assert.equal((await PATCH(request('PATCH',{visit:base,expectedUpdatedAt:new Date().toISOString()},false),{params:Promise.resolve({id:randomUUID()})})).status,401);
  assert.equal((await PATCH(request('PATCH',{visit:base,expectedUpdatedAt:new Date().toISOString()},true,'https://foreign.test'),{params:Promise.resolve({id:randomUUID()})})).status,403);
});
test('food entries validate date, channel, rating, dishes, ownership and immutable fields',async()=>{
  for(const patch of [{restaurant:' '},{visitedOn:'2026-02-30'},{rating:0},{rating:5.5},{channel:'unknown'},{status:'want-to-try'},{dishes:[{name:'',orderAgain:'yes',notes:'test'}]},{dishes:Array.from({length:21},()=>base.dishes[0])},{ownerId:'intruder'},{id:randomUUID()}])await assert.rejects(createFoodVisit({id:randomUUID(),visit:{...base,...patch}}));
  await assert.rejects(listFoodVisits('other-owner'),/Unknown owner/);
  await assert.rejects(createFoodVisit({id:randomUUID(),visit:base},'other-owner'),/Unknown owner/);
  const response=await POST(request('POST',{id:randomUUID(),visit:{...base,notes:'a'.repeat(120001)}}));assert.equal(response.status,413);
});
test('retrying the same create is idempotent while a conflicting reuse is rejected',async()=>{
  const id=randomUUID();const [one,two]=await Promise.all([createFoodVisit({id,visit:base}),createFoodVisit({id,visit:base})]);
  assert.deepEqual(one,two);assert.equal((await listFoodVisits()).filter(visit=>visit.id===id).length,1);
  await assert.rejects(createFoodVisit({id,visit:{...base,restaurant:'Different place'}}),/already saved/);
});
test('restaurant visits and DoorDash orders are independently searchable and survive reopening',async()=>{
  const restaurant=await createFoodVisit({id:randomUUID(),visit:base});
  const delivery=await createFoodVisit({id:randomUUID(),visit:{...base,channel:'doordash',notes:'Food arrived soggy',rating:2,wouldReturn:'no'}});
  closeDatabase();const visits=await listFoodVisits();
  assert.ok(filterFoodVisits(visits,'all','cafe basil','restaurant').some(visit=>visit.id===restaurant.id));
  assert.equal(filterFoodVisits(visits,'all','soggy','restaurant').length,0);
  assert.equal(filterFoodVisits(visits,'all','soggy','doordash')[0].id,delivery.id);
  assert.equal(filterFoodVisits(visits,'favorites','','doordash').length,0);
  assert.equal(visits.find(visit=>visit.id===restaurant.id)?.dishes[1].orderAgain,'no');
});
test('stale and concurrent edits cannot overwrite a newer food memory',async()=>{
  const original=await createFoodVisit({id:randomUUID(),visit:base});
  const results=await Promise.allSettled(['One','Two'].map(notes=>updateFoodVisit(original.id,{visit:{...foodInput(original),notes},expectedUpdatedAt:original.updatedAt})));
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  await assert.rejects(updateFoodVisit(original.id,{visit:base,expectedUpdatedAt:original.updatedAt}),/changed elsewhere/);
});
test('archiving and restoring retain the original visit, dishes and exact local date',async()=>{
  const original=await createFoodVisit({id:randomUUID(),visit:base});
  const archived=await updateFoodVisit(original.id,{visit:{...foodInput(original),archived:true},expectedUpdatedAt:original.updatedAt});
  assert.equal(filterFoodVisits([archived],'all','').length,0);assert.equal(filterFoodVisits([archived],'archived','')[0].id,original.id);
  const restored=await updateFoodVisit(original.id,{visit:{...foodInput(archived),archived:false},expectedUpdatedAt:archived.updatedAt});
  assert.deepEqual(foodInput(restored),foodInput(original));assert.equal(restored.createdAt,original.createdAt);
});
test('places to try allow unknown dates and do not appear as favorite visits',async()=>{
  const planned=await createFoodVisit({id:randomUUID(),visit:{...base,status:'want-to-try',visitedOn:null,rating:null,wouldReturn:'unsure',dishes:[]}});
  assert.equal(filterFoodVisits([planned],'want-to-try','')[0].id,planned.id);assert.equal(filterFoodVisits([planned],'favorites','').length,0);
});
test('food log is included in owner export but never mixed into task records',async()=>{
  const task=await createItem({kind:'task',title:'Ordinary commitment'});
  assert.deepEqual((await listItems()).map(item=>item.id),[task.id]);
  await execute('INSERT INTO food_visits(id,owner_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)',[randomUUID(),'foreign-owner',JSON.stringify({...base,restaurant:'Should not export'}),'2026-09-29','2026-09-29']);
  const response=await exportOrganizer(request());assert.equal(response.status,200);
  const result=await response.json();assert.equal(result.formatVersion,5);assert.ok(result.foodVisits.length>0);
  assert.equal(result.foodVisits.some((visit:{restaurant:string})=>visit.restaurant==='Should not export'),false);
});
