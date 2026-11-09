import { createAshMemoryHandlers } from '@/lib/ash-memory-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = createAshMemoryHandlers().DISCUSSION;
