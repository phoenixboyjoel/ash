import { createAshHomeChatHandlers } from '@/lib/ash-home-chat';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const handlers = createAshHomeChatHandlers();
export const GET = handlers.GET;
export const POST = handlers.POST;
