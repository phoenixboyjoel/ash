import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson } from '@/lib/auth';
import { startGoogleOAuth } from '@/lib/google';

export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const input = z.object({ capability: z.enum(['calendar', 'gmail', 'drive']), accountId: z.uuid().optional(), expectedEmail: z.email().max(320).optional() }).strict().parse(await readJson(request));
    const result = await startGoogleOAuth(request, input.capability, input.accountId, Date.now(), input.expectedEmail);
    return json({ url: result.url }, 200, { 'Set-Cookie': result.cookie });
  } catch (error) { return apiError(error); }
}
