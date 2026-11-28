import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const POLICY = 'C:/Users/phoen/.ash-desktop/routines-owner-policy.private.json';
const DIRECTORY = 'C:/Users/phoen/.ash-desktop/routines-owner-events.private';
const UNAVAILABLE = { success: false, text: 'The owner-event capture is unavailable or not verified.' };
const SKIPPED = { success: false, text: 'No supported owner event was captured.' };
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const idText = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
const canonical = value => value && typeof value === 'object' && !Array.isArray(value)
  ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  : JSON.stringify(value);
const signature = (record, key) => createHmac('sha256', Buffer.from(key, 'hex')).update(canonical(record)).digest('hex');
const identity = (thread, sourceEventId, text) => createHash('sha256').update(JSON.stringify([thread, sourceEventId ?? null, sourceEventId ? null : text])).digest('hex');
const normalize = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
function localPath(filename) {
  if (!path.isAbsolute(filename) || /^[\\/]{2}/.test(filename) || /(?:^|[\\/])OneDrive(?:[\\/]|$)/i.test(filename)) throw Error('unavailable');
}
function privateFile(filename, limit) {
  localPath(filename);
  const before = lstatSync(filename);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit || process.platform !== 'win32' && (before.mode & 0o077) || normalize(realpathSync(filename)) !== normalize(filename)) throw Error('unavailable');
  const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd); const raw = readFileSync(fd); const after = lstatSync(filename);
    if (opened.ino !== before.ino || opened.dev !== before.dev || raw.length > limit || raw.length !== before.size ||
      after.ino !== before.ino || after.mtimeMs !== before.mtimeMs || after.size !== before.size || after.isSymbolicLink()) throw Error('unavailable');
    return raw;
  } finally { closeSync(fd); }
}
function policy(filename) {
  const value = JSON.parse(privateFile(filename, 4096).toString('utf8').replace(/^\uFEFF/, ''));
  if (value?.version !== 1 || !idText(value.targetThreadId) || !hex(value.captureKey) || Object.keys(value).some(key => !['version', 'targetThreadId', 'captureKey'].includes(key))) throw Error('unavailable');
  return value;
}
function privateDirectory(directory, create = false) {
  localPath(directory); if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== 'win32' && (info.mode & 0o077) || normalize(realpathSync(directory)) !== normalize(directory)) throw Error('unavailable');
}
/** Only original prompt text is stored. Reject imported/automated framing and
 * likely credentials instead of truncating away a qualification or a secret. */
