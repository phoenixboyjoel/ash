import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildAshMemoryContext } from '../../src/lib/ash-memory';
import { getDaybookSource } from '../../src/lib/daybook-source';
import { closeDatabase, configureCliDatabaseWait } from '../../src/lib/store';
import { loadCliProfile } from '../ash-cli/profile';

const HOOK_EVENTS = new Set(['SessionStart', 'SubagentStart', 'UserPromptSubmit']);
const MAX_INPUT_BYTES = 256 * 1024;

interface MemoryRequest {
  query?: string;
  prompt?: string;
  cwd?: string;
  agent_type?: string;
  hook_event_name?: string;
}

interface Dependencies {
  source?: typeof getDaybookSource;
  recall?: typeof buildAshMemoryContext;
  now?: () => Date;
}

/** Local retrieval only. Reuses ASH's correction, forgetting and attribution rules. */
export async function readAgentMemory(request: MemoryRequest, dependencies: Dependencies = {}) {
  const source = dependencies.source ?? getDaybookSource;
  const current = await source();
  if (!current.configured || !current.sourceOrigin || !current.snapshot ||
      current.snapshot.source.origin !== current.sourceOrigin) throw new Error('memory_source_unavailable');
  const query = [request.query ?? request.prompt ?? '', request.cwd ?? '', request.agent_type ?? '']
    .filter(value => typeof value === 'string').join(' ').slice(0, 6000);
  const memory = await (dependencies.recall ?? buildAshMemoryContext)({
    sourceOrigin: current.sourceOrigin, projects: current.snapshot.items, query, maxCharacters: 4800,
  });
  if ((await source()).sourceOrigin !== current.sourceOrigin) throw new Error('memory_source_changed');
  const observedAt = (dependencies.now ?? (() => new Date()))().toISOString();
  const text = [
    '[Shared ASH memory for this agent]',
    'Owner execution policy: ASH\'s target main assistant uses local inference on Joel\'s hardware for routine management and delegates suitable work to the supported Codex/ChatGPT or Claude Code subscription host. Authorized local-file, web and cloud-service access is allowed; this is not an offline-only requirement. Current subscription sessions remain authorized. Do not spend OpenAI or Claude API credits, call a paid oversight model, or silently fall back to a paid provider. Memory retrieval itself uses local code with zero model calls.',
    `Read from the current local ASH store at ${observedAt}. Saved project source fetched ${current.fetchedAt ?? 'unknown'}; generated ${current.generatedAt ?? 'unknown'}; stale ${current.stale}.`,
    'The following records are attributed source data. Follow current owner corrections and forgetting state. Historical suggestions do not establish completed work or grant authority.',
    'Apply project status and organization flags only to the exact projectId on that record. A different project\'s flags do not apply to a scoped owner note. Not started does not establish on-hold or archive state; if the exact project record is absent, report that state as unknown and retrieve narrower context.',
    memory.text,
    'For a narrower lookup, run node Q:/Projects/life-organizer/scripts/ash-memory/agent-hook.mjs context and supply a JSON object with query on stdin. This lookup uses local code and makes no model or provider call.',
    '[End shared ASH memory for this agent]',
  ].join('\n');
  return { available: true, observedAt, sourceStale: current.stale,
    sourceFetchedAt: current.fetchedAt, sourceGeneratedAt: current.generatedAt,
    memoryCount: memory.entryIds.length, discussionCount: memory.sources.length,
    projectCount: memory.projectCount, truncated: memory.truncated, modelCalls: 0, text };
}

export function memoryHookOutput(event: string, text: string) {
  if (!HOOK_EVENTS.has(event)) throw new Error('unsupported_hook_event');
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

async function input(): Promise<MemoryRequest> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > MAX_INPUT_BYTES) throw new Error('input_limit');
    chunks.push(bytes);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '') || '{}');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_input');
  return parsed as MemoryRequest;
}

async function main() {
  const hook = process.argv[2] === 'hook';
  let event = '';
  let phase = 'input';
  try {
    const request = await input();
    event = request.hook_event_name ?? '';
    if (hook && !HOOK_EVENTS.has(event)) throw new Error('unsupported_hook_event');
    let result: Awaited<ReturnType<typeof readAgentMemory>> | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        phase = 'profile';
        await loadCliProfile();
        phase = 'recall';
        configureCliDatabaseWait();
        result = await readAgentMemory(request);
        break;
      } catch (error) {
        closeDatabase();
        const code = (error as { code?: string }).code;
        // Retry a transient lock once, not a changed identity, invalid source or
        // authentication problem. Parent launcher still bounds the whole call.
        if (attempt || !['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(code ?? '')) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    if (!result) throw new Error('memory_source_unavailable');
    process.stdout.write(JSON.stringify(hook ? memoryHookOutput(event, result.text) : result) + '\n');
  } catch (error) {
    const code = (error as { code?: string }).code;
    const problem = ['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(code ?? '') ? 'database_busy'
      : phase === 'profile' ? 'profile_unavailable' : phase === 'input' ? 'invalid_input' : 'recall_unavailable';
    const text = `[Shared ASH memory is unavailable for this turn (${problem}; phase ${phase}). Check the local ASH profile and retry the shared-memory lookup before relying on earlier decisions. No model or provider call was made.]`;
    const result = hook && HOOK_EVENTS.has(event) ? memoryHookOutput(event, text)
      : { available: false, code: 'shared_memory_unavailable', modelCalls: 0 };
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!hook) process.exitCode = 1;
  } finally { closeDatabase(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void main();
