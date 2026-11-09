import { createAshChatHandlers } from '@/lib/ash-chat';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = createAshChatHandlers().ANSWER;
