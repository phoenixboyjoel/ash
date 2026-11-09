'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, ExternalLink, X } from 'lucide-react';
import type { DaybookSnapshot } from '@/lib/daybook-source';
import { calendarDateLabel, calendarDay, calendarEntries, calendarEventColumns, calendarMonthGrid, calendarRange, moveCalendar, type AshCalendarEntry, type AshCalendarView } from '@/lib/ash-calendar-view';
import './ash-calendar.css';

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const views: AshCalendarView[] = ['day', 'week', 'month', 'year'];
const fullDate = (day: string) => calendarDateLabel(day, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const shortDate = (day: string) => calendarDateLabel(day, { month: 'short', day: 'numeric' });
const hourLabel = (hour: number) => hour === 0 ? '12 AM' : hour < 12 ? `${hour} AM` : hour === 12 ? '12 PM' : `${hour - 12} PM`;

interface CalendarSelection { key: string; day: string; trigger: HTMLButtonElement }

function CalendarEventDetails({ entry, trigger, id, onDismiss, onOpenTasks }: {
  entry: AshCalendarEntry;
  trigger: HTMLButtonElement;
  id: string;
  onDismiss: (returnFocus?: boolean) => void;
  onOpenTasks: (projectId?: string) => void;
}) {
  const details = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const popup = details.current;
    if (!popup) return;
    let frame = 0;
    let active = true;
    const position = () => {
      if (!active) return;
      if (!trigger.isConnected || !trigger.getClientRects().length) { onDismiss(); return; }
      const viewport = window.visualViewport;
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportWidth = viewport?.width ?? document.documentElement.clientWidth;
      const viewportHeight = viewport?.height ?? document.documentElement.clientHeight;
      const visible = { left: viewportLeft, top: viewportTop, right: viewportLeft + viewportWidth, bottom: viewportTop + viewportHeight };

      // An event may be inside both the page and the day's own scrolling grid.
      // Anchor to its visible portion; dismiss once it has scrolled out of view.
      for (let parent = trigger.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        const rect = parent.getBoundingClientRect();
        if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
          visible.left = Math.max(visible.left, rect.left + parent.clientLeft);
          visible.right = Math.min(visible.right, rect.left + parent.clientLeft + parent.clientWidth);
        }
        if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
          visible.top = Math.max(visible.top, rect.top + parent.clientTop);
          visible.bottom = Math.min(visible.bottom, rect.top + parent.clientTop + parent.clientHeight);
        }
      }
      const stickyHeader = trigger.closest('.ash-cal-time-scroll')?.querySelector('.ash-cal-day-headers');
      if (stickyHeader) visible.top = Math.max(visible.top, stickyHeader.getBoundingClientRect().bottom);
      const rect = trigger.getBoundingClientRect();
      const target = { left: Math.max(rect.left, visible.left), right: Math.min(rect.right, visible.right), top: Math.max(rect.top, visible.top), bottom: Math.min(rect.bottom, visible.bottom) };
      if (target.right <= target.left || target.bottom <= target.top) { onDismiss(); return; }

      const margin = 12;
      const gap = 12;
      popup.style.width = `${Math.max(0, Math.min(370, viewportWidth - margin * 2))}px`;
      popup.style.maxHeight = `${Math.max(0, Math.min(520, viewportHeight - margin * 2))}px`;
      const { width, height } = popup.getBoundingClientRect();
      const minLeft = viewportLeft + margin;
      const maxRight = viewportLeft + viewportWidth - margin;
      const minTop = viewportTop + margin;
      const maxBottom = viewportTop + viewportHeight - margin;
      let left = target.right + gap;
      let top = target.top;
      let side = 'right';
      if (left + width > maxRight) {
        if (target.left - gap - width >= minLeft) { left = target.left - gap - width; side = 'left'; }
        else {
          left = target.left + (target.right - target.left - width) / 2;
          if (target.bottom + gap + height <= maxBottom || target.top - minTop < maxBottom - target.bottom) { top = target.bottom + gap; side = 'bottom'; }
          else { top = target.top - gap - height; side = 'top'; }
        }
      }
      left = Math.max(minLeft, Math.min(left, maxRight - width));
      top = Math.max(minTop, Math.min(top, maxBottom - height));
      popup.style.left = `${left}px`;
      popup.style.top = `${top}px`;
      popup.style.setProperty('--ash-cal-arrow-x', `${Math.max(22, Math.min(width - 22, (target.left + target.right) / 2 - left))}px`);
      popup.style.setProperty('--ash-cal-arrow-y', `${Math.max(22, Math.min(height - 22, (target.top + target.bottom) / 2 - top))}px`);
      popup.dataset.side = side;
      popup.style.visibility = 'visible';
    };
    const schedulePosition = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; position(); }); };
    const outsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !popup.contains(event.target) && !trigger.contains(event.target)) onDismiss();
    };
    const outsideFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && !popup.contains(event.target) && !trigger.contains(event.target)) onDismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onDismiss(true); }
    };
    popup.style.visibility = 'hidden';
    position();
    popup.querySelector('.ash-cal-detail-body')?.scrollTo({ top: 0 });
    // Focusing the old inline panel caused the calendar to jump to the top.
    // The floating panel never changes layout and neither focus direction scrolls.
    if (popup.style.visibility === 'visible') popup.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outsidePointer, true);
    document.addEventListener('focusin', outsideFocus);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('scroll', schedulePosition, true);
    window.addEventListener('resize', schedulePosition);
    window.visualViewport?.addEventListener('resize', schedulePosition);
    window.visualViewport?.addEventListener('scroll', schedulePosition);
    const resizeObserver = new ResizeObserver(schedulePosition);
    resizeObserver.observe(popup);
    resizeObserver.observe(trigger);
    const calendar = trigger.closest('.ash-calendar');
    if (calendar) resizeObserver.observe(calendar);
    const mutationObserver = new MutationObserver(schedulePosition);
    // A refreshed short event can move only through style.top: its title, node
    // and dimensions may stay identical. Watch layout attributes as well. The
    // popup is portaled outside this subtree, so positioning cannot loop here.
    if (calendar) mutationObserver.observe(calendar, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      document.removeEventListener('pointerdown', outsidePointer, true);
      document.removeEventListener('focusin', outsideFocus);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('scroll', schedulePosition, true);
      window.removeEventListener('resize', schedulePosition);
      window.visualViewport?.removeEventListener('resize', schedulePosition);
      window.visualViewport?.removeEventListener('scroll', schedulePosition);
    };
  }, [trigger, onDismiss]);

  return createPortal(<div ref={details} id={id} role="dialog" aria-modal="false" aria-labelledby={`${id}-title`} tabIndex={-1} className="ash-cal-detail">
    <div className="ash-cal-detail-header"><span className="ash-cal-detail-kind">{entry.kind} · {fullDate(entry.day)}</span><button type="button" aria-label="Close event details" onClick={() => onDismiss(true)}><X size={20} /></button></div>
    <div className="ash-cal-detail-body"><h3 id={`${id}-title`}>{entry.title}</h3><p>{entry.time}</p>{entry.location && <p>{entry.location}</p>}{entry.url && <a href={entry.url} target="_blank" rel="noreferrer">Open in Google Calendar<ExternalLink size={15} /></a>}{entry.kind !== 'Calendar' && <button type="button" onClick={() => onOpenTasks(entry.projectId)}>Open tasks<ChevronRight size={16} /></button>}</div>
  </div>, document.body);
}

