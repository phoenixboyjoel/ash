import { meetingHandlers } from '@/lib/ash-meeting-http';
export const runtime = 'nodejs';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) { return meetingHandlers.audio(request, (await context.params).id); }
