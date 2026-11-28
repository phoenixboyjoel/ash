'use strict';
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { timingSafeEqual, X509Certificate } = require('node:crypto');
const { checkServerIdentity } = require('node:tls');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a) && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function readRemoteConfiguration(filename = path.join(os.homedir(), '.ash-desktop', 'mac-server.json')) {
  let bytes;
  try { const stat = fs.lstatSync(filename); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) throw Error(); bytes = fs.readFileSync(filename); }
  catch (error) { if (error.code === 'ENOENT' && !fs.existsSync(path.join(path.dirname(filename), 'mac-server-retired.json'))) return null; throw Error('remote_configuration_invalid'); }
  let value; try { value = JSON.parse(bytes); } catch { throw Error('remote_configuration_invalid'); }
  if (value.enabled === false && !fs.existsSync(path.join(path.dirname(filename), 'mac-server-retired.json'))) return null;
  if (value.version !== 1 || value.enabled !== true || !/^[a-f0-9]{64}$/.test(value.serverAccessToken || '') ||
      !/^[a-f0-9]{64}$/.test(value.serverLaunchToken || '') || value.serverAccessToken === value.serverLaunchToken || value.localTunnelPort !== 3050 ||
      typeof value.serverCertificate !== 'string' || value.serverCertificate.length > 8192 || !value.serverCertificate.includes('BEGIN CERTIFICATE'))
    throw Error('remote_configuration_invalid');
  return value;
}

function createRemoteProxy(configuration, env = process.env, upstreamPort = 3050) {
  const pinnedLeaf = new X509Certificate(configuration.serverCertificate).raw;
  if (!equal(env.ASH_DESKTOP_ACCESS_TOKEN, env.ASH_DESKTOP_ACCESS_TOKEN) || !equal(env.ASH_DESKTOP_LAUNCH_TOKEN, env.ASH_DESKTOP_LAUNCH_TOKEN) ||
      env.ASH_DESKTOP_ACCESS_TOKEN === env.ASH_DESKTOP_LAUNCH_TOKEN) throw Error('client_capability_invalid');
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    if (request.headers.host !== '127.0.0.1:3048' || !request.url?.startsWith('/') || request.url.startsWith('//') || /[\x00-\x20\\]/.test(request.url) || ['CONNECT', 'TRACE'].includes(request.method)) {
      response.writeHead(400); response.end(); return;
    }
    const headers = { ...request.headers, host: '127.0.0.1:3048' };
    delete headers.connection; delete headers.upgrade; delete headers['x-ash-desktop-access']; delete headers['x-ash-desktop-token'];
    if (equal(request.headers['x-ash-desktop-access'], env.ASH_DESKTOP_ACCESS_TOKEN) &&
        (!request.headers.origin || request.headers.origin === 'http://127.0.0.1:3048') && request.headers['sec-fetch-site'] !== 'cross-site') headers['x-ash-desktop-access'] = configuration.serverAccessToken;
    const readiness = request.method === 'GET' && request.url === '/api/desktop/ready';
    if (readiness) {
      if (!equal(request.headers['x-ash-desktop-token'], env.ASH_DESKTOP_LAUNCH_TOKEN)) { response.writeHead(404); response.end(); return; }
      headers['x-ash-desktop-token'] = configuration.serverLaunchToken;
    }
    const upstream = https.request({ hostname: '127.0.0.1', port: upstreamPort, servername: 'ash-local-core', ca: configuration.serverCertificate, agent: false,
      checkServerIdentity: (name, peer) => checkServerIdentity(name, peer) ?? (peer.raw?.equals(pinnedLeaf) ? undefined : new Error('Mac server identity mismatch')),
      rejectUnauthorized: true, minVersion: 'TLSv1.2', path: request.url, method: request.method, headers }, remote => {
      if (readiness) {
        let text = '';
        remote.on('data', chunk => { text += chunk; if (text.length > 4096) upstream.destroy(); });
        remote.on('end', () => {
          try {
            const result = JSON.parse(text);
            if (remote.statusCode !== 200 || result.ready !== true || result.app !== 'ash-desktop' || !equal(result.launchToken, configuration.serverLaunchToken)) throw Error();
            response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            response.end(JSON.stringify({ ready: true, app: 'ash-desktop', launchToken: env.ASH_DESKTOP_LAUNCH_TOKEN }));
          } catch { if (!response.headersSent) response.writeHead(503); response.end(); }
        });
      } else { response.writeHead(remote.statusCode || 502, remote.headers); remote.pipe(response); }
    });
    const handshake = setTimeout(() => upstream.destroy(), 10000);
    upstream.on('socket', socket => { if (!socket.secureConnecting && socket.authorized) clearTimeout(handshake); else socket.once('secureConnect', () => clearTimeout(handshake)); });
    upstream.on('close', () => clearTimeout(handshake));
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(503, { 'Cache-Control': 'no-store' }); response.end('The Mac ASH server is unavailable. No local workspace was started.'); });
    response.on('close', () => { if (!response.writableEnded) upstream.destroy(); });
    request.pipe(upstream);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  return { server, async close() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); } };
}

module.exports = { readRemoteConfiguration, createRemoteProxy };
function remoteClientProfile(config, environment = process.env) {
  const directory = config.workingDirectory;
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || /onedrive|[\x00-\x1f]/i.test(directory) ||
      !fs.statSync(directory).isDirectory() || fs.realpathSync.native(directory).toLowerCase() !== path.resolve(directory).toLowerCase()) throw Error('remote_workspace_invalid');
  const personalEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT'])
    if (typeof environment[key] === 'string') personalEnv[key] = environment[key];
  return { profile: { version: 1, workingDirectory: directory }, personalEnv };
}
module.exports.remoteClientProfile = remoteClientProfile;
