'use client';

import { useId, useMemo, useState } from 'react';
import { ArrowRight, BookOpen, CalendarDays, CheckCheck, ChevronLeft, ChevronRight, FolderOpen, Search } from 'lucide-react';
import type { OrganizerItem } from '@/lib/types';
import { savedDayLabel, savedInstantLabel, savedNoteText, savedRecordsView, savedRecordSourceLabel, savedRecordState, UNLINKED_PROJECT,
  type SavedRecordFilter, type SavedRecordKind } from '@/lib/ash-saved-records-view';
import './ash-saved-records.css';

export interface AshSavedRecordsProps {
  kind: SavedRecordKind;
  items: OrganizerItem[];
  timezone: string;
  now?: Date;
  projectId?: string | null;
  onOpenProject: (id: string) => void;
  onOrganize: (projectId?: string) => void;
}

const statusLabels = { open: 'Open', waiting: 'Waiting', done: 'Completed', archived: 'Archived', someday: 'Someday' };
const priorityLabels: Record<number, string> = { 1: 'Low priority', 2: 'Normal priority', 3: 'High priority' };

export default function AshSavedRecords(props: AshSavedRecordsProps) {
  // A destination or externally selected project starts its own filter state.
  return <SavedRecordsContent key={`${props.kind}:${props.projectId ?? ''}`} {...props} />;
}

