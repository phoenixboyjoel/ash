import { apiError, json, requireOwner } from '@/lib/auth';
import { getSettings, listItems } from '@/lib/store';
import { readGoogleEvents } from '@/lib/google';
import { exportEmailSorting } from '@/lib/email-triage';
import { listFoodVisits } from '@/lib/food';
import { exportAshConversations } from '@/lib/ash-chat-store';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const [items, settings, calendar, emailSorting, foodVisits, ashConversations] = await Promise.all([listItems(owner), getSettings(owner), readGoogleEvents(owner), exportEmailSorting(owner), listFoodVisits(owner), exportAshConversations(owner)]);
    return json({ formatVersion: 5, exportedAt: new Date().toISOString(), items, settings, calendar, emailSorting, foodVisits, ashConversations }, 200, { 'Content-Disposition': 'attachment; filename="life-organizer-export.json"' });
  } catch (error) { return apiError(error); }
}
