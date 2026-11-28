'use client';

import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, BookOpen, FileText, FolderOpen, KeyRound, Monitor, Presentation, RefreshCw, Smartphone, Sparkles } from 'lucide-react';
import type { DaybookSourceState } from '@/lib/daybook-source';
import type { AshMemorySyncStatus } from '@/lib/ash-memory-sync';
import type { AshMacReturnStatus } from '@/lib/ash-mac-memory-return';
import { request } from '@/lib/daybook-request';
import './ash-services.css';

const workAccount = 'joel@phoenixfeather.games';
const dotUrl = 'https://chatgpt.com/dots';
function date(value: string | null | undefined, timezone: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'No successful sync recorded';
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}
function External({ href, children }: { href: string; children: React.ReactNode }) {
  return <a href={href} target="_blank" rel="noreferrer">{children}<ArrowUpRight size={17} aria-hidden="true" /></a>;
}

export function AshOriginal({ desktopAccess = false, onWorkspaceAssistant, onMemory }: { desktopAccess?: boolean; onWorkspaceAssistant(): void; onMemory(): void }) {
  const [status, setStatus] = useState<{ outbound: AshMemorySyncStatus; inbound: AshMacReturnStatus } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController(); let busy = false;
    const read = async () => {
      if (busy || document.visibilityState === 'hidden') return;
      busy = true;
      try { const saved = await request<typeof status>('/api/daybook/background-status', { signal: controller.signal }); if (!controller.signal.aborted) { setStatus(saved); setError(''); } }
      catch { if (!controller.signal.aborted) setError('The saved Mac sync status could not be checked.'); }
      finally { busy = false; }
    };
    void read(); const timer = setInterval(() => void read(), 60_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, []);
  return <div className="ash-services">
    <section className="home-intro"><p className="home-eyebrow">Your original assistant</p><h1>Ash, with you.</h1><p>Keep the same dot, its memory and your ongoing conversations.</p></section>
    <section className="services-feature"><span className="services-icon"><Sparkles size={32} /></span><div><h2>Open your existing Ash</h2><p>Your original dot, through the official ChatGPT site. Use the ChatGPT account where Ash lives.</p><div className="services-feature-actions">{desktopAccess && <a href="/desktop/original-ash" target="_blank" rel="noreferrer">Open Ash here in ASH<ArrowUpRight size={17} aria-hidden="true" /></a>}<span className={desktopAccess ? 'services-browser-fallback' : undefined}><External href={dotUrl}>{desktopAccess ? 'Open in your browser instead' : 'Open Ash in ChatGPT'}</External></span></div><p className="services-small">{desktopAccess ? 'Opens here in ASH. ChatGPT handles sign-in; check that your existing Ash is shown before continuing. Use Back to workspace to return without closing your conversation.' : 'Opens the official dots page in your browser. The installed ASH desktop app can show it within your workspace window.'} Your dot’s private memory and ASH’s saved workspace memory are not automatically connected.</p></div></section>
    <div className="services-grid">
      <section className="services-card"><h2><Monitor size={22} />Mac mini</h2><p>The Mac worker shares ASH’s saved memory and returns background reports.</p>{error && <p role="status">{error}</p>}{!status && !error ? <p>Reading saved sync status…</p> : status && <dl><dt>Memory sent to Mac · {status.outbound.state}</dt><dd>{date(status.outbound.lastSuccessAt, 'America/Los_Angeles')}</dd><dt>Reports received · {status.inbound.state}</dt><dd>{date(status.inbound.lastSuccessAt, 'America/Los_Angeles')}</dd></dl>}{status?.outbound.reason && <p className="services-small">{status.outbound.reason}</p>}{status?.inbound.reason && <p className="services-small">{status.inbound.reason}</p>}<button onClick={onMemory}><BookOpen size={16} />Review shared memory</button><p className="services-small">These are transfer receipts. They do not prove a particular job used the memory or that every report returned. This worker is separate from the ChatGPT dot.</p></section>
      <section className="services-card services-phone"><h2><Smartphone size={22} />Ash on your phone</h2><p>Use the ChatGPT mobile app to reach your existing Ash and continue with the same dot.</p><ol className="services-steps"><li>Open or update the ChatGPT app on your phone.</li><li>Sign in to the account where your Ash lives.</li><li>Open your dot and check Ash’s name and appearance. You can type a message, or use the call button when available.</li></ol><p className="services-phone-status"><strong>Texting is not showing in your current setup.</strong> The mobile app is the available route to try; phone sign-in and message delivery have not been tested here.</p><details className="services-phone-guide"><summary>If you use an iPhone: add Ash to your Home Screen</summary><p>With the latest ChatGPT app signed in, touch and hold an empty area of your Home Screen. Choose <strong>Edit → Add Widget → ChatGPT → Your dot</strong>, then add the widget.</p><p>Tap it to open Ash. If offered, edit the widget and enable <strong>Show shortcut buttons</strong> for message and call controls.</p></details><details className="services-phone-guide"><summary>If you use an iPhone: make a shortcut to Ash</summary><p>In Apple’s Shortcuts app, create a shortcut and add ChatGPT’s <strong>Open your dot</strong> action. Select Ash, then choose <strong>Messaging</strong>, <strong>Dictation</strong> or <strong>Call</strong>. Save it with a name you’ll remember.</p><p>These features are rolling out. If the action or widget is missing, use Ash’s conversation in the ChatGPT app.</p></details><details className="services-phone-guide"><summary>If Texting becomes available later</summary><p>Open Ash’s profile and select <strong>Texting</strong>, verify your phone number and save the contact card. The current beta supports eligible U.S. Pro accounts through iMessage or Android RCS.</p><p>This would reach your same dot. No Mac mini or Apple-ID relay is needed for that connection.</p></details><External href="https://learn.chatgpt.com/docs/dots/channels">Official phone and shortcut guide</External><p className="services-small">Dots are not supported in a phone’s web browser. This setup has not sent any phone messages or connected a texting relay.</p></section>
      <section className="services-card"><h2><Sparkles size={22} />ASHY · workspace assistant</h2><p>Your existing local conversations and project context are still here.</p><button onClick={onWorkspaceAssistant}>Talk to ASHY<ArrowUpRight size={16} /></button><p className="services-small">ASHY is the separate local assistant built into ASH, with supported subscription workers for delegated work. It does not share your original dot’s identity or private memory.</p></section>
    </div>
    <p className="services-small">A dot can connect to one personal computer at a time. <a href="https://learn.chatgpt.com/docs/dots/computers-and-apps" target="_blank" rel="noreferrer">Computer access details</a>. ASH has not switched that connection.</p>
  </div>;
}

