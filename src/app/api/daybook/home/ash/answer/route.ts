import { createAshHomeChatHandlers } from '@/lib/ash-home-chat';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = createAshHomeChatHandlers().ANSWER;
