import { createDaybookAutoWorker } from './daybook-auto';
import { ashMacMemoryReturnEnabled, tickAshMacMemoryReturn } from './ash-mac-memory-return';
export function createAshMacMemoryReturnWorker(dependencies: Parameters<typeof createDaybookAutoWorker>[0] = {}) {
  return createDaybookAutoWorker({ enabled:ashMacMemoryReturnEnabled,tick:tickAshMacMemoryReturn,...dependencies });
}
const registry = globalThis as typeof globalThis & { __ashMacMemoryReturnWorker?: ReturnType<typeof createAshMacMemoryReturnWorker> };
export function startAshMacMemoryReturn() {
  if (!ashMacMemoryReturnEnabled() || registry.__ashMacMemoryReturnWorker) return;
  const worker = createAshMacMemoryReturnWorker(); registry.__ashMacMemoryReturnWorker = worker;
  process.once('exit',()=>worker.stop()); worker.start();
}
