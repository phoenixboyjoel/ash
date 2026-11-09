import { createAshChatHandlers, daybookAshChat } from '@/lib/ash-chat';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = createAshChatHandlers(daybookAshChat).CANCEL;
