import { z } from 'zod';
import { apiError, assertSameOrigin, json, loginOwner, readJson, sessionCookie } from '@/lib/auth';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const { password } = z.object({ password: z.string().min(1).max(256) }).strict().parse(await readJson(request));
    return json({ authenticated: true }, 200, { 'Set-Cookie': sessionCookie(await loginOwner(password)) });
  } catch (error) { return apiError(error); }
}
