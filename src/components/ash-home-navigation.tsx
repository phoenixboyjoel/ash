'use client';

import { useEffect, useRef, useState } from 'react';
import { Activity, BookOpen, CalendarDays, ChartNoAxesCombined, ChevronDown, ClipboardCheck, Cloud, Gamepad2, House, LayoutGrid, Lightbulb, ListChecks, Mic, Settings2, Sparkles, Wrench } from 'lucide-react';
import type { AshWorkspaceTab } from './ash-workspace-tools';

export type HomeView = 'home' | 'activity' | 'library' | 'calendar' | 'project' | 'funding' | 'workspace' | 'studio' | 'pitches' | 'google' | 'original-ash' | 'game-library' | 'toolkit';
export type NavigationTarget = Exclude<HomeView, 'project' | 'workspace'> | AshWorkspaceTab | 'classic-connections';
type Family = 'workspace' | 'studio' | 'connections';

export const navigationGroups = [
  { id: 'workspace', label: 'Workspace', icon: LayoutGrid, destinations: [
    { id: 'library', label: 'Projects', icon: LayoutGrid },
    { id: 'calendar', label: 'Calendar', icon: CalendarDays },
    { id: 'meetings', label: 'Meetings', icon: Mic },
    { id: 'tasks', label: 'Tasks', icon: ListChecks },
    { id: 'notes', label: 'Saved notes', icon: BookOpen },
    { id: 'organize', label: 'Organize with ASHY', icon: ClipboardCheck },
  ] },
  { id: 'studio', label: 'Studio', icon: Gamepad2, destinations: [
    { id: 'game-library', label: 'Game Library', icon: Gamepad2 },
    { id: 'toolkit', label: 'Toolkit', icon: Wrench },
    { id: 'funding', label: 'Funding', icon: ChartNoAxesCombined },
    { id: 'studio', label: 'Studio Ops', icon: LayoutGrid },
    { id: 'pitches', label: 'Pitches', icon: Lightbulb },
  ] },
  { id: 'connections', label: 'Connections', icon: Cloud, destinations: [
    { id: 'google', label: 'Google', icon: Cloud },
    { id: 'memory', label: 'Memory', icon: BookOpen },
    { id: 'classic-connections', label: 'Connections (classic settings)', icon: Settings2 },
  ] },
] as const;

export function currentNavigationTarget(view: HomeView, tab: AshWorkspaceTab): NavigationTarget {
  if (view === 'workspace') return tab;
  if (view === 'project') return 'library';
  return view;
}

export function activeNavigationFamily(view: HomeView, tab: AshWorkspaceTab): Family | 'home' | 'original-ash' | 'activity' {
  const target = currentNavigationTarget(view, tab);
  return navigationGroups.find(group => group.destinations.some(item => item.id === target))?.id
    ?? (target === 'original-ash' || target === 'activity' ? target : 'home');
}

interface Props {
  view: HomeView;
  tab: AshWorkspaceTab;
  desktopAccess: boolean;
  onSelect: (target: NavigationTarget) => void;
}

/** Navigation disclosures use normal buttons and Tab order, not application menus. */
export default function AshHomeNavigation({ view, tab, desktopAccess, onSelect }: Props) {
  const [open, setOpen] = useState<Family | null>(null);
  const nav = useRef<HTMLElement>(null);
  const triggers = useRef<Partial<Record<Family, HTMLButtonElement | null>>>({});
  const active = activeNavigationFamily(view, tab);
  const selected = currentNavigationTarget(view, tab);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent | FocusEvent) {
      if (event.target instanceof Node && !nav.current?.contains(event.target)) setOpen(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault(); setOpen(null); triggers.current[open!]?.focus();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  function select(target: NavigationTarget) {
    setOpen(null); onSelect(target);
  }
  return <nav ref={nav} className="home-nav home-grouped-nav" aria-label="Main navigation">
    <button type="button" className={active === 'home' ? 'active' : ''} aria-current={active === 'home' ? 'page' : undefined} onClick={() => select('home')}><House size={20} aria-hidden="true" />Home</button>
    {navigationGroups.map(group => <div className="home-nav-group" key={group.id}>
      <button type="button" ref={button => { triggers.current[group.id] = button; }} className={active === group.id ? 'active' : ''} aria-expanded={open === group.id} aria-controls={`home-nav-${group.id}`} aria-current={active === group.id && open !== group.id ? 'true' : undefined} onClick={() => setOpen(current => current === group.id ? null : group.id)}>
        <group.icon size={20} aria-hidden="true" /><span>{group.label}</span><ChevronDown className="home-nav-chevron" size={15} aria-hidden="true" />
      </button>
      <ul className="home-nav-destinations" id={`home-nav-${group.id}`} hidden={open !== group.id}>
        {group.destinations.map(item => <li key={item.id}><button type="button" className={selected === item.id ? 'active' : ''} aria-current={selected === item.id ? 'page' : undefined} onClick={() => select(item.id)}><item.icon size={18} aria-hidden="true" />{item.label}</button></li>)}
      </ul>
    </div>)}
    <button type="button" className={`home-dot-nav ${active === 'original-ash' ? 'active' : ''}`} aria-current={active === 'original-ash' ? 'page' : undefined} onClick={() => select('original-ash')}><Sparkles size={20} aria-hidden="true" />Ash · your dot</button>
    <button type="button" disabled={!desktopAccess} title={desktopAccess ? undefined : 'Available in the installed ASH desktop app'} className={active === 'activity' ? 'active' : ''} aria-current={active === 'activity' ? 'page' : undefined} onClick={() => select('activity')}><Activity size={20} aria-hidden="true" />Activity</button>
  </nav>;
}
