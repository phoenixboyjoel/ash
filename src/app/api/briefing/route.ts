import { apiError, json, requireOwner } from '@/lib/auth';
import { buildBriefing } from '@/lib/briefing';
import { getSettings, listItems } from '@/lib/store';
import { readGoogleEvents } from '@/lib/google';

export const runtime = 'nodejs';
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const [items, settings, calendar] = await Promise.all([listItems(owner), getSettings(owner), readGoogleEvents(owner)]);
    return json(buildBriefing(items, settings, new Date(), calendar.events, calendar.staleAccounts.length > 0));
  } catch (error) { return apiError(error); }
}
