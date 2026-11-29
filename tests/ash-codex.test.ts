import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { AshRuntimeError, createAshCodexBridge, MAX_ASH_RESPONSE_CHARACTERS, MAX_TURN_DURATION_MS, MAX_PLANNER_TURN_DURATION_MS, type AshActivity, type AshQuestion } from '../src/lib/ash-codex';

type Message = { id?: number | string; method?: string; params?: Record<string, any>; result?: any; error?: any };
test('native quota failures identify whether the alternate needs to reconcile prior tool work', async () => {
  await assert.rejects(fixture({quota:true}).runAshTurn({prompt:'test'}), code('usage_limit'));
  await assert.rejects(fixture({quota:true,mode:'nativeComplete'}).runAshTurn({prompt:'test'}), error =>
    error instanceof AshRuntimeError && error.code==='usage_limit' && error.usageContext?.actionsStarted===true);
});
interface Scenario {
  auth?: string;
  quota?: boolean;
  modelMissing?: boolean;
  unsafeFeature?: boolean;
  customProvider?: boolean;
  unsafeThread?: boolean;
  persistentThread?: boolean;
  inheritedMcp?: boolean;
  mcpDisableFails?: boolean;
  mode?: 'hold' | 'failed' | 'tool' | 'native' | 'nativeComplete' | 'huge' | 'rpcError' | 'earlyComplete';
  holdMetadata?: boolean;
  unkillable?: boolean;
  answers?: Array<{ id?: string; text: string; phase?: string | null; completed?: boolean }>;
  terminalStatus?: 'completed' | 'interrupted' | 'failed' | 'hold';
  serverRequests?: Array<{ id: string | number; method: string; params?: Record<string, unknown> }>;
}

