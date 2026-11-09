import { apiError, json, requireOwner } from '@/lib/auth';
import { getDaybookProjectContext } from '@/lib/daybook-source';
import { formatProjectBriefing } from '@/lib/project-context';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request, route: { params: Promise<{ id: string }> }) {
  try {
    const owner = await requireOwner(request);
    const context = await getDaybookProjectContext((await route.params).id, owner);
    return json({ context, briefing: formatProjectBriefing(context) });
  } catch (error) { return apiError(error); }
}
