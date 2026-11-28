// Verify the distributable itself; resolving dependencies from the source checkout is not proof.
// This check reads owner secrets only to detect accidental inclusion, and never prints them.
import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { isDesktopPackageDevelopmentArtifact } from './artifact-policy.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const resources = path.resolve(process.argv[2] || path.join(root, 'dist/ash-desktop/win-unpacked/resources'));
const stage = path.join(root, 'desktop/.stage');
const hash = data => createHash('sha256').update(data).digest('hex');
const forbidden = relative => isDesktopPackageDevelopmentArtifact(relative) || relative.split(/[\\/]/).some(part =>
  ['data', '.git', '.codex'].includes(part) || part.startsWith('.env') || part.endsWith('.private.json') || /\.(db|sqlite)$/i.test(part));
function fail(code) { throw new Error(code); }
async function exists(file) { try { await stat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function files(directory, prefix = '') {
  const found = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const relative = path.join(prefix, item.name);
    if (item.isSymbolicLink()) fail('unexpected_symbolic_link');
    if (isDesktopPackageDevelopmentArtifact(relative)) fail('development_artifact_found');
    if (forbidden(relative)) fail('private_path_found');
    if (item.isDirectory()) found.push(...await files(path.join(directory, item.name), relative));
    else if (item.isFile()) found.push(relative);
    else fail('unexpected_resource_type');
  }
  return found;
}
async function parity(source, destination) {
  const expected = await files(source), actual = await files(destination);
  if (expected.length !== actual.length || expected.some(file => !actual.includes(file))) fail('packaged_file_list_mismatch');
  for (const file of expected) {
    if (hash(await readFile(path.join(source, file))) !== hash(await readFile(path.join(destination, file)))) fail('packaged_file_content_mismatch');
  }
  return expected.length;
}
async function secrets() {
  const values = new Set();
  const add = value => { if (typeof value === 'string' && value.length >= 16) values.add(value); };
  const walk = value => { if (typeof value === 'string') add(value); else if (value && typeof value === 'object') Object.values(value).forEach(walk); };
  const owner = path.join(root, 'data/ash-personal');
  const profile = path.join(owner, 'profile.private.json');
  if (await exists(profile)) {
    for (const [key, value] of Object.entries(JSON.parse(await readFile(profile, 'utf8')))) if (/secret|token|password/i.test(key)) add(value);
  }
  const environment = path.join(owner, 'environment.mjs');
  if (await exists(environment)) {
    const { personalEnv } = await import(pathToFileURL(environment).href);
    for (const [key, value] of Object.entries(personalEnv)) {
      if (/secret|token|password|api.?key/i.test(key) && !/file|path/i.test(key)) add(value);
      if (/(?:token|credential).*file/i.test(key) && typeof value === 'string' && await exists(value)) {
        const raw = (await readFile(value, 'utf8')).trim();
        try { walk(JSON.parse(raw)); } catch { add(raw); }
      }
    }
  }
  for (const name of ['.env.local', '.env.production.local']) {
    const file = path.join(root, name);
    if (!await exists(file)) continue;
    for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)$/);
      if (match && /secret|token|password|api.?key/i.test(match[1])) add(match[2].replace(/^["']|["']$/g, ''));
    }
  }
  return [...values].map(value => Buffer.from(value));
}
async function nativeProbe() {
  const backend = path.join(resources, 'backend');
  const code = `
    const path=require('node:path'),{createRequire}=require('node:module');
    (async()=>{
      const base=process.argv[1],req=createRequire(path.join(base,'server.js'));
      for(const name of ['next','@libsql/client','@libsql/win32-x64-msvc']){
        const relative=path.relative(base,req.resolve(name));
        if(relative.startsWith('..')||path.isAbsolute(relative))throw new Error('outside package');
      }
      req('next');
      const client=req('@libsql/client').createClient({url:'file::memory:'});
      try { const result=await client.execute('SELECT 1 AS healthy');if(result.rows[0].healthy!==1)throw new Error('native probe'); }
      finally { client.close(); }
    })().catch(()=>process.exitCode=1);
  `;
  const env = { ...process.env };
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[key];
  await new Promise((resolve, reject) => {
    const child = spawn(path.join(resources, 'runtime/node.exe'), ['-e', code, backend], {
      cwd: resources, env, windowsHide: true, stdio: 'ignore', timeout: 20_000,
    });
    child.once('error', () => reject(new Error('bundled_native_probe_failed')));
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('bundled_native_probe_failed')));
  });
}

