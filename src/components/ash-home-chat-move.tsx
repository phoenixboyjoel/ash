'use client';

import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, X } from 'lucide-react';
import type { AshHomeConversation } from '@/lib/ash-home-types';
import type { AshHomeFolderCommand, AshHomeFolderLayout } from '@/lib/ash-home-folder-types';
import { folderBreadcrumbs } from '@/lib/ash-home-folder-view';
import AshFolderDestination from './ash-folder-destination';

export default function AshHomeChatMove({ chat, layout, busy, disabled, recovering, onClose, onCommand }: {
  chat: AshHomeConversation | null; layout: AshHomeFolderLayout; busy: boolean; disabled: boolean; recovering: boolean;
  onClose: () => void; onCommand: (command: AshHomeFolderCommand) => Promise<string | null>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [destination, setDestination] = useState('');
  const [error, setError] = useState('');
  const path = (id: string | null) => ['Home', ...folderBreadcrumbs(layout, id).map(folder => folder.name)].join(' / ');
  const current = layout.conversations.find(value => value.chatKey === chat?.key)?.parentId ?? null;
  useEffect(() => {
    if (chat && dialog.current && !dialog.current.open) { setDestination(current ?? ''); setError(''); dialog.current.showModal(); }
    if (!chat && dialog.current?.open) dialog.current.close();
  }, [chat, current]);
  useEffect(() => { if (recovering && chat) onClose(); }, [recovering, chat, onClose]);
  async function submit() {
    if (!chat || busy || disabled) return;
    const problem = await onCommand({ type: 'move', entry: { kind: 'chat', id: chat.key }, parentId: destination || null, before: null });
    if (problem) setError(problem); else onClose();
  }
  return <dialog ref={dialog} className="home-folder-dialog" onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>{chat && <form onSubmit={event => { event.preventDefault(); void submit(); }}><div className="home-folder-dialog-heading"><h2>Keep this conversation in a folder</h2><button type="button" aria-label="Close conversation mover" disabled={busy} onClick={onClose}><X size={21} /></button></div><p><strong>{chat.title}</strong><br />Currently: {current ? path(current) : 'Home conversations'}. Your stars and original conversation stay available.</p><AshFolderDestination key={chat.key} layout={layout} destination={destination} onChange={setDestination} disabled={busy || disabled} />{error && <p role="alert" className="home-folder-dialog-error">{error}</p>}<div className="home-folder-dialog-actions"><button type="button" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="home-primary-action" disabled={disabled || busy}>{busy && <LoaderCircle className="spin" size={17} />}{busy ? 'Saving…' : 'Move here'}</button></div></form>}</dialog>;
}
