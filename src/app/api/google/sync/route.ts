import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { runGoogleAutoSync, syncGoogle } from '@/lib/google';

export const runtime = 'nodejs';
export const maxDuration = 300;
export async function POST(request: Request) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request);
    const { accountId, automatic } = z.object({ accountId: z.uuid().optional(), automatic: z.literal(true).optional() }).strict()
      .refine(value => !value.automatic || !value.accountId, 'Automatic refresh selects due accounts.').parse(request.body ? await readJson(request) : {});
    if (automatic) return json(await runGoogleAutoSync(owner, 'browser'));
    return json(await syncGoogle(owner, accountId));
  } catch (error) { return apiError(error); }
}
