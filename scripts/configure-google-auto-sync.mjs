// Operator-only provisioning. Values stay in ignored storage and Vercel's secret store.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const path = '.env.production.local';
let content = readFileSync(path, 'utf8');
const existing = content.match(/^CRON_SECRET=(.+)$/m)?.[1]?.trim();
const values = {CRON_SECRET: existing || randomBytes(32).toString('hex'), GOOGLE_AUTO_SYNC_ENABLED: 'true'};
for (const [name, value] of Object.entries(values)) {
  const pattern = new RegExp(`^${name}=.*$`, 'm');
  content = pattern.test(content) ? content.replace(pattern, () => `${name}=${value}`) : `${content.trimEnd()}\n${name}=${value}\n`;
}
writeFileSync(path, content);
const cli = join(process.env.APPDATA, 'npm', 'node_modules', 'vercel', 'dist', 'index.js');
for (const [name, value] of Object.entries(values)) {
  const result = spawnSync(process.execPath, [cli, 'env', 'add', name, 'production', '--yes', '--sensitive', '--scope', 'joel-zacharys-projects'], {input:value, encoding:'utf8'});
  if (result.status !== 0) { console.error(`Could not configure ${name}. Inspect Vercel environment variable names before retrying.`); process.exit(1); }
  console.log(`${name} configured for the next production deployment.`);
}
console.log('SMS scheduler remains disabled. Google schedule must still be deployed and verified.');
