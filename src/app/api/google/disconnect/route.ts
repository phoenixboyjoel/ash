import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { disconnectGoogle } from '@/lib/google';

export const runtime = 'nodejs';
async function disconnect(request: Request) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request);
    const { accountId } = z.object({ accountId: z.uuid() }).strict().parse(await readJson(request));
    return json(await disconnectGoogle(accountId, owner));
  } catch (error) { return apiError(error); }
}
export const POST = disconnect;
export const DELETE = disconnect;
