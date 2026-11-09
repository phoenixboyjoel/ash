import { apiError, json, requireOwner } from '@/lib/auth';
import { getAshMemorySyncStatus } from '@/lib/ash-memory-sync';
import { getAshMacMemoryReturnStatus } from '@/lib/ash-mac-memory-return';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Saved receipts only. Viewing the dashboard never invokes or retries Mac work. */
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const [outbound, inbound] = await Promise.all([getAshMemorySyncStatus(owner), getAshMacMemoryReturnStatus(owner)]);
    return json({ outbound, inbound });
  } catch (error) { return apiError(error); }
}
