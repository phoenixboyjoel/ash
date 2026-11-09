'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { CalendarDays, Check, ExternalLink, FolderOpen, LoaderCircle, Mail, Plus, RefreshCw, Smartphone, Unplug } from 'lucide-react';

interface GoogleAccount {
  id: string;
  email: string;
  calendarEnabled: boolean;
  gmailEnabled: boolean;
  lastSyncedAt: string | null;
  error: string | null;
  calendarLastSyncedAt?: string | null;
  gmailLastSyncedAt?: string | null;
  driveEnabled?: boolean;
  driveLastSyncedAt?: string | null;
  driveError?: string | null;
}
interface GoogleState {
  configured: boolean;
  accounts: GoogleAccount[];
  requirements?: string[];
  emailScan?: {accountId:string;continuing:boolean;lastCheckedAt:string|null;lastCycleCompletedAt:string|null}[];
  autoSync?: {enabled:boolean;intervalMinutes:number;lastAttemptAt:string|null;lastSuccessAt:string|null;error:string|null;lastScheduledCheckAt:string|null};
}
interface SyncResult {
  accounts: GoogleAccount[];
  events: unknown[];
  importedNotes: number;
  errors: { accountId: string; message: string }[];
}

async function googleRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    cache: 'no-store', ...options,
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof payload?.error === 'string' ? payload.error : 'The connection could not finish. Please try again.');
  if (!payload) throw new Error('The connection returned an empty response. Please try again.');
  return payload as T;
}

function refreshedLabel(value: string | null) {
  if (!value) return 'Not refreshed yet';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Refresh time unavailable';
  return `Last refreshed ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)}`;
}

