import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, get, request } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createPcWorker } from '../src/lib/ash-pc-worker';
import { AshRuntimeError } from '../src/lib/ash-codex';
import { readRemotePcFile, remoteWorkerAvailability, runRemotePcTurn, probeRemotePcRoutine, readRemotePcReceipt } from '../src/lib/ash-pc-bridge';

const token = 'a'.repeat(64);
const cert = readFileSync(path.join(process.cwd(), 'tests/fixtures/ash-lan-tls/worker.crt'), 'utf8');
const key = readFileSync(path.join(process.cwd(), 'tests/fixtures/ash-lan-tls/worker.key'), 'utf8');
const wrongCert = readFileSync(path.join(process.cwd(), 'tests/fixtures/ash-lan-tls/gateway.crt'), 'utf8');
const wrongKey = readFileSync(path.join(process.cwd(), 'tests/fixtures/ash-lan-tls/gateway.key'), 'utf8');
const tls = { cert, key };
const trust = { ca: cert, servername: 'ash-pc-worker', rejectUnauthorized: true };
const tool = { name: 'ash_workspace_write', description: 'A scoped workspace operation.', inputSchema: { type: 'object' } };

async function fixture(t: TestContext, options: Partial<Parameters<typeof createPcWorker>[0]> = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'ash-pc-bridge-test-'));
  const worker = createPcWorker({ token, receiptDirectory: directory, tls, ...options });
  const port = await worker.listen(0);
  t.after(async () => { await worker.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, env: { ASH_PC_WORKER_URL: `https://127.0.0.1:${port}`, ASH_PC_WORKER_TOKEN: token, ASH_PC_WORKER_CERTIFICATE: cert }, port, worker };
}

function post(port: number, url: string, payload: unknown, headers: Record<string, string> = {}) {
  const body = JSON.stringify(payload);
  return new Promise<{status: number; text: string}>((resolve, reject) => {
    const req = request({ ...trust, host: '127.0.0.1', port, path: url, method: 'POST', headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers,
    } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, text })); res.on('error', reject);
    });
    req.on('error', reject); req.end(body);
  });
}

test('reads a bounded PC file over the authenticated TLS connection', async t => {
  const f = await fixture(t, { read: async input => ({ success: true, text: JSON.stringify(input) }) });
  assert.deepEqual(await readRemotePcFile({ operation: 'read', path: 'Q:/Projects/sample.md' }, undefined, { env: f.env }),
    { success: true, text: '{"operation":"read","path":"Q:/Projects/sample.md"}' });
});
test('confirmed native quota crosses the bridge and leaves an interrupted PC receipt', async t => {
  const f = await fixture(t,{delegate:async()=>{
    const error=new AshRuntimeError('usage_limit'); error.usageContext={actionsStarted:true,base:'a'.repeat(40)}; throw error;
  }});
  const runId = randomUUID();
  await assert.rejects(runRemotePcTurn('claude',{prompt:'test'},{env:f.env,runId}),{code:'usage_limit',usageContext:{actionsStarted:true,base:'a'.repeat(40)}});
  const receipt = await readRemotePcReceipt(runId,undefined,{env:f.env});
  assert.equal(receipt.state,'interrupted'); assert.equal(receipt.code,'usage_limit');
});

test('fixed routine probes traverse pinned TLS without starting a native worker', async t => {
  let nativeCalls = 0;
  const f = await fixture(t, { probe: async input => ({ success: true, text: JSON.stringify(input) }),
    delegate: async () => { nativeCalls++; return { status: 'completed', text: 'unexpected' }; } });
  const value = await probeRemotePcRoutine({ probe: 'funding-source', offset: 0 }, undefined, { env: f.env });
  assert.equal(value.success, true); assert.equal(JSON.parse(value.text).probe, 'funding-source');
  assert.equal(nativeCalls, 0);
});

