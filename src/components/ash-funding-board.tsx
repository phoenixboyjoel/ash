'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, Check, ChevronDown, ChevronRight, CircleHelp, ExternalLink, History, Inbox, ListFilter, LoaderCircle, LockKeyhole, RefreshCw, X } from 'lucide-react';
import { ASH_FUNDING_STAGES, type AshFundingDate, type AshFundingEvidence, type AshFundingRelationship, type AshFundingStage, type AshFundingView } from '@/lib/ash-funding-types';
import { compareFundingDates, emptyFundingFilters, filterFundingRows, fundingCalendarDay, fundingDateLabel, fundingDaysSince, fundingDeliveryLabels, fundingEvidenceHref, fundingLatestContact, fundingMethodLabel, fundingNextStep, fundingRecordedMethods, fundingStageCounts, fundingStageLabels, fundingToday, sortFundingRows, type FundingFilters, type FundingSort } from '@/lib/ash-funding-view';
import { request, RequestError } from '@/lib/daybook-request';
import type { DaybookSnapshot } from '@/lib/daybook-source';
import { fundingMailInbox } from '@/lib/ash-funding-inbox';
import { watchAshWorkspaceRefresh } from '@/lib/ash-workspace-refresh';
import { FundingFollowups, FundingIncomingReview, FundingMonitoringView, useFundingMonitoring } from './ash-routines-panel';
import './ash-funding.css';

