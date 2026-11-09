import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingAudioBuffer, MEETING_AUDIO_BACKLOG_BYTES, MEETING_AUDIO_PART_BYTES,
  meetingImportMime, meetingDownloadBlob, meetingDownloadFilename, prepareMeetingRecoveryAudio } from '../src/lib/ash-meeting-recorder';

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('audio chunks are backed up then uploaded in order; final drain waits for the final receipt', async () => {
  const gate = deferred(), events: string[] = [];
  let bytes = 0, settled = false;
  const buffer = new MeetingAudioBuffer({ backup: async sequence => { events.push(`backup-${sequence}`); },
    upload: async (sequence, blob) => { events.push(`upload-${sequence}`); if (sequence === 0) await gate.promise; bytes += blob.size; return { nextSequence: sequence + 1, bytes }; },
    changed: () => {}, stopCapture: () => assert.fail('Small successful recording must not stop itself'),
  });
  buffer.add(new Blob(['first'])); await tick();
  buffer.add(new Blob(['final']));
  const draining = buffer.drain().then(() => { settled = true; }); await tick();
  assert.equal(settled, false); assert.deepEqual(events, ['backup-0', 'upload-0']);
  gate.resolve(); await draining;
  assert.deepEqual(events, ['backup-0', 'upload-0', 'backup-1', 'upload-1']);
  assert.equal(buffer.uploadedChunks, 2); assert.equal(await buffer.blob().text(), 'firstfinal');
});

test('a lost receipt stops capture, retains bytes, and explicit retry resends the identical sequence', async () => {
  let fail = true; const uploads: { sequence: number; text: string }[] = [], stopped: string[] = [];
  const buffer = new MeetingAudioBuffer({ backup: async () => {}, upload: async (sequence, blob) => {
    uploads.push({ sequence, text: await blob.text() });
    if (fail) throw new Error('Lost receipt');
    return { nextSequence: sequence + 1, bytes: blob.size };
  }, changed: () => {}, stopCapture: reason => { stopped.push(reason); } });
  buffer.add(new Blob(['original bytes'])); await assert.rejects(buffer.drain(), /Lost receipt/);
  assert.equal(buffer.uploadedChunks, 0); assert.equal(stopped.length, 1);
  await tick(); assert.equal(uploads.length, 1, 'Failure never starts an automatic upload retry');
  fail = false; await buffer.retry();
  assert.deepEqual(uploads, [{ sequence: 0, text: 'original bytes' }, { sequence: 0, text: 'original bytes' }]);
  assert.equal(buffer.uploadedChunks, 1);
});

test('final stop data after a network error is retained in durable recovery', async () => {
  const backups: string[] = [];
  const buffer = new MeetingAudioBuffer({ backup: async (_, blob) => { backups.push(await blob.text()); },
    upload: async () => { throw new Error('Offline'); }, changed: () => {}, stopCapture: () => {} });
  buffer.add(new Blob(['initial'])); await assert.rejects(buffer.drain(), /Offline/);
  buffer.add(new Blob(['stop-event'])); await buffer.preserveRemaining();
  assert.deepEqual(backups, ['initial', 'stop-event']); assert.equal(await buffer.blob().text(), 'initialstop-event');
});

test('recording stops at the unsaved byte budget, large events are split below the API limit', async () => {
  const gate = deferred(), stops: string[] = [], sizes: number[] = []; let bytes = 0;
  const buffer = new MeetingAudioBuffer({ backup: async () => {}, upload: async (sequence, data) => {
    await gate.promise; sizes.push(data.size); bytes += data.size; return { nextSequence: sequence + 1, bytes };
  }, changed: () => {}, stopCapture: reason => { stops.push(reason); } });
  buffer.add(new Blob([new Uint8Array(MEETING_AUDIO_BACKLOG_BYTES)]));
  assert.equal(stops.length, 1); assert.match(stops[0], /falling behind/);
  buffer.add(new Blob(['last event'])); assert.equal(stops.length, 1);
  gate.resolve(); await buffer.drain();
  assert.ok(sizes.every(size => size <= MEETING_AUDIO_PART_BYTES)); assert.equal(buffer.bytes, bytes);
});

