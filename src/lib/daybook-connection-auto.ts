import { createDaybookAutoWorker } from './daybook-auto';
import { daybookRenewalEnabled, tickDaybookConnectionRenewal } from './daybook-connection';

/** A separate worker keeps renewal independent of a paused or disabled snapshot refresh. */
export function createDaybookRenewalWorker(dependencies: Parameters<typeof createDaybookAutoWorker>[0] = {}) {
  return createDaybookAutoWorker({ enabled: daybookRenewalEnabled, tick: tickDaybookConnectionRenewal, ...dependencies });
}

const registry = globalThis as typeof globalThis & { __ashDaybookRenewalWorker?: ReturnType<typeof createDaybookRenewalWorker> };
export function startDaybookConnectionRenewal() {
  if (!daybookRenewalEnabled() || registry.__ashDaybookRenewalWorker) return;
  const worker = createDaybookRenewalWorker();
  registry.__ashDaybookRenewalWorker = worker;
  process.once('exit', () => worker.stop());
  worker.start();
}
