import { randomUUID, X509Certificate } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { z } from 'zod';
import { AshRuntimeError, MAX_TURN_DURATION_MS, type AshTurnOptions, type AshTurnResult } from './ash-codex';
import { safeAshQuestionUrl } from './ash-chat-events';
import { evidenceSchema } from './ash-review';
import { pcRoutineProbeSchema } from './ash-pc-routines';

// Private server-to-server protocol, never a renderer transport. TLS authenticates
// the worker even if the pinned SSH tunnel drops and a different local process
// acquires the loopback forward port. No plaintext fallback is allowed.
export const PC_REQUEST_LIMIT = 512 * 1024;
export const PC_EVENT_LIMIT = 512 * 1024;
export const PC_STREAM_LIMIT = 8 * 1024 * 1024;
export const PC_EVENT_COUNT = 4096;
export const PC_RUN_TIMEOUT = MAX_TURN_DURATION_MS + 60_000;
export const PC_HEADER_TIMEOUT = 15_000;
export const PC_IDLE_TIMEOUT = 45_000;
export const pcTokenPattern = /^[a-fA-F0-9]{64}$/;
export const pcRunId = z.uuid();
const object = z.record(z.string(), z.unknown());
const toolName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,99}$/);
const toolSpec = z.object({ name: toolName, description: z.string().min(1).max(20_000), inputSchema: object }).strict();
const turnOptions = z.object({ prompt: z.string().min(1).max(40_000).refine(value => !!value.trim()), ownerRequest: z.string().max(100_000).optional(),
  collectChanges: z.boolean().optional(),
  resumeTask: z.object({ id: pcRunId, base: z.string().regex(/^[a-f0-9]{40,64}$/) }).strict().optional(),
  workerProfile: z.enum(['build','review']).optional(), buildProject: z.string().max(1024).optional(),
  outputSchema: object.optional(), tools: z.array(toolSpec).max(100).optional() }).strict().refine(value =>
    (!value.outputSchema || !value.tools?.length) && new Set(value.tools?.map(tool => tool.name)).size === (value.tools?.length ?? 0));
export const pcRun = z.discriminatedUnion('kind', [
  z.object({ runId: pcRunId, kind: z.literal('read'), input: z.object({ operation: z.enum(['read', 'list']), path: z.string().min(1).max(500) }).strict() }).strict(),
  z.object({ runId: pcRunId, kind: z.literal('routine-probe'), input: pcRoutineProbeSchema }).strict(),
  z.object({ runId: pcRunId, kind: z.literal('delegate'), provider: z.enum(['codex', 'claude']), options: turnOptions }).strict(),
]);
export const pcToolResult = z.object({ success: z.boolean(), text: z.string().max(100_000) }).strict();
const result = z.object({ status: z.enum(['completed', 'interrupted']), text: z.string().max(64_000), model: z.string().max(200).optional(), effort: z.string().max(100).optional(), evidence: evidenceSchema.optional() }).strict();
const activity = z.object({ id: z.string().min(1).max(500), type: z.string().max(200), title: z.string().max(500),
  status: z.enum(['running', 'completed', 'failed']), detail: z.string().max(4000).optional() }).strict();
