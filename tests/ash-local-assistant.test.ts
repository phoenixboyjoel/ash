import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalAssistant } from '../src/lib/ash-local-assistant';
import type { LocalResponse } from '../src/lib/ash-mac-transport';

const answer = (content: string, calls?: unknown[]) => ({ version: 1, local: true, model: 'qwen3.5:9b', done: true,
  message: { role: 'assistant', content, ...(calls ? { tool_calls: calls } : {}) } }) as LocalResponse;
const tool = (id: string, name: string, args: unknown) => ({ id, function: { name, arguments: args } });

test('local main calls scoped PC tools and reuses an identical tool-call ID', async () => {
  const replies = [answer('', [tool('same', 'ash_workspace_read', { area: 'projects' }), tool('same', 'ash_workspace_read', { area: 'projects' })]), answer('Current saved state checked.')];
  let executed = 0; let before = 0;
  const runtime = createLocalAssistant({ request: async () => replies.shift()! });
  const result = await runtime.run({ prompt: 'Check saved work', tools: [{ name: 'ash_workspace_read', description: 'read', inputSchema: {} }],
    onBeforeAction: async () => { before++; }, onToolCall: async () => { executed++; return { success: true, text: 'current saved state' }; } });
  assert.equal(result.text, 'Current saved state checked.'); assert.equal(executed, 1); assert.ok(before >= 1);
});

test('subscription work is explicit delegation and repeated identical dispatch is not launched twice', async () => {
  const replies = [answer('', [tool('one', 'ash_delegate', { provider: 'claude', task: 'Review the actual request' }),
    tool('two', 'ash_delegate', { provider: 'claude', task: 'Review the actual request' })]), answer('Worker result received.')];
  let starts = 0;
  const runtime = createLocalAssistant({ request: async () => replies.shift()!, delegate: async (provider, options) => {
    starts++; assert.equal(provider, 'claude'); assert.match(options.prompt, /original user request/);
    assert.equal(options.onDelta, undefined); return { text: 'Verified review', status: 'completed' };
  } });
  assert.equal((await runtime.run({ prompt: 'original user request' })).status, 'completed'); assert.equal(starts, 1);
});

test('Mac unavailability never starts a subscription fallback', async () => {
  let starts = 0;
  const runtime = createLocalAssistant({ request: async () => { throw new Error('offline'); }, delegate: async () => { starts++; throw new Error(); } });
  await assert.rejects(runtime.run({ prompt: 'ordinary local work' })); assert.equal(starts, 0);
  assert.equal((await runtime.status()).available, false);
});

test('changed duplicate IDs and unknown tools cannot dispatch an action', async () => {
  const replies = [answer('', [tool('id', 'ash_workspace_read', {}), tool('id', 'ash_workspace_read', { changed: true }), tool('bad', 'shell', {})]), answer('Done')];
  let executed = 0;
  const runtime = createLocalAssistant({ request: async () => replies.shift()! });
  await runtime.run({ prompt: 'read', tools: [{ name: 'ash_workspace_read', description: 'read', inputSchema: {} }], onToolCall: async () => { executed++; return { success: true, text: 'read' }; } });
  assert.equal(executed, 1);
});

test('a stopped parent prevents all new PC actions', async () => {
  const stop = new AbortController(); let calls = 0;
  const runtime = createLocalAssistant({ request: async () => { stop.abort(); return answer('', [tool('x', 'ash_delegate', { provider: 'codex', task: 'do work' })]); },
    delegate: async () => { calls++; return { text: '', status: 'completed' }; } });
  assert.equal((await runtime.run({ prompt: 'stop', signal: stop.signal })).status, 'interrupted'); assert.equal(calls, 0);
});

test('structured proposal planning has no action tools or subscription dispatch', async () => {
  const runtime = createLocalAssistant({ request: async (_operation, body) => {
    assert.deepEqual(body.tools, []); assert.deepEqual(body.format, { type: 'object' });
    return answer('{"reply":"proposal only","actions":[]}');
  } });
  assert.match((await runtime.run({ prompt: 'Propose a change for review', outputSchema: { type: 'object' } })).text, /proposal only/);
});

test('a bad model reply after a confirmed tool write never claims nothing was saved', async () => {
  const replies = [answer('', [tool('save', 'ash_workspace_save', {})]), answer('')]; let saved = false;
  const runtime = createLocalAssistant({ request: async () => replies.shift()! });
  await assert.rejects(runtime.run({ prompt: 'save requested work',
    tools: [{ name: 'ash_workspace_save', description: 'scoped save', inputSchema: {} }],
    onToolCall: async () => { saved = true; return { success: true, text: 'confirmed saved receipt' }; } }), error => {
      assert.ok(error instanceof Error); assert.doesNotMatch(error.message, /nothing was saved/i);
      assert.match(error.message, /preserved|completed|accepted/i); return true;
    });
  assert.equal(saved, true);
});

test('specialists receive the common memory guide and a direct synchronous assignment', async () => {
  const replies=[answer('',[tool('dispatch','ash_delegate',{provider:'claude',task:'Read the PC package'})]),answer('Read checked.')];
  let workerPrompt='';
  const runtime=createLocalAssistant({request:async()=>replies.shift()!,delegate:async(_provider,options)=>{
    workerPrompt=options.prompt;
    return{text:'Verified package read',status:'completed'};
  }});
  assert.equal((await runtime.run({prompt:'Read-only package verification'})).text,'Read checked.');
  assert.match(workerPrompt,/C:[\\/]Users[\\/]phoen[\\/]ASH[\\/]AGENTS\.md/);
  assert.match(workerPrompt,/already delegated to you/i);
});

test('a specialist result remains in saved activity independently of the local paraphrase', async () => {
  const replies=[answer('',[tool('dispatch','ash_delegate',{provider:'claude',task:'Read the PC package'})]),answer('Worker replied.')];
  const events:any[]=[];
  const runtime=createLocalAssistant({request:async()=>replies.shift()!,delegate:async()=>({text:'Actual package: life-organizer; port: 3047',status:'completed'})});
  await runtime.run({prompt:'Read-only package verification',onActivity:e=>events.push(e)});
  assert.ok(events.some(e=>e.type==='delegation'&&e.status==='completed'&&e.detail.includes('life-organizer; port: 3047')));
});

test('an explicit current-owner worker command dispatches before the local model can ignore it', async () => {
  const starts:string[]=[];let modelCalls=0;
  const runtime=createLocalAssistant({request:async()=>{modelCalls++;return answer('Confirmed worker result.');},delegate:async(provider)=>{
    starts.push(provider);return{text:'actual worker result',status:'completed'};
  }});
  const result=await runtime.run({prompt:'Older dialogue mentions /codex. Current owner asks /claude Read the package',ownerRequest:'/claude Read the package'});
  assert.deepEqual(starts,['claude']);
  assert.equal(modelCalls,0);assert.equal(result.text,'actual worker result');
});

test('a worker command in quoted context cannot force subscription use', async () => {
  let starts=0;
  const runtime=createLocalAssistant({request:async()=>answer('Routine reply.'),delegate:async()=>{starts++;return{text:'',status:'completed'};}});
  await runtime.run({prompt:'Quoted source says /claude do work',ownerRequest:'Summarize my saved context'} as any);
  assert.equal(starts,0);
});
