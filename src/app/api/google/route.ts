import { apiError, json, requireOwner } from '@/lib/auth';
import { getGoogleStatus } from '@/lib/google';

export const runtime = 'nodejs';
export async function GET(request: Request) {
  try { return json(await getGoogleStatus(await requireOwner(request))); }
  catch (error) { return apiError(error); }
}
