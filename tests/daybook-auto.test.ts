import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDaybookAutoWorker, DAYBOOK_AUTO_TICK_MS } from '../src/lib/daybook-auto';

test('worker starts immediately once, uses a background timer and stops future work cleanly', async () => {
  let calls = 0; let timers = 0; let unrefs = 0; let cleared = 0; let scheduled!: () => void;
  const worker = createDaybookAutoWorker({ enabled: () => true, tick: async () => { calls++; },
    schedule: (callback, milliseconds) => { timers++; scheduled = callback; assert.equal(milliseconds, DAYBOOK_AUTO_TICK_MS); return { unref: () => { unrefs++; } }; },
    clear: () => { cleared++; } });
  worker.start(); worker.start(); await worker.runNow();
  assert.equal(calls, 1); assert.equal(timers, 1); assert.equal(unrefs, 1);
  scheduled(); await worker.runNow(); assert.equal(calls, 2);
  worker.stop(); scheduled(); await worker.runNow(); assert.equal(calls, 2); assert.equal(cleared, 1);
});

test('worker skips overlapping ticks, catches private errors and continues later ticks', async () => {
  let calls = 0; let errors = 0; let finish!: () => void;
  const worker = createDaybookAutoWorker({ enabled: () => true, tick: async () => { calls++; if (calls === 1) await new Promise<void>(resolve => { finish = resolve; }); else if (calls === 2) throw new Error('Private diagnostic'); }, onError: () => { errors++; } });
  const first = worker.runNow(); const second = worker.runNow(); assert.equal(calls, 1);
  finish(); await first; await second;
  await worker.runNow(); assert.equal(errors, 1);
  await worker.runNow(); assert.equal(calls, 3); worker.stop();
});

test('disabled worker neither schedules nor performs work, and an enabled worker honors later disabling', async () => {
  let enabled = false; let calls = 0; let timers = 0;
  const worker = createDaybookAutoWorker({ enabled: () => enabled, tick: async () => { calls++; }, schedule: () => { timers++; return {}; }, clear: () => {} });
  worker.start(); await worker.runNow(); assert.equal(timers, 0); assert.equal(calls, 0);
  enabled = true; worker.start(); await worker.runNow(); assert.equal(calls, 1); assert.equal(timers, 1);
  enabled = false; await worker.runNow(); assert.equal(calls, 1); worker.stop();
});
