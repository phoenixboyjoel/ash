import { createAshActionHandlers } from '@/lib/ash-actions';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = createAshActionHandlers().ACTION;