export function supportedOwnerPrompt(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= 6000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) &&
    !/(?:<\/?(?:heartbeat|system|assistant|tool|instructions|environment_context|send_user_message)\b|\b(?:assistant|system|tool)\s*:|\b(?:automation|automated heartbeat|scheduled task|shared ASH memory|UserPromptSubmit)\b|^\s*>|```|#\s*AGENTS\.md|\b(?:when|if)\s+Joel\b)/im.test(text) &&
    !/\b(?:Joel|the user|the owner|the assistant)\s+(?:(?:has|had)\s+)?(?:said|says|reported|confirmed|stated|thinks|assessed)\b/i.test(text) &&
    !/["“][^"”\r\n]*(?:pok[eé]lympics|playtest|good enough)[^"”\r\n]*["”]/i.test(text) &&
    !/(?:\b(?:password|passphrase|api[_ -]?key|access[_ -]?token|secret)\s*(?:is|:|=)\s*\S+|\b(?:sk-(?:proj-)?|ghp_|github_pat_|ya29\.|ash[dw]_)[A-Za-z0-9_-]{12,}|\bBearer\s+[A-Za-z0-9._-]{12,}|\bAKIA[A-Z0-9]{16}\b|-----BEGIN [^-]*PRIVATE KEY-----|\b[a-f0-9]{64,}\b)/i.test(text);
}
function genuineHook(parsed, target) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.hook_event_name !== 'UserPromptSubmit' || !supportedOwnerPrompt(parsed.prompt)) return false;
  const threads = [parsed.session_id, parsed.thread_id].filter(value => value !== undefined);
  if (!threads.length || threads.some(value => value !== target)) return false;
  if (['automation_id', 'automationId', 'parent_session_id', 'parent_thread_id', 'subagent_id', 'agent_id'].some(key => parsed[key] !== undefined && parsed[key] !== null)) return false;
  if ([parsed.role, parsed.origin, parsed.source, parsed.message?.role, parsed.author?.role].some(value => value !== undefined && !['user', 'owner', 'codex'].includes(value))) return false;
  return true;
}
function authenticatedRecord(filename, selected) {
  const value = JSON.parse(privateFile(filename, 32 * 1024).toString('utf8'));
  const record = value?.record;
  if (!record || record.version !== 1 || record.source !== 'codex-user-prompt-submit' || record.eventName !== 'UserPromptSubmit' ||
    record.threadId !== selected.targetThreadId || record.role !== 'user' || record.origin !== 'owner' || !supportedOwnerPrompt(record.text) ||
    !hex(record.id) || record.id !== path.basename(filename, '.json') || record.id !== identity(record.threadId, record.sourceEventId, record.text) ||
    !(record.sourceEventId === null || idText(record.sourceEventId)) || typeof record.capturedAt !== 'string' ||
    !Number.isFinite(Date.parse(record.capturedAt)) || new Date(record.capturedAt).toISOString() !== record.capturedAt || !hex(value.signature) ||
    !timingSafeEqual(Buffer.from(value.signature, 'hex'), Buffer.from(signature(record, selected.captureKey), 'hex'))) throw Error('unverified');
  return record;
}

/** Synchronous bounded local I/O only; never throws, logs, launches a process,
 * calls a model/network service, or blocks global prompt submission on failure.
 * Test dependencies are direct module calls, never transport/user input. */
export function captureRoutineOwnerEvent(parsed, testDeps = {}) {
  try {
    if (parsed?.hook_event_name !== 'UserPromptSubmit' || !supportedOwnerPrompt(parsed.prompt)) return SKIPPED;
    const selected = policy(testDeps.policyFile ?? POLICY);
    if (!genuineHook(parsed, selected.targetThreadId)) return SKIPPED;
    const sourceEventId = parsed.event_id ?? parsed.turn_id ?? parsed.prompt_id ?? parsed.message_id ?? null;
    if (sourceEventId !== null && !idText(sourceEventId)) return SKIPPED;
    const record = { version: 1, source: 'codex-user-prompt-submit', eventName: 'UserPromptSubmit', role: 'user', origin: 'owner',
      threadId: selected.targetThreadId, sourceEventId, id: identity(selected.targetThreadId, sourceEventId, parsed.prompt),
      capturedAt: new Date((testDeps.now ?? Date.now)()).toISOString(), text: parsed.prompt };
    const directory = testDeps.directory ?? DIRECTORY; privateDirectory(directory, true);
    const filename = path.join(directory, record.id + '.json');
    let fd;
    try { fd = openSync(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600); }
    catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const original = authenticatedRecord(filename, selected);
      if (original.text !== record.text || original.sourceEventId !== sourceEventId) return UNAVAILABLE;
      return { success: true, text: 'The original owner event was already captured.' };
    }
    try { writeFileSync(fd, JSON.stringify({ record, signature: signature(record, selected.captureKey) }) + '\n'); fsyncSync(fd); }
    finally { closeSync(fd); }
    return { success: true, text: 'The original owner event was captured privately.' };
  } catch { return UNAVAILABLE; }
}

/** Private fixed PC probe. Only authenticated exact-target owner events leave
 * this module. Queue completeness never claims pre-install conversation history. */
export function readPcRoutineOwnerEvents(testDeps = {}) {
  try {
    const selected = policy(testDeps.policyFile ?? POLICY);
    const directory = testDeps.directory ?? DIRECTORY;
    if (testDeps.after !== undefined && !hex(testDeps.after)) throw Error('unverified_cursor');
    let names;
    try { privateDirectory(directory); names = readdirSync(directory); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; names = []; }
    // Bound metadata work explicitly rather than silently discarding a tail of
    // filesystem order. At capacity, preserve files and require owner review.
    if (names.length > 3500) throw Error('capture_capacity');
    const candidates = []; let rejected = 0;
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) { rejected++; continue; }
      try {
        const info = lstatSync(path.join(directory, name));
        if (!info.isFile() || info.isSymbolicLink() || info.size > 32 * 1024) { rejected++; continue; }
        candidates.push({ name, created: Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs });
      } catch { rejected++; }
    }
    // Immutable capture files are visited from oldest creation forward. The
    // opaque cursor names an exact file, not an offset that can silently move.
    candidates.sort((a, b) => a.created - b.created || a.name.localeCompare(b.name));
    const previous = testDeps.after === undefined ? -1 : candidates.findIndex(candidate => candidate.name === testDeps.after + '.json');
    if (testDeps.after !== undefined && previous < 0) throw Error('unverified_cursor');
    const start = previous + 1;
    const events = []; let scanned = 0; let lastScanned = null;
    for (const candidate of candidates.slice(start, start + 12)) {
      let record = null;
      try { record = authenticatedRecord(path.join(directory, candidate.name), selected); }
      catch { rejected++; }
      const event = record ? (({ id, capturedAt, role, origin, text }) => ({ id, capturedAt, role, origin, text }))(record) : null;
      // Leave an oversized next page member unconsumed; it is retried using
      // the prior exact-file cursor instead of being dropped from coverage.
      if (event && events.length && Buffer.byteLength(JSON.stringify([...events, event])) + 2048 > 88_000) break;
      if (event) events.push(event);
      scanned++; lastScanned = candidate.name.slice(0, -5);
    }
    const more = start + scanned < candidates.length;
    if (more && lastScanned === null) throw Error('unverified_cursor');
    const coverage = { since: events[0]?.capturedAt ?? null, through: new Date((testDeps.now ?? Date.now)()).toISOString(),
      total: names.length, returned: events.length, rejected, scanned };
    return { success: true, text: JSON.stringify({ version: 1, source: 'signed-owner-events', authenticated: true, targetThreadMatched: true,
      captureVerified: events.length > 0, complete: !more && rejected === 0, historyComplete: false,
      nextCursor: more ? lastScanned : null, coverage, events }) };
  } catch { return UNAVAILABLE; }
}
