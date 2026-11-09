import { json } from '@/lib/auth';
import { completeGoogleOAuth, googleCallbackRedirect, googleOAuthCallbackIntent, googleOAuthCookie, studioGoogleCallbackRedirect, studioGoogleRetryRedirect } from '@/lib/google';

export const runtime = 'nodejs';
export async function GET(request: Request) {
  // A top-level Google redirect lacks the Strict session cookie. The separate short-lived,
  // encrypted Lax cookie and single-use state retain the initiating session binding.
  const intent = googleOAuthCallbackIntent(request);
  try {
    const result = await completeGoogleOAuth(request);
    if (result.flow === 'studio-connect') return studioGoogleCallbackRedirect('connected', result.sessionVersion);
    return googleCallbackRedirect('connected');
  }
  catch {
    try {
      if (intent?.flow === 'studio-connect') return studioGoogleCallbackRedirect('error', intent.sessionVersion);
      return intent?.flow === 'owner' ? googleCallbackRedirect('error') : studioGoogleRetryRedirect();
    }
    catch { return json({ error: 'Google connection could not be completed. Open the organizer and try again.' }, 400, { 'Set-Cookie': googleOAuthCookie('', true), 'Referrer-Policy': 'no-referrer' }); }
  }
}
