import { z } from 'zod';

/** Pure, browser-safe parsing: no network access, writes, or instruction execution. */
export interface HistoryNode {
  id: string;
  parentId: string | null;
  role: 'user' | 'assistant' | null;
  text: string;
  attachmentNames: string[];
  unsupportedParts: number;
}

export interface HistoryConversation {
  version: 1;
  source: 'chatgpt';
  id: string;
  title: string;
  createdAt: string | null;
  updatedAt: string | null;
  projectId: string | null;
  activeNodeId: string | null;
  archived: boolean | null;
  nodes: HistoryNode[];
  warnings: string[];
}

export interface HistoryImport {
  conversations: HistoryConversation[];
  rejected: { index: number; reason: string }[];
  total: number;
}

const MAX_CONVERSATIONS = 100_000;
const MAX_NODES = 100_000;
const MAX_PARTS = 100_000;
const MAX_NODE_TEXT = 8 * 1024 * 1024;
const MAX_CONVERSATION_TEXT = 32 * 1024 * 1024;
const MAX_EXPORT_TEXT = 512 * 1024 * 1024;
// Match the API/store validation, including RFC variant/version and nil UUID handling.
const UUID = z.uuid();
const PROJECT_ID = /^g-p-[a-z0-9_-]{1,200}$/i;
const encoder = new TextEncoder();
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const own = (object: Record<string, unknown>, key: string) => Object.hasOwn(object, key);

// Only our fixed messages cross the parser boundary; source values never become errors.
class HistoryParseError extends Error {}
function fail(message: string): never { throw new HistoryParseError(message); }
function nodeIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
}
function date(value: unknown): string | null {
  const milliseconds = typeof value === 'number' && Number.isFinite(value)
    ? value * 1000
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(milliseconds)) return null;
  const result = new Date(milliseconds);
  return Number.isFinite(result.getTime()) ? result.toISOString() : null;
}

function hidden(object: Record<string, unknown>): boolean {
  const metadata = record(object.metadata);
  const hiddenType = (value: unknown) => typeof value === 'string' && /^(analysis|reasoning|reasoning_text|reasoning_summary|thoughts|thought|summary_of_reasoning)$/i.test(value);
  return metadata?.is_visually_hidden_from_conversation === true
    || object.is_visually_hidden_from_conversation === true
    || hiddenType(object.channel) || hiddenType(metadata?.channel)
    || hiddenType(object.content_type) || hiddenType(object.type);
}

function attachmentName(value: unknown, names: Set<string>): void {
  const attachment = record(value);
  if (!attachment) return;
  const name = typeof attachment.name === 'string' ? attachment.name : attachment.file_name;
  if (typeof name !== 'string' || !name.trim()) return;
  if (name.length > 1024 || /[\u0000-\u001f\u007f]/.test(name)) fail('An attachment name is malformed or too long.');
  names.add(name);
}

