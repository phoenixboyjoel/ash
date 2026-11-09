import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AshFundingDate, AshFundingEvent, AshFundingEvidence, AshFundingRelationship, AshFundingSourceRow, AshFundingStage, AshFundingView } from './ash-funding-types';

type Row = Record<string, unknown>;
const rowSchema = z.record(z.string(), z.unknown());
const rowsSchema = z.array(rowSchema).max(10_000);
const bundleSchema = z.object({
  schemaVersion: z.literal(1), assembledAt: z.string().datetime({ offset: true }), timezone: z.literal('America/Los_Angeles'),
  localTracker: z.object({ rows: rowsSchema, rowCount: z.number().int().nonnegative().optional() }).passthrough(),
  canonicalSheet: z.object({ rows: rowsSchema, rowCount: z.number().int().nonnegative().optional() }).passthrough(),
  latestReview: rowSchema, outreachState: rowSchema, latestOutreachBatch: rowSchema,
  sourceManifest: rowsSchema.optional(),
}).passthrough();
const timezone = 'America/Los_Angeles' as const;
const text = (value: unknown, max = 12_000) => typeof value === 'string' ? value.replace(/\u0000/g, '').slice(0, max).trim() : '';
const array = (value: unknown): Row[] => Array.isArray(value) ? value.filter((r): r is Row => !!r && typeof r === 'object' && !Array.isArray(r)) : [];
const norm = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 20);
const unique = <T>(values: T[]) => [...new Set(values)];

