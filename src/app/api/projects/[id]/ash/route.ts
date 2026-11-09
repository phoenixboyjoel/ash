import { createAshChatHandlers } from '@/lib/ash-chat';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 240;
const handlers = createAshChatHandlers();
export const GET = handlers.GET;
export const POST = handlers.POST;
