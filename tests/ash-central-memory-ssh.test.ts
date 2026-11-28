import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invokeCentral, validateCentralConfig } from '../scripts/ash-server/central-client.mjs';
const config = { version: 1, enabled: true, sshBinary: 'C:/Windows/System32/OpenSSH/ssh.exe', sshHost: 'macmini-ai', lanHost: '192.168.0.244', remoteRoot: '/Users/joelzachary/.ash/server/current', remoteNode: '/opt/homebrew/bin/node' };
const gitSsh = 'C:/Program Files/Git/usr/bin/ssh.exe';
const success = { status: 0, stdout: JSON.stringify({ code: 0, stdout: '{"available":true,"modelCalls":0}', stderr: '' }) };

test('explicit fixed memory SSH launches Git SSH while retaining Windows guardian configuration', () => {
  const configured = { ...config, memorySshBinary: gitSsh };
  const selected = validateCentralConfig(configured);
  assert.ok(selected);
  assert.equal(selected.sshBinary, config.sshBinary);
  let calls = 0;
  const response = invokeCentral(configured, { kind: 'context', mode: 'context', input: { query: 'synthetic transport' } }, (file, args, options) => {
    calls++; assert.equal(file, gitSsh);
    assert.ok(args.includes('StrictHostKeyChecking=yes')); assert.ok(args.includes('BatchMode=yes'));
    assert.ok(args.includes('Hostname=192.168.0.244')); assert.ok(args.includes('HostKeyAlias=192.168.0.244'));
    assert.ok(args.includes('ClearAllForwardings=yes')); assert.ok(args.includes('macmini-ai'));
    assert.equal(options.timeout, 15000); assert.equal(options.windowsHide, true);
    assert.equal(options.maxBuffer, 256 * 1024);
    return success;
  });
  assert.equal(calls, 1); assert.deepEqual(JSON.parse(response.stdout), { available: true, modelCalls: 0 });
});

test('memory SSH cannot select an arbitrary executable or change the app guardian binary', () => {
  for (const memorySshBinary of ['ssh.exe', 'C:/Temp/ssh.exe', 'D:/Program Files/Git/usr/bin/ssh.exe', 'C:/Program Files/Git/usr/bin/../bin/ssh.exe', 'C:/Program Files/Git/usr/bin/ssh.exe --help', '', null, 7]) {
    assert.throws(() => validateCentralConfig({ ...config, memorySshBinary }), /central_config_invalid/);
  }
  assert.throws(() => validateCentralConfig({ ...config, sshBinary: gitSsh, memorySshBinary: gitSsh }), /central_config_invalid/);
});

test('legacy configured transport stays on Windows SSH without an explicit memory binary', () => {
  invokeCentral(config, { kind: 'context', input: {} }, (file) => { assert.equal(file, config.sshBinary); return success; });
});

test('memory SSH failure makes one attempt and never falls back to another binary or the retired PC', () => {
  let calls = 0;
  assert.throws(() => invokeCentral({ ...config, memorySshBinary: gitSsh }, { kind: 'context', input: {} }, file => {
    calls++; assert.equal(file, gitSsh); return { status: 255, stdout: '' };
  }), /central_unavailable/);
  assert.equal(calls, 1);
});

test('explicit memory SSH still rejects host, root, runner and LAN overrides', () => {
  for (const override of [{ sshHost: 'elsewhere' }, { lanHost: '127.0.0.1' }, { remoteRoot: '/tmp' }, { remoteNode: '/bin/sh' }]) {
    assert.throws(() => validateCentralConfig({ ...config, memorySshBinary: gitSsh, ...override }), /central_config_invalid/);
  }
});
