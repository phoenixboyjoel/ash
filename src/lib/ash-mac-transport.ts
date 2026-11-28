import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { getAshMemoryConnection } from './ash-memory-sync';
import { AshRuntimeError } from './ash-codex';
import { homedir } from 'node:os';
import path from 'node:path';

export const ASH_LOCAL_MODEL = 'qwen3.5:9b';
const RELAY = '/usr/bin/python3 /Users/joelzachary/.ash/local-assistant/relay.py';
const LIMIT = 2 * 1024 * 1024;
export interface LocalMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string;
  tool_name?: string; tool_call_id?: string; tool_calls?: Array<{ id?: string; function: { name: string; arguments: unknown } }> }
export interface LocalResponse { version: 1; local: true; model: typeof ASH_LOCAL_MODEL; available?: boolean;
  capabilities?: string[]; done?: boolean; message?: LocalMessage; metrics?: Record<string, number> }
interface Dependencies { env?: () => NodeJS.ProcessEnv;
  launch?: (binary: string, args: string[]) => ChildProcessWithoutNullStreams }
export type MacModelTransport = (operation: 'status' | 'chat', body: Record<string, unknown>, signal?: AbortSignal) => Promise<LocalResponse>;

export function modelTransportLaunch(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  if (env.ASH_MODEL_TRANSPORT !== undefined && env.ASH_MODEL_TRANSPORT !== 'local') throw new AshRuntimeError('runtime_unavailable');
  if (env.ASH_MODEL_TRANSPORT === 'local') {
    if (platform !== 'darwin') throw new AshRuntimeError('runtime_unavailable');
    return { binary: '/usr/bin/python3', args: [path.join(homedir(), '.ash/local-assistant/relay.py')] };
  }
  const connection = getAshMemoryConnection(env);
  return { binary: connection.binary, args: ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
    'macmini-ai', RELAY] };
}

export function createMacModelTransport(dependencies: Dependencies = {}): MacModelTransport {
  return async (operation, body, signal) => {
    if (signal?.aborted) throw new AshRuntimeError('interrupted');
    const launch = modelTransportLaunch((dependencies.env ?? (() => process.env))());
    const input = JSON.stringify({ ...body, version: 1, operation });
    if (Buffer.byteLength(input) > LIMIT) throw new AshRuntimeError('output_limit');
    return new Promise((resolve, reject) => {
      const child = (dependencies.launch ?? ((binary, args) => spawn(binary, args, {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      })))(launch.binary, launch.args);
      let settled = false; let bytes = 0; const chunks: Buffer[] = [];
      const finish = (error?: Error, value?: LocalResponse) => {
        if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (error) { child.kill(); reject(error); } else resolve(value!);
      };
      const unavailable = () => new AshRuntimeError('runtime_unavailable', 'ASH could not reach its local model on the Mac mini. No subscription or API fallback was started.');
      const abort = () => finish(new AshRuntimeError('interrupted'));
      const timer = setTimeout(() => finish(new AshRuntimeError('timeout')), operation === 'status' ? 20_000 : 250_000);
      signal?.addEventListener('abort', abort, { once: true });
      child.on('error', () => finish(unavailable())); child.stdin.on('error', () => finish(unavailable()));
      child.stderr.resume();
      child.stdout.on('data', chunk => {
        const data = Buffer.from(chunk); bytes += data.length;
        if (bytes > LIMIT) return finish(new AshRuntimeError('output_limit'));
        chunks.push(data);
      });
      child.on('close', code => {
        if (code !== 0) return finish(unavailable());
        try {
          const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
          if (value.version !== 1 || value.local !== true || value.model !== ASH_LOCAL_MODEL || value.error ||
            (operation === 'status' ? value.available !== true || !value.capabilities?.includes('tools') : value.done !== true || value.message?.role !== 'assistant')) throw new Error();
          finish(undefined, value);
        } catch { finish(unavailable()); }
      });
      if (signal?.aborted) return abort();
      child.stdin.end(input);
    });
  };
}
