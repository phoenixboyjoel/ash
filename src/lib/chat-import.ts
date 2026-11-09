/** Browser-safe export parsing. No network, model calls, or writes happen here. */
export type ChatSource = 'chatgpt' | 'claude' | 'paste';
export interface ChatPreview {
  source: ChatSource;
  externalId: string;
  title: string;
  text: string;
  messageCount: number;
  warnings: string[];
}
export interface ChatImportPart {
  source: ChatSource;
  externalId: string;
  title: string;
  text: string;
  part: number;
  parts: number;
}
export const MAX_EXPORT_BYTES = 50 * 1024 * 1024;
export const MAX_IMPORT_REQUEST_BYTES = 80_000;
export const MAX_SELECTED_PARTS = 200;
const encoder = new TextEncoder();
export const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const string = (value: unknown) => typeof value === 'string' ? value : '';
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value * 1000 : typeof value === 'string' ? Date.parse(value) || 0 : 0;

function plainBlocks(blocks: unknown[], warnings: string[]): string[] {
  let skipped = 0;
  const text = blocks.flatMap(block => {
    if (typeof block === 'string') return [block];
    const item = record(block);
    if (item && (item.type === 'text' || item.content_type === 'text') && typeof item.text === 'string') return [item.text];
    skipped++; return [];
  });
  if (skipped) warnings.push(`${skipped} non-text content block(s) skipped (attachments, images, tools or other unsupported content).`);
  return text;
}

function chatGPT(conversation: Record<string, unknown>): ChatPreview {
  const mapping = record(conversation.mapping);
  if (!mapping) throw new Error('ChatGPT conversation has no message mapping.');
  const warnings: string[] = [];
  const entries = Object.entries(mapping).map(([id, value]) => [id, record(value)] as const).filter((entry): entry is readonly [string, Record<string, unknown>] => !!entry[1]);
  if (entries.length > 100_000) throw new Error('Conversation has too many message nodes.');
  const current = string(conversation.current_node);
  let nodes: Record<string, unknown>[] = [];
  if (current && Object.hasOwn(mapping, current)) {
    const seen = new Set<string>(); let id: string | null = current;
    while (id) {
      if (seen.has(id)) throw new Error('Conversation contains a cyclic message branch.');
      seen.add(id);
      const node = record(mapping[id]);
      if (!node) throw new Error('Conversation has a broken active branch; paste its visible transcript instead.');
      nodes.push(node);
      if (node.parent === null) id = null;
      else if (typeof node.parent === 'string') id = node.parent;
      else { warnings.push('The active branch ends at missing parent metadata; earlier messages may be absent.'); id = null; }
    }
    nodes.reverse();
    const omitted = entries.filter(([key, node]) => !seen.has(key) && record(node.message)).length;
    if (omitted) warnings.push(`${omitted} message node(s) outside the active branch were intentionally omitted.`);
  } else {
    // Never flatten known alternative branches into one invented conversation.
    const children = new Map<string, number>();
    for (const [, node] of entries) if (typeof node.parent === 'string') children.set(node.parent, (children.get(node.parent) || 0) + 1);
    if ([...children.values()].some(count => count > 1) || entries.some(([, node]) => Array.isArray(node.children) && node.children.length > 1)) throw new Error('ChatGPT active branch is missing and alternatives exist; paste the desired visible conversation instead.');
    nodes = entries.map(([, node]) => node).sort((a, b) => time(record(a.message)?.create_time) - time(record(b.message)?.create_time));
    warnings.push('Active branch metadata is unavailable. Messages use export timestamp order; review chronology and completeness before importing.');
  }
  const messages: string[] = []; let otherRoles = 0;
  for (const node of nodes) {
    const message = record(node.message); if (!message) continue;
    const role = record(message.author)?.role;
    if (role !== 'user' && role !== 'assistant') { otherRoles++; continue; }
    const metadata = record(message.metadata);
    if (message.channel === 'analysis' || metadata?.is_visually_hidden_from_conversation === true || (typeof message.recipient === 'string' && message.recipient !== 'all')) {
      warnings.push('Hidden reasoning or assistant-to-tool messages were omitted.'); continue;
    }
    if (Array.isArray(metadata?.attachments) && metadata.attachments.length) warnings.push(`${metadata.attachments.length} attachment(s) skipped.`);
    const content = record(message.content);
    let blocks: string[] = [];
    if (content && Array.isArray(content.parts)) blocks = plainBlocks(content.parts, warnings);
    else if (content?.content_type === 'text' && typeof content.text === 'string') blocks = [content.text];
    else warnings.push('A message with unsupported or missing content was skipped.');
    if (blocks.some(block => block.trim())) messages.push(`${role === 'user' ? 'User' : 'Assistant'}:\n${blocks.join('\n')}`);
  }
  if (otherRoles) warnings.push(`${otherRoles} system/tool message(s) omitted; only user and assistant text is imported.`);
  return finish('chatgpt', conversation.id || conversation.conversation_id, conversation.title, messages, warnings);
}

