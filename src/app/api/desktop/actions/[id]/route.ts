import { apiError, json } from '@/lib/auth';
import { readActionReceipt, requireActionDevice } from '@/lib/daybook-actions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request, route: { params: Promise<{ id: string }> }) {
  try { return json(await readActionReceipt(await requireActionDevice(request), (await route.params).id)); }
  catch (error) { return apiError(error); }
}
