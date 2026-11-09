import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getDaybookSource } from '../../src/lib/daybook-source';
import { getAshHomeView } from '../../src/lib/ash-home';
import { getLibrary, changeLibrary } from '../../src/lib/ash-library';
import { getAshHomeFolderLayout, setAshHomeFolder, ashHomeFolderRequestSchema } from '../../src/lib/ash-home-folders';
import { libraryRequestSchema } from '../../src/lib/ash-library-types';
import { buildYouTubeChannels } from '../../src/lib/ash-youtube-view';
import { claimCliRun, readCliRun, advanceCliRun, listCliActivity } from '../../src/lib/ash-cli-activity';
import { StoreError } from '../../src/lib/store';

export const HELP = `ASH local CLI — JSON Lines output

  ash-cli status                       Connection freshness and local counts
  ash-cli projects [--query TEXT]       Saved project IDs, titles and statuses
  ash-cli folders                       Saved folders and placements
  ash-cli channels                      Channel candidates and saved status
  ash-cli library                       Favorites and collections
  ash-cli favorite PROJECT_ID on|off
  ash-cli collection create NAME
  ash-cli collection rename ID NAME
  ash-cli collection add|remove ID PROJECT_ID
  ash-cli folder create NAME [--parent ID]
  ash-cli folder rename ID NAME
  ash-cli activity                      Last 100 commands (no extra log entry)
  ash-cli retry REQUEST_ID              Resolve a saved, uncertain mutation

Mutations accept --request-id UUID and --expect-revision NUMBER.
Quote names containing spaces. Exit codes: 0 success, 1 rejected, 2 uncertain.
Uses the existing Windows owner profile. Projects are the last saved source copy;
status reports its age. No refresh, model call, external send or deletion is started.
Activity appears in ASH's Activity tab, normally within one second while visible.
If interrupted, keep the request ID. Check activity; use retry only for that ID.
`;
type Parsed = { command: string; args: string[]; flags: Record<string, string>; id: string };
function bad(message = 'Unsupported arguments. Run ash-cli help for usage.'): never { throw new StoreError(message, 400); }
export function parseCommand(argv: string[]): Parsed {
  if (argv.length > 20 || argv.some(value => value.length > 300 || /[\u0000-\u001f\u007f]/.test(value))) bad();
  const args: string[] = [], flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value.startsWith('--')) {
      if (!['--query', '--parent', '--request-id', '--expect-revision'].includes(value) || flags[value] !== undefined || !argv[i + 1] || argv[i + 1].startsWith('--')) bad();
      flags[value] = argv[++i];
    } else args.push(value);
  }
  const command = args.shift() || 'help';
  const mutation = ['favorite', 'collection', 'folder'].includes(command);
  const permitted = new Set(mutation ? ['--request-id', '--expect-revision', ...(command === 'folder' && args[0] === 'create' ? ['--parent'] : [])] : command === 'projects' ? ['--query'] : []);
  if (Object.keys(flags).some(flag => !permitted.has(flag))) bad();
  if (flags['--expect-revision'] && (!/^\d+$/.test(flags['--expect-revision']) || !Number.isSafeInteger(Number(flags['--expect-revision'])))) bad();
  const id = flags['--request-id'] ?? randomUUID(); z.uuid().parse(id);
  if (['status', 'projects', 'folders', 'channels', 'library', 'activity'].includes(command)) { if (args.length) bad(); }
  else if (command === 'retry') { if (args.length !== 1) bad(); z.uuid().parse(args[0]); }
  else if (command === 'favorite') { if (args.length !== 2 || !['on', 'off'].includes(args[1])) bad(); z.uuid().parse(args[0]); }
  else if (command === 'collection' || command === 'folder') {
    const [action] = args;
    if (action === 'create') { if (args.length !== 2 || !args[1].trim() || args[1].length > 80) bad(); }
    else if (action === 'rename') { if (args.length !== 3 || !args[2].trim() || args[2].length > 80) bad(); z.uuid().parse(args[1]); }
    else if (command === 'collection' && ['add', 'remove'].includes(action)) { if (args.length !== 3) bad(); z.uuid().parse(args[1]); z.uuid().parse(args[2]); }
    else bad();
    if (flags['--parent']) z.uuid().parse(flags['--parent']);
  } else bad();
  return { command, args, flags, id };
}
type Prepared = { domain: 'library'; request: z.infer<typeof libraryRequestSchema> } | { domain: 'folder'; request: z.infer<typeof ashHomeFolderRequestSchema> };
async function prepare(origin: string, p: Parsed): Promise<Prepared | null> {
  const [a, b, c] = p.args;
  if (p.command === 'favorite' || p.command === 'collection') {
    const state = await getLibrary(origin);
    const command = p.command === 'favorite' ? { type: 'favorite', projectId: a, favorite: b === 'on' } : a === 'create' ? { type: 'create', id: randomUUID(), name: b } : a === 'rename' ? { type: 'rename', id: b, name: c } : { type: 'membership', id: b, projectId: c, included: a === 'add' };
    return { domain: 'library', request: libraryRequestSchema.parse({ sourceOrigin: origin, requestId: p.id, expectedRevision: p.flags['--expect-revision'] === undefined ? state.revision : Number(p.flags['--expect-revision']), command }) };
  }
  if (p.command === 'folder') {
    const state = await getAshHomeFolderLayout(origin), parentId = p.flags['--parent'] ?? null;
    if (a === 'create' && state.folders.some(folder => folder.parentId === parentId && folder.name.toLocaleLowerCase() === b.trim().toLocaleLowerCase())) bad('A folder with this name already exists here. Use folders to find its ID.');
    const command = a === 'create' ? { type: 'create', id: randomUUID(), name: b, parentId } : { type: 'rename', id: b, name: c };
    return { domain: 'folder', request: ashHomeFolderRequestSchema.parse({ sourceOrigin: origin, requestId: p.id, expectedRevision: p.flags['--expect-revision'] === undefined ? state.revision : Number(p.flags['--expect-revision']), command }) };
  }
  return null;
}
async function apply(prepared: Prepared) {
  // Re-validate even a saved request. No new command surface is available through receipts.
  if (prepared.domain === 'library') {
    const request = libraryRequestSchema.parse(prepared.request);
    if (!['favorite', 'create', 'rename', 'membership'].includes(request.command.type)) bad();
    const result = await changeLibrary(request); return { revision: result.revision, domain: 'library', command: request.command.type, ...('id' in request.command ? { id: request.command.id } : {}) };
  }
  if (prepared.domain !== 'folder') bad();
  const request = ashHomeFolderRequestSchema.parse(prepared.request);
  if (!['create', 'rename'].includes(request.command.type)) bad();
  const result = await setAshHomeFolder(request); return { revision: result.revision, domain: 'folder', command: request.command.type, ...('id' in request.command ? { id: request.command.id } : {}) };
}
async function read(origin: string, p: Parsed) {
  if (p.command === 'library') return getLibrary(origin);
  if (p.command === 'folders') return getAshHomeFolderLayout(origin);
  const home = await getAshHomeView();
  if (home.sourceOrigin !== origin) throw new StoreError('The workspace connection changed.', 409);
  const freshness = { sourceOrigin: origin, snapshotOnly: true, sourceFetchedAt: home.fetchedAt, sourceGeneratedAt: home.generatedAt, stale: home.stale };
  if (p.command === 'status') return { ...freshness, projects: home.projects.length, folders: home.folderLayout.folders.length, libraryRevision: (await getLibrary(origin)).revision, folderRevision: home.folderLayout.revision };
  if (p.command === 'channels') return { ...freshness, channels: buildYouTubeChannels(home, (await getLibrary(origin)).channels) };
  const query = (p.flags['--query'] ?? '').toLocaleLowerCase();
  return { ...freshness, projects: home.projects.filter(project => project.title.toLocaleLowerCase().includes(query)).map(({ id, title, status, updatedAt }) => ({ id, title, status, updatedAt })) };
}
export async function executeCli(argv: string[], emit: (value: unknown) => void): Promise<number> {
  let origin = '', id: string = randomUUID(), claimed = false, applying = false, committed = false;
  try {
    const source = await getDaybookSource();
    if (!source.configured || !source.sourceOrigin || !source.snapshot || source.snapshot.source.origin !== source.sourceOrigin) throw new StoreError('Open ASH to check the existing saved workspace connection.', 409);
    origin = source.sourceOrigin;
    let p: Parsed;
    try { p = parseCommand(argv); }
    catch (error) { claimed = await claimCliRun(origin, id, 'invalid command', '{}'); throw error; }
    if (p.command === 'activity') { emit({ type: 'result', ok: true, ...(await listCliActivity(origin)) }); return 0; }
    if (p.command === 'retry') {
      id = p.args[0]; const row = await readCliRun(origin, id);
      if (row.status === 'succeeded') { emit({ type: 'result', ok: true, requestId: id, repeated: true, result: JSON.parse(String(row.result_json)) }); return 0; }
      if (row.status === 'failed' || !row.prepared_json) bad('This command was rejected or has no prepared mutation. Run a new command after checking its error.');
      if (row.status === 'running' && Date.now() - Date.parse(String(row.updated_at)) < 60_000) bad('This command may still be running. Check activity and wait before retrying.');
      // Atomically claim recovery so two CLI processes cannot race the receipt.
      const { activityDatabase } = await import('../../src/lib/ash-cli-activity');
      const taken = await (await activityDatabase()).execute({ sql: "UPDATE ash_cli_activity SET status='running',updated_at=? WHERE owner_id='owner' AND source_origin=? AND id=? AND updated_at=? AND status=?", args: [new Date().toISOString(), origin, id, row.updated_at, row.status] });
      if (!taken.rowsAffected) bad('Another process is checking this receipt. Check activity.');
      claimed = true; applying = true;
      await advanceCliRun(origin, id, 'checking', 'Checking the exact saved mutation receipt.');
      emit({ type: 'progress', requestId: id, phase: 'checking' });
      const result = await apply(JSON.parse(String(row.prepared_json)) as Prepared); committed = true;
      await advanceCliRun(origin, id, 'succeeded', 'Saved change confirmed.', { status: 'succeeded', changed: true, result });
      emit({ type: 'result', ok: true, requestId: id, result }); return 0;
    }
    id = p.id; const input = JSON.stringify({ command: p.command, args: p.args, flags: p.flags });
    claimed = await claimCliRun(origin, id, [p.command, ...(['collection', 'folder'].includes(p.command) ? [p.args[0]] : [])].join(' '), input);
    if (!claimed) {
      const previous = await readCliRun(origin, id);
      if (previous.input_json !== input) bad('This request ID belongs to different arguments. No new change was made.');
      if (previous.status === 'succeeded') { emit({ type: 'result', ok: true, requestId: id, repeated: true, result: JSON.parse(String(previous.result_json)) }); return 0; }
      bad('This request already exists. Check activity and use retry with its ID if its outcome is uncertain.');
    }
    emit({ type: 'progress', requestId: id, phase: 'accepted' });
    const prepared = await prepare(origin, p);
    await advanceCliRun(origin, id, prepared ? 'saving' : 'reading', prepared ? 'Validated; saving local organization.' : 'Reading the saved workspace.', prepared ? { prepared } : {});
    emit({ type: 'progress', requestId: id, phase: prepared ? 'saving' : 'reading' });
    applying = !!prepared;
    const result = prepared ? await apply(prepared) : await read(origin, p); committed = !!prepared;
    await advanceCliRun(origin, id, 'succeeded', prepared ? 'Local change saved.' : 'Read completed.', { status: 'succeeded', changed: !!prepared, result: prepared ? result : { readCompleted: true } });
    emit({ type: 'result', ok: true, requestId: id, result }); return 0;
  } catch (error) {
    const definite = error instanceof StoreError || error instanceof z.ZodError;
    const uncertain = committed || (applying && !definite);
    const message = error instanceof StoreError ? error.message : error instanceof z.ZodError ? 'Arguments or saved data are invalid. Run help and check activity.' : uncertain ? 'The save could not be confirmed. Keep the request ID and check activity before using retry.' : 'The local operation failed. Check the existing workspace; no new action was started.';
    if (claimed) await advanceCliRun(origin, id, uncertain ? 'uncertain' : 'failed', message, { status: uncertain ? 'uncertain' : 'failed' }).catch(() => {});
    emit({ type: 'error', ok: false, requestId: id, code: uncertain ? 'outcome_uncertain' : 'command_rejected', message }); return uncertain ? 2 : 1;
  }
}
