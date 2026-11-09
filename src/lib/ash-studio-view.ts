import { entryIsArchived, folderBreadcrumbs } from './ash-home-folder-view';
import type { AshHomeView } from './ash-home-types';
import type { AshStudioEntry, AshStudioStage } from './ash-studio-types';

export type AshStudioEffectiveStage = AshStudioStage | 'archived';
/** Only explicit lifecycle choices and saved Home organization affect these views. */
export function studioEntryPlacement(entry: AshStudioEntry, inventory: AshHomeView | null): {
  effectiveStage: AshStudioEffectiveStage; folderPath: string; linkedMissing: boolean; folderHeld: boolean;
} {
  const projectId = entry.linkedProjectId;
  if (!projectId || !inventory) return { effectiveStage: entry.stage, folderPath: '', linkedMissing: !!projectId, folderHeld: false };
  const parent = inventory.folderLayout.placements.find(value => value.projectId === projectId)?.parentId ?? null;
  const path = folderBreadcrumbs(inventory.folderLayout, parent);
  const archived = entryIsArchived(inventory.folderLayout, { kind: 'project', id: projectId });
  const folderHeld = path.some(folder => folder.disposition === 'on_hold');
  return { effectiveStage: archived ? 'archived' : folderHeld ? 'on_hold' : entry.stage, folderPath: path.map(folder => folder.name).join(' / '),
    linkedMissing: !inventory.projects.some(project => project.id === projectId), folderHeld };
}

export function unclassifiedStudioProjects(entries: AshStudioEntry[], inventory: AshHomeView | null) {
  const linked = new Set(entries.map(entry => entry.linkedProjectId).filter(Boolean));
  return (inventory?.projects ?? []).filter(project => !linked.has(project.id)).sort((a, b) => a.title.localeCompare(b.title));
}
