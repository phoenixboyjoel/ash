import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { probePcRoutine, pcRoutineProbeSchema } from '../src/lib/ash-pc-routines';

test('funding source capture reads a complete larger-than-generic-reader source in verified chunks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ash-routine-pc-'));
  try {
    const source = path.join(root, 'outreach-state.json');
    const raw = Buffer.from(JSON.stringify({ scheduledMessages: [], padding: 'x'.repeat(295652) }));
    await writeFile(source, raw);
    const chunks: Buffer[] = []; let offset = 0, fingerprint: string | undefined;
    do {
      const result = await probePcRoutine({ probe: 'funding-source', offset, expectedHash: fingerprint }, { outreachFile: source });
      assert.equal(result.success, true);
      const value = JSON.parse(result.text);
      assert.equal(value.totalBytes, raw.length);
      fingerprint ||= value.sha256;
      assert.equal(value.sha256, fingerprint);
      assert.equal(value.offset, offset);
      assert.ok(result.text.length < 100000);
      chunks.push(Buffer.from(value.contentBase64, 'base64'));
      offset = value.nextOffset;
    } while (offset !== null);
    assert.deepEqual(Buffer.concat(chunks), raw);
    assert.equal(createHash('sha256').update(raw).digest('hex'), fingerprint);
    const changed = await probePcRoutine({ probe: 'funding-source', offset: 0, expectedHash: '0'.repeat(64) }, { outreachFile: source });
    assert.equal(changed.success, false);
    assert.equal(changed.text.includes('padding'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('routine probe schema does not accept shell, arbitrary paths, invalid dates or guessed offset', () => {
  assert.equal(pcRoutineProbeSchema.safeParse({ probe: 'funding-source', offset: -1 }).success, false);
  assert.equal(pcRoutineProbeSchema.safeParse({ probe: 'funding-source', offset: 0, path: 'C:/private' }).success, false);
  assert.equal(pcRoutineProbeSchema.safeParse({ probe: 'channel', channel: 'stream', date: '2026-02-31' }).success, false);
  assert.equal(pcRoutineProbeSchema.safeParse({ probe: 'shell', command: 'whoami' }).success, false);
});

test('channel probe labels saved evidence separately and observes current-date milestones', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ash-routine-channel-'));
  try {
    const clipping = path.join(root, 'clipping'); await mkdir(path.join(clipping, 'compilations'), { recursive: true });
    await writeFile(path.join(clipping, 'daily-output-2026-11-21.json'), JSON.stringify({ datePacific: '2026-11-21', publicPlayableCount: 12, publicPlayableIds: Array.from({ length: 12 }, (_, i) => `id${i}`), targetPublicShorts: 20, freshNativeVerificationPending: false }));
    await writeFile(path.join(clipping, 'lineup-2026-11-21.json'), JSON.stringify({ datePacific: '2026-11-21', slots: [{ episodeId: 'exact-master', plannedTimePacific: '15:00', nativeUploadRequired: true, lane: 'backlog' }] }));
    await writeFile(path.join(clipping, 'compilations/daily-output-2026-11-21.json'), JSON.stringify({ datePacific: '2026-11-21', publicPlayableCount: 0, targetPublicCompilations: 1, nativeScheduleSaved: true }));
    const result = await probePcRoutine({ probe: 'channel', channel: 'stream', date: '2026-11-21' }, { streamRoot: root });
    assert.equal(result.success, true);
    const value = JSON.parse(result.text);
    assert.equal(value.liveNativeVerified, false);
    assert.equal(value.recordedShorts, 12);
    assert.equal(value.recordedCompilations, 0);
    assert.equal(value.shortTarget, 20);
    assert.ok(value.sourceRevision);
    assert.equal(value.milestones.length, 1);
    assert.equal(value.milestones[0].timePacific, '15:00');
    assert.equal(value.milestones[0].verified, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
