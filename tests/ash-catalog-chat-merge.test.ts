import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeCatalogChat } from '../src/lib/ash-catalog-chat-merge';
import type { CatalogChat } from '../src/lib/ash-catalog-types';

const old = '2026-10-22T12:00:00.000Z', middle = '2026-10-23T12:00:00.000Z', latest = '2026-10-24T12:00:00.000Z';
const id = '11111111-1111-4111-8111-111111111111';
const chat = (extra: Partial<CatalogChat> = {}): CatalogChat => ({
  key: `codex:local:${id}`, source: 'codex', id, hostId: 'local', title: 'Useful project discussion',
  summary: 'A recorded decision about the next prototype.', updatedAt: old, projectSourceKeys: ['desktop:local:alpha'],
  cwd: 'C:/Synthetic/alpha', url: `codex://threads/${id}`, pinned: true, available: true,
  evidence: { title: old, summary: old, pinned: old, project: { kind: 'explicit', observedAt: old } }, ...extra,
});

test('partial observations cannot erase useful chat metadata or established project membership', () => {
  const previous = chat();
  for (const title of ['Untitled chat', 'Untitled local chat', 'Saved chat (long source title)']) {
    const result = mergeCatalogChat(previous, chat({ title, summary: '', projectSourceKeys: [], pinned: false,
      updatedAt: latest, evidence: { title: latest, summary: latest } }), old);
    assert.equal(result.title, previous.title);
    assert.equal(result.summary, previous.summary);
    assert.deepEqual(result.projectSourceKeys, previous.projectSourceKeys);
    assert.equal(result.pinned, true);
    assert.equal(result.updatedAt, latest);
  }
});

test('directory inference cannot displace explicit or legacy nonempty membership', () => {
  const incoming = chat({ projectSourceKeys: ['desktop:local:beta'], evidence: { project: { kind: 'directory', observedAt: latest } } });
  for (const previous of [chat(), chat({ evidence: undefined })]) {
    assert.deepEqual(mergeCatalogChat(previous, incoming, old).projectSourceKeys, ['desktop:local:alpha']);
  }
});

test('directory evidence fills missing membership but cannot move an established directory association', () => {
  const incoming = chat({ projectSourceKeys: ['desktop:local:beta'], evidence: { project: { kind: 'directory', observedAt: middle } } });
  const filled = mergeCatalogChat(chat({ projectSourceKeys: [], evidence: undefined }), incoming, old);
  assert.deepEqual(filled.projectSourceKeys, ['desktop:local:beta']);
  assert.deepEqual(filled.evidence?.project, { kind: 'directory', observedAt: middle });
  const established = chat({ evidence: { project: { kind: 'directory', observedAt: old } } });
  const retained = mergeCatalogChat(established, incoming, old);
  assert.deepEqual(retained.projectSourceKeys, established.projectSourceKeys);
  assert.deepEqual(retained.evidence?.project, established.evidence?.project);
  assert.deepEqual(mergeCatalogChat(incoming, chat({ evidence: { project: { kind: 'directory', observedAt: old } } }), latest).projectSourceKeys,
    ['desktop:local:beta']);
});

test('a newer explicit move replaces the full membership rather than unioning old and new projects', () => {
  const previous = chat({ projectSourceKeys: ['desktop:local:alpha', 'studio:alpha'] });
  const incoming = chat({ projectSourceKeys: ['desktop:local:beta', 'studio:beta'], updatedAt: old,
    evidence: { project: { kind: 'explicit', observedAt: middle } } });
  const result = mergeCatalogChat(previous, incoming, latest);
  assert.deepEqual(result.projectSourceKeys, incoming.projectSourceKeys);
  assert.deepEqual(result.evidence?.project, incoming.evidence?.project);
});

test('source evidence time controls project changes, not recent activity or discovery time', () => {
  const previous = chat({ projectSourceKeys: ['desktop:local:beta'], updatedAt: old,
    evidence: { project: { kind: 'explicit', observedAt: middle } } });
  for (const observedAt of [old, middle]) {
    const replay = chat({ updatedAt: latest, evidence: { project: { kind: 'explicit', observedAt } } });
    const result = mergeCatalogChat(previous, replay, latest);
    assert.deepEqual(result.projectSourceKeys, ['desktop:local:beta']);
    assert.deepEqual(result.evidence?.project, previous.evidence?.project);
    assert.equal(result.updatedAt, latest);
  }
});

