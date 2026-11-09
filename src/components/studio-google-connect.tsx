'use client';

import { useRef, useState, type FormEvent } from 'react';
import { ArrowRight, CheckCircle2, FolderOpen, Link2 } from 'lucide-react';
import './studio-google-connect.css';

export interface StudioGoogleConnectProps { email: string; result: 'connected' | 'error' | null; configured: boolean }

export function StudioGoogleConnect({ email, result, configured }: StudioGoogleConnectProps) {
  const starting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (starting.current || !configured) return;
    starting.current = true; setBusy(true); setError('');
    try {
      const response = await fetch('/api/google/studio/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(response.status === 429 ? 'Please wait a few minutes before trying again.' : 'Google connection could not start. Please try again.');
      const data: unknown = await response.json();
      const value = data && typeof data === 'object' && 'url' in data ? data.url : null;
      if (typeof value !== 'string' || value.length > 12_000) throw new Error('Google connection could not start. Please try again.');
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth'
          || url.username || url.password || url.port || url.hash) throw new Error('Google connection could not start. Please try again.');
      window.location.assign(url.href);
    } catch (caught) {
      setError(caught instanceof Error && caught.message === 'Please wait a few minutes before trying again.'
        ? caught.message : 'Google connection could not start. Please try again.');
      starting.current = false; setBusy(false);
    }
  }

  return <main className="studio-connect-page">
    <div className="studio-connect-brand"><span aria-hidden="true">A</span><strong>ASH</strong></div>
    <section className="studio-connect-card" aria-labelledby="studio-connect-title">
      <div className="studio-connect-symbol" aria-hidden="true">{result === 'connected' ? <CheckCircle2 size={30} /> : <FolderOpen size={30} />}</div>
      <p className="studio-connect-eyebrow">Your studio, connected</p>
      <h1 id="studio-connect-title">{result === 'connected' ? 'Google Drive is connected.' : 'Connect Google Drive'}</h1>
      <p className="studio-connect-intro">{result === 'connected'
        ? 'You can return to ASH. Your file list will update with the next automatic refresh.'
        : 'Bring your studio’s files, documents and presentations into ASH. No separate ASH password needed.'}</p>
      <div className="studio-connect-account"><Link2 size={19} aria-hidden="true" /><div><span>Studio Google account</span><strong>{email}</strong></div></div>
      {result === 'error' && !busy && <p className="studio-connect-notice" role="alert">The connection wasn’t completed. Try again, choose your studio account and allow the requested Drive access.</p>}
      {error && <p className="studio-connect-notice" role="alert">{error}</p>}
      {!configured && <p className="studio-connect-notice" role="status">Google connection is temporarily unavailable. Your saved workspace is unchanged.</p>}
      {result !== 'connected' && <>
        <form onSubmit={connect}><button className="studio-connect-button" type="submit" disabled={busy || !configured}>
          {busy ? 'Opening Google…' : 'Continue with Google'}<ArrowRight size={20} aria-hidden="true" />
        </button></form>
        <p className="studio-connect-help">Choose <strong>{email}</strong> on Google’s sign-in screen. Google may ask you to sign in or approve access.</p>
      </>}
      <div className="studio-connect-scope"><strong>What this connects</strong><p>File names, folders and links from Google Drive. File contents, passwords and your Gmail inbox are not included in this connection.</p></div>
      <p className="studio-connect-footer">{result === 'connected' ? 'You can close this tab.' : 'Your private ASH workspace stays in ASH.'}</p>
    </section>
  </main>;
}
