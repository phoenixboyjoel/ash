// Run only against a development server explicitly using data/qa-browser.db.
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const origin='http://127.0.0.1:3047';
const status=await fetch(`${origin}/api/auth/status`).then(r=>r.json());
if(status.setupRequired){
  const token=readFileSync('.env.local','utf8').match(/^SETUP_TOKEN=(.+)$/m)?.[1];
  const password=`qa-only-${randomBytes(20).toString('hex')}`;
  const response=await fetch(`${origin}/api/auth/setup`,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({token,password})});
  if(!response.ok)throw new Error(`QA setup failed (${response.status}).`);
  writeFileSync('data/qa-password.txt',password,{flag:'wx'});
  console.log('Disposable browser QA owner created. Production and normal local data untouched.');
} else console.log('Browser QA account already exists.');
