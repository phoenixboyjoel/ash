import { timingSafeEqual } from 'node:crypto';
import { isDesktopRuntime } from '@/lib/runtime-mode';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Launch-bound readiness only. This capability grants no access to organizer records. */
export async function GET(request: Request) {
  const token = process.env.ASH_DESKTOP_LAUNCH_TOKEN;
  const supplied = request.headers.get('x-ash-desktop-token');
  const matching = typeof token === 'string' && Buffer.byteLength(token) >= 32 && Buffer.byteLength(token) <= 512 &&
    typeof supplied === 'string' && Buffer.byteLength(supplied) === Buffer.byteLength(token) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
  if (!isDesktopRuntime() || !matching) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return Response.json({ ready: true, app: 'ash-desktop', launchToken: token },
    { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
