import { createLibraryHandlers } from '@/lib/ash-library';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const { GET, POST } = createLibraryHandlers();
