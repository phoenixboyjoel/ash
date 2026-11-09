import { createAshFundingHandlers } from '@/lib/ash-funding-store';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = createAshFundingHandlers().GET;
