'use client';

import { useEffect, useState } from 'react';
import { FolderSync } from 'lucide-react';
import { request } from '@/lib/daybook-request';
import type { AshMemoryVaultSyncStatus } from '@/lib/ash-memory-vault-sync';
import './ash-memory-sync-status.css';

const states = new Set(['disabled', 'waiting', 'syncing', 'current', 'needs_review', 'error']);
function valid(value: AshMemoryVaultSyncStatus) {
  if (!value || typeof value.enabled !== 'boolean' || !states.has(value.state) ||
    !Number.isSafeInteger(value.conflictCount) || value.conflictCount < 0 ||
    !Number.isSafeInteger(value.pendingCount) || value.pendingCount < 0 ||
    [value.lastAttemptAt, value.lastSuccessAt, value.lastHeartbeatAt].some(stamp => stamp !== null && !Number.isFinite(Date.parse(stamp)))) {
    throw new Error('Unsupported memory sync status.');
  }
  return value;
}

/** Read-only polling; it cannot save a note or start a worker. */
export default function AshMemoryVaultStatus({ timezone }: { timezone: string }) {
  const [status, setStatus] = useState<AshMemoryVaultSyncStatus | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let stopped = false, active: AbortController | null = null;
    const check = async () => {
      if (stopped || active || document.visibilityState === 'hidden') return;
      const controller = new AbortController(); active = controller;
      try {
        const next = valid(await request<AshMemoryVaultSyncStatus>('/api/daybook/memory/vault', { signal: controller.signal }));
        if (!stopped && !controller.signal.aborted) { setStatus(next); setError(false); }
      } catch { if (!stopped && !controller.signal.aborted) setError(true); }
      finally { if (active === controller) active = null; }
    };
    const resumed = () => {
      if (document.visibilityState === 'hidden') { active?.abort(); active = null; }
      else void check();
    };
    void check(); const timer = setInterval(() => { void check(); }, 30_000);
    window.addEventListener('focus', resumed); window.addEventListener('online', resumed);
    document.addEventListener('visibilitychange', resumed);
    return () => {
      stopped = true; active?.abort(); clearInterval(timer);
      window.removeEventListener('focus', resumed); window.removeEventListener('online', resumed);
      document.removeEventListener('visibilitychange', resumed);
    };
  }, []);
  const attention = error || status?.state === 'needs_review' || status?.state === 'error';
  const current = !error && status?.state === 'current';
  const label = error ? 'Status unavailable' : !status ? 'Checking…' : !status.enabled ? 'Not enabled'
    : status.state === 'current' ? 'Up to date' : status.state === 'needs_review' ? 'Needs review'
    : status.state === 'error' ? 'Sync unavailable' : status.pendingCount ? 'Waiting for edits to settle' : 'Checking for changes';
  let confirmed: string | null = null;
  if (status?.lastSuccessAt) {
    try { confirmed = new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(status.lastSuccessAt)); }
    catch { confirmed = new Date(status.lastSuccessAt).toLocaleString(); }
  }
  return <section className={`ash-memory-sync ${current ? 'is-current' : attention ? 'needs-attention' : ''}`} aria-labelledby="ash-memory-vault-heading">
    <div className="ash-memory-sync-heading"><FolderSync size={17} aria-hidden="true" /><h3 id="ash-memory-vault-heading">Markdown memory on this computer</h3>
      <span className="ash-memory-sync-state" role="status">{label}</span></div>
    <p>{attention
      ? status?.conflictCount ? `${status.conflictCount} file ${status.conflictCount === 1 ? 'needs' : 'need'} review. Ash has not overwritten the conflicting files. Resolve the issue before it can finish updating the vault.`
        : 'Ash could not confirm the latest file update. It will check again automatically while this app is running.'
      : status?.enabled ? 'Saved memories update your Markdown files automatically. Edits beneath the metadata in 30-Knowledge return to Ash after they settle. Inbox files remain drafts.'
        : 'Your Markdown copies can be synced once automatic local memory is enabled.'}</p>
    {confirmed && <p className="ash-memory-sync-time">Last complete sync: {confirmed}</p>}
    {status?.enabled && <details className="ash-memory-sync-details"><summary>How automatic memory works</summary>
      <p>Ash checks every 30 seconds while it runs, including when its window is closed to the tray. Quitting Ash or sleeping this computer pauses these checks. File edits need two stable observations before they are saved.</p>
      <p>Edit only the text of saved memories in 30-Knowledge. Projects and discussions are reference copies. Use Forget in Ash to exclude a memory; deleting a file alone does not forget it.</p>
      <p>If both Ash and a file change, the sync stops for review rather than choosing one. Ask for help resolving the conflicting file; your draft and the saved memory remain available.</p>
      {!!status.conflicts?.length && <ul>{status.conflicts.map(conflict => <li key={conflict.file} style={{ overflowWrap: 'anywhere' }}>
        <code>{conflict.file}</code>: {conflict.reason === 'file_missing' ? 'exported file is missing'
          : conflict.reason === 'memory_missing' ? 'memory was forgotten or is no longer available'
          : conflict.reason === 'memory_conflict' ? 'the saved memory changed too'
          : conflict.reason === 'file_readonly' ? 'this is a reference file, not an editable memory'
          : conflict.reason === 'file_provenance' ? 'the metadata was changed'
          : conflict.reason === 'file_invalid' ? 'the note format or length needs checking'
          : 'the file changed during the save; Ash will check it again'}</li>)}</ul>}
    </details>}
  </section>;
}
