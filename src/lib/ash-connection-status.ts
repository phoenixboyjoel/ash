import { getDaybookSource, getDaybookSourceStatus } from './daybook-source';
import { getDaybookConnectionStatus } from './daybook-connection';
import { getAshMemorySyncStatus } from './ash-memory-sync';
import { getAshMacMemoryReturnStatus } from './ash-mac-memory-return';
import { getAshMemoryVaultSyncStatus } from './ash-memory-vault-sync';
import { getCatalogState } from './ash-catalog-store';
import { OWNER_ID, StoreError } from './store';

interface Dependencies {
  source?: typeof getDaybookSource; sourceStatus?: typeof getDaybookSourceStatus;
  renewal?: typeof getDaybookConnectionStatus; outbound?: typeof getAshMemorySyncStatus;
  inbound?: typeof getAshMacMemoryReturnStatus; vault?: typeof getAshMemoryVaultSyncStatus;
  catalog?: typeof getCatalogState; now?: () => number;
}
/** A read of current saved evidence. No provider request, renewal, sync or job is invoked. */
export function createAshConnectionStatusReader(deps: Dependencies = {}) {
  return async (sourceOrigin: string, owner = OWNER_ID) => {
    if (owner !== OWNER_ID) throw new StoreError('Unknown owner.', 403);
    const source = deps.source ?? getDaybookSource;
    const state = await source(owner);
    const expectedOrigin = sourceOrigin === 'local' ? state.sourceOrigin : sourceOrigin;
    if (state.sourceOrigin !== expectedOrigin || (state.snapshot && state.snapshot.source.origin !== expectedOrigin))
      throw new StoreError('The workspace connection changed. Reload this conversation.', 409);
    const results = await Promise.allSettled([
      (deps.sourceStatus ?? getDaybookSourceStatus)(owner),
      (deps.renewal ?? getDaybookConnectionStatus)(owner),
      (deps.outbound ?? getAshMemorySyncStatus)(owner),
      (deps.inbound ?? getAshMacMemoryReturnStatus)(owner),
      (deps.vault ?? getAshMemoryVaultSyncStatus)(owner),
      expectedOrigin ? (deps.catalog ?? getCatalogState)(expectedOrigin, owner) : Promise.reject(new Error('unconfigured')),
    ] as const);
    if ((await source(owner)).sourceOrigin !== expectedOrigin) throw new StoreError('The workspace connection changed during the check. Try again in the current conversation.', 409);
    const [snapshotStatus, renewal, outbound, inbound, vault, catalog] = results;
    if ((snapshotStatus.status === 'fulfilled' && snapshotStatus.value.sourceOrigin !== expectedOrigin)
      || (catalog.status === 'fulfilled' && catalog.value.sourceOrigin !== expectedOrigin))
      throw new StoreError('The workspace connection changed during the check. Try again in the current conversation.', 409);
    const unavailable = { available: false, state: 'unavailable', explanation: 'Saved connection evidence could not be read. This is not a disconnected or empty result.' } as const;
    const receipt = (status: Awaited<ReturnType<typeof getAshMemorySyncStatus>>) => ({ available: true,
      enabled: status.enabled, state: status.state, lastAttemptAt: status.lastAttemptAt,
      lastSuccessAt: status.lastSuccessAt, nextAttemptAt: status.nextAttemptAt,
      hasError: status.state === 'error', evidence: 'saved_transfer_receipt',
      liveReachabilityChecked: false, backgroundJobExecutionVerified: false });
    return {
      observedAt: new Date((deps.now ?? Date.now)()).toISOString(), sourceOrigin, connectedSourceOrigin: expectedOrigin,
      evidence: 'saved_connection_state', liveProviderQueriesPerformed: false,
      daybook: { available: true, configured: state.configured, hasSnapshot: !!state.snapshot,
        fetchedAt: state.fetchedAt, generatedAt: state.generatedAt, stale: state.stale,
        hasError: !!state.lastError, refreshing: state.refreshing,
        automatic: snapshotStatus.status === 'fulfilled' ? {
          enabled: snapshotStatus.value.automatic.enabled, active: snapshotStatus.value.automatic.active,
          paused: snapshotStatus.value.automatic.paused, lastHeartbeatAt: snapshotStatus.value.automatic.lastHeartbeatAt,
          nextRefreshAt: snapshotStatus.value.automatic.nextRefreshAt,
        } : unavailable },
      renewal: renewal.status === 'fulfilled' ? { available: true, enabled: renewal.value.enabled,
        active: renewal.value.active, lastHeartbeatAt: renewal.value.lastHeartbeatAt,
        connections: renewal.value.connections.map(value => ({ kind: value.kind, state: value.state,
          lastRenewedAt: value.lastRenewedAt, expiresAt: value.expiresAt, nextAttemptAt: value.nextAttemptAt, hasError: !!value.error })) } : unavailable,
      google: state.snapshot ? { available: true, evidence: 'provider_successes_recorded_in_saved_snapshot',
        snapshotGeneratedAt: state.generatedAt, snapshotStale: state.stale,
        accounts: state.snapshot.health.accounts.map(account => ({ ...account })),
        accountIdentityCoverage: 'Gmail/Calendar accounts are numbered; these numbers do not establish an email-address mapping.',
        calendarEventsSaved: state.snapshot.calendar.events.length,
        calendarStaleAccountCount: state.snapshot.calendar.staleAccounts.length,
        gmailCoverage: 'Saved imported excerpts; not the full live mailbox.',
        calendarCoverage: 'Saved provider window; not every date or every calendar.',
        drive: state.snapshot.drive ? { scope: state.snapshot.drive.scope, savedFileCount: state.snapshot.drive.files.length,
          accounts: state.snapshot.drive.accounts.map(account => ({ accountEmail: account.accountEmail, enabled: account.enabled,
            lastAttemptAt: account.lastAttemptAt, lastSuccessAt: account.lastSuccessAt, stale: account.stale,
            hasError: !!account.error, coverage: account.coverage, fileCount: account.fileCount })) } : { available: false, reason: 'No Drive connection evidence in this snapshot.' },
      } : unavailable,
      macMemoryToMac: outbound.status === 'fulfilled' ? receipt(outbound.value) : unavailable,
      macReportsToAsh: inbound.status === 'fulfilled' ? receipt({ ...inbound.value, lastChangedAt: null, sequence: null }) : unavailable,
      markdownMemory: vault.status === 'fulfilled' ? { available: true, enabled: vault.value.enabled, state: vault.value.state,
        lastAttemptAt: vault.value.lastAttemptAt, lastSuccessAt: vault.value.lastSuccessAt, lastHeartbeatAt: vault.value.lastHeartbeatAt,
        pendingCount: vault.value.pendingCount, conflictCount: vault.value.conflictCount,
        lastImported: vault.value.lastImported, lastExported: vault.value.lastExported,
        hasError: vault.value.state === 'error' } : unavailable,
      projectCatalog: catalog.status === 'fulfilled' ? { available: true, observedAt: catalog.value.observedAt,
        refreshing: catalog.value.refreshing, hasError: !!catalog.value.lastError,
        registeredItems: catalog.value.entries.length, connectedItems: catalog.value.entries.filter(entry => !!entry.daybookProjectId).length,
        registeredProjects: catalog.value.entries.filter(entry => entry.kind === 'project').length,
        connectedProjects: catalog.value.entries.filter(entry => entry.kind === 'project' && !!entry.daybookProjectId).length,
        savedChatMetadata: catalog.value.chats.length, fullHistorySynchronized: false,
        sources: catalog.value.sources.map(value => ({ key: value.key, state: value.state, observedAt: value.observedAt, count: value.count, hasError: !!value.error })) } : unavailable,
    };
  };
}
export const getAshConnectionStatusView = createAshConnectionStatusReader();
