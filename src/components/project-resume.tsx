'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, Check, CheckCheck, Circle, ClipboardCopy, FolderOpen, MessageCircle, Plus } from 'lucide-react';
import { formatProjectBriefing, projectItemSourceLabel, type ProjectContext, type ProjectResumeSummary } from '@/lib/project-context';
import type { OrganizerItem } from '@/lib/types';
import AshProjectChat from './ash-project-chat';
import AshProjectSources from './ash-project-sources';
import './project-resume.css';

function savedDate(value: string, timezone: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return 'Date unavailable';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(date);
}

function dateOnly(value: string) {
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.valueOf())
    ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(date)
    : value;
}

function statusLabel(status: OrganizerItem['status']) {
  return { open: 'Active', waiting: 'Waiting', someday: 'Paused / someday', done: 'Completed', archived: 'Archived' }[status];
}

export function ProjectResumeCards({ projects, onOpen, onAllProjects, onAddProject }: {
  projects: ProjectResumeSummary[];
  onOpen: (projectId: string) => void;
  onAllProjects: () => void;
  onAddProject: () => void;
}) {
  return <section className="panel project-resume-cards" aria-labelledby="resume-projects-heading">
    <div className="section-heading">
      <div><h2 id="resume-projects-heading"><FolderOpen size={19} />Pick up a project</h2><p>Your saved next steps, with the context close by.</p></div>
      <button className="inline-link" onClick={onAllProjects}>All projects</button>
    </div>
    {projects.length ? <div className="project-resume-card-list">{projects.map(({ project, nextAction, openTaskCount }) =>
      <button key={project.id} className="project-resume-card" onClick={() => onOpen(project.id)}>
        <span className="project-resume-card-icon"><FolderOpen size={19} /></span>
        <span className="project-resume-card-content"><strong>{project.title}</strong><span className={nextAction ? '' : 'project-missing-step'}>{nextAction || 'No next step saved yet'}</span><small>{openTaskCount} {openTaskCount === 1 ? 'unfinished task or appointment' : 'unfinished tasks and appointments'}</small></span>
        <ArrowRight size={17} aria-hidden="true" />
      </button>
    )}</div> : <div className="project-resume-empty"><p>Give a project a place to keep its notes and next step.</p><button className="button secondary small" onClick={onAddProject}><Plus size={15} />Add a project</button></div>}
  </section>;
}

type ProjectResumeProps = {
  context: ProjectContext;
  busy: boolean;
  onBack: () => void;
  onEdit: (item: OrganizerItem) => void;
  onAdd: (kind: 'task' | 'note', projectId: string) => void;
  onComplete: (item: OrganizerItem) => void;
  readOnly?: boolean;
  source?: 'local' | 'daybook';
  sourceOrigin?: string;
};

type LinkedItemActions = Pick<ProjectResumeProps, 'context' | 'busy' | 'onEdit' | 'onComplete' | 'readOnly'>;

function ProjectLinkedItem({ item, context, busy, onEdit, onComplete, readOnly }: LinkedItemActions & { item: OrganizerItem }) {
  const source = projectItemSourceLabel(item);
  const imported = source !== 'Saved in Daybook';
  const body = item.body.trim();
  const canComplete = ['task', 'appointment'].includes(item.kind) && item.status !== 'archived';
  return <article className={`project-linked-item ${item.status === 'done' ? 'project-linked-done' : ''}`}>
    <div className="project-linked-heading">
      {canComplete && !readOnly && <button className={`complete-toggle ${item.status === 'done' ? 'checked' : ''}`} disabled={busy} aria-label={`${item.status === 'done' ? 'Reopen' : 'Complete'} ${item.title}`} onClick={() => onComplete(item)}>{item.status === 'done' ? <Check size={15} /> : null}</button>}
      {readOnly ? <strong className="project-linked-title">{item.title}</strong> : <button className="project-linked-title" disabled={busy} onClick={() => onEdit(item)} aria-label={`Edit ${item.title}`}><strong>{item.title}</strong></button>}
      <span className="project-item-kind">{item.kind}</span>
    </div>
    <div className="project-linked-meta">
      {imported && <span className="project-copy-label">{source}</span>}
      {item.status !== 'open' && <span>{statusLabel(item.status)}</span>}
      {item.dueDate && <span className={item.dueDate < context.localDay && !['done', 'archived'].includes(item.status) ? 'overdue' : ''}>Due {dateOnly(item.dueDate)}</span>}
      {item.scheduledAt && <span>Scheduled {savedDate(item.scheduledAt, context.timezone)}</span>}
      {item.deferUntil && item.deferUntil > context.localDay && <span>Returns {dateOnly(item.deferUntil)}</span>}
      {item.company && <span>{item.company}</span>}
    </div>
    {item.nextAction.trim() && <p className="project-linked-next"><strong>Next step:</strong> {item.nextAction}</p>}
    {body && (body.length > 240 ? <details className="project-saved-text"><summary>Read saved {imported ? 'copy' : 'notes'}</summary><div tabIndex={0} aria-label={`Saved text for ${item.title}`}>{body}</div></details> : <p className="project-linked-body">{body}</p>)}
    <p className="project-saved-time">Last saved change {savedDate(item.updatedAt, context.timezone)}</p>
  </article>;
}

