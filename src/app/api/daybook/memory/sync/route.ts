import { apiError, json, requireOwner } from '@/lib/auth';
import { getAshMemorySyncStatus } from '@/lib/ash-memory-sync';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try { return json(await getAshMemorySyncStatus(await requireOwner(request))); }
  catch (error) { return apiError(error); }
}