test('receipt inspection recovers one native result without repeating dispatch', async t => {
  let calls = 0;
  const f = await fixture(t, { delegate: async () => { calls++; return { status: 'completed', text: 'saved worker result' }; } });
  const runId = randomUUID();
  assert.equal((await readRemotePcReceipt(runId, undefined, { env: f.env })).state, 'not_found');
  await runRemotePcTurn('codex', { prompt: 'read only', onBeforeAction: async () => {} }, { env: f.env, runId });
  const saved = await readRemotePcReceipt(runId, undefined, { env: f.env });
  assert.equal(saved.state, 'completed'); assert.equal(saved.outcome?.text, 'saved worker result');
  assert.equal(calls, 1);
  assert.equal((await post(f.port, '/v1/receipt', { runId }, { origin: 'https://other.test' })).status, 403);
  assert.equal(calls, 1);
});

test('rejects malformed authorization and browser-origin access before dispatch', async t => {
  let reads = 0;
  const f = await fixture(t, { read: async () => { reads++; return { success: true, text: 'unexpected' }; } });
  const body = { runId: randomUUID(), kind: 'read', input: { operation: 'read', path: 'Q:/Projects/x.md' } };
  assert.equal((await post(f.port, '/v1/run', body, { authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await post(f.port, '/v1/run', body, { origin: 'https://example.org' })).status, 403);
  assert.equal((await post(f.port, '/v1/run', body, { host: 'example.org' })).status, 403);
  assert.equal(reads, 0);
  assert.deepEqual(await readdir(f.directory), []);
});

test('creates a private durable receipt before dispatch and refuses completed duplicate run IDs', async t => {
  let reads = 0; let directory = '';
  const f = await fixture(t, { read: async () => {
    reads++; const receipt = JSON.parse((await readFile(path.join(directory, (await readdir(directory))[0]), 'utf8')).trim());
    assert.equal(receipt.state, 'accepted'); return { success: true, text: 'ok' };
  } });
  directory = f.directory;
  const runId = randomUUID(); const body = { runId, kind: 'read', input: { operation: 'read', path: 'Q:/Projects/x.md' } };
  assert.equal((await post(f.port, '/v1/run', body)).status, 200);
  assert.equal((await post(f.port, '/v1/run', body)).status, 409);
  assert.equal(reads, 1);
  assert.ok(!(await readFile(path.join(directory, (await readdir(directory))[0]), 'utf8')).includes(token));
});

test('streams activity and callback answers to the single originating parent turn', async t => {
  const f = await fixture(t, { delegate: async (provider, options) => {
    assert.equal(provider, 'claude'); assert.equal(options.prompt, 'owner request');
    options.onActivity!({ id: 'native', title: 'Native activity', type: 'tool', status: 'running' });
    await options.onBeforeAction!();
    const result = await options.onToolCall!(tool.name, { value: 'data' }, 'native-tool');
    assert.equal((await options.onToolCall!(tool.name, { value: 'data' }, 'native-tool')).text, result.text);
    const unknown = await options.onToolCall!('unknown_tool', {}, 'unknown'); assert.equal(unknown.success, false);
    const answer = await options.onQuestion!({ id: 'q', kind: 'input', title: 'Need input', questions: [{ id: 'choice', header: 'Choice', question: 'Which?' }] }, options.signal!);
    options.onDelta!(result.text + answer.answers.choice.answers[0]);
    return { status: 'completed', text: result.text + answer.answers.choice.answers[0] };
  } });
  let checks = 0; const seen: string[] = [];
  const result = await runRemotePcTurn('claude', { prompt: 'owner request', tools: [tool],
    onBeforeAction: async () => { checks++; }, onToolCall: async (name, args, id) => {
      assert.ok(checks >= 1); assert.deepEqual([name, args, id], [tool.name, { value: 'data' }, 'native-tool']);
      seen.push('tool'); return { success: true, text: 'scoped:' };
    }, onQuestion: async (question, signal) => {
      assert.equal(signal.aborted, false); assert.equal(question.id, 'q');
      return { answers: { choice: { answers: ['yes'] } } };
    }, onActivity: activity => seen.push(activity.id), onDelta: delta => seen.push(delta),
  }, { env: f.env });
  assert.deepEqual(result, { status: 'completed', text: 'scoped:yes' });
  assert.deepEqual(seen, ['native', 'tool', 'scoped:yes']);
  assert.ok(checks >= 2);
});

test('stale callback IDs fail closed', async t => {
  const f = await fixture(t);
  const result = await post(f.port, '/v1/answer', { runId: randomUUID(), callbackId: randomUUID(), kind: 'beforeAction', value: { success: true } });
  assert.equal(result.status, 409);
});

test('active callback requires matching job, kind and one-time identity', async t => {
  const f = await fixture(t, { delegate: async () => ({ status: 'completed', text: 'one native dispatch' }) });
  const runId = randomUUID(), body = JSON.stringify({ runId, kind: 'delegate', provider: 'codex', options: { prompt: 'work' } });
  let received!: (callbackId: string) => void;
  const callback = new Promise<string>(resolve => { received = resolve; });
  const finished = new Promise<string>((resolve, reject) => {
    const req = request({ ...trust, host: '127.0.0.1', port: f.port, path: '/v1/run', method: 'POST', headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => {
        text += chunk;
        if (text.includes('\n')) {
          const event = JSON.parse(text.split('\n')[0]);
          if (event.type === 'beforeAction') received(event.callbackId);
        }
      });
      res.on('end', () => resolve(text)); res.on('error', reject);
    });
    req.on('error', reject); req.end(body);
  });
  const callbackId = await callback;
  const answer = { runId, callbackId, kind: 'beforeAction', value: { success: true } };
  assert.equal((await post(f.port, '/v1/answer', { ...answer, runId: randomUUID() })).status, 409);
  assert.equal((await post(f.port, '/v1/answer', { ...answer, kind: 'tool', value: { success: true, text: 'wrong shape' } })).status, 409);
  assert.equal((await post(f.port, '/v1/answer', answer)).status, 204);
  assert.equal((await post(f.port, '/v1/answer', answer)).status, 409);
  const events = (await finished).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.at(-1), { type: 'result', result: { status: 'completed', text: 'one native dispatch' } });
});

