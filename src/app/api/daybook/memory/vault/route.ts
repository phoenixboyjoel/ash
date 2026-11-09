import { createAshMemoryVaultStatusHandler } from '@/lib/ash-memory-vault-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = createAshMemoryVaultStatusHandler();
