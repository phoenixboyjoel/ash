const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { readRemoteConfiguration, createRemoteProxy } = require('./remote-backend.cjs');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const fixture = name => require('node:fs').readFileSync(path.join(__dirname, '../tests/fixtures/ash-lan-tls', name), 'utf8');
const config = { version: 1, enabled: true, localTunnelPort: 3050, serverAccessToken: 'a'.repeat(64), serverLaunchToken: 'b'.repeat(64), serverCertificate: fixture('gateway.crt') };
const env = { ASH_DESKTOP_ACCESS_TOKEN: 'c'.repeat(64), ASH_DESKTOP_LAUNCH_TOKEN: 'd'.repeat(64) };
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const request = (port, route, headers = {}) => new Promise((resolve, reject) => {
  const r = http.get({ hostname: '127.0.0.1', port, path: route, headers: { host: '127.0.0.1:3048', ...headers } }, response => {
    let text = ''; response.on('data', c => text += c); response.on('end', () => resolve({ status: response.statusCode, text }));
  }); r.on('error', reject);
});
test('remote configuration fails closed and does not treat corrupt config as a local workspace', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ash-remote-test-'));
  try {
    const f = path.join(dir, 'connection.json'); assert.equal(readRemoteConfiguration(f), null);
    await writeFile(f, '{'); assert.throws(() => readRemoteConfiguration(f), /remote_configuration_invalid/);
    await writeFile(f, JSON.stringify({ ...config, serverAccessToken: config.serverLaunchToken })); assert.throws(() => readRemoteConfiguration(f));
    await writeFile(f, JSON.stringify(config)); assert.deepEqual(readRemoteConfiguration(f), config);
  } finally { await rm(dir, { recursive: true }); }
});
test('remote shell profile uses a trusted working folder without loading a retired profile or database', async () => {
  const { remoteClientProfile } = require('./remote-backend.cjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ash-client-test-'));
  try {
    const result = remoteClientProfile({ ...config, workingDirectory: dir, environmentModule: path.join(dir, 'poisoned-nonexistent.mjs') }, { PATH: 'safe', OPENAI_API_KEY: 'exclude' });
    assert.equal(result.profile.workingDirectory, dir); assert.equal(result.personalEnv.DATABASE_URL, undefined); assert.equal(result.personalEnv.OPENAI_API_KEY, undefined);
    const source = require('node:fs').readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
    assert.match(source, /remoteConfiguration \? remoteClientProfile\(remoteConfiguration\) : await readOwnerProfile\(\)/);
  } finally { await rm(dir, { recursive: true }); }
});
test('proxy translates only launch-scoped native capabilities, strips others, and leaves server running when closed', async () => {
  const upstream = https.createServer({ key: fixture('gateway.key'), cert: fixture('gateway.crt') }, (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/desktop/ready') res.end(JSON.stringify({ ready: true, app: 'ash-desktop', launchToken: req.headers['x-ash-desktop-token'] }));
    else res.end(JSON.stringify({ allowed: req.headers['x-ash-desktop-access'] === config.serverAccessToken }));
  });
  const upstreamPort = await listen(upstream), proxy = createRemoteProxy(config, env, upstreamPort), port = await listen(proxy.server);
  try {
    assert.equal((await request(port, '/api/desktop/ready')).status, 404);
    const ready = await request(port, '/api/desktop/ready', { 'x-ash-desktop-token': env.ASH_DESKTOP_LAUNCH_TOKEN });
    assert.equal(ready.status, 200); assert.equal(JSON.parse(ready.text).launchToken, env.ASH_DESKTOP_LAUNCH_TOKEN); assert.ok(!ready.text.includes(config.serverLaunchToken));
    assert.equal(JSON.parse((await request(port, '/api/test', { 'x-ash-desktop-access': env.ASH_DESKTOP_ACCESS_TOKEN })).text).allowed, true);
    assert.equal(JSON.parse((await request(port, '/api/test', { 'x-ash-desktop-access': config.serverAccessToken })).text).allowed, false);
    assert.equal(JSON.parse((await request(port, '/api/test', { 'x-ash-desktop-access': env.ASH_DESKTOP_ACCESS_TOKEN, origin: 'https://evil.invalid' })).text).allowed, false);
    assert.equal((await request(port, '/', { host: 'evil.invalid' })).status, 400);
  } finally { await proxy.close(); assert.equal(upstream.listening, true); await new Promise(r => upstream.close(r)); }
});
test('a replacement loopback listener cannot receive persistent Mac credentials', async () => {
  let received = 0;
  const impostor = https.createServer({ key: fixture('worker.key'), cert: fixture('worker.crt') }, (_req, res) => { received++; res.end('{}'); });
  const upstreamPort = await listen(impostor), proxy = createRemoteProxy(config, env, upstreamPort), port = await listen(proxy.server);
  try {
    const result = await request(port, '/api/test', { 'x-ash-desktop-access': env.ASH_DESKTOP_ACCESS_TOKEN });
    assert.equal(result.status, 503); assert.equal(received, 0);
  } finally { await proxy.close(); await new Promise(r => impostor.close(r)); }
});
