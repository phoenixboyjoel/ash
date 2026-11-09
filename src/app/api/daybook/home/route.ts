import { createAshHomeHandlers } from '@/lib/ash-home';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = createAshHomeHandlers().GET;
