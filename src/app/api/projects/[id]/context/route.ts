import { apiError, json, requireOwner } from '@/lib/auth';
import { buildProjectContext, formatProjectBriefing } from '@/lib/project-context';
import { getSettings, listItems, StoreError } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request, route: { params: Promise<{ id: string }> }) {
  try {
    const owner = await requireOwner(request);
    const { id } = await route.params;
    const [items, settings] = await Promise.all([listItems(owner), getSettings(owner)]);
    const context = buildProjectContext(items, id, { timezone: settings.timezone });
    if (!context) throw new StoreError('Project not found.', 404);
    return json({ context, briefing: formatProjectBriefing(context) });
  } catch (error) { return apiError(error); }
}
