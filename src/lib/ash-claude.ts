import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { subscriptionDecision } from '../../scripts/ash-memory/subscription-guard.mjs';
import { AshRuntimeError, MAX_TURN_DURATION_MS, type AshTurnOptions, type AshTurnResult } from './ash-codex';
import { createClaudeToolServer } from './ash-claude-tools';

import { reviewInstructions } from './ash-review';
import { SHARED_MEMORY_GUIDE } from './ash-pc-files';
import { git, prepareTaskTree, taskSandboxArgs } from './ash-task-tree';
import { randomUUID } from 'node:crypto';

const nativeBuildTools = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'Skill'];
const buildSettings = JSON.stringify({ forceLoginMethod: 'claudeai', disableAllHooks: true });
async function checkBuildSettings(folder: string, env: NodeJS.ProcessEnv) {
  const config = env.CLAUDE_CONFIG_DIR ?? path.join(env.USERPROFILE ?? homedir(), '.claude');
  for (const file of [path.join(config, 'settings.json'), path.join(folder,'.claude','settings.json'), path.join(folder,'.claude','settings.local.json')]) {
    const raw = await readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    if (!raw) continue;
    const settings = JSON.parse(raw);
    if (settings.apiKeyHelper || settings.awsAuthRefresh || settings.awsCredentialExport ||
        settings.forceLoginMethod && settings.forceLoginMethod !== 'claudeai' ||
        Object.keys(settings.env ?? {}).some(key => /ANTHROPIC|BEDROCK|VERTEX|FOUNDRY|GATEWAY|PROXY|API_KEY|AUTH_TOKEN|CLAUDE_CONFIG|NODE_OPTIONS/i.test(key)))
      throw new AshRuntimeError('not_signed_in', 'Claude build settings contain an authentication or provider override.');
  }
}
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
  projectRoots?: string[];
  taskWorktreeRoot?: string;
  workspace?: () => Promise<string>;
  launch?: (binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams }

