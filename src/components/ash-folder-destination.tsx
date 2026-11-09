'use client';

import { useId, useState } from 'react';
import { Check, Folder, Home, Minus, Plus } from 'lucide-react';
import type { AshHomeFolder, AshHomeFolderLayout } from '@/lib/ash-home-folder-types';
import { folderBreadcrumbs } from '@/lib/ash-home-folder-view';

interface Props {
  layout: AshHomeFolderLayout;
  destination: string;
  onChange: (id: string) => void;
  disabled: boolean;
  excludeFolderId?: string;
}

/** Mount a fresh picker for each move dialog so every new opening starts at Home's folders. */
export default function AshFolderDestination({ layout, destination, onChange, disabled, excludeFolderId }: Props) {
  const id = useId();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const path = (folderId: string | null) => ['Home', ...folderBreadcrumbs(layout, folderId).map(folder => folder.name)].join(' / ');
  const children = new Map<string | null, AshHomeFolder[]>();
  for (const folder of layout.folders) {
    if (excludeFolderId && folderBreadcrumbs(layout, folder.id).some(ancestor => ancestor.id === excludeFolderId)) continue;
    const siblings = children.get(folder.parentId) ?? [];
    siblings.push(folder);
    children.set(folder.parentId, siblings);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  function toggle(folderId: string) {
    if (disabled) return;
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(folderId)) next.delete(folderId); else next.add(folderId);
      return next;
    });
  }

  function folderRow(folder: AshHomeFolder) {
    const nested = children.get(folder.id) ?? [];
    const open = expanded.has(folder.id);
    const selected = destination === folder.id;
    const nestedId = `${id}-children-${folder.id}`;
    return <li key={folder.id}>
      <div className="home-destination-row">
        {nested.length > 0 ? <button type="button" className="home-destination-toggle" disabled={disabled} aria-label={`${open ? 'Collapse' : 'Expand'} ${folder.name}`} aria-expanded={open} aria-controls={nestedId} onClick={() => toggle(folder.id)}>
          {open ? <Minus size={15} aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
        </button> : <span className="home-destination-spacer" aria-hidden="true" />}
        <button type="button" className="home-destination-choice" disabled={disabled} aria-label={path(folder.id)} aria-pressed={selected} onClick={() => onChange(folder.id)}>
          {selected ? <Check size={18} aria-hidden="true" /> : <Folder size={18} aria-hidden="true" />}<span>{folder.name}</span>
        </button>
      </div>
      {nested.length > 0 && <ul id={nestedId} hidden={!open}>{open && nested.map(folderRow)}</ul>}
    </li>;
  }

  return <fieldset className="home-destination" disabled={disabled} aria-describedby={`${id}-help ${id}-selected`}>
    <legend>Destination</legend>
    <p id={`${id}-help`} className="home-destination-help">Expand a folder with +, then choose where to move.</p>
    <p id={`${id}-selected`} className="home-destination-path" aria-live="polite" aria-atomic="true"><span>Selected:</span> {path(destination || null)}</p>
    <div className="home-destination-scroll">
      <div className="home-destination-row">
        <span className="home-destination-spacer" aria-hidden="true" />
        <button type="button" className="home-destination-choice" autoFocus disabled={disabled} aria-pressed={!destination} onClick={() => onChange('')}>
          {!destination ? <Check size={18} aria-hidden="true" /> : <Home size={18} aria-hidden="true" />}<span>Home</span>
        </button>
      </div>
      <ul>{(children.get(null) ?? []).map(folderRow)}</ul>
    </div>
  </fieldset>;
}
