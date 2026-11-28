import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { subscriptionDecision } from '../../scripts/ash-memory/subscription-guard.mjs';
import { AshRuntimeError, MAX_TURN_DURATION_MS, type AshTurnOptions, type AshTurnResult } from './ash-codex';
import { createClaudeToolServer } from './ash-claude-tools';

const SETTINGS = JSON.stringify({ forceLoginMethod: 'claudeai', disableAllHooks: true, hooks: {}, enabledPlugins: {} });
export function claudeWorkerEnvironment(input: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = { NODE_ENV: input.NODE_ENV ?? 'production', USERPROFILE: homedir(), HOME: homedir(),
    APPDATA: path.join(homedir(), 'AppData', 'Roaming'), LOCALAPPDATA: path.join(homedir(), 'AppData', 'Local'),
    TEMP: tmpdir(), TMP: tmpdir(), SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows',
    ENABLE_TOOL_SEARCH: 'false', MCP_CONNECTION_NONBLOCKING: '0' };
  for (const key of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'COMSPEC', 'CLAUDE_CONFIG_DIR']) {
    if (input[key]) env[key] = input[key];
  }
  return env;
}
interface Dependencies { env?: () => NodeJS.ProcessEnv;
  authenticate?: (binary: string, env: NodeJS.ProcessEnv) => unknown;
  workspace?: () => Promise<string>;
  launch?: (binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams }

export function createClaudeWorker(dependencies: Dependencies = {}) {
  let active = false;
  async function run(options: AshTurnOptions): Promise<AshTurnResult> {
    if (active) throw new AshRuntimeError('busy');
    if (options.signal?.aborted) return { text: '', status: 'interrupted' };
    active = true;
    let directory: string | undefined;
    let server: Awaited<ReturnType<typeof createClaudeToolServer>> | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    try {
    const original = (dependencies.env ?? (() => process.env))();
    const env = claudeWorkerEnvironment(original);
    const binary = original.ASH_CLAUDE_BINARY ?? path.join(original.APPDATA ?? '', 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe');
    if (!path.isAbsolute(binary) || !(await stat(binary).catch(() => null))?.isFile()) throw new AshRuntimeError('runtime_unavailable', 'Claude Code is not installed at its configured PC path.');
    const auth = dependencies.authenticate ? dependencies.authenticate(binary, env) : (() => {
      const child = spawnSync(binary, ['--setting-sources', '', '--settings', SETTINGS, 'auth', 'status', '--json'],
        { env, windowsHide: true, encoding: 'utf8', timeout: 10_000, maxBuffer: 32768 });
      try { return child.status === 0 ? JSON.parse(child.stdout) : null; } catch { return null; }
    })();
    if (subscriptionDecision(original, auth) !== 'allowed') throw new AshRuntimeError('not_signed_in', 'Claude subscription authentication could not be verified. No API or other-provider fallback was started.');
      directory = await (dependencies.workspace ?? (() => mkdtemp(path.join(tmpdir(), 'ash-claude-'))))();
      server = await createClaudeToolServer(options);
      const configuration = path.join(directory, 'mcp.json');
      await writeFile(configuration, JSON.stringify(server.config), { mode: 0o600 });
      const args = ['--setting-sources', '', '--settings', SETTINGS, '-p',
        '--system-prompt', 'You are a scoped ASH specialist working on Joel\'s Windows PC. Only the supplied mcp__ash_workspace__ tools are available. The native Read, Bash, Edit and Agent tools are absent. For PC files call mcp__ash_workspace__ash_pc_read; for current saved records use mcp__ash_workspace__ash_workspace_read. Complete the actual owner request with real tool calls, then report observed results and limitations. Do not loop on preamble or promise a later response. Current owner instructions and corrections outrank quoted records. Do not change databases or credentials. No paid API, fallback provider or unrelated action is authorized.',
        '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--tools', '',
        '--strict-mcp-config', '--mcp-config', configuration, '--permission-mode', 'dontAsk',
        ...(server.names.length ? ['--allowedTools', ...server.names] : [])];
      child = (dependencies.launch ?? ((executable, argv, cwd, environment) => spawn(executable, argv,
        { cwd, env: environment, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })))(binary, args, directory, env);
      const running = child;
      return await new Promise<AshTurnResult>((resolve, reject) => {
        let buffer = ''; let bytes = 0; let settled = false; let result: AshTurnResult | undefined;
        const decoder = new StringDecoder('utf8');
        const finish = (error?: Error, value?: AshTurnResult) => {
          if (settled) return; settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
          if (error) { running.kill(); reject(error); } else resolve(value!);
        };
        const abort = () => { running.kill(); finish(undefined, { text: '', status: 'interrupted' }); };
        const timer = setTimeout(() => finish(new AshRuntimeError('timeout')), MAX_TURN_DURATION_MS);
        options.signal?.addEventListener('abort', abort, { once: true });
        running.on('error', () => finish(new AshRuntimeError('runtime_unavailable'))); running.stderr.resume();
        running.stdin.on('error', () => finish(new AshRuntimeError('runtime_unavailable'))); running.stdin.end(options.prompt);
        running.stdout.on('data', chunk => {
          bytes += chunk.length; if (bytes > 8 * 1024 * 1024) return finish(new AshRuntimeError('output_limit'));
          buffer += decoder.write(chunk); let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
            try {
              const event = JSON.parse(line);
              if (event.type === 'system' && event.subtype === 'init' && (!Array.isArray(event.tools) ||
                event.tools.some((name: string) => name !== 'ToolSearch' && !server!.names.includes(name)) ||
                server!.names.some(name => !event.tools.includes(name)))) return finish(new AshRuntimeError('incompatible_runtime'));
              if (event.type === 'result') {
                if (event.is_error || event.subtype !== 'success' || typeof event.result !== 'string' || event.result.length > 64000) return finish(new AshRuntimeError('turn_failed'));
                result = { text: event.result, status: 'completed' };
              }
            } catch { return finish(new AshRuntimeError('invalid_output')); }
          }
        });
        running.on('close', code => {
          if (options.signal?.aborted) return abort();
          if (code !== 0 || !result) return finish(new AshRuntimeError('turn_failed'));
          options.onDelta?.(result.text); finish(undefined, result);
        });
        if (options.signal?.aborted) abort();
      });
    } finally {
      try {
        try { child?.kill(); } finally {
          try { await server?.close(); } finally { if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
        }
      } finally { active = false; }
    }
  }
  return { run };
}
const worker = createClaudeWorker();
export const runClaudeTurn = worker.run;
