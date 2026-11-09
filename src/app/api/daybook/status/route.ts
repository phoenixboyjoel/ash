import { createDaybookStatusHandler } from '@/lib/daybook-source';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = createDaybookStatusHandler();
