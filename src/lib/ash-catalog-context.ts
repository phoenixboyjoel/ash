import type { ProjectContext } from './project-context';
import { getCatalogProjectContext } from './ash-catalog-store';

/** Catalog material is attributed context, never a replacement for owner-saved fields. */
export async function attachCatalogContext(context: ProjectContext, origin: string, owner: string) {
  if (process.env.ASH_CATALOG_ENABLED !== '1') return context;
  const catalog = await getCatalogProjectContext(origin, context.project.id, owner);
  if (catalog) context.catalog = { ...catalog, needsReview: catalog.needsReview && context.project.status === 'someday' };
  return context;
}
