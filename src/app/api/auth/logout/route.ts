import { apiError, assertSameOrigin, clearSessionCookie, json, logoutOwner, requireOwner } from '@/lib/auth';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request); await logoutOwner(owner);
    return json({ authenticated: false }, 200, { 'Set-Cookie': clearSessionCookie() });
  } catch (error) { return apiError(error); }
}
