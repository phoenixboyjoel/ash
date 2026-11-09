import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson } from '@/lib/auth';
import { startStudioGoogleOAuth, STUDIO_GOOGLE_RESULT_COOKIE } from '@/lib/google';

export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    z.object({}).strict().parse(await readJson(request));
    const result = await startStudioGoogleOAuth(request);
    const response = json({ url: result.url });
    response.headers.append('Set-Cookie', result.cookie);
    response.headers.append('Set-Cookie', `${STUDIO_GOOGLE_RESULT_COOKIE}=; Path=/studio-connect; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    return response;
  } catch (error) { return apiError(error); }
}