try {
  const backendFiles = await parity(path.join(stage, 'backend'), path.join(resources, 'backend'));
  const resourceFiles = await files(resources);
  const knownSecrets = await secrets();
  for (const file of resourceFiles) {
    const bytes = await readFile(path.join(resources, file));
    if (knownSecrets.some(value => bytes.includes(value))) fail('known_secret_found_in_package');
  }
  const manifest = JSON.parse(await readFile(path.join(resources, 'runtime/runtime-manifest.json'), 'utf8'));
  if (hash(await readFile(path.join(resources, 'runtime/node.exe'))) !== manifest.sha256) fail('runtime_checksum_mismatch');
  for (const name of ['backend.cjs', 'remote-backend.cjs']) {
    if (hash(await readFile(path.join(root, 'desktop', name))) !== hash(await readFile(path.join(resources, 'runtime', name)))) fail('backend_bootstrap_mismatch');
  }
  const desktopRequire = createRequire(path.join(root, 'desktop/package.json'));
  const asar = desktopRequire('@electron/asar');
  for (const name of ['main.cjs', 'policy.cjs', 'profile.cjs', 'remote-backend.cjs', 'welcome.html', 'original-ash.cjs', 'original-ash-policy.cjs', 'original-ash-launch.cjs', 'original-ash-toolbar.html']) {
    if (hash(await readFile(path.join(root, 'desktop', name))) !== hash(asar.extractFile(path.join(resources, 'app.asar'), name))) fail('desktop_shell_mismatch');
  }
  if (hash(await readFile(path.join(stage,'ash-cli.exe'))) !== hash(await readFile(path.join(resources,'../ash-cli.exe')))) fail('cli_launcher_mismatch');
  if (!(await readFile(path.join(resources,'backend/ash-cli.cjs'),'utf8')).includes('ASH local CLI')) fail('cli_bundle_missing');
  const cliFile=path.join(resources,'backend/ash-cli.cjs'),cliRequire=createRequire(cliFile);
  const externals=[...new Set([...(await readFile(cliFile,'utf8')).matchAll(/require\("([^"]+)"\)/g)].map(match=>match[1]))].filter(name=>!name.startsWith('node:'));
  for(const name of externals){
    const resolved=cliRequire.resolve(name);
    if(!resolved.startsWith(path.join(resources,'backend/node_modules')+path.sep)) fail('cli_dependency_outside_package');
  }
  await new Promise((resolve,reject)=>{
    const child=spawn(path.join(resources,'../ash-cli.exe'),['help'],{cwd:resources,env:{...process.env,NODE_OPTIONS:'--require=ASH_MUST_IGNORE_THIS'},windowsHide:true,timeout:20000});
    let output='';child.stdout.on('data',chunk=>{output+=chunk;});
    child.once('error',()=>reject(new Error('cli_help_failed')));
    child.once('exit',code=>code===0&&output.includes('ASH local CLI')?resolve():reject(new Error('cli_help_failed')));
  });
  await nativeProbe();
  console.log(JSON.stringify({ packageVerified: true, cliLauncherParity:true, cliHelpWithHostileNodeOptions:true, backendFiles, resourceFiles: resourceFiles.length,
    exactBackendFileAndHashParity: true, forbiddenPaths: 0, knownSecretsChecked: knownSecrets.length,
    knownSecretMatches: 0, runtimeChecksumVerified: true, bundledModuleResolutionAndNativeQuery: true }));
} catch (error) {
  const codes = ['unexpected_symbolic_link', 'development_artifact_found', 'private_path_found', 'unexpected_resource_type', 'packaged_file_list_mismatch',
    'packaged_file_content_mismatch', 'known_secret_found_in_package', 'runtime_checksum_mismatch', 'backend_bootstrap_mismatch',
    'desktop_shell_mismatch', 'bundled_native_probe_failed', 'cli_launcher_mismatch', 'cli_bundle_missing', 'cli_help_failed', 'cli_dependency_outside_package'];
  console.error(JSON.stringify({ packageVerified: false, reason: codes.includes(error?.message) ? error.message : 'package_verification_failed',
    kind: error?.code ?? error?.name, location: error?.stack?.match(/verify-package\.mjs:(\d+:\d+)/)?.[1] ?? null }));
  process.exitCode = 1;
}