function Evidence({ entries }: { entries: AshFundingEvidence[] }) {
  if (!entries.length) return <span className="funding-muted">No direct evidence link recorded.</span>;
  return <ul className="funding-evidence">{entries.map((entry, index) => {
    const href = fundingEvidenceHref(entry.url);
    return <li key={`${entry.label}-${index}`}>{href ? <a href={href} target="_blank" rel="noreferrer">{entry.label}<ExternalLink size={13} aria-hidden="true" /></a> : <span>{entry.label}<small>Local source reference</small></span>}</li>;
  })}</ul>;
}
function Stage({ value }: { value: AshFundingStage }) { return <span className={`funding-stage funding-stage-${value}`}><span aria-hidden="true" />{fundingStageLabels[value]}</span>; }
function DateValue({ value, timezone, now, elapsed = false }: { value: AshFundingDate | null; timezone: string; now: Date; elapsed?: boolean }) {
  const days = elapsed ? fundingDaysSince(value, now, timezone) : null;
  return <span className="funding-date"><span>{fundingDateLabel(value, timezone)}</span>{value?.precision === 'date' && <small>Date only</small>}{days !== null && days >= 0 && <small>{days === 0 ? 'Today' : days === 1 ? '1 day ago' : `${days} days ago`}</small>}</span>;
}
function RelationshipDetails({ row, timezone, now }: { row: AshFundingRelationship; timezone: string; now: Date }) {
  const events = [...row.history].sort((a, b) => compareFundingDates(a.at, b.at, true, timezone));
  const plan = fundingNextStep(row);
  return <div className="funding-details">
    <div className="funding-detail-intro"><div><h3>{row.name}</h3>{row.aliases.length > 0 && <p>Also recorded as {row.aliases.join(' · ')}</p>}</div>{row.protectedContact && <span className="funding-protected"><LockKeyhole size={14} />Joel-owned contact</span>}</div>
    {row.summary && <p className="funding-summary">{row.summary}</p>}
    <dl className="funding-date-grid"><div><dt>Last sent / submitted</dt><dd><DateValue value={row.lastOutgoing} timezone={timezone} now={now} /></dd></div><div><dt>Last received</dt><dd><DateValue value={row.lastIncoming} timezone={timezone} now={now} /></dd></div><div><dt>Latest contact</dt><dd><DateValue value={row.lastContact} timezone={timezone} now={now} elapsed /></dd></div><div><dt>Last attempt</dt><dd><DateValue value={row.lastAttempt} timezone={timezone} now={now} /></dd></div></dl>
    <section className={`funding-plan ${plan.ownerSaved ? 'funding-owner-plan' : ''}`}><h4>{plan.ownerSaved ? 'Your follow-up' : 'Recorded next step'}</h4>
      <p>{plan.text || (plan.ownerSaved ? 'No next step set.' : 'No next step recorded. The saved evidence does not yet establish what to send or when to follow up.')}</p>
      <span className="funding-due">{plan.date ? `${plan.ownerSaved ? 'Follow-up date' : 'Recorded date'} · ${fundingDateLabel(plan.date, timezone)}` : 'No next date set'}{!plan.ownerSaved && ` · Owner: ${row.owner || 'Not assigned'}`}</span>
      {row.ownerFollowup && <>
        {row.ownerFollowup.notes && <div className="funding-owner-note"><strong>Your note</strong><p>{row.ownerFollowup.notes}</p></div>}
        <span className="funding-plan-saved">Saved in ASH · {fundingDateLabel({ value: row.ownerFollowup.updatedAt, precision: 'instant', timezone: 'America/Los_Angeles' }, timezone)}</span>
        <details className="funding-imported-plan"><summary>Imported next step</summary><p>{row.nextAction || 'No next step was recorded in the imported tracker.'}</p><span className="funding-due">{row.nextActionDate ? `Source date · ${fundingDateLabel(row.nextActionDate, timezone)}` : 'No source date recorded'}</span></details>
      </>}
    </section>
    <div className="funding-detail-columns"><section><h4>Opportunities & routes</h4>{row.opportunities.length ? <ul className="funding-opportunities">{row.opportunities.map(item => <li key={item.id}><strong>{item.label}</strong><span>{[item.project, item.route].filter(Boolean).join(' · ') || 'Route not recorded'}</span></li>)}</ul> : <p className="funding-muted">No separate opportunity recorded.</p>}</section><section><h4>Delivery by channel</h4>{row.channels.length ? <ul className="funding-channels">{row.channels.map((item, index) => <li key={`${item.channel}-${index}`}><div><strong>{fundingMethodLabel(item.channel) || 'Unspecified channel'}</strong><span className={`funding-delivery funding-delivery-${item.status}`}>{fundingDeliveryLabels[item.status]}</span></div>{item.route && <p>{item.route}</p>}<small>{fundingDateLabel(item.lastEvent, timezone)}</small></li>)}</ul> : <p className="funding-muted">Delivery has not been verified.</p>}</section></div>
    {row.caveats.length > 0 && <div className="funding-caveats"><CircleHelp size={17} aria-hidden="true" /><div><strong>Keep in mind</strong><ul>{row.caveats.map((text, i) => <li key={i}>{text}</li>)}</ul></div></div>}
    <section className="funding-history"><h4><History size={17} />Contact & decision history <span>{events.length}</span></h4><p className="funding-muted">Newest dated events first. Reviews and snapshots are labelled separately from contact.</p>{events.length ? <ol>{events.map(event => <li key={event.id}><div className="funding-event-date"><DateValue value={event.at} timezone={timezone} now={now} /><span className="funding-event-kind">{event.kind.replaceAll('_', ' ')}</span></div><div className="funding-event-content"><p>{event.summary}</p><div className="funding-event-meta">{[event.channel, event.route, event.direction === 'none' ? '' : event.direction].filter(Boolean).join(' · ')}</div>{event.verification && <p className="funding-verification">{event.verification}</p>}{event.evidence.length > 0 && <Evidence entries={event.evidence} />}{event.sourceRows.length > 0 && <p className="funding-source-rows">{event.sourceRows.map(source => `${source.source} · row ${source.row}`).join(' / ')}</p>}</div></li>)}</ol> : <div className="funding-small-empty">No dated history recorded. This is not proof that no contact occurred.</div>}</section>
    <section className="funding-record-evidence"><h4>Source references</h4><Evidence entries={row.evidence} />{row.sourceRows.length > 0 && <p className="funding-source-rows">{row.sourceRows.map(source => `${source.source} · row ${source.row}`).join(' / ')}</p>}</section>
  </div>;
}

