import { apiError, AuthError, getOwner, json, requireOwner, validateAuthConfig } from '@/lib/auth';
import { hasDesktopAccess } from '@/lib/desktop-access';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    validateAuthConfig();
    const owner = await getOwner();
    let authenticated = false;
    try { await requireOwner(request); authenticated = true; } catch (error) { if (!(error instanceof AuthError) || error.status !== 401) throw error; }
    return json({ authenticated, setupRequired: !owner, desktopAccess: authenticated && hasDesktopAccess(request) });
  } catch (error) { return apiError(error); }
}
