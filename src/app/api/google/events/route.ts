import { apiError, json, requireOwner } from '@/lib/auth';
import { readGoogleEvents } from '@/lib/google';

export const runtime = 'nodejs';
export async function GET(request: Request) {
  try { return json(await readGoogleEvents(await requireOwner(request))); }
  catch (error) { return apiError(error); }
}
