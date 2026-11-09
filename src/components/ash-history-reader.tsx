'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { historyBranch, type HistoryConversation } from '@/lib/ash-history-import';
import { request } from '@/lib/daybook-request';

export default function AshHistoryReader({ id, sourceOrigin, onClose }: { id: string; sourceOrigin: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [conversation, setConversation] = useState<HistoryConversation | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [limit, setLimit] = useState(40);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    setConversation(null); setError(''); setBranch(null); setLimit(40);
    void request<HistoryConversation>(`/api/daybook/history?${new URLSearchParams({ sourceOrigin, id })}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setConversation(value); setBranch(value.activeNodeId); } })
      .catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'This saved conversation could not be opened.'); });
    return () => controller.abort();
  }, [id, sourceOrigin]);
  const leaves = useMemo(() => {
    if (!conversation) return [];
    const parents = new Set(conversation.nodes.map(node => node.parentId));
    return conversation.nodes.filter(node => !parents.has(node.id) || node.id === conversation.activeNodeId);
  }, [conversation]);
  const messages = useMemo(() => conversation && branch ? historyBranch(conversation, branch) : [], [conversation, branch]);
  return <dialog ref={dialog} className="home-history-dialog" aria-labelledby="ash-history-title" onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="home-history-header"><div><p className="home-eyebrow">Saved conversation</p><h2 id="ash-history-title">{conversation?.title || 'Opening conversation…'}</h2></div><button type="button" onClick={onClose}>Close</button></div>
    {error && <p role="alert">{error}</p>}
    {!conversation && !error && <p role="status">Reading the copy on this computer…</p>}
    {conversation && <>
      <p>This is the conversation preserved in your export. It does not automatically receive later messages from ChatGPT.{conversation.archived && ' It was archived in the source export.'}</p>
      <a href={`https://chatgpt.com/c/${conversation.id}`} target="_blank" rel="noreferrer">Open original in ChatGPT</a>
      {conversation.warnings.length > 0 && <details className="home-history-notices"><summary>Import details ({conversation.warnings.length})</summary><ul>{conversation.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul></details>}
      <label className="home-history-branch">Conversation branch<select value={branch ?? ''} onChange={event => { setBranch(event.target.value || null); setLimit(40); }}><option value="">Choose a branch</option>{leaves.map((node, i) => <option key={node.id} value={node.id}>{node.id === conversation.activeNodeId ? 'Branch selected in the export' : `Alternative branch ${i + 1}`}</option>)}</select></label>
      {!branch && <p>The export did not identify a selected branch. Choose one above to read it.</p>}
      <div className="home-history-messages">{messages.slice(0, limit).map(node => <article key={node.id}><h3>{node.role === 'user' ? 'You' : 'Assistant'}</h3><div>{node.text}</div>{node.attachmentNames.length > 0 && <p className="home-history-attachments">Referenced files: {node.attachmentNames.join(', ')}. File contents have not been verified or imported.</p>}{node.unsupportedParts > 0 && <p className="home-history-attachments">{node.unsupportedParts} non-text content block(s) are not displayed.</p>}</article>)}</div>
      {messages.length > limit && <button type="button" onClick={() => setLimit(value => value + 40)}>Show more messages ({messages.length - limit} remaining)</button>}
      {branch && !messages.length && <p>This branch contains no supported visible messages.</p>}
    </>}
  </dialog>;
}