function FundingMailReview({ snapshot, view, timezone, onOpenRelationship }: { snapshot: DaybookSnapshot | null; view: AshFundingView; timezone: string; onOpenRelationship: (id: string) => void }) {
  const inbox = useMemo(() => fundingMailInbox(snapshot, view), [snapshot, view]);
  const [limit, setLimit] = useState(12);
  const [includeOverlap, setIncludeOverlap] = useState(true);
  const candidates = inbox.candidates.filter(candidate => includeOverlap || !candidate.possibleHistoryOverlap);
  const instantLabel = (value: string | null) => value ? fundingDateLabel({ value, precision: 'instant', timezone: 'America/Los_Angeles' }, timezone) : 'Not recorded';
  return <details className="funding-mail-review"><summary><Inbox size={17} />Mail to review<span>{inbox.counts.matched} matching excerpts</span><ChevronDown size={15} /></summary>
    {!snapshot ? <p className="funding-muted">The saved Daybook mailbox is not available yet. This is not proof that there are no new messages.</p> : <>
      <p>Matching incoming email excerpts from your synced Daybook notes. These update with the saved mailbox; reviewing them does not change a funding status or send a reply.</p>
      <p className="funding-muted">Matched by the sender’s exact saved email address and the receiving account. An excerpt may be an automatic receipt, newsletter or older discussion; it does not establish that a reply is needed or that you have not already replied.</p>
      <details className="funding-mail-coverage"><summary>Mailbox freshness & matching coverage</summary>
        <p>Daybook prepared this copy · {instantLabel(snapshot.generatedAt)}</p>
        {snapshot.health.accounts.length ? snapshot.health.accounts.map(account => <p key={account.account}>Google account {account.account} · {account.gmailEnabled ? `Gmail last imported ${instantLabel(account.gmailLastSuccess)}${account.gmailHasError ? ' · Import problem reported' : ''}` : 'Gmail import is off'}</p>) : <p>No Google importer status was supplied.</p>}
        <p>Account numbers above cannot be mapped to email addresses by this snapshot. Each excerpt below shows its receiving address.</p>
        <dl className="funding-mail-counts">
          <div><dt>Gmail notes in saved copy</dt><dd>{inbox.counts.gmailNotes}</dd></div>
          <div><dt>Relationships with a usable email address</dt><dd>{inbox.relationshipsWithEmail} / {view.relationships.length}</dd></div>
          <div><dt>No exact funding sender match</dt><dd>{inbox.counts.unmatchedSender}</dd></div>
          <div><dt>Sender matches more than one relationship</dt><dd>{inbox.counts.ambiguousSender}</dd></div>
          <div><dt>Account / sender headers need checking</dt><dd>{inbox.counts.invalidHeaders}</dd></div>
          <div><dt>Received date missing or invalid</dt><dd>{inbox.counts.invalidDate}</dd></div>
          <div><dt>Incoming direction not established</dt><dd>{inbox.counts.unverifiedDirection}</dd></div>
          <div><dt>Archived notes excluded</dt><dd>{inbox.counts.archived}</dd></div>
          <div><dt>Repeated note IDs ignored</dt><dd>{inbox.counts.duplicateNotes}</dd></div>
          <div><dt>Conflicting note IDs excluded</dt><dd>{inbox.counts.conflictingNotes}</dd></div>
        </dl>
        <p>The existing importer reads recent unread snippets, not every message or full thread. Sent mail, attachments, LinkedIn and intake-form activity are not covered by this inbox. No names or domains are guessed into a match.</p>
      </details>
      {inbox.counts.possibleHistoryOverlap > 0 && <label className="funding-mail-overlap"><input type="checkbox" checked={includeOverlap} onChange={event => setIncludeOverlap(event.target.checked)} />Include {inbox.counts.possibleHistoryOverlap} excerpts with the same sender and time as recorded history</label>}
      {inbox.counts.possibleHistoryOverlap > 0 && <p className="funding-muted">Those may already be represented. Original Gmail message IDs are not present in the snapshot, so the overlap is not proof of an exact duplicate.</p>}
      {candidates.length ? <ul className="funding-mail-list">{candidates.slice(0, limit).map(candidate => <li key={candidate.noteId}>
        <div className="funding-mail-heading"><strong>{candidate.relationshipName}</strong><button onClick={() => onOpenRelationship(candidate.relationshipId)}>View relationship<ArrowRight size={14} /></button></div>
        <p className="funding-mail-subject">{candidate.subject || 'No subject recorded'}</p>
        <p className="funding-mail-meta">Received {instantLabel(candidate.receivedAt)} · {candidate.sender} → {candidate.account}</p>
        {candidate.possibleHistoryOverlap && <span className="funding-mail-overlap-note">Possible overlap with saved history</span>}
        <details><summary>Read saved excerpt</summary><p className="funding-mail-excerpt">{candidate.excerpt || 'No excerpt was saved.'}</p><p className="funding-muted">Imported into Daybook · {instantLabel(candidate.importedAt)}. This import time is not the contact time.</p></details>
      </li>)}</ul> : <p className="funding-small-empty">{inbox.counts.possibleHistoryOverlap ? 'All current matches may overlap recorded history. Include them above to review.' : 'No exact incoming matches in the available excerpts. Check matching coverage above; this does not mean the funding mailbox is empty.'}</p>}
      {candidates.length > limit && <button className="funding-show-more" onClick={() => setLimit(current => current + 12)}>Show 12 more<ArrowRight size={15} /></button>}
    </>}
  </details>;
}

