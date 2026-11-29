import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { AshRuntimeError } from './ash-codex';

const exec = promisify(execFile);
export const projectRoots = ['Q:/Projects', 'C:/PFS/projects'];
export interface TaskTree { cwd: string; branch: string; base: string }
export async function git(cwd: string, args: string[], signal?: AbortSignal) {
  return (await exec('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args],
    { cwd, signal, windowsHide: true, maxBuffer: 1024 * 1024, timeout: 60_000 })).stdout;
}
export async function prepareTaskTree(folder: string | undefined, id: string, roots = projectRoots, signal?: AbortSignal): Promise<TaskTree> {
  const refuse = (reason: string) => new AshRuntimeError('invalid_input', reason);
  if (!folder || !path.isAbsolute(folder) || /onedrive/i.test(folder) || !/^[a-f\d-]{36}$/i.test(id))
    throw refuse('Build needs one linked studio project folder and a valid run ID.');
  const root = await realpath(folder).catch(() => '');
  const allowed = await Promise.all(roots.map(r => realpath(r).catch(() => '')));
  if (!root || path.relative(root, folder) || !allowed.some(parent => {
    const rel = parent && path.relative(parent, root);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  })) throw refuse('The project folder is outside the configured studio roots or redirected.');
  const top = (await git(root, ['rev-parse', '--show-toplevel'], signal).catch(() => '')).trim();
  if (!top || path.relative(root, top)) throw refuse('Build needs the root of a Git repository.');
  if ((await git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'], signal)).trim())
    throw refuse('Build needs a clean project tree, including staged and untracked files.');
  const base = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'], signal)).trim();
  const branch = 'ash/task-' + id;
  const cwd = path.join(path.dirname(root), path.basename(root) + '-ash-' + id);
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
