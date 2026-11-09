import { createAshHomeFolderHandlers } from '@/lib/ash-home-folders';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = createAshHomeFolderHandlers().POST;