const question = z.object({ id: z.string().min(1).max(200), kind: z.enum(['input', 'approval', 'elicitation']), title: z.string().max(500),
  url: z.string().max(2048).refine(value => safeAshQuestionUrl(value) !== null).optional(), questions: z.array(z.object({ id: z.string().min(1).max(200), header: z.string().max(100),
    question: z.string().max(4_000), isOther: z.boolean().optional(), isSecret: z.boolean().optional(),
    options: z.array(z.object({ label: z.string().max(200), description: z.string().max(1000) }).strict()).max(20).optional() }).strict()).min(1).max(12),
}).strict().refine(value => new Set(value.questions.map(q => q.id)).size === value.questions.length);
const answerValues = z.object({ answers: z.record(z.string().min(1).max(200), z.object({ answers: z.array(z.string().max(8000)).max(20) }).strict()) }).strict();
const answerSuccess = z.object({ success: z.boolean() }).strict();
export const pcAnswer = z.discriminatedUnion('kind', [
  z.object({ runId: pcRunId, callbackId: pcRunId, kind: z.literal('beforeAction'), value: answerSuccess }).strict(),
  z.object({ runId: pcRunId, callbackId: pcRunId, kind: z.literal('tool'), value: pcToolResult }).strict(),
  z.object({ runId: pcRunId, callbackId: pcRunId, kind: z.literal('question'), value: answerValues }).strict(),
]);
export const pcEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heartbeat') }).strict(),
  z.object({ type: z.literal('activity'), activity }).strict(),
  z.object({ type: z.literal('delta'), text: z.string().max(64_000) }).strict(),
  z.object({ type: z.literal('beforeAction'), callbackId: pcRunId }).strict(),
  z.object({ type: z.literal('tool'), callbackId: pcRunId, name: toolName, args: z.unknown(), callId: z.string().min(1).max(500) }).strict(),
  z.object({ type: z.literal('question'), callbackId: pcRunId, question }).strict(),
  z.object({ type: z.literal('result'), result: z.union([pcToolResult, result]) }).strict(),
  z.object({ type: z.literal('error'), reason: z.string().max(300).optional(),
    usageContext: z.object({actionsStarted:z.boolean(),base:z.string().regex(/^[a-f0-9]{40,64}$/).optional()}).strict().optional(),
    code: z.enum(['disabled', 'local_only', 'not_signed_in', 'model_unavailable', 'runtime_unavailable', 'incompatible_runtime',
    'turn_failed', 'usage_limit', 'timeout', 'interrupted', 'output_limit', 'busy', 'cleanup_uncertain', 'invalid_input', 'invalid_output']) }).strict(),
]);
export type PcEvent = z.infer<typeof pcEvent>;
export type PcAnswer = z.infer<typeof pcAnswer>;
export type PcRun = z.infer<typeof pcRun>;
type ToolResult = z.infer<typeof pcToolResult>;
type Dependencies = { env?: Record<string, string | undefined>; runId?: string };
const unavailable = () => new AshRuntimeError('runtime_unavailable', 'The PC worker is unavailable or did not confirm the accepted operation. No alternate provider or retry was started.');

function connection(env: NonNullable<Dependencies['env']>) {
  const match = /^https:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(env.ASH_PC_WORKER_URL ?? '');
  const token = env.ASH_PC_WORKER_TOKEN ?? '';
  const certificate = env.ASH_PC_WORKER_CERTIFICATE ?? '';
  if (!match || Number(match[1]) > 65535 || !pcTokenPattern.test(token) || !certificate || certificate.length > 16_384) throw unavailable();
  try {
    const leaf = new X509Certificate(certificate);
    if (!leaf.checkHost('ash-pc-worker')) throw new Error();
    return { port: Number(match[1]), token, certificate, fingerprint: leaf.raw };
  } catch { throw unavailable(); }
}

