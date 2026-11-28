'use client';

import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowRight, CheckCircle2, ChevronDown, CircleAlert, Clock3, ExternalLink, Inbox, LoaderCircle, ShieldCheck } from 'lucide-react';
import { request, RequestError } from '@/lib/daybook-request';
import { fundingEvidenceHref } from '@/lib/ash-funding-view';

export interface PublicRoutinesStatus { configured: boolean; host?: string; routines?: Array<{id:string;name:string;enabled:boolean;state:string;nextDueAt?:string|null;lastRun?:{startedAt:string;finishedAt?:string|null;status:string;summary?:string}|null}>; alerts?:Array<{key:string;routineId:string;message:string;firstSeenAt?:string}>; delegations?:{queued?:number;running?:number;uncertain?:number} }
export interface FundingFollowupView { relationshipId:string;relationshipName:string;source:'owner'|'recorded';dueDate:string;nextAction:string;reason?:string }
export interface FundingMonitoringStatus { available:boolean;migrated?:boolean;lastCheckAt?:string|null;mailboxIdentityVerified?:boolean;coverageComplete?:boolean;
  latest?:{checkedAt?:string;status?:string;summary?:string;providerRequests?:number;eligible?:number;checked?:number;deferred?:number;inboxBaselineComplete?:boolean;sourceComplete?:boolean;chartChanged?:boolean;coverage?:Array<{complete?:boolean;checkedThrough?:string;messages?:number}>}|null;
  counts?:{occurrences?:number;originalOccurrences?:number;verifiedSends?:number;deliveryIssues?:number;incomingReview?:number;unassignedReview?:number;problems?:number}|null;
  followups?:FundingFollowupView[];incoming?:Array<{reviewId?:string;relationshipId:string|null;relationshipName?:string;receivedAt?:string;observedAt?:string;kind?:'unclassified'|'acknowledgement'|'substantive';summary?:string;evidenceUrl?:string}>;
  issues?:Array<{kind:string;firstObservedAt?:string;resolvedAt?:string|null}>;baseline?:{since?:string;startedAt?:string;completedAt?:string|null;completed?:number;total?:number}|null }

const text = (value: unknown, fallback = '', max = 1000) => typeof value === 'string' ? value.slice(0, max) : fallback;
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const countLabel = (value: unknown) => count(value) ?? 'Not recorded';
function dateLabel(value: string | null | undefined, timezone: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Not recorded';
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  return new Intl.DateTimeFormat('en-US', { timeZone: dateOnly ? 'UTC' : timezone, month: 'short', day: 'numeric', year: 'numeric',
    ...(!dateOnly ? { hour: 'numeric' as const, minute: '2-digit' as const, timeZoneName: 'short' as const } : {}) }).format(new Date(value));
}
const stateLabels: Record<string, string> = {
  scheduled: 'Waiting for next check', running: 'In progress', queued: 'Queued', succeeded: 'Check completed',
  needs_attention: 'Needs attention', waiting_for_pc: 'Waiting for PC', uncertain: 'Needs checking', disabled: 'Local ownership off',
};
function stateLabel(state: string | undefined) { return stateLabels[state ?? ''] ?? 'Status not reported'; }

/** Both status views use existing authenticated GETs. Hidden tabs abort their
 * request and never overlap polling; stale successes stay visibly stale. */
