import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AshTurnOptions } from './ash-codex';

/** One accepted parent turn owns this capability; child arguments never select owner/source. */
export async function createClaudeToolServer(options: AshTurnOptions) {
  const capability = randomBytes(32).toString('hex');
  let enabled = true;
  const pending = new Set<Promise<unknown>>();
  const calls = new Map<string, { fingerprint: string; result: Promise<unknown> }>();
  const tools = options.tools ?? [];
  const names = new Set(tools.map(tool => tool.name));
  // MCP requires an object root; Claude also rejects root-level union keywords.
  // Keep the original union nested, then restore its arguments at our scope boundary.
  const wrapped = new Set(tools.filter(tool => ['oneOf', 'anyOf', 'allOf'].some(key => Array.isArray(tool.inputSchema[key]))).map(tool => tool.name));
  const json = (response: ServerResponse, status: number, body?: unknown) => {
    if (response.destroyed) return;
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const receive = async (req: IncomingMessage, res: ServerResponse) => {
    if (!enabled || options.signal?.aborted || req.headers.authorization !== `Bearer ${capability}` || req.headers.origin) return json(res, 403, { error: 'Unavailable capability' });
    if (req.method !== 'POST' || req.url !== '/mcp') return json(res, 405, { error: 'Method not supported' });
    let size = 0; const chunks: Buffer[] = [];
    for await (const chunk of req) { size += chunk.length; if (size > 128_000) return json(res, 413, { error: 'Input limit' }); chunks.push(Buffer.from(chunk)); }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!input || input.jsonrpc !== '2.0' || Array.isArray(input)) return json(res, 400, { error: 'Invalid protocol' });
    if (input.method?.startsWith('notifications/')) return json(res, 202);
    const respond = (result: unknown) => json(res, 200, { jsonrpc: '2.0', id: input.id, result });
    const fail = (message: string) => json(res, 200, { jsonrpc: '2.0', id: input.id, error: { code: -32602, message } });
    if (input.method === 'initialize') return respond({ protocolVersion: input.params?.protocolVersion ?? '2025-03-26',
      capabilities: { tools: {} }, serverInfo: { name: 'ash-scoped-workspace', version: '1.0.0' } });
    if (input.method === 'ping') return respond({});
    if (input.method === 'tools/list') return respond({ tools: tools.map(tool => ({ name: tool.name,
      description: tool.description+(wrapped.has(tool.name) ? ' Supply this tool\'s arguments inside its input object.' : ''),
      inputSchema: wrapped.has(tool.name) ? { type: 'object', properties: { input: { ...tool.inputSchema, type: 'object' } }, required: ['input'], additionalProperties: false }
        : { ...tool.inputSchema, type: 'object' } })) });
    if (input.method !== 'tools/call' || !names.has(input.params?.name) || !options.onToolCall ||
      !['string', 'number'].includes(typeof input.id)) return fail('Unsupported tool or request identity');
    const key = `${typeof input.id}:${String(input.id)}`;
    const fingerprint = JSON.stringify(input.params);
    const prior = calls.get(key);
    if (prior && prior.fingerprint !== fingerprint) return fail('Request identity changed');
    const perform = async () => {
      if (!enabled || options.signal?.aborted) return { content: [{ type: 'text', text: 'Parent turn stopped. No new action accepted.' }], isError: true };
      await options.onBeforeAction?.();
      if (!enabled || options.signal?.aborted) return { content: [{ type: 'text', text: 'Parent turn stopped. No new action accepted.' }], isError: true };
      const name = input.params.name;
      let args = input.params.arguments ?? {};
      if (wrapped.has(name)) {
        if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 ||
          !args.input || typeof args.input !== 'object' || Array.isArray(args.input)) return { content: [{ type: 'text', text: 'Invalid scoped tool arguments. No action accepted.' }], isError: true };
        args = args.input;
      }
      const callId = `claude-mcp-${key}`;
      options.onActivity?.({ id: callId, type: 'tool', title: name, status: 'running' });
      const value = await options.onToolCall!(name, args, callId);
      options.onActivity?.({ id: callId, type: 'tool', title: name, status: value.success ? 'completed' : 'failed' });
      return { content: [{ type: 'text', text: value.text }], isError: !value.success };
    };
    let task = prior?.result;
    if (!task) {
      task = perform().catch(() => ({ content: [{ type: 'text', text: 'The accepted action did not confirm an outcome. Check current state before retrying.' }], isError: true }));
      calls.set(key, { fingerprint, result: task }); pending.add(task); void task.finally(() => pending.delete(task!));
    }
    return respond(await task);
  };
  const server = createServer((req, res) => { void receive(req, res).catch(() => json(res, 400, { error: 'Invalid request' })); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Tool server unavailable');
  const abort = () => { enabled = false; server.closeAllConnections(); };
  options.signal?.addEventListener('abort', abort, { once: true });
  return {
    config: { mcpServers: { ash_workspace: { type: 'http', url: `http://127.0.0.1:${address.port}/mcp`, headers: { Authorization: `Bearer ${capability}` } } } },
    names: [...names].map(name => `mcp__ash_workspace__${name}`),
    async close() {
      abort(); options.signal?.removeEventListener('abort', abort);
      await new Promise<void>(resolve => server.close(() => resolve()));
      // An accepted parent write is not undone by disconnecting the child.
      await Promise.allSettled([...pending]);
    },
  };
}
