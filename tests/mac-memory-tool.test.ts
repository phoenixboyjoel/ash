import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import plugin, { backgroundLookupContext, createBackgroundLookupTool, createBackgroundPromptBuild, LOOKUP_TOOL_NAME } from '../scripts/mac-memory/index.mjs';

const trusted = () => ({ agentId: 'main', sessionKey: 'agent:main:cron:sample:run:sample-run', messageChannel: 'internal' });

test('lookup factory exposes private recall only to scoped main cron work', () => {
  assert.equal(backgroundLookupContext(trusted())?.trigger, 'cron');
  assert.equal(backgroundLookupContext({ ...trusted(), senderIsOwner: false })?.trigger, 'cron');
  for (const context of [null, {}, { ...trusted(), agentId: 'other' }, { ...trusted(), sessionKey: 'agent:main:main' },
    { ...trusted(), sessionKey: 'agent:main:cron:sample:group:x' }, { ...trusted(), senderIsOwner: false, messageChannel: 'slack' },
    { ...trusted(), messageChannel: 'slack' }, { ...trusted(), deliveryContext: { channel: 'discord' } },
    { ...trusted(), deliveryContext: { to: 'external' } }, { ...trusted(), deliveryContext: { accountId: 'external' } },
    { ...trusted(), deliveryContext: { threadId: 'shared' } }, { ...trusted(), deliveryContext: [] }]) {
    assert.equal(createBackgroundLookupTool(context), null);
  }
});

test('lookup execution rechecks trusted routing and never trusts scope supplied as an argument', async () => {
  const context: any = trusted(); let reads = 0;
  const tool = createBackgroundLookupTool(context, { lookup: async (input: any, scope: any) => {
    reads++; assert.equal(scope.trigger, 'cron'); assert.equal(scope.sessionKey, trusted().sessionKey);
    assert.deepEqual(input, { query: 'plan' });
    return { status: 'unavailable', warning: 'Synthetic reference', records: [], coverage: { partial: true, returned: { projects: 0, entries: 0, discussions: 0 } } };
  } });
  assert.ok(tool);
  const result = await tool.execute('call', { query: 'plan' });
  assert.equal(JSON.parse(result.content[0].text).status, 'unavailable');
  context.messageChannel = 'slack';
  const denied = await tool.execute('second', { query: 'plan', sessionKey: trusted().sessionKey });
  assert.equal(JSON.parse(denied.content[0].text).status, 'ineligible_context');
  assert.equal(reads, 1);
});

test('plugin contract and registered tool match; guidance does not instruct unrelated work to invent relevance', async () => {
  let factory: any; let names: string[] = []; let hook: any;
  plugin.register({ on(name: string, callback: any) { assert.equal(name, 'before_prompt_build'); hook = callback; },
    registerTool(callback: any, options: any) { factory = callback; names = options.names; } });
  const manifest = JSON.parse(readFileSync('scripts/mac-memory/openclaw.plugin.json', 'utf8'));
  assert.deepEqual(manifest.contracts.tools, [LOOKUP_TOOL_NAME]);
  // The installed runtime filters against the base profile before applying a job's tool cap.
  assert.deepEqual(manifest.toolMetadata[LOOKUP_TOOL_NAME].profiles, ['coding']);
  assert.deepEqual(names, [LOOKUP_TOOL_NAME]);
  assert.equal(factory(trusted()).name, LOOKUP_TOOL_NAME);
  assert.equal(typeof hook, 'function');
  const build = createBackgroundPromptBuild({ root: 'missing-synthetic-context-directory' });
  const result = await build({ prompt: 'Review projects' }, { agentId: 'main', sessionKey: trusted().sessionKey, trigger: 'cron' });
  assert.ok(result);
  assert.match(result.prependContext, /shared memory unavailable/);
  assert.match(result.prependContext, /consult ash_shared_context_lookup/);
  assert.match(result.prependContext, /do not force project work/);
  const ordinary = await build({ prompt: 'Review projects' }, { agentId: 'main', sessionKey: 'agent:main:main', trigger: 'user', channel: 'webchat' });
  assert.ok(ordinary);
  assert.doesNotMatch(ordinary.prependContext, /ASH background context workflow/);
  assert.equal(await build({}, { agentId: 'other', trigger: 'cron', sessionKey: trusted().sessionKey }), undefined);
});
