import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createClaudeWorker, claudeWorkerEnvironment } from '../src/lib/ash-claude';
import { createClaudeToolServer } from '../src/lib/ash-claude-tools';

const auth = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' };
const env = { NODE_ENV: 'test', ASH_CLAUDE_BINARY: process.execPath } as NodeJS.ProcessEnv;
function childWith(tools: string[] = [], text = 'Scoped result', split = false, quota = false) {
  const child: any = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => true;
  setImmediate(() => { child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', tools }) + '\n');
    if (quota) child.stdout.write(JSON.stringify({type:'rate_limit_event',rate_limit_info:{status:'rejected'}})+'\n');
    const output = Buffer.from(JSON.stringify({ type: 'result', subtype: 'success', is_error: quota, result: text }) + '\n');
    if (split) { const at = output.indexOf(Buffer.from('é')) + 1; child.stdout.write(output.subarray(0, at)); child.stdout.write(output.subarray(at)); }
    else child.stdout.write(output); child.emit('close', 0); });
  return child;
}
test('Claude quota requires a native signal, independent of the text of the result', async () => {
  const worker = (quota:boolean) => createClaudeWorker({env:()=>env, authenticate:()=>auth, launch:()=>childWith([], 'usage limit', false, quota)});
  assert.equal((await worker(false).run({prompt:'test'})).status,'completed');
  await assert.rejects(worker(true).run({prompt:'test'}), {code:'usage_limit'});
});
test('Claude worker permits only native subscription auth and strips unrelated service credentials', async () => {
  const clean = claudeWorkerEnvironment({ ...env, OPENAI_API_KEY: 'synthetic', DATABASE_URL: 'synthetic', DAYBOOK_SOURCE_TOKEN_FILE: 'synthetic', NODE_OPTIONS: 'synthetic' });
  for (const key of ['OPENAI_API_KEY', 'DATABASE_URL', 'DAYBOOK_SOURCE_TOKEN_FILE', 'NODE_OPTIONS']) assert.equal(clean[key], undefined);
  let starts = 0;
  const worker = createClaudeWorker({ env: () => ({ ...env, ANTHROPIC_API_KEY: 'synthetic' }), authenticate: () => auth,
    launch: () => { starts++; return childWith(); } });
  await assert.rejects(worker.run({ prompt: 'review' }), /subscription authentication/); assert.equal(starts, 0);
});
test('Claude launch retains OAuth, isolates settings and exposes only captured MCP tools', async () => {
  const worker = createClaudeWorker({ env: () => env, authenticate: () => auth, launch: (_binary, args, cwd, environment) => {
    assert.ok(args.includes('--strict-mcp-config')); assert.ok(args.includes('--setting-sources'));
    assert.equal(args.includes('--bare'), false); assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.equal(environment.ENABLE_TOOL_SEARCH,'false');
    assert.equal(environment.MCP_CONNECTION_NONBLOCKING,'0');
    assert.match(args[args.indexOf('--system-prompt')+1],/native Read, Bash, Edit/);
    assert.ok(cwd.includes('ash-claude-')); return childWith();
  } });
  assert.equal((await worker.run({ prompt: 'review only' })).text, 'Scoped result');
});

test('Claude receives private context through stdin rather than Windows command arguments', async () => {
  const prompt='synthetic owner context '.repeat(1600);let launched:any;
  const worker=createClaudeWorker({env:()=>env,authenticate:()=>auth,launch:(_binary,args)=>{
    assert.equal(args.includes(prompt),false);launched=childWith();return launched;
  }});
  await worker.run({prompt});assert.equal(launched.stdin.read().toString(),prompt);
});
test('unexpected native tools invalidate a restricted Claude worker', async () => {
  const worker = createClaudeWorker({ env: () => env, authenticate: () => auth, launch: () => childWith(['Bash']) });
  await assert.rejects(worker.run({ prompt: 'review only' }), /required conversation settings/);
});

test('missing scoped MCP tools stop Claude instead of allowing an invented read', async () => {
  const worker=createClaudeWorker({env:()=>env,authenticate:()=>auth,launch:()=>childWith(['ToolSearch'])});
  await assert.rejects(worker.run({prompt:'read only',tools:[{name:'ash_test',description:'scoped',inputSchema:{type:'object'}}]}),/required conversation settings/);
});

