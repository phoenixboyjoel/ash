import { spawn } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
if (process.platform !== 'win32' || !process.connected) throw Error('Private Windows supervisor IPC is required.');
const root = path.join(os.homedir(), '.ash-desktop');
const config = JSON.parse(await readFile(path.join(root, 'mac-server.json'), 'utf8'));
if (config.enabled !== true || config.sshHost !== 'macmini-ai' || config.lanHost !== '192.168.0.244' ||
    !/^[a-z]:[\\/]Windows[\\/]System32[\\/]OpenSSH[\\/]ssh\.exe$/i.test(config.sshBinary || '')) throw Error('configuration_invalid');
// The fixed native helper owns the kernel Job Object, not this JavaScript
// process. It retains an exact process handle to this guardian and contains
// its SSH descendants even when Windows forcibly terminates either process.
const filename = path.join(root, 'bin', 'ash-ssh-job.exe');
const metadata = await lstat(filename);
if (!metadata.isFile() || metadata.isSymbolicLink() || path.resolve(filename).toLowerCase() !== (await realpath(filename)).toLowerCase()) throw Error('ssh_job_helper_invalid');
let helper, stopping = false;
const stop = () => {
  if (stopping) return; stopping = true;
  if (!helper || helper.exitCode !== null || helper.signalCode !== null) process.exit(0);
  helper.kill(); // closing its job handle also kills the contained SSH process
  setTimeout(() => process.exit(1), 4000).unref();
};
process.on('disconnect', stop); process.on('message', message => { if (message?.type === 'ash-worker-shutdown') stop(); });
process.on('SIGTERM', stop); process.on('SIGINT', stop); process.on('exit', () => helper?.kill());
if (!process.connected) stop();
helper = spawn(filename, [String(process.pid)], { windowsHide: true, stdio: 'ignore' });
helper.once('error', () => process.exit(1)); helper.once('exit', code => process.exit(stopping ? 0 : code || 1));
