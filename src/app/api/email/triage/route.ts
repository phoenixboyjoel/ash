import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { decideEmail, getEmailTriage } from '@/lib/email-triage';
export const runtime='nodejs';
export async function GET(request: Request) {try{return json(await getEmailTriage(await requireOwner(request)));}catch(error){return apiError(error);}}
export async function POST(request: Request) {try{const owner=await requireOwner(request);assertSameOrigin(request);return json(await decideEmail(await readJson(request),owner));}catch(error){return apiError(error);}}
