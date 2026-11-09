'use client';

import { useEffect, useRef, useState } from 'react';
import { Archive, ArrowLeft, ArrowRight, CalendarDays, Check, Clock3, FileText, LoaderCircle, Search, Undo2 } from 'lucide-react';
import type { ItemKind, OrganizerItem } from '@/lib/types';
import { isPendingReview, reviewSource } from '@/lib/review-view';
import { priorityLabels, type EmailPriority, type EmailTriageState } from '@/lib/email-priority';
import { EmailPriorityDetails, EmailSenderPreferences } from './email-priority';

type Section = 'review' | 'saved' | 'later' | 'archived';
type Action = 'keep' | 'archive' | 'undo' | 'defer' | 'resurface';
type Props = {
  items: OrganizerItem[];
  timezone: string;
  emailTriage?: EmailTriageState | null;
  emailError?: string;
  onChanged: () => void | Promise<void>;
  onOrganize: (item: OrganizerItem, kind: ItemKind, followUp?: boolean) => void;
  onEdit?: (item: OrganizerItem) => void;
};
const destinations: { kind: ItemKind; label: string; followUp?: boolean }[] = [
  { kind: 'task', label: 'Task' }, { kind: 'task', label: 'Follow-up', followUp: true },
  { kind: 'person', label: 'Person' }, { kind: 'project', label: 'Project' },
  { kind: 'deal', label: 'Deal' }, { kind: 'appointment', label: 'Appointment' },
];

