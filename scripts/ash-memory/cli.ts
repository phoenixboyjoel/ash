import { createHash } from 'node:crypto';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AshMemorySnapshot } from '../../src/lib/ash-memory-snapshot';
import type { AshMemoryVaultNote } from '../../src/lib/ash-memory-vault';
import { invokeCentral, readCentralConfig } from '../ash-server/central-client.mjs';
import { acquireAshMemoryVaultOperation, AshMemoryVaultOperationError } from '../../src/lib/ash-memory-vault-operation';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HELP = `ASH local Markdown memory

node --import tsx scripts/ash-memory/cli.ts [--vault DIRECTORY] [--environment MODULE] COMMAND

  status                           Check the saved local connection and memory counts
  sync                             Export current eligible memory to Markdown
  search QUERY                     Search the saved Markdown copy (may be older than ASH)
  remember --file NOTE.md [--project UUID]
                                   Save a plain Markdown note, then update the vault
  apply 30-Knowledge/NOTE.md        Apply an explicitly edited managed owner memory

Default vault: ~/ASH/Memory. Default environment: this workspace's existing personal profile.
Remember reads at most 2,000 characters. Repeat the same file and body safely; use apply to edit
an existing memory. No refresh, model call, background worker or project/task change is started.
Generated project/history files are references. Only managed owner memories can be applied.
`;

class CliError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function fail(code: string, message: string): never { throw new CliError(code, message); }
interface Options { command: string; vault: string; environment: string; file?: string; project?: string; query?: string }
interface Output { out?: (value: string) => void; err?: (value: string) => void; snapshot?: (value: AshMemorySnapshot) => void }
/** Internal, server-validated transfer; never parsed from raw CLI flags. */
export type RemoteMemoryTransfer = { registeredProfile: true; remember?: { identity: string; text: string }; apply?: AshMemoryVaultNote };

function parse(argv: string[]): Options {
  const flags: Record<string, string> = {}, positional: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--help' || value === '-h') return { command: 'help', vault: '', environment: '' };
    if (value.startsWith('--')) {
      if (!['--vault', '--environment', '--file', '--project'].includes(value) || flags[value] !== undefined ||
          !argv[index + 1] || argv[index + 1].startsWith('--')) fail('arguments', 'Use help to see the supported commands and options.');
      flags[value] = argv[++index];
    } else positional.push(value);
  }
  const command = positional.shift() || 'help';
  if (!['help', 'status', 'sync', 'search', 'remember', 'apply'].includes(command)) fail('arguments', 'Unknown command. Run help for usage.');
  if (command === 'search' ? !positional.length : command === 'apply' ? positional.length !== 1 : positional.length !== 0)
    fail('arguments', 'This command has missing or unexpected arguments. Run help for usage.');
  if (command === 'remember' ? !flags['--file'] : flags['--file'] !== undefined || flags['--project'] !== undefined)
    fail('arguments', 'Use --file and optional --project only with remember.');
  if (flags['--project'] && !UUID.test(flags['--project'])) fail('arguments', 'The project must be an existing saved project ID.');
  return { command, vault: path.resolve(flags['--vault'] || path.join(os.homedir(), 'ASH', 'Memory')),
    environment: path.resolve(flags['--environment'] || path.join(repository, 'data', 'ash-personal', 'environment.mjs')),
    file: command === 'apply' ? positional[0] : flags['--file'] ? path.resolve(flags['--file']) : undefined,
    project: flags['--project'], query: command === 'search' ? positional.join(' ') : undefined };
}

/** Check every existing ancestor: neither links nor a resolved OneDrive location may escape the chosen disk path. */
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

async function readPlainNote(filename: string) {
  await safePath(filename);
  if (path.extname(filename).toLowerCase() !== '.md') fail('note_format', 'Choose a plain Markdown .md file.');
  const handle = await open(filename, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 8003) fail('note_size', 'A remembered note must contain 1–2,000 characters.');
    const bytes = Buffer.alloc(8004), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 8003) fail('note_size', 'A remembered note must contain 1–2,000 characters.');
    let text = '';
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)).trim(); }
    catch { fail('note_format', 'The note must be valid UTF-8 Markdown.'); }
    if (!text || text.length > 2000 || text.includes('\0')) fail('note_size', 'A remembered note must contain 1–2,000 characters.');
    if (/^(?:---|\+\+\+)(?:\r?\n|$)/.test(text) || /^<!--\s*ash[-_ ]/i.test(text))
      fail('note_format', 'Remember accepts a plain note without metadata. Use apply for managed vault notes.');
    return text;
  } finally { await handle.close(); }
}

