import { isLocalAshRuntime } from './lib/runtime-mode';

export async function register() {
  // Local connection maintenance is separate from hosted Google import schedules.
  if (process.env.NEXT_RUNTIME !== 'nodejs' || !isLocalAshRuntime()) return;
  if (process.env.ASH_ROUTINES_ENABLED === '1' && process.env.ASH_DATA_HOST === 'mac') {
    const { startAshRoutineRuntime } = await import('./lib/ash-routines-runtime');
    await startAshRoutineRuntime();
  }
  const { startAshMeetingWorker } = await import('./lib/ash-meetings');
  startAshMeetingWorker();
  if (process.env.ASH_DAYBOOK_AUTO_RENEW === '1') {
    const { startDaybookConnectionRenewal } = await import('./lib/daybook-connection-auto');
    startDaybookConnectionRenewal();
  }
  if (process.env.ASH_DAYBOOK_AUTO_REFRESH === '1') {
    const { startDaybookAutoRefresh } = await import('./lib/daybook-auto');
    startDaybookAutoRefresh();
  }
  if (process.env.ASH_MAC_MEMORY_SYNC === '1') {
    const { startAshMemorySync } = await import('./lib/ash-memory-sync-auto');
    startAshMemorySync();
  }
  if (process.env.ASH_MEMORY_VAULT_SYNC === '1') {
    const { startAshMemoryVaultSync } = await import('./lib/ash-memory-vault-auto');
    startAshMemoryVaultSync();
  }
  if (process.env.ASH_MAC_MEMORY_RETURN === '1') {
    const { startAshMacMemoryReturn } = await import('./lib/ash-mac-memory-return-auto');
    startAshMacMemoryReturn();
  }
  if (process.env.ASH_CATALOG_ENABLED === '1') {
    const {startAshCatalog}=await import('./lib/ash-catalog-auto');
    startAshCatalog();
  }
}
