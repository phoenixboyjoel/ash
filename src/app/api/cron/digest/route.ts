import { apiError, json } from '@/lib/auth';
import { requireCron, runDailyDigest } from '@/lib/messaging';

export const runtime = 'nodejs';
async function handle(request: Request) {
  try {
    requireCron(request);
    // Google refresh shares cron authentication, but SMS requires its own explicit switch.
    if (process.env.SCHEDULER_ENABLED !== 'true') return json({ state: 'disabled' });
    const result = await runDailyDigest();
    return json(result, result.state === 'unknown' ? 502 : 200);
  } catch (error) { return apiError(error); }
}
export const GET = handle;
export const POST = handle;
