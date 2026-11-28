import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import AshHomeNavigation, { activeNavigationFamily, currentNavigationTarget, navigationGroups, type HomeView, type NavigationTarget } from '../src/components/ash-home-navigation';
import { gameShelf, referenceSection } from '../src/lib/ash-game-shelves';
import { GameShelfIndex, GameCard, ToolkitCard, filterGames, filterToolkit } from '../src/components/ash-studio-resources';
import type { GameInventoryEntry, ToolkitEntry } from '../src/lib/ash-studio-resources-types';

test('grouped navigation retains each destination in its correct family once', () => {
  assert.deepEqual(navigationGroups.map(group => group.id), ['workspace', 'studio', 'connections']);
  const targets = navigationGroups.flatMap(group => group.destinations.map(destination => destination.id as NavigationTarget));
  assert.equal(new Set(targets).size, targets.length);
  assert.deepEqual(navigationGroups[0].destinations.map(item => item.id), ['library', 'calendar', 'meetings', 'tasks', 'notes', 'organize']);
  assert.deepEqual(navigationGroups[1].destinations.map(item => item.id), ['game-library', 'toolkit', 'funding', 'studio', 'pitches']);
  assert.deepEqual(navigationGroups[2].destinations.map(item => item.id), ['google', 'memory', 'classic-connections']);
  for (const view of ['library', 'calendar', 'project'] as HomeView[]) assert.equal(activeNavigationFamily(view, 'tasks'), 'workspace');
  for (const view of ['game-library', 'toolkit', 'funding', 'studio', 'pitches'] as HomeView[]) assert.equal(activeNavigationFamily(view, 'tasks'), 'studio');
  assert.equal(activeNavigationFamily('google', 'tasks'), 'connections');
  assert.equal(activeNavigationFamily('workspace', 'memory'), 'connections');
  assert.equal(activeNavigationFamily('workspace', 'notes'), 'workspace');
  assert.equal(currentNavigationTarget('workspace', 'meetings'), 'meetings');
  assert.equal(currentNavigationTarget('project', 'memory'), 'library');
  assert.equal(activeNavigationFamily('home', 'memory'), 'home');
  assert.equal(activeNavigationFamily('original-ash', 'tasks'), 'original-ash');
  assert.equal(activeNavigationFamily('activity', 'tasks'), 'activity');
});

test('navigation markup exposes three collapsed, labelled disclosures and keeps original Ash distinct', () => {
  const html = renderToStaticMarkup(createElement(AshHomeNavigation, { view: 'workspace', tab: 'memory', desktopAccess: true, onSelect: () => {} }));
  assert.match(html, /aria-label="Main navigation"/);
  assert.equal([...html.matchAll(/aria-expanded="false"/g)].length, 3);
  for (const id of ['workspace', 'studio', 'connections']) {
    assert.match(html, new RegExp(`aria-controls="home-nav-${id}"`));
    assert.match(html, new RegExp(`id="home-nav-${id}" hidden=""`));
  }
  assert.match(html, /class="active" aria-expanded="false" aria-controls="home-nav-connections" aria-current="true"/);
  assert.match(html, /Ash · your dot/);
  assert.match(html, />Activity<\/button>/);
  const browser = renderToStaticMarkup(createElement(AshHomeNavigation, { view: 'home', tab: 'tasks', desktopAccess: false, onSelect: () => {} }));
  assert.match(browser, /disabled="" title="Available in the installed ASH desktop app"/);
});

const game: GameInventoryEntry = {
  id: 'example', title: 'River Quest', aliases: ['Old Boat'], hook: 'Explore islands', engine: 'Godot', status: 'prototype',
  ownerStatus: 'Archival', asOf: null, locations: ['Q:/Projects/River'], reusableAssets: ['Boat sprite'], unknowns: ['Release unverified'],
  notes: 'A recovered pitch.', tags: ['cozy'], sources: [{ kind: 'folder', label: 'Local game folder', ref: 'Q:/Projects/River/project.godot' }],
};

