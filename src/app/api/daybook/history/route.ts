import { z } from 'zod';
import { apiError, json, requireOwner } from '@/lib/auth';
import { readHistory } from '@/lib/ash-history-store';
import { StoreError } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const params = new URL(request.url).searchParams;
    const id = z.uuid().parse(params.get('id'));
    const origin = z.string().min(1).max(2048).parse(params.get('sourceOrigin'));
    const conversation = await readHistory(origin, id, owner);
    if (!conversation) throw new StoreError('This conversation has not been imported on this device.', 404);
    const response = json(conversation);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error) { return apiError(error); }
}