function ProjectContextGroup({ title, description, items, empty, ...actions }: LinkedItemActions & {
  title: string; description?: string; items: OrganizerItem[]; empty?: string;
}) {
  if (!items.length && !empty) return null;
  return <section className="panel project-context-group">
    <div className="section-heading"><div><h3>{title}<span className="count-badge">{items.length}</span></h3>{description && <p>{description}</p>}</div></div>
    {items.length ? items.map(item => <ProjectLinkedItem key={item.id} item={item} {...actions} />) : <p className="project-group-empty">{empty}</p>}
  </section>;
}

export default function ProjectResume({ context, busy, onBack, onEdit, onAdd, onComplete, readOnly = false, source = 'local', sourceOrigin }: ProjectResumeProps) {
  const { project, groups, timezone } = context;
  const importedConnectionNote = !!context.catalog && project.body.startsWith('Imported for tracking at your request.');
  const heading = useRef<HTMLHeadingElement>(null);
  const briefingInput = useRef<HTMLTextAreaElement>(null);
  const copyGeneration = useRef(0);
  const [showBriefing, setShowBriefing] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');
  const briefing = useMemo(() => formatProjectBriefing(context), [context]);
  const itemActions = { context, busy, onEdit, onComplete, readOnly };

  useEffect(() => { heading.current?.focus(); }, [project.id]);
  useEffect(() => {
    ++copyGeneration.current;
    setCopyState('idle');
    return () => { ++copyGeneration.current; };
  }, [briefing]);
  useEffect(() => {
    if (showBriefing && copyState === 'manual') {
      briefingInput.current?.focus();
      briefingInput.current?.select();
    }
  }, [showBriefing, copyState]);

  async function copyBriefing() {
    const generation = ++copyGeneration.current;
    setCopyState('copying');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(briefing);
      if (generation === copyGeneration.current) setCopyState('copied');
    } catch {
      if (generation !== copyGeneration.current) return;
      setShowBriefing(true);
      setCopyState('manual');
    }
  }

  return <section className="project-resume" aria-labelledby="project-resume-heading">
    <button className="project-back" onClick={onBack}><ArrowLeft size={17} />All projects</button>
    <div className="panel project-summary">
      <div className="project-summary-heading"><span className="project-folder"><FolderOpen size={25} /></span><div><span className="eyebrow">{source === 'daybook' ? 'YOUR DAYBOOK PROJECT' : 'YOUR PROJECT'}</span><h2 ref={heading} tabIndex={-1} id="project-resume-heading">{project.title}</h2><div className="project-summary-meta"><span className={`project-state project-state-${project.status}`}>{context.catalog?.needsReview ? 'Needs review' : statusLabel(project.status)}</span>{project.dueDate && <span>Due {dateOnly(project.dueDate)}</span>}{project.deferUntil && project.deferUntil > context.localDay && <span>Returns {dateOnly(project.deferUntil)}</span>}</div></div>{!readOnly && <button className="button secondary small" disabled={busy} onClick={() => onEdit(project)}>Edit project</button>}</div>
      <div className={`project-next-step ${context.nextAction ? '' : 'project-next-step-empty'}`}><span className="small-label">YOUR SAVED NEXT STEP</span>{context.nextAction ? <p>{context.nextAction}</p> : <><p>No next step saved yet.</p><span>{readOnly ? 'You can save a next step in Daybook.' : 'Choose one small action to make coming back easier.'}</span>{!readOnly && <button className="inline-link" disabled={busy} onClick={() => onEdit(project)}>Set a next step</button>}</>}</div>
      {!importedConnectionNote && project.body.trim() ? <div className="project-own-notes"><h3>Project notes</h3><p tabIndex={0} aria-label="Saved project notes">{project.body}</p></div> : importedConnectionNote ? <details className="project-saved-text"><summary>Saved project notes and original connection record</summary><div tabIndex={0} aria-label="Saved project notes">{project.body}</div></details> : <p className="project-notes-empty">Keep the context you want to remember in this project's notes.</p>}
      <div className="project-summary-bottom"><p>Last saved change {savedDate(context.lastSavedChangeAt, timezone)}<span>Includes linked records; this is not a measure of time spent working.</span></p>{!readOnly && <div className="project-add-actions"><button className="button secondary small" disabled={busy} onClick={() => onAdd('task', project.id)}><Plus size={15} />Add task</button><button className="button secondary small" disabled={busy} onClick={() => onAdd('note', project.id)}><Plus size={15} />Add note</button></div>}</div>
    </div>

    {context.catalog && context.sourceSnapshot && <AshProjectSources context={context.catalog} sourceOrigin={context.sourceSnapshot.origin} timezone={timezone} onReviewed={onBack} />}
    <AshProjectChat key={`${source}:${sourceOrigin ?? context.sourceSnapshot?.origin ?? ''}:${project.id}`} projectId={project.id} projectTitle={project.title} linkedCount={context.linkedCount} source={source} sourceOrigin={sourceOrigin ?? context.sourceSnapshot?.origin} />

    <details className="panel project-ash-briefing project-ash-tools">
      <summary><BookOpen size={16} />Saved context and copy options</summary>
      <div className="project-ash-intro"><span className="project-ash-icon"><MessageCircle size={21} /></span><div><h3>Project briefing</h3><p>Preview the saved context, or copy it to use in another chat.</p></div></div>
      <div className="project-briefing-actions"><button className="button secondary small" aria-expanded={showBriefing} aria-controls="project-briefing-preview" onClick={() => setShowBriefing(value => !value)}><BookOpen size={16} />{showBriefing ? 'Hide briefing' : 'Preview briefing'}</button><button className="button small" disabled={copyState === 'copying'} onClick={() => void copyBriefing()}>{copyState === 'copied' ? <CheckCheck size={16} /> : <ClipboardCopy size={16} />}{copyState === 'copying' ? 'Copying…' : copyState === 'copied' ? 'Copied' : 'Copy briefing for Ash'}</button></div>
      <div role="status" className="project-copy-status">{copyState === 'copied' ? 'Copied. Paste it into your Ash chat when you are ready.' : copyState === 'manual' ? 'Automatic copying is unavailable. The briefing is selected below so you can copy it yourself.' : ''}</div>
      {showBriefing && <div id="project-briefing-preview" className="project-briefing-preview"><label htmlFor="project-briefing-text">Saved project briefing</label><textarea ref={briefingInput} id="project-briefing-text" readOnly rows={12} value={briefing} /><button className="inline-link" onClick={() => { briefingInput.current?.focus(); briefingInput.current?.select(); }}>Select briefing</button><p>Imported conversations and emails are saved copies. The briefing says when it was prepared and marks shortened excerpts.</p></div>}
    </details>

    <div className="project-context-layout"><div>
      <ProjectContextGroup {...itemActions} title="Tasks and appointments" description="Check each saved date before deciding what to do today." items={groups.ready} empty={readOnly ? 'No tasks or appointments are linked to this project in the saved Daybook data.' : 'No tasks or appointments linked yet. Add a task above to keep it with this project.'} />
      <ProjectContextGroup {...itemActions} title="Waiting on someone" items={groups.waiting} />
      <ProjectContextGroup {...itemActions} title="Set aside for later" description="These have a saved return date." items={groups.deferred} />
      <ProjectContextGroup {...itemActions} title="Paused / someday" items={groups.paused} />
    </div><div>
      <ProjectContextGroup {...itemActions} title="Linked notes" items={groups.notes} empty={readOnly ? 'No notes are linked to this project in the saved Daybook data.' : 'No linked notes yet. Add a note here, or choose this project when editing an existing note.'} />
      <ProjectContextGroup {...itemActions} title="Saved conversations" description={readOnly ? 'Conversation copies linked to this project in Daybook.' : 'Imported copies, not live conversations. Link an imported note to this project from its editor.'} items={groups.conversations} />
      <ProjectContextGroup {...itemActions} title="People and deals" items={groups.people} />
      <ProjectContextGroup {...itemActions} title="Linked projects" description="Projects explicitly linked to this one." items={groups.projects} />
    </div></div>
    {groups.history.length > 0 && <details className="panel project-history"><summary><span><Circle size={15} />Completed and archived records</span><span className="count-badge">{groups.history.length}</span></summary><div>{groups.history.map(item => <ProjectLinkedItem key={item.id} item={item} {...itemActions} />)}</div></details>}
  </section>;
}
