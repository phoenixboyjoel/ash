import { createDaybookConnectionStatusHandler } from '@/lib/daybook-connection-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = createDaybookConnectionStatusHandler();
