import test from 'node:test';
import assert from 'node:assert/strict';
import { createAshConnectionStatusReader } from '../src/lib/ash-connection-status';
import type { DaybookSourceState } from '../src/lib/daybook-source';

const origin = 'https://fixture.example', at = '2026-10-31T22:00:00.000Z';
const state: DaybookSourceState = { configured: true, sourceOrigin: origin, fetchedAt: at, generatedAt: at,
  lastAttemptAt: at, lastError: 'secret-source-error', refreshing: false, stale: true,
  snapshot: { formatVersion: 1, generatedAt: at, source: { id: 'daybook', origin }, items: [],
    settings: { displayName: 'Fixture', timezone: 'America/Los_Angeles' }, calendar: { events: [], staleAccounts: [] },
    drive: { files: [], accounts: [{ accountId: 'private-account-id', accountEmail: 'fixture@example.com', enabled: true,
      lastAttemptAt: at, lastSuccessAt: at, error: 'secret-drive-error', coverage: 'complete_user_corpus', fileCount: 0, stale: false }], scope: 'metadata_only', corpus: 'user' },
    health: { accounts: [{ account: 1, gmailEnabled: true, calendarEnabled: true, gmailLastSuccess: at,
      calendarLastSuccess: at, gmailHasError: false, calendarHasError: false }], automatic: null } },
};
function dependencies(): Parameters<typeof createAshConnectionStatusReader>[0] {
  return {
    source: async () => state,
    sourceStatus: async () => ({ ...state, hasSnapshot: true, automatic: { enabled: true, active: false, intervalMs: 900000, nextRefreshAt: at,
      lastHeartbeatAt: at, paused: false, reason: 'secret-source-path' } }),
    renewal: async () => ({ enabled: true, active: false, lastHeartbeatAt: at, connections: [{ kind: 'reader', state: 'connected',
      expiresAt: at, lastRenewedAt: at, nextAttemptAt: at, error: 'secret-renewal-error' }] }),
    outbound: async () => ({ enabled: true, state: 'current', lastAttemptAt: at, lastSuccessAt: at, lastChangedAt: at,
      nextAttemptAt: at, sequence: 41, reason: 'secret-remote-path' }),
    inbound: async () => ({ enabled: true, state: 'stale', lastAttemptAt: at, lastSuccessAt: at, nextAttemptAt: at }),
    vault: async () => ({ enabled: true, state: 'needs_review', lastAttemptAt: at, lastSuccessAt: at, lastHeartbeatAt: at,
      lastImported: 2, lastExported: 4, pendingCount: 3, conflictCount: 1, conflicts: [{ file: 'private-file.md', reason: 'memory_conflict' }] }),
    catalog: async () => ({ sourceOrigin: origin, entries: [], chats: [], sources: [{ key: 'fixture', state: 'partial', observedAt: at,
      coverage: 'private-source-path', count: 0, error: 'secret-catalog-error' }], observedAt: at, refreshing: false, lastError: null }),
    now: () => Date.parse(at),
  };
}
test('connection diagnostics distinguish saved receipts from live operation and omit private diagnostics', async () => {
  const result = await createAshConnectionStatusReader(dependencies())(origin);
  assert.equal(result.daybook.stale, true);
  assert.equal(result.liveProviderQueriesPerformed, false);
  assert.equal(result.macMemoryToMac.available, true);
  assert.equal('liveReachabilityChecked' in result.macMemoryToMac && result.macMemoryToMac.liveReachabilityChecked, false);
  assert.equal('backgroundJobExecutionVerified' in result.macMemoryToMac && result.macMemoryToMac.backgroundJobExecutionVerified, false);
  assert.equal('active' in result.renewal && result.renewal.active, false);
  assert.equal('conflictCount' in result.markdownMemory && result.markdownMemory.conflictCount, 1);
  assert.equal('fullHistorySynchronized' in result.projectCatalog && result.projectCatalog.fullHistorySynchronized, false);
  assert.equal(result.google.available, true);
  assert.doesNotMatch(JSON.stringify(result), /secret-|private-file|private-source|private-account/);
});
test('one unavailable connection remains unknown and does not erase other evidence', async () => {
  const result = await createAshConnectionStatusReader({ ...dependencies(), inbound: async () => { throw new Error('secret-transport'); } })(origin);
  assert.equal(result.macReportsToAsh.available, false);
  assert.equal(result.macMemoryToMac.available, true);
  assert.doesNotMatch(JSON.stringify(result), /secret-transport/);
});
test('connection source changes during observation reject the whole mixed result', async () => {
  let reads = 0;
  await assert.rejects(createAshConnectionStatusReader({ ...dependencies(), source: async () => ++reads === 1 ? state : { ...state, sourceOrigin: 'https://changed.example' } })(origin), /changed during/);
});
test('wrong source and wrong owner cannot inspect connection metadata', async () => {
  let reads = 0;
  const reader = createAshConnectionStatusReader({ ...dependencies(), source: async () => { reads++; return state; } });
  await assert.rejects(reader(origin, 'another-owner'), /Unknown owner/);
  assert.equal(reads, 0);
  await assert.rejects(reader('https://other.example'), /connection changed/);
});
test('local project chat can inspect its owner connection state without claiming a source switch', async () => {
  const result = await createAshConnectionStatusReader(dependencies())('local');
  assert.equal(result.sourceOrigin, 'local');
  assert.equal(result.connectedSourceOrigin, origin);
  assert.equal(result.google.available, true);
});
test('an unconfigured source reports unavailable evidence, not empty successful providers', async () => {
  const deps = dependencies()!;
  const result = await createAshConnectionStatusReader({ ...deps, source: async () => ({ ...state, sourceOrigin: null, snapshot: null, configured: false }),
    sourceStatus: async () => ({ ...await deps.sourceStatus!(), sourceOrigin: null }) })('local');
  assert.equal(result.daybook.configured, false);
  assert.equal(result.daybook.hasSnapshot, false);
  assert.equal(result.google.available, false);
  assert.equal(result.projectCatalog.available, false);
});

test('diagnostics separate project registrations from other catalog entries', async () => {
  const deps = dependencies()!;
  const entry = { sourceKeys: [], title: 'Fixture', paths: [], links: [], summary: '', sourceUpdatedAt: null,
    reportedStatus: null, aliases: [], available: true, id: 'fixture', revision: 1, daybookProjectId: 'linked',
    connectedAt: at, importedUpdatedAt: null, reviewedAt: null, lastSeenAt: at, sourceMissing: false, conflict: false };
  const result = await createAshConnectionStatusReader({ ...deps, catalog: async () => ({ ...await deps.catalog!(origin),
    entries: [{ ...entry, kind: 'project' }, { ...entry, id: 'folder', kind: 'folder' }] }) })(origin);
  assert.ok('registeredProjects' in result.projectCatalog);
  assert.equal(result.projectCatalog.registeredProjects, 1);
  assert.equal(result.projectCatalog.connectedProjects, 1);
  assert.equal(result.projectCatalog.registeredItems, 2);
  assert.equal(result.projectCatalog.connectedItems, 2);
});

test('inconsistent scoped catalog evidence is rejected even when the source stayed fixed', async () => {
  const deps = dependencies()!;
  await assert.rejects(createAshConnectionStatusReader({ ...deps, catalog: async () => ({ ...await deps.catalog!(origin), sourceOrigin: 'https://other.example' }) })(origin), /changed during/);
});
