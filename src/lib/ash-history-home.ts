import type { AshHomeConversation } from './ash-home-types';
import type { HistoryMetadata } from './ash-history-store';

/** Exact source identities only. An export never guesses membership from titles. */
export function mergeHistoryIntoHome(chats: AshHomeConversation[], history: HistoryMetadata[], sourceProjects: Map<string, string[]>): AshHomeConversation[] {
  const result = new Map(chats.map(chat => [chat.key, { ...chat, projectIds: [...chat.projectIds] }]));
  for (const item of history) {
    const key = `catalog:chatgpt:${item.id}`;
    const previous = result.get(key);
    const explicitProjects = item.projectId ? sourceProjects.get(`desktop:chatgpt:${item.projectId}`) ?? [] : [];
    // An older export may precede a later source-project move. Existing catalog
    // membership wins; export membership fills a missing association only.
    const projectIds = [...new Set(previous?.projectIds.length ? previous.projectIds : explicitProjects)];
    const updatedAt = [previous?.updatedAt, item.updatedAt].filter((value): value is string => !!value).sort().at(-1) ?? null;
    result.set(key, {
      key, title: previous?.title ?? item.title, summary: previous?.summary || 'Conversation saved from your ChatGPT export.',
      updatedAt, kind: 'catalog', source: 'chatgpt', projectIds, starred: previous?.starred ?? false,
      available: true, url: previous?.url ?? `https://chatgpt.com/c/${item.id}`, projectId: null,
      historyId: item.id, historyWarnings: item.warnings.length, sourceArchived: item.archived === true,
    });
  }
  return [...result.values()];
}