test('denied parent validation prevents native dispatch', async t => {
  let dispatched = 0;
  const f = await fixture(t, { delegate: async () => { dispatched++; return { status: 'completed', text: 'unexpected' }; } });
  await assert.rejects(runRemotePcTurn('codex', { prompt: 'owner request', onBeforeAction: async () => { throw new Error('stale parent'); } }, { env: f.env }), /stopped/i);
  assert.equal(dispatched, 0);
});

test('duplicate receipts survive service restart', async t => {
  const f = await fixture(t, { read: async () => ({ success: true, text: 'before restart' }) });
  const runId = randomUUID(), body = { runId, kind: 'read', input: { operation: 'read', path: 'Q:/Projects/x.md' } };
  assert.equal((await post(f.port, '/v1/run', body)).status, 200);
  await f.worker.close();
  let restarted = 0;
  const worker = createPcWorker({ token, receiptDirectory: f.directory, tls, read: async () => { restarted++; return { success: true, text: 'unexpected' }; } });
  const port = await worker.listen(0); t.after(() => worker.close());
  assert.equal((await post(port, '/v1/run', body)).status, 409);
  assert.equal(restarted, 0);
});

test('health endpoint discloses readiness only to authenticated native callers', async t => {
  const f = await fixture(t);
  const health = (authorization?: string) => new Promise<{status: number; body: string}>((resolve, reject) => {
    get({ ...trust, host: '127.0.0.1', port: f.port, path: '/health', headers: authorization ? { authorization } : {} }, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode!, body }));
    }).on('error', reject);
  });
  assert.equal((await health()).status, 401);
  assert.deepEqual(await health(`Bearer ${token}`), { status: 200, body: '{"ready":true,"host":"Windows PC"}' });
});