test('the MCP tool manifest gives union argument schemas the required object root', async () => {
  let received:unknown;let calls=0;
  const bridge=await createClaudeToolServer({prompt:'read only',tools:[{name:'ash_union',description:'union',inputSchema:{oneOf:[{type:'object',properties:{kind:{const:'one'}}},{type:'object',properties:{kind:{const:'two'}}}]}}],onToolCall:async(_name,args)=>{received=args;calls++;return{success:true,text:'confirmed'};}});
  const config=bridge.config.mcpServers.ash_workspace;
  try{const response=await fetch(config.url,{method:'POST',headers:{...config.headers,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
    const body=await response.json();assert.equal(body.result.tools[0].inputSchema.type,'object');
    assert.equal(body.result.tools[0].inputSchema.oneOf,undefined);
    assert.equal(body.result.tools[0].inputSchema.properties.input.oneOf.length,2);
    const post=(id:number,args:unknown)=>fetch(config.url,{method:'POST',headers:{...config.headers,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:'ash_union',arguments:args}})});
    assert.equal((await(await post(2,{input:{kind:'one'}})).json()).result.isError,false);
    assert.deepEqual(received,{kind:'one'});
    assert.equal((await(await post(3,{kind:'one'})).json()).result.isError,true);assert.equal(calls,1);
  }finally{await bridge.close();}
});
test('Claude preserves multibyte text split across native output chunks', async () => {
  const worker = createClaudeWorker({ env: () => env, authenticate: () => auth, launch: () => childWith([], 'café 😀', true) });
  assert.equal((await worker.run({ prompt: 'unicode' })).text, 'café 😀');
});
test('a failed temporary workspace allocation does not leave Claude permanently busy', async () => {
  let attempts = 0;
  const dependencies = { env: () => env, authenticate: () => auth, launch: () => childWith(),
    workspace: async () => { if (++attempts === 1) throw new Error('synthetic ENOSPC'); return mkdtemp(path.join(os.tmpdir(), 'ash-claude-test-')); } };
  const worker = createClaudeWorker(dependencies);
  await assert.rejects(worker.run({ prompt: 'first' }), /synthetic ENOSPC/);
  assert.equal((await worker.run({ prompt: 'second' })).status, 'completed');
});
test('MCP capability binds to the parent callback, deduplicates calls and rejects changed identity', async () => {
  let writes = 0;
  const bridge = await createClaudeToolServer({ prompt: 'synthetic', tools: [{ name: 'ash_test', description: 'synthetic', inputSchema: { type: 'object' } }],
    onToolCall: async () => { writes++; return { success: true, text: 'confirmed synthetic receipt' }; } });
  const config = bridge.config.mcpServers.ash_workspace;
  const post = (args: unknown, headers = config.headers) => fetch(config.url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  try {
    const request = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ash_test', arguments: {} } };
    assert.equal((await post(request, { Authorization: 'wrong' })).status, 403);
    assert.equal((await (await post(request)).json()).result.isError, false);
    await post(request); assert.equal(writes, 1);
    assert.ok((await (await post({ ...request, params: { ...request.params, arguments: { changed: true } } })).json()).error);
    assert.equal(writes, 1);
  } finally { await bridge.close(); }
});
test('stopping MCP capability refuses new actions while retaining an accepted write result', async () => {
  const stop = new AbortController(); let writes = 0; let finish!: () => void; let started!: () => void;
  const accepted = new Promise<void>(resolve => { started = resolve; });
  const bridge = await createClaudeToolServer({ prompt: 'synthetic', signal: stop.signal,
    tools: [{ name: 'ash_test', description: 'synthetic', inputSchema: {} }], onToolCall: async () => {
      writes++; started(); await new Promise<void>(resolve => { finish = resolve; }); return { success: true, text: 'saved despite disconnect' };
    } });
  const config = bridge.config.mcpServers.ash_workspace;
  const send = fetch(config.url, { method: 'POST', headers: { ...config.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ash_test', arguments: {} } }) }).catch(() => null);
  await accepted; stop.abort(); let closed = false; const close = bridge.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 5)); assert.equal(closed, false); assert.equal(writes, 1);
  finish(); await close; await send; assert.equal(closed, true);
});
