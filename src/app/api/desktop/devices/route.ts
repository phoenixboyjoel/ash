import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { issueDesktopDevice, listDesktopDevices, revokeDesktopDevice } from '@/lib/daybook-desktop';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try { return json({ devices: await listDesktopDevices(await requireOwner(request)) }); }
  catch (error) { return apiError(error); }
}
export async function POST(request: Request) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request);
    const { label } = z.object({ label: z.string() }).strict().parse(await readJson(request));
    return json(await issueDesktopDevice(owner, label), 201);
  } catch (error) { return apiError(error); }
}
export async function DELETE(request: Request) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request);
    const { id } = z.object({ id: z.uuid() }).strict().parse(await readJson(request));
    return json(await revokeDesktopDevice(owner, id));
  } catch (error) { return apiError(error); }
}
