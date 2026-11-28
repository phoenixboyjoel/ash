import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RoutineStatusDisplay, FundingMonitoringView, FundingIncomingReview, FundingFollowups, FundingMessageDetails, type PublicRoutinesStatus, type FundingMonitoringStatus } from '../src/components/ash-routines-panel';

const routines: PublicRoutinesStatus = { configured: true, host: 'Mac mini', routines: [{ id: 'funding', name: 'Funding check', enabled: false, state: 'disabled', nextDueAt: '2026-11-22T20:15:00Z', lastRun: { startedAt: '2026-11-21T20:15:00Z', finishedAt: '2026-11-21T20:16:00Z', status: 'succeeded', summary: 'Read-only check completed.' } }], alerts: [], delegations: { queued: 2, running: 0, uncertain: 1 } };
test('routine display separates disabled ownership from previous success and blocks replay claims', () => {
  const html = renderToStaticMarkup(createElement(RoutineStatusDisplay, { data: routines, timezone: 'America/Los_Angeles' }));
  assert.match(html, /Funding check/); assert.match(html, /Local ownership off/); assert.match(html, /Read-only check completed/);
  assert.match(html, /Original receipt needs checking/); assert.doesNotMatch(html, /<button|Run now|Pause routine/);
  const missing = renderToStaticMarkup(createElement(RoutineStatusDisplay, { data: { configured: false }, timezone: 'America/Los_Angeles' }));
  assert.match(missing, /not configured/); assert.doesNotMatch(missing, /No problems|All healthy/);
});

test('monitoring keeps partial scope and unknown identity visible even when a check succeeded', () => {
  const data: FundingMonitoringStatus = { available: true, migrated: false, latest: { checkedAt: '2026-11-21T20:15:00Z', status: 'succeeded', providerRequests: 12, deferred: 4, sourceComplete: false, inboxBaselineComplete: false, coverage: [{ complete: false, messages: 3 }] } };
  const html = renderToStaticMarkup(createElement(FundingMonitoringView, { data, timezone: 'America/Los_Angeles' }));
  assert.match(html, /Coverage incomplete/); assert.match(html, /Identity not verified/); assert.match(html, /PC source incomplete/); assert.match(html, /4 deferred/);
  assert.doesNotMatch(html, /Delivered|Investment interest|All clear/);
  const absent = renderToStaticMarkup(createElement(FundingMonitoringView, { data: { available: false }, timezone: 'America/Los_Angeles' }));
  assert.match(absent, /Monitoring is not connected/);
});

test('incoming review distinguishes acknowledgements and unassigned records without exposing private fields or unsafe links', () => {
  const data = { available: true, incoming: [{ reviewId: '12345678-1234-4234-8234-123456789abc', relationshipId: null, relationshipName: '', receivedAt: '2026-11-21T20:15:00Z', kind: 'acknowledgement', summary: 'Receipt acknowledged.', evidenceUrl: 'javascript:alert(1)', providerMessageId: 'private-provider-identity', body: 'private raw body' }] } as unknown as FundingMonitoringStatus;
  const html = renderToStaticMarkup(createElement(FundingIncomingReview, { data, timezone: 'America/Los_Angeles', onOpenRelationship: () => {} }));
  assert.match(html, /Acknowledgement/); assert.match(html, /Unassigned review/); assert.match(html, /Receipt acknowledged/); assert.match(html, /Review saved message/); assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /javascript:|private-provider-identity|private raw body|View relationship/);
});

test('follow-up review labels owner and recorded plans and preserves newer-reply review', () => {
  const followups = [{ relationshipId: 'a', relationshipName: 'Example fund', source: 'owner' as const, dueDate: '2026-11-21', nextAction: 'Review the requested material.', reason: 'newer_reply_review' },
    { relationshipId: 'b', relationshipName: 'Another fund', source: 'recorded' as const, dueDate: '2026-11-20', nextAction: 'Check the recorded plan.', reason: 'due_plan' }];
  const html = renderToStaticMarkup(createElement(FundingFollowups, { followups, timezone: 'America/Los_Angeles', onOpenRelationship: () => {} }));
  assert.match(html, /Your plan/); assert.match(html, /Recorded plan/); assert.match(html, /Review newer reply first/); assert.match(html, /View relationship/);
  assert.doesNotMatch(html, /Send follow-up|Create draft|mailto:/);
});


test('selected message review escapes captured text and preserves body and attachment limits', () => {
  const html = renderToStaticMarkup(createElement(FundingMessageDetails, { timezone: 'America/Los_Angeles', review: { reviewId: '12345678-1234-4234-8234-123456789abc', relationshipId: null, relationshipName: '', receivedAt: '2026-11-21T20:15:00Z', classification: 'unclassified', from: 'sender@example.test', subject: '<script>subject</script>', bodyText: '<img src=x onerror=alert(1)>\nPlain saved body.', coverage: { capturedAt: '2026-11-21T20:20:00Z', bodyComplete: false, attachmentsIncluded: false, baseline: true }, caveat: 'Saved evidence only.' } }));
  assert.match(html, /&lt;script&gt;subject&lt;\/script&gt;/); assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<script|<img|dangerouslySetInnerHTML/); assert.match(html, /Saved body is incomplete/); assert.match(html, /Attachments are not included/);
  assert.match(html, /Historical baseline/); assert.match(html, /aria-label="Saved message body"/); assert.match(html, /Saved evidence only/);
});
