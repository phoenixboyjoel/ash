import { apiError, json, requireOwner } from '@/lib/auth';
import { readGoogleDrive } from '@/lib/google';

export const runtime = 'nodejs';
export async function GET(request: Request) {
  try { return json(await readGoogleDrive(await requireOwner(request))); }
  catch (error) { return apiError(error); }
}
