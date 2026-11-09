import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createMeetingService, meetingDirectory, meetingTranscriptParts, MEETING_CHUNK_BYTES } from '../src/lib/ash-meetings';

async function fixture(options: { failTranscription?: boolean; failSummary?: boolean; ungrounded?: boolean; silent?: boolean;
  beforeTranscription?: () => Promise<void>; beforeSummary?: () => Promise<void> } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ash-meeting-test-'));
  const env = { NODE_ENV: 'test' as const, DATABASE_URL: `file:${path.join(directory, 'owner.db')}`, ASH_MEETING_DIRECTORY: path.join(directory, 'meetings') };
  let transcribed = 0, summarized = 0;
  const text = 'Send the mutual nondisclosure agreement to Niko first. After that, send the seed deck.';
  const service = createMeetingService({ env: () => env, transcribe: async (_input, output) => {
    transcribed++; if (options.failTranscription) throw new Error('secret path and content must not leak');
    await options.beforeTranscription?.();
    await writeFile(output, JSON.stringify({ schemaVersion: 1, language: 'en', durationSeconds: 9, segments: options.silent ? [] : [{ start: 0, end: 9, text }] }));
  }, run: async input => {
    summarized++; assert.ok(input.outputSchema); assert.equal(input.tools, undefined); assert.ok(input.prompt.includes(text));
    if (options.failSummary) throw new Error('private failure');
    await options.beforeSummary?.();
    return { status: 'completed', text: JSON.stringify({ summary: 'The MNDA comes before the seed deck.', decisions: ['Send the MNDA first.'], steps: [
      { title: 'Send MNDA', owner: null, dueDate: null, dependsOn: null, evidence: options.ungrounded ? 'invented quote here' : 'Send the mutual nondisclosure agreement to Niko first.' },
      { title: 'Send seed deck', owner: null, dueDate: null, dependsOn: 'Send MNDA', evidence: 'After that, send the seed deck.' },
    ] }) };
  } });
  const id = randomUUID(), input = { id, title: 'Synthetic meeting', systemAudio: true, microphone: false };
  return { directory, env, service, id, input, counts: () => ({ transcribed, summarized }) };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}
