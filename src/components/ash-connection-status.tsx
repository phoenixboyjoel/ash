'use client';

import { useEffect, useRef, useState } from 'react';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import type { DaybookConnectionStatus } from '@/lib/daybook-connection';
import { request, RequestError } from '@/lib/daybook-request';
import './ash-connection-status.css';

type Connection = DaybookConnectionStatus['connections'][number];
const kinds = ['reader', 'writer'] as const;
const labels = { reader: 'Reading your saved Daybook records', writer: 'Saving reviewed project and task changes' };
const states = new Set(['pending', 'renewing', 'connected', 'retrying', 'needs_attention', 'disabled']);
function confirmed(connection: Connection | undefined, now: number) {
  return connection?.state === 'connected' && !!connection.expiresAt && Date.parse(connection.expiresAt) > now;
}
function validStatus(value: DaybookConnectionStatus) {
  if (!value || typeof value.enabled !== 'boolean' || typeof value.active !== 'boolean' || !Array.isArray(value.connections)
    || value.connections.some(connection => !connection || !kinds.includes(connection.kind) || !states.has(connection.state))
    || new Set(value.connections.map(connection => connection.kind)).size !== value.connections.length) {
    throw new Error('The automatic connection status could not be read.');
  }
  return value;
}
function dateLabel(value: string | null, timezone: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}
function connectionLabel(connection: Connection | undefined, now: number) {
  if (!connection) return 'Waiting for the first check';
  if (connection.state === 'disabled') return 'Automatic renewal off';
  if (connection.expiresAt && Date.parse(connection.expiresAt) <= now) return 'Expired; reconnect this device';
  if (connection.state === 'pending') return 'Waiting for the first check';
  if (connection.state === 'needs_attention') return 'Needs attention';
  if (connection.state === 'retrying') return 'Trying again automatically';
  if (connection.state === 'renewing') return 'Renewing now';
  if (confirmed(connection, now)) return 'Connected';
  return 'Waiting for confirmation';
}

export default function AshConnectionStatus({ timezone }: { timezone: string }) {
  const [status, setStatus] = useState<DaybookConnectionStatus | null>(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const generation = useRef(0);

  useEffect(() => {
    const currentGeneration = ++generation.current;
    let controller: AbortController | null = null;
    let sequence = 0;
    let disposed = false;
    const check = async () => {
      if (disposed || document.visibilityState === 'hidden' || controller) return;
      setNow(Date.now());
      const currentSequence = ++sequence;
      const currentController = new AbortController(); controller = currentController;
      try {
        const next = validStatus(await request<DaybookConnectionStatus>('/api/daybook/connection', { signal: currentController.signal }));
        if (disposed || currentController.signal.aborted || generation.current !== currentGeneration || sequence !== currentSequence) return;
        setStatus(next); setError(''); setNow(Date.now());
      } catch (failure) {
        if (disposed || currentController.signal.aborted || generation.current !== currentGeneration || sequence !== currentSequence) return;
        setError(failure instanceof RequestError && failure.status === 401
          ? 'Sign in again to check the Daybook connection.'
          : 'Ash could not check the connection status. It will check again automatically.');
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
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') { setNow(Date.now()); void check(); } }, 30_000);
    window.addEventListener('focus', resumed); window.addEventListener('online', resumed);
    document.addEventListener('visibilitychange', resumed);
    return () => {
      disposed = true; ++generation.current; ++sequence; controller?.abort(); clearInterval(timer);
      window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed);
      document.removeEventListener('visibilitychange', resumed);
    };
  }, []);

  const connections = kinds.flatMap(kind => status?.connections.filter(connection => connection.kind === kind) ?? []);
  const requiredConnections = connections.filter(connection => connection.state !== 'disabled');
  const healthy = !error && !!status?.enabled && status.active
    && requiredConnections.some(connection => connection.kind === 'reader')
    && requiredConnections.every(connection => confirmed(connection, now));
  const expired = requiredConnections.some(connection => !!connection.expiresAt && Date.parse(connection.expiresAt) <= now);
  const needsAttention = !!status && (expired || requiredConnections.some(connection => connection.state === 'needs_attention')
    || (status.enabled && !status.active));
  const retrying = requiredConnections.some(connection => connection.state === 'retrying');
  const renewing = requiredConnections.some(connection => connection.state === 'renewing');
  const title = error ? 'Automatic connection renewal could not be checked'
    : !status ? 'Checking automatic connection renewal…'
    : !status.enabled ? 'Automatic connection renewal is off'
    : needsAttention ? 'Automatic connection renewal needs attention'
    : retrying ? 'Automatic connection renewal is trying again'
    : renewing ? 'Automatic connection renewal is in progress'
    : healthy ? 'Connection kept up to date automatically'
    : 'Automatic connection renewal is checking';
  const detail = error || (status && !status.enabled
    ? 'Automatic Daybook connection renewal is not set up on this device.'
    : expired ? 'Reconnect this device to restore its Daybook connection.'
    : status?.enabled && !status.active ? 'Reopen the local ASH app to restart its connection checks.'
    : healthy ? 'Ash checks your Daybook connection each day while the local app is running.'
    : 'Ash renews its Daybook connection while the local app is running.');

  return <section className={`ash-connection-status ${healthy ? 'is-healthy' : needsAttention || error ? 'needs-attention' : ''}`} aria-label="Daybook connection renewal">
    <div className="ash-connection-summary" role="status">
      {healthy ? <ShieldCheck size={16} aria-hidden="true" /> : <RefreshCw size={16} aria-hidden="true" />}
      <div><strong>{title}</strong><p>{detail}</p></div>
    </div>
    {status && <details className="ash-connection-details"><summary>Connection details</summary>
      {connections.map(connection => {
        const renewed = dateLabel(connection.lastRenewedAt, timezone);
        const next = dateLabel(connection.nextAttemptAt, timezone);
        return <div className="ash-connection-kind" key={connection.kind}>
          <strong>{labels[connection.kind]}</strong><p>{connectionLabel(connection, now)}</p>
          {connection.error && <p className="ash-connection-problem">{connection.error}</p>}
          {renewed && <p>Last renewed: {renewed}</p>}
          {next && <p>Next check: {next}</p>}
        </div>;
      })}
      {dateLabel(status.lastHeartbeatAt, timezone) && <p className="ash-connection-last-check">Background checks last active: {dateLabel(status.lastHeartbeatAt, timezone)}</p>}
    </details>}
  </section>;
}
