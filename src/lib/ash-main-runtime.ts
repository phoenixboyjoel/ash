import { getAshConnectionStatus, runAshTurn, type AshTurnOptions, type AshConnectionStatus } from './ash-codex';
import { createLocalAssistant } from './ash-local-assistant';
import { AshRuntimeError } from './ash-codex';

const shared = globalThis as typeof globalThis & { __ashMacMainAssistant?: ReturnType<typeof createLocalAssistant> };
const local = shared.__ashMacMainAssistant ??= createLocalAssistant();
function selected() {
  const value = process.env.ASH_MAIN_RUNTIME;
  if (value && value !== 'mac-ollama' && value !== 'codex') throw new AshRuntimeError('runtime_unavailable', 'ASH main runtime is not configured correctly. No fallback was started.');
  return value === 'mac-ollama';
}
export async function getMainAshConnectionStatus(): Promise<AshConnectionStatus> {
  try { return selected() ? local.status() : getAshConnectionStatus(); }
  catch (error) { return { available: false, reason: error instanceof Error ? error.message : 'ASH main runtime is unavailable.' }; }
}
export async function runMainAshTurn(options: AshTurnOptions) {
  return selected() ? local.run(options) : runAshTurn(options);
}