export interface AshCalendarProps {
  snapshot: DaybookSnapshot | null;
  timezone: string;
  onOpenTasks: (projectId?: string) => void;
}

export function AshCalendar({ snapshot, timezone, onOpenTasks }: AshCalendarProps) {
  const [now, setNow] = useState(() => new Date());
  const [view, setView] = useState<AshCalendarView>('month');
  const [anchor, setAnchor] = useState(() => calendarDay(new Date(), timezone));
  const [selection, setSelection] = useState<CalendarSelection | null>(null);
  const detailsId = useId();
  // This clock only keeps Today current overnight. Data comes from the parent's existing refresh.
  useEffect(() => { const timer = setInterval(() => setNow(new Date()), 60_000); return () => clearInterval(timer); }, []);
  const today = calendarDay(now, timezone);
  const days = useMemo(() => calendarRange(anchor, view), [anchor, view]);
  const entries = useMemo(() => calendarEntries(snapshot, days[0], days[days.length - 1], timezone), [snapshot, days, timezone]);
  const selected = selection ? entries.get(selection.day)?.find(entry => entry.key === selection.key) : undefined;
  useEffect(() => {
    if (selection && !selected) setSelection(current => current === selection ? null : current);
  }, [selection, selected]);
  const title = view === 'day' ? fullDate(anchor) : view === 'week' ? `${shortDate(days[0])} – ${shortDate(days[6])}, ${days[6].slice(0, 4)}` : calendarDateLabel(anchor, view === 'year' ? { year: 'numeric' } : { month: 'long', year: 'numeric' });
  const openDay = (day: string) => { setAnchor(day); setView('day'); setSelection(null); };
  const closeDetails = useCallback((returnFocus = false) => {
    setSelection(current => current === selection ? null : current);
    if (returnFocus && selection?.trigger.isConnected) selection.trigger.focus({ preventScroll: true });
  }, [selection]);
  const selectEntry = (entry: AshCalendarEntry, trigger: HTMLButtonElement) => {
    if (selection?.trigger === trigger) { closeDetails(true); return; }
    setSelection({ key: entry.key, day: entry.day, trigger });
  };
  const entryDisclosure = (entry: AshCalendarEntry) => ({
    'aria-haspopup': 'dialog' as const,
    'aria-expanded': !!selected && selection?.key === entry.key && selection.day === entry.day,
    'aria-controls': selected && selection?.key === entry.key && selection.day === entry.day ? detailsId : undefined,
  });
  const total = [...entries.values()].reduce((sum, values) => sum + values.length, 0);
  const changedAt = snapshot && Number.isFinite(Date.parse(snapshot.generatedAt)) ? new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(snapshot.generatedAt)) : null;
  const eventButton = (entry: AshCalendarEntry, compact = false) => <button type="button" className={`ash-cal-entry ${entry.kind === 'Calendar' ? 'is-calendar' : 'is-task'} ${compact ? 'is-compact' : ''}`} key={entry.key} onClick={event => selectEntry(entry, event.currentTarget)} title={`${entry.title} · ${entry.time}`} aria-label={`${entry.title}, ${entry.time}, ${entry.kind}`} {...entryDisclosure(entry)}><span>{entry.title}</span>{!compact && <small>{entry.time}</small>}</button>;

  return <section className="ash-calendar" aria-label="Calendar">
    <header className="ash-cal-intro"><div><p className="home-eyebrow">Make room for what matters</p><h1>Calendar</h1><p>Your saved appointments and dated tasks, together.</p></div><button type="button" className="home-text-action" onClick={() => onOpenTasks()}>Manage tasks<ChevronRight size={17} /></button></header>
    <div className="ash-cal-toolbar"><div className="ash-cal-navigation"><button type="button" className="ash-cal-today" onClick={() => { setAnchor(today); setSelection(null); }}>Today</button><button type="button" aria-label={`Previous ${view}`} onClick={() => { setAnchor(moveCalendar(anchor, view, -1)); setSelection(null); }}><ChevronLeft size={20} /></button><button type="button" aria-label={`Next ${view}`} onClick={() => { setAnchor(moveCalendar(anchor, view, 1)); setSelection(null); }}><ChevronRight size={20} /></button><h2 aria-live="polite">{title}</h2></div><div className="ash-cal-view-switch" role="group" aria-label="Calendar view">{views.map(option => <button type="button" key={option} aria-pressed={view === option} onClick={() => { setView(option); setSelection(null); }}>{option[0].toUpperCase() + option.slice(1)}</button>)}</div></div>
    <div className="ash-cal-status"><span>{timezone.replaceAll('_', ' ')}</span><span>{changedAt ? `Saved copy · ${changedAt}` : 'No saved Daybook copy yet'}</span>{!!snapshot?.calendar.staleAccounts.length && <span className="ash-cal-warning">Some calendars need a refresh</span>}</div>
    <p className="ash-cal-coverage">Showing saved events and dated tasks. Google brings in connected primary calendars from 7 days before to 90 days after its last refresh. Other dates may be incomplete; an empty day does not confirm availability.</p>
    {!snapshot && <p className="ash-cal-empty">Connect Daybook to populate this calendar. You can still browse the dates.</p>}
    {selected && selection && <CalendarEventDetails entry={selected} trigger={selection.trigger} id={detailsId} onDismiss={closeDetails} onOpenTasks={onOpenTasks} />}
    {view === 'year' ? <div className="ash-cal-year">{Array.from({ length: 12 }, (_, month) => {
      const monthDay = `${anchor.slice(0, 4)}-${String(month + 1).padStart(2, '0')}-01`;
      return <section className="ash-cal-mini-month" key={monthDay} aria-label={calendarDateLabel(monthDay, { month: 'long', year: 'numeric' })}><h3><button type="button" onClick={() => { setAnchor(monthDay); setView('month'); }}>{calendarDateLabel(monthDay, { month: 'long' })}</button></h3><div className="ash-cal-mini-grid">{weekdays.map(day => <span className="ash-cal-mini-weekday" key={day} aria-hidden="true">{day[0]}</span>)}{calendarMonthGrid(monthDay).map(day => day.slice(0, 7) !== monthDay.slice(0, 7) ? <span key={day} /> : <button type="button" key={day} className={`${day === today ? 'is-today' : ''} ${entries.get(day)?.length ? 'has-entries' : ''}`} aria-current={day === today ? 'date' : undefined} aria-label={`${fullDate(day)}, ${entries.get(day)?.length || 0} saved entries`} onClick={() => openDay(day)}>{Number(day.slice(8))}</button>)}</div></section>;
    })}</div> : view === 'month' ? <div className="ash-cal-month" aria-label={title}><div className="ash-cal-weekdays">{weekdays.map(day => <span key={day}>{day}</span>)}</div><div className="ash-cal-month-grid">{days.map(day => {
      const values = entries.get(day) ?? [];
      return <div className={`ash-cal-month-day ${day.slice(0, 7) !== anchor.slice(0, 7) ? 'is-outside' : ''} ${day === today ? 'is-today' : ''}`} key={day}><button type="button" className="ash-cal-date" aria-current={day === today ? 'date' : undefined} aria-label={`Open ${fullDate(day)}, ${values.length} saved entries`} onClick={() => openDay(day)}>{Number(day.slice(8))}</button><div className="ash-cal-month-entries">{values.slice(0, 3).map(entry => eventButton(entry, true))}</div>{values.length > 3 && <button type="button" className="ash-cal-more" onClick={() => openDay(day)}>+{values.length - 3} more</button>}<button type="button" className="ash-cal-mobile-count" aria-label={`${values.length} saved entries on ${fullDate(day)}`} onClick={() => openDay(day)}>{values.length > 0 ? `${values.length} saved` : ''}</button></div>;
    })}</div></div> : <><div className={`ash-cal-time-scroll ${view === 'day' ? 'is-day' : ''}`}><div className="ash-cal-time-grid" style={{ gridTemplateColumns: `58px repeat(${days.length}, minmax(125px, 1fr))` }}><div className="ash-cal-time-corner" /><div className="ash-cal-day-headers" style={{ gridColumn: `2 / span ${days.length}`, gridTemplateColumns: `repeat(${days.length}, minmax(125px, 1fr))` }}>{days.map(day => <button type="button" key={day} className={day === today ? 'is-today' : ''} aria-current={day === today ? 'date' : undefined} onClick={() => openDay(day)} aria-label={fullDate(day)}><span>{calendarDateLabel(day, { weekday: 'short' })}</span><strong>{Number(day.slice(8))}</strong></button>)}</div><div className="ash-cal-all-day-label">All day<br />& due</div>{days.map(day => <div className="ash-cal-all-day" key={`all:${day}`}>{entries.get(day)?.filter(entry => entry.allDay).map(entry => eventButton(entry, true))}</div>)}<div className="ash-cal-hour-labels">{Array.from({ length: 24 }, (_, hour) => <span style={{ top: `${hour * 60}px` }} key={hour}>{hourLabel(hour)}</span>)}</div>{days.map(day => <div className="ash-cal-time-lane" key={day} aria-label={`Timed events for ${fullDate(day)}`}>{calendarEventColumns(entries.get(day) ?? []).map(({ entry, column, columns }) => <button type="button" key={entry.key} className={`ash-cal-time-event ${entry.kind === 'Calendar' ? 'is-calendar' : 'is-task'}`} style={{ top: entry.startMinute, height: Math.max(15, entry.endMinute - entry.startMinute), left: `calc(${column / columns * 100}% + 2px)`, width: `calc(${100 / columns}% - 4px)` }} onClick={event => selectEntry(entry, event.currentTarget)} title={`${entry.title} · ${entry.time}`} aria-label={`${entry.title}, ${entry.time}, ${entry.kind}`} {...entryDisclosure(entry)}><strong>{entry.title}</strong>{entry.endMinute - entry.startMinute >= 40 && <span>{entry.time}</span>}</button>)}</div>)}</div></div><p className="ash-cal-time-note">Times use {timezone.replaceAll('_', ' ')}. Entries without a saved duration use a small marker. Open an entry for its exact time and details.</p></>}
    {snapshot && total === 0 && <p className="ash-cal-empty">No saved events or dated tasks in this {view}. Calendar coverage may be incomplete.</p>}
  </section>;
}
