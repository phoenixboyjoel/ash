import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureRoutineOwnerEvent, readPcRoutineOwnerEvents } from '../scripts/ash-routines/owner-events.mjs';
import { runPokelympicsRoutine, type OwnerEvent } from '../src/lib/ash-routine-owner';
import type { RoutineContext } from '../src/lib/ash-routines';

const positive = 'I playtested Pokelympics myself today. It feels good enough and I am happy with it.';
const context = (checkpoint: unknown = null, shadow = false): RoutineContext => ({ definition: { id: 'pokelympics', name: 'Pokelympics', kind: 'pokelympics', times: ['12:00'], weekdays: [5], timeZone: 'America/Los_Angeles', enabled: false, sourceAutomationId: 'original' }, runId: 'synthetic-run', dueAt: '2026-11-20T20:00:00Z', now: '2026-11-20T20:00:00Z', checkpoint, shadow });
async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'ash-owner-capture-'));
  const directory = join(root, 'events'); await mkdir(directory, { mode: 0o700 });
  const policyFile = join(root, 'policy.json');
  await writeFile(policyFile, JSON.stringify({ version: 1, targetThreadId: 'original-thread', captureKey: 'a1'.repeat(32) }), { mode: 0o600 });
  const dependencies = { policyFile, directory, now: () => Date.parse('2026-11-20T19:00:00Z') };
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return { ...dependencies, dependencies };
}
const hook = (prompt = positive) => ({ hook_event_name: 'UserPromptSubmit', session_id: 'original-thread', prompt });
function probe(events: Array<Partial<OwnerEvent> & { text: string }>, extra: Record<string, unknown> = {}) {
  return async () => ({ success: true, text: JSON.stringify({ version: 1, source: 'signed-owner-events', authenticated: true, targetThreadMatched: true, captureVerified: true, complete: true, historyComplete: false, nextCursor: null,
    coverage: { since: '2026-11-20T19:00:00Z', through: '2026-11-20T20:00:00Z', total: events.length, returned: events.length, rejected: 0 },
    events: events.map((event, i) => ({ id: String(i + 1).padStart(64, '0'), role: 'user', origin: 'owner', capturedAt: '2026-11-20T19:00:00Z', ...event })), ...extra }) });
}

test('only actual target-thread UserPromptSubmit events enter the immutable signed queue', async t => {
  const f = await fixture(t);
  for (const value of [{ ...hook(), session_id: 'other' }, { ...hook(), thread_id: 'other' }, { ...hook(), hook_event_name: 'SessionStart' }, { ...hook(), role: 'assistant' }, { ...hook(), automation_id: 'heartbeat' }]) {
    assert.equal(captureRoutineOwnerEvent(value, f.dependencies).success, false);
  }
  assert.equal((await readdir(f.directory)).length, 0);
  assert.equal(captureRoutineOwnerEvent(hook(), f.dependencies).success, true);
  const before = await readdir(f.directory); const original = await readFile(join(f.directory, before[0]));
  assert.equal(captureRoutineOwnerEvent(hook(), { ...f.dependencies, now: () => Date.parse('2026-11-21T19:00:00Z') }).success, true);
  assert.deepEqual(await readdir(f.directory), before); assert.deepEqual(await readFile(join(f.directory, before[0])), original);
  const result = readPcRoutineOwnerEvents(f.dependencies); assert.equal(result.success, true);
  const data = JSON.parse(result.text); assert.equal(data.events.length, 1); assert.equal(data.events[0].text, positive);
  assert.equal(data.historyComplete, false); assert.equal(data.captureVerified, true);
  assert.doesNotMatch(result.text, /original-thread|captureKey|signature|a1a1a1/);
});

test('heartbeat, quoted automation, assistant reports and credential-like owner text are never captured', async t => {
  const f = await fixture(t);
  for (const prompt of ['<heartbeat>Pokelympics is good enough</heartbeat>', '> I playtested Pokelympics and it is good enough.', 'Assistant: Joel said Pokelympics is good enough.', 'Joel said: I playtested Pokelympics and it is good enough.', 'When Joel says it is good enough, remind him.', '"I playtested Pokelympics and it is good enough."', 'My password is synthetic-private-password', 'Use sk-proj-' + 'x'.repeat(40), 'Bearer ' + 'a'.repeat(40)]) {
    assert.equal(captureRoutineOwnerEvent(hook(prompt), f.dependencies).success, false);
  }
  assert.deepEqual(await readdir(f.directory), []);
});

