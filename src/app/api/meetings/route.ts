import { meetingHandlers } from '@/lib/ash-meeting-http';
export const runtime = 'nodejs';
export const GET = meetingHandlers.list;
export const POST = meetingHandlers.create;
