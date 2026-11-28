import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REMOTE = '/Users/joelzachary/.ash/server/current';
const NODE = '/opt/homebrew/bin/node';
const LAN = '192.168.0.244';
const HOST = 'macmini-ai';
export const CENTRAL_REQUEST_LIMIT = 256 * 1024;
export const CENTRAL_RESPONSE_LIMIT = 8 * 1024 * 1024;

/** Only controller-owned fixed settings are accepted; request data is never interpolated into SSH argv. */
export function validateCentralConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || typeof value.enabled !== 'boolean')
    throw new Error('central_config_invalid');
  if (!value.enabled) return null;
  if (typeof value.sshBinary !== 'string' || !/^[a-z]:[\\/]Windows[\\/]System32[\\/]OpenSSH[\\/]ssh\.exe$/i.test(value.sshBinary) ||
      value.sshHost !== HOST || value.lanHost !== LAN || value.remoteRoot !== REMOTE || value.remoteNode !== NODE)
    throw new Error('central_config_invalid');
  // This explicit controller setting affects only central CLI/memory transport.
  // The guardian and application retain their separately validated Windows SSH.
  const memorySshBinary = value.memorySshBinary;
  if (memorySshBinary !== undefined && (typeof memorySshBinary !== 'string' ||
      !/^c:[\\/]Program Files[\\/]Git[\\/]usr[\\/]bin[\\/]ssh\.exe$/i.test(memorySshBinary)))
    throw new Error('central_config_invalid');
  return { version: 1, enabled: true, sshBinary: value.sshBinary,
    ...(memorySshBinary === undefined ? {} : { memorySshBinary }),
    sshHost: HOST, lanHost: LAN, remoteRoot: REMOTE, remoteNode: NODE };
}

/** No override variable or caller-supplied profile path. Invalid installed config fails closed. */
export function readCentralConfig() {
  const settings = path.join(os.homedir(), '.ash-desktop');
  const retirement = path.join(settings, 'mac-server-retired.json');
  const filename = path.join(settings, 'mac-server.json');
  // Migration creates this durable marker independently of the transport config. Merely deleting,
  // disabling or damaging the connection config must never reactivate the retired PC database.
  let retired = false, marker;
  try { marker = lstatSync(retirement); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (marker) {
    if (!marker.isFile() || marker.isSymbolicLink() || marker.size > 32 * 1024) throw new Error('central_retirement_invalid');
    const value = JSON.parse(readFileSync(retirement, 'utf8').replace(/^\uFEFF/, ''));
    if (!value || value.version !== 1 || value.remoteRoot !== REMOTE) throw new Error('central_retirement_invalid');
    retired = true;
  }
  let stat;
  try { stat = lstatSync(filename); }
  catch (error) { if (error.code === 'ENOENT' && !retired) return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024) throw new Error('central_config_invalid');
  const config = validateCentralConfig(JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, '')));
  if (retired && !config) throw new Error('central_config_required');
  return config;
}

const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** @typedef {(file: string, args: string[], options: import('node:child_process').SpawnSyncOptionsWithStringEncoding & {input: string}) => {status: number|null, stdout?: string, error?: Error}} CentralSpawn */
/** One attempt only. Even ambiguous disconnects must never reopen the PC database.
 * @param {any} config
 * @param {any} request
 * @param {CentralSpawn} spawn */
export function invokeCentral(config, request, spawn = spawnSync) {
  const selected = validateCentralConfig(config);
  if (!selected) throw new Error('central_config_disabled');
  const input = JSON.stringify(request);
  if (Buffer.byteLength(input) > CENTRAL_REQUEST_LIMIT) throw new Error('central_input_limit');
  const command = `cd ${quote(REMOTE)} && ${quote(NODE)} --import tsx ${quote(REMOTE + '/scripts/ash-server/central-command.ts')}`;
  const args = ['-T', '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
    '-o', 'ClearAllForwardings=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', `Hostname=${LAN}`, '-o', `HostKeyAlias=${LAN}`, HOST, command];
  const env = { ...process.env };
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'NODE_TLS_REJECT_UNAUTHORIZED', 'SSH_ASKPASS']) delete env[key];
  const result = spawn(selected.memorySshBinary ?? selected.sshBinary, args, { input, encoding: 'utf8', env, windowsHide: true,
    timeout: request.kind === 'context' ? 15_000 : 60_000, maxBuffer: request.kind === 'context' ? 256 * 1024 : CENTRAL_RESPONSE_LIMIT });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') throw new Error('central_unavailable');
  const response = JSON.parse(result.stdout);
  if (!response || ![0, 1, 2].includes(response.code) || typeof response.stdout !== 'string' || typeof response.stderr !== 'string')
    throw new Error('central_response_invalid');
  return response;
}
