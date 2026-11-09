// Portable folder organization is reference data. It never changes project status,
// schedules, permissions, or the owner's independently managed memory entries.
// Match the publisher's z.uuid() RFC 9562 versions/variant and nil/max exceptions.
const UUID = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const canonical = value => value?.toLowerCase() ?? null;
const validId = value => typeof value === 'string' && UUID.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !value.includes('\0');
const time = value => typeof value === 'string' && DATE.test(value) && Number.isFinite(Date.parse(value))
  && new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === value.slice(0, 10);
function require(value) { if (!value) throw new Error('Invalid shared memory.'); }
function exact(value, keys) { require(value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('|') === [...keys].sort().join('|')); }

export function validateOrganization(value, projects) {
  exact(value, ['revision', 'updatedAt', 'folders', 'projects', 'conversations', 'coverage']);
  require(integer(value.revision) && (value.updatedAt === null || time(value.updatedAt)));
  exact(value.coverage, ['complete', 'folders', 'projects', 'conversations']);
  require(value.coverage.complete === true);
  for (const [key, cap] of [['folders', 200], ['projects', 20000], ['conversations', 20000]]) {
    require(Array.isArray(value[key]) && value[key].length <= cap && integer(value.coverage[key]) && value[key].length === value.coverage[key]);
  }
  const folders = new Map();
  for (const row of value.folders) {
    exact(row, ['id', 'name', 'parentId', 'position', 'disposition']);
    require(validId(row.id) && text(row.name, 80) && !/[\u0000-\u001f\u007f]/.test(row.name) && (row.parentId === null || validId(row.parentId))
      && integer(row.position) && ['normal', 'on_hold', 'archived'].includes(row.disposition) && !folders.has(canonical(row.id)));
    folders.set(canonical(row.id), row);
  }
  const archiveRoots = value.folders.filter(row => row.disposition === 'archived');
  require(archiveRoots.length <= 1 && archiveRoots.every(row => row.parentId === null && row.name === 'Archive'));
  const positions = new Set();
  function placement(row) {
    require(row.parentId === null || folders.has(canonical(row.parentId)));
    const key = `${canonical(row.parentId)}:${row.position}`;
    require(!positions.has(key)); positions.add(key);
  }
  for (const row of value.folders) {
    placement(row);
    const seen = new Set([canonical(row.id)]); let parent = row.parentId;
    while (parent !== null) {
      const id = canonical(parent); require(folders.has(id) && !seen.has(id)); seen.add(id);
      require(seen.size <= 8); parent = folders.get(id).parentId;
    }
  }
  const availableProjects = new Set(projects.map(row => canonical(row.id))), projectIds = new Set();
  for (const row of value.projects) {
    exact(row, ['projectId', 'parentId', 'position', 'title', 'available']);
    require(validId(row.projectId) && (row.parentId === null || validId(row.parentId)) && integer(row.position)
      && text(row.title, 300) && typeof row.available === 'boolean' && !projectIds.has(canonical(row.projectId))
      && row.available === availableProjects.has(canonical(row.projectId)));
    projectIds.add(canonical(row.projectId)); placement(row);
  }
  require([...availableProjects].every(id => projectIds.has(id)));
  const conversations = new Set();
  for (const row of value.conversations) {
    exact(row, ['id', 'title', 'parentId', 'position', 'source', 'available', 'updatedAt']);
    require(typeof row.id === 'string' && /^[0-9a-f]{64}$/.test(row.id) && !conversations.has(row.id)
      && validId(row.parentId) && integer(row.position) && text(row.title, 300) && typeof row.available === 'boolean'
      && ['codex', 'chatgpt', 'ash', 'unknown'].includes(row.source) && (row.updatedAt === null || time(row.updatedAt)));
    conversations.add(row.id); placement(row);
  }
  return value;
}

export function organizationIndex(organization) {
  if (!organization) return null;
  const folders = new Map(organization.folders.map(row => [canonical(row.id), row]));
  const projects = new Map(organization.projects.map(row => [canonical(row.projectId), row]));
  function path(parentId) {
    const result = [];
    for (let row = folders.get(canonical(parentId)); row; row = folders.get(canonical(row.parentId))) result.unshift(row);
    return result;
  }
  const held = parentId => path(parentId).some(row => row.disposition === 'on_hold');
  const archived = parentId => path(parentId).some(row => row.disposition === 'archived');
  function members(folderId) {
    const parent = canonical(folderId);
    return [
      ...organization.folders.filter(row => canonical(row.parentId) === parent).map(row => ({ kind: 'folder', id: row.id, title: row.name,
        position: row.position, available: true, disposition: row.disposition, onHold: held(row.id), archived: archived(row.id) })),
      ...organization.projects.filter(row => canonical(row.parentId) === parent).map(row => ({ kind: 'project', id: row.projectId, title: row.title,
        position: row.position, available: row.available, onHold: held(row.parentId), archived: archived(row.parentId) })),
      ...organization.conversations.filter(row => canonical(row.parentId) === parent).map(row => ({ kind: 'conversation', id: row.id, title: row.title,
        position: row.position, available: row.available, source: row.source, updatedAt: row.updatedAt, onHold: held(row.parentId), archived: archived(row.parentId) })),
    ].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  }
  return { organization, folders, projects, path, held, archived, members };
}

