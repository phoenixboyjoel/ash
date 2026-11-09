import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from './auth';
import { ashMeetings, MEETING_CHUNK_BYTES } from './ash-meetings';
import { StoreError } from './store';

const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('finish'), chunks: z.number().int(), durationSeconds: z.number() }).strict(),
  z.object({ action: z.literal('retry') }).strict(),
  z.object({ action: z.literal('step'), stepId: z.string().max(100), done: z.boolean() }).strict(),
]);
export function createMeetingHandlers(service = ashMeetings) {
  return {
    async list(request: Request) { try { return json(await service.list(await requireOwner(request))); } catch (error) { return apiError(error); } },
    async create(request: Request) { try { assertSameOrigin(request); return json(await service.create(await readJson(request), await requireOwner(request))); } catch (error) { return apiError(error); } },
    async get(request: Request, id: string) { try { return json(await service.get(id, await requireOwner(request))); } catch (error) { return apiError(error); } },
    async change(request: Request, id: string) {
      try {
        assertSameOrigin(request); const owner = await requireOwner(request), input = actionSchema.parse(await readJson(request));
        const result = input.action === 'finish' ? await service.finish(id, input.chunks, input.durationSeconds, owner)
          : input.action === 'retry' ? await service.retry(id, owner) : await service.step(id, input.stepId, input.done, owner);
        // Jobs belong to the local worker, not to the lifetime of this HTTP request.
        if (input.action !== 'step') void service.tick().catch(() => {});
        return json(result);
      } catch (error) { return apiError(error); }
    },
    async remove(request: Request, id: string) { try { assertSameOrigin(request); await service.remove(id, await requireOwner(request)); return json({ deleted: true }); } catch (error) { return apiError(error); } },
    async audio(request: Request, id: string) {
      try {
        assertSameOrigin(request); const owner = await requireOwner(request);
        if (request.headers.get('content-type') !== 'application/octet-stream') throw new StoreError('Send an audio chunk.', 415);
        const rawSequence = new URL(request.url).searchParams.get('sequence');
        if (!rawSequence || !/^\d{1,4}$/.test(rawSequence)) throw new StoreError('Audio sequence is required.', 400);
        if (Number(request.headers.get('content-length')) > MEETING_CHUNK_BYTES) throw new StoreError('Audio chunk is too large.', 413);
        const reader = request.body?.getReader(); if (!reader) throw new StoreError('No audio was supplied.', 400);
        const chunks: Uint8Array[] = []; let bytes = 0;
        try { while (true) { const value = await reader.read(); if (value.done) break; bytes += value.value.byteLength; if (bytes > MEETING_CHUNK_BYTES) { await reader.cancel(); throw new StoreError('Audio chunk is too large.', 413); } chunks.push(value.value); } }
        finally { reader.releaseLock(); }
        return json(await service.append(id, Number(rawSequence), Buffer.concat(chunks), owner));
      } catch (error) { return apiError(error); }
    },
  };
}
export const meetingHandlers = createMeetingHandlers();
