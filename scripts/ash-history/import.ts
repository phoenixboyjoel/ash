import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { parseHistoryExport, type HistoryConversation } from '../../src/lib/ash-history-import';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HELP = `ASH conversation backfill
node --import tsx scripts/ash-history/import.ts --input FILE_OR_DIRECTORY [--apply]

Reads conversations.json or numbered conversation JSON files from an extracted
ChatGPT account export. Preview is the default. --apply preserves the original
files locally and imports visible conversation branches into the existing ASH
workspace. Exact repeats are safe; older versions never replace newer history.
No model calls, source-account changes, task creation or background jobs run.
Missing project associations and attachment contents remain explicitly unverified.
`;
const fail = (message: string): never => { throw new Error(message); };

async function safeDestination(filename: string) {
  if (!path.isAbsolute(filename) || /[\\/]OneDrive(?:[\\/]|$)/i.test(filename) || /^[\\/]{2}/.test(filename)) fail('Use a local ASH workspace outside OneDrive.');
  let current = filename;
  while (true) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || /[\\/]OneDrive(?:[\\/]|$)/i.test(await realpath(current))) fail('The archive destination must not redirect into another folder.');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
}

export function historyImportBatches(conversations: HistoryConversation[], maximumBytes = 45 * 1024 * 1024): HistoryConversation[][] {
  const batches: HistoryConversation[][] = []; let batch: HistoryConversation[] = []; let bytes = 2;
  for (const conversation of conversations) {
    const size = Buffer.byteLength(JSON.stringify(conversation), 'utf8');
    if (size + 2 > maximumBytes) fail('A serialized conversation exceeds the import batch limit. Its original source is preserved; it needs a larger-record import path.');
    if (batch.length && (bytes + size + 1 > maximumBytes || batch.length >= 20)) { batches.push(batch); batch = []; bytes = 2; }
    bytes += size + Number(batch.length > 0); batch.push(conversation);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export async function runHistoryImport(argv: string[], out: (value: string) => void = console.log, environmentFile = path.join(repository, 'data/ash-personal/environment.mjs')) {
  if (!argv.length || argv.includes('--help')) { out(HELP); return; }
  let input = ''; let apply = false;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--input' && !input && argv[index + 1]) input = path.resolve(argv[++index]);
    else if (argv[index] === '--apply' && !apply) apply = true;
    else fail('Use --input FILE_OR_DIRECTORY and optional --apply.');
  }
  if (!input) fail('Choose the extracted conversation JSON file or directory.');
  const info = await lstat(input);
  if (info.isSymbolicLink()) fail('Choose an ordinary export file or directory.');
  const files = info.isDirectory()
    ? (await readdir(input, { withFileTypes: true })).filter(entry => entry.isFile() && /^conversations(?:[-_]?\d+)?\.json$/i.test(entry.name)).map(entry => path.join(input, entry.name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    : info.isFile() && path.extname(input).toLowerCase() === '.json' ? [input] : [];
  if (!files.length || files.length > 1000) fail('No supported conversation JSON files were found, or this export has too many files. Extract the ZIP first.');
  const { personalEnv } = await import(pathToFileURL(environmentFile).href);
  const databaseUrl = String(personalEnv.DATABASE_URL ?? '');
  if (!databaseUrl.startsWith('file:')) fail('Backfill requires the existing local ASH database.');
  const databaseFile = path.resolve(databaseUrl.slice(5));
  if (!(await lstat(databaseFile)).isFile()) fail('The existing ASH workspace was not found.');
  const sourceOrigin = new URL(String(personalEnv.DAYBOOK_SOURCE_URL)).origin;
  const connection = createClient({ url: databaseUrl });
  let knownProjects: Set<string>;
  try {
    await connection.execute('PRAGMA query_only=ON');
    const state = (await connection.execute("SELECT source_origin FROM daybook_source_state WHERE owner_id='owner'")).rows[0];
    if (state?.source_origin !== sourceOrigin) fail('The saved ASH connection does not match this workspace.');
    if (!(await connection.execute("SELECT id FROM owners WHERE id='owner'")).rows.length) fail('The existing workspace owner was not found.');
    const keys = (await connection.execute({ sql: 'SELECT source_key FROM ash_catalog_keys WHERE owner_id=? AND source_origin=?', args: ['owner', sourceOrigin] })).rows;
    knownProjects = new Set(keys.map(row => String(row.source_key)));
  } finally { connection.close(); }
  const archive = path.join(path.dirname(databaseFile), 'history-sources');
  if (apply) { await safeDestination(archive); Object.assign(process.env, personalEnv); }
  const totals = { files: 0, conversations: 0, accepted: 0, rejected: 0, explicitKnownProject: 0, withoutKnownExplicitProject: 0, messages: 0, attachmentReferences: 0, unsupportedParts: 0, imported: 0, unchanged: 0, olderRetained: 0, conflicts: 0 };
  try {
    for (const filename of files) {
      const metadata = await lstat(filename);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 256 * 1024 * 1024) fail('An input is not a regular JSON file or exceeds 256 MiB; split large exports before importing.');
      const bytes = await readFile(filename);
      if (bytes.byteLength > 256 * 1024 * 1024) fail('An input grew beyond the file limit.');
      let raw: unknown;
      try { raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); } catch { fail('An input is not valid JSON; no success is recorded for that file.'); }
      const result = parseHistoryExport(raw);
      totals.files++; totals.conversations += result.total; totals.accepted += result.conversations.length; totals.rejected += result.rejected.length;
      for (const chat of result.conversations) {
        if (chat.projectId && knownProjects.has(`desktop:chatgpt:${chat.projectId}`)) totals.explicitKnownProject++; else totals.withoutKnownExplicitProject++;
        totals.messages += chat.nodes.filter(node => node.role !== null).length;
        totals.attachmentReferences += chat.nodes.reduce((sum, node) => sum + node.attachmentNames.length, 0);
        totals.unsupportedParts += chat.nodes.reduce((sum, node) => sum + node.unsupportedParts, 0);
      }
      if (apply) {
        await mkdir(archive, { recursive: true });
        const hash = createHash('sha256').update(bytes).digest('hex');
        const destination = path.join(archive, `${hash}.json`);
        await safeDestination(destination);
        // Write the exact bytes already parsed, not a second read of a changing input.
        try { await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (createHash('sha256').update(await readFile(destination)).digest('hex') !== hash) fail('An existing source archive could not be verified.');
        }
        const { importHistory } = await import('../../src/lib/ash-history-store');
        // Bounded durable batches: restarting repeats safely after interruption.
        for (const batch of historyImportBatches(result.conversations)) {
          const saved = await importHistory(sourceOrigin, batch);
          for (const key of ['imported', 'unchanged', 'olderRetained', 'conflicts'] as const) totals[key] += saved[key];
        }
      }
      out(JSON.stringify({ mode: apply ? 'import' : 'preview', ...totals, rejectedRecords: result.rejected, completeHistoryVerified: false, attachmentContentsVerified: false }));
    }
  } finally { if (apply) (await import('../../src/lib/store')).closeDatabase(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runHistoryImport(process.argv.slice(2)).catch(() => {
    console.error('Conversation backfill did not finish. Existing records are preserved; rerun the same inputs to resume. Check the input files and workspace connection.');
    process.exitCode = 1;
  });
}
