import { meetingHandlers } from '@/lib/ash-meeting-http';
export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };
export async function GET(request: Request, context: Context) { return meetingHandlers.get(request, (await context.params).id); }
export async function POST(request: Request, context: Context) { return meetingHandlers.change(request, (await context.params).id); }
export async function DELETE(request: Request, context: Context) { return meetingHandlers.remove(request, (await context.params).id); }