test('legacy rows use their last observation as the conservative project baseline', () => {
  const previous = chat({ evidence: undefined });
  for (const incoming of [chat({ projectSourceKeys: ['desktop:local:beta'], evidence: undefined }),
    chat({ projectSourceKeys: ['desktop:local:beta'], evidence: { project: { kind: 'explicit', observedAt: old } } }),
    chat({ projectSourceKeys: ['desktop:local:beta'], evidence: { project: { kind: 'explicit', observedAt: middle } } })]) {
    assert.deepEqual(mergeCatalogChat(previous, incoming, middle).projectSourceKeys, ['desktop:local:alpha']);
  }
  assert.deepEqual(mergeCatalogChat(previous, chat({ projectSourceKeys: ['desktop:local:beta'],
    evidence: { project: { kind: 'explicit', observedAt: latest } } }), middle).projectSourceKeys, ['desktop:local:beta']);
});

test('same project identities may improve evidence without downgrading explicit authority', () => {
  const upgraded = mergeCatalogChat(chat({ evidence: { project: { kind: 'directory', observedAt: old } } }),
    chat({ evidence: { project: { kind: 'explicit', observedAt: middle } } }), old);
  assert.deepEqual(upgraded.evidence?.project, { kind: 'explicit', observedAt: middle });
  const weak = mergeCatalogChat(upgraded, chat({ evidence: { project: { kind: 'directory', observedAt: latest } } }), middle);
  assert.deepEqual(weak.evidence?.project, upgraded.evidence?.project);
});

test('fresh explicit scalar evidence updates titles, summaries and pins; stale replay cannot roll them back', () => {
  const fresh = chat({ title: 'New project title', summary: 'A newer decision.', pinned: false, updatedAt: latest,
    evidence: { title: middle, summary: middle, pinned: middle } });
  const updated = mergeCatalogChat(chat(), fresh, old);
  assert.equal(updated.title, fresh.title); assert.equal(updated.summary, fresh.summary); assert.equal(updated.pinned, false);
  const replayed = mergeCatalogChat(updated, chat({ updatedAt: latest }), latest);
  assert.equal(replayed.title, fresh.title); assert.equal(replayed.summary, fresh.summary); assert.equal(replayed.pinned, false);
  assert.equal(replayed.updatedAt, latest);
});

test('missing pin evidence cannot unpin an existing chat and chat activity never regresses', () => {
  const previous = chat({ updatedAt: latest });
  const merged = mergeCatalogChat(previous, chat({ pinned: false, updatedAt: middle, evidence: undefined }), latest);
  assert.equal(merged.pinned, true); assert.equal(merged.updatedAt, latest);
  assert.equal(mergeCatalogChat(previous, chat({ updatedAt: null, evidence: undefined }), latest).updatedAt, latest);
});

test('merging does not mutate source observations and refuses a different chat identity', () => {
  const previous = chat(), incoming = chat({ title: 'New observed name', projectSourceKeys: ['desktop:local:beta'],
    evidence: { title: middle, project: { kind: 'explicit', observedAt: middle } } });
  const before = structuredClone({ previous, incoming });
  mergeCatalogChat(previous, incoming, old);
  assert.deepEqual({ previous, incoming }, before);
  for (const change of [{ key: 'codex:local:other' }, { id: '22222222-2222-4222-8222-222222222222' },
    { source: 'chatgpt' as const }, { hostId: 'other-host' }]) {
    assert.throws(() => mergeCatalogChat(previous, { ...incoming, ...change }, old), /identity/i);
  }
});

