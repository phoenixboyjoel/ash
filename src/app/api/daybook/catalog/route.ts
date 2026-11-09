import {createAshCatalogHandlers} from '@/lib/ash-catalog';
export const runtime='nodejs';
export const dynamic='force-dynamic';
const handlers=createAshCatalogHandlers();
export const GET=handlers.GET;
export const POST=handlers.POST;
