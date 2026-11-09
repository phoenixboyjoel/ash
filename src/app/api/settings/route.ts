import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { getSettings, updateSettings } from '@/lib/store';
import { smsConfigured, smsPhoneVerified } from '@/lib/messaging';
import type { OrganizerSettings } from '@/lib/types';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
async function integrationStatus(settings: OrganizerSettings) {
  return {
    ai: !!(process.env.AI_BASE_URL && process.env.AI_API_KEY && process.env.AI_MODEL),
    sms: smsConfigured(),
    smsVerified: await smsPhoneVerified(settings.phone),
    cloud: /^(libsql|https):\/\//.test(process.env.DATABASE_URL || process.env.TURSO_DATABASE_URL || ''),
    scheduler: !!(process.env.CRON_SECRET && process.env.SCHEDULER_ENABLED === 'true'),
  };
}
export async function GET(request: Request) {
  try {
    const settings = await getSettings(await requireOwner(request));
    return json({ settings, integrationStatus: await integrationStatus(settings) });
  } catch (error) { return apiError(error); }
}
export async function PUT(request: Request) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request);
    const settings = await updateSettings(await readJson(request), owner);
    return json({ settings, integrationStatus: await integrationStatus(settings) });
  } catch (error) { return apiError(error); }
}
