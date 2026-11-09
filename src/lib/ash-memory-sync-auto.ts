import { createDaybookAutoWorker } from './daybook-auto';
import { ashMemorySyncEnabled, tickAshMemorySync } from './ash-memory-sync';
export function createAshMemorySyncWorker(dependencies: Parameters<typeof createDaybookAutoWorker>[0] = {}) {
  return createDaybookAutoWorker({ enabled: ashMemorySyncEnabled, tick: tickAshMemorySync, ...dependencies });
}
const registry = globalThis as typeof globalThis & { __ashMemorySyncWorker?: ReturnType<typeof createAshMemorySyncWorker> };
export function startAshMemorySync() {
  if (!ashMemorySyncEnabled() || registry.__ashMemorySyncWorker) return;
  const worker = createAshMemorySyncWorker(); registry.__ashMemorySyncWorker = worker;
  process.once('exit', () => worker.stop()); worker.start();
}
