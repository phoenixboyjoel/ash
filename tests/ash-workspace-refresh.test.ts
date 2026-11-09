import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAshWorkspaceChangeObserver, notifyAshWorkspaceChanged, watchAshWorkspaceRefresh } from '../src/lib/ash-workspace-refresh';

const activity = { id: 'tool', type: 'dynamicToolCall', title: 'Working', status: 'completed' as const };
const reply = (requestId: string, status = 'running', activities = [activity]) => ({ id: `saved-${requestId}`, requestId, role: 'assistant', status, activity: activities });
const wait = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
class Visibility extends EventTarget { visibilityState = 'visible'; }

test('chat observer ignores initial history, repeated reads and stream-to-saved identity changes', () => {
  const observe = createAshWorkspaceChangeObserver();
  assert.equal(observe([reply('old', 'completed')]), false);
  assert.equal(observe([reply('old', 'completed'), reply('new', 'running', [])]), false);
  assert.equal(observe([reply('old', 'completed'), { ...reply('new'), id: 'streaming-new' }]), true);
  assert.equal(observe([reply('old', 'completed'), reply('new')]), false);
  assert.equal(observe([reply('old', 'completed'), reply('new', 'completed')]), true);
  assert.equal(observe([reply('old', 'completed'), reply('new', 'completed')]), false);
});

test('failed tool is not a completed mutation, but terminal failed/stopped turns refresh partial work', () => {
  const observe = createAshWorkspaceChangeObserver(); observe([]);
  assert.equal(observe([{ ...reply('one'), activity: [{ ...activity, status: 'failed' }] }]), false);
  assert.equal(observe([reply('one', 'failed', [])]), true);
  assert.equal(observe([reply('one', 'failed', []), reply('two', 'interrupted', [])]), true);
});

test('workspace refresh matches source, coalesces bursts and does not create a reload loop', async () => {
  const target = new EventTarget(), visibility = new Visibility(); let reads = 0;
  const stop = watchAshWorkspaceRefresh('https://one.test', async () => { reads++; }, { target, visibility, delayMs: 2 });
  notifyAshWorkspaceChanged('https://other.test', target); await wait(); assert.equal(reads, 0);
  for (let i = 0; i < 8; i++) notifyAshWorkspaceChanged('https://one.test', target);
  await wait(); assert.equal(reads, 1); await wait(); assert.equal(reads, 1);
  stop(); notifyAshWorkspaceChanged('https://one.test', target); await wait(); assert.equal(reads, 1);
});

test('refresh waits for visibility and an existing save, then performs a trailing read after in-flight changes', async () => {
  const target = new EventTarget(), visibility = new Visibility(); visibility.visibilityState = 'hidden';
  let reads = 0, paused = true, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stop = watchAshWorkspaceRefresh('local', async () => { reads++; if (reads === 1) await gate; }, { target, visibility, delayMs: 2, paused: () => paused });
  try {
    notifyAshWorkspaceChanged('local', target); await wait(); assert.equal(reads, 0);
    visibility.visibilityState = 'visible'; visibility.dispatchEvent(new Event('visibilitychange')); await wait(); assert.equal(reads, 0);
    paused = false; await wait(); assert.equal(reads, 1);
    for (let i = 0; i < 5; i++) notifyAshWorkspaceChanged('local', target);
    await wait(); assert.equal(reads, 1); release(); await wait(); assert.equal(reads, 2);
    await wait(); assert.equal(reads, 2);
  } finally { release(); stop(); }
});
