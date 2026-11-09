export type CliStatus = 'running' | 'succeeded' | 'failed' | 'uncertain';
export interface CliEvent { at: string; phase: string; message: string }
export interface CliActivity { id: string; command: string; status: CliStatus; changed: boolean; createdAt: string; updatedAt: string; events: CliEvent[] }
export interface CliActivityView { sourceOrigin: string; checkedAt: string; runs: CliActivity[] }
export function cliDisplayStatus(run: CliActivity, now = Date.now()) {
  return run.status === 'running' && now - Date.parse(run.updatedAt) > 60_000 ? 'uncertain' : run.status;
}