function fixture(scenario: Scenario = {}, timing: { turnTimeoutMs?: number; rpcTimeoutMs?: number; realWorkspace?: boolean } = {}) {
  let env: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: 'development', VERCEL: '', APP_URL: 'http://127.0.0.1:3048',
    ASH_CODEX_ENABLED: '1', ASH_CODEX_BINARY: process.execPath, ASH_CODEX_MODEL: 'gpt-6.1-sol',
    OPENAI_API_KEY: 'secret-api-key', CODEX_API_KEY: 'another-secret', OPENAI_BASE_URL: 'https://unexpected.example',
    DATABASE_AUTH_TOKEN: 'private-database-token',
  };
  let clock = 1_000;
  let disposed = 0;
  const requests: Message[] = [];
  const launches: { binary: string; args: string[]; options: SpawnOptionsWithoutStdio; child: ChildProcessWithoutNullStreams }[] = [];
  let emit: (message: Message) => void = () => {};
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const spawnFake = (binary: string, args: string[], options: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams => {
    const nativeThreadId = `ash-test-thread-${launches.length + 1}`;
    const event = new EventEmitter() as ChildProcessWithoutNullStreams;
    Object.assign(event, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
    const exit = () => { if (event.exitCode === null) { Object.defineProperty(event, 'exitCode', { value: 0, writable: true }); event.emit('exit', 0, null); } };
    event.kill = () => { if (!scenario.unkillable) exit(); return !scenario.unkillable; };
    event.stdin.on('finish', () => { if (!scenario.unkillable) exit(); });
    const send = (message: Message) => { if (event.exitCode === null) event.stdout.emit('data', JSON.stringify(message) + '\n'); };
    emit = send;
    const pendingServer = new Set<string | number>();
    const finish = () => {
      send({ method: 'item/completed', params: { threadId: nativeThreadId, turnId: 'turn-one', item: { type: 'agentMessage', id: 'answer', text: 'The tool result was checked.', phase: 'final_answer' } } });
      send({ method: 'turn/completed', params: { threadId: nativeThreadId, turn: { id: 'turn-one', status: 'completed' } } });
    };
    let buffer = '';
    event.stdin.on('data', chunk => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        const request: Message = JSON.parse(line); requests.push(request);
        if (!request.method && request.id !== undefined && pendingServer.delete(request.id) && pendingServer.size === 0) queueMicrotask(finish);
        if (!request.method || request.id === undefined) continue;
        const params = request.params || {};
        const reply = (result: unknown) => send({ id: request.id, result });
        queueMicrotask(() => {
          if (request.method === 'initialize') return reply({ userAgent: 'test' });
          if (request.method === 'config/read') {
            if (scenario.holdMetadata) return;
            const features: Record<string, boolean> = {};
            args.forEach((arg, index) => {
              if (arg === '--disable') features[args[index + 1]] = false;
              if (arg === '--enable') features[args[index + 1]] = true;
            });
            if (scenario.unsafeFeature) features.shell_tool = args.includes('sandbox_mode="read-only"');
            return reply({ config: {
              model_provider: 'openai', forced_login_method: 'chatgpt', web_search: args.includes('web_search="live"') ? 'live' : 'disabled', project_doc_max_bytes: 0,
              features, model_providers: scenario.customProvider ? { openai: { base_url: 'https://unexpected.example' } } : {},
              mcp_servers: scenario.inheritedMcp ? { sample: { enabled: scenario.mcpDisableFails || !args.includes('mcp_servers.sample.enabled=false') } } : {},
            } });
          }
          if (request.method === 'account/read') return reply({ account: { type: scenario.auth || 'chatgpt', planType: 'pro', email: 'never-return-this@example.invalid' } });
          if (request.method === 'model/list') return reply({ data: scenario.modelMissing ? [] : [{ model: 'gpt-6.1-sol' }] });
          if (request.method === 'thread/start') {
            return reply({ thread: { id: nativeThreadId, ephemeral: scenario.persistentThread ? false : params.ephemeral }, model: 'gpt-6.1-sol', modelProvider: 'openai',
              approvalPolicy: 'never', cwd: options.cwd, sandbox: params.sandbox === 'danger-full-access'
                ? { type: scenario.unsafeThread ? 'readOnly' : 'dangerFullAccess' }
                : { type: 'readOnly', networkAccess: scenario.unsafeThread || false } });
          }
          if (request.method === 'turn/interrupt') {
            if (scenario.unkillable) return send({ id: request.id, error: { code: -1, message: 'interrupt unavailable' } });
            reply({}); send({ method: 'turn/completed', params: { threadId: nativeThreadId, turn: { id: 'turn-one', status: 'interrupted' } } }); return;
          }
          if (request.method !== 'turn/start') return reply({});
          began();
          if (scenario.mode === 'rpcError') return send({ id: request.id, error: { code: -1, message: 'secret-api-key private diagnostic' } });
          const notify = (method: string, value: Record<string, unknown>) => send({ method, params: { threadId: nativeThreadId, turnId: 'turn-one', ...value } });
          const response = () => reply({ turn: { id: 'turn-one', status: 'inProgress' } });
          if (scenario.mode !== 'earlyComplete') response();
          notify('turn/started', { turn: { id: 'turn-one', status: 'inProgress' } });
          if (scenario.mode === 'hold') return;
          if (scenario.serverRequests) {
            for (const outgoing of scenario.serverRequests) pendingServer.add(outgoing.id);
            for (const outgoing of scenario.serverRequests) send({ ...outgoing, params: { threadId: nativeThreadId, turnId: 'turn-one', ...outgoing.params } });
            return;
          }
          if (scenario.mode === 'tool') return send({ id: 999, method: 'item/tool/call', params: { threadId: nativeThreadId, tool: 'read_other_files' } });
          if (scenario.mode === 'native') return notify('item/started', { item: { type: 'commandExecution', id: 'forbidden' } });
          if (scenario.mode === 'nativeComplete') {
            for (const type of ['commandExecution', 'fileChange', 'webSearch', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'imageView', 'imageGeneration', 'plan']) {
              notify('item/started', { item: { type, id: type, command: 'private-command', arguments: { private: true } } });
              notify('item/completed', { item: { type, id: type, aggregatedOutput: 'private tool content', status: 'completed' } });
            }
            notify('item/reasoning/textDelta', { itemId: 'reasoning', delta: 'private reasoning' });
            notify('item/started', { item: { type: 'reasoning', id: 'reasoning', content: ['private reasoning'] } });
          }
          if (scenario.answers) {
            for (const answer of scenario.answers) {
              notify('item/agentMessage/delta', { itemId: answer.id, delta: answer.text.slice(0, 10) });
              notify('item/agentMessage/delta', { itemId: answer.id, delta: answer.text.slice(10) });
              if (answer.completed !== false) notify('item/completed', { item: { type: 'agentMessage', id: answer.id, text: answer.text, phase: answer.phase } });
            }
            if (scenario.terminalStatus !== 'hold') notify('turn/completed', { turn: { id: 'turn-one', status: scenario.terminalStatus || 'completed' } });
            if (scenario.mode === 'earlyComplete') response();
            return;
          }
          const text = scenario.mode === 'huge' ? 'x'.repeat(MAX_ASH_RESPONSE_CHARACTERS + 1) : 'Start with one small step.';
          notify('item/agentMessage/delta', { itemId: 'answer', delta: text.slice(0, 10) });
          notify('item/agentMessage/delta', { itemId: 'answer', delta: text.slice(10) });
          notify('item/completed', { item: { type: 'agentMessage', id: 'answer', text } });
          notify('turn/completed', { turn: { id: 'turn-one', status: scenario.mode === 'failed' || scenario.quota ? 'failed' : 'completed', error: { message: 'private provider error', codexErrorInfo: scenario.quota ? 'usageLimitExceeded' : undefined } } });
          if (scenario.mode === 'earlyComplete') response();
        });
      }
    });
    launches.push({ binary, args, options, child: event });
    return event;
  };
  const bridge = createAshCodexBridge({
    env: () => env, spawn: spawnFake, now: () => clock,
    ...(timing.realWorkspace ? {} : { workspace: async () => ({ cwd: 'Q:/ash-synthetic-workspace', instructionsFile: 'Q:/ash-synthetic-workspace/instructions.md', dispose: async () => { disposed++; } }) }),
    rpcTimeoutMs: timing.rpcTimeoutMs || 100, turnTimeoutMs: timing.turnTimeoutMs || 500,
  });
  return { ...bridge, requests, launches, started, setEnv: (changes: Partial<NodeJS.ProcessEnv>) => { env = { ...env, ...changes }; },
    advance: (ms: number) => { clock += ms; }, disposed: () => disposed, emit: (message: Message) => emit(message) };
}

const code = (expected: string) => (error: unknown) => error instanceof AshRuntimeError && error.code === expected;
const proposalSchema = { type: 'object', additionalProperties: false, required: ['reply', 'proposals'], properties: {
  reply: { type: 'string' }, proposals: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {} } },
} };

