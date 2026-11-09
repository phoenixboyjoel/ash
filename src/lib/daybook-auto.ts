import { daybookAutoEnabled, tickDaybookAutoRefresh } from './daybook-source';

export const DAYBOOK_AUTO_TICK_MS = 30_000;
interface Timer { unref?: () => unknown }
interface Dependencies {
  enabled?: () => boolean;
  tick?: () => Promise<unknown>;
  schedule?: (callback: () => void, milliseconds: number) => Timer;
  clear?: (timer: Timer) => void;
  onError?: () => void;
}
/** Only the local server owns refresh timing. Browser tabs merely observe saved status. */
export function createDaybookAutoWorker(dependencies: Dependencies = {}) {
  const enabled = dependencies.enabled ?? daybookAutoEnabled;
  const tick = dependencies.tick ?? tickDaybookAutoRefresh;
  const schedule = dependencies.schedule ?? ((callback, milliseconds) => setInterval(callback, milliseconds));
  const clear = dependencies.clear ?? (timer => clearInterval(timer as NodeJS.Timeout));
  let timer: Timer | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  async function runNow() {
    if (stopped || !enabled() || running) return running;
    running = (async () => { try { await tick(); } catch { dependencies.onError?.(); } })();
    try { await running; } finally { running = undefined; }
  }
  function start() {
    if (timer || stopped || !enabled()) return;
    timer = schedule(() => { void runNow(); }, DAYBOOK_AUTO_TICK_MS);
    timer.unref?.();
    void runNow();
  }
  function stop() { stopped = true; if (timer) clear(timer); timer = undefined; }
  return { start, stop, runNow };
}

const registry = globalThis as typeof globalThis & { __ashDaybookAutoWorker?: ReturnType<typeof createDaybookAutoWorker> };
export function startDaybookAutoRefresh() {
  if (!daybookAutoEnabled()) return;
  if (!registry.__ashDaybookAutoWorker) {
    const worker = createDaybookAutoWorker();
    registry.__ashDaybookAutoWorker = worker;
    process.once('exit', () => worker.stop());
    worker.start();
  }
}