test('oversized and malformed requests never acquire a dispatch receipt', async t => {
  const f = await fixture(t);
  const invalid = { runId: randomUUID(), kind: 'delegate', provider: 'api', options: { prompt: 'x' } };
  assert.equal((await post(f.port, '/v1/run', invalid)).status, 400);
  // An over-limit Content-Length must be rejected before any body is uploaded.
  // Send only the headers to avoid racing an unnecessary large TLS upload
  // against the server's intentionally immediate rejection and socket close.
  const oversized = await new Promise<number>((resolve, reject) => {
    const req = request({ ...trust, host: '127.0.0.1', port: f.port, path: '/v1/run', method: 'POST', headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': 600_000,
    } }, response => { response.resume(); response.once('end', () => { resolve(response.statusCode!); req.destroy(); }); });
    req.once('error', reject); req.flushHeaders();
  });
  assert.equal(oversized, 413);
  assert.deepEqual(await readdir(f.directory), []);
});

test('aborting the client propagates native cancellation and keeps a duplicate-blocking receipt', async t => {
  let started!: () => void, stopped!: () => void;
  const ready = new Promise<void>(resolve => started = resolve), canceled = new Promise<void>(resolve => stopped = resolve);
  const f = await fixture(t, { delegate: async (_provider, options) => {
    started(); await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => resolve(), { once: true }));
    stopped(); return { status: 'interrupted', text: '' };
  } });
  const abort = new AbortController(); const runId = randomUUID();
  const pending = runRemotePcTurn('codex', { prompt: 'work', signal: abort.signal }, { env: f.env, runId });
  await ready; abort.abort(); await assert.rejects(pending, /stopped|interrupted/i);
  await canceled;
  assert.equal((await post(f.port, '/v1/run', { runId, kind: 'delegate', provider: 'codex', options: { prompt: 'work' } })).status, 409);
  await f.worker.close();
  const receipts = (await readFile(path.join(f.directory, `${runId}.ndjson`), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(receipts.at(-1).state, 'interrupted');
  assert.deepEqual(receipts.at(-1).outcome, { status: 'interrupted', text: '' });
});

test('confirmed delegated outcome is durably retained without the transport token', async t => {
  const f = await fixture(t, { delegate: async () => ({ status: 'completed', text: `done ${token}` }) });
  const runId = randomUUID();
  assert.equal((await runRemotePcTurn('codex', { prompt: 'work' }, { env: f.env, runId })).status, 'completed');
  const contents = await readFile(path.join(f.directory, `${runId}.ndjson`), 'utf8');
  assert.ok(!contents.includes(token));
  const terminal = JSON.parse(contents.trim().split('\n').at(-1)!);
  assert.deepEqual(terminal.outcome, { status: 'completed', text: 'done [redacted]' });
});