function localDay(timezone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function dayLabel(day: string) { return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`)); }

export default function ReviewQueue({ items, timezone, onChanged, onOrganize, onEdit, emailTriage, emailError }: Props) {
  const [emailFilter,setEmailFilter]=useState<'all'|EmailPriority|'notes'>('all');
  const [section, setSection] = useState<Section>('review');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [undo, setUndo] = useState<OrganizerItem | null>(null);
  const [showDefer, setShowDefer] = useState(false);
  const [deferDate, setDeferDate] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const today = localDay(timezone);
  const tomorrow = new Date(`${today}T12:00:00Z`); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const minimumDefer = tomorrow.toISOString().slice(0, 10);
  const notes = items.filter(item => item.kind === 'note');
  const sections: { key: Section; label: string; items: OrganizerItem[] }[] = [
    { key: 'review', label: 'Needs review', items: notes.filter(item => isPendingReview(item, today)).sort((a,b)=>{const rank=(item:OrganizerItem)=>item.source==='gmail'?({important:0,review:1,routine:2}[emailTriage?.assessments[item.id]?.priority||'review']):1;return rank(a)-rank(b)||(emailTriage?.assessments[b.id]?.receivedAt||b.createdAt).localeCompare(emailTriage?.assessments[a.id]?.receivedAt||a.createdAt);}) },
    { key: 'saved', label: 'Saved notes', items: notes.filter(item => item.status !== 'archived' && (item.reviewedAt || item.status === 'done')) },
    { key: 'later', label: 'Later', items: notes.filter(item => !item.reviewedAt && item.status !== 'archived' && item.status !== 'done' && item.deferUntil && item.deferUntil > today).sort((a, b) => a.deferUntil!.localeCompare(b.deferUntil!)) },
    { key: 'archived', label: 'Archived', items: notes.filter(item => item.status === 'archived') },
  ];
  const visible = sections.find(candidate => candidate.key === section)!.items.filter(item=>section!=='review'||emailFilter==='all'||(emailFilter==='notes'?item.source!=='gmail':item.source==='gmail'&&(emailTriage?.assessments[item.id]?.priority||'review')===emailFilter)).filter(item => !search.trim() || `${item.title}\n${item.body}\n${item.rawText}`.toLowerCase().includes(search.trim().toLowerCase()));
  const index = Math.max(0, visible.findIndex(item => item.id === selectedId));
  const current = visible[index];

  useEffect(() => { setShowDefer(false); setDeferDate(''); setError(''); }, [current?.id]);

  function chooseSection(next: Section) { setSection(next); setEmailFilter('all'); setSelectedId(null); setSearch(''); setShowDefer(false); setError(''); }
  function chooseItem(next: OrganizerItem) { setSelectedId(next.id); requestAnimationFrame(() => heading.current?.focus()); }
  async function act(action: Action, item: OrganizerItem, date?: string) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch('/api/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: item.id, expectedUpdatedAt: item.updatedAt, action, ...(date ? { deferUntil: date } : {}) }) });
      const result = await response.json().catch(() => ({ error: 'The connection was interrupted. Refresh before trying again.' })) as { item?: OrganizerItem; error?: string };
      if (!response.ok || !result.item) throw new Error(result.error || 'This capture could not be updated.');
      setUndo(action === 'archive' ? result.item : null);
      setNotice(action === 'keep' ? 'Kept in Saved notes.' : action === 'archive' ? 'Archived in Daybook.' : action === 'undo' ? 'Archive undone.' : action === 'defer' ? `Back for review on ${dayLabel(date!)}. Its deadline stays unchanged.` : 'Back in Needs review.');
      setShowDefer(false);
      await onChanged();
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Please try again.'); }
    finally { setBusy(false); }
  }

  return <section className="panel review-queue" aria-label="Review your inbox">
    <div className="section-heading"><div><h2>Give each thought a place.</h2><p>One capture at a time. Keep the useful context and choose what happens next.</p></div></div>
    <div className="review-tabs" aria-label="Inbox sections">{sections.map(candidate => <button key={candidate.key} type="button" className={section === candidate.key ? 'selected' : ''} aria-pressed={section === candidate.key} onClick={() => chooseSection(candidate.key)} disabled={busy}>{candidate.label}<span className="count-badge">{candidate.items.length}</span></button>)}</div>
    {section==='review'&&items.some(item=>item.source==='gmail')&&<div className="email-sort-overview"><strong>Email, in a useful order.</strong><p>Deals and funding, requests from collaborators, appointments, bills and account issues come first. Sorting uses email signals and your saved preferences; cloud AI is not active.</p>{emailError&&<p role="alert" className="review-error">{emailError}</p>}<div className="email-filters" aria-label="Filter review by importance">{([{key:'all',label:'All captures'},{key:'important',label:priorityLabels.important},{key:'review',label:priorityLabels.review},{key:'routine',label:priorityLabels.routine},{key:'notes',label:'Other notes'}] as const).map(filter=>{const count=sections[0].items.filter(item=>filter.key==='all'||(filter.key==='notes'?item.source!=='gmail':item.source==='gmail'&&(emailTriage?.assessments[item.id]?.priority||'review')===filter.key)).length;return <button key={filter.key} type="button" aria-pressed={emailFilter===filter.key} className={emailFilter===filter.key?'selected':''} disabled={busy} onClick={()=>{setEmailFilter(filter.key);setSelectedId(null);}}>{filter.label}<span>{count}</span></button>;})}</div></div>}
    <div className="review-toolbar"><div className="search-box"><Search size={17}/><input aria-label="Search captures" placeholder="Find a note or conversation…" value={search} onChange={event => { setSearch(event.target.value); setSelectedId(null); }} /></div><span className="small-label">{visible.length} {visible.length === 1 ? 'CAPTURE' : 'CAPTURES'}</span></div>
    {error && <div role="alert" className="review-error"><p>{error}</p><button type="button" className="button secondary small" onClick={() => void onChanged()} disabled={busy}>Refresh captures</button></div>}
    {notice && <div role="status" className="review-notice"><Check size={16}/><span>{notice}</span>{undo && <button type="button" className="text-link" onClick={() => void act('undo', undo)} disabled={busy}><Undo2 size={15}/>Undo archive</button>}</div>}
    {current ? <>
      <article className="review-card" aria-busy={busy}>
        <div className="review-context"><span>{reviewSource(current.source)}</span><span>Saved {new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: timezone }).format(new Date(current.createdAt))}</span></div>
        <h3 ref={heading} tabIndex={-1}>{current.title}</h3>
        {current.source==='gmail'&&emailTriage?.assessments[current.id]&&<EmailPriorityDetails key={current.id} item={current} assessment={emailTriage.assessments[current.id]} revision={emailTriage.revision} onChanged={onChanged}/>}
        <div className="review-original" tabIndex={0} aria-label="Original capture">{current.rawText || current.body || current.title}</div>
        {current.body !== current.rawText && current.body && <details className="review-current-notes"><summary>Your edited notes</summary><p>{current.body}</p></details>}
        {(current.dueDate || current.scheduledAt || current.deferUntil) && <p className="review-dates">{current.dueDate && <span><CalendarDays size={14}/>Due {dayLabel(current.dueDate)}</span>}{current.scheduledAt && <span>Appointment {new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: timezone }).format(new Date(current.scheduledAt))}</span>}{current.deferUntil && <span><Clock3 size={14}/>Review {dayLabel(current.deferUntil)}</span>}</p>}
        {section !== 'archived' && <><div className="review-organize"><p className="small-label">TURN INTO</p><div className="review-destinations">{destinations.map(destination => <button key={destination.label} type="button" className="button secondary small" disabled={busy} onClick={() => onOrganize(current, destination.kind, destination.followUp)}>{destination.label}</button>)}</div><p className="field-help">Review the details before saving. Dates in a message do not become deadlines automatically.</p></div>
          <div className="review-actions">{!current.reviewedAt && current.status !== 'done' && <button type="button" className="button" disabled={busy} onClick={() => void act('keep', current)}>{busy ? <LoaderCircle size={16} className="spin"/> : <FileText size={16}/>}Keep as note</button>}{section === 'later' ? <button type="button" className="button secondary" disabled={busy} onClick={() => void act('resurface', current)}><ArrowLeft size={16}/>Review now</button> : !current.reviewedAt && current.status !== 'done' && <button type="button" className="button secondary" disabled={busy} onClick={() => { setShowDefer(!showDefer); setDeferDate(minimumDefer); }}><Clock3 size={16}/>Maybe later</button>}{onEdit && <button type="button" className="text-link" disabled={busy} onClick={() => onEdit(current)}>Edit note</button>}<button type="button" className="text-link" disabled={busy} onClick={() => void act('archive', current)}><Archive size={16}/>Archive</button></div>
          {showDefer && <form className="review-defer" onSubmit={event => { event.preventDefault(); void act('defer', current, deferDate); }}><label>Bring this back for review<input type="date" required min={minimumDefer} value={deferDate} onChange={event => setDeferDate(event.target.value)} /></label><p className="field-help">This changes when you review it. Any existing deadline or appointment stays the same.</p><div className="review-actions"><button className="button small" disabled={busy || !deferDate}>Save for later</button><button type="button" className="button secondary small" onClick={() => setShowDefer(false)} disabled={busy}>Cancel</button></div></form>}
        </>}
        {section === 'archived' && <p className="field-help">Kept here for reference. {onEdit && <button type="button" className="text-link" onClick={() => onEdit(current)}>Edit to restore this note</button>}</p>}
        {current.source === 'gmail' && <p className="review-source-note">These actions organize the saved snippet in Daybook. Your email stays unchanged.</p>}
      </article>
      <div className="review-navigation"><button type="button" className="button secondary small" disabled={busy || index === 0} onClick={() => chooseItem(visible[index - 1])}><ArrowLeft size={15}/>Previous</button><span>{index + 1} of {visible.length}</span><button type="button" className="button secondary small" disabled={busy || index >= visible.length - 1} onClick={() => chooseItem(visible[index + 1])}>Next<ArrowRight size={15}/></button></div>
    </> : <div className="review-empty"><Check size={28}/><h3>{search || (section==='review'&&emailFilter!=='all') ? 'No captures in this view.' : section === 'review' ? 'Your inbox is reviewed.' : section === 'saved' ? 'Room for the things worth keeping.' : section === 'later' ? 'Nothing set aside for later.' : 'No archived notes.'}</h3><p>{search || (section==='review'&&emailFilter!=='all') ? 'Choose another filter, or come back after the next email refresh.' : section === 'review' ? 'New notes and email snippets will wait here until you decide where they belong.' : section === 'saved' ? 'Choose Keep as note while reviewing a capture.' : section === 'later' ? 'Choose Maybe later when a capture can wait for another day.' : 'Archived captures stay available here.'}</p></div>}
    {emailTriage&&<EmailSenderPreferences triage={emailTriage} onChanged={onChanged}/> }
  </section>;
}
