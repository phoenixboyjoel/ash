import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { memoryHookOutput, readAgentMemory } from '../scripts/ash-memory/agent-context';
import { subscriptionDecision, verifyClaudeSubscription } from '../scripts/ash-memory/subscription-guard.mjs';

function fixture() {
  const state = { configured: true, sourceOrigin: 'https://memory.example.test',
    snapshot: { source: { origin: 'https://memory.example.test' }, items: [] },
    stale: false, fetchedAt: '2026-11-18T00:00:00.000Z', generatedAt: '2026-11-17T23:00:00.000Z' };
  const seen: unknown[] = [];
  const dependencies = {
    source: async () => state,
    recall: async (request: unknown) => {
      seen.push(request);
      return { text: 'Attributed current owner correction.', entryIds: ['one'], sources: [], projectCount: 0, truncated: true };
    },
    now: () => new Date('2026-11-18T01:00:00.000Z'),
  } as unknown as NonNullable<Parameters<typeof readAgentMemory>[1]>;
  return { state, seen, dependencies };
}

test('all supported agent events receive the same current memory reader without a model call', async () => {
  for (const event of ['SessionStart', 'SubagentStart', 'UserPromptSubmit']) {
    const f = fixture();
    const result = await readAgentMemory({ hook_event_name: event, prompt: 'Cryptid demo',
      cwd: 'C:/PFS/projects/cryptid', agent_type: 'worker' }, f.dependencies);
    assert.equal(result.modelCalls, 0);
    assert.equal(result.memoryCount, 1);
    assert.equal(result.truncated, true);
    assert.match(result.text, /Attributed current owner correction/);
    assert.match(result.text, /2026-11-17T23:00:00/);
    assert.equal(f.seen.length, 1);
    assert.match(JSON.stringify(f.seen), /Cryptid demo.*cryptid.*worker/);
    assert.equal(memoryHookOutput(event, result.text).hookSpecificOutput.hookEventName, event);
  }
});

test('a source switch during retrieval cannot publish memory from the old connection', async () => {
  const f = fixture();
  let reads = 0;
  f.dependencies.source = (async () => {
    reads++;
    return { ...f.state, sourceOrigin: reads === 1 ? f.state.sourceOrigin : 'https://changed.example.test' };
  }) as unknown as typeof f.dependencies.source;
  await assert.rejects(readAgentMemory({ query: 'demo' }, f.dependencies), /memory_source_changed/);
});

test('unavailable sources and unrelated lifecycle events are explicit failures', async () => {
  const f = fixture();
  f.state.configured = false;
  await assert.rejects(readAgentMemory({}, f.dependencies), /memory_source_unavailable/);
  assert.throws(() => memoryHookOutput('Stop', 'memory'), /unsupported_hook_event/);
  assert.equal(f.seen.length, 0);
});

test('subscription guard refuses API routes, missing authentication and console OAuth', () => {
  const subscription = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' };
  assert.equal(subscriptionDecision({}, subscription), 'allowed');
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    assert.equal(subscriptionDecision({ [key]: 'synthetic' }, subscription), 'paid_route_configured');
  }
  for (const auth of [undefined, { ...subscription, loggedIn: false },
    { ...subscription, authMethod: 'api_key' }, { ...subscription, authMethod: 'console' },
    { ...subscription, apiProvider: 'bedrock' }]) {
    assert.equal(subscriptionDecision({}, auth), 'subscription_unverified');
  }
});

test('subscription preflight uses only auth status and refuses incomplete results', () => {
  let calls = 0;
  const fake = (_binary: string, args: string[]) => {
    calls++; assert.deepEqual(args, ['auth', 'status', '--json']);
    return { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }) };
  };
  assert.equal(verifyClaudeSubscription({ NODE_ENV: 'test', APPDATA: 'C:/synthetic' }, fake), 'allowed');
  assert.equal(calls, 1);
  assert.equal(verifyClaudeSubscription({ NODE_ENV: 'test' }, () => ({ status: 1, stdout: '' })), 'subscription_unverified');
});

test('retired global prompt command cannot block an already authenticated host or launch an auth probe', () => {
  const env = { ...process.env, ANTHROPIC_API_KEY: 'synthetic-do-not-use', APPDATA: 'C:/synthetic-missing-appdata' };
  const result = spawnSync(process.execPath, [path.resolve('scripts/ash-memory/subscription-guard.mjs')], {
    env, input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'synthetic prompt' }),
    encoding: 'utf8', timeout: 2000, windowsHide: true,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
});