export function cleanOrganizationText(text) {
  return text.replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{12,}/g, '[redacted credential]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}={0,2}/gi, '[redacted credential]')
    .replace(/\b(?:password|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '[redacted credential]')
    .replace(/\b[A-Za-z]:[\\/][^\s<>"|]*/g, '[redacted path]')
    .replace(/(?:\\\\[^\s\\]+\\[^\s<>"|]+|\/(?:Users|home|tmp|var|etc|Volumes|private)\/[^\s"'<>]+)/g, '[redacted path]');
}
const clip = (text, limit) => text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

export function projectOrganization(index, projectId, nameLimit = 80) {
  const placement = index?.projects.get(canonical(projectId));
  if (!placement) return { status: 'unknown', folderPath: [], onHold: null, archived: null, revision: index?.organization.revision ?? null, pathTruncated: false };
  const path = index.path(placement.parentId);
  return { status: 'known', folderPath: path.map(row => ({ id: row.id, name: clip(cleanOrganizationText(row.name), nameLimit) })),
    onHold: index.held(placement.parentId), archived: index.archived(placement.parentId), revision: index.organization.revision,
    pathTruncated: path.some(row => cleanOrganizationText(row.name).length > nameLimit),
    pathRedacted: path.some(row => cleanOrganizationText(row.name) !== row.name) };
}

export function matchingFolders(index, terms = [], selectedProjectIds = []) {
  if (!index) return [];
  const selected = new Set(selectedProjectIds.map(canonical)), scores = new Map();
  const score = text => terms.reduce((sum, word) => sum + Number(text.toLowerCase().includes(word)), 0);
  for (const folder of index.organization.folders) {
    let relevance = score(`${index.path(folder.id).map(row => row.name).join(' ')} ${index.held(folder.id) ? 'on hold paused parked' : ''} ${index.archived(folder.id) ? 'archived inactive history' : ''}`);
    // Match descendant titles too, so a channel represented only by chats is discoverable.
    for (const member of [...index.organization.projects.map(row => ({ ...row, id: row.projectId })), ...index.organization.conversations]) {
      if (!index.path(member.parentId).some(row => canonical(row.id) === canonical(folder.id))) continue;
      relevance = Math.max(relevance, score(member.title), selected.has(canonical(member.id)) ? 1 : 0);
    }
    if ((!terms.length && !selected.size) || relevance > 0) scores.set(canonical(folder.id), relevance);
  }
  return index.organization.folders.filter(folder => scores.has(canonical(folder.id))).sort((a, b) =>
    scores.get(canonical(b.id)) - scores.get(canonical(a.id)) || a.position - b.position || a.id.localeCompare(b.id));
}

/** One bounded direct-membership page. Offsets refer to the saved ordering, never a filtered subset. */
export function folderGroupRecord(index, folderId, { offset = 0, maxCharacters = 6500, nameLimit = 80, titleLimit = 180 } = {}) {
  const folder = index.folders.get(canonical(folderId)); if (!folder) return null;
  const path = index.path(folder.id), all = index.members(folder.id);
  const available = { folders: 0, projects: 0, conversations: 0 }, returned = { folders: 0, projects: 0, conversations: 0 };
  const bucket = kind => kind === 'folder' ? 'folders' : kind === 'project' ? 'projects' : 'conversations';
  for (const member of all) available[bucket(member.kind)]++;
  const result = { type: 'folder_group', id: folder.id, name: clip(cleanOrganizationText(folder.name), nameLimit), parentId: folder.parentId,
    folderPath: path.map(row => ({ id: row.id, name: clip(cleanOrganizationText(row.name), nameLimit) })), disposition: folder.disposition,
    onHold: index.held(folder.id), archived: index.archived(folder.id), revision: index.organization.revision, updatedAt: index.organization.updatedAt,
    members: [], coverage: { available, returned, offset, nextOffset: null, partial: offset > 0 || offset < all.length,
      note: 'Direct members only; open child folder IDs for descendants. Unavailable references are retained, not current project facts.' },
    truncated: false, redacted: false, truncatedFields: [], redactedFields: [] };
  result.truncated = folder.name.length > nameLimit || path.some(row => cleanOrganizationText(row.name).length > nameLimit);
  result.redacted = path.some(row => cleanOrganizationText(row.name) !== row.name);
  let next = offset;
  for (const member of all.slice(offset)) {
    const title = clip(cleanOrganizationText(member.title), titleLimit);
    const row = { ...member, title };
    result.members.push(row); returned[bucket(member.kind)]++;
    if (JSON.stringify(result).length > maxCharacters - 100) { result.members.pop(); returned[bucket(member.kind)]--; break; }
    next++;
    result.truncated ||= title !== cleanOrganizationText(member.title);
    result.redacted ||= cleanOrganizationText(member.title) !== member.title;
  }
  result.coverage.nextOffset = next < all.length ? next : null;
  result.coverage.partial = offset > 0 || next < all.length;
  result.truncated ||= next < all.length;
  if (result.truncated) result.truncatedFields.push('folderPath/name/members');
  if (result.redacted) result.redactedFields.push('folderPath/name/members');
  return result;
}
