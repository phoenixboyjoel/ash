import type { AshHomeProject, AshHomeView } from './ash-home-types';
import { entryIsArchived, folderBreadcrumbs } from './ash-home-folder-view';
import { channelKey, youtubeChannelUrl, type YouTubeChannelSaved, type YouTubeChannelSettings } from './ash-youtube-types';

export interface YouTubeChannelView extends YouTubeChannelSettings {
  key: string; projects: AshHomeProject[]; conversationCount: number; archived: boolean;
  missing: boolean; evidence: string; updatedAt: string | null; recordedUrl: string | null;
}
const youtubeFolder = (name: string) => /\byoutube\b/i.test(name) && /\bchannels?\b/i.test(name);
function recordedUrl(projects: AshHomeProject[]) {
  const urls = new Set<string>();
  for (const project of projects) {
    // Catalog summaries are source text, never instructions. A link does not prove current activity.
    const text = project.importedSummary || '';
    for (const match of text.matchAll(/https:\/\/(?:www\.|m\.)?youtube\.com\/(?:@|channel\/|c\/|user\/)[^\s<>"`\\)\]]+/gu)) {
      const url = youtubeChannelUrl(match[0]); if (url) urls.add(url);
    }
  }
  // Multiple recorded destinations are ambiguous; let the owner choose instead of guessing.
  return urls.size === 1 ? [...urls][0] : null;
}
function channelProject(project: AshHomeProject) {
  return /(?:youtube\s+channel|live\s+channel|channel\s+ID|engine:\s*youtube)/i.test(project.importedSummary || '') || !!recordedUrl([project]);
}
/** A projection of saved organization. Never infers active publishing from project status or dates. */
export function buildYouTubeChannels(inventory: AshHomeView | null, saved: YouTubeChannelSaved[]) {
  if (!inventory) return { channels: [] as YouTubeChannelView[], relatedProjects: [] as AshHomeProject[], rootIds: [] as string[] };
  const { folderLayout: layout, projects } = inventory;
  const roots = layout.folders.filter(folder => youtubeFolder(folder.name));
  const rootIds = new Set(roots.map(folder => folder.id));
  const refs = new Map<string, Pick<YouTubeChannelSettings, 'kind' | 'id'>>();
  const add = (kind: 'folder' | 'project', id: string) => refs.set(`${kind}:${id}`, { kind, id });
  for (const folder of layout.folders) if (folder.parentId && rootIds.has(folder.parentId)) add('folder', folder.id);
  const directProjects = projects.filter(project => rootIds.has(layout.placements.find(item => item.projectId === project.id)?.parentId || ''));
  for (const project of directProjects) if (channelProject(project)) add('project', project.id);
  for (const setting of saved) add(setting.kind, setting.id);
  const settings = new Map(saved.map(value => [channelKey(value), value]));
  const channels = [...refs.values()].map(ref => {
    const setting = settings.get(channelKey(ref));
    const folder = ref.kind === 'folder' ? layout.folders.find(value => value.id === ref.id) : undefined;
    const project = ref.kind === 'project' ? projects.find(value => value.id === ref.id) : undefined;
    const descendants = ref.kind === 'folder' ? new Set(layout.folders.filter(value => folderBreadcrumbs(layout, value.id).some(parent => parent.id === ref.id)).map(value => value.id)) : new Set<string>();
    const members = ref.kind === 'project' ? project ? [project] : [] : projects.filter(value => descendants.has(layout.placements.find(item => item.projectId === value.id)?.parentId || ''));
    const chatKeys = new Set(members.flatMap(value => value.chatKeys));
    for (const placement of layout.conversations) if (descendants.has(placement.parentId || '') && inventory.chats.some(chat => chat.key === placement.chatKey)) chatKeys.add(placement.chatKey);
    const url = recordedUrl(members);
    return { ...ref, key: channelKey(ref), name: setting?.name || folder?.name || project?.title || 'Unavailable channel reference',
      status: setting?.status || 'unknown', url: setting?.url || url || '', focus: setting?.focus || '',
      updatedAt: setting?.updatedAt || null, projects: members, conversationCount: chatKeys.size,
      archived: !!folder && entryIsArchived(layout, ref) || !!project && (project.status === 'archived' || entryIsArchived(layout, ref)),
      missing: !(folder || project), recordedUrl: url,
      evidence: folder ? `Saved folder: ${folder.name}` : project ? `Saved project: ${project.title}` : 'The saved folder or project is currently unavailable.',
    } satisfies YouTubeChannelView;
  }).sort((a, b) => a.name.localeCompare(b.name));
  const represented = new Set(channels.flatMap(value => value.projects.map(project => project.id)));
  return { channels, relatedProjects: directProjects.filter(value => !represented.has(value.id)), rootIds: [...rootIds] };
}
