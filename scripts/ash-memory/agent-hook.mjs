import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readCentralConfig, invokeCentral } from '../ash-server/central-client.mjs';

// The same entry point works for Codex, Claude Code and a future local model host.
// No model SDK, API endpoint, API credential or external service is used here.
const directory = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(directory, '../..');
const loader = pathToFileURL(path.join(repository, 'node_modules/tsx/dist/loader.mjs')).href;
const mode = process.argv[2] === 'context' ? 'context' : 'hook';
const environment = { ...process.env, NODE_NO_WARNINGS: '1' };
for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'NODE_TLS_REJECT_UNAUTHORIZED']) delete environment[name];
let event = '';
try {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error('input_limit');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '') || '{}';
  const parsed = JSON.parse(raw);
  event = parsed.hook_event_name ?? '';
  if (mode === 'hook' && event === 'UserPromptSubmit') {
    // Independent local owner-event capture must never block memory or prompts.
    try { const { captureRoutineOwnerEvent } = await import('../ash-routines/owner-events.mjs'); captureRoutineOwnerEvent(parsed); } catch {}
  }
  const central = readCentralConfig();
  if (central) {
    // Retain only fields the established memory builder consumes. Never transmit unrelated hook metadata.
    const input = {};
    for (const [key, limit] of Object.entries({ query: 6000, prompt: 6000, cwd: 2048, agent_type: 256, hook_event_name: 64 })) {
      if (typeof parsed[key] === 'string') input[key] = parsed[key].slice(0, limit);
    }
    const response = invokeCentral(central, { kind: 'context', mode, input });
    if (response.code !== 0 || !response.stdout.trim()) throw new Error('memory_unavailable');
    JSON.parse(response.stdout);
    process.stdout.write(response.stdout);
  } else {
    const child = spawnSync(process.execPath, ['--import', loader, path.join(directory, 'agent-context.ts'), mode], {
      cwd: repository, env: environment, input: raw, encoding: 'utf8',
      windowsHide: true, timeout: 15_000, maxBuffer: 256 * 1024,
    });
    if (child.status !== 0 || !child.stdout.trim()) throw new Error('memory_unavailable');
    JSON.parse(child.stdout);
    process.stdout.write(child.stdout);
  }
} catch {
  // Startup and timeout failures also reach the agent as an explicit limitation.
  const text = '[Shared ASH memory is unavailable. Retry the local shared-memory lookup before relying on earlier decisions. No model or provider call was made.]';
  const supported = ['SessionStart', 'SubagentStart', 'UserPromptSubmit'].includes(event);
  const output = mode === 'hook' && supported
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } }
    : { available: false, code: 'shared_memory_unavailable', modelCalls: 0 };
  process.stdout.write(JSON.stringify(output) + '\n');
  if (mode !== 'hook' || !supported) process.exitCode = 1;
}
