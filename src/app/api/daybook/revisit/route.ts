import {createAshRevisitHandlers} from '@/lib/ash-revisit';
export const runtime='nodejs';
export const dynamic='force-dynamic';
const handlers=createAshRevisitHandlers();
export const GET=handlers.GET;
export const PATCH=handlers.PATCH;
