import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { db, StoreError } from '@/lib/store';
import { feedbackForTurn, readScorecard, saveWorkerFeedback } from '@/lib/ash-scorecard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function requireMac() {
  if (process.env.ASH_DATA_HOST !== 'mac') throw new StoreError('Worker scorecards are available on the ASH Mac server.',503);
}

export async function GET(request: Request) {
  try {
    requireMac();
    const owner = await requireOwner(request);
    const params = new URL(request.url).searchParams;
    if (params.has('requestId')) return json(await feedbackForTurn(await db(),owner,z.uuid().parse(params.get('requestId'))));
    const period = z.enum(['week','all']).parse(params.get('period') ?? 'week');
    const since = period === 'week' ? new Date(Date.now() - 7 * 86400_000).toISOString() : '';
    return json(await readScorecard(await db(),owner,since));
  } catch (error) { return apiError(error); }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    requireMac();
    const owner = await requireOwner(request);
    return json(await saveWorkerFeedback(await db(),owner,await readJson(request)));
  } catch (error) { return apiError(error); }
}
