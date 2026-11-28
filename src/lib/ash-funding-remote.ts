import { spawnSync } from 'node:child_process';
import { readCentralConfig } from '../../scripts/ash-server/central-client.mjs';

/** Fixed operator RPC only; never an HTTP route or request-selected executable/path. */
export function centralFunding<T>(operation: 'envelope' | 'base' | 'view' | 'protected' | 'save', input: unknown = null): T {
  const config = readCentralConfig(); if (!config) throw new Error('Central funding server is not configured.');
  const payload = JSON.stringify({ operation, input });
  if (Buffer.byteLength(payload) > 4_500_000) throw new Error('Funding request is too large.');
  const command = "cd '/Users/joelzachary/.ash/server/current' && '/opt/homebrew/bin/node' --import tsx '/Users/joelzachary/.ash/server/current/scripts/ash-server/funding-command.ts'";
  const reply = spawnSync(config.sshBinary, ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes',
    '-o', 'ConnectTimeout=5', '-o', 'Hostname=192.168.0.244', '-o', 'HostKeyAlias=192.168.0.244', 'macmini-ai', command],
  { input: payload, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 9_000_000 });
  if (reply.error || reply.status !== 0) throw new Error('Central funding server is unavailable. No PC snapshot was used.');
  const response = JSON.parse(reply.stdout);
  if (response.ok !== true) throw Object.assign(new Error('The central funding operation was not confirmed. Reread the current snapshot before retrying.'), { status: response.status ?? 503 });
  return response.result as T;
}