test('local guard rejects disabled, hosted, production and non-loopback use without spawning', async () => {
  for (const changes of [{ ASH_CODEX_ENABLED: '0' }, { APP_URL: 'https://example.com' }, { NODE_ENV: 'production' }, { VERCEL: '1' }, { ASH_CODEX_BINARY: 'codex' }]) {
    const f = fixture(); f.setEnv(changes as NodeJS.ProcessEnv);
    assert.equal((await f.getAshConnectionStatus()).available, false);
    assert.equal(f.launches.length, 0);
    await assert.rejects(f.runAshTurn({ prompt: 'Hello' }), AshRuntimeError);
  }
});

test('status only returns subscription metadata, is cached, and never starts a conversation', async () => {
  const f = fixture();
  assert.deepEqual(await f.getAshConnectionStatus(), { available: true, model: 'gpt-6.1-sol', plan: 'pro' });
  assert.deepEqual(await f.getAshConnectionStatus(), { available: true, model: 'gpt-6.1-sol', plan: 'pro' });
  assert.equal(f.launches.length, 1);
  assert.equal(f.requests.some(request => request.method?.startsWith('thread/') || request.method?.startsWith('turn/')), false);
  assert.equal(f.disposed(), 1);
  assert.equal(f.launches[0].child.exitCode, 0);
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'DATABASE_AUTH_TOKEN']) assert.equal(f.launches[0].options.env?.[key], undefined);
  f.advance(30_001); await f.getAshConnectionStatus(); assert.equal(f.launches.length, 2);
});

test('non-ChatGPT auth, missing model, unsafe tools and custom provider all fail before inference', async () => {
  for (const scenario of [{ auth: 'apikey' }, { modelMissing: true }, { unsafeFeature: true }, { customProvider: true }]) {
    const f = fixture(scenario);
    assert.equal((await f.getAshConnectionStatus()).available, false);
    await assert.rejects(f.runAshTurn({ prompt: 'Hello' }), AshRuntimeError);
    assert.equal(f.requests.some(request => request.method === 'turn/start'), false);
    assert(f.launches.every(launch => launch.child.exitCode === 0));
  }
});

test('planner explicitly disables inherited MCP servers before creating a thread', async () => {
  const f = fixture({ inheritedMcp: true, answers: [{ id: 'answer', text: '{}' }] });
  const result = await f.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema });
  assert.equal(result.status, 'completed'); assert.equal(f.launches.length, 2);
  assert(f.launches[1].args.includes('mcp_servers.sample.enabled=false'));
  const broken = fixture({ inheritedMcp: true, mcpDisableFails: true });
  await assert.rejects(broken.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema }), code('incompatible_runtime'));
  assert.equal(broken.requests.some(request => request.method === 'thread/start'), false);
});

test('each send starts an ephemeral thread with the exact supplied context and never resumes a stored native chat', async () => {
  const f = fixture({ mode: 'earlyComplete' });
  const deltas: string[] = [];
  const result = await f.runAshTurn({ prompt: 'Project context\nUser request', onDelta: text => { deltas.push(text); } });
  assert.deepEqual(result, { text: 'Start with one small step.', status: 'completed' });
  assert.equal(deltas.join(''), result.text);
  assert.equal(f.requests.find(request => request.method === 'turn/start')?.params?.input[0].text, 'Project context\nUser request');
  await f.runAshTurn({ prompt: 'Saved dialogue\nFresh project context\nContinue' });
  assert.equal(f.requests.filter(request => request.method === 'thread/start').length, 2);
  assert(f.requests.filter(request => request.method === 'thread/start').every(request => request.params?.ephemeral === true));
  assert.equal(f.requests.some(request => ['thread/resume', 'thread/fork'].includes(request.method || '')), false);
  assert.equal(f.requests.filter(request => request.method === 'turn/start')[1]?.params?.input[0].text, 'Saved dialogue\nFresh project context\nContinue');
  assert.equal(f.launches.length, 2); assert.equal(f.disposed(), 2);
  assert(f.requests.filter(request => request.method === 'turn/start').every(request => !('outputSchema' in (request.params || {}))));
});

test('structured proposals forward the schema, select the completed final answer and never stream JSON or commentary', async () => {
  const final = JSON.stringify({ reply: 'Review the proposed task.', proposals: [] });
  const f = fixture({ mode: 'earlyComplete', answers: [
    { id: 'commentary', phase: 'commentary', text: 'I am preparing a proposal.' },
    { id: 'partial', phase: 'partial_answer', text: '{"not":"the final answer"}' },
    { id: 'answer', phase: 'final_answer', text: final },
  ] });
  const deltas: string[] = [];
  const result = await f.runAshTurn({ prompt: 'Prepare a task for review.', outputSchema: proposalSchema, onDelta: text => deltas.push(text) });
  assert.deepEqual(result, { text: final, status: 'completed' });
  assert.deepEqual(deltas, []);
  const request = f.requests.find(message => message.method === 'turn/start')!;
  assert.deepEqual(request.params?.outputSchema, proposalSchema);
  assert.deepEqual(request.params?.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(request.params?.approvalPolicy, 'never');
  assert.equal(f.requests.find(message => message.method === 'thread/start')?.params?.ephemeral, true);
  assert(f.launches[0].args.includes('mcp_servers={}'));
  assert(f.launches[0].args.includes('shell_tool'));
  assert.equal(f.launches[0].options.env?.OPENAI_API_KEY, undefined);
});

test('structured legacy replies require one unambiguous completed JSON object candidate', async () => {
  for (const phase of [undefined, null]) {
    const final = '{"reply":"Ready for review","proposals":[]}';
    const f = fixture({ answers: [
      { id: 'unlabelled-commentary', text: 'Preparing a proposal.' },
      { id: 'labelled-commentary', phase: 'commentary', text: '{"ignore":true}' },
      { id: 'answer', phase, text: final },
    ] });
    assert.deepEqual(await f.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema }), { text: final, status: 'completed' });
  }
});

