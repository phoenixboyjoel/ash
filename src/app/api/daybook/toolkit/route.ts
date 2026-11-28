import {createStudioResourceHandlers} from '@/lib/ash-studio-reference';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const GET=createStudioResourceHandlers().toolkit;
