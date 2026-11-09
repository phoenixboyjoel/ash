import { z } from 'zod';
import { apiError, assertSameOrigin, json, readJson, requireOwner } from './auth';
import { getDaybookSource } from './daybook-source';
import { createAshMemory, getAshMemoryView, setAshDiscussionForgotten, updateAshMemory } from './ash-memory';
import { StoreError } from './store';
import { isLocalAshRuntime } from './runtime-mode';
import type { AshMemoryView } from './ash-memory-types';

const text = z.string().trim().min(1).max(2000).refine(value => !value.includes('\0'));
const source = z.object({ kind: z.enum(['chat', 'organizer']), id: z.uuid() }).strict();
const scope = { sourceOrigin: z.string().min(1).max(2048) };
const createSchema = z.object({ ...scope, id: z.uuid(), text, projectId: z.uuid().nullable().optional(),
  source: source.optional(), replaceSource: z.boolean().optional() }).strict()
  .refine(value => !value.replaceSource || !!value.source, { message: 'Choose a discussion to correct.' });
const updateSchema = z.object({ ...scope, id: z.uuid(), expectedRevision: z.number().int().positive(),
  text: text.optional(), projectId: z.uuid().nullable().optional(), forgotten: z.boolean().optional() }).strict()
  .refine(value => value.text !== undefined || value.projectId !== undefined || value.forgotten !== undefined,
    { message: 'Choose a memory change.' });
const discussionSchema = z.object({ ...scope, source, forgotten: z.boolean() }).strict();

function localOnly(env: NodeJS.ProcessEnv) {
  let url: URL;
  try { url = new URL(env.APP_URL || ''); } catch { throw new StoreError('Ash memory is available in the local ASH app.', 503); }
  if (!isLocalAshRuntime(env) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new StoreError('Ash memory is available in the local ASH app.', 503);
  }
}

interface Dependencies {
  env?: () => NodeJS.ProcessEnv;
  source?: typeof getDaybookSource;
  view?: typeof getAshMemoryView;
  create?: typeof createAshMemory;
  update?: typeof updateAshMemory;
  discussion?: typeof setAshDiscussionForgotten;
}

/** Reads cached records only. Memory edits never refresh Daybook or invoke AI. */
export function createAshMemoryHandlers(dependencies: Dependencies = {}) {
  const env = dependencies.env ?? (() => process.env);
  const getSource = dependencies.source ?? getDaybookSource;
  const view = dependencies.view ?? getAshMemoryView;
  const create = dependencies.create ?? createAshMemory;
  const update = dependencies.update ?? updateAshMemory;
  const discussion = dependencies.discussion ?? setAshDiscussionForgotten;
  async function context(owner: string, expectedOrigin?: string) {
    localOnly(env());
    const state = await getSource(owner);
    if (expectedOrigin !== undefined && expectedOrigin !== state.sourceOrigin) {
      throw new StoreError('The Daybook connection changed. Reload memory before saving.', 409);
    }
    if (!state.configured || !state.sourceOrigin || !state.snapshot || state.snapshot.source.origin !== state.sourceOrigin) return null;
    return { sourceOrigin: state.sourceOrigin, projects: state.snapshot.items };
  }
  async function writable(owner: string, expectedOrigin: string) {
    const value = await context(owner, expectedOrigin);
    if (!value) throw new StoreError('Connect Daybook and load its saved projects before changing Ash memory.', 503);
    return value;
  }
  return {
    GET: async (request: Request) => {
      try {
        const owner = await requireOwner(request);
        const params = new URL(request.url).searchParams;
        if ([...params.keys()].some(key => !['query', 'includeForgotten'].includes(key)) ||
            params.getAll('query').length > 1 || params.getAll('includeForgotten').length > 1) throw new StoreError('Invalid memory search.');
        const query = z.string().max(500).parse(params.get('query') ?? '');
        const includeForgotten = z.enum(['0', '1']).parse(params.get('includeForgotten') ?? '0') === '1';
        const current = await context(owner);
        if (!current) return json({ available: false, reason: 'Connect Daybook and load its saved projects to use Ash memory.',
          sourceOrigin: null, entries: [], discussions: [], projects: [], moreDiscussions: false } satisfies AshMemoryView);
        return json(await view({ ...current, query, includeForgotten }, owner));
      } catch (error) { return apiError(error); }
    },
    POST: async (request: Request) => {
      try {
        const owner = await requireOwner(request); assertSameOrigin(request);
        const body = createSchema.parse(await readJson(request));
        return json(await create({ ...body, ...await writable(owner, body.sourceOrigin) }, owner));
      } catch (error) { return apiError(error); }
    },
    PATCH: async (request: Request) => {
      try {
        const owner = await requireOwner(request); assertSameOrigin(request);
        const body = updateSchema.parse(await readJson(request));
        return json(await update({ ...body, ...await writable(owner, body.sourceOrigin) }, owner));
      } catch (error) { return apiError(error); }
    },
    DISCUSSION: async (request: Request) => {
      try {
        const owner = await requireOwner(request); assertSameOrigin(request);
        const body = discussionSchema.parse(await readJson(request));
        await discussion({ ...body, ...await writable(owner, body.sourceOrigin) }, owner);
        return json({ ok: true });
      } catch (error) { return apiError(error); }
    },
  };
}
