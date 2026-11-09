import assert from 'node:assert/strict';
import test from 'node:test';
import { planFolderDrop } from '../src/lib/ash-folder-drop';
import type { AshHomeFolderLayout } from '../src/lib/ash-home-folder-types';

const layout: AshHomeFolderLayout = { revision: 7, folders: [
  { id: 'a', name: 'A', parentId: null, position: 0 },
  { id: 'b', name: 'B', parentId: null, position: 1 },
  { id: 'c', name: 'C', parentId: null, position: 2 },
  { id: 'child', name: 'Child', parentId: 'a', position: 0 },
], placements: [], conversations: [] };
const moving = { kind: 'folder' as const, id: 'c' };
test('a folder center nests while edges reorder, excluding the dragged entry from after anchors', () => {
  const target = { kind: 'card' as const, entry: { kind: 'folder' as const, id: 'b' }, fraction: .5 };
  assert.deepEqual(planFolderDrop(layout, [], [], moving, target)?.command, { type: 'move', entry: moving, parentId: 'b', before: null });
  assert.deepEqual(planFolderDrop(layout, [], [], moving, { ...target, fraction: .1 })?.command.before, { kind: 'folder', id: 'b' });
  assert.equal(planFolderDrop(layout, [], [], moving, { ...target, fraction: .9 })?.command.before, null);
});
test('self drops, descendant moves and no hit never create a command', () => {
  assert.equal(planFolderDrop(layout, [], [], moving, null), null);
  assert.equal(planFolderDrop(layout, [], [], moving, { kind: 'card', entry: moving, fraction: .5 }), null);
  assert.equal(planFolderDrop(layout, [], [], { kind: 'folder', id: 'a' }, { kind: 'parent', parentId: 'child' }), null);
  assert.equal(planFolderDrop(layout, [], [], { kind: 'folder', id: 'a' }, { kind: 'card', entry: { kind: 'folder', id: 'child' }, fraction: .5 }), null);
});
test('breadcrumb drops move out, and chat drops on Home remove only their folder placement', () => {
  const chat = { kind: 'chat' as const, id: 'catalog:sample' };
  assert.deepEqual(planFolderDrop(layout, [], [], chat, { kind: 'parent', parentId: null })?.command, { type: 'move', entry: chat, parentId: null, before: null });
  assert.equal(planFolderDrop(layout, [], [], moving, { kind: 'parent', parentId: 'unknown' }), null);
});
test('invalid coordinates and unavailable card identities fail closed', () => {
  const card = { kind: 'card' as const, entry: { kind: 'folder' as const, id: 'b' }, fraction: Number.NaN };
  assert.equal(planFolderDrop(layout, [], [], moving, card), null);
  assert.equal(planFolderDrop(layout, [], [], moving, { ...card, fraction: 1.01 }), null);
  assert.equal(planFolderDrop(layout, [], [], moving, { ...card, entry: { kind: 'project', id: 'missing' }, fraction: .5 }), null);
});
