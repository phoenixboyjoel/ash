import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
if (!existsSync('.env.local')) {
  const setup = randomBytes(32).toString('hex');
  writeFileSync('.env.local', `DATABASE_URL=file:./data/organizer.db\nSESSION_SECRET=${randomBytes(48).toString('hex')}\nSETUP_TOKEN=${setup}\nAPP_URL=http://127.0.0.1:3047\n`, { flag:'wx' });
}
const env = readFileSync('.env.local','utf8');
const token = env.match(/^SETUP_TOKEN=(.+)$/m)?.[1];
mkdirSync('data',{recursive:true});
if (token) writeFileSync('data/setup-link.txt', `http://127.0.0.1:3047/?setup=${token}\n`);
console.log('Local configuration ready. The private setup link is in data/setup-link.txt.');