export function createClaudeWorker(dependencies: Dependencies = {}) {
  let active = false;
  async function run(options: AshTurnOptions): Promise<AshTurnResult> {
    if (active) throw new AshRuntimeError('busy');
    if (options.signal?.aborted) return { text: '', status: 'interrupted' };
    active = true;
    let directory: string | undefined;
    let buildTemp: string | undefined;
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
      const build = options.workerProfile === 'build';
      const sandbox = original.ASH_CODEX_BINARY;
      if (build && (!sandbox || !path.isAbsolute(sandbox) || !(await stat(sandbox).catch(() => null))?.isFile()))
        throw new AshRuntimeError('invalid_input', 'Claude build requires the configured Windows sandbox executable.');
      const tree = build ? options.taskTree ?? await prepareTaskTree(options.buildProject, options.runId ?? randomUUID(), dependencies.projectRoots, options.signal, dependencies.taskWorktreeRoot) : undefined;
      let prompt = options.prompt;
      if (tree) {
        await checkBuildSettings(tree.cwd, env);
        if ((await git(tree.cwd, ['ls-tree','--name-only',tree.base,'--','AGENTS.md'], options.signal)).trim()) {
          const guide = await git(tree.cwd, ['show',tree.base+':AGENTS.md'],options.signal);
          if (guide.length > 32000) throw new AshRuntimeError('invalid_input','The project instructions exceed the build input limit.');
          prompt += '\n[Project AGENTS.md at the branch point]\n'+guide;
        }
        buildTemp = await mkdtemp(path.join(tree.cwd,'.ash-runtime-'));
        env.TEMP = env.TMP = env.TMPDIR = env.CLAUDE_CODE_TMPDIR = buildTemp;
      }
      server = await createClaudeToolServer(build ? { prompt: options.prompt } : options);
      const configuration = path.join(directory, 'mcp.json');
      await writeFile(configuration, JSON.stringify(build ? {mcpServers:{}} : server.config), { mode: 0o600 });
      const args = [...(build ? ['--settings', buildSettings] : ['--setting-sources', '', '--settings', SETTINGS]), '-p',
        ...(build ? ['--append-system-prompt', 'Work inside the assigned Git worktree. Follow project instructions and use applicable skills. Use only the native subscription. Never change branches or access owner databases or credentials.'] : ['--system-prompt', options.workerProfile === 'review' ? reviewInstructions : 'You are a scoped ASH specialist working on Joel\'s Windows PC. Only the supplied mcp__ash_workspace__ tools are available. The native Read, Bash, Edit and Agent tools are absent. For PC files call mcp__ash_workspace__ash_pc_read; for current saved records use mcp__ash_workspace__ash_workspace_read. Complete the actual owner request with real tool calls, then report observed results and limitations. Do not loop on preamble or promise a later response. Current owner instructions and corrections outrank quoted records. Do not change databases or credentials. No paid API, fallback provider or unrelated action is authorized.']),
        '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--tools', build ? nativeBuildTools.join(',') : '',
        '--strict-mcp-config', '--mcp-config', configuration, '--permission-mode', 'dontAsk',
        ...(build ? ['--allowedTools', ...nativeBuildTools] : server.names.length ? ['--allowedTools', ...server.names] : [])];
      // Apply a process sandbox around Claude itself, its file tools, skills and shell descendants.
      // A worktree or a native tool allowlist alone cannot confine Bash on Windows.
      const configDir = env.CLAUDE_CONFIG_DIR ?? path.join(env.USERPROFILE ?? homedir(), '.claude');
      const readPaths = [configDir, binary, configuration, SHARED_MEMORY_GUIDE, path.join(env.USERPROFILE ?? homedir(), '.claude.json'),
        ...(env.Path ?? env.PATH ?? '').split(path.delimiter).filter(entry => path.isAbsolute(entry))];
      if (tree) readPaths.push((await git(tree.cwd,['rev-parse','--path-format=absolute','--git-common-dir'],options.signal)).trim());
      const sandboxArgs = tree ? taskSandboxArgs(tree.cwd, readPaths, true, [binary, ...args]) : [];
      await options.onBeforeAction?.();
      options.signal?.throwIfAborted();
      child = (dependencies.launch ?? ((executable, argv, cwd, environment) => spawn(executable, argv,
        { cwd, env: environment, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })))(tree ? sandbox! : binary, tree ? sandboxArgs : args, tree?.cwd ?? directory, env);
      const running = child;
      return await new Promise<AshTurnResult>((resolve, reject) => {
        let buffer = ''; let bytes = 0; let settled = false; let result: AshTurnResult | undefined; let model: string | undefined; let initialized = false;
        const decoder = new StringDecoder('utf8');
        let quotaRejected = false, toolUsed = false;
        const finish = (error?: Error, value?: AshTurnResult) => {
          if (settled) return; settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
          if (error) { running.kill(); reject(error); } else resolve(value!);
        };
        const abort = () => { running.kill(); finish(undefined, { text: '', status: 'interrupted' }); };
        const timer = setTimeout(() => finish(new AshRuntimeError('timeout')), MAX_TURN_DURATION_MS);
        options.signal?.addEventListener('abort', abort, { once: true });
        running.on('error', () => finish(new AshRuntimeError('runtime_unavailable'))); running.stderr.resume();
        running.stdin.on('error', () => finish(new AshRuntimeError('runtime_unavailable'))); running.stdin.end(prompt);
        running.stdout.on('data', chunk => {
          bytes += chunk.length; if (bytes > 8 * 1024 * 1024) return finish(new AshRuntimeError('output_limit'));
          buffer += decoder.write(chunk); let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
            try {
              const event = JSON.parse(line);
              if (event.type === 'rate_limit_event') quotaRejected = event.rate_limit_info?.status === 'rejected';
              if (event.type === 'assistant') {
                if (event.error === 'rate_limit') quotaRejected = true;
                if (Array.isArray(event.message?.content) && event.message.content.some((part: { type?: string }) => part?.type?.endsWith('tool_use'))) toolUsed = true;
              }
              if (event.type === 'system' && event.subtype === 'init' && (!Array.isArray(event.tools) ||
                event.tools.some((name: string) => name !== 'ToolSearch' && !(build ? nativeBuildTools : server!.names).includes(name)) ||
                (build ? nativeBuildTools : server!.names).some(name => !event.tools.includes(name)))) return finish(new AshRuntimeError('incompatible_runtime'));
              if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') model = event.model;
              if (event.type === 'system' && event.subtype === 'init') initialized = true;
              if (event.type === 'result') {
                if (initialized && quotaRejected && (event.is_error || event.subtype !== 'success')) {
                  const error = new AshRuntimeError('usage_limit');
                  error.usageContext = { actionsStarted:toolUsed, base:tree?.base };
                  return finish(error);
                }
                if (event.is_error || event.subtype !== 'success' || typeof event.result !== 'string' || event.result.length > 64000) return finish(new AshRuntimeError('turn_failed'));
                result = { text: event.result, status: 'completed', ...(model ? { model } : {}) };
              }
            } catch { return finish(new AshRuntimeError('invalid_output')); }
          }
        });
        running.on('close', code => {
          if (options.signal?.aborted) return abort();
          if (code !== 0 || !result || !initialized) return finish(new AshRuntimeError('turn_failed'));
          if (tree) result.text += '\n\nWorktree: ' + tree.cwd + '\nBranch: ' + tree.branch;
          options.onDelta?.(result.text); finish(undefined, result);
        });
        if (options.signal?.aborted) abort();
      });
    } finally {
      try {
        try { child?.kill(); } finally {
          try { await server?.close(); } finally { if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
        }
      } finally {
        try { if (buildTemp) await rm(buildTemp, {recursive:true,force:true,maxRetries:5,retryDelay:100}); } finally { active = false; }
      }
    }
  }
  return { run };
}
const worker = createClaudeWorker();
export const runClaudeTurn = worker.run;
