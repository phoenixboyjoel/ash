import { loadCliProfile } from './profile';
import { randomUUID } from 'node:crypto';
import { invokeCentral, readCentralConfig } from '../ash-server/central-client.mjs';

async function main() {
  const args = process.argv.slice(2);
  // Help is always available without opening a profile or database.
  if (!args.length || (args.length === 1 && ['help', '--help', '-h'].includes(args[0]))) {
    const { HELP } = await import('./commands'); process.stdout.write(HELP); return;
  }
  let requestId: string | undefined;
  try {
    const central = readCentralConfig();
    if (central) {
      const { parseCommand } = await import('./commands');
      const parsed = parseCommand(args);
      if (['favorite', 'collection', 'folder'].includes(parsed.command)) {
        requestId = parsed.flags['--request-id'] ?? randomUUID();
        if (!parsed.flags['--request-id']) args.push('--request-id', requestId);
      } else if (parsed.command === 'retry') requestId = parsed.args[0];
      const response = invokeCentral(central, { kind: 'ash-cli', args });
      if (requestId && !response.stdout && response.code !== 0) throw new Error('central_mutation_unconfirmed');
      if (response.stdout) process.stdout.write(response.stdout);
      if (response.stderr) process.stderr.write(response.stderr);
      process.exitCode = response.code; return;
    }
  } catch {
    process.stderr.write(JSON.stringify({ type: 'error', ok: false, code: requestId ? 'central_outcome_uncertain' : 'central_unavailable', requestId,
      message: 'Central ASH could not confirm this command. No retired PC database was opened. Check Activity before retrying a change.' }) + '\n');
    process.exitCode = requestId ? 2 : 1; return;
  }
  try { await loadCliProfile(); }
  catch { process.stderr.write(JSON.stringify({ type: 'error', ok: false, code: 'profile_unavailable', message: 'The registered local ASH profile could not be validated. Open ASH to check its workspace. No new profile or database was created.' }) + '\n'); process.exitCode = 1; return; }
  const { executeCli } = await import('./commands');
  const { closeDatabase, configureCliDatabaseWait } = await import('../../src/lib/store');
  configureCliDatabaseWait();
  try { process.exitCode = await executeCli(args, value => process.stdout.write(JSON.stringify(value) + '\n')); }
  finally { closeDatabase(); }
}
void main().catch(() => { process.stderr.write('{"ok":false,"code":"cli_failed","message":"The CLI stopped. Check Activity before retrying a change."}\n'); process.exitCode = 2; });