test('only local non-linked meeting paths and correct owner are accepted', async () => {
  assert.throws(() => meetingDirectory({ NODE_ENV: 'production' }), /local/);
  assert.throws(() => meetingDirectory({ NODE_ENV: 'test', ASH_MEETING_DIRECTORY: 'relative' }), /unavailable/);
  assert.throws(() => meetingDirectory({ NODE_ENV: 'test', ASH_MEETING_DIRECTORY: 'C:\\Users\\x\\OneDrive\\audio' }), /unavailable/);
  const f = await fixture(); await assert.rejects(f.service.create(f.input, 'another-owner'), /Unknown owner/);
  await assert.rejects(f.service.get('../outside'), /UUID/);
});
test('create and sequential append are replay safe; different bytes and gaps are rejected', async () => {
  const f = await fixture(); await f.service.create(f.input); await f.service.create(f.input);
  await assert.rejects(f.service.create({ ...f.input, title: 'Changed' }), /already used/);
  const result = await f.service.append(f.id, 0, Buffer.from('audio one'));
  assert.deepEqual(await f.service.append(f.id, 0, Buffer.from('audio one')), result);
  await assert.rejects(f.service.append(f.id, 0, Buffer.from('different')), /conflicts/);
  await assert.rejects(f.service.append(f.id, 2, Buffer.from('gap')), /order/);
  await assert.rejects(f.service.append(f.id, 1, Buffer.alloc(MEETING_CHUNK_BYTES + 1)), /too large/);
  await assert.rejects(f.service.finish(f.id, 2, 9), /not finished/);
  assert.equal((await f.service.get(f.id)).bytes, 9);
});
test('durable pipeline preserves raw audio and produces grounded ordered checklist once', async () => {
  const f = await fixture(); await f.service.create(f.input);
  await f.service.append(f.id, 0, Buffer.from('audio one')); await f.service.append(f.id, 1, Buffer.from('audio two'));
  await f.service.finish(f.id, 2, 10); await f.service.finish(f.id, 2, 10);
  await Promise.all([f.service.tick(), f.service.tick()]); await f.service.tick();
  const saved = await f.service.get(f.id); assert.equal(saved.status, 'ready');
  assert.equal(saved.durationSeconds, 9); assert.equal(saved.steps[1].dependsOn, 'Send MNDA'); assert.equal(saved.steps[0].dueDate, null);
  assert.equal(await readFile(path.join(f.env.ASH_MEETING_DIRECTORY, f.id, 'audio.webm'), 'utf8'), 'audio oneaudio two');
  assert.equal((await f.service.list()).meetings[0].transcript.length, 0);
  assert.deepEqual(f.counts(), { transcribed: 1, summarized: 1 });
  const done = await f.service.step(f.id, saved.steps[0].id, true); assert.equal(done.steps[0].done, true); assert.equal(done.steps[1].done, false);
  await f.service.step(f.id, saved.steps[0].id, true); assert.equal((await f.service.get(f.id)).steps.length, 2);
  await f.service.remove(f.id); assert.equal((await f.service.list()).meetings.length, 0);
});
for (const phase of ['transcribing', 'summarizing'] as const) {
  test(`another service instance preserves an active ${phase} job in the same backend process`, { timeout: 10_000 }, async () => {
    const entered = deferred(), released = deferred();
    const pause = async () => { entered.resolve(); await released.promise; };
    const f = await fixture(phase === 'transcribing' ? { beforeTranscription: pause } : { beforeSummary: pause });
    let duplicateTranscriptions = 0, duplicateSummaries = 0;
    const observer = createMeetingService({ env: () => f.env,
      transcribe: async () => { duplicateTranscriptions++; throw new Error('Another service must not transcribe an active job.'); },
      run: async () => { duplicateSummaries++; throw new Error('Another service must not summarize an active job.'); } });
    await f.service.create(f.input); await f.service.append(f.id, 0, Buffer.from('synthetic recorded audio'));
    await f.service.finish(f.id, 1, 9);
    const processing = f.service.tick();
    try {
      await entered.promise;
      assert.equal((await observer.get(f.id)).status, phase);
      // Route and instrumentation bundles can each construct a service. Neither
      // may classify the other's live work as an abandoned same-PID worker.
      await observer.tick(); await observer.tick();
      const pending = await observer.get(f.id);
      assert.equal(pending.status, phase); assert.equal(pending.error, null);
      assert.equal(duplicateTranscriptions, 0); assert.equal(duplicateSummaries, 0);
    } finally { released.resolve(); await processing; }
    await observer.tick(); await f.service.tick();
    const completed = await observer.get(f.id);
    assert.equal(completed.status, 'ready'); assert.equal(completed.steps.length, 2);
    assert.equal(completed.steps[1].dependsOn, 'Send MNDA');
    assert.deepEqual(f.counts(), { transcribed: 1, summarized: 1 });
    assert.equal(duplicateTranscriptions, 0); assert.equal(duplicateSummaries, 0);
  });
}
test('transcriber failure keeps raw audio and exposes no private exception', async () => {
  const f = await fixture({ failTranscription: true }); await f.service.create(f.input); await f.service.append(f.id, 0, Buffer.from('keep me')); await f.service.finish(f.id, 1, 9); await f.service.tick();
  const saved = await f.service.get(f.id); assert.equal(saved.status, 'failed'); assert.doesNotMatch(saved.error!, /secret|path and content/);
  assert.equal(await readFile(path.join(f.env.ASH_MEETING_DIRECTORY, f.id, 'audio.webm'), 'utf8'), 'keep me');
});
test('summary failure preserves transcript and retries only summary', async () => {
  const options = { failSummary: true }; const f = await fixture(options); await f.service.create(f.input); await f.service.append(f.id, 0, Buffer.from('speech')); await f.service.finish(f.id, 1, 9); await f.service.tick();
  assert.equal((await f.service.get(f.id)).status, 'failed'); assert.equal((await f.service.get(f.id)).transcript.length, 1);
  options.failSummary = false; await f.service.retry(f.id); await f.service.tick();
  assert.equal((await f.service.get(f.id)).status, 'ready'); assert.deepEqual(f.counts(), { transcribed: 1, summarized: 2 });
});
test('unquoted invented steps never become ready checklist', async () => {
  const f = await fixture({ ungrounded: true }); await f.service.create(f.input); await f.service.append(f.id, 0, Buffer.from('speech')); await f.service.finish(f.id, 1, 9); await f.service.tick();
  const saved = await f.service.get(f.id); assert.equal(saved.status, 'failed'); assert.equal(saved.steps.length, 0); assert.match(saved.error!, /did not match/);
});
test('silent recording does not call the language model or invent next steps', async () => {
  const f = await fixture({ silent: true }); await f.service.create(f.input); await f.service.append(f.id, 0, Buffer.from('silence')); await f.service.finish(f.id, 1, 9); await f.service.tick();
  assert.equal((await f.service.get(f.id)).status, 'ready'); assert.equal((await f.service.get(f.id)).steps.length, 0); assert.equal(f.counts().summarized, 0);
});
test('crashed worker marks interrupted with saved transcript, does not automatically rerun inference', async () => {
  const f = await fixture(); await f.service.create(f.input); const file = path.join(f.env.ASH_MEETING_DIRECTORY, f.id, 'meeting.json');
  const raw = JSON.parse(await readFile(file, 'utf8')); raw.meeting.status = 'transcribing'; raw.workerPid = null; await writeFile(file, JSON.stringify(raw));
  await f.service.tick(); assert.equal((await f.service.get(f.id)).status, 'failed'); assert.equal(f.counts().transcribed, 0);
});
test('long transcript chunking preserves all content without silent truncation', () => {
  const segments = [{ start: 0, end: 1, text: 'x'.repeat(70_000) }, { start: 1, end: 2, text: 'The final next step.' }];
  const parts = meetingTranscriptParts(segments); assert.equal(parts.length, 3); assert.ok(parts.every(p => p.length <= 30_000));
  assert.equal(parts.join(''), '[0.0–1.0s] ' + 'x'.repeat(70_000) + '\n[1.0–2.0s] The final next step.\n');
});
test('a dead writer lock is reclaimed, but a live owner keeps its lock', async () => {
  const f = await fixture(); await f.service.create(f.input); const lock = path.join(f.env.ASH_MEETING_DIRECTORY, f.id, '.lock');
  await writeFile(lock, JSON.stringify({ pid: 2147483647, createdAt: new Date().toISOString() }));
  await f.service.append(f.id, 0, Buffer.from('recovered')); assert.equal((await f.service.get(f.id)).nextSequence, 1);
  await writeFile(lock, JSON.stringify({ pid: process.pid }));
  await assert.rejects(f.service.append(f.id, 1, Buffer.from('wait')), /being saved/);
  assert.ok(await lstat(lock));
});
test('delete removes orphaned temporary audio and manifest files', async () => {
  const f = await fixture(); await f.service.create(f.input); const dir = path.join(f.env.ASH_MEETING_DIRECTORY, f.id);
  await writeFile(path.join(dir, `audio-${randomUUID()}.tmp`), 'temporary raw audio');
  await writeFile(path.join(dir, `meeting.json.${randomUUID()}.tmp`), '{}');
  await writeFile(path.join(dir, `chunk-0-${randomUUID()}.tmp`), 'partial chunk');
  await f.service.remove(f.id); await assert.rejects(lstat(dir), /ENOENT/);
});
test('an interrupted uncommitted temp chunk does not block byte-identical retry', async () => {
  const f = await fixture(); await f.service.create(f.input); const dir = path.join(f.env.ASH_MEETING_DIRECTORY, f.id);
  await writeFile(path.join(dir, `chunk-0-${randomUUID()}.tmp`), 'partial');
  await f.service.append(f.id, 0, Buffer.from('complete recording chunk'));
  assert.equal((await f.service.get(f.id)).nextSequence, 1);
});
test('an abandoned job in this still-live backend becomes retryable', async () => {
  const f = await fixture(); await f.service.create(f.input); const file = path.join(f.env.ASH_MEETING_DIRECTORY, f.id, 'meeting.json');
  const raw = JSON.parse(await readFile(file, 'utf8')); raw.meeting.status = 'summarizing'; raw.workerPid = process.pid; await writeFile(file, JSON.stringify(raw));
  await f.service.tick(); assert.equal((await f.service.get(f.id)).status, 'failed');
});
