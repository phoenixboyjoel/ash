import { createAshMacMemoryHandlers } from '@/lib/ash-mac-memory-http';
export const runtime='nodejs';
export const dynamic='force-dynamic';
const handlers=createAshMacMemoryHandlers();
export const GET=handlers.GET;
export const POST=handlers.POST;
export const PATCH=handlers.PATCH;
