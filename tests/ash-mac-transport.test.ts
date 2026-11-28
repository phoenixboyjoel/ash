import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createMacModelTransport } from '../src/lib/ash-mac-transport';

const environment = { NODE_ENV: 'development', APP_URL: 'http://127.0.0.1:3048',
  ASH_MAC_MEMORY_SOURCE_ORIGIN: 'https://synthetic.example', ASH_MAC_MEMORY_INSTALLATION_ID: '11111111-1111-4111-8111-111111111111',
  ASH_MAC_SSH_BINARY: process.execPath } as NodeJS.ProcessEnv;
function fake(reply: unknown, hang = false) {
  const child: any = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; return true; };
  let input = ''; child.stdin.on('data', (b: Buffer) => { input += b; });
  child.stdin.on('finish', () => { if (!hang) setImmediate(() => {
    child.stdout.write(JSON.stringify(reply)); child.emit('close', 0);
  }); });
  return { child, input: () => JSON.parse(input) };
}

test('Mac transport pins SSH, relay and local model without an external inference endpoint', async () => {
  const f = fake({ version: 1, local: true, model: 'qwen3.5:9b', available: true, capabilities: ['completion', 'tools'] });
  let argumentsSeen: string[] = [];
  const transport = createMacModelTransport({ env: () => environment, launch: (_binary, args) => { argumentsSeen = args; return f.child; } });
  const result = await transport('status', {});
  assert.equal(result.local, true);
  assert.ok(argumentsSeen.includes('StrictHostKeyChecking=yes'));
  assert.deepEqual(argumentsSeen.slice(-2), ['macmini-ai', '/usr/bin/python3 /Users/joelzachary/.ash/local-assistant/relay.py']);
  assert.deepEqual(f.input(), { version: 1, operation: 'status' });
});

test('remote or wrong-model responses are refused, not silently retried elsewhere', async () => {
  for (const response of [{ version: 1, local: false, model: 'qwen3.5:9b' },
    { version: 1, local: true, model: 'cloud-model' }, { version: 1, error: 'local_model_unavailable' }]) {
    const f = fake(response); let starts = 0;
    const transport = createMacModelTransport({ env: () => environment, launch: () => { starts++; return f.child; } });
    await assert.rejects(transport('status', {})); assert.equal(starts, 1);
  }
});

test('abort closes the transport and never starts fallback inference', async () => {
  const f = fake({}, true); const controller = new AbortController();
  const transport = createMacModelTransport({ env: () => environment, launch: () => f.child });
  const promise = transport('chat', { messages: [] }, controller.signal);
  controller.abort(); await assert.rejects(promise); assert.equal(f.child.killed, true);
});
