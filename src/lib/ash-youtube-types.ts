import { z } from 'zod';

/** Only channel destinations, never a video, search, login or arbitrary external URL. */
export function youtubeChannelUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname) || url.port || url.username || url.password || url.search || url.hash) return null;
    if (!/^\/(?:@[^/\s?#]{1,100}|channel\/UC[A-Za-z0-9_-]{22}|(?:c|user)\/[A-Za-z0-9._-]{1,100})\/?$/u.test(url.pathname)) return null;
    return `https://www.youtube.com${url.pathname.replace(/\/$/, '')}`;
  } catch { return null; }
}
export const youtubeStatusLabels = { unknown: 'Needs confirmation', active: 'Active', paused: 'Paused', planned: 'Planned', hidden: 'Hidden' } as const;
export const youtubeChannelSettingsSchema = z.object({
  kind: z.enum(['folder', 'project']), id: z.uuid(),
  status: z.enum(['unknown', 'active', 'paused', 'planned', 'hidden']),
  name: z.string().trim().max(80).refine(value => !/[\u0000-\u001f\u007f]/.test(value), 'Use a single-line channel name.'),
  url: z.string().trim().max(300).refine(value => !value || !!youtubeChannelUrl(value), 'Use an HTTPS YouTube channel or handle URL, without query parameters.'),
  focus: z.string().trim().max(600),
}).strict();
export const youtubeChannelSavedSchema = youtubeChannelSettingsSchema.extend({ updatedAt: z.iso.datetime() }).strict();
export type YouTubeChannelSettings = z.infer<typeof youtubeChannelSettingsSchema>;
export type YouTubeChannelSaved = z.infer<typeof youtubeChannelSavedSchema>;
export const channelKey = (value: Pick<YouTubeChannelSettings, 'kind' | 'id'>) => `${value.kind}:${value.id}`;
