import { isLocalAshRuntime } from './runtime-mode';
export const ASH_ROUTINES_TICK_MS = 30_000;
interface Timer { unref?: () => unknown }
interface Dependencies { enabled?: () => boolean; schedule?: (callback: () => void, milliseconds: number) => Timer; clear?: (timer: Timer) => void; onError?: () => void }
export function ashRoutinesEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.ASH_ROUTINES_ENABLED === '1' && isLocalAshRuntime(env) && env.ASH_DATA_HOST !== 'pc-client';
}
/** The central local-core owns timing; browser tabs only read saved status. */
export function createAshRoutinesWorker(service: { tick: () => Promise<unknown> }, dependencies: Dependencies = {}) {
  const enabled = dependencies.enabled ?? ashRoutinesEnabled;
  const schedule = dependencies.schedule ?? ((callback, milliseconds) => setInterval(callback, milliseconds));
  const clear = dependencies.clear ?? (timer => clearInterval(timer as NodeJS.Timeout));
  let timer: Timer | undefined; let running: Promise<void> | undefined; let stopped = false;
  async function runNow() {
    if (stopped || !enabled() || running) return running;
    running = (async () => { try { await service.tick(); } catch { dependencies.onError?.(); } })();
    try { await running; } finally { running = undefined; }
  }
  function start() {
    if (stopped || timer || !enabled()) return;
    timer = schedule(() => { void runNow(); }, ASH_ROUTINES_TICK_MS); timer.unref?.(); void runNow();
  }
  function stop() { stopped = true; if (timer) clear(timer); timer = undefined; }
  return { start, stop, runNow };
}