test('malformed, ambiguous and incomplete structured replies never become usable proposals', async () => {
  const good = '{"reply":"Review","proposals":[]}';
  const scenarios: Scenario[] = [
    { answers: [{ id: 'answer', phase: 'final_answer', text: '```json\n{}\n```' }] },
    { answers: [{ id: 'answer', phase: 'final_answer', text: '[]' }] },
    { answers: [{ id: 'answer', phase: 'final_answer', text: 'null' }] },
    { answers: [{ id: 'answer', phase: 'final_answer', text: good }, { id: 'second', phase: 'final_answer', text: good }] },
    { answers: [{ id: 'answer', text: good }, { id: 'second', text: good }] },
    { answers: [{ id: 'answer', phase: 'final_answer', text: '{broken' }, { id: 'fallback', text: good }] },
    { answers: [{ id: 'commentary', phase: 'commentary', text: good }] },
    { answers: [{ id: 'partial', phase: 'partial_answer', text: good }] },
    { answers: [{ id: 'answer', phase: 'final_answer', text: good, completed: false }] },
    { answers: [{ phase: 'final_answer', text: good }] },
    { answers: [] },
  ];
  for (const scenario of scenarios) {
    const f = fixture(scenario); const deltas: string[] = [];
    await assert.rejects(f.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema, onDelta: text => deltas.push(text) }), code('invalid_output'));
    assert.deepEqual(deltas, []);
    assert.equal(f.requests.filter(request => request.method === 'turn/start').length, 1);
    assert.equal(f.launches[0].child.exitCode, 0);
  }
});

test('interrupted structured replies discard even completed JSON and failed turns cannot return proposals', async () => {
  const final = '{"reply":"Review","proposals":[]}';
  const interrupted = fixture({ answers: [{ id: 'answer', phase: 'final_answer', text: final }], terminalStatus: 'interrupted' });
  assert.deepEqual(await interrupted.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema }), { text: '', status: 'interrupted' });
  const held = fixture({ answers: [{ id: 'answer', phase: 'final_answer', text: final }], terminalStatus: 'hold' });
  const controller = new AbortController();
  const pending = held.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema, signal: controller.signal });
  await held.started; controller.abort();
  assert.deepEqual(await pending, { text: '', status: 'interrupted' });
  const failed = fixture({ answers: [{ id: 'answer', phase: 'final_answer', text: final }], terminalStatus: 'failed' });
  await assert.rejects(failed.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema }), code('turn_failed'));
});

test('structured mode retains tool denial and bounded output without replay', async () => {
  for (const mode of ['tool', 'native'] as const) {
    const f = fixture({ mode });
    await assert.rejects(f.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema }), code('incompatible_runtime'));
    assert.equal(f.requests.filter(request => request.method === 'turn/start').length, 1);
    if (mode === 'tool') assert.equal(f.requests.find(request => request.id === 999)?.error?.code, -32601);
  }
  const f = fixture({ answers: [{ id: 'answer', phase: 'final_answer', text: JSON.stringify({ text: 'x'.repeat(MAX_ASH_RESPONSE_CHARACTERS) }) }] });
  await assert.rejects(f.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema }), code('output_limit'));
});

test('invalid structured schemas fail before starting a native connection', async () => {
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  for (const outputSchema of [cyclic, [] as unknown as Record<string, unknown>, { description: 'x'.repeat(100_001) }]) {
    const f = fixture();
    await assert.rejects(f.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema }), code('invalid_input'));
    assert.equal(f.launches.length, 0);
  }
});

test('persistent native threads and unsafe effective sandboxes prevent inference', async () => {
  for (const scenario of [{ persistentThread: true }, { unsafeThread: true }]) {
    const unsafe = fixture(scenario);
    await assert.rejects(unsafe.runAshTurn({ prompt: 'Hello' }), code('incompatible_runtime'));
    assert.equal(unsafe.requests.some(request => request.method === 'turn/start'), false);
    assert.equal(unsafe.launches[0].child.exitCode, 0);
  }
});

test('failed turns and raw RPC errors never become successful answers or expose provider diagnostics', async () => {
  for (const mode of ['failed', 'rpcError'] as const) {
    const f = fixture({ mode });
    await assert.rejects(f.runAshTurn({ prompt: 'Hello' }), error => code('turn_failed')(error) && !(error as Error).message.includes('secret') && !(error as Error).message.includes('private'));
    assert.equal(f.requests.filter(request => request.method === 'turn/start').length, 1);
  }
});

test('planner unexpected server requests and native tool events remain denied', async () => {
  for (const mode of ['tool', 'native'] as const) {
    const f = fixture({ mode });
    await assert.rejects(f.runAshTurn({ prompt: 'Prepare a proposal.', outputSchema: proposalSchema }), code('incompatible_runtime'));
    if (mode === 'tool') assert.equal(f.requests.find(request => request.id === 999)?.error?.code, -32601);
    assert.equal(f.launches[0].child.exitCode, 0);
  }
});

