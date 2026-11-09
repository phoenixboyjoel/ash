/** Browser-owned unsent drafts and ambiguous receipts. Never submits or retargets a message. */
export type AshPendingSubmission = { message: string; requestId: string };
export type AshChatDraft = { version: 1; draft: string; pending: AshPendingSubmission | null };
export type AshChatDraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const memory = new Map<string, AshChatDraft>();
const MAX_MESSAGE = 6_000;

export function ashChatDraftKey(sourceOrigin: string, scope: 'home' | 'project', projectId?: string) {
  if (!sourceOrigin || (scope === 'project' && !projectId)) throw new Error('A saved draft needs its exact conversation context.');
  return `ash:chat-draft:v1:${JSON.stringify([sourceOrigin, scope, scope === 'project' ? projectId : null])}`;
}

export function parseAshChatDraft(raw: string | null): AshChatDraft | null {
  if (!raw || raw.length > 80_000) return null;
  try {
    const value = JSON.parse(raw);
    if (value?.version !== 1 || typeof value.draft !== 'string' || value.draft.length > MAX_MESSAGE) return null;
    const p = value.pending;
    if (p !== null && (!p || typeof p.message !== 'string' || !p.message.trim() || p.message.length > MAX_MESSAGE ||
      typeof p.requestId !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(p.requestId))) return null;
    return { version: 1, draft: value.draft, pending: p ? { message: p.message, requestId: p.requestId } : null };
  } catch { return null; }
}

export function readAshChatDraft(key: string, storage: AshChatDraftStorage): AshChatDraft {
  try {
    const saved = parseAshChatDraft(storage.getItem(key));
    if (saved) { memory.set(key, saved); return saved; }
    memory.delete(key);
    return { version: 1, draft: '', pending: null };
  } catch { /* The current-window copy is still useful if local storage is unavailable. */ }
  return memory.get(key) ?? { version: 1, draft: '', pending: null };
}

/** Returns false when a receipt cannot survive a full app close; callers must not send in that case. */
export function writeAshChatDraft(key: string, value: AshChatDraft, storage: AshChatDraftStorage): boolean {
  memory.set(key, { ...value, pending: value.pending ? { ...value.pending } : null });
  try {
    if (!value.draft && !value.pending) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
    return true;
  } catch { return false; }
}