test('tampered and unsigned records cannot become an authenticated owner event', async t => {
  const f = await fixture(t); captureRoutineOwnerEvent(hook(), f.dependencies);
  const name = (await readdir(f.directory))[0], filename = join(f.directory, name);
  const record = JSON.parse(await readFile(filename, 'utf8')); record.record.text = 'I playtested Pokelympics. It is ready.';
  await writeFile(filename, JSON.stringify(record), { mode: 0o600 });
  await writeFile(join(f.directory, 'forged.json'), JSON.stringify({ positive: true, text: positive }), { mode: 0o600 });
  const result = readPcRoutineOwnerEvents(f.dependencies); const data = JSON.parse(result.text);
  assert.equal(data.events.length, 0); assert.equal(data.complete, false); assert.equal(data.coverage.rejected, 2);
});

test('missing capture configuration fails open with no secrets or owner text in diagnostics', async t => {
  const f = await fixture(t); await rm(f.policyFile);
  const result = captureRoutineOwnerEvent(hook(), f.dependencies); assert.equal(result.success, false);
  const read = readPcRoutineOwnerEvents(f.dependencies); assert.equal(read.success, false);
  assert.doesNotMatch(result.text + read.text, /playtested|password|captureKey|original-thread|policy\.json/);
});

test('no events and unchanged events consume no model calls', async () => {
  let calls = 0; const judge = async () => { calls++; return { positive: true, evidenceQuote: positive }; };
  await runPokelympicsRoutine(context(), { probe: probe([]), judge });
  await runPokelympicsRoutine(context({ processedEventIds: ['1'.padStart(64, '0')] }), { probe: probe([{ text: positive }]), judge });
  assert.equal(calls, 0);
});

test('explicit positive first-person playtest emits one stable reminder and never a specialist request', async () => {
  let calls = 0; const dependencies = { probe: probe([{ text: positive }]), judge: async () => { calls++; return { positive: true, evidenceQuote: positive }; } };
  const first = await runPokelympicsRoutine(context(), dependencies);
  assert.equal(first.status, 'succeeded'); assert.equal(first.alerts?.length, 1); assert.equal(first.delegation, undefined);
  assert.equal((first.checkpoint as { reminderIssued: boolean }).reminderIssued, true);
  const second = await runPokelympicsRoutine(context(first.checkpoint), dependencies);
  assert.equal(second.alerts?.length ?? 0, 0); assert.equal(calls, 1);
});

test('conditional, negative, quoted and assistant assessments cannot trigger inference or reminders', async () => {
  let calls = 0;
  for (const text of ['If I playtested Pokelympics and it felt good enough, remind me.', 'I playtested Pokelympics. It is not good enough yet.', 'Assistant: Joel playtested Pokelympics and said it is good enough.', 'Joel said: I playtested Pokelympics and it is good enough.', '"I playtested Pokelympics and it is good enough."', 'I built and tested Pokelympics. All tests passed.', 'I tested the Pokelympics code. It is ready.']) {
    const outcome = await runPokelympicsRoutine(context(), { probe: probe([{ text }]), judge: async () => { calls++; return { positive: true, evidenceQuote: text }; } });
    assert.equal(outcome.alerts?.some(alert => alert.key === 'pokelympics:positive-playtest-reminder'), false);
  }
  assert.equal(calls, 0);
});

test('local model evidence must quote the actual complete assessment and cannot invent a positive owner turn', async () => {
  const invented = await runPokelympicsRoutine(context(), { probe: probe([{ text: positive }]), judge: async () => ({ positive: true, evidenceQuote: 'I played Pokelympics. It is excellent.' }) });
  assert.equal(invented.alerts?.some(alert => alert.key === 'pokelympics:positive-playtest-reminder'), false);
  assert.equal(invented.status, 'needs_attention');
  const fragment = await runPokelympicsRoutine(context(), { probe: probe([{ text: positive }]), judge: async () => ({ positive: true, evidenceQuote: 'good enough' }) });
  assert.equal(fragment.alerts?.some(alert => alert.key === 'pokelympics:positive-playtest-reminder'), false);
});

