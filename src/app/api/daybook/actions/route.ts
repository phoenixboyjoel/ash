import { createAshActionHandlers } from '@/lib/ash-actions';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const handlers = createAshActionHandlers();
export const GET = handlers.GET;
export const POST = handlers.POST;
