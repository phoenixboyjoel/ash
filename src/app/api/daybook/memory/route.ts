import { createAshMemoryHandlers } from '@/lib/ash-memory-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const handlers = createAshMemoryHandlers();
export const GET = handlers.GET;
export const POST = handlers.POST;
export const PATCH = handlers.PATCH;
