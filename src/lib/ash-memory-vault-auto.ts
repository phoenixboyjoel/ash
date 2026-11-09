import { createDaybookAutoWorker } from './daybook-auto';
import { ashMemoryVaultSyncEnabled, tickAshMemoryVaultSync } from './ash-memory-vault-sync';

export function createAshMemoryVaultWorker(dependencies: Parameters<typeof createDaybookAutoWorker>[0] = {}) {
  return createDaybookAutoWorker({ enabled: ashMemoryVaultSyncEnabled, tick: tickAshMemoryVaultSync, ...dependencies });
}
const registry = globalThis as typeof globalThis & { __ashMemoryVaultWorker?: ReturnType<typeof createAshMemoryVaultWorker> };
export function startAshMemoryVaultSync() {
  if (!ashMemoryVaultSyncEnabled() || registry.__ashMemoryVaultWorker) return;
  const worker = createAshMemoryVaultWorker(); registry.__ashMemoryVaultWorker = worker;
  process.once('exit', () => worker.stop()); worker.start();
}
