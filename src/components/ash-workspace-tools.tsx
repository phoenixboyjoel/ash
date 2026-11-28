'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowRight, BookOpen, Brain, CheckCheck, ClipboardCheck, FolderOpen, Mic, Settings2 } from 'lucide-react';
import type { DaybookSnapshot } from '@/lib/daybook-source';
import AshMemory from './ash-memory';
import AshOrganizer from './ash-organizer';
import AshSavedRecords from './ash-saved-records';
import AshMeetings from './ash-meetings';
import './ash-workspace-tools.css';

export type AshWorkspaceTab = 'tasks' | 'notes' | 'memory' | 'organize' | 'meetings';
const tabs = [
  { id: 'tasks', label: 'Tasks', icon: CheckCheck },
  { id: 'notes', label: 'Saved notes', icon: BookOpen },
  { id: 'meetings', label: 'Meetings', icon: Mic },
  { id: 'memory', label: 'Memory', icon: Brain },
  { id: 'organize', label: 'Organize with ASHY', icon: ClipboardCheck },
] as const;

interface Props {
  snapshot: DaybookSnapshot | null;
  sourceOrigin: string | null;
  timezone: string;
  now: Date;
  tab: AshWorkspaceTab;
  projectId: string | null;
  onTabChange: (tab: AshWorkspaceTab) => void;
  onClearProject: () => void;
  onOpenProject: (id: string) => void;
  onOrganize: (projectId?: string) => void;
  onRecordsChanged: () => void;
  onConnections: () => void;
  onOpenMeetings: () => void;
}

export default function AshWorkspaceTools({ snapshot, sourceOrigin, timezone, now, tab, projectId, onTabChange, onClearProject, onOpenProject, onOrganize, onRecordsChanged, onConnections, onOpenMeetings }: Props) {
  // Once opened, tools stay mounted while their wrappers hide. A navigation click
  // must not discard a memory edit, organizing request, or records search.
  const [visited, setVisited] = useState<Set<AshWorkspaceTab>>(() => new Set([tab]));
  const tabButtons = useRef<Partial<Record<AshWorkspaceTab, HTMLButtonElement | null>>>({});
  useEffect(() => { setVisited(current => current.has(tab) ? current : new Set([...current, tab])); }, [tab]);
  const project = snapshot?.items.find(item => item.id === projectId && item.kind === 'project');
  const hasVisited = (id: AshWorkspaceTab) => tab === id || visited.has(id);
  function keyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    onTabChange(tabs[next].id);
    tabButtons.current[tabs[next].id]?.focus();
  }
  return <div className="ash-workspace-tools">
    <section className="home-intro workspace-intro">
      <p className="home-eyebrow">Your saved work</p>
      <h1>Workspace</h1>
      <p>Find a task, return to a note, or work through the next step.</p>
    </section>
    <div className="workspace-scope" hidden={tab === 'tasks' || tab === 'notes' || tab === 'meetings'}>
      <span><FolderOpen size={18} aria-hidden="true" />{tab === 'memory' ? 'New memory context: ' : 'Organizing context: '}{projectId ? project?.title || 'Selected project is unavailable' : 'All projects'}</span>
      {projectId && <button onClick={onClearProject}>Show all projects<ArrowRight size={15} /></button>}
    </div>
    <div className="workspace-tabs" role="tablist" aria-label="Workspace tools">
      {tabs.map(({ id, label, icon: Icon }, index) => <button key={id} ref={element => { tabButtons.current[id] = element; }}
        id={`home-workspace-tab-${id}`} type="button" role="tab" aria-selected={tab === id}
        aria-controls={`home-workspace-panel-${id}`} tabIndex={tab === id ? 0 : -1}
        onKeyDown={event => keyDown(event, index)} onClick={() => onTabChange(id)}><Icon size={19} aria-hidden="true" />{label}</button>)}
    </div>
    <section id="home-workspace-panel-meetings" role="tabpanel" aria-labelledby="home-workspace-tab-meetings" tabIndex={0} hidden={tab !== 'meetings'} className="workspace-tool-panel">
      {hasVisited('meetings') && <AshMeetings timezone={timezone} onReveal={onOpenMeetings} />}
    </section>
    {!snapshot || !sourceOrigin ? <section hidden={tab === 'meetings'} className="workspace-unavailable" role="status">
      <h2>Your saved workspace is not ready yet</h2><p>Check the Daybook connection to open your tasks, notes and memory.</p>
      <button onClick={onConnections}><Settings2 size={17} />Open connection details<ArrowRight size={15} /></button>
    </section> : <>
      {(['tasks', 'notes'] as const).map(kind => <section key={kind} id={`home-workspace-panel-${kind}`} role="tabpanel"
        aria-labelledby={`home-workspace-tab-${kind}`} tabIndex={0} hidden={tab !== kind} className="workspace-tool-panel">
        {hasVisited(kind) && <AshSavedRecords kind={kind} items={snapshot.items} timezone={timezone} now={now} projectId={projectId}
          onOpenProject={onOpenProject} onOrganize={onOrganize} />}
      </section>)}
      <section id="home-workspace-panel-memory" role="tabpanel" aria-labelledby="home-workspace-tab-memory" tabIndex={0} hidden={tab !== 'memory'} className="workspace-tool-panel">
        {hasVisited('memory') && <AshMemory sourceOrigin={sourceOrigin} selectedProjectId={projectId} timezone={timezone} initiallyExpanded onOpenProject={onOpenProject} />}
      </section>
      <section id="home-workspace-panel-organize" role="tabpanel" aria-labelledby="home-workspace-tab-organize" tabIndex={0} hidden={tab !== 'organize'} className="workspace-tool-panel">
        {hasVisited('organize') && <AshOrganizer sourceOrigin={sourceOrigin} projectId={projectId} onSaved={onRecordsChanged} />}
      </section>
    </>}
    <div className="workspace-connections-link"><button onClick={onConnections}><Settings2 size={16} />Connection details in the classic workspace<ArrowRight size={15} /></button></div>
  </div>;
}
