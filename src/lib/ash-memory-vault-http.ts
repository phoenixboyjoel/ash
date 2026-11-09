import { apiError, json, requireOwner } from './auth';
import { getAshMemoryVaultSyncStatus } from './ash-memory-vault-sync';
import { isLocalAshRuntime } from './runtime-mode';
import { StoreError } from './store';

/** Observes persisted worker results. A browser read never runs synchronization. */
export function createAshMemoryVaultStatusHandler(dependencies: {
  status?: typeof getAshMemoryVaultSyncStatus; env?: () => NodeJS.ProcessEnv;
} = {}) {
  return async (request: Request) => {
    try {
      const owner = await requireOwner(request);
      const env = (dependencies.env ?? (() => process.env))();
      let local = false;
      try {
        const app = new URL(env.APP_URL || '');
        local = isLocalAshRuntime(env) && ['http:', 'https:'].includes(app.protocol) &&
          ['localhost', '127.0.0.1', '[::1]'].includes(app.hostname) && app.pathname === '/' &&
          !app.search && !app.hash && !app.username && !app.password;
      } catch { /* Missing configuration is not local access. */ }
      if (!local) throw new StoreError('Local memory sync is available in the ASH desktop app.', 503);
      return json(await (dependencies.status ?? getAshMemoryVaultSyncStatus)(owner));
    } catch (error) { return apiError(error); }
  };
}
