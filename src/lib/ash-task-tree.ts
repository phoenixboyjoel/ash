import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { AshRuntimeError } from './ash-codex';

const exec = promisify(execFile);
export const projectRoots = ['Q:/Projects', 'C:/PFS/projects'];
export const taskWorktreeRoot = 'C:/PFS/scratch/ash-worktrees';
export interface TaskTree { cwd: string; branch: string; base: string }
export async function git(cwd: string, args: string[], signal?: AbortSignal) {
  return (await exec('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args],
    { cwd, signal, windowsHide: true, maxBuffer: 1024 * 1024, timeout: 60_000 })).stdout;
}
export async function canonicalProject(folder: string | undefined, id: string, roots: string[]) {
  const refuse = (reason: string) => new AshRuntimeError('invalid_input', reason);
  if (!folder || !path.isAbsolute(folder) || /onedrive/i.test(folder) || !/^[a-f\d-]{36}$/i.test(id))
    throw refuse('Build needs one linked studio project folder and a valid run ID.');
  const root = await realpath(folder).catch(() => '');
  const allowed = await Promise.all(roots.map(r => realpath(r).catch(() => '')));
  if (!root || path.relative(root, folder) || !allowed.some(parent => {
    const rel = parent && path.relative(parent, root);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  })) throw refuse('The project folder is outside the configured studio roots or redirected.');
  return root;
}

async function ensureCanonicalDirectory(dir: string): Promise<void> {
  const resolved = await realpath(dir).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    await ensureCanonicalDirectory(path.dirname(dir));
    await mkdir(dir).catch(error => { if (error.code !== 'EEXIST') throw error; });
    return realpath(dir);
  });
  if (path.relative(dir, resolved)) throw new AshRuntimeError('invalid_input', 'The task worktree directory is redirected.');
}

export function taskDirectory(project: string, id: string, scratch: string) {
  if (!path.isAbsolute(scratch)) throw new AshRuntimeError('invalid_input','The configured task worktree root must be absolute.');
  return path.join(scratch, path.basename(project), id);
}

export async function prepareTaskTree(folder: string | undefined, id: string, roots = projectRoots, signal?: AbortSignal, scratch = taskWorktreeRoot): Promise<TaskTree> {
  const refuse = (reason: string) => new AshRuntimeError('invalid_input', reason);
  const root = await canonicalProject(folder, id, roots);
  const top = (await git(root, ['rev-parse', '--show-toplevel'], signal).catch(() => '')).trim();
  if (!top || path.relative(root, top)) throw refuse('Build needs the root of a Git repository.');
  if ((await git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'], signal)).trim())
    throw refuse('Build needs a clean project tree, including staged and untracked files.');
  const base = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'], signal)).trim();
  const branch = 'ash/task-' + id;
  const cwd = taskDirectory(root, id, scratch);
  await ensureCanonicalDirectory(path.dirname(cwd));
  await mkdir(cwd);
  await git(root, ['worktree', 'add', '-b', branch, '--', cwd, base], signal);
  return { cwd, base, branch };
}

export function taskSandboxArgs(cwd: string, readPaths: string[], network: boolean, command: string[]) {
  const profile = 'ash-' + randomUUID();
  const permissions = new Map(readPaths.filter(file => path.isAbsolute(file) && path.parse(file).root !== file).map(file => [file, 'read']));
  permissions.set(':minimal', 'read');
  permissions.set(cwd, 'write');
  permissions.set(path.join(cwd, '.git'), 'read');
  const filesystem = [...permissions].map(([file, access]) => JSON.stringify(file) + '=' + JSON.stringify(access)).join(',');
  return ['sandbox', '--include-managed-config', '-C', cwd, '-P', profile,
    '-c', 'permissions.' + profile + '.filesystem={' + filesystem + '}',
    '-c', 'permissions.' + profile + '.network.enabled=' + network,
    ...(network ? ['-c', 'permissions.' + profile + '.network.domains={"api.anthropic.com"="allow","claude.ai"="allow","platform.claude.com"="allow","claude.com"="allow"}'] : []),
    '--', ...command];
}
