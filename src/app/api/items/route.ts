import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { createItem, listItems } from '@/lib/store';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try { return json({ items: await listItems(await requireOwner(request)) }); } catch (error) { return apiError(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request);
    return json({ item: await createItem(await readJson(request), owner) }, 201);
  } catch (error) { return apiError(error); }
}