test('disconnect during an accepted workspace callback cancels native work without redispatch', async t => {
  let callbackStarted!: () => void, release!: () => void, nativeStopped!: () => void;
  const started = new Promise<void>(resolve => { callbackStarted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stopped = new Promise<void>(resolve => { nativeStopped = resolve; });
  const f = await fixture(t, { delegate: async (_provider, options) => {
    try { await options.onToolCall!(tool.name, { approved: true }, 'once'); }
    catch { assert.equal(options.signal!.aborted, true); nativeStopped(); return { status: 'interrupted', text: '' }; }
    throw new Error('Unexpected continuation');
  } });
  let calls = 0; const control = new AbortController(); const runId = randomUUID();
  const turn = runRemotePcTurn('codex', { prompt: 'authorized work', tools: [tool], signal: control.signal,
    onToolCall: async () => { calls++; callbackStarted(); await gate; return { success: true, text: 'saved by parent' }; },
  }, { env: f.env, runId });
  await started; control.abort();
  try {
    await assert.rejects(turn, /stopped/i); await stopped;
    assert.equal((await post(f.port, '/v1/run', { runId, kind: 'delegate', provider: 'codex', options: { prompt: 'authorized work' } })).status, 409);
    assert.equal(calls, 1);
  } finally { release(); }
});

test('client refuses non-loopback endpoints without connecting', async () => {
  await assert.rejects(runRemotePcTurn('codex', { prompt: 'work' }, { env: { ASH_PC_WORKER_URL: 'https://example.org', ASH_PC_WORKER_TOKEN: token, ASH_PC_WORKER_CERTIFICATE: cert } }), /PC worker/i);
});

test('plain HTTP and unrelated TLS endpoints receive neither worker authentication nor prompt', async t => {
  let httpRequests = 0, tlsRequests = 0;
  const http = createHttpServer((_req, res) => { httpRequests++; res.end(); });
  const impostor = createServer({ cert: wrongCert, key: wrongKey }, (_req, res) => { tlsRequests++; res.end(); });
  async function listen(server: typeof http) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address(); if (!address || typeof address === 'string') throw new Error(); return address.port;
  }
  const httpPort = await listen(http), tlsPort = await listen(impostor);
  for (const url of [`http://127.0.0.1:${httpPort}`, `https://127.0.0.1:${tlsPort}`]) {
    await assert.rejects(runRemotePcTurn('codex', { prompt: 'private prompt' }, { env: {
      ASH_PC_WORKER_URL: url, ASH_PC_WORKER_TOKEN: token, ASH_PC_WORKER_CERTIFICATE: cert,
    } }), /PC worker/i);
  }
  assert.equal(httpRequests, 0); assert.equal(tlsRequests, 0);
});

test('disconnect aborts a stranded read and worker close need not await the unresolved lookup', async t => {
  let entered!: () => void, aborted!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const seenAbort = new Promise<void>(resolve => { aborted = resolve; });
  const f = await fixture(t, { read: async (_input, signal) => {
    entered(); signal.addEventListener('abort', aborted, { once: true });
    return await new Promise(() => {}); // OS-side directory lookup never confirms.
  } });
  const control = new AbortController();
  const runId = randomUUID();
  const reading = readRemotePcFile({ operation: 'list', path: 'Q:/Projects' }, control.signal, { env: f.env, runId });
  await ready; control.abort(); await assert.rejects(reading, /stopped/i); await seenAbort;
  const timeout = AbortSignal.timeout(1_000);
  await Promise.race([f.worker.close(), new Promise((_, reject) => timeout.addEventListener('abort', () => reject(new Error('Worker close stranded')), { once: true }))]);
  const record = await readFile(path.join(f.directory, `${runId}.ndjson`), 'utf8');
  assert.match(record, /"state":"uncertain"/);
});
test('routing probes native binary availability without starting either worker', async t => {
  const prior = {...process.env}; let starts=0;
  try {
    process.env.ASH_CODEX_ENABLED='1'; process.env.ASH_CODEX_BINARY=process.execPath;
    process.env.ASH_CLAUDE_BINARY=path.join(tmpdir(),'missing-fixture-claude-'+randomUUID());
    const f=await fixture(t,{delegate:async()=>{starts++;return {text:'',status:'completed'};}});
    assert.deepEqual(await remoteWorkerAvailability(undefined,{env:f.env}),{codex:true,claude:false});
    assert.equal(starts,0); assert.equal((await readdir(f.directory)).length,0);
  } finally {process.env=prior;}
});

test('task worktree intent and review evidence cross pinned TLS, while the receipt omits the diff', async t => {
  const runId=randomUUID(), evidence={base:'b'.repeat(40),disposition:'changed' as const,diff:'private fixture diff',testsPassed:true,testOutput:'passed'};
  const f=await fixture(t,{ delegate:async (_provider,options)=>{
    assert.equal(options.runId,runId);assert.equal(options.workerProfile,'build');assert.equal(options.buildProject,'Q:/Projects/sample');
    assert.ok(options.collectChanges);return {text:'authored',status:'completed',evidence};
  }});
  const result=await runRemotePcTurn('claude',{prompt:'Build fixture',workerProfile:'build',collectChanges:true,runId,buildProject:'Q:/Projects/sample'},{env:f.env});
  assert.deepEqual(result.evidence,evidence);
  assert.doesNotMatch(await readFile(path.join(f.directory,runId+'.ndjson'),'utf8'),/private fixture diff/);
});