test('stale agreeing metadata cannot lower the evidence baseline on a useful legacy record', () => {
  const previous = chat({ evidence: undefined });
  const agreeing = mergeCatalogChat(previous, chat(), middle);
  assert.equal(agreeing.evidence, undefined, 'Old agreeing values must not install clocks older than the legacy observation.');
  const between = '2026-10-23T00:00:00.000Z';
  const staleChange = chat({ title: 'Obsolete title', summary: 'Obsolete decision', pinned: false,
    projectSourceKeys: ['desktop:local:beta'], updatedAt: latest,
    evidence: { title: between, summary: between, pinned: between, project: { kind: 'explicit', observedAt: between } } });
  const result = mergeCatalogChat(agreeing, staleChange, middle);
  assert.equal(result.title, previous.title); assert.equal(result.summary, previous.summary);
  assert.equal(result.pinned, true); assert.deepEqual(result.projectSourceKeys, previous.projectSourceKeys);
  assert.equal(result.evidence, undefined);
});

test('unresolved explicit membership requires newer explicit evidence before it can be filled', () => {
  const unresolved = chat({ projectSourceKeys: [], evidence: { project: { kind: 'explicit', observedAt: middle } } });
  for (const projectEvidence of [{ kind: 'directory' as const, observedAt: latest },
    { kind: 'explicit' as const, observedAt: old }, { kind: 'explicit' as const, observedAt: middle }]) {
    const result = mergeCatalogChat(unresolved, chat({ evidence: { project: projectEvidence } }), middle);
    assert.deepEqual(result.projectSourceKeys, []);
    assert.deepEqual(result.evidence?.project, unresolved.evidence?.project);
  }
  const resolved = mergeCatalogChat(unresolved, chat({ evidence: { project: { kind: 'explicit', observedAt: latest } } }), middle);
  assert.deepEqual(resolved.projectSourceKeys, ['desktop:local:alpha']);
  assert.deepEqual(resolved.evidence?.project, { kind: 'explicit', observedAt: latest });
});

test('an unresolved explicit observation protects retained membership until a newer explicit resolution arrives', () => {
  const original = chat({ evidence: { project: { kind: 'directory', observedAt: old } } });
  const unresolved = mergeCatalogChat(original, chat({ projectSourceKeys: [],
    evidence: { project: { kind: 'explicit', observedAt: middle } } }), old);
  assert.deepEqual(unresolved.projectSourceKeys, original.projectSourceKeys);
  assert.deepEqual(unresolved.evidence?.project, original.evidence?.project);
  assert.equal(unresolved.evidence?.unresolvedProject, middle);
  const guessed = mergeCatalogChat(unresolved, chat({ projectSourceKeys: ['desktop:local:beta'],
    evidence: { project: { kind: 'directory', observedAt: latest } } }), middle);
  assert.deepEqual(guessed.projectSourceKeys, original.projectSourceKeys);
  assert.equal(guessed.evidence?.unresolvedProject, middle);
  const between = '2026-10-23T00:00:00.000Z';
  const stale = mergeCatalogChat(guessed, chat({ projectSourceKeys: ['desktop:local:beta'],
    evidence: { project: { kind: 'explicit', observedAt: between } } }), latest);
  assert.deepEqual(stale.projectSourceKeys, original.projectSourceKeys);
  assert.equal(stale.evidence?.unresolvedProject, middle);
  const resolvedAt = '2026-10-25T12:00:00.000Z';
  const resolved = mergeCatalogChat(stale, chat({ projectSourceKeys: ['desktop:local:beta'],
    evidence: { project: { kind: 'explicit', observedAt: resolvedAt } } }), latest);
  assert.deepEqual(resolved.projectSourceKeys, ['desktop:local:beta']);
  assert.deepEqual(resolved.evidence?.project, { kind: 'explicit', observedAt: resolvedAt });
  assert.equal(resolved.evidence?.unresolvedProject, undefined);
});

test('current directory changes need fresh nonempty directory evidence and stale replays cannot undo them', () => {
  const previous = chat({ evidence: { cwd: old } });
  const updated = mergeCatalogChat(previous, chat({ cwd: 'C:/Synthetic/beta', evidence: { cwd: middle } }), old);
  assert.equal(updated.cwd, 'C:/Synthetic/beta'); assert.equal(updated.evidence?.cwd, middle);
  for (const incoming of [chat({ evidence: { cwd: old } }), chat({ evidence: undefined }),
    chat({ cwd: null, evidence: { cwd: latest } })]) {
    const retained = mergeCatalogChat(updated, incoming, latest);
    assert.equal(retained.cwd, updated.cwd); assert.equal(retained.evidence?.cwd, middle);
  }
});
