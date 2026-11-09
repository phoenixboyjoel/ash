import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
const configPath='.env.production.local';
if(!existsSync(configPath))writeFileSync(configPath,[
  'APP_URL=https://life-organizer-ecru.vercel.app',
  `SESSION_SECRET=${randomBytes(48).toString('hex')}`,
  `SETUP_TOKEN=${randomBytes(32).toString('hex')}`,
  'SCHEDULER_ENABLED=false',
].join('\n')+'\n',{flag:'wx'});
const values=Object.fromEntries(readFileSync(configPath,'utf8').trim().split(/\r?\n/).map(line=>{const at=line.indexOf('=');return[line.slice(0,at),line.slice(at+1)];}));
const cli=join(process.env.APPDATA,'npm','node_modules','vercel','dist','index.js');
for(const [name,value] of Object.entries(values)){
  const result=spawnSync(process.execPath,[cli,'env','add',name,'production','--yes','--sensitive','--scope','joel-zacharys-projects'],{input:value,encoding:'utf8'});
  if(result.status!==0){console.error(`Could not configure ${name}.`,result.stderr?.replaceAll(value,'[redacted]'));process.exit(1);}
  console.log(`${name} configured.`);
}
writeFileSync('data/production-setup-link.txt',`${values.APP_URL}/?setup=${values.SETUP_TOKEN}\n`);
console.log('Private activation link saved locally. No messages enabled.');
