import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { StudioGoogleConnect } from '@/components/studio-google-connect';
import { googleConfiguration, readStudioGoogleResult, STUDIO_GOOGLE_EMAIL, STUDIO_GOOGLE_RESULT_COOKIE } from '@/lib/google';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Connect Google Drive · ASH', robots: { index: false, follow: false }, referrer: 'no-referrer' };

export default async function StudioConnect({ searchParams }: { searchParams: Promise<{ retry?: string }> }) {
  const cookieStore = await cookies();
  // Only the authenticated callback receipt reports a result; query parameters do not.
  const result = await readStudioGoogleResult(cookieStore.get(STUDIO_GOOGLE_RESULT_COOKIE)?.value || '');
  const retry = (await searchParams).retry === '1';
  // An expired/missing callback cookie may show a generic retry prompt, never success.
  return <StudioGoogleConnect email={STUDIO_GOOGLE_EMAIL} result={retry ? 'error' : result} configured={googleConfiguration().configured} />;
}