test('game search includes aliases and sourced locations and separates owner status from evidence stage', () => {
  const unknown = { ...game, id: 'other', title: 'Another game', aliases: [], engine: null, status: 'unknown' as const, ownerStatus: null };
  assert.deepEqual(filterGames([game, unknown], 'old boat Godot', 'Godot', 'prototype').map(entry => entry.id), ['example']);
  assert.deepEqual(filterGames([game, unknown], 'local game folder', 'Unknown', 'unknown').map(entry => entry.id), ['other']);
  assert.deepEqual(filterGames([game], 'archival', '', 'released'), []);
  const html = renderToStaticMarkup(createElement(GameCard, { game }));
  assert.match(html, /Prototype/);
  assert.match(html, /Owner status: Archival/);
  assert.match(html, /Evidence as of Unknown/);
  assert.match(html, /Q:\/Projects\/River\/project\.godot/);
  assert.match(html, /Release unverified/);
  assert.doesNotMatch(html, /href="Q:/);
});

const tool: ToolkitEntry = {
  id: 'tool', name: 'Example tool', category: 'Art', where: 'pc', route: 'not-connected', availability: 'research-only',
  summary: 'Pixel art editing', when: ['Refine tiles'], how: ['No direct invocation confirmed'], cost: 'Not authorized for spend',
  limits: ['Unverified installation'], docs: [{ label: 'Official docs', url: 'https://example.test/docs' }, { label: 'Local file', url: 'file:///private' }],
  verifiedAt: null,
};

test('toolkit makes cost, runtime, verification and non-connected route visible without execution links', () => {
  assert.deepEqual(filterToolkit([tool], 'pixel art windows', 'Art', 'research-only').map(entry => entry.id), ['tool']);
  assert.deepEqual(filterToolkit([tool], '', 'Art', 'verified'), []);
  const html = renderToStaticMarkup(createElement(ToolkitCard, { tool }));
  assert.match(html, /Research only/);
  assert.match(html, /Windows PC · Not connected/);
  assert.match(html, /Not authorized for spend/);
  assert.match(html, /No verified check date recorded/);
  assert.match(html, /No direct invocation confirmed/);
  assert.match(html, /href="https:\/\/example.test\/docs"/);
  assert.doesNotMatch(html, /href="file:/);
  assert.doesNotMatch(html, /<button/);
});

test('game shelves file each entry once and preserve the stage of reference material', () => {
  const example = (id: string, status: GameInventoryEntry['status'], tags: string[], ownerStatus: string | null = null) =>
    ({ ...game, id, title: id, status, tags, ownerStatus });
  const entries = [
    example('Flock', 'playable', []), example('Golf demo', 'playable', ['variant']),
    example('Playtested research', 'playable', ['research slate']), example('Research idea', 'concept', ['research slate']),
    example('Historical source', 'prototype', ['archive'], 'Home / Games; on hold false; archived false'),
    example('Archived project', 'concept', [], 'Worldback: someday; Home / Archive; on hold false; archived true'),
    example('Partner slot', 'unknown', ['partner roadmap']), example('Undated title', 'unknown', []),
  ];
  assert.deepEqual(entries.map(gameShelf), ['playable','reference','playable','reference','prototype','reference','reference','unknown']);
  assert.equal(referenceSection(entries[1]), 'Alternate builds & minigames');
  assert.equal(referenceSection(entries[3]), 'Research ideas');
  assert.equal(referenceSection(entries[6]), 'Partner work & roadmaps');
  assert.equal(referenceSection(entries[5]), 'Archived projects');
  assert.deepEqual(filterGames(entries, 'Golf demo', '', 'playable').map(e => e.id), ['Golf demo']);
  const index = renderToStaticMarkup(createElement(GameShelfIndex, { entries, onSelect: () => {} }));
  assert.match(index, /Playable builds/);
  assert.match(index, /Stage unknown/);
  assert.doesNotMatch(index, /Released games/);
});
