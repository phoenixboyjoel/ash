import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { updateFoodVisit } from '@/lib/food';
export const runtime='nodejs';
export async function PATCH(request:Request,context:{params:Promise<{id:string}>}) {
  try {
    const owner=await requireOwner(request);assertSameOrigin(request);
    return json({visit:await updateFoodVisit((await context.params).id,await readJson(request),owner)});
  }catch(error){return apiError(error);}
}
