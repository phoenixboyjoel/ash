import type { AshChatActivity } from './ash-chat-events';

export const ASH_WORKSPACE_UPDATED = 'ash-workspace-updated';
type Message = { id: string; requestId?: string; role: string; status?: string; activity?: AshChatActivity[] };
const toolTypes = new Set(['dynamicToolCall', 'mcpToolCall', 'commandExecution', 'fileChange']);

/** Initial history is a baseline, not a new change. Stream and saved messages share request identities. */
export function createAshWorkspaceChangeObserver() {
  let initialized = false;
  let seen = new Map<string, Set<string>>();
  return (messages: readonly Message[]) => {
    const next = new Map<string, Set<string>>();
    let changed = false;
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      const key = message.requestId || message.id;
      const signals = new Set<string>();
      for (const activity of message.activity ?? []) {
        if (activity.status === 'completed' && toolTypes.has(activity.type)) signals.add(`tool:${activity.id}`);
      }
      // A stopped or failed turn can still have completed changes. Reloading is not a success claim.
      if (['completed', 'failed', 'interrupted'].includes(message.status ?? '')) signals.add('terminal');
      if (initialized && [...signals].some(signal => !seen.get(key)?.has(signal))) changed = true;
      next.set(key, signals);
    }
    seen = next; initialized = true;
    return changed;
  };
}

export function notifyAshWorkspaceChanged(sourceOrigin: string, target: EventTarget = window) {
  target.dispatchEvent(new CustomEvent(ASH_WORKSPACE_UPDATED, { detail: { sourceOrigin } }));
}

type Visibility = EventTarget & { readonly visibilityState: string };
/** Coalesce notifications into read-only refreshes, including changes arriving during a read. */
export function watchAshWorkspaceRefresh(sourceOrigin: string | null | undefined, refresh: () => void | Promise<unknown>, options: {
  target?: EventTarget; visibility?: Visibility; delayMs?: number; paused?: () => boolean;
} = {}) {
  if (!sourceOrigin) return () => {};
  const target = options.target ?? window, visibility = options.visibility ?? document, delay = options.delayMs ?? 200;
  let disposed = false, pending = false, running = false, timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (disposed || !pending || running || timer || visibility.visibilityState === 'hidden') return;
    timer = setTimeout(() => { timer = undefined; void run(); }, delay);
  };
  const run = async () => {
    if (disposed || !pending || running || visibility.visibilityState === 'hidden') return;
    if (options.paused?.()) { schedule(); return; }
    pending = false; running = true;
    try { await refresh(); } catch { /* Each board retains its own read-error display. */ }
    finally { running = false; schedule(); }
  };
  const receive = (event: Event) => {
    if ((event as CustomEvent<{ sourceOrigin?: unknown }>).detail?.sourceOrigin !== sourceOrigin) return;
    pending = true; schedule();
  };
  target.addEventListener(ASH_WORKSPACE_UPDATED, receive);
  visibility.addEventListener('visibilitychange', schedule);
  return () => {
    disposed = true; if (timer) clearTimeout(timer);
    target.removeEventListener(ASH_WORKSPACE_UPDATED, receive);
    visibility.removeEventListener('visibilitychange', schedule);
  };
}