export default function AshFundingBoard({ query, onClearQuery, snapshot = null }: { query: string; onClearQuery: () => void; snapshot?: DaybookSnapshot | null }) {
  const [tab, setTab] = useState<'overview' | 'inbox' | 'followups' | 'monitoring'>('overview');
  const monitoring = useFundingMonitoring();
  const [view, setView] = useState<AshFundingView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filters, setFilters] = useState<FundingFilters>({ ...emptyFundingFilters });
  const [sort, setSort] = useState<FundingSort>('attention');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [limit, setLimit] = useState(30);
  const [now, setNow] = useState(() => new Date());
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const controller = useRef<AbortController | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const load = useCallback(async () => {
    controller.current?.abort();
    const next = new AbortController(); controller.current = next;
    setLoading(true); setError('');
    try {
      const result = await request<AshFundingView>('/api/daybook/funding', { signal: next.signal });
      if (next.signal.aborted) return;
      if (typeof result.available !== 'boolean' || !Array.isArray(result.relationships)) throw new Error('The saved funding view could not be read.');
      const checked = new Date();
      setView(result); setNow(checked); setLoadedAt(checked);
    } catch (failure) {
      if (next.signal.aborted) return;
      if (failure instanceof RequestError && failure.status === 401) { setView(null); setError('Your session has expired. Sign in again to open the private funding view.'); }
      else setError(failure instanceof Error ? failure.message : 'The saved funding view could not be loaded.');
    } finally { if (!next.signal.aborted) setLoading(false); }
  }, []);
  useEffect(() => {
    void load();
    const refreshVisible = () => { if (document.visibilityState === 'visible') void load(); };
    const clock = setInterval(() => { setNow(new Date()); refreshVisible(); }, 60_000);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => { controller.current?.abort(); clearInterval(clock); document.removeEventListener('visibilitychange', refreshVisible); };
  }, [load]);
  useEffect(() => watchAshWorkspaceRefresh(snapshot?.source.origin ?? view?.followupSourceOrigin, load), [snapshot?.source.origin, view?.followupSourceOrigin, load]);
  useEffect(() => { setLimit(30); }, [query, filters, sort]);
  const rows = useMemo(() => view?.relationships ?? [], [view?.relationships]);
  const timezone = view?.timezone ?? 'America/Los_Angeles';
  const activeFilters = useMemo(() => ({ ...filters, query }), [filters, query]);
  const filtered = useMemo(() => sortFundingRows(filterFundingRows(rows, activeFilters, now, timezone), sort, timezone), [rows, activeFilters, now, timezone, sort]);
  const counts = useMemo(() => fundingStageCounts(rows), [rows]);
  const methods = useMemo(() => [...new Set(rows.flatMap(fundingRecordedMethods))].sort(), [rows]);
  const routes = useMemo(() => [...new Set(rows.flatMap(row => [row.route, ...row.opportunities.map(item => item.route)]).filter(Boolean))].sort(), [rows]);
  const owners = useMemo(() => [...new Set(rows.map(row => row.owner).filter(Boolean))].sort(), [rows]);
  const projects = useMemo(() => [...new Set(rows.flatMap(row => row.opportunities.map(item => item.project)).filter(Boolean))].sort(), [rows]);
  const isFiltered = !!query.trim() || filters.stage !== 'all' || !!filters.method || !!filters.route || !!filters.owner || !!filters.project || !!filters.delivery || filters.due !== 'all';
  const advancedFilters = [filters.route, filters.owner, filters.project, filters.delivery].filter(Boolean).length;
  const change = <K extends keyof FundingFilters>(key: K, value: FundingFilters[K]) => setFilters(current => ({ ...current, [key]: value }));
  function reset() { setFilters({ ...emptyFundingFilters }); onClearQuery(); }
  function selectStage(stage: AshFundingStage) { change('stage', filters.stage === stage ? 'all' : stage); requestAnimationFrame(() => { listHeading.current?.focus({ preventScroll: true }); listHeading.current?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' }); }); }
  function openRelationship(id: string) { setTab('overview'); reset(); setExpanded(id); setLimit(Math.max(30, rows.length)); requestAnimationFrame(() => { const row = document.getElementById(`funding-row-${id}`); row?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' }); row?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true }); }); }
  const snapshotLabel = view?.snapshotAt ? fundingDateLabel({ value: view.snapshotAt, precision: 'instant', timezone: 'America/Los_Angeles' }, timezone) : 'Date not recorded';
  const importedLabel = view?.importedAt ? fundingDateLabel({ value: view.importedAt, precision: 'instant', timezone: 'America/Los_Angeles' }, timezone) : 'Not recorded';
  const cloudHref = view?.cloudUrl ? fundingEvidenceHref(view.cloudUrl) : undefined;
  const loadedLabel = loadedAt ? new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(loadedAt) : 'Not yet loaded';

  return <div className="ash-funding">
    <section className="home-intro funding-intro"><div><p className="home-eyebrow">Studio funding & outreach</p><h1>Funding</h1><p>The last conversation. The next step. The evidence behind both.</p></div><button className="funding-refresh" onClick={() => void load()} disabled={loading}>{loading ? <LoaderCircle size={17} className="spin" /> : <RefreshCw size={17} />}Reload saved tracker</button></section>
    <div className="funding-view-tabs" role="tablist" aria-label="Funding views">{([
      ['overview', 'Overview'], ['inbox', 'Inbox'], ['followups', 'Follow-ups'], ['monitoring', 'Monitoring'],
    ] as const).map(([id, label], index, tabs) => <button key={id} role="tab" id={`funding-tab-${id}`} aria-controls={`funding-panel-${id}`} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)} onKeyDown={event => {
      const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
      if (next === null) return; event.preventDefault(); setTab(tabs[next][0]); document.getElementById(`funding-tab-${tabs[next][0]}`)?.focus();
    }}>{label}</button>)}</div>
    <div id="funding-panel-overview" className="funding-tab-panel" role="tabpanel" aria-labelledby="funding-tab-overview" hidden={tab !== 'overview'}>
    {error && <div className="funding-error" role="alert"><strong>{view?.available ? 'The saved tracker could not be reloaded.' : 'Funding is unavailable right now.'}</strong><p>{error}</p>{view?.available && <p>The last loaded snapshot is shown below.</p>}<button onClick={() => void load()} disabled={loading}>Try again<ArrowRight size={16} /></button></div>}
    {loading && !view && <div className="funding-loading" role="status"><LoaderCircle size={28} className="spin" /><h2>Opening your funding picture…</h2><p>Reading the private saved tracker.</p></div>}
    {!loading && view && !view.available && <div className="home-empty"><Inbox size={28} /><h3>No funding snapshot is connected yet</h3><p>Your existing projects are unchanged. The private tracker needs to be imported before this view can show contact history.</p></div>}
    {view?.available && <>
      <section className="funding-snapshot" aria-label="Funding source freshness">
        <div className="funding-snapshot-heading"><span><LockKeyhole size={16} />Saved tracker</span><span>Source snapshot · {snapshotLabel}</span></div>
        <p>Browse matching synced Daybook excerpts in Inbox. Monitoring reports separate provider evidence coverage; Google Sheet and LinkedIn reconciliation are not automatic.</p>
        <details><summary>Source dates & coverage<ChevronDown size={15} /></summary>
          <p>ASH reloads the saved tracker every minute while this tab is visible. Last loaded at {loadedLabel}. Reloading does not fetch new contact activity.</p>
          <dl className="funding-source-facts">
            <div><dt>Imported into ASH</dt><dd>{importedLabel}</dd></div>
            <div><dt>Sheet checked</dt><dd>{view.cloudCheckedOn || 'Not recorded'}</dd></div>
            <div><dt>Sheet reconciliation</dt><dd>{view.cloudReconciliation === 'reconciled' ? `One-time reconciliation · ${view.cloudReconciledAt ? fundingDateLabel({ value: view.cloudReconciledAt, precision: 'instant', timezone: 'America/Los_Angeles' }, timezone) : 'Date not recorded'}` : 'Pending'}</dd></div>
            <div><dt>Sheet advertised refresh</dt><dd>{view.cloudAdvertisedRefresh || 'Not recorded'}</dd></div>
            <div><dt>Local tracker rows</dt><dd>{view.sourceCounts.localRows}</dd></div>
            <div><dt>Overlapping sheet rows</dt><dd>{view.sourceCounts.sheetRows}</dd></div>
            <div><dt>Combined relationships</dt><dd>{view.sourceCounts.relationships}</dd></div>
            <div><dt>Recorded history events</dt><dd>{view.sourceCounts.historyEvents}</dd></div>
          </dl>
          <p className="funding-muted">Source review and import dates are not contact dates. Local and sheet counts overlap.</p>
          {cloudHref && <a className="funding-source-link" href={cloudHref} target="_blank" rel="noreferrer">Open funding tracker<ExternalLink size={14} /></a>}
          {view.currentContext.length > 0 && <div className="funding-context"><h3>Current funding context</h3><ul>{view.currentContext.map((text, index) => <li key={index}>{text}</li>)}</ul></div>}
          <ul className="funding-coverage-notes">{view.coverageNotes.map((note, index) => <li key={index}>{note}</li>)}</ul>
          {view.sourceCounts.unmatchedRecords > 0 && <p className="funding-muted">{view.sourceCounts.unmatchedRecords} source records still need an identity match.</p>}
        </details>
      </section>
      <div className="funding-stage-filters" role="group" aria-label="Filter funding by status">
        <button className={filters.stage === 'all' ? 'is-selected' : ''} aria-pressed={filters.stage === 'all'} onClick={() => change('stage', 'all')}>All<span>{rows.length}</span></button>
        {ASH_FUNDING_STAGES.map(stage => <button key={stage} className={filters.stage === stage ? 'is-selected' : ''} aria-pressed={filters.stage === stage} onClick={() => selectStage(stage)}>{fundingStageLabels[stage]}<span>{counts[stage]}</span>{filters.stage === stage && <Check size={14} aria-hidden="true" />}</button>)}
      </div>
      <section className="funding-section" aria-labelledby="funding-list-heading"><div className="home-section-heading"><div className="home-section-title"><h2 id="funding-list-heading" tabIndex={-1} ref={listHeading}>All relationships</h2><span className="home-count">{filtered.length}{isFiltered ? ` / ${rows.length}` : ''}</span></div>{isFiltered && <button className="funding-clear" onClick={reset}><X size={16} />Clear filters</button>}</div>
        <div className="funding-primary-filters">
          <label>Contact method<select value={filters.method} onChange={event => change('method', event.target.value)}><option value="">Any recorded method</option>{methods.map(method => <option key={method}>{method}</option>)}</select></label>
          <label>Next step date<select value={filters.due} onChange={event => change('due', event.target.value as FundingFilters['due'])}><option value="all">Any date</option><option value="overdue">Before today</option><option value="week">Today + next 7 days</option><option value="undated">No date recorded</option></select></label>
        </div>
        <details className="funding-more-filters"><summary><ListFilter size={16} />More filters{advancedFilters > 0 && <span>{advancedFilters} active</span>}<ChevronDown size={15} /></summary>
          <div className="funding-filters">
            <label>Funding route<select value={filters.route} onChange={event => change('route', event.target.value)}><option value="">All routes</option>{routes.map(route => <option key={route}>{route}</option>)}</select></label>
            <label>Project / opportunity<select value={filters.project} onChange={event => change('project', event.target.value)}><option value="">All projects</option>{projects.map(project => <option key={project}>{project}</option>)}</select></label>
            <label>Owner<select value={filters.owner} onChange={event => change('owner', event.target.value)}><option value="">All owners</option>{owners.map(owner => <option key={owner}>{owner}</option>)}</select></label>
            <label>Delivery<select value={filters.delivery} onChange={event => change('delivery', event.target.value)}><option value="">All outcomes</option>{Object.entries(fundingDeliveryLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
          </div>
        </details>
        <div className="funding-list-toolbar"><p role="status" aria-live="polite">{filtered.length} {filtered.length === 1 ? 'relationship' : 'relationships'}{query.trim() ? ` matching “${query.trim()}”` : ''}{filters.stage !== 'all' ? ` · ${fundingStageLabels[filters.stage]}` : ''}</p><label><ArrowDown size={15} aria-hidden="true" />Sort<select value={sort} onChange={event => setSort(event.target.value as FundingSort)}><option value="attention">Needs attention</option><option value="name">Name A–Z</option><option value="contact_newest">Most recent contact</option><option value="contact_oldest">Oldest known contact</option><option value="next_action">Next action date</option></select></label></div>
        {filtered.length > 0 ? <><div className="funding-table-scroll" tabIndex={0} role="region" aria-label="Funding relationships table; scroll horizontally for all columns"><table className="funding-table"><thead><tr><th scope="col">Organization</th><th scope="col">Last contact</th><th scope="col">Method</th><th scope="col">Status</th><th scope="col">Next step</th></tr></thead><tbody>{filtered.slice(0, limit).map(row => {
          const plan = fundingNextStep(row);
          const isOpen = expanded === row.id, due = fundingCalendarDay(plan.date, timezone), overdue = !!due && due < fundingToday(now, timezone);
          const contact = fundingLatestContact(row, timezone);
          return <Fragment key={row.id}>
            <tr className={isOpen ? 'is-open' : ''} id={`funding-row-${row.id}`}>
              <th scope="row"><button className="funding-row-open" onClick={() => setExpanded(isOpen ? null : row.id)} aria-expanded={isOpen} aria-controls={`funding-details-${row.id}`}>
                {isOpen ? <ChevronDown size={18} /> : <ChevronRight size={18} />}<span><strong>{row.name}</strong>{row.people.length > 0 && <small>{row.people.join(' · ')}</small>}<span className="funding-route">{row.route || 'Route not recorded'}</span><span className="funding-open-hint">{isOpen ? 'Hide history' : 'History & details'}</span></span>
              </button></th>
              <td><DateValue value={row.lastContact} timezone={timezone} now={now} elapsed /><span className="funding-contact-kind">{contact.direction}</span>
                {row.lastOutgoing && row.lastOutgoing.value !== row.lastContact?.value && <span className="funding-secondary-contact">Last sent · {fundingDateLabel(row.lastOutgoing, timezone)}</span>}
                {!row.lastContact && row.lastAttempt && <span className="funding-secondary-contact">Attempt only · {fundingDateLabel(row.lastAttempt, timezone)}</span>}
              </td>
              <td><span className="funding-method">{contact.methods.join(' / ') || 'Not recorded'}</span><span className="funding-method-basis">{contact.methodBasis}</span></td>
              <td><Stage value={row.stage} /><span className={`funding-delivery funding-delivery-${row.deliveryStatus}`}>Delivery · {fundingDeliveryLabels[row.deliveryStatus]}</span>{row.caveats.length > 0 && <span className="funding-detail-note">{row.caveats.length} {row.caveats.length === 1 ? 'caveat' : 'caveats'} in details</span>}</td>
              <td>{plan.ownerSaved && <span className="funding-owner-plan-label">Your plan</span>}<p className="funding-next-action">{plan.text || (plan.ownerSaved ? 'No next step set.' : 'Next step not recorded.')}</p><span className={`funding-due ${overdue ? 'is-past' : ''}`}>{plan.date ? `${overdue ? 'Past date · ' : plan.ownerSaved ? 'Follow-up date · ' : 'Recorded date · '}${fundingDateLabel(plan.date, timezone)}` : 'No next date set'}</span><span className="funding-owner">{row.protectedContact && <LockKeyhole size={13} aria-label="Joel-owned contact" />}Owner · {row.owner || 'Not assigned'}</span></td>
            </tr>
            {isOpen && <tr className="funding-expanded-row"><td colSpan={5} id={`funding-details-${row.id}`}><RelationshipDetails row={row} timezone={timezone} now={now} /></td></tr>}
          </Fragment>;
        })}</tbody></table></div>{filtered.length > limit && <button className="funding-show-more" onClick={() => setLimit(value => value + 30)}>Show 30 more · {filtered.length - limit} remaining<ArrowRight size={16} /></button>}</> : <div className="home-empty"><Inbox size={25} /><h3>{rows.length ? 'No matches in this view' : 'No relationships in this snapshot'}</h3><p>{rows.length ? 'Try a different name, route or filter.' : 'There are no imported contact records to display yet.'}</p>{isFiltered && <button className="funding-clear" onClick={reset}>Clear filters</button>}</div>}
        <p className="funding-footnote">Last contact can be a sent message, a reply, an acknowledgement or a completed meeting; its label tells you which. Method filters include recorded attempts. Failed attempts and planned meetings do not become successful contact. Dates use Pacific time and retain their precision. Status describes outreach, not investment commitments.</p>
      </section>
    </>}
    </div>
    {tab !== 'overview' && monitoring.error && <p className="funding-status-note needs-attention" role="alert">{monitoring.error}</p>}
    {tab !== 'overview' && monitoring.loading && !monitoring.data && <p className="funding-status-note" role="status"><LoaderCircle size={17} className="spin" />Reading saved monitoring status…</p>}
    <div id="funding-panel-inbox" className="funding-tab-panel" role="tabpanel" aria-labelledby="funding-tab-inbox" hidden={tab !== 'inbox'}>
      <FundingIncomingReview data={monitoring.data} timezone={timezone} onOpenRelationship={openRelationship} />
      {view?.available ? <FundingMailReview snapshot={snapshot} view={view} timezone={timezone} onOpenRelationship={openRelationship} /> : <p className="funding-muted">The saved tracker needs to be available before synced Daybook excerpts can be matched to relationships.</p>}
    </div>
    <div id="funding-panel-followups" className="funding-tab-panel" role="tabpanel" aria-labelledby="funding-tab-followups" hidden={tab !== 'followups'}>
      <FundingFollowups followups={monitoring.data?.followups ?? []} available={monitoring.data?.available === true && Array.isArray(monitoring.data.followups)} timezone={timezone} onOpenRelationship={openRelationship} />
    </div>
    <div id="funding-panel-monitoring" className="funding-tab-panel" role="tabpanel" aria-labelledby="funding-tab-monitoring" hidden={tab !== 'monitoring'}>
      <FundingMonitoringView data={monitoring.data} timezone={timezone} />
    </div>
  </div>;
}