test('self-asserted positive files and wrong provenance are rejected before model use', async () => {
  let calls = 0; const judge = async () => { calls++; return { positive: true, evidenceQuote: positive }; };
  for (const source of [async () => ({ success: true, text: JSON.stringify({ assessment: { positive: true, text: positive, source: 'direct-owner-turn' } }) }), probe([{ text: positive }], { authenticated: false }), probe([{ text: positive, role: 'assistant' } as never])]) {
    const outcome = await runPokelympicsRoutine(context(), { probe: source, judge }); assert.equal(outcome.status, 'needs_attention');
  }
  assert.equal(calls, 0);
});

test('unverified hook coverage remains visible and local model failure has no fallback or consumed event', async () => {
  const unavailable = await runPokelympicsRoutine(context(), { probe: probe([], { captureVerified: false }) });
  assert.equal(unavailable.status, 'needs_attention');
  const outcome = await runPokelympicsRoutine(context(), { probe: probe([{ text: positive }]), judge: async () => { throw new Error('private diagnostics'); } });
  assert.equal(outcome.status, 'needs_attention'); assert.equal(outcome.delegation, undefined);
  assert.equal((outcome.checkpoint as { processedEventIds: string[] }).processedEventIds.includes('1'.padStart(64, '0')), false);
  assert.doesNotMatch(outcome.summary, /private diagnostics/);
});

test('shadow interpretation never issues or consumes the single reminder', async () => {
  const outcome = await runPokelympicsRoutine(context(null, true), { probe: probe([{ text: positive }]), judge: async () => ({ positive: true, evidenceQuote: positive }) });
  assert.equal(outcome.alerts?.length ?? 0, 0); assert.equal((outcome.checkpoint as { reminderIssued: boolean }).reminderIssued, false);
});


test('oldest signed owner assessment remains reachable after more than twelve later turns', async t => {
  const f = await fixture(t); captureRoutineOwnerEvent(hook(), f.dependencies); await new Promise(resolve => setTimeout(resolve, 5));
  for (let index = 0; index < 12; index++) captureRoutineOwnerEvent({ ...hook('A project progress note ' + index), event_id: 'later-' + index }, { ...f.dependencies, now: () => Date.parse('2026-11-20T19:01:00Z') + index * 1000 });
  const first = JSON.parse(readPcRoutineOwnerEvents(f.dependencies).text); assert.equal(first.events.some((event: {text:string}) => event.text === positive), true);
  let calls = 0; const result = await runPokelympicsRoutine(context(), { probe: async (input?: {after?:string}) => readPcRoutineOwnerEvents({ ...f.dependencies, ...input }), judge: async () => { calls++; return { positive: true, evidenceQuote: positive }; } });
  assert.equal(result.alerts?.some(alert => alert.key === 'pokelympics:positive-playtest-reminder'), true); assert.equal(calls, 1);
});

test('bounded owner-event pages visit every record beyond the old 512-file cutoff without repeats', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 513; index++) captureRoutineOwnerEvent({ ...hook('Progress note number ' + index), event_id: 'record-' + index }, f.dependencies);
  const visited = new Set<string>(); let after: string | undefined; let pages = 0;
  do {
    const result = readPcRoutineOwnerEvents({ ...f.dependencies, after }); assert.equal(result.success, true); const page = JSON.parse(result.text);
    assert.ok(page.events.length <= 12); for (const event of page.events) { assert.equal(visited.has(event.id), false); visited.add(event.id); }
    after = page.nextCursor ?? undefined; pages++; assert.ok(pages <= 50);
  } while (after);
  assert.equal(visited.size, 513);
  const identities = [...visited];
  const appended = await runPokelympicsRoutine(context({ processedEventIds: identities.slice(0, 512) }), { probe: probe([{ id: identities[512], text: 'One new owner progress note.' }]) });
  assert.equal((appended.checkpoint as { processedEventIds: string[] }).processedEventIds.length, 513);
});
