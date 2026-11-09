import { apiError, json, readJson } from '@/lib/auth';
import { applyDaybookActions, requireActionDevice } from '@/lib/daybook-actions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  try { return json(await applyDaybookActions(await requireActionDevice(request), await readJson(request))); }
  catch (error) { return apiError(error); }
}