function claude(conversation: Record<string, unknown>): ChatPreview {
  const warnings: string[] = [];
  const messages: string[] = [];
  const raw = conversation.chat_messages as unknown[];
  if (raw.length > 100_000) throw new Error('Conversation has too many messages.');
  // Claude's exported array retains conversation order, including equal/missing timestamps.
  for (const value of raw) {
    const message = record(value);
    if (!message || !['human', 'user', 'assistant'].includes(string(message.sender))) { warnings.push('A non-user/assistant message was skipped.'); continue; }
    for (const key of ['attachments', 'files']) if (Array.isArray(message[key]) && message[key].length) warnings.push(`${message[key].length} attachment/file reference(s) skipped.`);
    const blocks = Array.isArray(message.content) ? plainBlocks(message.content, warnings) : [];
    // Some exports duplicate the same visible response in text and content. Prefer blocks once.
    const text = blocks.length ? blocks.join('\n') : string(message.text);
    if (text.trim()) messages.push(`${message.sender === 'assistant' ? 'Assistant' : 'User'}:\n${text}`);
    else warnings.push('An empty or unsupported message was skipped.');
  }
  return finish('claude', conversation.uuid || conversation.id, conversation.name || conversation.title, messages, warnings);
}

function finish(source: ChatSource, id: unknown, title: unknown, messages: string[], warnings: string[]): ChatPreview {
  if (!messages.length) throw new Error('No supported user or assistant text was found.');
  let externalId = string(id);
  if (!externalId || externalId.length > 512 || externalId.includes('\0')) {
    externalId = ''; warnings.push('No usable conversation ID was found; identity will be derived from its text.');
  }
  const text = messages.join('\n\n');
  if (text.includes('\0')) throw new Error('Transcript contains unsupported null characters; remove them before importing.');
  const originalTitle = string(title).trim() || 'Untitled conversation';
  if (originalTitle.length > 200) warnings.push('The note title is shortened; transcript text is unchanged.');
  return { source, externalId, title: originalTitle.replaceAll('\0', '').slice(0, 200), text, messageCount: messages.length, warnings: [...new Set(warnings)] };
}

export function parseChatExport(input: unknown): { conversations: ChatPreview[]; warnings: string[] } {
  const object = record(input);
  const list = Array.isArray(input) ? input : Array.isArray(object?.conversations) ? object.conversations : object && (object.mapping || Array.isArray(object.chat_messages)) ? [object] : null;
  if (!list) throw new Error('Unrecognized export. Choose an extracted ChatGPT or Claude conversations JSON file, or paste a transcript. ZIP archives are not supported.');
  if (list.length > 10_000) throw new Error('This file has more than 10,000 conversations. Use a numbered export file or a smaller JSON selection.');
  const conversations: ChatPreview[] = []; const warnings: string[] = [];
  list.forEach((value, index) => {
    try {
      const item = record(value);
      if (!item) throw new Error('Unrecognized conversation record.');
      if (record(item.mapping)) conversations.push(chatGPT(item));
      else if (Array.isArray(item.chat_messages)) conversations.push(claude(item));
      else throw new Error('Unrecognized conversation schema.');
    } catch (error) { warnings.push(`Conversation ${index + 1} skipped: ${error instanceof Error ? error.message : 'Unsupported data.'}`); }
  });
  if (!conversations.length) throw new Error(warnings.slice(0, 3).join(' ') || 'The export contains no conversations.');
  return { conversations, warnings };
}

export function pastedConversation(source: ChatSource, title: string, text: string): ChatPreview {
  if (!text.trim()) throw new Error('Paste some conversation text first.');
  if (encoder.encode(text).byteLength > MAX_EXPORT_BYTES) throw new Error('Pasted text exceeds 50 MB. Split it into smaller conversations.');
  if (text.includes('\0')) throw new Error('Transcript contains unsupported null characters.');
  return { source, externalId: '', title: title.trim().slice(0, 200) || 'Pasted conversation', text, messageCount: 0, warnings: ['Pasted text is preserved exactly; speaker labels and completeness cannot be verified. Attachments are not included.'] };
}

export async function prepareImportParts(conversation: ChatPreview): Promise<ChatImportPart[]> {
  const externalId = conversation.externalId || `text:${Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(conversation.text))), b => b.toString(16).padStart(2, '0')).join('')}`;
  const chunks: string[] = []; let offset = 0;
  const envelope = { source: conversation.source, externalId, title: conversation.title, part: 99999, parts: 99999 };
  while (offset < conversation.text.length) {
    let length = Math.min(48_000, conversation.text.length - offset);
    // Measure encoded JSON, not UTF-16 length, to stay below the API/body limits.
    while (jsonBytes({ ...envelope, text: conversation.text.slice(offset, offset + length) }) >= MAX_IMPORT_REQUEST_BYTES - 1000) length = Math.floor(length * 0.8);
    if (length < 1) throw new Error('Unable to split this transcript safely.');
    const end = offset + length;
    if (end < conversation.text.length && /[\uD800-\uDBFF]/.test(conversation.text[end - 1])) length--;
    if (offset + length < conversation.text.length) {
      const boundary = conversation.text.lastIndexOf('\n\n', offset + length - 2);
      if (boundary > offset + length / 2) length = boundary + 2 - offset;
    }
    chunks.push(conversation.text.slice(offset, offset + length)); offset += length;
  }
  return chunks.map((text, index) => ({ source: conversation.source, externalId, title: conversation.title, text, part: index + 1, parts: chunks.length }));
}
