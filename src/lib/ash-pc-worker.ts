import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { mkdir, lstat, open, stat, realpath, readFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { AshRuntimeError, runAshTurn, type AshTurnOptions, type AshTurnResult } from './ash-codex';
import { runProjectWorker } from './ash-project-review';
import { readPcFile } from './ash-pc-files';
import { probePcRoutine } from './ash-pc-routines';
import { pcAnswer, pcEvent, pcRun, pcRunId, pcToolResult, pcTokenPattern, PC_REQUEST_LIMIT, PC_EVENT_LIMIT,
  PC_STREAM_LIMIT, PC_EVENT_COUNT, PC_RUN_TIMEOUT, PC_HEADER_TIMEOUT, type PcAnswer, type PcEvent, type PcRun } from './ash-pc-bridge';

type Result = { success: boolean; text: string };
type CallbackKind = PcAnswer['kind'];
type CallbackEvent = Extract<PcEvent, { type: CallbackKind }>;
type Pending = { kind: CallbackKind; resolve: (value: PcAnswer) => void; accept: (value: PcAnswer) => boolean };
type Job = { control: AbortController; callbacks: Map<string, Pending> };
type Config = { token: string; receiptDirectory: string; tls: { key: string | Buffer; cert: string | Buffer };
  probe?: (input: unknown, signal: AbortSignal) => Promise<Result>;
  read?: (input: unknown, signal: AbortSignal) => Promise<Result>; delegate?: (provider: 'codex' | 'claude', options: AshTurnOptions) => Promise<AshTurnResult> };
const safeError = (error: unknown) => error instanceof AshRuntimeError ? error : new AshRuntimeError('turn_failed');
const invalidTool = (): Result => ({ success: false, text: 'That scoped workspace tool was not accepted. No action was started.' });
const noAction = () => new AshRuntimeError('interrupted');

// Directory metadata syscalls can remain pending after a read is canceled.
// Signal the backend operation AND detach the abandoned read's result so it
// cannot strand service shutdown or resume a disconnected request later.
async function abortableRead(work: Promise<Result>, signal: AbortSignal): Promise<Result> {
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? noAction());
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener('abort', onAbort); }
}

function json(res: ServerResponse, status: number) {
  if (!res.destroyed && !res.headersSent) { res.writeHead(status, { 'Cache-Control': 'no-store', Connection: 'close' }); res.end(); }
}