export default function GoogleConnections({ onChanged, expectedEmail }: { onChanged?: () => void; expectedEmail?: string }) {
  const [data, setData] = useState<GoogleState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [syncErrors, setSyncErrors] = useState<{ accountId: string; message: string }[]>([]);
  const [disconnectId, setDisconnectId] = useState<string | null>(null);
  const statusGeneration=useRef(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const generation=++statusGeneration.current;
    const result = await googleRequest<GoogleState>('/api/google', { signal });
    if (!signal?.aborted&&generation===statusGeneration.current) setData(result);
    return result;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const outcome = new URLSearchParams(window.location.search).get('google');
    if (outcome === 'error') setError('Google did not finish connecting. Your existing organizer data is safe. You can try connecting again.');
    load(controller.signal)
      .then(result => { if (!controller.signal.aborted && outcome === 'connected' && result.accounts.length) setNotice(result.autoSync?.enabled?'Google account connected. Daybook will refresh it automatically. You can also refresh now.':'Google account connected. Choose Refresh to bring its information into Daybook.'); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not load your Google connections.'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [load]);

  useEffect(()=>{
    if(busy)return;
    const controller=new AbortController();
    const interval=setInterval(()=>{
      if(document.visibilityState==='visible')void load(controller.signal).catch(()=>{});
    },60000);
    return()=>{controller.abort();clearInterval(interval);};
  },[busy,load]);

  async function retryLoad() {
    setLoading(true); setError('');
    try { await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not load your Google connections.'); }
    finally { setLoading(false); }
  }

  async function connect(capability: 'calendar' | 'gmail' | 'drive', accountId?: string) {
    setBusy(`connect:${accountId || 'new'}:${capability}`); setError(''); setNotice('');
    try {
      const { url } = await googleRequest<{ url: string }>('/api/google/start', {
        method: 'POST', body: JSON.stringify({ capability, ...(accountId ? { accountId } : {}), ...(expectedEmail ? { expectedEmail } : {}) }),
      });
      const destination = new URL(url);
      if (destination.origin !== 'https://accounts.google.com' || destination.username || destination.password) {
        throw new Error('The Google sign-in link was not valid. Please try again.');
      }
      window.location.assign(destination.href);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not start the Google connection.');
      setBusy(null);
    }
  }

  async function refresh(accountId?: string) {
    ++statusGeneration.current;
    setBusy(`refresh:${accountId || 'all'}`); setError(''); setNotice(''); setSyncErrors([]);
    try {
      const result = await googleRequest<SyncResult>('/api/google/sync', {
        method: 'POST', body: JSON.stringify(accountId ? { accountId } : {}),
      });
      setData(current => current ? { ...current, accounts: result.accounts } : { configured: true, accounts: result.accounts });
      setSyncErrors(result.errors);
      const noteCount = result.importedNotes;
      setNotice(`${result.errors.length ? 'Refresh finished with some connection errors.' : 'Refresh finished.'} ${result.events.length} calendar ${result.events.length === 1 ? 'event is' : 'events are'} available. ${noteCount} new email ${noteCount === 1 ? 'snippet was' : 'snippets were'} added to your inbox.`);
      onChanged?.();
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not refresh your Google information.'); }
    finally { setBusy(null); }
  }

  async function disconnect(accountId: string) {
    setBusy(`disconnect:${accountId}`); setError(''); setNotice('');
    try {
      await googleRequest<{ disconnected: true }>('/api/google/disconnect', { method: 'POST', body: JSON.stringify({ accountId }) });
      setData(current => current ? { ...current, accounts: current.accounts.filter(account => account.id !== accountId) } : current);
      setSyncErrors(current => current.filter(entry => entry.accountId !== accountId));
      setDisconnectId(null);
      setNotice('Disconnected from Daybook. Your imported inbox notes are still saved.');
      onChanged?.();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not disconnect this Google account.'); }
    finally { setBusy(null); }
  }

  const disabled = loading || !!busy;
  const canConnect = !!data?.configured && !disabled;
  return <section className="panel integration-panel" aria-labelledby="google-connections-heading" aria-busy={loading || !!busy}>
    <div className="section-heading">
      <h2 id="google-connections-heading"><CalendarDays size={19} />Google connections</h2>
      {!!data?.accounts.length && <button type="button" className="button secondary small" disabled={!canConnect} onClick={() => refresh()}>
        {busy === 'refresh:all' ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}Refresh all
      </button>}
    </div>
    <div className="connection-help">
      <p>Choose Calendar, Gmail and Drive separately for each Google account. {expectedEmail && <>This connection must use <strong>{expectedEmail}</strong>.</>}</p>
      <p>Calendar reads your primary calendar from the past 7 days through the next 90 days. Gmail checks unread messages from the past 30 days, saving up to 50 snippets per account each refresh. It checks new mail while continuing through the recent backlog.</p>
      <p>Drive lists names, file types, folders and links for files owned by or shared with the connected account, including Docs and Slides. It does not read document contents or passwords. Lists larger than 5,000 files remain pending until a larger import is supported.</p>
      <p>These connections have read-only access. {data?.autoSync?.enabled?`Daybook checks for updates about every ${data.autoSync.intervalMinutes} minutes, even while closed, and catches up when you open it. You can also refresh at any time.`:'Use Refresh when you want updated information. Automatic refresh is not activated.'}</p>
    </div>
    {data?.autoSync?.enabled&&<div className="auto-sync-status" role="status"><RefreshCw size={16}/><div><strong>Automatic refresh is on</strong><span>{data.autoSync.lastScheduledCheckAt?`Background check: ${new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(new Date(data.autoSync.lastScheduledCheckAt))}`:'The first background check is pending.'}</span></div></div>}
    {data?.autoSync?.error&&<p className="connection-notice" role="status">{data.autoSync.error} Your last saved information stays available.</p>}
    {loading && <p className="loading-line" role="status"><LoaderCircle size={16} className="spin" />Loading your Google connections…</p>}
    {busy?.startsWith('connect:') && <p className="loading-line" role="status"><LoaderCircle size={16} className="spin" />Opening Google sign-in…</p>}
    {!loading && data && !data.configured && <p className="connection-notice" role="status">Google connection setup is being completed. Your organizer still works.</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {notice && <p className="connection-notice" role="status">{notice}</p>}
    {!loading && !data && <button type="button" className="button secondary small" onClick={retryLoad}>Try again</button>}

    {data?.accounts.filter(account => !expectedEmail || account.email.toLowerCase() === expectedEmail.toLowerCase()).map(account => <article className="account-card" key={account.id} aria-label={`Google account ${account.email}`}>
      <div className="account-heading"><strong>{account.email}</strong></div>
      <div className="account-capabilities">
        <span className={`capability-status ${account.calendarEnabled ? 'enabled' : ''}`}><CalendarDays size={15} />Calendar {account.calendarEnabled ? 'connected' : 'not connected'}{account.calendarEnabled && <Check size={14} />}</span>
        <span className={`capability-status ${account.gmailEnabled ? 'enabled' : ''}`}><Mail size={15} />Gmail {account.gmailEnabled ? 'connected' : 'not connected'}{account.gmailEnabled && <Check size={14} />}</span>
        <span className={`capability-status ${account.driveEnabled ? 'enabled' : ''}`}><FolderOpen size={15} />Drive {account.driveEnabled ? 'connected' : 'not connected'}{account.driveEnabled && <Check size={14} />}</span>
      </div>
      <p className="connection-help">{refreshedLabel(account.lastSyncedAt)}</p>
      {account.driveEnabled && <p className="connection-help">Drive metadata: {refreshedLabel(account.driveLastSyncedAt || null)}</p>}
      {account.error && <p className="error-text" role="alert">{account.error}</p>}
      {syncErrors.filter(entry => entry.accountId === account.id && entry.message !== account.error).map((entry, index) => <p className="error-text" role="alert" key={`${entry.accountId}:${index}`}>{entry.message}</p>)}
      <div className="settings-actions">
        {(!account.calendarEnabled || account.error) && <button type="button" className="button secondary small" disabled={!canConnect} onClick={() => connect('calendar', account.id)}><CalendarDays size={15} />{account.calendarEnabled ? 'Reconnect Calendar' : 'Connect Calendar'}</button>}
        {(!account.gmailEnabled || account.error) && <button type="button" className="button secondary small" disabled={!canConnect} onClick={() => connect('gmail', account.id)}><Mail size={15} />{account.gmailEnabled ? 'Reconnect Gmail' : 'Connect Gmail'}</button>}
        {(!account.driveEnabled || account.driveError) && <button type="button" className="button secondary small" disabled={!canConnect} onClick={() => connect('drive', account.id)}><FolderOpen size={15} />{account.driveEnabled ? 'Reconnect Drive' : 'Connect Drive'}</button>}
        <button type="button" className="button secondary small" disabled={!canConnect || (!account.calendarEnabled && !account.gmailEnabled && !account.driveEnabled)} onClick={() => refresh(account.id)}>
          {busy === `refresh:${account.id}` ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}Refresh
        </button>
        <button type="button" className="button secondary small" disabled={disabled} onClick={() => setDisconnectId(account.id)}><Unplug size={15} />Disconnect</button>
      </div>
      {disconnectId === account.id && <div className="disconnect-confirm">
        <p>Disconnect {account.email} from Daybook? This removes its saved connection, calendar snapshots and Drive file list. Existing email snippets in your Daybook inbox stay saved.</p>
        <p>To remove Google’s permission too, visit <a href="https://myaccount.google.com/connections" target="_blank" rel="noopener noreferrer">your Google connections<ExternalLink size={13} aria-hidden="true" /></a>.</p>
        <div className="settings-actions">
          <button type="button" className="button secondary small" disabled={disabled} onClick={() => setDisconnectId(null)}>Keep connected</button>
          <button type="button" className="button small" disabled={disabled} onClick={() => disconnect(account.id)}>{busy === `disconnect:${account.id}` && <LoaderCircle size={15} className="spin" />}Disconnect from Daybook</button>
        </div>
      </div>}
    </article>)}

    {!!data?.emailScan?.length&&<p className="connection-help">{data.emailScan.some(scan=>!scan.lastCheckedAt)?'The first recent-email scan is pending.':data.emailScan.some(scan=>scan.continuing)?'Recent email scan is continuing. The next refresh will check new messages and the next batch of unread mail.':'The most recent email scan has reached the end of its results. New unread messages will be checked on the next refresh.'} Messages outside the 30-day window and messages already read in Gmail are not included.</p>}
    {!loading && data?.configured && !data.accounts.length && <p className="connection-help">No Google accounts connected yet. Start with the account you use for appointments or email.</p>}
    <div className="settings-actions">
      <button type="button" className="button secondary" disabled={!canConnect} onClick={() => connect('calendar')}>
        {busy === 'connect:new:calendar' ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}Add Google Calendar
      </button>
      <button type="button" className="button secondary" disabled={!canConnect} onClick={() => connect('gmail')}>
        {busy === 'connect:new:gmail' ? <LoaderCircle size={16} className="spin" /> : <Mail size={16} />}Add Gmail
      </button>
      <button type="button" className="button secondary" disabled={!canConnect} onClick={() => connect('drive')}>
        {busy === 'connect:new:drive' ? <LoaderCircle size={16} className="spin" /> : <FolderOpen size={16} />}Add Google Drive
      </button>
    </div>
  </section>;
}

export function IPhoneSetup() {
  const headingId = useId();
  return <section className="panel integration-panel" aria-labelledby={headingId}>
    <div className="section-heading"><h2 id={headingId}><Smartphone size={19} />Daybook on your iPhone</h2></div>
    <p className="connection-help">Keep your organizer within reach by adding it to your Home Screen.</p>
    <ol className="install-steps">
      <li>Open your Daybook website in Safari on your iPhone.</li>
      <li>Use Safari’s page menu to open Share, or tap the Share button if it is already visible.</li>
      <li>Choose <strong>Add to Home Screen</strong>. Enable <strong>Open as Web App</strong>, then tap <strong>Add</strong>.</li>
    </ol>
    <p className="connection-help">Open the new Daybook icon and sign in. Saving and refreshing your information needs an internet connection.</p>
    <a className="text-link" href="https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/ios" target="_blank" rel="noopener noreferrer">Apple’s iPhone setup guide<ExternalLink size={14} aria-hidden="true" /></a>
  </section>;
}