async function post(conn: ReturnType<typeof connection>, route: string, value: unknown, signal: AbortSignal): Promise<IncomingMessage> {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > PC_REQUEST_LIMIT) throw new AshRuntimeError('invalid_input');
  signal.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: conn.port, path: route, method: 'POST', agent: false, signal,
      ca: conn.certificate, servername: 'ash-pc-worker', minVersion: 'TLSv1.2', rejectUnauthorized: true,
      // Node verifies the configured private CA and name before writing application
      // data. Pin the exact presented leaf too; a different leaf signed by the same
      // trusted key cannot impersonate the installed worker.
      checkServerIdentity: (name, peer) => checkServerIdentity(name, peer) ??
        (peer.raw.equals(conn.fingerprint) ? undefined : new Error('PC worker identity mismatch')),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${conn.token}`, 'Content-Length': Buffer.byteLength(body),
        Connection: 'close' } }, response => { clearTimeout(timer); resolve(response); });
    const timer = setTimeout(() => req.destroy(unavailable()), PC_HEADER_TIMEOUT);
    req.on('error', error => { clearTimeout(timer); reject(error); }); req.end(body);
  });
}

async function execute(run: PcRun, options: AshTurnOptions | undefined, dependency: Dependencies, signal?: AbortSignal): Promise<ToolResult | AshTurnResult> {
  const conn = connection(dependency.env ?? process.env);
  const own = new AbortController();
  const stop = AbortSignal.any([own.signal, ...(signal ? [signal] : [])]);
  const timeout = setTimeout(() => own.abort(new AshRuntimeError('timeout')), PC_RUN_TIMEOUT);
  let response: IncomingMessage | undefined;
  const pending = new Set<Promise<void>>(), callbackIds = new Set<string>(), nativeCallIds = new Set<string>();
  const tools = new Set(options?.tools?.map(tool => tool.name) ?? []);
  const abort = () => response?.destroy();
  stop.addEventListener('abort', abort, { once: true });
  async function answer(event: Extract<PcEvent, {type: 'beforeAction' | 'tool' | 'question'}>) {
    stop.throwIfAborted();
    const send = async (value: unknown) => {
      stop.throwIfAborted();
      const body = pcAnswer.parse({ runId: run.runId, callbackId: event.callbackId, kind: event.type, value });
      const reply = await post(conn, '/v1/answer', body, stop);
      if (reply.statusCode !== 204) { reply.destroy(); throw unavailable(); }
      // Never follow a redirect or consume an unbounded callback body.
      reply.resume();
    };
    if (event.type === 'beforeAction') {
      try { await options?.onBeforeAction?.(); } catch { await send({ success: false }); return; }
      return send({ success: true });
    }
    if (event.type === 'tool') {
      if (!tools.has(event.name) || !options?.onToolCall || nativeCallIds.has(event.callId)) throw new AshRuntimeError('invalid_output');
      nativeCallIds.add(event.callId);
      let value: ToolResult;
      try { await options.onBeforeAction?.(); stop.throwIfAborted(); value = await options.onToolCall(event.name, event.args, event.callId); }
      catch { value = { success: false, text: 'The parent action was not confirmed. Do not repeat an uncertain write.' }; }
      return send(pcToolResult.parse(value));
    }
    let answers: z.infer<typeof answerValues> = { answers: {} };
    try {
      await options?.onBeforeAction?.(); stop.throwIfAborted();
      if (options?.onQuestion) answers = answerValues.parse(await options.onQuestion(event.question, stop));
      if (Object.keys(answers.answers).some(id => !event.question.questions.some(q => q.id === id))) throw new Error('Unscoped answer');
    } catch { answers = { answers: {} }; }
    return send(answers);
  }
  try {
    response = await post(conn, '/v1/run', pcRun.parse(run), stop);
    if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/x-ndjson') throw unavailable();
    response.setTimeout(PC_IDLE_TIMEOUT, () => own.abort(unavailable()));
    let bytes = 0, count = 0, buffer = Buffer.alloc(0), terminal: ToolResult | AshTurnResult | undefined;
    for await (const raw of response) {
      stop.throwIfAborted(); const chunk = Buffer.from(raw); bytes += chunk.length;
      if (bytes > PC_STREAM_LIMIT) throw new AshRuntimeError('output_limit');
      buffer = Buffer.concat([buffer, chunk]); let newline: number;
      while ((newline = buffer.indexOf(10)) !== -1) {
        const line = buffer.subarray(0, newline); buffer = buffer.subarray(newline + 1);
        if (terminal || line.length > PC_EVENT_LIMIT) throw new AshRuntimeError('invalid_output');
        const event = pcEvent.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(line)));
        if (event.type !== 'heartbeat' && ++count > PC_EVENT_COUNT) throw new AshRuntimeError('output_limit');
        switch (event.type) {
          case 'heartbeat': break;
          case 'activity': if (run.kind !== 'delegate') throw new AshRuntimeError('invalid_output'); options?.onActivity?.(event.activity); break;
          case 'delta': if (run.kind !== 'delegate') throw new AshRuntimeError('invalid_output'); options?.onDelta?.(event.text); break;
          case 'error': {
            const error = new AshRuntimeError(event.code,event.reason);
            if (event.code==='usage_limit') error.usageContext=event.usageContext;
            throw error;
          }
          case 'result':
            terminal = run.kind !== 'delegate' ? pcToolResult.parse(event.result) : result.parse(event.result);
            break;
          default: {
            if (run.kind !== 'delegate' || callbackIds.has(event.callbackId)) throw new AshRuntimeError('invalid_output');
            callbackIds.add(event.callbackId);
            const task = answer(event).catch(error => { own.abort(error); }); pending.add(task);
            void task.finally(() => pending.delete(task));
          }
        }
      }
      if (buffer.length > PC_EVENT_LIMIT) throw new AshRuntimeError('output_limit');
    }
    if (buffer.length || !terminal) throw unavailable();
    // The worker can finish the run immediately after consuming a callback;
    // its separate HTTP 204 acknowledgment can arrive a few milliseconds later.
    if (pending.size) {
      const callbackDeadline = setTimeout(() => own.abort(unavailable()), PC_HEADER_TIMEOUT);
      try { await Promise.race([Promise.all([...pending]), new Promise<void>(resolve => stop.addEventListener('abort', () => resolve(), { once: true }))]); }
      finally { clearTimeout(callbackDeadline); }
      stop.throwIfAborted();
    }
    return terminal;
  } catch (error) {
    if (signal?.aborted) throw new AshRuntimeError('interrupted');
    if (own.signal.aborted && own.signal.reason instanceof AshRuntimeError) throw own.signal.reason;
    if (error instanceof AshRuntimeError) throw error;
    throw unavailable();
  } finally {
    clearTimeout(timeout); stop.removeEventListener('abort', abort); response?.destroy(); own.abort();
    // The accepted parent action may complete after the connection closes. Do not
    // retry it; its own durable source remains the authority for what was saved.
  }
}

export async function readRemotePcFile(input: unknown, signal?: AbortSignal, dependency: Dependencies = {}): Promise<ToolResult> {
  return pcToolResult.parse(await execute(pcRun.parse({ runId: dependency.runId ?? randomUUID(), kind: 'read', input }), undefined, dependency, signal));
}

export async function runRemotePcTurn(provider: 'codex' | 'claude', options: AshTurnOptions, dependency: Dependencies = {}): Promise<AshTurnResult> {
  const { prompt, ownerRequest, outputSchema, tools, workerProfile, buildProject, collectChanges, resumeTask } = options;
  return result.parse(await execute(pcRun.parse({ runId: dependency.runId ?? options.runId ?? randomUUID(), kind: 'delegate', provider,
    options: { prompt, ownerRequest, outputSchema, tools, workerProfile, buildProject, collectChanges, resumeTask } }), options, dependency, options.signal));
}

export async function probeRemotePcRoutine(input: unknown, signal?: AbortSignal, dependency: Dependencies = {}): Promise<ToolResult> {
  return pcToolResult.parse(await execute(pcRun.parse({ runId: dependency.runId ?? randomUUID(), kind: 'routine-probe', input }), undefined, dependency, signal));
}
export const pcReceiptSchema = z.object({ state: z.enum(['not_found', 'accepted', 'completed', 'uncertain', 'interrupted']),
  kind: z.enum(['read', 'routine-probe', 'delegate']).optional(), outcome: result.optional(), code: z.string().max(100).optional() }).strict();
export async function readRemotePcReceipt(runId: string, signal?: AbortSignal, dependency: Dependencies = {}) {
  const own = new AbortController(), timeout = setTimeout(() => own.abort(), PC_HEADER_TIMEOUT);
  const stop = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
  let response: IncomingMessage | undefined;
  try {
    response = await post(connection(dependency.env ?? process.env), '/v1/receipt', { runId: pcRunId.parse(runId) }, stop);
    if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/json') throw unavailable();
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const raw of response) { const chunk = Buffer.from(raw); bytes += chunk.length; if (bytes > PC_EVENT_LIMIT) throw unavailable(); chunks.push(chunk); }
    return pcReceiptSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } finally { clearTimeout(timeout); response?.destroy(); own.abort(); }
}

export async function remoteWorkerAvailability(signal?: AbortSignal, dependency: Dependencies = {}) {
  const deadline = AbortSignal.timeout(3000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response: IncomingMessage | undefined;
  try {
    response = await post(connection(dependency.env ?? process.env), '/v1/availability', {}, stop);
    if (response.statusCode !== 200) throw unavailable();
    let body = '';
    for await (const chunk of response) { body += chunk; if (body.length > 256) throw unavailable(); }
    return z.object({ codex:z.boolean(), claude:z.boolean() }).strict().parse(JSON.parse(body));
  } catch { signal?.throwIfAborted(); return {codex:false,claude:false}; }
  finally { response?.destroy(); }
}
