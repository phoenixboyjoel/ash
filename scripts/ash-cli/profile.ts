import {lstat, realpath, stat, readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
function fail(code: string, message: string): never { throw new Error(code + ': ' + message); }
async function safePath(value: string, allowMissing = false): Promise<string> {
  if (!path.isAbsolute(value) || /[\0\r\n]/.test(value) || /onedrive/i.test(value) || /^[\\/]{2}/.test(value) ||
      (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':'))))
    fail('unsafe_path', 'Use an ordinary local folder outside OneDrive, without links or network shares.');
  const absolute = path.resolve(value), pieces: string[] = [];
  let current = absolute;
  while (true) {
    pieces.unshift(current);
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
  let missing = false;
  for (const piece of pieces) {
    if (missing) continue;
    try {
      const info = await lstat(piece);
      if (info.isSymbolicLink()) fail('unsafe_path', 'Linked folders and files are not supported for local memory.');
      const resolved = await realpath(piece);
      if (/onedrive/i.test(resolved) || (process.platform === 'win32' && resolved.toLowerCase() !== path.resolve(piece).toLowerCase()))
        fail('unsafe_path', 'Use an ordinary local folder outside OneDrive, without redirected folders.');
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') missing = true;
      else throw error;
    }
  }
  return absolute;
}

async function loadExistingEnvironment(filename: string) {
  await safePath(filename);
  if (path.extname(filename).toLowerCase() !== '.mjs' || !(await stat(filename)).isFile())
    fail('environment_invalid', 'Choose the existing ASH environment module for this workspace.');
  let imported: { personalEnv?: unknown };
  try { imported = await import(pathToFileURL(filename).href); }
  catch { fail('environment_invalid', 'The existing ASH settings could not be loaded. No new database was created.'); }
  const value = imported!.personalEnv;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.entries(value).some(([key, item]) => typeof item !== 'string' || /[=\0]/.test(key) || item.includes('\0')))
    fail('environment_invalid', 'The existing ASH settings have an unsupported format.');
  const personal = value as Record<string, string>, url = personal.DATABASE_URL;
  if (!url?.startsWith('file:') || /[?#%\0\r\n]/.test(url)) fail('database_invalid', 'This command requires the existing local ASH database.');
  const database = url.slice(5); await safePath(database);
  if (!(await stat(database)).isFile()) fail('database_invalid', 'The existing ASH database could not be found. No replacement was created.');
  const { DatabaseSync } = await import('node:sqlite');
  let probe: InstanceType<typeof DatabaseSync> | undefined;
  try {
    probe = new DatabaseSync(database, { readOnly: true });
    probe.exec('PRAGMA busy_timeout = 5000');
    const tables = new Set((probe.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(row => row.name));
    if (!['owners', 'ash_turns', 'daybook_source_state'].every(name => tables.has(name)) ||
        !probe.prepare("SELECT 1 AS present FROM owners WHERE id='owner'").get()) throw new Error();
  } catch { fail('database_invalid', 'This file is not an existing ASH owner database. No replacement was created.'); }
  finally { probe?.close(); }
  // Keep the trusted profile only in this process. Never start the application or copy its secrets to the vault.
  for (const key of Object.keys(process.env)) if (/^(?:DATABASE_|TURSO_|ASH_|DAYBOOK_)/.test(key)) delete process.env[key];
  Object.assign(process.env, personal);
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'NODE_TLS_REJECT_UNAUTHORIZED']) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'production', ASH_DESKTOP_RUNTIME: '1', APP_URL: 'http://127.0.0.1:3048' });
  const { isDesktopRuntime } = await import('../../src/lib/runtime-mode');
  if (!isDesktopRuntime()) fail('environment_invalid', 'The existing local ASH settings are incomplete or belong to a hosted runtime.');
}


/** Uses the same registered owner profile as ASH; no profile override or recovery writes. */
export async function loadCliProfile(root = path.join(os.homedir(), '.ash-desktop')) {
 const filename = path.join(root, 'desktop-profile.json'); await safePath(filename);
 if ((await stat(filename)).size > 8192) throw new Error('profile_invalid');
 const profile = JSON.parse(await readFile(filename, 'utf8'));
 if (!profile || Object.keys(profile).sort().join('|') !== 'environmentModule|version|workingDirectory' || profile.version !== 1 || typeof profile.environmentModule !== 'string' || typeof profile.workingDirectory !== 'string') throw new Error('profile_invalid');
 await safePath(profile.workingDirectory);
 await loadExistingEnvironment(profile.environmentModule);
 process.env.ASH_WORKSPACE_ROOT = profile.workingDirectory;
}