test('reply bounds stop oversized output and never replay the message', async () => {
  const f = fixture({ mode: 'huge' });
  await assert.rejects(f.runAshTurn({ prompt: 'Hello' }), code('output_limit'));
  assert.equal(f.requests.filter(request => request.method === 'turn/start').length, 1);
});

test('cancellation interrupts the active turn, reports interrupted and closes its process', async () => {
  const f = fixture({ mode: 'hold' }); const controller = new AbortController();
  const pending = f.runAshTurn({ prompt: 'Hello', signal: controller.signal });
  await f.started; controller.abort();
  const result = await pending;
  assert.equal(result.status, 'interrupted');
  assert.equal(f.requests.filter(request => request.method === 'turn/interrupt').length, 1);
  assert.equal(f.launches[0].child.exitCode, 0); assert.equal(f.disposed(), 1);
});

test('after a stopped reply the next send uses a new ephemeral thread only after the old child exits', async () => {
  const scenario: Scenario = { mode: 'hold' };
  const f = fixture(scenario); const controller = new AbortController();
  const pending = f.runAshTurn({ prompt: 'First message', signal: controller.signal });
  await f.started; controller.abort();
  assert.equal((await pending).status, 'interrupted');
  assert.equal(f.launches[0].child.exitCode, 0);
  scenario.mode = 'earlyComplete';
  assert.equal((await f.runAshTurn({ prompt: 'Saved partial dialogue\nNext message' })).status, 'completed');
  const turns = f.requests.filter(request => request.method === 'turn/start');
  assert.notEqual(turns[0].params?.threadId, turns[1].params?.threadId);
  assert.equal(f.requests.some(request => request.method === 'thread/resume'), false);
  assert(f.requests.filter(request => request.method === 'thread/start').every(request => request.params?.ephemeral === true));
  assert(f.launches.every(launch => launch.child.exitCode === 0));
  assert.equal(f.disposed(), 2);
});

test('timeout stops waiting and another simultaneous turn cannot start', async () => {
  const f = fixture({ mode: 'hold' }, { turnTimeoutMs: 40 });
  const pending = f.runAshTurn({ prompt: 'Hello' });
  const rejected = assert.rejects(pending, code('timeout'));
  await f.started;
  await assert.rejects(f.runAshTurn({ prompt: 'Duplicate' }), code('busy'));
  await rejected;
  assert.equal(f.requests.filter(request => request.method === 'turn/start').length, 1);
  assert.equal(f.launches[0].child.exitCode, 0);
});

test('cancelling during metadata startup closes the child and never starts a thread', async () => {
  const f = fixture({ holdMetadata: true }, { turnTimeoutMs: 40 });
  await assert.rejects(f.runAshTurn({ prompt: 'Hello' }), code('timeout'));
  assert.equal(f.requests.some(request => request.method === 'thread/start'), false);
  assert.equal(f.launches[0].child.exitCode, 0); assert.equal(f.disposed(), 1);
});

test('unconfirmed turn cleanup cannot claim interruption or allow another inference', async () => {
  const f = fixture({ mode: 'hold', unkillable: true }, { turnTimeoutMs: 40 });
  await assert.rejects(f.runAshTurn({ prompt: 'Hello' }), code('cleanup_uncertain'));
  assert.equal((await f.getAshConnectionStatus()).available, false);
  await assert.rejects(f.runAshTurn({ prompt: 'Do not duplicate' }), code('cleanup_uncertain'));
  assert.equal(f.launches.length, 1);
  assert.equal(f.disposed(), 0, 'The live child workspace must remain intact.');
  Object.defineProperty(f.launches[0].child, 'exitCode', { value: 0, writable: true }); f.launches[0].child.emit('exit', 0, null);
  assert.equal((await f.getAshConnectionStatus()).available, false, 'The fresh metadata child is also unkillable in this fixture.');
  assert.equal(f.launches.length, 2, 'A new connection is possible only after the prior exit was observed.');
});

test('unconfirmed status-process cleanup never reports available and blocks new turns', async () => {
  const f = fixture({ unkillable: true });
  const status = await f.getAshConnectionStatus();
  assert.equal(status.available, false);
  assert.match(status.reason || '', /could not confirm/);
  await assert.rejects(f.runAshTurn({ prompt: 'Hello' }), code('cleanup_uncertain'));
  assert.equal(f.requests.some(request => request.method === 'thread/start'), false);
  assert.equal(f.launches.length, 1); assert.equal(f.disposed(), 0);
});

