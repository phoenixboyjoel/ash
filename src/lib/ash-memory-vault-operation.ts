/** Serialize an authoritative snapshot fetch/update through publication; the publisher's file lock alone is too late. */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export class AshMemoryVaultOperationError extends Error {
  constructor(readonly code: 'central_operation_busy' | 'unsafe_path', message: string) { super(message); }
}
const busy = (): never => { throw new AshMemoryVaultOperationError('central_operation_busy', 'Another memory operation owns this vault, or its lock owner cannot be confirmed. Check the running operation before retrying.'); };
const unsafe = (): never => { throw new AshMemoryVaultOperationError('unsafe_path', 'Choose an ordinary local memory vault folder outside OneDrive without links.'); };
const comparable = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);

async function safeVault(vault: string) {
  if (!vault || !path.isAbsolute(vault) || /^[\\/]{2}/.test(vault) || /[\0\r\n]|onedrive/i.test(vault) || vault.split(/[\\/]+/).includes('..') ||
      (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(vault) || vault.slice(2).includes(':')))) return unsafe();
  const absolute = path.resolve(vault), base = path.parse(absolute).root;
  if (absolute === base) return unsafe();
  let cursor = base;
  for (const piece of absolute.slice(base.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, piece);
    let info;
    try { info = await lstat(cursor); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try { await mkdir(cursor); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      info = await lstat(cursor);
    }
    if (info.isSymbolicLink() || !info.isDirectory() || comparable(await realpath(cursor)) !== comparable(cursor)) return unsafe();
  }
  return absolute;
}

/** The same local vault lock is used by the Mac process and manual CLI; PC mirrors use their own local copy. */
export async function acquireAshMemoryVaultOperation(vault: string): Promise<() => Promise<void>> {
  const absolute = await safeVault(vault);
  const filename = path.join(absolute, '.ash-central-operation.lock');
  const recovery = path.join(absolute, '.ash-central-operation-recovery.lock');
  type Owner = { version: 1; pid: number; token: string; startedAt: string };
  async function owner(target: string): Promise<Owner> {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1 || info.size > 2048) return busy();
    const bytes = await readFile(target);
    if (bytes.length > 2048) return busy();
    let value: Owner;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { return busy(); }
    if (value?.version !== 1 || !Number.isInteger(value.pid) || value.pid < 1 || value.pid > 0x7fffffff ||
      typeof value.token !== 'string' || !UUID.test(value.token) || typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) return busy();
    return value;
  }
  const dead = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  };
  async function claim(target: string): Promise<() => Promise<void>> {
    const handle = await open(target, 'wx', 0o600);
    const value = { version: 1, pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString() };
    try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
    catch (error) { await handle.close().catch(() => {}); await unlink(target).catch(() => {}); throw error; }
    return async () => {
      await handle.close();
      if ((await owner(target)).token === value.token) await unlink(target);
    };
  }
  try { await lstat(recovery); return busy(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try { return await claim(filename); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  // A missing or unreadable owner record is not evidence of a dead process.
  let previous: Owner;
  try { previous = await owner(filename); } catch { return busy(); }
  if (!dead(previous.pid)) return busy();
  // Serialize recovery itself; two contenders must never unlink each other's newly created owner lock.
  let releaseRecovery: () => Promise<void>;
  try { releaseRecovery = await claim(recovery); } catch { return busy(); }
  try {
    let current: Owner;
    try { current = await owner(filename); } catch { return busy(); }
    if (current.token !== previous.token || current.pid !== previous.pid || !dead(current.pid)) return busy();
    await unlink(filename);
    try { return await claim(filename); } catch { return busy(); }
  } finally { await releaseRecovery().catch(() => {}); }
}
