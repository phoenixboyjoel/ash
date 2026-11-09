import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { createFoodVisit, listFoodVisits } from '@/lib/food';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export async function GET(request:Request) {
  try { return json({visits:await listFoodVisits(await requireOwner(request))}); }
  catch(error) { return apiError(error); }
}
export async function POST(request:Request) {
  try {
    const owner=await requireOwner(request);assertSameOrigin(request);
    return json({visit:await createFoodVisit(await readJson(request),owner)},201);
  }catch(error){return apiError(error);}
}
