import { fork } from 'node:child_process';
import { readFile, writeFile, rename } from 'node:fs/promises';
import http from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
const root = path.join(os.homedir(), '.ash-desktop');
const config = JSON.parse(await readFile(path.join(root, 'mac-server.json'), 'utf8'));
if (config.version !== 1 || config.enabled !== true || config.sshHost !== 'macmini-ai' || config.lanHost !== '192.168.0.244' || !path.isAbsolute(config.sshBinary) || !path.isAbsolute(config.workerConfig) || !path.isAbsolute(config.workingDirectory) || !/^[a-f0-9]{64}$/.test(config.workerToken || '')) throw Error('configuration_invalid');
const proof = nonce => createHmac('sha256', config.workerToken).update('ASH supervisor ownership v1:' + nonce).digest('hex');
// The exclusive OS listener is released after a crash/reboot. PIDs are diagnostics only.
const mutex = http.createServer((req, res) => {
 const challenge = /^\/\?nonce=([a-f0-9]{64})$/.exec(req.url || '');
 if (req.method !== 'GET' || !challenge) { res.writeHead(404); res.end(); return; }
 const nonce = challenge[1];
 res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ proof: proof(nonce) }));
});
try { await new Promise((resolve, reject) => { mutex.once('error', reject); mutex.listen({ port: 3046, host: '127.0.0.1', exclusive: true }, resolve); }); }
catch (error) {
 if (error.code !== 'EADDRINUSE') throw error;
 const nonce = randomBytes(32).toString('hex');
 const supplied = await new Promise((resolve, reject) => {
  const req = http.get('http://127.0.0.1:3046/?nonce=' + nonce, res => { let raw = ''; res.on('data', c => { raw += c; if (raw.length > 1024) req.destroy(); }); res.on('end', () => { try { resolve(JSON.parse(raw).proof); } catch { reject(Error('supervisor_owner_unknown')); } }); });
  req.setTimeout(1500, () => req.destroy()); req.on('error', reject);
 });
 if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(proof(nonce)))) throw Error('supervisor_owner_unknown');
 process.exit(0);
}
let stopping = false, worker, guardian, mirror, lastMirrorAt = 0;
const active = child => child && child.exitCode === null && child.signalCode === null;
const event = name => console.log(JSON.stringify({ event: name, at: new Date().toISOString() }));
function start(script, args = [], typescript = false) {
 const child = fork(path.join(config.workingDirectory, script), args, { execPath: process.execPath, execArgv: ['--no-warnings', ...(typescript ? ['--import', 'tsx'] : [])], cwd: config.workingDirectory, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
 child.on('error', () => event('connection-process-unavailable')); return child;
}
async function status() {
 const destination = path.join(root, 'mac-connection-status.private.json'), temporary = destination + '.' + process.pid + '.tmp';
 await writeFile(temporary, JSON.stringify({ pid: process.pid, workerPid: worker?.pid, guardianPid: guardian?.pid, at: new Date().toISOString() }), { mode: 0o600 }); await rename(temporary, destination);
}
function ensure() {
 if (stopping) return;
 if (!active(worker)) worker = start('scripts/ash-server/pc-worker.ts', [config.workerConfig], true);
 if (!active(guardian)) guardian = start('scripts/ash-server/ssh-guardian.mjs');
 if (Date.now() - lastMirrorAt >= 30000 && !active(mirror)) { lastMirrorAt = Date.now(); mirror = start('scripts/ash-server/pc-memory-mirror.ts', [], true); }
 void status().catch(() => event('connection-status-unavailable'));
}
ensure(); const timer = setInterval(ensure, 5000);
async function stopChild(child, deadlineMs = 6000) {
 if (!active(child)) return;
 await new Promise(resolve => {
  const limit = setTimeout(() => { child.kill(); resolve(); }, deadlineMs);
  child.once('exit', () => { clearTimeout(limit); resolve(); });
  if (child.connected) child.send({ type: 'ash-worker-shutdown' }, () => {}); else child.kill();
 });
}
async function stop() {
 if (stopping) return; stopping = true; clearInterval(timer);
 await Promise.all([stopChild(worker), stopChild(guardian), stopChild(mirror, 65000)]); await new Promise(resolve => mutex.close(resolve)); process.exit(0);
}
process.on('message', message => { if (message?.type === 'ash-supervisor-shutdown') void stop(); });
process.on('SIGTERM', () => void stop()); process.on('SIGINT', () => void stop());
process.on('exit', () => { if(worker?.connected)worker.disconnect();if(guardian?.connected)guardian.disconnect();if(mirror?.connected)mirror.disconnect(); });
event('pc-connection-supervisor-started');