function useReadOnlyStatus<T>(url: string, validate: (value: T) => T) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false; let controller: AbortController | null = null;
    const read = async () => {
      if (disposed || controller || document.visibilityState === 'hidden') return;
      const active = new AbortController(); controller = active;
      try {
        const next = validate(await request<T>(url, { method: 'GET', signal: active.signal }));
        if (disposed || active.signal.aborted) return;
        setData(next); setError('');
      } catch (failure) {
        if (disposed || active.signal.aborted) return;
        setError(failure instanceof RequestError && failure.status === 401
          ? 'Sign in again to read this private status.'
          : 'Status could not be refreshed. Any information below is from the last successful read.');
      } finally { if (!disposed && controller === active) { controller = null; setLoading(false); } }
    };
    const resumed = () => {
      if (document.visibilityState === 'hidden') { controller?.abort(); controller = null; }
      else void read();
    };
    void read(); const timer = setInterval(() => { void read(); }, 30_000);
    document.addEventListener('visibilitychange', resumed);
    window.addEventListener('focus', resumed); window.addEventListener('online', resumed);
    return () => { disposed = true; controller?.abort(); clearInterval(timer);
      document.removeEventListener('visibilitychange', resumed); window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed); };
  }, [url, validate]);
  return { data, loading, error };
}
function validRoutines(value: PublicRoutinesStatus) {
  if (!value || typeof value.configured !== 'boolean' || value.routines !== undefined && !Array.isArray(value.routines) ||
    value.alerts !== undefined && !Array.isArray(value.alerts)) throw new Error('Routine status could not be read.');
  return value;
}
function validMonitoring(value: FundingMonitoringStatus) {
  if (!value || typeof value.available !== 'boolean' || value.followups !== undefined && !Array.isArray(value.followups) ||
    value.incoming !== undefined && !Array.isArray(value.incoming)) throw new Error('Monitoring status could not be read.');
  return value;
}
export function useFundingMonitoring() { return useReadOnlyStatus('/api/daybook/funding/monitoring', validMonitoring); }

export function RoutineStatusDisplay({ data, timezone }: { data: PublicRoutinesStatus | null; timezone: string }) {
  const routines = Array.isArray(data?.routines) ? data.routines : [];
  const alerts = Array.isArray(data?.alerts) ? data.alerts : [];
  const uncertain = count(data?.delegations?.uncertain) ?? 0;
  return <>
    {data && !data.configured && <p className="funding-status-note">Local routines are not configured. Existing automation ownership has not been confirmed here.</p>}
    {data?.configured && !routines.length && <p className="funding-status-note">No routine definitions were reported by the Mac mini.</p>}
    {!!data && <dl className="funding-monitor-facts routine-queue-counts">
      <div><dt>Execution host</dt><dd>Mac mini</dd></div>
      <div><dt>Specialists queued</dt><dd>{countLabel(data.delegations?.queued)}</dd></div>
      <div><dt>Specialists running</dt><dd>{countLabel(data.delegations?.running)}</dd></div>
      <div><dt>Results needing checking</dt><dd>{countLabel(data.delegations?.uncertain)}</dd></div>
    </dl>}
    {uncertain > 0 && <p className="funding-status-note needs-attention"><CircleAlert size={17} />Original receipt needs checking. Further specialist dispatch waits for the uncertain result to be reconciled.</p>}
    <div className="ash-routine-cards">{routines.filter(routine => !!routine && typeof routine.id === 'string').map(routine => <article className="ash-routine-card" key={routine.id}>
      <div className="funding-monitor-heading"><h3>{text(routine.name, 'Routine', 200)}</h3><span className={`funding-health-label ${routine.enabled && ['uncertain', 'needs_attention'].includes(routine.state) ? 'needs-attention' : ''}`}>{routine.enabled ? stateLabel(routine.state) : 'Local ownership off'}</span></div>
      <dl className="funding-monitor-facts"><div><dt>Last started</dt><dd>{dateLabel(routine.lastRun?.startedAt, timezone)}</dd></div>
        <div><dt>Last finished</dt><dd>{dateLabel(routine.lastRun?.finishedAt, timezone)}</dd></div>
        <div><dt>Next local check</dt><dd>{routine.enabled ? dateLabel(routine.nextDueAt, timezone) : 'Off'}</dd></div></dl>
      {routine.lastRun ? <p><strong>{stateLabel(routine.lastRun.status)}</strong>{routine.lastRun.summary && ` · ${text(routine.lastRun.summary)}`}</p> : <p>No local run has been recorded.</p>}
    </article>)}</div>
    {alerts.length > 0 && <section className="funding-monitor-alerts" aria-label="Routine alerts"><h3>Needs your attention</h3><ul>{alerts.filter(alert => alert && typeof alert.message === 'string').map((alert, index) => <li key={`${alert.routineId}-${alert.key}-${index}`}>
      <CircleAlert size={16} /><div><p>{text(alert.message)}</p><small>First observed · {dateLabel(alert.firstSeenAt, timezone)}</small></div>
    </li>)}</ul></section>}
  </>;
}