const sampleTool = { name: 'ash_workspace_read', description: 'Read a synthetic saved record.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } };

test('ordinary chat enables native tools and live search without disabling configured MCP or replacing native base instructions', async () => {
  const f = fixture({ inheritedMcp: true, mode: 'nativeComplete' });
  const activities: AshActivity[] = [];
  const reply = await f.runAshTurn({ prompt: 'Use the available tools.', onActivity: value => activities.push(value) });
  assert.equal(reply.status, 'completed'); assert.equal(f.launches.length, 1);
  const args = f.launches[0].args;
  for (const expected of ['sandbox_mode="danger-full-access"', 'web_search="live"', 'forced_login_method="chatgpt"']) assert(args.includes(expected));
  for (const removed of ['mcp_servers={}', 'mcp_servers.sample.enabled=false', 'project_doc_max_bytes=0']) assert(!args.includes(removed));
  assert(!args.some(arg => arg.startsWith('model_instructions_file=')));
  for (const feature of ['shell_tool', 'unified_exec', 'apps', 'plugins', 'skill_search', 'multi_agent']) {
    assert(args.some((arg, index) => arg === '--enable' && args[index + 1] === feature));
  }
  const thread = f.requests.find(request => request.method === 'thread/start')!.params!;
  assert.equal(thread.sandbox, 'danger-full-access'); assert.equal(thread.approvalPolicy, 'never');
  assert(!('baseInstructions' in thread)); assert.match(thread.developerInstructions, /OneDrive/);
  assert.doesNotMatch(thread.developerInstructions, /You have no tools/);
  const turn = f.requests.find(request => request.method === 'turn/start')!.params!;
  assert.deepEqual(turn.sandboxPolicy, { type: 'dangerFullAccess' }); assert(!('effort' in turn));
  assert(activities.some(activity => activity.type === 'webSearch' && activity.status === 'completed'));
  assert(activities.some(activity => activity.type === 'commandExecution' && activity.status === 'completed'));
  assert.doesNotMatch(JSON.stringify(activities), /private|reasoning/);
  assert.equal(MAX_TURN_DURATION_MS, 48 * 60 * 60 * 1_000);
  assert.equal(MAX_PLANNER_TURN_DURATION_MS, 180_000);
});

test('real assistant cwd and created work survive while its temporary instruction directory is removed', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ash-workspace-retention-'));
  try {
    const f = fixture({ mode: 'hold' }, { realWorkspace: true, turnTimeoutMs: 5_000 });
    f.setEnv({ ASH_WORKSPACE_ROOT: root });
    const controller = new AbortController(); const pending = f.runAshTurn({ prompt: 'Work in the test folder.', signal: controller.signal });
    await f.started;
    assert.equal(f.launches[0].options.cwd, path.resolve(root));
    await writeFile(path.join(root, 'result.txt'), 'synthetic saved work');
    controller.abort(); assert.equal((await pending).status, 'interrupted');
    assert.equal(await readFile(path.join(root, 'result.txt'), 'utf8'), 'synthetic saved work');
    assert((await stat(root)).isDirectory());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('registered host tools are bound to this turn, invoked once per call identity and returned as native tool results', async () => {
  const f = fixture({ serverRequests: [
    { id: 'first', method: 'item/tool/call', params: { tool: sampleTool.name, callId: 'one', arguments: {} } },
    { id: 'second', method: 'item/tool/call', params: { tool: sampleTool.name, callId: 'one', arguments: {} } },
  ] });
  let calls = 0;
  const result = await f.runAshTurn({ prompt: 'Read the record.', tools: [sampleTool], onToolCall: async (name, args, callId) => {
    calls++; assert.equal(name, sampleTool.name); assert.equal(callId, 'one'); assert.deepEqual(args, {});
    return { success: true, text: 'Synthetic record found.' };
  } });
  assert.equal(calls, 1); assert.equal(result.status, 'completed');
  assert.deepEqual(f.requests.find(request => request.method === 'thread/start')?.params?.dynamicTools, [{ type: 'function', ...sampleTool }]);
  for (const id of ['first', 'second']) assert.deepEqual(f.requests.find(request => request.id === id)?.result,
    { success: true, contentItems: [{ type: 'inputText', text: 'Synthetic record found.' }] });
});

test('unknown tools, foreign turn requests and changed call identities cannot call an owner service', async () => {
  const f = fixture({ serverRequests: [
    { id: 801, method: 'item/tool/call', params: { tool: 'not_registered', callId: 'unknown', arguments: {} } },
    { id: 802, method: 'item/tool/call', params: { tool: sampleTool.name, callId: 'foreign', turnId: 'other-turn', arguments: {} } },
    { id: 803, method: 'item/tool/call', params: { tool: sampleTool.name, callId: 'valid', arguments: {} } },
    { id: 804, method: 'item/tool/call', params: { tool: sampleTool.name, callId: 'valid', arguments: { changed: true } } },
    { id: 805, method: 'item/tool/call', params: { tool: sampleTool.name, callId: 'namespace', namespace: 'foreign', arguments: {} } },
  ] });
  let calls = 0;
  assert.equal((await f.runAshTurn({ prompt: 'Read the record.', tools: [sampleTool], onToolCall: async () => {
    calls++; return { success: true, text: 'Found.' };
  } })).status, 'completed');
  assert.equal(calls, 1);
  assert.equal(f.requests.find(request => request.id === 801)?.result.success, false);
  assert.equal(f.requests.find(request => request.id === 802)?.error.code, -32601);
  assert.equal(f.requests.find(request => request.id === 804)?.result.success, false);
  assert.equal(f.requests.find(request => request.id === 805)?.result.success, false);
});

test('a host tool error reports uncertainty without leaking diagnostics or replaying an operation', async () => {
  const f = fixture({ serverRequests: [{ id: 'call', method: 'item/tool/call', params: { tool: sampleTool.name, callId: 'write-once', arguments: {} } }] });
  let calls = 0;
  const result = await f.runAshTurn({ prompt: 'Use the workspace.', tools: [sampleTool], onToolCall: async () => {
    calls++; throw new Error('private database details');
  } });
  assert.equal(result.status, 'completed'); assert.equal(calls, 1);
  const response = f.requests.find(request => request.id === 'call')!.result;
  assert.equal(response.success, false); assert.match(response.contentItems[0].text, /not return a confirmed result/);
  assert.doesNotMatch(JSON.stringify(response), /private/);
});

test('native questions round-trip exact answers and ignore answers for unrelated question ids', async () => {
  const f = fixture({ serverRequests: [{ id: 'question-one', method: 'item/tool/requestUserInput', params: { itemId: 'question-item', isBlocking: true,
    questions: [{ id: 'choice', header: 'Project', question: 'Which synthetic project?', options: [{ label: 'One', description: 'First project.' }] }] } }] });
  let asked: AshQuestion | undefined;
  const result = await f.runAshTurn({ prompt: 'Ask a question.', onQuestion: async (request, signal) => {
    asked = request; assert.equal(signal.aborted, false);
    return { answers: { choice: { answers: ['One'] }, unrelated: { answers: ['must not forward'] } } };
  } });
  assert.equal(result.status, 'completed'); assert.equal(asked?.kind, 'input');
  assert.deepEqual(f.requests.find(request => request.id === 'question-one')?.result, { answers: { choice: { answers: ['One'] } } });
});

test('requested approvals use an explicit per-operation answer and never create a persistent grant', async () => {
  const f = fixture({ serverRequests: [
    { id: 'approve-command', method: 'item/commandExecution/requestApproval', params: { itemId: 'command', command: 'echo synthetic', availableDecisions: ['accept', 'decline'] } },
    { id: 'decline-file', method: 'item/fileChange/requestApproval', params: { itemId: 'file', reason: 'Synthetic file change.' } },
    { id: 'approve-permission', method: 'item/permissions/requestApproval', params: { permissions: { network: { enabled: true } } } },
  ] });
  await f.runAshTurn({ prompt: 'Handle native permissions.', onQuestion: async question => ({ answers: { decision: {
    answers: [question.id.includes('decline-file') ? 'Decline' : 'Allow once'],
  } } }) });
  assert.deepEqual(f.requests.find(request => request.id === 'approve-command')?.result, { decision: 'accept' });
  assert.deepEqual(f.requests.find(request => request.id === 'decline-file')?.result, { decision: 'decline' });
  assert.deepEqual(f.requests.find(request => request.id === 'approve-permission')?.result, { permissions: { network: { enabled: true } }, scope: 'turn' });
});

test('MCP URL and form elicitation return user answers, reject unsafe URLs and never fabricate verification proof', async () => {
  const f = fixture({ serverRequests: [
    { id: 'url', method: 'mcpServer/elicitation/request', params: { mode: 'url', serverName: 'fixture', url: 'https://example.com/connect', message: 'Finish connecting.' } },
    { id: 'unsafe-url', method: 'mcpServer/elicitation/request', params: { mode: 'url', serverName: 'fixture', url: 'javascript:bad()' } },
    { id: 'form', method: 'mcpServer/elicitation/request', params: { mode: 'form', serverName: 'fixture', message: 'Provide details.', requestedSchema: {
      type: 'object', required: ['count'], properties: { count: { type: 'integer', minimum: 1, maximum: 5 }, enabled: { type: 'boolean' } },
    } } },
    { id: 'device', method: 'mcpServer/elicitation/request', params: { mode: 'openai/userVerification', serverName: 'fixture', challenge: 'private challenge', description: 'Verify with device.', title: 'Verify' } },
  ] });
  await f.runAshTurn({ prompt: 'Connect the tool.', onQuestion: async question => {
    const answers: Record<string, { answers: string[] }> = question.url
      ? { decision: { answers: ['Done'] } } : { count: { answers: ['3'] }, enabled: { answers: ['Yes'] } };
    return { answers };
  } });
  assert.deepEqual(f.requests.find(request => request.id === 'url')?.result, { action: 'accept' });
  assert.deepEqual(f.requests.find(request => request.id === 'unsafe-url')?.result, { action: 'decline' });
  assert.deepEqual(f.requests.find(request => request.id === 'form')?.result, { action: 'accept', content: { count: 3, enabled: true } });
  assert.deepEqual(f.requests.find(request => request.id === 'device')?.result, { action: 'decline' });
});

test('stopping a native question aborts its waiter and sends no late answer', async () => {
  const f = fixture({ serverRequests: [{ id: 'waiting', method: 'item/tool/requestUserInput', params: { isBlocking: true,
    questions: [{ id: 'choice', header: 'Choice', question: 'Waiting?' }] } }] }, { turnTimeoutMs: 2_000 });
  const controller = new AbortController(); let shown!: () => void;
  const visible = new Promise<void>(resolve => { shown = resolve; });
  let questionSignal: AbortSignal | undefined;
  const pending = f.runAshTurn({ prompt: 'Ask and wait.', signal: controller.signal, onQuestion: async (_question, signal) => {
    questionSignal = signal; shown(); return new Promise(() => {});
  } });
  await visible; controller.abort();
  assert.equal((await pending).status, 'interrupted'); assert.equal(questionSignal?.aborted, true);
  assert.equal(f.requests.some(request => request.id === 'waiting'), false);
});

test('planner cannot register workspace tools and malformed tool specs fail before inference', async () => {
  const f = fixture();
  await assert.rejects(f.runAshTurn({ prompt: 'Plan.', outputSchema: proposalSchema, tools: [sampleTool], onToolCall: async () => ({ success: true, text: '' }) }), code('invalid_input'));
  for (const tools of [[sampleTool, sampleTool], [{ ...sampleTool, name: '../invalid' }], [{ ...sampleTool, inputSchema: [] as unknown as Record<string, unknown> }]]) {
    await assert.rejects(f.runAshTurn({ prompt: 'Use tools.', tools, onToolCall: async () => ({ success: true, text: '' }) }), code('invalid_input'));
  }
  assert.equal(f.launches.length, 0);
});

test('a server-resolved question clears its waiter without sending a stale answer', async () => {
  const f = fixture({ serverRequests: [{ id: 'resolved-question', method: 'item/tool/requestUserInput', params: { isBlocking: false,
    questions: [{ id: 'choice', header: 'Choice', question: 'Waiting?' }] } }] });
  let shown!: () => void; let questionSignal: AbortSignal | undefined;
  const visible = new Promise<void>(resolve => { shown = resolve; });
  const pending = f.runAshTurn({ prompt: 'Ask a nonblocking question.', onQuestion: async (_question, signal) => {
    questionSignal = signal; shown(); return new Promise(() => {});
  } });
  await visible;
  f.emit({ method: 'serverRequest/resolved', params: { requestId: 'resolved-question', threadId: 'unrelated-thread' } });
  assert.equal(questionSignal?.aborted, false, 'A different native thread cannot resolve this question.');
  f.emit({ method: 'serverRequest/resolved', params: { requestId: 'resolved-question', threadId: 'ash-test-thread-1' } });
  f.emit({ method: 'item/completed', params: { threadId: 'ash-test-thread-1', turnId: 'turn-one', item: { type: 'agentMessage', id: 'answer', text: 'Continuing with the available context.' } } });
  f.emit({ method: 'turn/completed', params: { threadId: 'ash-test-thread-1', turn: { id: 'turn-one', status: 'completed' } } });
  assert.equal((await pending).status, 'completed'); assert.equal(questionSignal?.aborted, true);
  assert.equal(f.requests.some(request => request.id === 'resolved-question'), false);
});

test('large native image events do not become chat text or crash the tool-enabled connection', async () => {
  const f = fixture({ mode: 'hold' }); const activities: AshActivity[] = [];
  const pending = f.runAshTurn({ prompt: 'Inspect the synthetic image result.', onActivity: activity => activities.push(activity) });
  await f.started;
  f.emit({ method: 'item/completed', params: { threadId: 'ash-test-thread-1', turnId: 'turn-one',
    item: { type: 'imageGeneration', id: 'image', status: 'completed', result: 'x'.repeat(2_100_000) } } });
  f.emit({ method: 'item/completed', params: { threadId: 'ash-test-thread-1', turnId: 'turn-one', item: { type: 'agentMessage', id: 'answer', text: 'Image tool finished.' } } });
  f.emit({ method: 'turn/completed', params: { threadId: 'ash-test-thread-1', turn: { id: 'turn-one', status: 'completed' } } });
  assert.deepEqual(await pending, { status: 'completed', text: 'Image tool finished.' });
  assert.deepEqual(activities, [{ id: 'image', type: 'imageGeneration', title: 'Creating an image', status: 'completed' }]);
});

test('native auth refresh and attestation requests report missing host capability without returning secrets', async () => {
  const f = fixture({ serverRequests: [
    { id: 'refresh', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'test-only' } },
    { id: 'attest', method: 'attestation/generate', params: { challenge: 'private synthetic challenge' } },
  ] });
  const activities: AshActivity[] = [];
  assert.equal((await f.runAshTurn({ prompt: 'Continue with available tools.', onActivity: activity => activities.push(activity) })).status, 'completed');
  assert(activities.some(activity => activity.title.includes('sign in again')));
  assert(activities.some(activity => activity.title.includes('verification')));
  for (const id of ['refresh', 'attest']) assert.equal(f.requests.find(request => request.id === id)?.error.code, -32601);
  assert.doesNotMatch(JSON.stringify(activities), /private synthetic|secret-api-key/);
});

test('a stopped host write must settle before the bridge permits another model turn', async () => {
  const f = fixture({ serverRequests: [{ id: 'write', method: 'item/tool/call', params: { tool: sampleTool.name, callId: 'write-once', arguments: {} } }] }, { turnTimeoutMs: 2_000 });
  let settle!: (value: { success: boolean; text: string }) => void; let began!: () => void;
  const writing = new Promise<void>(resolve => { began = resolve; });
  const controller = new AbortController();
  const pending = f.runAshTurn({ prompt: 'Perform the accepted action.', tools: [sampleTool], signal: controller.signal,
    onToolCall: async () => { began(); return new Promise(resolve => { settle = resolve; }); } });
  const rejected = assert.rejects(pending, code('cleanup_uncertain'));
  await writing; controller.abort(); await rejected;
  assert.equal((await f.getAshConnectionStatus()).available, false);
  await assert.rejects(f.runAshTurn({ prompt: 'Do not duplicate the write.' }), code('cleanup_uncertain'));
  assert.equal(f.launches.length, 1); assert.equal(f.disposed(), 0);
  settle({ success: true, text: 'The original operation finished.' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.getAshConnectionStatus()).available, true);
  assert.equal(f.launches.length, 2);
  assert.equal(f.requests.some(request => request.id === 'write'), false, 'No late tool response is sent to the closed native connection.');
});
