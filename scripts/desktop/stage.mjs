// Build only application code. Owner profiles, databases and connection files are never staged.
import {cp, mkdir, readFile, readdir, stat, writeFile} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {isDesktopBackendDevelopmentArtifact} from './artifact-policy.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const desktop=path.join(root,'desktop');
const stage=path.join(desktop,'.stage');
const nodeVersion='24.22.1';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const excluded=rel=>isDesktopBackendDevelopmentArtifact(rel)||rel.split(/[\\/]/).some(part=>part==='data'||part==='tests'||part==='docs'||part==='.git'||part==='.codex'||part.startsWith('.env')||part.endsWith('.private.json')||part==='.stage');
async function run(executable,args,env=process.env){
  await new Promise((resolve,reject)=>{
    const child=spawn(executable,args,{cwd:root,env,windowsHide:true,stdio:'inherit'});
    child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error('Desktop build step failed.')));
  });
}
async function fetchBytes(url,max){
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(120000)});
  if(!response.ok)throw new Error('Official runtime download failed.');
  const bytes=Buffer.from(await response.arrayBuffer());
  if(bytes.length>max)throw new Error('Runtime download exceeded its bound.');
  return bytes;
}
async function files(directory,prefix=''){
  const result=[];
  for(const entry of await readdir(directory,{withFileTypes:true})){
    const rel=path.join(prefix,entry.name);
    if(entry.isSymbolicLink())throw new Error('Unexpected staged symbolic link.');
    if(entry.isDirectory())result.push(...await files(path.join(directory,entry.name),rel));
    else result.push(rel);
  }
  return result;
}

await mkdir(stage,{recursive:true});
// A fresh, unique build destination prevents stale private files or earlier outputs entering a release.
const fresh=path.join(stage,`build-${randomUUID()}`);
await mkdir(fresh,{recursive:true});
const buildEnv={...process.env,ASH_BUILD_DESKTOP:'1',NEXT_TELEMETRY_DISABLED:'1'};
for(const key of ['ASH_DESKTOP_RUNTIME','ASH_DESKTOP_LAUNCH_TOKEN'])delete buildEnv[key];
await run(process.execPath,['node_modules/next/dist/bin/next','build'],buildEnv);
const standalone=path.join(root,'.next-desktop','standalone');
const backend=path.join(fresh,'backend');
await cp(standalone,backend,{recursive:true,dereference:true,filter:source=>!excluded(path.relative(standalone,source))});
await cp(path.join(root,'.next-desktop/static'),path.join(backend,'.next-desktop/static'),{recursive:true});
await cp(path.join(root,'public'),path.join(backend,'public'),{recursive:true});
const {build}=await import('esbuild');
await build({entryPoints:[path.join(root,'scripts/ash-cli/main.ts')],bundle:true,platform:'node',target:'node24',format:'cjs',external:['@libsql/client'],outfile:path.join(backend,'ash-cli.cjs')});
await run(path.join(process.env.WINDIR || 'C:\\Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe'),['/nologo','/target:exe','/optimize+','/out:'+path.join(stage,'ash-cli.exe'),path.join(desktop,'cli-launcher.cs')]);
const stagedFiles=await files(backend);
if(stagedFiles.some(excluded))throw new Error('Private or development files found in desktop staging.');
await stat(path.join(backend,'server.js'));
const runtime=path.join(fresh,'runtime');await mkdir(runtime);
await cp(path.join(desktop,'remote-backend.cjs'),path.join(runtime,'remote-backend.cjs'));
const base=`https://nodejs.org/dist/v${nodeVersion}/`;
const checksums=(await fetchBytes(base+'SHASUMS256.txt',256000)).toString('utf8');
const match=checksums.split(/\r?\n/).map(line=>line.trim().split(/\s+/)).find(parts=>parts[1]==='win-x64/node.exe');
if(!match||!/^[0-9a-f]{64}$/.test(match[0]))throw new Error('Official runtime checksum unavailable.');
const node=await fetchBytes(base+'win-x64/node.exe',160*1024*1024);
if(digest(node)!==match[0])throw new Error('Official runtime checksum mismatch.');
await writeFile(path.join(runtime,'node.exe'),node);
await writeFile(path.join(runtime,'NODE-LICENSE.txt'),await fetchBytes(`https://raw.githubusercontent.com/nodejs/node/v${nodeVersion}/LICENSE`,1024*1024));
await writeFile(path.join(runtime,'runtime-manifest.json'),JSON.stringify({nodeVersion,sha256:match[0],source:base+'win-x64/node.exe'},null,2));
// Do not recursively remove computed paths. Rename old stages aside; a later explicit cleanup can remove them.
const {rename}=await import('node:fs/promises');
for(const name of ['backend','runtime']){
  const destination=path.join(stage,name);
  try { await stat(destination); await rename(destination,path.join(stage,`${name}-previous-${randomUUID()}`)); }
  catch(error){if(error.code!=='ENOENT')throw error;}
  await rename(path.join(fresh,name),destination);
}
await writeFile(path.join(stage,'build-verification.json'),JSON.stringify({builtAt:new Date().toISOString(),backendFiles:stagedFiles.length,privatePathsExcluded:true,nodeVersion,nodeChecksumVerified:true},null,2));
console.log(JSON.stringify({desktopStaged:true,backendFiles:stagedFiles.length,nodeVersion,nodeChecksumVerified:true,privatePathsExcluded:true}));
