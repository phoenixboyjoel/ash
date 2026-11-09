import { createDaybookSourceHandlers } from '@/lib/daybook-source';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const handlers = createDaybookSourceHandlers();
export const GET = handlers.GET;
export const POST = handlers.POST;
