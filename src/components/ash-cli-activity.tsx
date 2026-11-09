'use client';
import { useEffect, useRef, useState } from 'react';
import { Activity, CheckCircle2, CircleAlert, Terminal } from 'lucide-react';
import { request } from '@/lib/daybook-request';
import { notifyAshWorkspaceChanged } from '@/lib/ash-workspace-refresh';
import { cliDisplayStatus, type CliActivityView } from '@/lib/ash-cli-activity-types';
import styles from './ash-cli-activity.module.css';

export function useCliActivity(origin: string | null, enabled: boolean) {
  const [data, setData] = useState<CliActivityView | null>(null), [error, setError] = useState(''), [paused, setPaused] = useState(false);
  const seen = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    setData(null); setError(''); seen.current = null;
    if (!origin || !enabled) return;
    let disposed = false, busy = false;
    const controller = new AbortController();
    async function poll() {
      setPaused(document.visibilityState === 'hidden');
      if (busy || disposed || document.visibilityState === 'hidden') return;
      busy = true;
      try {
        const next = await request<CliActivityView>(`/api/daybook/home/activity?${new URLSearchParams({ sourceOrigin: origin! })}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) });
        if (disposed) return;
        if (next.sourceOrigin !== origin || !Array.isArray(next.runs) || next.runs.some(run => !Array.isArray(run.events) || !['running', 'succeeded', 'failed', 'uncertain'].includes(run.status))) throw new Error();
        const changed = seen.current !== null && next.runs.some(run => run.changed && run.status === 'succeeded' && seen.current!.get(run.id) !== run.updatedAt);
        seen.current = new Map(next.runs.map(run => [run.id, run.updatedAt]));
        setData(next); setError('');
        if (changed) notifyAshWorkspaceChanged(origin!);
      } catch { if (!disposed) setError('Live updates are unavailable. Showing the last successful read.'); }
      finally { busy = false; }
    }
    void poll(); const timer = setInterval(() => void poll(), 1000);
    document.addEventListener('visibilitychange', poll);
    return () => { disposed = true; controller.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', poll); };
  }, [origin, enabled]);
  return { data, error, paused };
}
const labels = { running: 'In progress', succeeded: 'Succeeded', failed: 'Rejected', uncertain: 'Needs checking' };
export default function AshCliActivity({ feed }: { feed: ReturnType<typeof useCliActivity> }) {
  const { data, error, paused } = feed;
  return <section className={styles.panel} aria-label="Local CLI activity">
    <header className={styles.header}><div><span className={styles.eyebrow}><Terminal size={17} />LOCAL CONTROL</span><h1>Activity</h1><p>Follow commands as they read and organize your ASH workspace.</p></div><span className={styles.live} data-error={!!error}><i />{error ? 'Updates interrupted' : paused ? 'Paused while hidden' : data ? 'Live · checks every second' : 'Connecting…'}</span></header>
    <div className={styles.guide}><Terminal size={22} /><div><strong>Your local ASH CLI</strong><p>Run <code>ash-cli.exe help</code> from the ASH installation folder. Commands work while ASH is closed; their history will be here when you return.</p><details><summary>PowerShell quick start</summary><pre>{`$ash = "$env:LOCALAPPDATA\\Programs\\ash-desktop\\ash-cli.exe"\n& $ash status\n& $ash projects\n& $ash favorite PROJECT_ID on\n& $ash activity`}</pre><p>Use the project ID returned by <code>projects</code>. This CLI supports local library and folder organization. It does not send messages or run arbitrary commands.</p></details></div></div>
    {error && <p role="alert" className={styles.warning}>{error}</p>}
    <div className={styles.caption}><h2>Recent commands</h2><span>{data ? `Last checked ${new Date(data.checkedAt).toLocaleTimeString()}` : 'Loading command history…'}</span></div>
    <p className={styles.sr} role="status">{data?.runs[0] ? `${data.runs[0].command}: ${labels[cliDisplayStatus(data.runs[0])]}` : ''}</p>
    {data && !data.runs.length && <div className={styles.empty}><Activity size={30} /><h3>Your next command starts here</h3><p>Run <code>ash-cli.exe status</code> to see a read appear in this timeline.</p></div>}
    <div className={styles.runs}>{data?.runs.map(run => { const status = cliDisplayStatus(run); return <details key={run.id} className={styles.run} data-status={status}>
      <summary><span className={styles.icon}>{status === 'succeeded' ? <CheckCircle2 size={21} /> : status === 'running' ? <Activity size={21} /> : <CircleAlert size={21} />}</span><span className={styles.title}><strong>{run.command}</strong><span>{run.events.at(-1)?.message}</span></span><span className={styles.status}>{labels[status]}</span><time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleTimeString()}</time></summary>
      <div className={styles.detail}><p>Request <code>{run.id}</code></p>{status === 'uncertain' && <p className={styles.warning}>The outcome is not confirmed. Check the saved organization, then use <code>ash-cli.exe retry {run.id}</code> to resolve a prepared mutation. ASH will check the original receipt.</p>}<ol>{run.events.map((event, index) => <li key={index}><time>{new Date(event.at).toLocaleTimeString()}</time><span>{event.message}</span></li>)}</ol></div>
    </details>; })}</div>
    <p className={styles.foot}>Last 100 CLI commands in this workspace. Saved locally across restarts. Project reads use the latest saved source copy; <code>status</code> reports its freshness.</p>
  </section>;
}
