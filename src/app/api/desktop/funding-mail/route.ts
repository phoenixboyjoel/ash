import { handleFundingMailRequest } from '@/lib/ash-funding-mail-gateway';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
export const POST = handleFundingMailRequest;
