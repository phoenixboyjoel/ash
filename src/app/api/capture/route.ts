import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from '@/lib/auth';
import { captureText } from '@/lib/capture';
import { createItem, getSettings } from '@/lib/store';

export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    const owner = await requireOwner(request); assertSameOrigin(request);
    const { text } = z.object({ text: z.string().max(20000).refine(value => !!value.trim(), 'Write a note first.') }).strict().parse(await readJson(request));
    const settings = await getSettings(owner);
    return json(await captureText(text, settings.timezone, input => createItem(input, owner)), 201);
  } catch (error) { return apiError(error); }
}
