import test from 'node:test';
import assert from 'node:assert/strict';
import { modelTransportLaunch } from '../src/lib/ash-mac-transport';
import { createLocalAssistant } from '../src/lib/ash-local-assistant';
test('Mac server chooses only its fixed local relay and rejects invalid transport settings', () => {
  const launch = modelTransportLaunch({ NODE_ENV: 'test', ASH_MODEL_TRANSPORT: 'local' }, 'darwin');
  assert.equal(launch.binary, '/usr/bin/python3'); assert.equal(launch.args.length, 1); assert.match(launch.args[0], /local-assistant[\\/]relay\.py$/);
  assert.throws(() => modelTransportLaunch({ NODE_ENV: 'test', ASH_MODEL_TRANSPORT: 'local' }, 'win32'));
  assert.throws(() => modelTransportLaunch({ NODE_ENV: 'test', ASH_MODEL_TRANSPORT: 'paid' }, 'darwin'));
});
test('Stop propagates to a pending remote PC read without starting another action', async () => {
  const previous = process.env.ASH_PC_WORKER_URL; process.env.ASH_PC_WORKER_URL = 'http://127.0.0.1:3051';
  const controller = new AbortController(); let seen: AbortSignal | undefined; let started!: () => void;
  const pending = new Promise<void>(resolve => started = resolve);
  try {
    const assistant = createLocalAssistant({ request: async () => ({ version: 1, local: true, model: 'qwen3.5:9b', done: true,
      message: { role: 'assistant', content: '', tool_calls: [{ id: 'read', function: { name: 'ash_pc_read', arguments: { operation: 'read', path: 'C:/PFS/AGENTS.md' } } }] } }),
      remoteRead: async (_input, signal) => { seen = signal; started(); return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(Error('stopped')), { once: true })); } });
    const result = assistant.run({ prompt: 'read a PC file', signal: controller.signal }); await pending; controller.abort();
    assert.equal((await result).status, 'interrupted'); assert.equal(seen, controller.signal);
  } finally { if (previous === undefined) delete process.env.ASH_PC_WORKER_URL; else process.env.ASH_PC_WORKER_URL = previous; }
});
