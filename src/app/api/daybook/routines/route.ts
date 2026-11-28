import { createRoutineReadHandlers } from '@/lib/ash-routines-runtime';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const GET=createRoutineReadHandlers().routines;
