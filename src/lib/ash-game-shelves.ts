import type { GameInventoryEntry } from './ash-studio-resources-types';

export const gameShelves = [
  { id: 'playable', name: 'Playable builds' },
  { id: 'prototype', name: 'Prototypes' },
  { id: 'concept', name: 'Pitches & concepts' },
  { id: 'released', name: 'Released games' },
  { id: 'unknown', name: 'Stage unknown' },
  { id: 'reference', name: 'Reference' },
] as const;

export type GameShelf = typeof gameShelves[number]['id'];

export const referenceSections = [
  'Alternate builds & minigames',
  'Research ideas',
  'Partner work & roadmaps',
  'Archived projects',
] as const;

export function referenceSection(game: GameInventoryEntry): typeof referenceSections[number] | null {
  const tags = game.tags;
  if (game.ownerStatus?.split('|').some(part => /(?:^|;)\s*archived true\s*$/.test(part))) return 'Archived projects';
  if (tags.some(tag => ['partner', 'external partner', 'partner-IP', 'partner roadmap'].includes(tag))) return 'Partner work & roadmaps';
  if (tags.includes('variant') || tags.includes('minigame')) return 'Alternate builds & minigames';
  if (tags.includes('research slate') && game.status === 'concept') return 'Research ideas';
  return null;
}

export function gameShelf(game: GameInventoryEntry): GameShelf {
  return referenceSection(game) ? 'reference' : game.status;
}
