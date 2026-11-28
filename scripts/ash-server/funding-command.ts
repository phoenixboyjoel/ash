import { z } from 'zod';
import { createHash } from 'node:crypto';
import { loadCliProfile } from '../ash-cli/profile';

const schema = z.discriminatedUnion('operation', [
  z.object({ operation: z.enum(['envelope', 'base', 'view', 'protected']), input: z.null() }).strict(),
  z.object({ operation: z.literal('save'), input: z.object({ bundle: z.unknown(), importedAt: z.string().datetime({ offset: true }).optional(),
    cloud: z.object({ status: z.enum(['pending', 'reconciled']), reconciledAt: z.string().datetime({ offset: true }).nullable().optional() }).strict().optional(),
    expectedSnapshotHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict() }).strict(),
]);
async function main() {
let close: (() => void) | undefined;
try {
  if (process.platform !== 'darwin') throw Error('Mac authority required');
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const part of process.stdin) { bytes += part.length; if (bytes > 4_500_000) throw Error('input limit'); chunks.push(Buffer.from(part)); }
  const request = schema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  await loadCliProfile();
  const store = await import('../../src/lib/store'); close = store.closeDatabase;
  const funding = await import('../../src/lib/ash-funding-store');
  if (process.env.ASH_DATA_HOST !== 'mac') throw Error('Central authority required');
  let result: unknown;
  if (request.operation === 'envelope') result = (await funding.readAshFundingSnapshotBytes()).toString('base64');
  else if (request.operation === 'base') result = await funding.getAshFundingBaseView();
  else if (request.operation === 'view') result = await funding.getAshFundingView();
  else if (request.operation === 'protected') {
    const { DatabaseSync } = await import('node:sqlite'); const database = new DatabaseSync(process.env.DATABASE_URL!.slice(5), { readOnly: true });
    try {
      database.exec('BEGIN'); const state: Record<string, string> = {};
      for (const row of database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
        const name = String(row.name); if (!/^ash_funding_|schedule|cron/.test(name)) continue;
        if (!/^[a-z_]+$/.test(name)) throw Error('invalid table');
        state[name] = createHash('sha256').update(JSON.stringify(database.prepare('SELECT * FROM '+name).all())).digest('hex');
      }
      database.exec('COMMIT'); result = state;
    } finally { database.close(); }
  }
  else {
    if (request.operation !== 'save' || request.input === null) throw Error('invalid save');
    result = await funding.saveAshFundingBundle(request.input.bundle, 'owner', { ...request.input, backupPrior: true });
  }
  process.stdout.write(JSON.stringify({ ok: true, result })+'\n');
} catch (error) { process.stdout.write(JSON.stringify({ ok: false, status: (error as {status?: number}).status ?? 503 })+'\n'); }
finally { close?.(); }
}
void main();
