import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { getSMSConnection, sendSMSTest, startSMSPairing } from '@/lib/messaging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try { await requireOwner(request); return json(await getSMSConnection()); }
  catch (error) { return apiError(error); }
}
export async function POST(request: Request) {
  try {
    await requireOwner(request); assertSameOrigin(request);
    const {action} = z.object({action:z.enum(['connect','test'])}).strict().parse(await readJson(request));
    return json(action === 'connect' ? await startSMSPairing() : await sendSMSTest());
  } catch (error) { return apiError(error); }
}
