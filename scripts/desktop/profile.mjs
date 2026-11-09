// Configure this machine's existing profile. Never called by the distributable installer.
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
const root=fileURLToPath(new URL('../../',import.meta.url));
if(process.platform!=='win32')throw new Error('Windows local profile required.');
const {selectProfileRoot}=createRequire(import.meta.url)('../../desktop/profile.cjs');
let knownLocalAppData;
try {
  knownLocalAppData=execFileSync(path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-Command','[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)'],
    {encoding:'utf8',windowsHide:true,timeout:4000,maxBuffer:8192}).trim();
} catch { /* Use the same established fallback rules as the installed shell. */ }
const folder=selectProfileRoot({knownLocalAppData,environmentLocalAppData:process.env.LOCALAPPDATA,home:os.homedir(),roamingAppData:process.env.APPDATA});
const destination=path.join(folder,'desktop-profile.json');
const value={version:1,environmentModule:path.join(root,'data/ash-personal/environment.mjs'),workingDirectory:root.replace(/[\\/]$/,'')};
await readFile(value.environmentModule); // Verify availability without emitting or copying credentials.
await mkdir(folder,{recursive:true});
try{
  const existing=JSON.parse(await readFile(destination,'utf8'));
  if(JSON.stringify(existing)!==JSON.stringify(value))throw new Error('An existing desktop profile differs; it was preserved.');
}catch(error){
  if(error.code!=='ENOENT')throw error;
  await writeFile(destination,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
}
console.log(JSON.stringify({profileConfigured:true,usesExistingOwnerData:true,credentialsCopied:false}));
