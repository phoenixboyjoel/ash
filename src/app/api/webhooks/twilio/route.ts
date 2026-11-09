import { apiError } from '@/lib/auth';
import { ingestSMS, readTwilioRequest, twiml } from '@/lib/messaging';

export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    const result = await ingestSMS(await readTwilioRequest(request));
    return twiml(result.reply);
  } catch (error) { return apiError(error); }
}
