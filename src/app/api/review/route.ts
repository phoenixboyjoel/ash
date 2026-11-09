import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { reviewItem } from '@/lib/review';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const owner = await requireOwner(request);
    assertSameOrigin(request);
    return json({ item: await reviewItem(await readJson(request), owner) });
  } catch (error) { return apiError(error); }
}
