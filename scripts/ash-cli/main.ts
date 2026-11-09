import { loadCliProfile } from './profile';

async function main() {
  const args = process.argv.slice(2);
  // Help is always available without opening a profile or database.
  if (!args.length || (args.length === 1 && ['help', '--help', '-h'].includes(args[0]))) {
    const { HELP } = await import('./commands'); process.stdout.write(HELP); return;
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
