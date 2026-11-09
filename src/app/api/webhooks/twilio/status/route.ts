import { apiError } from '@/lib/auth';
import { readTwilioRequest, recordDeliveryStatus, twiml } from '@/lib/messaging';

export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    const params = await readTwilioRequest(request);
    await recordDeliveryStatus(new URL(request.url).searchParams.get('key') || '', params);
    return twiml();
  } catch (error) { return apiError(error); }
}
