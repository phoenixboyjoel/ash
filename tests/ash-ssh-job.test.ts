import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';

const windows = process.platform === 'win32';
let directory = '', helper = '';
before(async () => {
  if (!windows) return;
  directory = await mkdtemp(path.join(tmpdir(), 'ash-ssh-job-test-'));
  helper = path.join(directory, 'fixed-ping-job-test.exe');
  // Compile the production job-object/parent-wait implementation with a test-only
  // fixed local disposable process. Never launch a real tunnel or native model.
  const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const built = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/optimize+', '/define:ASH_SSH_JOB_TEST', '/out:'+helper,
    path.join(process.cwd(), 'scripts/ash-server/ssh-job.cs')], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.equal(built.status, 0, `${built.stdout}\n${built.stderr}`);
});
after(async () => {
  if (directory) {
    assert.ok(path.resolve(directory).startsWith(path.resolve(tmpdir()) + path.sep));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

type Ready = { helperPid: number; childPid: number };
async function fixture(t: TestContext): Promise<Ready & { guardian: ChildProcess }> {
  const entry = `const {spawn}=require('node:child_process');
const child=spawn(process.argv[1],[String(process.pid)],{windowsHide:true,stdio:['ignore','pipe','pipe']});
child.stdout.pipe(process.stdout); child.stderr.resume();
child.on('exit',()=>process.send?.('helper-exited'));
process.on('message',message=>{if(message==='force-helper')child.kill('SIGKILL');if(message==='finish'){child.kill('SIGKILL');process.exit(0);}});
setInterval(()=>{},1000);`;
  const guardian = spawn(process.execPath, ['-e', entry, helper], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(async () => { if (guardian.exitCode === null && guardian.signalCode === null) {
    const exited = once(guardian, 'exit');
    if (guardian.connected) guardian.send('finish', () => {}); else guardian.kill();
    const deadline = setTimeout(() => guardian.kill(), 2000);
    try { await exited; } finally { clearTimeout(deadline); }
  } });
  guardian.stderr!.resume();
  const ready = await new Promise<Ready>((resolve, reject) => {
    let output = '';
    const deadline = setTimeout(() => reject(new Error('Fixed child did not start in its Windows Job Object')), 5000);
    guardian.once('error', reject);
    guardian.stdout!.on('data', chunk => {
      output += String(chunk); if (!output.includes('\n')) return;
      clearTimeout(deadline);
      try { resolve(JSON.parse(output.split('\n')[0])); } catch (error) { reject(error); }
    });
  });
  assert.ok(ready.childPid > 0 && ready.helperPid > 0 && ready.childPid !== ready.helperPid);
  assert.ok(alive(ready.childPid)); assert.ok(alive(ready.helperPid));
  return { ...ready, guardian };
}

function alive(pid: number) { try { process.kill(pid, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; } }
async function gone(pid: number) {
  const deadline = Date.now()+5000;
  while (alive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(alive(pid), false, `Test-owned process ${pid} survived its job lifetime`);
}

test('forced guardian termination kills the helper and its fixed descendant', { skip: !windows }, async t => {
  const run = await fixture(t), terminated = once(run.guardian, 'exit');
  run.guardian.kill('SIGKILL'); await terminated;
  await gone(run.helperPid); await gone(run.childPid);
});

test('forced helper termination kills its job-contained descendant while guardian remains alive', { skip: !windows }, async t => {
  const run = await fixture(t); const exited = once(run.guardian, 'message');
  run.guardian.send('force-helper'); assert.equal((await exited)[0], 'helper-exited');
  await gone(run.helperPid); await gone(run.childPid); assert.ok(alive(run.guardian.pid!));
});

test('native helper refuses a supplied PID other than its actual parent', { skip: !windows }, () => {
  const result = spawnSync(helper, ['1'], { windowsHide: true, encoding: 'utf8', timeout: 2000 });
  assert.notEqual(result.status, 0); assert.equal(result.stdout, '');
});