export default function AshRoutinesPanel({ timezone = 'America/Los_Angeles' }: { timezone?: string }) {
  const { data, loading, error } = useReadOnlyStatus('/api/daybook/routines', validRoutines);
  return <section className="ash-routines-panel" aria-labelledby="ash-routines-heading">
    <header className="funding-monitor-heading"><div><span className="home-eyebrow"><Activity size={16} />Activity</span><h1 id="ash-routines-heading">Routines</h1><p>Saved checks, waiting work and results that need your attention.</p></div><span className="funding-health-label">Mac mini</span></header>
    {loading && !data && <p className="funding-status-note" role="status"><LoaderCircle size={17} className="spin" />Reading saved routine status…</p>}
    {error && <p className="funding-status-note needs-attention" role="alert">{error}</p>}
    <RoutineStatusDisplay data={data} timezone={timezone} />
    <p className="funding-footnote">Status refreshes every 30 seconds while this view is visible. A previous successful run does not establish that local ownership is enabled.</p>
  </section>;
}

export function FundingMonitoringView({ data, timezone }: { data: FundingMonitoringStatus | null; timezone: string }) {
  const latest = data?.latest;
  const coverage = Array.isArray(latest?.coverage) ? latest.coverage : [];
  const baseline = data?.baseline;
  const complete = data?.coverageComplete === true && latest?.sourceComplete !== false && latest?.inboxBaselineComplete !== false;
  const issues = Array.isArray(data?.issues) ? data.issues : [];
  return <section className="funding-monitor-section" aria-labelledby="funding-monitoring-heading">
    <div className="funding-monitor-heading"><div><h2 id="funding-monitoring-heading">Monitoring</h2><p>Saved evidence coverage and connection health.</p></div><span className={`funding-health-label ${!complete ? 'needs-attention' : ''}`}>{complete ? <CheckCircle2 size={15} /> : <CircleAlert size={15} />}{complete ? 'Saved scope complete' : 'Coverage incomplete'}</span></div>
    {data && !data.available && <p className="funding-status-note needs-attention">Monitoring is not connected. No mailbox or delivery conclusion can be drawn from this view.</p>}
    {!data && <p className="funding-muted">No monitoring status has been read yet.</p>}
    {data?.available && <>
      <div className="funding-health-row"><span className={`funding-health-label ${!data.mailboxIdentityVerified ? 'needs-attention' : ''}`}><ShieldCheck size={15} />{data.mailboxIdentityVerified === true ? 'Mailbox identity verified' : 'Identity not verified'}</span>
        <span className={`funding-health-label ${latest?.sourceComplete !== true ? 'needs-attention' : ''}`}>{latest?.sourceComplete === true ? 'PC source captured' : 'PC source incomplete'}</span>
        <span className="funding-health-label">{data.migrated ? 'Original watcher retained in migrated state' : 'Original-state migration not verified'}</span></div>
      <dl className="funding-monitor-facts">
        <div><dt>Last check</dt><dd>{dateLabel(data.lastCheckAt ?? latest?.checkedAt, timezone)}</dd></div>
        <div><dt>Last outcome</dt><dd>{stateLabel(latest?.status)}</dd></div>
        <div><dt>Provider requests used</dt><dd>{countLabel(latest?.providerRequests)}</dd></div>
        <div><dt>Occurrence checks</dt><dd>{countLabel(latest?.checked)} checked · {countLabel(latest?.deferred)} deferred</dd></div>
        <div><dt>Original occurrences</dt><dd>{countLabel(data.counts?.originalOccurrences)}</dd></div>
        <div><dt>Verified send records</dt><dd>{countLabel(data.counts?.verifiedSends)}</dd></div>
        <div><dt>Delivery issues</dt><dd>{countLabel(data.counts?.deliveryIssues)}</dd></div>
        <div><dt>Unresolved verification problems</dt><dd>{countLabel(data.counts?.problems)}</dd></div>
      </dl>
      {latest?.summary && <p className="funding-monitor-summary">{text(latest.summary)}</p>}
      {!complete && <p className="funding-status-note needs-attention">Unfinished or unreported coverage stays unverified. Deferred checks do not establish sending, cancellation or delivery.</p>}
      <section className="funding-baseline"><h3>Incoming-mail baseline</h3><p>{baseline?.completedAt ? 'Saved baseline scan complete' : 'Baseline incomplete'}{baseline?.since ? ` · Since ${dateLabel(baseline.since, timezone)}` : ''}</p>
        <p className="funding-muted">{countLabel(baseline?.completed)} / {countLabel(baseline?.total)} saved search scopes completed. Historical material enters review quietly.</p></section>
      <details className="funding-monitor-coverage"><summary>Checked scope & freshness <span>{coverage.length} saved scopes</span></summary>
        {coverage.length ? <ol>{coverage.map((scope, index) => <li key={index}><strong>Scope {index + 1} · {scope.complete ? 'Complete' : 'Incomplete'}</strong><span>Checked through {dateLabel(scope.checkedThrough, timezone)} · {countLabel(scope.messages)} messages examined</span></li>)}</ol> : <p className="funding-muted">No completed mailbox search scope has been reported.</p>}
        <p className="funding-muted">A completed scope records only what was checked as of that time. No matching bounce found is not proof of delivery or reading.</p>
      </details>
      {issues.length > 0 && <section className="funding-monitor-alerts"><h3>Verification issues</h3><ul>{issues.map((issue, index) => <li key={index}><CircleAlert size={16} /><div><p>{issueLabel(issue.kind)} · {issue.resolvedAt ? 'Resolved' : 'Needs review'}</p><small>First observed {dateLabel(issue.firstObservedAt, timezone)}{issue.resolvedAt ? ` · Resolved ${dateLabel(issue.resolvedAt, timezone)}` : ''}</small></div></li>)}</ul></section>}
    </>}
    <p className="funding-footnote">Verified sends and delivery notices are separate facts. Monitoring never establishes investment interest or schedules outgoing mail.</p>
  </section>;
}
function issueLabel(kind: string) {
  const labels: Record<string, string> = { identity_ambiguous: 'Relationship identity needs review', send_unverified: 'Send evidence needs review',
    permanent_bounce: 'Permanent delivery notice', temporary_delay: 'Temporary delivery delay', source_incomplete: 'Source coverage incomplete',
    mailbox_access: 'Mailbox access needs checking', ambiguous_send: 'More than one possible send', enrollment: 'Occurrence identity needs review' };
  return labels[kind] ?? 'Evidence needs review';
}
export function FundingIncomingReview({ data, timezone, onOpenRelationship }: { data: FundingMonitoringStatus | null; timezone: string; onOpenRelationship: (id: string) => void }) {
  const incoming = Array.isArray(data?.incoming) ? data.incoming : [];
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);
  const [review, setReview] = useState<FundingMessageReview | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const reviewController = useRef<AbortController | null>(null);
  const reviewSequence = useRef(0);
  function closeReview() { ++reviewSequence.current; reviewController.current?.abort(); reviewController.current = null;
    setSelectedReviewId(null); setReview(null); setReviewLoading(false); setReviewError(''); }
  async function openReview(reviewId: string) {
    if (!reviewIdentity(reviewId)) return;
    if (selectedReviewId === reviewId) { closeReview(); return; }
    const sequence = ++reviewSequence.current;
    reviewController.current?.abort(); const controller = new AbortController(); reviewController.current = controller;
    setSelectedReviewId(reviewId); setReview(null); setReviewError(''); setReviewLoading(true);
    try {
      // An owner click reads one captured message. Polling never loads bodies.
      const next = validMessageReview(await request<FundingMessageReview>('/api/daybook/funding/monitoring/review/' + encodeURIComponent(reviewId), { method: 'GET', signal: controller.signal }), reviewId);
      if (controller.signal.aborted || sequence !== reviewSequence.current) return;
      setReview(next);
    } catch (failure) {
      if (controller.signal.aborted || sequence !== reviewSequence.current) return;
      setReviewError(failure instanceof RequestError && failure.status === 401 ? 'Sign in again to review this private saved message.' : 'The selected saved message could not be loaded. Close and reopen it to try again.');
    } finally { if (sequence === reviewSequence.current) { reviewController.current = null; setReviewLoading(false); } }
  }
  useEffect(() => () => { ++reviewSequence.current; reviewController.current?.abort(); }, []);
  useEffect(() => { if (selectedReviewId && !incoming.some(item => item.reviewId === selectedReviewId)) closeReview(); }, [incoming, selectedReviewId]);
  return <section className="funding-monitor-section" aria-labelledby="funding-provider-inbox-heading">
    <div className="funding-monitor-heading"><div><h2 id="funding-provider-inbox-heading">Mailbox evidence to review</h2><p>Saved incoming records, separate from synced note excerpts.</p></div><Inbox size={21} /></div>
    {data?.coverageComplete !== true && <p className="funding-status-note needs-attention">Inbox coverage is incomplete or not yet verified. Missing records do not mean the mailbox is empty.</p>}
    <ul className="funding-review-cards">{incoming.map((item, index) => {
      const href = item.evidenceUrl ? fundingEvidenceHref(item.evidenceUrl) : undefined;
      const selected = !!item.reviewId && selectedReviewId === item.reviewId;
      const detailsId = reviewIdentity(item.reviewId) ? 'funding-message-review-' + item.reviewId : undefined;
      return <li key={item.reviewId ?? index}><div className="funding-mail-heading"><strong>{item.relationshipId ? text(item.relationshipName, 'Matched relationship', 200) : 'Unassigned review'}</strong>{item.relationshipId && <button onClick={() => onOpenRelationship(item.relationshipId!)}>View relationship<ArrowRight size={14} /></button>}</div>
        <span className="funding-health-label">{item.kind === 'acknowledgement' ? 'Acknowledgement' : item.kind === 'substantive' ? 'Reply for review' : 'Intent not classified'}</span>
        <p>{text(item.summary, 'Review the saved evidence before deciding on a response.')}</p>
        <p className="funding-muted">Received {dateLabel(item.receivedAt, timezone)} · Observed {dateLabel(item.observedAt, timezone)}</p>
        <div className="funding-message-actions">{reviewIdentity(item.reviewId) && <button type="button" className="funding-message-open" aria-expanded={selected} aria-controls={detailsId} onClick={() => void openReview(item.reviewId!)}>{selected ? 'Close message' : 'Review saved message'}<ChevronDown size={14} /></button>}
          {href && <a className="funding-source-link" href={href} target="_blank" rel="noreferrer">Open evidence<ExternalLink size={14} /></a>}</div>
        {selected && <div id={detailsId}>
          {reviewLoading && <p className="funding-status-note" role="status"><LoaderCircle size={16} className="spin" />Reading selected saved message…</p>}
          {reviewError && <p className="funding-status-note needs-attention" role="alert">{reviewError}</p>}
          {review && review.reviewId === item.reviewId && <FundingMessageDetails review={review} timezone={timezone} />}
        </div>}
      </li>;
    })}</ul>
    {!incoming.length && <p className="funding-small-empty">{data?.available ? 'No incoming records are currently in this saved review queue.' : 'The provider monitoring review queue is not available yet.'}</p>}
    {(count(data?.counts?.unassignedReview) ?? 0) > 0 && <p className="funding-muted">{countLabel(data?.counts?.unassignedReview)} incoming records need a relationship identity review.</p>}
  </section>;
}
export function FundingFollowups({ followups, timezone, onOpenRelationship, available = true }: { followups: FundingFollowupView[]; timezone: string; onOpenRelationship: (id: string) => void; available?: boolean }) {
  return <section className="funding-monitor-section" aria-labelledby="funding-followups-heading">
    <div className="funding-monitor-heading"><div><h2 id="funding-followups-heading">Follow-ups</h2><p>Due dates from your saved plans and recorded next steps.</p></div><Clock3 size={21} /></div>
    <ul className="funding-review-cards">{followups.map((plan, index) => <li key={`${plan.relationshipId}-${index}`}>
      <div className="funding-mail-heading"><strong>{text(plan.relationshipName, 'Relationship', 200)}</strong><button onClick={() => onOpenRelationship(plan.relationshipId)}>View relationship<ArrowRight size={14} /></button></div>
      <div className="funding-health-row"><span className="funding-health-label">{plan.source === 'owner' ? 'Your plan' : 'Recorded plan'}</span><span className="funding-due">Due {dateLabel(plan.dueDate, timezone)}</span></div>
      <p>{text(plan.nextAction)}</p>{plan.reason === 'newer_reply_review' && <p className="funding-status-note needs-attention">Review newer reply first. The recorded plan may need to change.</p>}
    </li>)}</ul>
    {!followups.length && <p className="funding-small-empty">{available ? 'No due plans were found in the available saved records.' : 'Follow-up review is not available yet. Saved tracker plans remain in Overview.'}</p>}
    <p className="funding-footnote">Review the relationship and newer replies before acting. Dates here do not create drafts or scheduled outgoing mail.</p>
  </section>;
}

