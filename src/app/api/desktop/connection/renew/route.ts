import { apiError, json, readJson } from '@/lib/auth';
import { renewDaybookConnection, requireRenewalGrant } from '@/lib/daybook-renewal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  try { return json(await renewDaybookConnection(await requireRenewalGrant(request), await readJson(request))); }
  catch (error) { return apiError(error); }
}
