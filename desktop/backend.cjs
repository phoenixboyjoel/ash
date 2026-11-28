'use strict';

// Private IPC ties this server's lifetime to the desktop app that launched it.
const fs = require('node:fs');
const path = require('node:path');
let stopping = false;

function stop() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 12_000).unref();
  if (process.listenerCount('SIGTERM')) process.emit('SIGTERM', 'SIGTERM');
  else process.exit(0);
}

process.on('message', message => { if (message?.type === 'ash-desktop-shutdown') stop(); });
process.on('disconnect', stop);
process.on('uncaughtException', () => process.exit(1));
process.on('unhandledRejection', () => process.exit(1));

try {
  const entry = process.argv[2];
  if (process.argv.length !== 3 || !process.connected || !path.isAbsolute(entry) || path.basename(entry) !== 'server.js'
    || !fs.statSync(entry).isFile() || process.env.ASH_DESKTOP_RUNTIME !== '1'
    || process.env.APP_URL !== 'http://127.0.0.1:3048' || process.env.HOSTNAME !== '127.0.0.1' || process.env.PORT !== '3048'
    || !/^[a-f\d]{64}$/.test(process.env.ASH_DESKTOP_LAUNCH_TOKEN || '')) process.exit(1);
  const { readRemoteConfiguration, createRemoteProxy } = require('./remote-backend.cjs');
  const remote = readRemoteConfiguration();
  if (remote) {
    const proxy = createRemoteProxy(remote);
    proxy.server.on('error', () => process.exit(1));
    proxy.server.listen(3048, '127.0.0.1');
    process.on('SIGTERM', () => { void proxy.close().finally(() => process.exit(0)); });
  } else require(entry);
} catch { process.exit(1); }
