import { timingSafeEqual } from 'node:crypto';
import { isDesktopRuntime } from './runtime-mode';

const CAPABILITY = /^[a-f\d]{64}$/i;

/** The native shell supplies this launch-scoped capability; page scripts never receive it. */
export function hasDesktopAccess(request: Request, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isDesktopRuntime(env)) return false;
  const expected = env.ASH_DESKTOP_ACCESS_TOKEN;
  const supplied = request.headers.get('x-ash-desktop-access');
  if (!expected || !CAPABILITY.test(expected) || !supplied || !CAPABILITY.test(supplied)
      || expected === env.ASH_DESKTOP_LAUNCH_TOKEN) return false;
  try {
    const origin = new URL(env.APP_URL!).origin;
    // NextRequest exposes a NextURL-normalized URL that changes 127.0.0.1 to
    // localhost. Read the underlying Web Request URL without cloning or reading
    // its body, so exact-origin checks still use the address actually requested.
    const requestUrl: unknown = Reflect.get(Request.prototype, 'url', request);
    if (typeof requestUrl !== 'string') return false;
    const url = new URL(requestUrl);
    if (url.origin !== origin || !requestUrl.startsWith(`${origin}/api/`)
        || !url.pathname.startsWith('/api/') || url.username || url.password || url.hash
        || /[\u0000-\u0020\u007f\\]/.test(requestUrl)) return false;
    const requestOrigin = request.headers.get('origin');
    if ((requestOrigin !== null && requestOrigin !== origin) || request.headers.get('sec-fetch-site') === 'cross-site') return false;
    return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
  } catch { return false; }
}
