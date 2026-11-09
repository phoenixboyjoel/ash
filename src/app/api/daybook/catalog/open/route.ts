import {createAshCatalogHandlers} from '@/lib/ash-catalog';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const POST=createAshCatalogHandlers().OPEN;
