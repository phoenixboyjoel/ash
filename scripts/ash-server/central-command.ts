/** Fixed SSH entrypoint. No incoming filename is ever selected as a Mac path. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { CENTRAL_REQUEST_LIMIT, CENTRAL_RESPONSE_LIMIT } from './central-client.mjs';
import { parseCommand } from '../ash-cli/commands';
import type { AshMemorySnapshot } from '../../src/lib/ash-memory-snapshot';
import { realpathSync } from 'node:fs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(directory, '../..');
const text = (max: number) => z.string().max(max).refine(value => !value.includes('\0'));
const body = text(2000).refine(value => value.length > 0 && value === value.trim());
const note = z.object({ id: z.uuid(), revision: z.number().int().positive(),
  sourceOrigin: text(2048), projectId: z.uuid().nullable(), text: body, hash: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.object({ kind: z.enum(['chat', 'organizer']), id: z.uuid() }).strict().nullable(), isCorrection: z.boolean() }).strict();
// This is a stable Windows identity, never a Mac file lookup. Keep the previous CLI's note IDs after migration.
const identity = text(1024).refine(value => /^[a-z]:\\/.test(value) && path.win32.normalize(value) === value &&
  !/[\r\n]/.test(value) && !value.slice(2).includes(':') && !/onedrive/i.test(value) && value.endsWith('.md') && value === value.toLowerCase());
const requestSchema = z.union([
  z.object({ kind: z.literal('context'), mode: z.enum(['context', 'hook']), input: z.object({
    query: text(6000).optional(), prompt: text(6000).optional(), cwd: text(2048).optional(), agent_type: text(256).optional(),
    hook_event_name: z.string().max(64).optional() }).strict() }).strict(),
  z.object({ kind: z.literal('ash-cli'), args: z.array(text(300)).min(1).max(20) }).strict(),
  z.object({ kind: z.literal('memory-cli'), command: z.enum(['status', 'sync']) }).strict(),
  z.object({ kind: z.literal('memory-cli'), command: z.literal('search'), query: text(200).min(1) }).strict(),
  z.object({ kind: z.literal('memory-cli'), command: z.literal('remember'), sourceIdentity: identity,
    text: body.refine(value => !/^(?:---|\+\+\+)(?:\r?\n|$)|^<!--\s*ash[-_ ]/i.test(value)), project: z.uuid().optional() }).strict(),
  z.object({ kind: z.literal('memory-cli'), command: z.literal('apply'), file: z.string().regex(/^30-Knowledge\/[a-f0-9-]{36}\.md$/), note }).strict(),
]);
type CentralRequest = z.infer<typeof requestSchema>;
interface CentralResponse { code: number; stdout: string; stderr: string; snapshot?: AshMemorySnapshot }

export function validateCentralRequest(input: unknown): CentralRequest {
  const request = requestSchema.parse(input);
  if (request.kind === 'ash-cli') parseCommand(request.args);
  if (request.kind === 'memory-cli' && request.command === 'apply' && request.file !== `30-Knowledge/${request.note.id.toLowerCase()}.md`)
    throw new Error('managed_note_identity_mismatch');
  if (request.kind === 'context' && request.mode === 'hook' && !['SessionStart', 'SubagentStart', 'UserPromptSubmit'].includes(request.input.hook_event_name ?? ''))
    throw new Error('invalid_hook_event');
  return request;
}

export async function executeCentralRequest(input: unknown): Promise<CentralResponse> {
  const request = validateCentralRequest(input);
  const output: CentralResponse = { code: 1, stdout: '', stderr: '' };
  if (request.kind === 'context') {
    const env = { ...process.env, NODE_NO_WARNINGS: '1' };
    for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'NODE_TLS_REJECT_UNAUTHORIZED']) delete (env as NodeJS.ProcessEnv)[key];
    const child = spawnSync(process.execPath, ['--import', 'tsx', path.join(repository, 'scripts', 'ash-memory', 'agent-context.ts'), request.mode],
      { cwd: repository, env, input: JSON.stringify(request.input), encoding: 'utf8', timeout: 12_000, maxBuffer: 128 * 1024 });
    if (child.error || !child.stdout.trim() || ![0, 1].includes(child.status ?? -1)) throw new Error('central_context_unavailable');
    JSON.parse(child.stdout);
    return { code: child.status!, stdout: child.stdout, stderr: '' };
  }
  if (request.kind === 'ash-cli') {
    const { loadCliProfile } = await import('../ash-cli/profile');
    const { configureCliDatabaseWait, closeDatabase } = await import('../../src/lib/store');
    const { executeCli } = await import('../ash-cli/commands');
    try {
      await loadCliProfile(); configureCliDatabaseWait();
      output.code = await executeCli(request.args, value => { output.stdout += JSON.stringify(value) + '\n'; });
      return output;
    } finally { closeDatabase(); }
  }
  const { runAshMemoryCli } = await import('../ash-memory/cli');
  const args: string[] = [request.command];
  const transfer: Parameters<typeof runAshMemoryCli>[2] = { registeredProfile: true };
  if (request.command === 'search') args.push(request.query);
  if (request.command === 'remember') {
    // Required by the original parser, but never opened while transfer is present.
    args.push('--file', 'incoming.md');
    if (request.project) args.push('--project', request.project);
    transfer.remember = { identity: request.sourceIdentity, text: request.text };
  }
  if (request.command === 'apply') { args.push(request.file); transfer.apply = request.note; }
  output.code = await runAshMemoryCli(args, {
    out: value => { output.stdout += value + '\n'; }, err: value => { output.stderr += value + '\n'; },
    snapshot: value => { output.snapshot = value; },
  }, transfer);
  return output;
}

async function main() {
  try {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of process.stdin) {
      const bytes = Buffer.from(chunk); size += bytes.length;
      if (size > CENTRAL_REQUEST_LIMIT) throw new Error('central_input_limit');
      chunks.push(bytes);
    }
    const response = await executeCentralRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const json = JSON.stringify(response);
    if (Buffer.byteLength(json) > CENTRAL_RESPONSE_LIMIT) throw new Error('central_output_limit');
    process.stdout.write(json + '\n');
  } catch {
    // Do not echo private invalid input, profile paths, stack traces or SSH errors.
    process.stdout.write(JSON.stringify({ code: 1, stdout: '', stderr: '{"ok":false,"code":"central_command_unavailable","message":"Central ASH could not confirm the operation. Check ASH before retrying any change."}\n' }) + '\n');
  }
}
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) void main();