export function AshGoogleServices({ state, timezone, onConnections }: { state: DaybookSourceState | null; timezone: string; onConnections(): void }) {
  const [filter, setFilter] = useState<'all' | 'docs' | 'slides' | 'sheets'>('all');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(30);
  const drive = state?.snapshot?.drive;
  const account = drive?.accounts.find(a => a.accountEmail.toLowerCase() === workAccount && a.enabled);
  const files = useMemo(() => (drive?.files ?? []).filter(f => f.accountEmail.toLowerCase() === workAccount && f.accountId === account?.accountId)
    .filter(f => filter === 'all' || f.mimeType === `application/vnd.google-apps.${filter === 'docs' ? 'document' : filter === 'slides' ? 'presentation' : 'spreadsheet'}`)
    .filter(f => !query.trim() || f.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((a, b) => (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? '') || a.name.localeCompare(b.name)), [drive, account, filter, query]);
  useEffect(() => setLimit(30), [filter, query]);
  const links = [
    { title: 'Google Drive', icon: FolderOpen, url: `https://drive.google.com/drive/u/?authuser=${encodeURIComponent(workAccount)}` },
    { title: 'Docs', icon: FileText, url: `https://docs.google.com/document/u/?authuser=${encodeURIComponent(workAccount)}` },
    { title: 'Presentations', icon: Presentation, url: `https://docs.google.com/presentation/u/?authuser=${encodeURIComponent(workAccount)}` },
    { title: 'Google account', icon: KeyRound, url: `https://myaccount.google.com/?authuser=${encodeURIComponent(workAccount)}` },
  ];
  return <div className="ash-services">
    <section className="home-intro"><p className="home-eyebrow">Phoenix Feather Studios</p><h1>Your studio desk.</h1><p>Files, accounts and the work behind your games.</p></section>
    <section className="services-account"><div><strong>{workAccount}</strong><p>{account?.lastSuccessAt ? `Drive checked ${date(account.lastSuccessAt, timezone)}` : 'Drive file sync needs a work-account connection.'}</p>{account?.error && <p role="status">{account.error}</p>}{account?.stale && <p>Showing the last saved file list; Google updates may be delayed.</p>}</div>{state?.sourceOrigin?.startsWith('https://') ? <External href={`${state.sourceOrigin}/studio-connect`}>Connect work account</External> : <button onClick={onConnections}>Google connections<ArrowUpRight size={16} /></button>}</section>
    <div className="services-shortcuts">{links.map(link => <External key={link.title} href={link.url}><link.icon size={23} /><span>{link.title}</span></External>)}</div>
    <section className="services-card services-files"><div className="services-section-heading"><div><h2>Studio files</h2><p>Drive, Docs, Sheets and presentations from your work account.</p></div><label className="services-search"><span className="home-sr">Search studio files</span><input type="search" placeholder="Find a file…" value={query} onChange={e => setQuery(e.target.value)} /></label></div>
      <div className="services-filter" role="group" aria-label="File type">{(['all', 'docs', 'slides', 'sheets'] as const).map(value => <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{({ all: 'All files', docs: 'Docs', slides: 'Presentations', sheets: 'Sheets' })[value]}</button>)}</div>
      {!account ? <div className="services-empty"><FolderOpen size={28} /><h3>Ready for your work files</h3><p>Your personal Google connection stays separate. Authorize the studio account to populate this list.</p></div> : !files.length ? <div className="services-empty"><p>{query || filter !== 'all' ? 'No saved files match this view.' : account.lastSuccessAt ? 'No files are present in this account’s saved metadata.' : 'This account has not completed its first Drive refresh.'}</p></div> : <ul className="services-file-list">{files.slice(0, limit).map(file => <li key={file.id}>{file.webViewLink ? <External href={file.webViewLink}><FileText size={20} /><span>{file.name}<small>{file.modifiedAt ? date(file.modifiedAt, timezone) : 'Modification date unavailable'}</small></span></External> : <span>{file.name} · Google did not supply an open link</span>}</li>)}</ul>}
      {files.length > limit && <button onClick={() => setLimit(n => n + 30)}>Show more files ({files.length - limit})</button>}
      <p className="services-small">Sync lists file names, dates and links. Documents open in Google for reading and editing. Browser shortcuts may ask you to choose your work account; they do not establish a sync connection.</p>
    </section>
    <section className="services-card"><h2><KeyRound size={22} />Accounts &amp; passwords</h2><p>Open your password manager to find an account, unlock a password or manage a login.</p><div className="services-passwords"><External href="https://vault.bitwarden.com/">Bitwarden vault</External><External href="https://my.1password.com/">1Password</External></div><p className="services-small">Your manager handles sign-in and unlocking. Passwords are not stored in ASH, Markdown memory or the Mac memory replica. Regional or company accounts may need their usual sign-in address.</p></section>
  </div>;
}