test('mismatched upload receipts and empty audio cannot be reported as saved', async () => {
  const empty = new MeetingAudioBuffer({ backup: async () => {}, upload: async () => ({ nextSequence: 1, bytes: 0 }), changed: () => {}, stopCapture: () => {} });
  await assert.rejects(empty.drain(), /No audio/);
  empty.add(new Blob(['audio'])); await assert.rejects(empty.drain(), /receipt did not match/);
  assert.equal(empty.uploadedChunks, 0); assert.equal(await empty.blob().text(), 'audio');
});

test('recovery storage failure stops capture before uploading unprotected bytes', async () => {
  let uploaded = false, stopped = false;
  const buffer = new MeetingAudioBuffer({ backup: async () => { throw new Error('Storage full'); },
    upload: async () => { uploaded = true; return { nextSequence: 1, bytes: 5 }; }, changed: () => {}, stopCapture: () => { stopped = true; } });
  buffer.add(new Blob(['audio'])); await assert.rejects(buffer.drain(), /Storage full/);
  assert.equal(uploaded, false); assert.equal(stopped, true); assert.equal(await buffer.blob().text(), 'audio');
});

test('empty or misleading import MIME is normalized from the admitted filename without changing bytes', async () => {
  const wav = new Blob(['RIFF0000WAVEoriginal bytes']);
  assert.equal(wav.type, ''); assert.equal(meetingImportMime('Meeting.WAV'), 'audio/wav');
  const normalized = meetingDownloadBlob(wav, 'Meeting.WAV');
  assert.equal(normalized.type, 'audio/wav'); assert.equal(await normalized.text(), await wav.text());
  assert.equal(meetingDownloadBlob(new Blob(['bytes'], { type: 'video/webm' }), 'meeting.webm').type, 'audio/webm');
  assert.equal(meetingDownloadBlob(new Blob(['bytes'], { type: 'audio/webm;codecs=opus' })).type, 'audio/webm');
  assert.throws(() => meetingImportMime('meeting.mp3'), /not supported/);
  assert.throws(() => meetingDownloadBlob(new Blob(['unknown'])), /format needs checking/);
});

test('recovery preparation corrects stale MIME using the saved container header and rejects unknown bytes', async () => {
  const wav = new Blob(['RIFF0000WAVEoriginal'], { type: 'audio/webm' });
  const prepared = await prepareMeetingRecoveryAudio(wav);
  assert.equal(prepared.type, 'audio/wav'); assert.equal(await prepared.text(), await wav.text());
  const webm = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])]);
  const preparedWebm = await prepareMeetingRecoveryAudio(webm);
  assert.equal(preparedWebm.type, 'audio/webm'); assert.deepEqual(await preparedWebm.arrayBuffer(), await webm.arrayBuffer());
  await assert.rejects(prepareMeetingRecoveryAudio(new Blob()), /no captured audio/);
  await assert.rejects(prepareMeetingRecoveryAudio(new Blob(['unknown'])), /not a recognized/);
});

test('audio download filenames match the narrow desktop policy and cannot become device names or other extensions', () => {
  assert.equal(meetingDownloadFilename('CON', 'audio/wav'), 'ASH meeting - CON.wav');
  assert.equal(meetingDownloadFilename('../NUL.exe\n<>', 'audio/webm'), 'ASH meeting - NULexe.webm');
  const long = meetingDownloadFilename('x'.repeat(500), 'audio/webm');
  assert.equal(long.slice(0, -5).length, 100);
  assert.match(long, /^[A-Za-z0-9 _-]{1,100}\.webm$/);
  assert.throws(() => meetingDownloadFilename('Meeting', 'application/octet-stream'), /not supported/);
});