export interface FundingMessageReview {
  reviewId: string; relationshipId?: string | null; relationshipName?: string; receivedAt?: string; classification?: string;
  from?: string | string[] | null; subject?: string; bodyText: string;
  coverage?: { capturedAt?: string; bodyComplete?: boolean; attachmentsIncluded?: false; baseline?: boolean }; caveat?: string;
}
const reviewIdentity = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
function validMessageReview(value: FundingMessageReview, reviewId: string) {
  if (!value || value.reviewId !== reviewId || typeof value.bodyText !== 'string' || value.bodyText.length > 32000 ||
    value.coverage?.attachmentsIncluded !== undefined && value.coverage.attachmentsIncluded !== false)
    throw new Error('The selected saved message could not be verified.');
  return value;
}
export function FundingMessageDetails({ review, timezone }: { review: FundingMessageReview; timezone: string }) {
  const bodyComplete = review.coverage?.bodyComplete === true && review.bodyText.length <= 32000;
  const from = Array.isArray(review.from) ? review.from.filter(value => typeof value === 'string').join(', ') : review.from;
  return <section className="funding-message-details" aria-label="Selected saved message">
    <h3>{text(review.subject, 'No subject recorded', 2000) || 'No subject recorded'}</h3>
    <dl className="funding-monitor-facts"><div><dt>From</dt><dd>{text(from, 'Not recorded', 1000) || 'Not recorded'}</dd></div>
      <div><dt>Received</dt><dd>{dateLabel(review.receivedAt, timezone)}</dd></div><div><dt>Captured</dt><dd>{dateLabel(review.coverage?.capturedAt, timezone)}</dd></div>
      <div><dt>Classification</dt><dd>{review.classification === 'acknowledgement' ? 'Acknowledgement' : review.classification === 'substantive' ? 'Reply for review' : 'Intent not classified'}</dd></div></dl>
    {review.coverage?.baseline === true && <p className="funding-muted">Historical baseline record</p>}
    {!bodyComplete && <p className="funding-status-note needs-attention">Saved body is incomplete. Review the original before deciding on a response.</p>}
    <p className="funding-muted">Attachments are not included. {bodyComplete ? 'The saved plain-text body is complete within this capture.' : 'Missing text stays unverified.'}</p>
    <div className="funding-message-body" role="region" aria-label="Saved message body" tabIndex={0}>{text(review.bodyText, '', 32000) || 'No plain-text body is available in the saved capture.'}</div>
    {review.caveat && <p className="funding-muted">{text(review.caveat, '', 2000)}</p>}
  </section>;
}
