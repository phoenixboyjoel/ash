import type { OrganizerItem } from './types';

export function isPendingReview(item: OrganizerItem, today: string): boolean {
  return item.kind === 'note' && !item.reviewedAt && item.status !== 'done' && item.status !== 'archived' && (!item.deferUntil || item.deferUntil <= today);
}

export function reviewSource(source: string): string {
  const names: Record<string, string> = { gmail: 'Gmail snippet', chatgpt: 'ChatGPT conversation', claude: 'Claude conversation', paste: 'Pasted conversation', capture: 'Quick capture', sms: 'Text message', app: 'Daybook note' };
  return names[source.replace(/-import$/, '')] || 'Saved capture';
}
