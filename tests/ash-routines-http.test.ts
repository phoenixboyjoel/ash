import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuthError } from '../src/lib/auth';
import { createRoutineReadHandlers } from '../src/lib/ash-routines-runtime';
test('routine and funding status authenticate before reading any private store',async()=>{
  let reads=0;
  const handlers=createRoutineReadHandlers({owner:async()=>{throw new AuthError('Unauthorized');},status:async()=>{reads++;return{};},funding:async()=>{reads++;return{};}});
  assert.equal((await handlers.routines(new Request('http://127.0.0.1/api/daybook/routines'))).status,401);
  assert.equal((await handlers.funding(new Request('http://127.0.0.1/api/daybook/funding/monitoring'))).status,401);assert.equal(reads,0);
});
test('authenticated status is read-only and private/no-store',async()=>{
  let reads=0;
  const handlers=createRoutineReadHandlers({owner:async()=> 'owner',status:async()=>{reads++;return{configured:true,host:'Mac mini',routines:[]};},funding:async()=>({available:false})});
  const response=await handlers.routines(new Request('http://127.0.0.1/api/daybook/routines'));
  assert.equal(response.status,200);assert.match(response.headers.get('cache-control')||'',/no-store/);assert.equal(reads,1);
  assert.deepEqual(await response.json(),{configured:true,host:'Mac mini',routines:[]});
});

test('selected captured mail authenticates before evidence lookup',async()=>{
 let reads=0;const handlers=createRoutineReadHandlers({owner:async()=>{throw new AuthError('Unauthorized');},review:async()=>{reads++;return{};}});
 const response=await handlers.review(new Request('http://127.0.0.1/api/daybook/funding/monitoring/review/id'),{params:Promise.resolve({id:'11111111-1111-4111-8111-111111111111'})});
 assert.equal(response.status,401);assert.equal(reads,0);
});