async function input(req: IncomingMessage) {
  let bytes = 0; const chunks: Buffer[] = [];
  for await (const item of req) {
    const chunk = Buffer.from(item); bytes += chunk.length;
    if (bytes > PC_REQUEST_LIMIT) { req.destroy(); throw new Error('Input limit'); }
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

// Exclusive creation is the durable dispatch boundary. A crash or incomplete
// final append leaves the original pathname in place, permanently denying replay.
async function beginReceipt(directory: string, run: PcRun): Promise<FileHandle> {
  const file = await open(path.join(directory, `${run.runId.toLowerCase()}.ndjson`), 'wx', 0o600);
  try { await file.writeFile(JSON.stringify({ version: 1, runId: run.runId, kind: run.kind,
    ...(run.kind === 'delegate' ? { provider: run.provider } : {}), state: 'accepted', at: new Date().toISOString() })+'\n');
    await file.sync(); return file;
  } catch (error) { await file.close(); throw error; }
}

async function finishReceipt(file: FileHandle, state: 'completed' | 'interrupted' | 'uncertain', code?: string, outcome?: AshTurnResult) {
  await file.writeFile(JSON.stringify({ state, at: new Date().toISOString(), ...(code ? { code } : {}), ...(outcome ? { outcome } : {}) })+'\n');
  await file.sync();
}

export function createPcWorker(config: Config) {
  if (!pcTokenPattern.test(config.token) || !path.isAbsolute(config.receiptDirectory) || /onedrive/i.test(config.receiptDirectory) ||
    !config.tls?.cert || !config.tls?.key)
    throw new Error('Invalid PC worker configuration');
  const expected = Buffer.from(`Bearer ${config.token}`, 'utf8');
  const jobs = new Map<string, Job>(), running = new Set<Promise<void>>();
  const readLookups = new Set<Promise<Result>>();
  const read = config.read ?? ((input, signal) => readPcFile(input, undefined, signal));
  const delegate = config.delegate ?? ((provider, options) => runProjectWorker(options, async scoped =>
    provider === 'codex' ? runAshTurn(scoped) : (await import('./ash-claude')).runClaudeTurn(scoped)));
  let enabled = false, nativeActive = false, receiptDirectory = '';

  function permitted(req: IncomingMessage) {
    if (!enabled || req.socket.remoteAddress !== '127.0.0.1' || !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(req.headers.host ?? '') ||
      req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined || req.headers['sec-fetch-mode'] !== undefined ||
      typeof req.headers.authorization !== 'string') return false;
    const supplied = Buffer.from(req.headers.authorization, 'utf8');
    // Always perform one fixed-length comparison, including an invalid-length token.
    const candidate = Buffer.alloc(expected.length); supplied.copy(candidate, 0, 0, expected.length);
    return timingSafeEqual(expected, candidate) && supplied.length === expected.length;
  }

  async function execute(run: PcRun, req: IncomingMessage, res: ServerResponse) {
    const id = run.runId.toLowerCase();
    if (jobs.has(id)) return json(res, 409);
    if (jobs.size >= 16 || (run.kind === 'delegate' && nativeActive) || (run.kind === 'read' && readLookups.size >= 16)) return json(res, 429);
    const control = new AbortController(); const job: Job = { control, callbacks: new Map() };
    jobs.set(id, job); if (run.kind === 'delegate') nativeActive = true;
    const stop = () => { if (!res.writableFinished) control.abort(noAction()); };
    res.on('close', stop); req.on('aborted', stop);
    let receipt: FileHandle | undefined, heartbeat: ReturnType<typeof setInterval> | undefined;
    const timer = setTimeout(() => control.abort(new AshRuntimeError('timeout')), run.kind !== 'delegate' ? 30_000 : PC_RUN_TIMEOUT);
    let count = 0, bytes = 0;
    const send = (event: PcEvent) => {
      if (control.signal.aborted || res.destroyed) return false;
      try {
        const line = JSON.stringify(pcEvent.parse(event))+'\n'; const size = Buffer.byteLength(line);
        bytes += size; if (event.type !== 'heartbeat') count++;
        if (size > PC_EVENT_LIMIT || bytes > PC_STREAM_LIMIT || count > PC_EVENT_COUNT || res.writableLength > PC_EVENT_LIMIT) throw new Error();
        res.write(line); return true;
      } catch { control.abort(new AshRuntimeError('output_limit')); res.destroy(); return false; }
    };
    async function callback(event: CallbackEvent, requestSignal?: AbortSignal): Promise<PcAnswer> {
      const signal = AbortSignal.any([control.signal, ...(requestSignal ? [requestSignal] : [])]);
      signal.throwIfAborted();
      if (job.callbacks.size >= 32) { control.abort(new AshRuntimeError('output_limit')); throw noAction(); }
      const callbackId = event.callbackId;
      return await new Promise<PcAnswer>((resolve, reject) => {
        const finish = (answer?: PcAnswer) => {
          if (!job.callbacks.delete(callbackId)) return;
          clearTimeout(deadline); signal.removeEventListener('abort', aborted);
          if (answer) resolve(answer); else reject(noAction());
        };
        const aborted = () => finish();
        const deadline = setTimeout(() => { control.abort(new AshRuntimeError('timeout')); finish(); },
          event.type === 'beforeAction' ? 30_000 : event.type === 'tool' ? 30 * 60_000 : PC_RUN_TIMEOUT);
        job.callbacks.set(callbackId, { kind: event.type, resolve: finish,
          accept: answer => event.type !== 'question' || answer.kind === 'question' &&
            Object.keys(answer.value.answers).every(key => event.question.questions.some(q => q.id === key)) });
        signal.addEventListener('abort', aborted, { once: true });
        if (!send(event) || signal.aborted) finish();
      });
    }
    try {
      try { receipt = await beginReceipt(receiptDirectory, run); }
      catch (error) { return json(res, (error as NodeJS.ErrnoException).code === 'EEXIST' ? 409 : 503); }
      if (res.destroyed || control.signal.aborted) { await finishReceipt(receipt, 'uncertain', 'disconnected'); return; }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
      res.flushHeaders();
      heartbeat = setInterval(() => send({ type: 'heartbeat' }), 15_000);
      let result: Result | AshTurnResult;
      if (run.kind !== 'delegate') {
        control.signal.throwIfAborted();
        if (readLookups.size >= 16) throw new AshRuntimeError('busy');
        const lookup = run.kind === 'routine-probe' ? (config.probe ?? probePcRoutine)(run.input, control.signal) : read(run.input, control.signal); readLookups.add(lookup);
        void lookup.then(() => readLookups.delete(lookup), () => readLookups.delete(lookup));
        result = pcToolResult.parse(await abortableRead(lookup, control.signal));
      }
      else {
        const names = new Set(run.options.tools?.map(tool => tool.name) ?? []);
        const tools = new Map<string, { fingerprint: string; result: Promise<Result> }>();
        const before = async () => {
          const answer = await callback({ type: 'beforeAction', callbackId: randomUUID() });
          if (answer.kind !== 'beforeAction' || !answer.value.success) throw new AshRuntimeError('interrupted');
          control.signal.throwIfAborted();
        };
        // Revalidate the parent immediately before any native worker starts.
        await before(); control.signal.throwIfAborted();
        result = await delegate(run.provider, { ...run.options, runId: id, signal: control.signal,
          onBeforeAction: before,
          onActivity: activity => { send({ type: 'activity', activity }); },
          onDelta: text => { send({ type: 'delta', text }); },
          onToolCall: async (name, args, callId) => {
            if (control.signal.aborted || !names.has(name) || !callId || callId.length > 500) return invalidTool();
            const fingerprint = JSON.stringify({ name, args });
            if (Buffer.byteLength(fingerprint) > PC_REQUEST_LIMIT) return invalidTool();
            const old = tools.get(callId);
            if (old) return old.fingerprint === fingerprint ? old.result : invalidTool();
            if (tools.size >= PC_EVENT_COUNT) return invalidTool();
            const result = (async () => {
              const answer = await callback({ type: 'tool', callbackId: randomUUID(), name, args: args ?? null, callId });
              return answer.kind === 'tool' ? answer.value : invalidTool();
            })();
            tools.set(callId, { fingerprint, result }); return result;
          },
          onQuestion: async (question, signal) => {
            const answer = await callback({ type: 'question', callbackId: randomUUID(), question }, signal);
            return answer.kind === 'question' ? answer.value : { answers: {} };
          },
        });
      }
      if (job.callbacks.size) { await finishReceipt(receipt, 'uncertain', 'active_callbacks'); return; }
      // Keep a locally verified delegate result even when the stream drops during
      // finalization. Never save read-file contents, prompts, callback arguments or
      // question answers in the receipt. The transport token is not in the native
      // process environment; still redact it defensively if echoed in a result.
      const event = pcEvent.parse({ type: 'result', result });
      const outcome = 'status' in result ? { status:result.status, ...(result.model ? { model:result.model } : {}), ...(result.effort ? { effort:result.effort } : {}), text: result.text.replace(new RegExp(config.token, 'gi'), '[redacted]') } : undefined;
      await finishReceipt(receipt, outcome?.status === 'interrupted' ? 'interrupted' : 'completed', undefined, outcome);
      send(event);
    } catch (error) {
      const failure = job.callbacks.size ? new AshRuntimeError('turn_failed') : safeError(error);
      if (receipt) await finishReceipt(receipt, failure.code === 'usage_limit' ? 'interrupted' : 'uncertain', failure.code).catch(() => {});
      if (!res.headersSent) json(res, 503);
      else send({ type: 'error', code: failure.code, ...(failure.code === 'usage_limit' ? {usageContext:failure.usageContext} : {}),
        ...(failure.code === 'invalid_input' ? { reason: failure.message.slice(0,300) } : {}) });
    } finally {
      clearTimeout(timer); if (heartbeat) clearInterval(heartbeat);
      control.abort(noAction()); jobs.delete(id);
      if (run.kind === 'delegate') nativeActive = false;
      await receipt?.close().catch(() => {});
      if (!res.destroyed) res.end();
    }
  }

  async function receive(req: IncomingMessage, res: ServerResponse) {
    if (!permitted(req)) return json(res, req.method === 'GET' && req.url === '/health' ? 401 : 403);
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(JSON.stringify({ ready: true, host: 'Windows PC' })); return;
    }
    if (req.method !== 'POST' || !['/v1/run', '/v1/answer', '/v1/receipt', '/v1/availability'].includes(req.url ?? '')) return json(res, 404);
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] ||
      !/^\d+$/.test(req.headers['content-length'] ?? '')) return json(res, 400);
    const length = Number(req.headers['content-length']);
    if (length <= 0 || length > PC_REQUEST_LIMIT) return json(res, 413);
    const body = await input(req);
    if (req.url === '/v1/availability') {
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) return json(res,400);
      const installed = async (binary?: string) => !!binary && path.isAbsolute(binary) && !!(await stat(binary).catch(() => null))?.isFile();
      const codex = !nativeActive && process.env.ASH_CODEX_ENABLED === '1' && await installed(process.env.ASH_CODEX_BINARY);
      const claude = !nativeActive && await installed(process.env.ASH_CLAUDE_BINARY ??
        path.join(process.env.APPDATA ?? '', 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe'));
      res.writeHead(200, { 'Content-Type':'application/json','Cache-Control':'no-store',Connection:'close' });
      res.end(JSON.stringify({codex,claude})); return;
    }
    if (req.url === '/v1/receipt') {
      const parsed = pcRunId.safeParse((body as {runId?: unknown})?.runId); if (!parsed.success || Object.keys(body as object).length !== 1) return json(res, 400);
      const filename = path.join(receiptDirectory, parsed.data.toLowerCase() + '.ndjson');
      let value: {state: string; kind?: string; outcome?: unknown; code?: string} = {state: 'not_found'};
      try {
        const info = await lstat(filename); if (!info.isFile() || info.isSymbolicLink() || info.size > PC_EVENT_LIMIT) return json(res, 503);
        const raw = await readFile(filename, 'utf8'); if (Buffer.byteLength(raw) > PC_EVENT_LIMIT) return json(res, 503);
        const rows = raw.trim().split('\n').map(line => JSON.parse(line)), first = rows[0], last = rows.at(-1);
        if (first?.runId !== parsed.data.toLowerCase() || !['read','routine-probe','delegate'].includes(first?.kind)) return json(res, 503);
        value = {state: ['accepted','completed','uncertain','interrupted'].includes(last?.state) ? last.state : 'uncertain', kind: first.kind,
          ...(first.kind === 'delegate' && last?.outcome ? {outcome: last.outcome} : {}), ...(last?.code ? {code:last.code} : {})};
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return json(res, 503); }
      res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store',Connection:'close'}); res.end(JSON.stringify(value)); return;
    }
    if (req.url === '/v1/run') {
      const parsed = pcRun.safeParse(body); if (!parsed.success) return json(res, 400);
      const task = execute(parsed.data, req, res); running.add(task);
      try { await task; } finally { running.delete(task); }
      return;
    }
    const parsed = pcAnswer.safeParse(body); if (!parsed.success) return json(res, 400);
    const answer = parsed.data, job = jobs.get(answer.runId.toLowerCase()), pending = job?.callbacks.get(answer.callbackId);
    if (!job || job.control.signal.aborted || !pending || pending.kind !== answer.kind || !pending.accept(answer)) return json(res, 409);
    // Resolve consumes the callback exactly once and removes it from the active map.
    json(res, 204); pending.resolve(answer);
  }
  const server = createServer({ ...config.tls, minVersion: 'TLSv1.2', handshakeTimeout: PC_HEADER_TIMEOUT,
    requestTimeout: PC_HEADER_TIMEOUT, headersTimeout: PC_HEADER_TIMEOUT, maxHeaderSize: 8_192 },
    (req, res) => { void receive(req, res).catch(() => { json(res, 400); if (res.headersSent && !res.writableEnded) res.destroy(); }); });
  const sockets = new Set<Duplex>();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.maxConnections = 32;
  server.setTimeout(0); // Long-lived runs send bounded heartbeats and have their own total timeout.
  return {
    async listen(port = 3049): Promise<number> {
      if (enabled) throw new Error('PC worker is already listening');
      await mkdir(config.receiptDirectory, { recursive: true, mode: 0o700 });
      receiptDirectory = await realpath(config.receiptDirectory);
      const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
      const receiptInfo = await lstat(config.receiptDirectory);
      if (!receiptInfo.isDirectory() || normalize(path.resolve(config.receiptDirectory)) !== normalize(receiptDirectory) ||
        (process.platform !== 'win32' && (receiptInfo.mode & 0o077) !== 0))
        throw new Error('Receipt directory must be local, private and unlinked');
      await new Promise<void>((resolve, reject) => {
        const error = (reason: Error) => reject(reason); server.once('error', error);
        server.listen(port, '127.0.0.1', () => { server.removeListener('error', error); resolve(); });
      });
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('PC worker unavailable');
      enabled = true; return address.port;
    },
    async close() {
      enabled = false;
      for (const job of jobs.values()) job.control.abort(noAction());
      if (server.listening) {
        const closed = new Promise<void>(resolve => server.close(() => resolve()));
        server.closeAllConnections(); for (const socket of sockets) socket.destroy(); await closed;
      }
      await Promise.allSettled([...running]);
    },
  };
}
