import { createAshStudioHandlers } from '@/lib/ash-studio-store';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const handlers = createAshStudioHandlers();
export const GET = handlers.GET;
export const POST = handlers.POST;