function parseConversation(input: unknown): { conversation: HistoryConversation; textBytes: number } {
  const source = record(input);
  if (!source) fail('Unrecognized conversation record.');
  const rawId = source.id ?? source.conversation_id;
  const parsedId = UUID.safeParse(rawId);
  if (!parsedId.success) fail('A valid ChatGPT conversation UUID is required.');
  const id = parsedId.data.toLowerCase();
  if (source.id !== undefined && source.conversation_id !== undefined
    && (typeof source.id !== 'string' || typeof source.conversation_id !== 'string'
      || source.id.toLowerCase() !== source.conversation_id.toLowerCase())) fail('Conversation identity fields disagree.');
  const mapping = record(source.mapping);
  if (!mapping) fail('Conversation has no supported message mapping.');
  const entries = Object.entries(mapping);
  if (entries.length > MAX_NODES) fail('Conversation exceeds the 100,000 message-node limit.');
  if (source.title !== undefined && source.title !== null && typeof source.title !== 'string') fail('Conversation title is malformed.');
  const title = typeof source.title === 'string' && source.title.trim() ? source.title : 'Untitled conversation';
  if (title.length > 2000 || title.includes('\0')) fail('Conversation title is malformed or too long.');
  const warnings = new Set<string>();
  const nodes: HistoryNode[] = [];
  let textBytes = 0;
  let omittedMessages = 0;
  let omittedParts = 0;
  let unsupportedParts = 0;
  const explicitIds = new Set<string>();

  for (const [id, value] of entries) {
    const raw = record(value);
    if (!nodeIdentity(id) || !raw) fail('A message node is malformed.');
    if (own(raw, 'id')) {
      if (!nodeIdentity(raw.id) || explicitIds.has(raw.id) || raw.id !== id) fail('Message node identity is duplicated or mismatched.');
      explicitIds.add(raw.id);
    }
    let parentId: string | null = null;
    if (raw.parent === undefined) warnings.add('Some parent metadata is missing; earlier ancestry cannot be verified.');
    else if (raw.parent !== null) {
      if (!nodeIdentity(raw.parent)) fail('A message parent reference is malformed.');
      parentId = raw.parent;
    }
    const node: HistoryNode = { id, parentId, role: null, text: '', attachmentNames: [], unsupportedParts: 0 };
    nodes.push(node);
    if (raw.message === null || raw.message === undefined) continue;
    const message = record(raw.message);
    if (!message) fail('A message node contains malformed message data.');
    const role = record(message.author)?.role;
    const content = record(message.content);
    // Do not read text or attachment metadata from hidden, tool-directed or non-visible roles.
    if ((role !== 'user' && role !== 'assistant') || hidden(message) || (content && hidden(content))
      || (message.recipient !== undefined && message.recipient !== null && message.recipient !== 'all')) {
      omittedMessages++;
      continue;
    }
    node.role = role;
    const names = new Set<string>();
    const metadata = record(message.metadata);
    if (Array.isArray(metadata?.attachments)) {
      if (metadata.attachments.length > MAX_PARTS) fail('A message exceeds the attachment-reference limit.');
      for (const attachment of metadata.attachments) {
        attachmentName(attachment, names);
        node.unsupportedParts++;
      }
    }
    const blocks: string[] = [];
    let nodeBytes = 0;
    const append = (text: string) => {
      if (text.includes('\0')) fail('Message text contains unsupported null characters.');
      nodeBytes += encoder.encode(text).byteLength + (blocks.length ? 1 : 0);
      if (nodeBytes > MAX_NODE_TEXT) fail('A message exceeds the 8 MB text limit.');
      blocks.push(text);
    };
    if (content && typeof content.content_type === 'string' && ['text', 'multimodal_text', 'code'].includes(content.content_type)) {
      if (Array.isArray(content.parts)) {
        if (content.parts.length > MAX_PARTS) fail('A message exceeds the content-part limit.');
        for (const part of content.parts) {
          if (typeof part === 'string') { append(part); continue; }
          const block = record(part);
          if (block && hidden(block)) { omittedParts++; continue; }
          if (block && (block.type === 'text' || block.content_type === 'text') && typeof block.text === 'string') append(block.text);
          else {
            node.unsupportedParts++;
            if (block) attachmentName(block.metadata, names);
          }
        }
      } else if (typeof content.text === 'string') append(content.text);
      else node.unsupportedParts++;
    } else {
      node.unsupportedParts++;
    }
    node.text = blocks.join('\n');
    node.attachmentNames = [...names];
    unsupportedParts += node.unsupportedParts;
    textBytes += nodeBytes;
    if (textBytes > MAX_CONVERSATION_TEXT) fail('Conversation exceeds the 32 MB text limit.');
  }

  const byId = new Map(nodes.map(node => [node.id, node]));
  // Iterative and linear: deep real conversations must not overflow the call stack.
  const checked = new Set<string>();
  for (const node of nodes) {
    const path = new Set<string>();
    let current: HistoryNode | undefined = node;
    while (current && !checked.has(current.id)) {
      if (path.has(current.id)) fail('Conversation contains a cyclic message branch.');
      path.add(current.id);
      if (current.parentId !== null && !byId.has(current.parentId)) warnings.add('Some parent nodes are absent; those branches retain only the available ancestry.');
      current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
    for (const id of path) checked.add(id);
  }
  if (nodes.filter(node => node.parentId === null).length > 1) warnings.add('The export contains multiple roots; no order between those branches is assumed.');
  let activeNodeId: string | null = null;
  if (typeof source.current_node === 'string' && byId.has(source.current_node)) activeNodeId = source.current_node;
  else warnings.add('The active branch is unavailable; choose an exported branch to read it.');
  let projectId: string | null = null;
  if (typeof source.project_id === 'string' && PROJECT_ID.test(source.project_id)) projectId = source.project_id;
  else if (source.project_id !== undefined && source.project_id !== null) warnings.add('The explicit project identifier is invalid; no project link was inferred.');
  if (!projectId) warnings.add('No explicit project link was supplied; project membership needs separate confirmation.');
  const createdAt = date(source.create_time);
  const updatedAt = date(source.update_time);
  if (!createdAt || !updatedAt) warnings.add('One or more export dates are unavailable; no dates or chronological order were invented.');
  if (omittedMessages || omittedParts) warnings.add('Hidden reasoning, non-visible roles and tool-directed content were omitted; structural ancestry is retained.');
  if (unsupportedParts) warnings.add(`${unsupportedParts} attachment reference(s) or unsupported content part(s) have no imported content; named references are metadata only.`);
  return {
    conversation: { version: 1, source: 'chatgpt', id, title, createdAt, updatedAt, projectId, activeNodeId,
      archived: typeof source.is_archived === 'boolean' ? source.is_archived : null, nodes, warnings: [...warnings] },
    textBytes,
  };
}

export function parseHistoryExport(input: unknown): HistoryImport {
  const object = record(input);
  const list: unknown[] | null = Array.isArray(input) ? input : Array.isArray(object?.conversations) ? object.conversations
    : object && own(object, 'mapping') ? [object] : null;
  if (!list) throw new Error('Unrecognized history export. Choose the extracted ChatGPT conversations JSON file.');
  if (list.length > MAX_CONVERSATIONS) throw new Error('History export exceeds the 100,000 conversation limit.');
  const result: HistoryImport = { conversations: [], rejected: [], total: list.length };
  const identities = new Set<string>();
  let textBytes = 0;
  list.forEach((value, index) => {
    try {
      const parsed = parseConversation(value);
      const identity = parsed.conversation.id.toLowerCase();
      if (identities.has(identity)) fail('Duplicate conversation UUID in this export.');
      if (textBytes + parsed.textBytes > MAX_EXPORT_TEXT) fail('History export exceeds the 512 MB imported-text limit.');
      identities.add(identity);
      textBytes += parsed.textBytes;
      result.conversations.push(parsed.conversation);
    } catch (error) {
      result.rejected.push({ index, reason: error instanceof HistoryParseError ? error.message : 'Conversation could not be read safely.' });
    }
  });
  return result;
}

/** Return just one exported ancestry path; never interleave sibling branches or sort by dates. */
export function historyBranch(conversation: HistoryConversation, nodeId?: string | null): HistoryNode[] {
  const selected = nodeId === undefined ? conversation.activeNodeId : nodeId;
  if (selected === null) return [];
  const nodes = new Map(conversation.nodes.map(node => [node.id, node]));
  const path: HistoryNode[] = [];
  const seen = new Set<string>();
  let current = nodes.get(selected);
  while (current) {
    if (seen.has(current.id)) return [];
    seen.add(current.id);
    if (current.role === 'user' || current.role === 'assistant') path.push(current);
    current = current.parentId === null ? undefined : nodes.get(current.parentId);
  }
  return path.reverse();
}