function noteId(source: string, filename: string) {
  const identity = process.platform === 'win32' ? filename.toLowerCase() : filename;
  const hex = createHash('sha1').update('ASH Markdown inbox v1\0' + source + '\0' + identity).digest('hex').slice(0, 32).split('');
  hex[12] = '5'; hex[16] = ((parseInt(hex[16], 16) & 3) | 8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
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

export async function runAshMemoryCli(argv: string[], output: Output = {}, transfer?: RemoteMemoryTransfer): Promise<number> {
  const out = output.out ?? (value => process.stdout.write(value + '\n'));
  const err = output.err ?? (value => process.stderr.write(value + '\n'));
  const original = { ...process.env };
  let close: (() => void) | undefined, saved = false, releaseOperation: (() => Promise<void>) | undefined;
  try {
    const options = parse(argv);
    if (options.command === 'help') { out(HELP); return 0; }
    await safePath(options.vault, true);
    if (['sync', 'remember', 'apply'].includes(options.command)) releaseOperation = await acquireAshMemoryVaultOperation(options.vault);
    const vault = await import('../../src/lib/ash-memory-vault');
    if (options.command === 'search') {
      if (!options.query || options.query.length > 200) fail('arguments', 'Use a search query of 1–200 characters.');
      const results = await vault.searchAshMemoryVault(options.vault, options.query);
      out(JSON.stringify({ snapshotOnly: true, note: 'Saved Markdown copy; run sync to reflect recent edits and forgetting.', results })); return 0;
    }
    if (transfer) await (await import('../ash-cli/profile')).loadCliProfile();
    else await loadExistingEnvironment(options.environment);
    const store = await import('../../src/lib/store'); close = store.closeDatabase;
    // A library caller may have used a different test/profile database; never retain its singleton across profiles.
    close(); store.configureCliDatabaseWait();
    const { getDaybookSource } = await import('../../src/lib/daybook-source');
    const memory = await import('../../src/lib/ash-memory');
    async function source(expected?: string) {
      const state = await getDaybookSource();
      if (!state.configured || !state.sourceOrigin || !state.snapshot || state.snapshot.source.origin !== state.sourceOrigin || !state.generatedAt || !state.fetchedAt)
        fail('source_unavailable', 'The existing ASH connection has no usable saved project copy. Open ASH to check its connection.');
      if (expected && state.sourceOrigin !== expected) fail('source_changed', 'The connected source changed. No cross-source memory change was made.');
      return { state, scope: { sourceOrigin: state.sourceOrigin!, projects: state.snapshot!.items },
        sourceGeneratedAt: state.generatedAt!, sourceFetchedAt: state.fetchedAt! };
    }
    async function snapshot(expected?: string): Promise<AshMemorySnapshot> {
      const current = await source(expected);
      return (await memory.exportAshMemorySnapshot({ ...current.scope, sourceGeneratedAt: current.sourceGeneratedAt, sourceFetchedAt: current.sourceFetchedAt })).snapshot;
    }
    const initial = await source();
    if (options.command === 'status') {
      const exported = await snapshot(initial.scope.sourceOrigin);
      let vaultExists = false; try { vaultExists = (await stat(options.vault)).isDirectory(); } catch { /* Not yet exported. */ }
      out(JSON.stringify({ connected: true, sourceStale: initial.state.stale, vaultExists, ...exported.coverage })); return 0;
    }
    if (options.command === 'sync') {
      const exported = await snapshot(initial.scope.sourceOrigin);
      const result = await vault.publishAshMemoryVault(options.vault, exported); output.snapshot?.(exported);
      out(JSON.stringify({ synced: true, sourceStale: initial.state.stale, ...result })); return 0;
    }
    if (options.command === 'remember') {
      const filename = transfer?.remember?.identity ?? await safePath(options.file!);
      // Managed documents must be edited/applied with their revision metadata, never re-imported as a new note.
      if (!transfer?.remember) checkRememberPath(options.vault, filename);
      const text = transfer?.remember?.text ?? await readPlainNote(filename), id = noteId(initial.scope.sourceOrigin, filename);
      const current = await source(initial.scope.sourceOrigin);
      const active = (await snapshot(initial.scope.sourceOrigin)).entries.find(entry => entry.id === id);
      const existing = (await (await store.db()).execute({ sql: 'SELECT forgotten FROM ash_memories WHERE owner_id=? AND source_origin=? AND id=?', args: [store.OWNER_ID, current.scope.sourceOrigin, id] })).rows[0];
      if (existing && (!active || Boolean(existing.forgotten))) fail('memory_forgotten', 'This file was already remembered and later forgotten. Restore it explicitly in ASH before editing.');
      if (active && (active.text !== text || active.projectId !== (options.project ?? null))) fail('memory_conflict', 'This file already has a saved memory. Edit its managed knowledge note and use apply.');
      const remembered = await memory.createAshMemory({ ...current.scope, id, text, projectId: options.project ?? null });
      if (remembered.forgotten || remembered.text !== text || remembered.projectId !== (options.project ?? null))
        fail('memory_conflict', 'This memory changed in ASH while it was being saved. Check its current state before trying again.');
      saved = true;
      const exported = await snapshot(initial.scope.sourceOrigin);
      output.snapshot?.(exported);
      const result = await vault.publishAshMemoryVault(options.vault, exported);
      out(JSON.stringify({ saved: true, repeated: !!active, vaultUpdated: true, ...result })); return 0;
    }
    const note = transfer?.apply ?? await vault.readAshMemoryVaultNote(options.vault, options.file!);
    const current = await source(note.sourceOrigin);
    const active = (await snapshot(note.sourceOrigin)).entries.find(entry => entry.id === note.id);
    if (!active) fail('memory_forgotten', 'This memory is forgotten, missing, or belongs to another source. It was not restored.');
    if (active.projectId !== note.projectId) fail('memory_conflict', 'The memory project changed in ASH. Resolve the edited note before applying it.');
    if (active.source?.kind !== note.source?.kind || active.source?.id !== note.source?.id || active.isCorrection !== note.isCorrection)
      fail('memory_conflict', 'The memory provenance changed in ASH. Resolve the edited note before applying it.');
    let repeated = false, unchanged = false;
    if (active.revision === note.revision) {
      if (active.text === note.text) unchanged = true;
      else {
        await source(note.sourceOrigin);
        await memory.updateAshMemory({ ...current.scope, id: note.id, expectedRevision: note.revision, text: note.text, projectId: note.projectId });
      }
    } else if (active.revision === note.revision + 1 && active.text === note.text) repeated = true;
    else fail('memory_conflict', 'This memory changed in ASH. Your edited file was preserved; resolve the revision conflict before applying it.');
    saved = true;
    if (!transfer?.apply) await vault.acknowledgeAshMemoryVaultNote(options.vault, options.file!, note.hash);
    const exported = await snapshot(note.sourceOrigin); output.snapshot?.(exported);
    const result = await vault.publishAshMemoryVault(options.vault, exported);
    out(JSON.stringify({ saved: true, repeated, unchanged, vaultUpdated: true, ...result })); return 0;
  } catch (error) {
    if (saved) {
      err(JSON.stringify({ saved: true, vaultUpdated: false, code: 'saved_vault_pending',
        message: 'The memory is saved in ASH, but the Markdown update was not completed. Keep the edited file; retry the same command to finish safely.' }));
      return 2;
    }
    const known = error instanceof CliError || error instanceof AshMemoryVaultOperationError;
    err(JSON.stringify({ ok: false, code: known ? error.code : 'memory_command_failed',
      message: known ? error.message : 'The memory operation could not be confirmed. Keep your files and check the local profile, note format, or conflicting edits before retrying.' }));
    return 1;
  } finally {
    close?.();
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    if (releaseOperation) await releaseOperation().catch(() => {});
  }
}

function checkRememberPath(vault: string, filename: string) {
  const relative = path.relative(vault, filename);
  if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && relative.split(path.sep)[0]?.toLowerCase() !== '00-inbox')
    fail('note_format', 'Use a 00-Inbox/plain note for remember, or apply an existing managed memory.');
}

/** CLI entry boundary: once installed, never load the legacy PC profile/database. */
export async function runAshMemoryEntrypoint(argv: string[], output: Output = {}, transport = { read: readCentralConfig, invoke: invokeCentral }): Promise<number> {
  const out = output.out ?? (value => process.stdout.write(value + '\n'));
  const err = output.err ?? (value => process.stderr.write(value + '\n'));
  let saved = false, releaseOperation: (() => Promise<void>) | undefined;
  try {
    const options = parse(argv);
    if (options.command === 'help') { out(HELP); return 0; }
    const central = transport.read();
    if (!central) return await runAshMemoryCli(argv, output);
    if (argv.includes('--environment')) fail('arguments', 'The central Mac profile cannot be overridden.');
    await safePath(options.vault, true);
    if (['sync', 'remember', 'apply'].includes(options.command)) releaseOperation = await acquireAshMemoryVaultOperation(options.vault);
    const vault = await import('../../src/lib/ash-memory-vault');
    const request: Record<string, unknown> = { kind: 'memory-cli', command: options.command };
    let edited: AshMemoryVaultNote | undefined;
    if (options.command === 'search') request.query = options.query;
    if (options.command === 'remember') {
      const filename = await safePath(options.file!);
      checkRememberPath(options.vault, filename);
      request.sourceIdentity = filename.toLowerCase();
      request.text = await readPlainNote(filename);
      if (options.project) request.project = options.project;
    }
    if (options.command === 'apply') {
      request.file = options.file;
      edited = await vault.readAshMemoryVaultNote(options.vault, options.file!);
      request.note = edited;
    }
    const result = await transport.invoke(central, request);
    saved = ['remember', 'apply'].includes(options.command) && (result.code === 0 || result.code === 2);
    if (result.snapshot && (result.code === 0 || saved)) {
      const snapshot = (await import('../../src/lib/ash-memory-snapshot')).validateAshMemorySnapshot(result.snapshot);
      if (edited && saved) {
        const current = snapshot.entries.find(entry => entry.id === edited!.id);
        // Do not acknowledge a different/newer concurrent edit, even if the original save was confirmed.
        if (!current || snapshot.sourceOrigin !== edited.sourceOrigin || current.text !== edited.text || current.projectId !== edited.projectId ||
            ![edited.revision, edited.revision + 1].includes(current.revision) || current.isCorrection !== edited.isCorrection ||
            current.source?.kind !== edited.source?.kind || current.source?.id !== edited.source?.id) throw new Error('central_revision_conflict');
        await vault.acknowledgeAshMemoryVaultNote(options.vault, options.file!, edited.hash);
      }
      await vault.publishAshMemoryVault(options.vault, snapshot);
    } else if (options.command === 'sync' && result.code === 0) throw new Error('central_snapshot_missing');
    else if (saved && result.code === 0) throw new Error('central_snapshot_missing');
    if (result.stdout) out(result.stdout.trimEnd());
    if (result.stderr) err(result.stderr.trimEnd());
    return result.code;
  } catch (error) {
    const known = error instanceof CliError || error instanceof AshMemoryVaultOperationError;
    err(JSON.stringify(saved ? { saved: true, vaultUpdated: false, code: 'saved_vault_pending', message: 'Saved in central ASH, but the PC mirror was not updated. Preserve the edited file and retry the same command.' }
      : { ok: false, code: known ? error.code : 'central_unavailable', message: known ? error.message : 'Central ASH did not confirm this operation. No retired PC database was opened. Check ASH before retrying any change.' }));
    return saved ? 2 : 1;
  } finally {
    if (releaseOperation) await releaseOperation().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runAshMemoryEntrypoint(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
