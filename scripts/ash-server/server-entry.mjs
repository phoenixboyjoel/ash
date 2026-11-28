import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

const home = os.homedir(), base = path.join(home, '.ash/server');
const config = JSON.parse(await readFile(path.join(base, 'configuration.private.json'), 'utf8'));
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
if (process.platform !== 'darwin' || config.version !== 1 || config.activated !== true ||
    config.environment?.DATABASE_URL !== 'file:' + path.join(base, 'data/personal.db') ||
    config.environment?.APP_URL !== 'http://127.0.0.1:3048' || config.environment?.ASH_MODEL_TRANSPORT !== 'local' ||
    config.environment?.ASH_MAIN_RUNTIME !== 'mac-ollama' || config.environment?.ASH_PC_WORKER_URL !== 'https://127.0.0.1:3051') throw Error('server_configuration_invalid');
for (const key of Object.keys(process.env)) if (!['HOME', 'PATH', 'TMPDIR', 'USER', 'LOGNAME', 'LANG', 'SHELL'].includes(key)) delete process.env[key];
Object.assign(process.env, config.environment, { NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: '3048',
  ASH_DESKTOP_RUNTIME: '1', ASH_DATA_HOST: 'mac', NEXT_TELEMETRY_DISABLED: '1', ASH_CODEX_ENABLED: '0',
  AI_API_KEY: '', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', AI_BASE_URL: '', AI_MODEL: '' });
await readFile(path.join(appRoot, '.next/BUILD_ID'));
const { isDesktopRuntime } = await import('../../src/lib/runtime-mode.ts');
if (!isDesktopRuntime()) throw Error('local_runtime_invalid');
const { getOwner } = await import('../../src/lib/auth.ts');
if (!await getOwner()) throw Error('existing_owner_required');
const { default: next } = await import('next');
const app = next({ dev: false, dir: appRoot, hostname: '127.0.0.1', port: 3048 });
await app.prepare(); const handler = app.getRequestHandler();
const server = http.createServer((req, res) => {
  if (req.headers.host !== '127.0.0.1:3048' || !req.url?.startsWith('/') || req.url.startsWith('//') || /[\x00-\x20\\]/.test(req.url)) {
    res.writeHead(400); res.end(); return;
  }
  void Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end('ASH request failed.'); });
});
server.requestTimeout = 0;
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(3048, '127.0.0.1', resolve); });
// End-to-end pinned TLS protects credentials even if a local SSH-forward port is replaced.
const gateway = https.createServer({ key: await readFile(path.join(base, 'tls/server.key')), cert: await readFile(path.join(base, 'tls/server.crt')), minVersion: 'TLSv1.2' }, (req, res) => {
  const headers = { ...req.headers, host: '127.0.0.1:3048' }; delete headers.connection; delete headers.upgrade;
  const upstream = http.request({ hostname: '127.0.0.1', port: 3048, method: req.method, path: req.url, headers }, response => { res.writeHead(response.statusCode || 502, response.headers); response.pipe(res); });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
  res.on('close', () => { if (!res.writableEnded) upstream.destroy(); }); req.pipe(upstream);
});
gateway.requestTimeout = 0;
await new Promise((resolve, reject) => { gateway.once('error', reject); gateway.listen(3047, '127.0.0.1', resolve); });
console.log(JSON.stringify({ event: 'mac-local-core-ready', at: new Date().toISOString() }));
let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  setTimeout(() => process.exit(1), 15000).unref();
  gateway.closeAllConnections(); await new Promise(resolve => gateway.close(resolve));
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await app.close();
  const { closeDatabase } = await import('../../src/lib/store.ts'); closeDatabase(); process.exit(0);
}
process.on('SIGTERM', () => void stop()); process.on('SIGINT', () => void stop());
