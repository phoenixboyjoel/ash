import type { DaybookSnapshot } from './daybook-source';
import type { AshFundingRelationship, AshFundingView } from './ash-funding-types';
import type { OrganizerItem } from './types';
import { senderAddress } from './email-priority';
import { fundingMethodLabel } from './ash-funding-view';

export type FundingMailCandidate = {
  noteId: string; relationshipId: string; relationshipName: string;
  account: string; sender: string; receivedAt: string; importedAt: string;
  subject: string; excerpt: string; possibleHistoryOverlap: boolean;
};
export type FundingMailInbox = {
  candidates: FundingMailCandidate[];
  counts: { gmailNotes: number; archived: number; duplicateNotes: number; conflictingNotes: number;
    invalidHeaders: number; invalidDate: number; unverifiedDirection: number; unmatchedSender: number; ambiguousSender: number; matched: number; possibleHistoryOverlap: number };
  relationshipsWithEmail: number;
};

/** Accept complete mailboxes only. A subject, domain or display-name resemblance is not a match. */
export function fundingMailboxList(value: string): string[] {
  if (!value || value.length > 2000 || /[\r\n\u0000-\u001f\u007f]/.test(value)) return [];
  const parts: string[] = [];
  let start = 0, quoted = false, escaped = false, angle = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (escaped) { escaped = false; continue; }
    if (char === '\\' && quoted) { escaped = true; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (char === '<') { if (angle) return []; angle = true; }
    if (char === '>') { if (!angle) return []; angle = false; }
    if (char === ',' && !angle) { parts.push(value.slice(start, index)); start = index + 1; }
  }
  if (quoted || angle || escaped) return [];
  parts.push(value.slice(start));
  const addresses = parts.map(senderAddress);
  return addresses.every(Boolean) ? [...new Set(addresses)] : [];
}

function recordedAddresses(row: AshFundingRelationship) {
  const routes = [
    ...row.channels.filter(channel => fundingMethodLabel(channel.channel) === 'Email').map(channel => channel.route),
    ...row.history.filter(event => fundingMethodLabel(event.channel) === 'Email' && event.kind !== 'snapshot' && event.kind !== 'scheduled').map(event => event.route),
  ];
  return new Set(routes.flatMap(fundingMailboxList));
}

function receivedInstant(value: string): string | null {
  // The importer writes an explicit ISO instant. Never substitute createdAt or an unzoned human date.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const at = new Date(value), day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(at.valueOf()) || !Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  return at.toISOString();
}

function importedMail(item: OrganizerItem) {
  const raw = (item.rawText || item.body).replaceAll('\r\n', '\n');
  const boundary = raw.indexOf('\n\n');
  if (boundary < 0 || boundary > 8192) return null;
  const lines = raw.slice(0, boundary).split('\n');
  const fields = new Map<string, string>();
  for (const line of lines) {
    const match = /^(Account|From|To|Received|Subject): (.*)$/.exec(line);
    if (!match || fields.has(match[1])) return null;
    fields.set(match[1], match[2]);
  }
  if (fields.size !== 5) return null;
  const account = senderAddress(fields.get('Account')!), sender = senderAddress(fields.get('From')!);
  if (!account || !sender) return null;
  const recipients = fundingMailboxList(fields.get('To')!);
  return { account, sender, recipients, receivedAt: receivedInstant(fields.get('Received')!),
    subject: fields.get('Subject')!, excerpt: raw.slice(boundary + 2, boundary + 2 + 12_000) };
}

/** Derived, read-only inbox. New saved snapshots update candidates without touching funding facts.
 * Snapshot mail has no original message/thread ID, so history overlap is a review hint, not dedup proof. */
export function fundingMailInbox(snapshot: DaybookSnapshot | null, funding: AshFundingView | null): FundingMailInbox {
  const result: FundingMailInbox = { candidates: [], relationshipsWithEmail: 0, counts: {
    gmailNotes: 0, archived: 0, duplicateNotes: 0, conflictingNotes: 0, invalidHeaders: 0,
    invalidDate: 0, unverifiedDirection: 0, unmatchedSender: 0, ambiguousSender: 0, matched: 0, possibleHistoryOverlap: 0,
  } };
  if (!snapshot || !funding?.available) return result;
  const addressIndex = new Map<string, Map<string, AshFundingRelationship>>();
  for (const relationship of funding.relationships) {
    const addresses = recordedAddresses(relationship);
    if (addresses.size) result.relationshipsWithEmail++;
    for (const address of addresses) {
      const matches = addressIndex.get(address) ?? new Map<string, AshFundingRelationship>();
      matches.set(relationship.id, relationship); addressIndex.set(address, matches);
    }
  }
  const notes = new Map<string, OrganizerItem>(), conflicts = new Set<string>();
  for (const item of snapshot.items) {
    if (item.kind !== 'note' || item.source !== 'gmail') continue;
    result.counts.gmailNotes++;
    const prior = notes.get(item.id);
    if (prior) {
      result.counts.duplicateNotes++;
      if ((prior.rawText || prior.body) !== (item.rawText || item.body) || prior.status !== item.status) conflicts.add(item.id);
      else if (item.createdAt.localeCompare(prior.createdAt) < 0) notes.set(item.id, item);
    } else notes.set(item.id, item);
  }
  result.counts.conflictingNotes = conflicts.size;
  for (const item of notes.values()) {
    if (conflicts.has(item.id)) continue;
    if (item.status === 'archived') { result.counts.archived++; continue; }
    const mail = importedMail(item);
    if (!mail) { result.counts.invalidHeaders++; continue; }
    if (!mail.receivedAt || !Number.isFinite(Date.parse(snapshot.generatedAt)) || Date.parse(mail.receivedAt) > Date.parse(snapshot.generatedAt)) { result.counts.invalidDate++; continue; }
    // This is incoming review only. BCC-only, malformed recipients, own sends and forwarded
    // sender claims are never silently promoted to an incoming investor response.
    if (mail.sender === mail.account || !mail.recipients.includes(mail.account)) { result.counts.unverifiedDirection++; continue; }
    const matches = addressIndex.get(mail.sender);
    if (!matches?.size) { result.counts.unmatchedSender++; continue; }
    if (matches.size !== 1) { result.counts.ambiguousSender++; continue; }
    const relationship = [...matches.values()][0];
    const possibleHistoryOverlap = relationship.history.some(event =>
      (event.kind === 'incoming' || event.kind === 'acknowledgement') &&
      fundingMethodLabel(event.channel) === 'Email' && event.at?.precision === 'instant' &&
      Date.parse(event.at.value) === Date.parse(mail.receivedAt!) && fundingMailboxList(event.route).includes(mail.sender));
    result.candidates.push({ noteId: item.id, relationshipId: relationship.id, relationshipName: relationship.name,
      account: mail.account, sender: mail.sender, receivedAt: mail.receivedAt, importedAt: item.createdAt,
      subject: mail.subject, excerpt: mail.excerpt, possibleHistoryOverlap });
    if (possibleHistoryOverlap) result.counts.possibleHistoryOverlap++;
  }
  result.candidates.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || a.noteId.localeCompare(b.noteId));
  result.counts.matched = result.candidates.length;
  return result;
}
