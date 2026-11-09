import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { updateItem } from '@/lib/store';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request);
    return json({ item: await updateItem((await context.params).id, await readJson(request), owner) });
  } catch (error) { return apiError(error); }
}
