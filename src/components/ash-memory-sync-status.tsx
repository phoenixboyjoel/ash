'use client';

import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Monitor, RefreshCw } from 'lucide-react';
import { request, RequestError } from '@/lib/daybook-request';
import './ash-memory-sync-status.css';

interface SyncStatus {
  enabled: boolean;
  state: 'disabled' | 'waiting' | 'syncing' | 'current' | 'stale' | 'error';
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastChangedAt: string | null;
  nextAttemptAt: string | null;
  sequence: number | null;
  reason?: string;
  counts?: { projects: number; entries: number; discussions: number };
}

const states = new Set(['disabled', 'waiting', 'syncing', 'current', 'stale', 'error']);
const timestamps = ['lastAttemptAt', 'lastSuccessAt', 'lastChangedAt', 'nextAttemptAt'] as const;
function validStatus(value: SyncStatus) {
  if (!value || typeof value.enabled !== 'boolean' || !states.has(value.state)
    || timestamps.some(key => value[key] !== null && (typeof value[key] !== 'string' || !Number.isFinite(Date.parse(value[key]))))
    || (value.sequence !== null && (!Number.isSafeInteger(value.sequence) || value.sequence < 0))
    || (value.state === 'current' && (!value.enabled || !value.lastSuccessAt))
    || (value.counts && [value.counts.projects, value.counts.entries, value.counts.discussions]
      .some(count => !Number.isSafeInteger(count) || count < 0))) {
    throw new Error('Mac memory status could not be read.');
  }
  return value;
}

function dateLabel(value: string | null | undefined, timezone: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
  } catch { return new Date(value).toLocaleString(); }
}

/** Observes saved sync receipts. Rendering or refreshing this panel never sends memory. */
export default function AshMemorySyncStatus({ timezone }: { timezone: string }) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);

  useEffect(() => {
    const currentGeneration = ++generation.current;
    let controller: AbortController | null = null;
    let sequence = 0;
    let disposed = false;
    const check = async () => {
      if (disposed || document.visibilityState === 'hidden' || controller) return;
      const currentSequence = ++sequence;
      const currentController = new AbortController(); controller = currentController;
      try {
        const next = validStatus(await request<SyncStatus>('/api/daybook/memory/sync', { signal: currentController.signal }));
        if (disposed || currentController.signal.aborted || generation.current !== currentGeneration || sequence !== currentSequence) return;
        setStatus(next); setError('');
      } catch (failure) {
        if (disposed || currentController.signal.aborted || generation.current !== currentGeneration || sequence !== currentSequence) return;
        setError(failure instanceof RequestError && failure.status === 401
          ? 'Sign in again to check the Mac’s memory.'
          : 'Ash could not check the Mac’s memory status. It will check again automatically.');
      } finally {
        if (!disposed && generation.current === currentGeneration && sequence === currentSequence) controller = null;
      }
    };
    const resumed = () => {
      if (document.visibilityState === 'hidden') {
        ++sequence; controller?.abort(); controller = null;
      } else void check();
    };
    void check();
    const timer = setInterval(() => { void check(); }, 30_000);
    window.addEventListener('focus', resumed); window.addEventListener('online', resumed);
    document.addEventListener('visibilitychange', resumed);
    return () => {
      disposed = true; ++generation.current; ++sequence; controller?.abort(); clearInterval(timer);
      window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed);
      document.removeEventListener('visibilitychange', resumed);
    };
  }, []);

  const enabled = !!status?.enabled;
  const healthy = !error && enabled && status?.state === 'current';
  const attention = !!error || (enabled && (status?.state === 'stale' || status?.state === 'error'));
  const title = error ? 'Status unavailable'
    : !status ? 'Checking…'
    : !enabled || status.state === 'disabled' ? 'Not connected'
    : status.state === 'current' ? 'Copy confirmed'
    : status.state === 'syncing' ? 'Copying memory…'
    : status.state === 'stale' ? 'Copy may be out of date'
    : status.state === 'error' ? 'Waiting to reconnect'
    : 'Waiting for the first copy';
  const detail = error || (!status ? 'Checking the last confirmed memory copy.'
    : !enabled || status.state === 'disabled' ? 'Mac memory sync is not connected yet.'
    : status.state === 'stale' || status.state === 'error'
      ? 'The latest copy has not been confirmed. Ash will try again automatically while this app is running and the Mac is reachable.'
      : 'Your editable Ash memory is the master copy. It is sent to the Mac automatically while this app is running and the Mac is reachable.');
  const confirmedAt = dateLabel(status?.lastSuccessAt, timezone);
  const nextAt = dateLabel(status?.nextAttemptAt, timezone);

  return <section className={`ash-memory-sync ${healthy ? 'is-current' : attention ? 'needs-attention' : ''}`} aria-labelledby="ash-memory-sync-heading">
    <div className="ash-memory-sync-heading">
      <Monitor size={17} aria-hidden="true" /><h3 id="ash-memory-sync-heading">Memory on the Mac</h3>
      <span className="ash-memory-sync-state" role="status">{healthy ? <CheckCircle2 size={14} aria-hidden="true" /> : status?.state === 'syncing' ? <RefreshCw size={14} aria-hidden="true" /> : null}{title}</span>
    </div>
    <p>{detail}</p>
    {confirmedAt && <p className="ash-memory-sync-time">Last confirmed copy: {confirmedAt}</p>}
    {enabled && nextAt && <p className="ash-memory-sync-time">Next routine confirmation: {nextAt}</p>}
    {enabled && <details className="ash-memory-sync-details"><summary>About this connection</summary>
      {status?.counts && <p>{status.counts.projects} {status.counts.projects === 1 ? 'project' : 'projects'} · {status.counts.entries} memory {status.counts.entries === 1 ? 'note' : 'notes'} · {status.counts.discussions} {status.counts.discussions === 1 ? 'discussion' : 'discussions'} in the last confirmed copy.</p>}
      <p>A confirmed copy means the Mac accepted the memory. It does not confirm that every background job has used it. Saved Mac references and background reports return separately in Memories from the Mac, where you can review and correct them.</p>
      <p>If a computer is offline, the Mac keeps its last confirmed copy, marks it stale after 15 minutes, and stops using it after 24 hours. Edits and forgotten memories arrive when the connection returns; work already underway can retain earlier context.</p>
    </details>}
  </section>;
}
