/** Shared presentation contract. Tool output is data; no activity executes in the browser. */
export interface AshChatActivity {
  id: string;
  type: string;
  title: string;
  status: 'running' | 'completed' | 'failed';
  detail?: string;
}
export interface AshChatQuestion {
  id: string;
  kind: 'input' | 'approval' | 'elicitation';
  title: string;
  questions: Array<{ id: string; header: string; question: string; isOther?: boolean; isSecret?: boolean;
    options?: Array<{ label: string; description: string }> }>;
  url?: string;
}
export interface AshChatAnswers { answers: Record<string, { answers: string[] }> }
export const ASH_ACTIVITY_LIMIT = 120;

/** Connector sign-in can use HTTPS or a local HTTP callback, never credentials or executable schemes. */
export function safeAshQuestionUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
    return !url.username && !url.password && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ? url.href : null;
  } catch { return null; }
}

export function mergeAshActivity(current: AshChatActivity[], activity: AshChatActivity): AshChatActivity[] {
  const clean: AshChatActivity = { id: activity.id.slice(0, 200), type: activity.type.slice(0, 80),
    title: activity.title.slice(0, 240), status: activity.status,
    ...(activity.detail ? { detail: activity.detail.slice(0, 2000) } : {}) };
  if (!clean.id || !['running', 'completed', 'failed'].includes(clean.status)) return current;
  const existing = current.findIndex(item => item.id === clean.id);
  if (existing >= 0) return current.map((item, index) => index === existing ? clean : item);
  const updated = [...current, clean];
  if (updated.length <= ASH_ACTIVITY_LIMIT) return updated;
  const route = updated.find(item => item.type === 'routing' && item.id === 'routing');
  return route ? [route, ...updated.filter(item => item !== route).slice(1 - ASH_ACTIVITY_LIMIT)] : updated.slice(-ASH_ACTIVITY_LIMIT);
}
