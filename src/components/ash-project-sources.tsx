'use client';

import { useEffect, useRef, useState } from 'react';
import { ExternalLink, FolderOpen, Link2, MessageCircle } from 'lucide-react';
import type { CatalogLink, CatalogProjectContext } from '@/lib/ash-catalog-types';
import { request } from '@/lib/daybook-request';
import { catalogChatHref, catalogDate, catalogLinkHref } from './ash-catalog-client';
import './ash-project-sources.css';

interface LinkProps { sourceOrigin: string; entryId: string; links: CatalogLink[]; compact?: boolean }
export function CatalogLinks({ sourceOrigin, entryId, links, compact = false }: LinkProps) {
  const [busy, setBusy] = useState<number | null>(null), [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null), generation = useRef(0);
  useEffect(() => {
    ++generation.current; setBusy(null); setError('');
    return () => { ++generation.current; controller.current?.abort(); controller.current = null; };
  }, [sourceOrigin, entryId]);
  async function open(index: number) {
    if (controller.current) return;
    const link = links[index]; if (!link || !['folder', 'note'].includes(link.kind)) return;
    const abort = new AbortController(); controller.current = abort;
    const current = generation.current; setBusy(index); setError('');
    try {
      const result = await request<{ opened: boolean }>('/api/daybook/catalog/open', { method: 'POST', signal: abort.signal,
        body: JSON.stringify({ sourceOrigin, entryId, linkIndex: index, expectedTarget: link.target }) });
      if (!result || result.opened !== true) throw new Error('Unconfirmed');
    } catch {
      if (!abort.signal.aborted && generation.current === current) setError('That source could not be opened. Check the saved source below or refresh the catalog.');
    } finally {
      if (generation.current === current) { controller.current = null; setBusy(null); }
    }
  }
  return <div className={`ash-source-links${compact ? ' ash-source-links-compact' : ''}`}>
    {links.map((link, index) => {
      const href = catalogLinkHref(link);
      return href ? <a key={`${index}:${link.target}`} href={href} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />{link.label}</a>
        : link.kind === 'folder' || link.kind === 'note' ? <button type="button" key={`${index}:${link.target}`} disabled={busy !== null} onClick={() => void open(index)}><FolderOpen size={13} />{busy === index ? 'Opening…' : link.label}</button>
          : <span className="ash-source-unavailable" key={`${index}:${link.target}`}>{link.label} · saved reference</span>;
    })}
    {error && <p className="ash-source-error" role="alert">{error}</p>}
  </div>;
}

interface Props { context: CatalogProjectContext; sourceOrigin: string; timezone: string; onReviewed?: () => void }
export default function AshProjectSources({ context, sourceOrigin, timezone, onReviewed }: Props) {
  const [showAllChats, setShowAllChats] = useState(false);
  useEffect(() => { setShowAllChats(false); }, [context.catalogId]);
  const chats = showAllChats ? context.chats : context.chats.slice(0, 6);
  return <section className="panel ash-project-sources" aria-label="Connected project sources">
    <div className="ash-project-sources-heading"><Link2 size={19} /><div><h3>Connected project context</h3><p>Saved source material, with links back to the originals.</p></div></div>
    {context.needsReview && <div className="ash-project-source-review"><strong>Needs your review</strong><p>This project is connected and held for review. Its current work status has not been confirmed. Opening it or syncing does not mark it active.</p>{onReviewed && <button type="button" className="inline-link" onClick={onReviewed}>Back to the project catalog</button>}</div>}
    {context.sourceMissing && <p className="ash-source-caution">An original source was unavailable at the last check. The saved project and its context are still here.</p>}
    {context.summary && <details className="ash-project-source-summary"><summary>Read saved project context</summary><p>{context.summary}</p></details>}
    <div className="ash-project-source-meta"><span>Source date: {catalogDate(context.sourceUpdatedAt, timezone)}</span><span>Catalog checked: {catalogDate(context.observedAt, timezone)}</span></div>
    {context.reportedStatus && <p className="ash-project-source-reported">Historical source label: <strong>{context.reportedStatus}</strong>. This is not a confirmation of the project’s current state.</p>}
    <CatalogLinks sourceOrigin={sourceOrigin} entryId={context.catalogId} links={context.links} />
    {context.chats.length > 0 && <div className="ash-project-source-chats"><h4><MessageCircle size={15} />Related original chats <span>{context.chats.length}</span></h4><p>These links come from recorded project or workspace associations. Full chat history is not copied here.</p>
      <ul>{chats.map(chat => { const href = catalogChatHref(chat); return <li key={chat.key}><div>{href ? <a href={href} target="_blank" rel="noopener noreferrer">{chat.title}<ExternalLink size={12} /></a> : <strong>{chat.title}</strong>}<span>{chat.source === 'codex' ? 'Codex' : 'ChatGPT'} · {catalogDate(chat.updatedAt, timezone)}{!chat.available ? ' · original currently unavailable' : ''}</span></div>{chat.summary && <p>{chat.summary}</p>}</li>; })}</ul>
      {context.chats.length > 6 && <button type="button" className="inline-link" onClick={() => setShowAllChats(value => !value)}>{showAllChats ? 'Show fewer chats' : `Show all ${context.chats.length} linked chats`}</button>}
    </div>}
  </section>;
}