/** Exact date-only values never acquire an artificial time. Human display dates are conservative. */
export function parseAshFundingDate(value: unknown): AshFundingDate | null {
  const raw = text(value, 500);
  const instant = raw.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))/)?.[1];
  if (instant && Number.isFinite(Date.parse(instant)) && new Date(`${instant.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === instant.slice(0, 10)) return { value: instant, precision: 'instant', timezone };
  // A malformed timestamp must not silently degrade to a valid date.
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) return null;
  let day = raw.match(/^(\d{4}-\d{2}-\d{2})(?=$|[\s(])/i)?.[1];
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?=$|\s)/);
  if (!day && us) day = `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  const month = raw.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})\b/i);
  if (!day && month) {
    const number = ['january','february','march','april','may','june','july','august','september','october','november','december'].indexOf(month[1].toLowerCase()) + 1;
    day = `${month[3]}-${String(number).padStart(2, '0')}-${month[2].padStart(2, '0')}`;
  }
  if (!day || !Number.isFinite(Date.parse(`${day}T00:00:00Z`)) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return null;
  return { value: day, precision: 'date', timezone };
}
const calendarDay = (date: AshFundingDate) => date.precision === 'date' ? date.value : new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(date.value));
function later(a: AshFundingDate | null, b: AshFundingDate | null): AshFundingDate | null {
  if (!a) return b; if (!b) return a;
  const day = calendarDay(a).localeCompare(calendarDay(b));
  if (day) return day > 0 ? a : b;
  if (a.precision !== b.precision) return a.precision === 'instant' ? a : b;
  return Date.parse(a.value) >= Date.parse(b.value) ? a : b;
}
/** Public web evidence only. No file endpoints, arbitrary local file paths, credentials or executable schemes. */
export function safeAshFundingEvidenceUrl(value: unknown): string | null {
  const raw = text(value, 4096); if (!raw || /[\u0000-\u0020]/.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
    if (/^(localhost|0\.0\.0\.0|127\.|\[?::1\]?|\[?::ffff:|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u.hostname) || !u.hostname.includes('.')) return null;
    return u.href;
  } catch { return null; }
}
function evidence(...values: unknown[]): AshFundingEvidence[] {
  const urls = values.flatMap(value => text(value).match(/https?:\/\/[^\s<>"\]]+/g) ?? []).map(v => safeAshFundingEvidenceUrl(v.replace(/[;,)]$/, ''))).filter((v): v is string => !!v);
  return unique(urls).slice(0, 30).map(url => ({ label: new URL(url).hostname === 'mail.google.com' ? 'Email evidence' : new URL(url).hostname, url }));
}
function mergeEvidence(a: AshFundingEvidence[], b: AshFundingEvidence[]) { return [...new Map([...a, ...b].map(e => [e.url, e])).values()]; }
function canonical(name: string) {
  const n = norm(name);
  const known: [RegExp, string][] = [
    [/\bgriffin\b/, 'Griffin Gaming Partners'], [/\bworkplay\b|\bmark pincus\b|\bniko laskaris\b|\bkatie goldstein\b/, 'Workplay Ventures'],
    [/^gfr(?: fund)?$/, 'GFR Fund'], [/^sisu\b/, 'Sisu Game Ventures'], [/\bplaycap\b/, 'PlayCap'], [/^(lvp|london venture partners)\b/, 'London Venture Partners'],
    [/^f4(?: fund)?$/, 'F4 Fund'], [/^a16z speedrun\b/, 'a16z speedrun'], [/^bitkraft\b/, 'BITKRAFT'],
    [/\bfinal boss\b|^jonas antonsson/, 'Final Boss'], [/^sheri bryant\b/, 'Sheri Bryant'], [/^kim nordstrom\b/, 'Smultron Ventures'],
  ];
  return known.find(([pattern]) => pattern.test(n))?.[1] ?? name;
}
export function classifyAshFundingStage(status: string): AshFundingStage {
  const s = status.toLowerCase();
  if (/reply needed|reply owed|needs us/.test(s)) return 'needs_us';
  if (/scheduling/.test(s)) return 'scheduling';
  if (/delivery failed|sent.bounced|failed route|permanent.*fail/.test(s)) return 'delivery_issue';
  if (/on hold|\bhold\b|\bpass(?:ed)?\b|parked|excluded|disqualified|deprioritized|defer|low fit|not a fit|mismatch/.test(s)) return 'paused';
  if (/needs verification|receipt unconfirmed|unconfirmed.*submission|attempted/.test(s)) return 'needs_verification';
  if (/deck shared|post.call|review underway/.test(s)) return 'review';
  if (/not sent|not contacted|draft|research only|research lead|find introduction|project preparation|candidate|conditional|qualified|prospect/.test(s)) return 'uncontacted';
  if (/await|sent|submitted|acknowledg|contacted|invitation.*pending/.test(s)) return 'waiting';
  return 'needs_verification';
}

export function emptyAshFundingView(): AshFundingView {
  return { available: false, importedAt: null, snapshotAt: null, timezone, cloudReconciliation: 'pending', cloudCheckedOn: null, cloudAdvertisedRefresh: null, cloudUrl: null,
    sourceCounts: { localRows: 0, sheetRows: 0, relationships: 0, historyEvents: 0, unmatchedRecords: 0, sourceFiles: 0 },
    coverageNotes: ['No private funding snapshot has been imported.'], currentContext: [], relationships: [] };
}

/** Reconciliation is pure and bounded; it does not read files, send messages, or alter a source. */
export function normalizeAshFundingBundle(input: unknown, importedAt?: string): AshFundingView {
  const b = bundleSchema.parse(input);
  if (b.localTracker.rowCount !== undefined && b.localTracker.rowCount !== b.localTracker.rows.length || b.canonicalSheet.rowCount !== undefined && b.canonicalSheet.rowCount !== b.canonicalSheet.rows.length) throw new Error('Funding source row count does not match its data.');
  const view = emptyAshFundingView();
  view.available = true; view.snapshotAt = b.assembledAt; view.importedAt = importedAt ?? null;
  view.cloudCheckedOn = text(b.canonicalSheet.checkedOn) || null; view.cloudAdvertisedRefresh = text(b.canonicalSheet.lastAdvertisedRefresh) || null;
  view.cloudUrl = safeAshFundingEvidenceUrl(b.canonicalSheet.url);
  view.sourceCounts = { localRows: b.localTracker.rows.length, sheetRows: b.canonicalSheet.rows.length, relationships: 0, historyEvents: 0, unmatchedRecords: 0, sourceFiles: b.sourceManifest?.length ?? 0 };
  view.coverageNotes = ['Private dated source snapshot; this view does not poll mail, LinkedIn or the Google Sheet.', 'Cloud reconciliation is pending. The sheet snapshot is preserved alongside newer local evidence; no cloud edits were made.', 'Date-only evidence keeps its original precision. Review dates, scheduled dates and delivery failures are not successful contact dates.'];
  if (Array.isArray(b.latestReview.notVerified)) view.coverageNotes.push(...b.latestReview.notVerified.map(v => text(v)).filter(Boolean));
  view.currentContext = ['Current target: $1–1.5M total studio minority-equity round; no finalized percentage or commitments established.', 'Cryptid: $700K total planning budget includes the initial $300K; studio salary overlap remains unresolved.', 'BONESMASH completion is reported funded. Confidential material requires NDA.', 'Protected relationships remain Joel-owned. This view cannot send outreach, submit applications or book meetings.'];
  const records = new Map<string, AshFundingRelationship>(), keyMap = new Map<string, AshFundingRelationship>();
  const excluded = Array.isArray(b.outreachState.excludedFromAgentOutreach) ? b.outreachState.excludedFromAgentOutreach.map(v => norm(text(v))) : [];
  const rowRef = (source: string, row: number): AshFundingSourceRow => ({ source, row });
  function ensure(name: string) {
    const title = canonical(name), key = norm(title);
    if (!key) throw new Error('Funding source contains a nameless relationship.');
    let r = records.get(key);
    if (!r) {
      r = { id: `funding-${hash(key)}`, name: title, aliases: [], people: [], route: 'Unspecified', opportunities: [], stage: 'needs_verification', owner: 'Unassigned', protectedContact: false,
        summary: '', nextAction: '', nextActionDate: null, lastOutgoing: null, lastIncoming: null, lastContact: null, lastAttempt: null, deliveryStatus: 'unknown', channels: [], evidence: [], history: [], caveats: [], sourceRows: [] };
      records.set(key, r);
    }
    r.aliases = unique([...r.aliases, name]); keyMap.set(norm(name), r); keyMap.set(key, r);
    return r;
  }
  function find(row: Row) {
    const rawKey = text(row.contactKey) || text(row.key);
    if (rawKey && keyMap.has(norm(rawKey))) return keyMap.get(norm(rawKey))!;
    const name = text(row.name) || text(row.investor) || text(row.firm);
    if (name) {
      const exact = keyMap.get(norm(name)) ?? records.get(norm(canonical(name))); if (exact) return exact;
      // Only a unique complete slash-delimited alias may match. Never merge a fuzzy name/title overlap.
      const parts = name.split(' / ').map(norm), matches = [...records.values()].filter(r => r.aliases.some(alias => alias.split(' / ').some(a => parts.includes(norm(a)))));
      if (matches.length === 1) return matches[0];
    }
    return null;
  }
  function addEvent(r: AshFundingRelationship, event: Omit<AshFundingEvent, 'id'>) {
    const identity = `${event.kind}|${event.at?.value ?? ''}|${event.channel}|${event.route}|${event.evidence[0]?.url ?? event.summary}`;
    const id = `event-${hash(`${r.id}|${identity}`)}`;
    const previous = r.history.find(e => e.id === id);
    if (previous) { previous.sourceRows.push(...event.sourceRows); previous.evidence = mergeEvidence(previous.evidence, event.evidence); return; }
    r.history.push({ id, ...event }); r.evidence = mergeEvidence(r.evidence, event.evidence);
  }
  function opportunity(r: AshFundingRelationship, route: string, source: AshFundingSourceRow, context = '') {
    if (!route) return;
    const project = /cryptid/i.test(route) ? 'Cryptid' : /bonesmash/i.test(route) ? 'BONESMASH' : /studio|venture|angel|equity|seed|warm introduction/i.test(route) ? 'PFS studio' : /project financing/i.test(route) && /cryptid/i.test(context) ? 'Cryptid' : 'Unspecified';
    const category = /financ|publisher|production/i.test(route) && project !== 'Unspecified' ? 'project financing' : norm(route);
    const id = `opportunity-${hash(`${r.id}|${category}|${project}`)}`;
    const existing = r.opportunities.find(o => o.id === id);
    if (existing) existing.sourceRows.push(source); else r.opportunities.push({ id, label: route, route, project, sourceRows: [source] });
  }
  for (const [index, row] of b.localTracker.rows.entries()) {
    const r = ensure(text(row.Name)), ref = rowRef('localTracker', index + 1), status = text(row.Status);
    r.sourceRows.push(ref); r.stage = classifyAshFundingStage(status); r.route = text(row.Route) || r.route;
    r.summary = [status, text(row.Notes), text(row.Conditions)].filter(Boolean).join('\n');
    r.nextAction = text(row['Next follow-up']) || text(row['First action']); r.nextActionDate = parseAshFundingDate(row['Next follow-up']);
    r.owner = text(row['Next action owner']) || 'Unassigned';
    r.protectedContact ||= /excluded from agent outreach/i.test(status) || excluded.includes(norm(text(row.Name))) || ['david schulman','yoni hagos','ed palumbo','1am gaming'].includes(norm(text(row.Name)));
    if (r.protectedContact) { r.owner = 'Joel'; r.caveats.push('Joel-owned protected relationship; excluded from agent outreach.'); }
    const links = evidence(row['Source URLs']); r.evidence = mergeEvidence(r.evidence, links);
    opportunity(r, text(row.Route), ref, text(row.Notes));
    const contactDate = parseAshFundingDate(row['Last contact']);
    addEvent(r, { kind: 'snapshot', at: null, direction: 'none', channel: 'Tracker', route: text(row['Contact route']), summary: [status, text(row.Notes), text(row['Fit still to confirm']), text(row.Conditions)].filter(Boolean).join('\n'), verification: 'Local tracker snapshot; original status retained.', evidence: links, sourceRows: [ref] });
    if (contactDate && !/not contacted|not sent|research only/.test(status.toLowerCase())) addEvent(r, { kind: r.stage === 'delivery_issue' || /attempt|receipt unconfirmed|needs verification/i.test(status) ? 'attempt' : 'contact_record', at: contactDate, direction: 'none', channel: 'Unspecified', route: '', summary: `Recorded last contact: ${text(row['Last contact'])}`, verification: 'Tracker contact date; direction and delivery are not inferred.', evidence: links, sourceRows: [ref] });
  }
  for (const [index, row] of b.canonicalSheet.rows.entries()) {
    const found = find({ name: row.Firm }), r = found ?? ensure(text(row.Firm)), ref = rowRef('canonicalSheet', index + 1);
    r.aliases = unique([...r.aliases, text(row.Firm)]); keyMap.set(norm(text(row.Firm)), r); r.sourceRows.push(ref);
    const links = evidence(row['Evidence / source']); if (view.cloudUrl) links.push({ label: 'Canonical sheet snapshot', url: view.cloudUrl });
    const status = text(row.Status), sheetSummary = [status, text(row['Where things stand']), text(row['Next step']), text(row['Outreach guard']), text(row['Contact / route'])].filter(Boolean).join('\n');
    addEvent(r, { kind: 'snapshot', at: null, direction: 'none', channel: 'Sheet', route: text(row['Contact / route']), summary: sheetSummary, verification: `Canonical sheet snapshot, checked ${view.cloudCheckedOn ?? 'unknown'}; advertised refresh ${view.cloudAdvertisedRefresh ?? 'unknown'}.`, evidence: links, sourceRows: [ref] });
    // Sheet-only states remain visible. Named reconciliations are grounded in the supplied dated evidence.
    if (!found || ['Sisu Game Ventures', 'BITKRAFT', 'London Venture Partners', 'Play Ventures'].includes(r.name)) {
      r.stage = classifyAshFundingStage(status); r.summary = sheetSummary; r.nextAction = text(row['Next step']); r.nextActionDate = null;
    }
    const date = parseAshFundingDate(row['Last contact']);
    if (date) addEvent(r, { kind: 'contact_record', at: date, direction: 'none', channel: /linkedin/i.test(text(row['Contact / route'])) ? 'LinkedIn' : 'Unspecified', route: text(row['Contact / route']), summary: text(row['Where things stand']), verification: 'Contact date reported by canonical sheet; underlying channel not rechecked here.', evidence: links, sourceRows: [ref] });
    if (found && text(row.Status) !== text(b.localTracker.rows.find(v => text(v.Name) === r.aliases[0])?.Status)) r.caveats.push('Source statuses differ; original sheet and tracker context remain in history.');
    if (r.name === 'Griffin Gaming Partners') opportunity(r, 'Studio equity', ref, 'Studio');
    if (r.name === 'Sisu Game Ventures') r.caveats.push('October 5 pause comes from the canonical sheet; LinkedIn was not reread in this review.');
  }
  // Establish stable ledger aliases before processing key-only responses and follow-ups.
  for (const row of array(b.outreachState.messages)) { const r = find(row); if (r && text(row.key)) keyMap.set(norm(text(row.key)), r); }
  const collections = ['messages', 'followUpMessages', 'failedMessages', 'routingMessages', 'responses', 'scheduledMessages', 'pendingSubmissions'] as const;
  function consume(row: Row, source: string, index: number) {
    const r = find(row); if (!r) { view.sourceCounts.unmatchedRecords++; return; }
    if (text(row.key)) keyMap.set(norm(text(row.key)), r);
    const status = text(row.status), type = text(row.type), links = evidence(row.displayUrl, row.sentUrl, row.sourceUrl, row.threadUrl, row.contactSourceUrl);
    const combined = `${status} ${type}`.toLowerCase();
    const scheduled = source.endsWith('scheduledMessages') && row.sent !== true;
    const failed = /bounced|delivery.failed|failed/.test(combined) || source.endsWith('failedMessages');
    const attempted = /attempt|unconfirmed/.test(combined) || source.endsWith('pendingSubmissions');
    const incoming = source.endsWith('responses');
    const form = /form|submitted/.test(`${text(row.channel)} ${status}`) || source.endsWith('pendingSubmissions');
    const channel = /linkedin/i.test(`${text(row.channel)} ${text(row.sentAtDisplay)} ${links.map(e => e.url).join(' ')}`) ? 'LinkedIn' : form ? 'Form' : 'Email';
    const kind: AshFundingEvent['kind'] = scheduled ? 'scheduled' : failed ? 'failure' : attempted ? 'attempt' : incoming ? /automatic|acknowledg/.test(combined) ? 'acknowledgement' : 'incoming' : form ? 'submission' : 'outgoing';
    let date = scheduled ? parseAshFundingDate(row.scheduledFor) : incoming ? parseAshFundingDate(row.receivedAt) : parseAshFundingDate(row.sentAt) ?? parseAshFundingDate(row.submittedAt) ?? parseAshFundingDate(row.submittedOn) ?? parseAshFundingDate(row.sentDate) ?? parseAshFundingDate(row.sentAtDisplay) ?? parseAshFundingDate(row.attemptedAtApprox) ?? parseAshFundingDate(row.attemptedAt) ?? parseAshFundingDate(row.attemptedDate);
    const precision = text(row.sentAtPrecision) || text(row.timestampPrecision);
    const suppliedTimestamp = date?.value;
    if (date?.precision === 'instant' && /observed|approx/i.test(precision)) date = { value: calendarDay(date), precision: 'date', timezone };
    addEvent(r, { kind, at: date, direction: scheduled ? 'none' : incoming ? kind === 'acknowledgement' ? 'system' : 'incoming' : 'outgoing', channel, route: text(row.to) || text(row.route), summary: text(row.summary) || text(row.subject) || status || type || 'Recorded outreach', verification: [text(row.verification) || status || 'Recorded ledger evidence; missing dates remain unknown.', precision ? `Timestamp qualifier: ${precision}${suppliedTimestamp ? ` (${suppliedTimestamp})` : ''}.` : ''].filter(Boolean).join(' '), evidence: links, sourceRows: [rowRef(source, index + 1)] });
    // Historic ledger statuses cannot override the current tracker or the later reply audit.
    if (scheduled) r.caveats.push('Historical scheduling record retained; it is not proof of dispatch.');
    if (source === 'latestOutreachBatch.messages' && !attempted && !failed && row.sent === true) {
      r.stage = 'waiting'; r.summary = status;
      if (r.name === 'Griffin Gaming Partners') opportunity(r, 'Project financing', rowRef(source, index + 1), 'Cryptid');
    }
  }
  for (const key of collections) array(b.outreachState[key]).forEach((row, i) => consume(row, `outreachState.${key}`, i));
  array(b.latestOutreachBatch.messages).forEach((row, i) => consume(row, 'latestOutreachBatch.messages', i));
  const egg = b.outreachState.eggApplication;
  if (egg && typeof egg === 'object') consume({ ...(egg as Row), key: 'egg', channel: 'Form' }, 'outreachState.eggApplication', 0);
  const gfr = b.outreachState.gfrProgress;
  if (gfr && typeof gfr === 'object') {
    const row = gfr as Row, r = find({ key: 'gfr' });
    if (r) addEvent(r, { kind: 'meeting', at: parseAshFundingDate(row.meetingDate), direction: 'none', channel: 'Meeting', route: '', summary: text(row.meetingEvidence), verification: 'Completed call reported by the saved progress evidence; date-only precision preserved.', evidence: evidence(row.sourceUrl), sourceRows: [rowRef('outreachState.gfrProgress', 1)] });
  }
  array(b.outreachState.routingReplyHistory).forEach((row, index) => {
    const from = text(row.from), r = /@workplay\.ventures$/i.test(from) ? find({ name: 'Workplay Ventures' }) : find(row);
    if (!r) { view.sourceCounts.unmatchedRecords++; return; }
    addEvent(r, { kind: 'incoming', at: parseAshFundingDate(row.date), direction: 'incoming', channel: 'Email', route: from, summary: text(row.summary), verification: 'Saved routing reply; not investment interest.', evidence: evidence(row.threadUrl), sourceRows: [rowRef('outreachState.routingReplyHistory', index + 1)] });
  });
  array(b.outreachState.additionalChannelHistory).forEach((row, index) => {
    const r = find(row); if (!r) { view.sourceCounts.unmatchedRecords++; return; }
    addEvent(r, { kind: 'snapshot', at: null, direction: 'none', channel: 'Other channel history', route: '', summary: text(row.status), verification: 'Saved additional-channel narrative. No date inferred from research/review time.', evidence: [], sourceRows: [rowRef('outreachState.additionalChannelHistory', index + 1)] });
  });
  for (const [index, finding] of array(b.latestReview.findings).entries()) {
    const r = find(finding); if (!r) { view.sourceCounts.unmatchedRecords++; continue; }
    const ref = rowRef('latestReview.findings', index + 1), links = evidence(finding.evidenceUrl), direction = text(finding.direction);
    r.stage = classifyAshFundingStage(text(finding.stage)); r.summary = text(finding.summary); r.nextAction = text(finding.nextAction); r.nextActionDate = parseAshFundingDate(finding.meetingDate);
    if (r.protectedContact) r.owner = 'Joel';
    const common = { route: text(finding.contact), channel: 'Email', verification: text(finding.verification), evidence: links, sourceRows: [ref] };
    const lastDate = parseAshFundingDate(finding.lastContactAt);
    const failed = text(finding.deliveryStatus) === 'failed';
    const out = parseAshFundingDate(finding.lastOutgoingAt), inc = parseAshFundingDate(finding.lastIncomingAt);
    if (out) addEvent(r, { ...common, kind: failed ? 'attempt' : 'outgoing', at: out, direction: 'outgoing', summary: failed ? 'Recorded send attempt; delivery subsequently failed.' : 'Latest outgoing message confirmed by reply review.' });
    if (inc) addEvent(r, { ...common, kind: 'incoming', at: inc, direction: 'incoming', summary: 'Latest incoming reply confirmed by reply review.' });
    addEvent(r, { ...common, kind: failed ? 'attempt' : direction === 'incoming-system' ? 'acknowledgement' : direction === 'incoming' ? 'incoming' : 'outgoing', at: lastDate, direction: direction === 'incoming-system' ? 'system' : direction === 'incoming' ? 'incoming' : 'outgoing', summary: text(finding.summary) });
    if (failed) {
      addEvent(r, { ...common, kind: 'failure', at: parseAshFundingDate(finding.lastDeliveryEventAt), direction: 'system', summary: text(finding.summary) });
      r.caveats.push('Failed delivery is not an investor pass or a delivered pitch awaiting reply.');
      // Existing send records are attempts for this failed relationship, not successful contacts.
      for (const event of r.history) if (event.channel === 'Email' && event.kind === 'outgoing') event.kind = 'attempt';
    }
    if (text(finding.calendarLimit)) r.caveats.push(text(finding.calendarLimit));
    if (text(finding.routeVerification)) r.caveats.push(text(finding.routeVerification));
    if (finding.meetingDate && finding.meetingTime === null) r.caveats.push('Meeting day agreed; time and calendar invite remain unverified.');
    if (r.name === 'Workplay Ventures') r.people = ['Niko Laskaris', 'Mark Pincus', 'Katie Goldstein'];
    r.sourceRows.push(ref);
  }
  // Explicit subsequent receipts may supersede the historical audit, but only when their
  // actual event is later. Their observation/check time is never used as a contact date.
  array(b.subsequentEvents).forEach((event, index) => {
    const r = find(event); if (!r) { view.sourceCounts.unmatchedRecords++; return; }
    consume(event, 'subsequentEvents', index);
    const sent = parseAshFundingDate(event.sentAt), reviewed = array(b.latestReview.findings).find(f => find(f)?.id === r.id);
    const previous = parseAshFundingDate(reviewed?.lastContactAt);
    if (event.sent === true && sent && (!previous || later(sent, previous) === sent) && text(event.verification)) {
      r.stage = classifyAshFundingStage(text(event.status)); r.summary = text(event.status);
      r.nextAction = text(event.nextAction) || r.nextAction;
      r.nextActionDate = parseAshFundingDate(event.nextActionDate);
      r.caveats.push('A later verified receipt supersedes the earlier reply audit; both remain in history.');
    }
  });
  for (const r of records.values()) {
    // A channel/recipient failure cannot erase another channel's verified history.
    const channelMap = new Map<string, AshFundingRelationship['channels'][number]>();
    r.history.sort((a, b) => {
      if (!a.at) return b.at ? 1 : 0; if (!b.at) return -1;
      return calendarDay(b.at).localeCompare(calendarDay(a.at)) || b.at.value.localeCompare(a.at.value);
    });
    for (const event of [...r.history].reverse()) {
      if (['snapshot','scheduled'].includes(event.kind)) continue;
      if (event.kind === 'attempt' || event.kind === 'failure' && event.direction === 'outgoing') r.lastAttempt = later(r.lastAttempt, event.at);
      if (event.kind === 'outgoing' || event.kind === 'submission') r.lastOutgoing = later(r.lastOutgoing, event.at);
      if (event.kind === 'incoming' || event.kind === 'acknowledgement') r.lastIncoming = later(r.lastIncoming, event.at);
      if (!['attempt','failure'].includes(event.kind)) r.lastContact = later(r.lastContact, event.at);
      if (event.channel === 'Unspecified') continue;
      const key = `${event.channel}|${event.route}`, previous = channelMap.get(key);
      const status = event.kind === 'failure' ? 'failed' : event.kind === 'attempt' ? 'unknown' : ['incoming','acknowledgement'].includes(event.kind) ? 'acknowledged' : 'sent';
      // Unknown-time events cannot overwrite a precisely dated channel outcome.
      if (!previous || event.at && (!previous.lastEvent || later(event.at, previous.lastEvent) === event.at)) channelMap.set(key, { channel: event.channel, route: event.route, status, lastEvent: event.at });
    }
    r.channels = [...channelMap.values()];
    const states = new Set(r.channels.map(c => c.status));
    r.deliveryStatus = r.stage === 'delivery_issue' ? 'failed' : states.has('failed') && (states.has('sent') || states.has('acknowledged')) ? 'mixed' : states.has('acknowledged') ? 'acknowledged' : states.has('sent') ? 'sent' : states.has('failed') ? 'failed' : 'unknown';
    if (!r.people.length) r.people = unique(r.aliases.flatMap(a => a.split(' / ').filter(part => /\s/.test(part) && !/fund|ventures|capital|games|gaming|studio|syndicate|labs|group|partners|office|holdings/i.test(part))));
    if (r.protectedContact) r.owner = 'Joel';
    r.caveats = unique(r.caveats); r.sourceRows = [...new Map(r.sourceRows.map(s => [`${s.source}:${s.row}`, s])).values()];
  }
  view.relationships = [...records.values()].sort((a,b) => a.name.localeCompare(b.name));
  view.sourceCounts.relationships = view.relationships.length; view.sourceCounts.historyEvents = view.relationships.reduce((n,r) => n + r.history.length, 0);
  if (view.sourceCounts.unmatchedRecords) view.coverageNotes.push(`${view.sourceCounts.unmatchedRecords} ledger/review records could not be safely matched; retained in the private source bundle for reconciliation.`);
  view.coverageNotes.push('Expanded history includes tracker/sheet snapshots, ledger messages, follow-ups, routing replies, additional-channel history, failures, scheduled records, pending submissions, GFR call evidence, application receipts, the latest batch, reply review and subsequent receipts. Auxiliary research, policy, delivery-check narratives, earlier review histories, Workplay progress-history narratives and service conversations remain in the private source bundle; this is not an exhaustive mailbox history.');
  return view;
}
