import { apiError, json } from '@/lib/auth';
import { authorizeGoogleCron, runGoogleAutoSync } from '@/lib/google';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: Request) {
  try {
    authorizeGoogleCron(request);
    return json(await runGoogleAutoSync('owner', 'cron'));
  } catch (error) { return apiError(error); }
}