function SavedRecordsContent({ kind, items, timezone, now = new Date(), projectId, onOpenProject, onOrganize }: AshSavedRecordsProps) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<SavedRecordFilter>('active');
  const [project, setProject] = useState(projectId ?? '');
  const [page, setPage] = useState(1);
  const projects = useMemo(() => items.filter(item => item.kind === 'project').sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id)), [items]);
  const projectMap = useMemo(() => new Map(projects.map(item => [item.id, item])), [projects]);
  const unavailableProjects = useMemo(() => [...new Set(items.filter(item => (kind === 'notes' ? item.kind === 'note' : item.kind === 'task' || item.kind === 'appointment') && item.projectId && !projectMap.has(item.projectId)).map(item => item.projectId!))].sort(), [items, kind, projectMap]);
  const view = useMemo(() => savedRecordsView(items, { kind, timezone, now, query, projectId: project, filter, page }), [items, kind, timezone, now, query, project, filter, page]);
  const filters: { value: SavedRecordFilter; label: string }[] = [
    { value: 'active', label: kind === 'tasks' ? 'Open + waiting' : 'Saved' },
    ...(kind === 'tasks' ? [{ value: 'overdue' as const, label: 'Overdue' }] : []),
    { value: 'waiting', label: 'Waiting' }, { value: 'deferred', label: 'Deferred / someday' },
    { value: 'completed', label: 'Completed' }, { value: 'archived', label: 'Archived' }, { value: 'all', label: 'All' },
  ];
  const organizeProject = project && project !== UNLINKED_PROJECT && projectMap.has(project) ? project : undefined;
  const noun = kind === 'tasks' ? 'tasks and appointments' : 'notes';
  const reset = () => { setQuery(''); setProject(''); setFilter('active'); setPage(1); };

  function projectLink(item: OrganizerItem) {
    if (!item.projectId) return <span className="records-project-unlinked">No linked project</span>;
    const linked = projectMap.get(item.projectId);
    return linked ? <button type="button" className="records-project-link" onClick={() => onOpenProject(linked.id)}><FolderOpen size={17} aria-hidden="true" />{linked.title}<ArrowRight size={15} aria-hidden="true" /></button>
      : <span className="records-project-unlinked">Linked project unavailable in this saved view</span>;
  }

  return <section className="ash-saved-records" aria-labelledby={`${id}-heading`}>
    <header className="records-heading">
      <div><p className="records-eyebrow">Your saved Daybook</p><h2 id={`${id}-heading`}>{kind === 'tasks' ? 'Tasks' : 'Notes'}</h2>
        <p>{kind === 'tasks' ? 'The next steps you’ve saved, with room for what can wait.' : 'Your notes and imported excerpts, ready to pick up again.'}</p></div>
      {kind === 'tasks' && <button type="button" className="records-organize" onClick={() => onOrganize(organizeProject)}>Organize<ArrowRight size={17} aria-hidden="true" /></button>}
    </header>
    <div className="records-toolbar">
      <label className="records-search" htmlFor={`${id}-search`}><span>Search {kind}</span><span className="records-search-field"><Search size={21} aria-hidden="true" /><input id={`${id}-search`} type="search" value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} placeholder={kind === 'tasks' ? 'Find a task, next step or phrase…' : 'Find a title or words in the saved text…'} /></span></label>
      <label className="records-project-filter" htmlFor={`${id}-project`}>Project<select id={`${id}-project`} value={project} onChange={event => { setProject(event.target.value); setPage(1); }}><option value="">All projects</option><option value={UNLINKED_PROJECT}>No linked project</option>{projects.map(item => <option key={item.id} value={item.id}>{item.title}{item.status === 'archived' ? ' (archived)' : ''}</option>)}{unavailableProjects.map((value, index) => <option key={value} value={value}>Unavailable linked project {index + 1}</option>)}</select></label>
    </div>
    <div className="records-filters" role="group" aria-label={`Filter ${kind} by status`}>{filters.map(entry => <button type="button" key={entry.value} aria-pressed={filter === entry.value} onClick={() => { setFilter(entry.value); setPage(1); }}>{entry.label}<span>{view.counts[entry.value].toLocaleString()}</span></button>)}</div>
    <div className="records-list-heading"><p role="status" aria-live="polite">{view.total ? `${view.first.toLocaleString()}–${view.last.toLocaleString()} of ${view.total.toLocaleString()} ${noun}` : `No ${noun} in this view`}</p><p>{kind === 'notes' ? 'Most recently saved first' : `Dates shown in ${timezone.replaceAll('_', ' ')}`}</p></div>
    {kind === 'tasks' && <p className="records-help">Overdue uses saved due dates. Deferring keeps the original deadline; open and waiting tasks stay visible here.</p>}
    <div className="records-list">{view.items.map(item => {
      const state = savedRecordState(item, view.today);
      const due = savedDayLabel(item.dueDate);
      const deferred = savedDayLabel(item.deferUntil);
      const scheduled = savedInstantLabel(item.scheduledAt, timezone);
      const updated = savedInstantLabel(item.updatedAt, timezone);
      const note = savedNoteText(item);
      return <article className={`records-card${state.overdue && kind === 'tasks' ? ' records-card-overdue' : ''}`} key={item.id}>
        <div className="records-card-heading"><span className="records-kind-icon" aria-hidden="true">{kind === 'notes' ? <BookOpen size={22} /> : item.kind === 'appointment' ? <CalendarDays size={22} /> : <CheckCheck size={22} />}</span><div><p className="records-kind">{kind === 'notes' ? savedRecordSourceLabel(item) : item.kind === 'appointment' ? 'Appointment' : 'Task'}</p><h3>{item.title}</h3></div></div>
        <div className="records-badges"><span className={`records-status records-status-${item.status}`}>{statusLabels[item.status]}</span>{kind === 'tasks' && <span className={`records-priority records-priority-${item.priority}`}>{priorityLabels[item.priority] ?? 'Priority unavailable'}</span>}{kind === 'tasks' && state.overdue && <span className="records-overdue">Overdue</span>}{state.futureDeferral && <span className="records-deferred">Deferred</span>}</div>
        {kind === 'tasks' && <>
          {item.nextAction.trim() && <p className="records-next-action"><span>Next action</span>{item.nextAction}</p>}
          {(item.dueDate || item.scheduledAt || item.deferUntil) && <dl className="records-dates">{item.dueDate && <div><dt>Due</dt><dd>{due ?? 'Saved date unavailable'}</dd></div>}{item.scheduledAt && <div><dt>Scheduled</dt><dd>{scheduled ?? 'Saved time unavailable'}</dd></div>}{item.deferUntil && <div><dt>{state.futureDeferral ? 'Deferred until' : 'Saved deferral date'}</dt><dd>{deferred ?? 'Saved date unavailable'}</dd></div>}</dl>}
          {note.body.trim() && <details className="records-text"><summary>Saved details</summary><div className="records-saved-text">{note.body}</div>{note.original !== null && <details><summary>Original capture</summary><div className="records-saved-text">{note.original}</div></details>}</details>}
        </>}
        {kind === 'notes' && <>
          {updated && <p className="records-updated">Saved {updated}</p>}
          <details className="records-text"><summary>{item.source === 'gmail' ? 'Read saved excerpt' : 'Read saved note'}</summary>{item.source === 'gmail' && <p className="records-excerpt-note">An imported Gmail excerpt. This saved text may not contain the full email or later replies.</p>}<div className="records-saved-text">{note.body.trim() ? note.body : 'This note has no saved text.'}</div>{note.original !== null && <details><summary>Original saved text</summary><div className="records-saved-text">{note.original}</div></details>}</details>
        </>}
        <footer className="records-card-footer">{projectLink(item)}{kind === 'tasks' && <button type="button" className="records-review-link" onClick={() => onOrganize(item.projectId && projectMap.has(item.projectId) ? item.projectId : undefined)}>Plan changes<ArrowRight size={15} aria-hidden="true" /></button>}</footer>
      </article>;
    })}</div>
    {!view.total && <div className="records-empty"><BookOpen size={29} aria-hidden="true" /><h3>{view.savedTotal ? 'Nothing matches this view' : `No saved ${noun} yet`}</h3><p>{view.savedTotal ? 'Try another status, project or search phrase.' : `Saved ${noun} will appear here when they’re available from Daybook.`}</p>{!!view.savedTotal && <button type="button" onClick={reset}>Reset filters</button>}</div>}
    {view.pageCount > 1 && <nav className="records-pagination" aria-label={`${kind === 'tasks' ? 'Tasks' : 'Notes'} pages`}><button type="button" disabled={view.page === 1} onClick={() => setPage(view.page - 1)}><ChevronLeft size={18} aria-hidden="true" />Previous</button><span>Page {view.page} of {view.pageCount}</span><button type="button" disabled={view.page === view.pageCount} onClick={() => setPage(view.page + 1)}>Next<ChevronRight size={18} aria-hidden="true" /></button></nav>}
    <p className="records-footnote">{kind === 'tasks' ? 'Organize opens ASH’s project and task review flow. Changes are reviewed before they’re applied to Daybook.' : 'Notes are read-only here. Open a linked project to continue with its saved context.'}</p>
  </section>;
}
