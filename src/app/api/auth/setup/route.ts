import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, sessionCookie, setupOwner } from '@/lib/auth';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const { token, password } = z.object({ token: z.string().max(1024), password: z.string().min(12).max(256) }).strict().parse(await readJson(request));
    return json({ authenticated: true }, 201, { 'Set-Cookie': sessionCookie(await setupOwner(token, password)) });
  } catch (error) { return apiError(error); }
}
