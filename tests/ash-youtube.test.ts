import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { buildYouTubeChannels } from '../src/lib/ash-youtube-view';
import { youtubeChannelUrl, youtubeChannelSettingsSchema, type YouTubeChannelSaved } from '../src/lib/ash-youtube-types';
import { libraryStateSchema, emptyLibrary } from '../src/lib/ash-library-types';
import type { AshHomeProject, AshHomeView } from '../src/lib/ash-home-types';

const project = (title: string, summary = ''): AshHomeProject => ({ id: randomUUID(), title, body: '', nextAction: '', status: 'open', updatedAt: new Date().toISOString(), catalogId: null, chatKeys: [], needsReview: false, sourceMissing: false, importedSummary: summary });
function fixture() {
  const root = { id: randomUUID(), name: 'AI YouTube Channels', parentId: null, position: 0 };
  const folders = ['Alpha Channel', 'Beta Channel', 'Gamma Channel', 'Delta Channel'].map((name, position) => ({ id: randomUUID(), name, parentId: root.id, position }));
  const nested = { id: randomUUID(), name: 'Episodes', parentId: folders[0].id, position: 0 };
  const projects = [project('Old channel alias'), project('Production pipeline'), project('Editing tool'), project('Historical batch'), project('Fifth channel', 'Live channel: https://www.youtube.com/@FifthChannel'), project('Sixth channel', 'YouTube channel ID: saved'), project('Seventh channel', 'Recorded engine: youtube'), project('Video render utility'), project('Outside project', 'YouTube channel in an unrelated folder')];
  const inventory: AshHomeView = { sourceOrigin: 'https://example.test', available: true, displayName: 'Test', timezone: 'UTC', fetchedAt: new Date().toISOString(), generatedAt: null, stale: false, lastError: null, catalogObservedAt: null, projects, chats: [], homeChatKey: 'ash-home', coverage: '', folderLayout: { revision: 1, folders: [root, ...folders, nested], placements: projects.slice(0, 8).map((p, index) => ({ projectId: p.id, parentId: index === 0 ? nested.id : index < 4 ? folders[index].id : root.id, position: index })), conversations: [] } };
  return { inventory, root, folders, projects };
}
test('saved channel folders and identified projects form seven channels without inventing active status', () => {
  const { inventory, projects, folders } = fixture(), before = JSON.stringify(inventory);
  const result = buildYouTubeChannels(inventory, []);
  assert.equal(result.channels.length, 7);
  assert.ok(result.channels.every(channel => channel.status === 'unknown'));
  assert.deepEqual(result.relatedProjects.map(p => p.id), [projects[7].id]);
  assert.equal(result.channels.find(channel => channel.id === folders[0].id)?.projects[0].id, projects[0].id);
  assert.equal(result.channels.find(channel => channel.id === projects[4].id)?.url, 'https://www.youtube.com/@FifthChannel');
  assert.equal(JSON.stringify(inventory), before);
});
test('owner activity and focus survive stale source data; missing refs stay visible and archived folders stay archived', () => {
  const { inventory, folders, projects } = fixture();
  const setting: YouTubeChannelSaved = { kind: 'project', id: projects[4].id, status: 'active', name: 'Owner label', url: '', focus: 'Next episode', updatedAt: new Date().toISOString() };
  inventory.stale = true; inventory.folderLayout.folders[0].disposition = 'archived';
  let result = buildYouTubeChannels(inventory, [setting]);
  assert.equal(result.channels.find(c => c.id === setting.id)?.status, 'active');
  assert.equal(result.channels.find(c => c.id === folders[0].id)?.archived, true);
  inventory.projects = inventory.projects.filter(p => p.id !== setting.id);
  result = buildYouTubeChannels(inventory, [setting]);
  assert.equal(result.channels.find(c => c.id === setting.id)?.missing, true);
  assert.equal(result.channels.find(c => c.id === setting.id)?.focus, 'Next episode');
});
test('ambiguous and non-channel URLs are never chosen as channel destinations', () => {
  const { inventory, projects } = fixture();
  projects[4].importedSummary = 'YouTube channel https://www.youtube.com/@First https://www.youtube.com/@Second https://www.youtube.com/watch?v=abc';
  assert.equal(buildYouTubeChannels(inventory, []).channels.find(c => c.id === projects[4].id)?.url, '');
  for (const url of ['javascript:alert(1)', 'https://youtube.com.evil.test/@One', 'https://user:password@youtube.com/@One', 'http://youtube.com/@One', 'https://www.youtube.com/watch?v=abc', 'https://www.youtube.com/@One?redirect=elsewhere', 'https://www.youtube.com/@One#tab', 'https://www.youtube.com:8080/@One']) assert.equal(youtubeChannelUrl(url), null);
  assert.equal(youtubeChannelUrl('https://youtube.com/@One/'), 'https://www.youtube.com/@One');
});
test('duplicate identities and malformed settings are rejected, while legacy libraries retain favorites', () => {
  const setting: YouTubeChannelSaved = { kind: 'project', id: randomUUID(), name: '', status: 'unknown', url: '', focus: '', updatedAt: new Date().toISOString() };
  assert.equal(libraryStateSchema.safeParse({ ...emptyLibrary(), channels: [setting, setting] }).success, false);
  const favorite = randomUUID(); assert.deepEqual(libraryStateSchema.parse({ revision: 2, favorites: [favorite], collections: [] }).channels, []);
  assert.equal(youtubeChannelSettingsSchema.safeParse({ ...setting, name: 'One\nTwo', updatedAt: undefined }).success, false);
});
