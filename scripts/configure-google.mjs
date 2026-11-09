// Operator-only: consumes the new Google client file in ignored data/; never prints values.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
const client = JSON.parse(readFileSync('data/google-client.json','utf8')).web;
if(!client?.client_id || !client?.client_secret)throw new Error('A web OAuth client is required.');
const path = '.env.production.local';
let env = readFileSync(path,'utf8');
const existingKey = env.match(/^INTEGRATION_ENCRYPTION_KEY=(.+)$/m)?.[1];
const values = {GOOGLE_CLIENT_ID:client.client_id,GOOGLE_CLIENT_SECRET:client.client_secret,INTEGRATION_ENCRYPTION_KEY:existingKey||randomBytes(32).toString('base64')};
for(const [name,value] of Object.entries(values)) {
  const pattern = new RegExp(`^${name}=.*$`,'m');
  env = pattern.test(env) ? env.replace(pattern,()=>`${name}=${value}`) : `${env.trimEnd()}\n${name}=${value}\n`;
}
writeFileSync(path,env);
const cli = join(process.env.APPDATA,'npm','node_modules','vercel','dist','index.js');
for(const [name,value] of Object.entries(values)) {
  const result = spawnSync(process.execPath,[cli,'env','add',name,'production','--yes','--sensitive','--scope','joel-zacharys-projects'],{input:value,encoding:'utf8'});
  if(result.status!==0){console.error(`Could not configure ${name}.`,result.stderr?.replaceAll(value,'[redacted]'));process.exit(1);}
  console.log(`${name} configured.`);
}
console.log('Server-only Google configuration saved. Account consent still required.');
