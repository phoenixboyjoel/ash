import {createAshCatchUpHandlers} from '@/lib/ash-catchup-http';
export const runtime='nodejs';
export const dynamic='force-dynamic';
const handlers=createAshCatchUpHandlers();
export const GET=handlers.GET;
export const PATCH=handlers.PATCH;
