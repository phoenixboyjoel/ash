'use client';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowDownToLine, ArrowRight, Bell, BriefcaseBusiness, CalendarDays, Check, CheckCheck, ChevronRight, Circle, Clock3, Inbox, Layers3, Lightbulb, LoaderCircle, LogOut, MessageCircle, MoreHorizontal, Plus, Search, Settings2, ShieldCheck, Smartphone, Sparkles, Sun, Undo2, Users, Utensils, X } from 'lucide-react';
import type { CaptureSuggestion, IntegrationStatus, ItemInput, ItemKind, OrganizerItem, OrganizerSettings } from '@/lib/types';
import { buildBriefing } from '@/lib/briefing';
import { eventsOnDay, upcomingCalendarEvents, calendarTime, calendarLink, type CalendarEvent } from '@/lib/calendar-view';
import GoogleConnections, { IPhoneSetup } from './google-connections';
import ChatImport from './chat-import';
import SMSConnectionPanel from './sms-connection';
import FoodJournal from './food-journal';
import ReviewQueue from './review-queue';
import { isPendingReview } from '@/lib/review-view';
import { useGoogleAutoRefresh } from './use-google-auto-refresh';
import type { EmailTriageState } from '@/lib/email-priority';
import { buildProjectContext, listResumeProjects } from '@/lib/project-context';
import ProjectResume, { ProjectResumeCards } from './project-resume';

type View = 'today'|'inbox'|'tasks'|'people'|'projects'|'food'|'settings';
type UpcomingEntry = {date:string;item:OrganizerItem} | {date:string;event:CalendarEvent};
const kinds: {value:ItemKind;label:string}[] = [{value:'task',label:'Task'},{value:'appointment',label:'Appointment'},{value:'note',label:'Note or idea'},{value:'person',label:'Person'},{value:'deal',label:'Deal'},{value:'project',label:'Project'}];
const navigation = [{id:'today' as View,label:'Today',icon:Sun},{id:'inbox' as View,label:'Inbox',icon:Inbox},{id:'tasks' as View,label:'Tasks',icon:CheckCheck},{id:'people' as View,label:'People & deals',icon:Users},{id:'projects' as View,label:'Projects & ideas',icon:Layers3},{id:'food' as View,label:'Food journal',icon:Utensils}];
const initialSettings:OrganizerSettings = {displayName:'Joel',timezone:'America/Los_Angeles',digestTime:'08:00',digestEnabled:false,phone:'',smsConsent:false};
const blankItem = (kind:ItemKind='task'):ItemInput => ({kind,title:'',body:'',status:'open',priority:2,dueDate:null,scheduledAt:null,deferUntil:null,timezone:'America/Los_Angeles',contactId:null,projectId:null,nextAction:'',stage:kind==='deal'?'Lead':'',company:'',email:'',phone:'',value:null,currency:'USD',businessHours:'',source:'app'});
async function api<T>(url:string,init?:RequestInit):Promise<T> {
  const response = await fetch(url,{cache:'no-store',...init,headers:{'Content-Type':'application/json',...init?.headers}});
  const data = await response.json().catch(()=>({error:'The connection was interrupted. Your unsaved text is still here.'}));
  if(!response.ok) throw new Error(typeof data.error==='string'?data.error:'Unable to save. Please try again.');
  return data as T;
}
function dateKey(timezone:string,date=new Date()) { return new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(date); }
function dateLabel(value:string|null,today:string) {
  if(!value)return '';
  const day=value.slice(0,10);
  if(day===today)return 'Today';
  const next=new Date(`${today}T12:00:00Z`); next.setUTCDate(next.getUTCDate()+1);
  if(day===next.toISOString().slice(0,10))return 'Tomorrow';
  return new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',timeZone:'UTC'}).format(new Date(`${day}T12:00:00Z`));
}
function iconFor(kind:ItemKind) { return kind==='appointment'?CalendarDays:kind==='person'?Users:kind==='deal'?BriefcaseBusiness:kind==='project'?Layers3:kind==='note'?Lightbulb:Circle; }
function localDateTime(iso?:string|null) { if(!iso)return ''; const date=new Date(iso); return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16); }

export default function Organizer({ initialView = 'today', expectedGoogleEmail }: { initialView?: View; expectedGoogleEmail?: string } = {}) {
  const [smsRevision,setSmsRevision]=useState(0);
  const [auth,setAuth]=useState<{authenticated:boolean;setupRequired:boolean;desktopAccess?:boolean}|null>(null);
  const [password,setPassword]=useState(''); const [setupToken,setSetupToken]=useState('');
  const [items,setItems]=useState<OrganizerItem[]>([]); const [settings,setSettings]=useState(initialSettings);
  const settingsDraftDirty=useRef(false); const settingsDraftRevision=useRef(0);
  const settingsEdits=useRef<Partial<OrganizerSettings>>({});
  const [integrations,setIntegrations]=useState<IntegrationStatus>({ai:false,sms:false,cloud:false,scheduler:false});
  const [view,setView]=useState<View>(initialView); const [search,setSearch]=useState(''); const [capture,setCapture]=useState('');
  const [selectedProjectId,setSelectedProjectId]=useState<string|null>(null);
  const [busy,setBusy]=useState(false); const [loading,setLoading]=useState(false); const [error,setError]=useState('');
  const [notice,setNotice]=useState(''); const [showDone,setShowDone]=useState(false);
  const [editing,setEditing]=useState<ItemInput|null>(null); const [editingId,setEditingId]=useState<string|null>(null);
  const [editingVersion,setEditingVersion]=useState<string|null>(null);
  const [phoneHelp,setPhoneHelp]=useState(false);
  const [isLocalWorkspace,setIsLocalWorkspace]=useState(false);
  const [suggestion,setSuggestion]=useState<{item:OrganizerItem;suggestion:CaptureSuggestion}|null>(null);
  const [briefing,setBriefing]=useState(''); const [deferItem,setDeferItem]=useState<OrganizerItem|null>(null); const [deferDate,setDeferDate]=useState('');
  const [undo,setUndo]=useState<{id:string;status:OrganizerItem['status']}|null>(null);
  const [deliveries,setDeliveries]=useState<{localDay:string;status:string;errorCode:string|null;updatedAt:string}[]>([]);
  const [calendar,setCalendar]=useState<{events:CalendarEvent[];staleAccounts:string[]}>({events:[],staleAccounts:[]});
  const [calendarError,setCalendarError]=useState('');
  const [emailTriage,setEmailTriage]=useState<EmailTriageState|null>(null); const [emailError,setEmailError]=useState('');
  const editor=useRef<HTMLDialogElement>(null); const deferDialog=useRef<HTMLDialogElement>(null);
  const phoneDialog=useRef<HTMLDialogElement>(null);
  const captureInput=useRef<HTMLTextAreaElement>(null); const requestGeneration=useRef(0);
  const projectListHeading=useRef<HTMLHeadingElement>(null);
  const today=dateKey(settings.timezone);
  const selectedProject=useMemo(()=>selectedProjectId?buildProjectContext(items,selectedProjectId,{timezone:settings.timezone}):null,[items,selectedProjectId,settings.timezone,today]);
  const resumeProjects=useMemo(()=>listResumeProjects(items,{timezone:settings.timezone,limit:3}),[items,settings.timezone,today]);
  const notify=(text:string)=>{setNotice(text);setError('');setUndo(null);};

  const reload=useCallback(async()=>{
    const generation=++requestGeneration.current; setLoading(true);
    try {
      const [records,prefs,google,emails]=await Promise.all([api<{items:OrganizerItem[]}>('/api/items'),api<{settings:OrganizerSettings;integrationStatus?:IntegrationStatus}>('/api/settings'),api<{events:CalendarEvent[];staleAccounts:string[]}>('/api/google/events').catch(()=>null),api<EmailTriageState>('/api/email/triage').catch(()=>null)]);
      if(generation!==requestGeneration.current)return;
      setEmailTriage(emails);setEmailError(emails?'':'Email sorting is temporarily unavailable. All your captures are still here for review.');
      setItems(records.items); if(!settingsDraftDirty.current)setSettings(prefs.settings); if(prefs.integrationStatus)setIntegrations(prefs.integrationStatus);
      if(google){setCalendar(google);setCalendarError('');}else setCalendarError('Your saved Google Calendar could not be loaded. Check Connections in Preferences.');
      setBriefing(current=>current&&google?buildBriefing(records.items,prefs.settings,new Date(),google.events,google.staleAccounts.length>0).text:'');
    } catch(e) {if(generation===requestGeneration.current)setError((e as Error).message);}
    finally {if(generation===requestGeneration.current)setLoading(false);}
  },[]);
  const autoRefreshError=useGoogleAutoRefresh(!!auth?.authenticated&&view!=='settings'&&!editing&&!deferItem,reload);
  useEffect(()=>{
    setIsLocalWorkspace(['localhost','127.0.0.1','[::1]'].includes(window.location.hostname));
    setSetupToken(new URLSearchParams(window.location.search).get('setup')||'');
    if(new URLSearchParams(window.location.search).has('google'))setView('settings');
    const controller=new AbortController();
    api<{authenticated:boolean;setupRequired:boolean;desktopAccess?:boolean}>('/api/auth/status',{signal:controller.signal}).then(setAuth).catch(e=>{if(e.name!=='AbortError')setError(e.message);});
    if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
    return()=>controller.abort();
  },[]);
  useEffect(()=>{if(auth?.authenticated)void reload();},[auth?.authenticated,reload]);
  useEffect(()=>{window.scrollTo({top:0,behavior:'instant'});},[view,selectedProjectId]);
  useEffect(()=>{
    if(selectedProjectId&&(view!=='projects'||!auth?.authenticated||!items.some(item=>item.id===selectedProjectId&&item.kind==='project')))setSelectedProjectId(null);
  },[view,auth?.authenticated,items,selectedProjectId]);
  useEffect(()=>{
    if(!auth?.authenticated)return;
    const refresh=()=>{if(document.visibilityState==='visible'&&view!=='settings'&&!editing&&!deferItem&&!busy)void reload();};
    window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',refresh);
    const interval=setInterval(refresh,60000);
    return()=>{window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh);clearInterval(interval);};
  },[auth?.authenticated,view,editing,deferItem,busy,reload]);
  useEffect(()=>{
    if(auth?.authenticated&&view==='settings')api<{deliveries:typeof deliveries}>('/api/deliveries').then(data=>setDeliveries(data.deliveries)).catch(e=>setError(e.message));
  },[auth?.authenticated,view]);
  useEffect(()=>{if(editing&&!editor.current?.open)editor.current?.showModal();},[editing]);
  useEffect(()=>{if(deferItem&&!deferDialog.current?.open)deferDialog.current?.showModal();},[deferItem]);
  useEffect(()=>{if(phoneHelp&&!phoneDialog.current?.open)phoneDialog.current?.showModal();},[phoneHelp]);
  useEffect(()=>{if(!notice)return;const timer=setTimeout(()=>setNotice(''),7000);return()=>clearTimeout(timer);},[notice]);

  async function login(event:FormEvent) {
    event.preventDefault();setBusy(true);setError('');
    try {await api(`/api/auth/${auth?.setupRequired?'setup':'login'}`,{method:'POST',body:JSON.stringify(auth?.setupRequired?{password,token:setupToken}:{password})});setPassword('');setSetupToken('');window.history.replaceState({},'',window.location.pathname === '/studio-connect' ? '/studio-connect' : '/');setAuth({authenticated:true,setupRequired:false});}
    catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  async function logout(){if(auth?.desktopAccess)return;try{await api('/api/auth/logout',{method:'POST'});++requestGeneration.current;settingsDraftDirty.current=false;settingsEdits.current={};++settingsDraftRevision.current;setSettings(initialSettings);setAuth({authenticated:false,setupRequired:false});setItems([]);setSelectedProjectId(null);setEmailTriage(null);setEmailError('');setCalendar({events:[],staleAccounts:[]});setBriefing('');setSuggestion(null);setNotice('');setUndo(null);}catch(e){setError((e as Error).message);}}
  function openEditor(kind:ItemKind='task',item?:OrganizerItem) {setEditingId(item?.id||null);setEditingVersion(item?.updatedAt||null);setEditing(item?{...item,kind}:{...blankItem(kind),timezone:settings.timezone});}
  function openProject(projectId:string){setView('projects');setSearch('');setSelectedProjectId(projectId);}
  function allProjects(){setView('projects');setSelectedProjectId(null);setSearch('');requestAnimationFrame(()=>projectListHeading.current?.focus());}
  function addProjectItem(kind:'task'|'note',projectId:string){openEditor(kind);setEditing({...blankItem(kind),timezone:settings.timezone,projectId});}
  function organizeCapture(item:OrganizerItem,kind:ItemKind,followUp=false){
    openEditor(kind,item);
    setEditing({...item,kind,status:'open',...(item.source==='gmail'&&kind==='task'?{nextAction:item.nextAction||emailTriage?.assessments[item.id]?.nextAction||''}:{}),stage:kind==='deal'?(item.stage||'Lead'):item.stage,
      ...(followUp?{title:`Follow up: ${item.title}`.slice(0,300)}:{})});
  }
  function closeEditor(){editor.current?.close();setEditing(null);setEditingId(null);setEditingVersion(null);}
  async function saveItem(event:FormEvent) {
    event.preventDefault();if(!editing)return;setBusy(true);setError('');
    try {
      const editableKeys = new Set(Object.keys(blankItem()));
      const payload = Object.fromEntries(Object.entries(editing).filter(([key])=>editableKeys.has(key)));
      if(editingId){delete payload.source;payload.expectedUpdatedAt=editingVersion;}
      await api(editingId?`/api/items/${editingId}`:'/api/items',{method:editingId?'PATCH':'POST',body:JSON.stringify(payload)});
      closeEditor();await reload();notify(editingId?'Changes saved.':'Added to your organizer.');
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  async function patchItem(id:string,patch:Partial<OrganizerItem>,message:string){
    setBusy(true);setError('');try{await api(`/api/items/${id}`,{method:'PATCH',body:JSON.stringify({...patch,expectedUpdatedAt:items.find(item=>item.id===id)?.updatedAt})});await reload();notify(message);return true;}catch(e){setError((e as Error).message);return false;}finally{setBusy(false);}
  }
  async function complete(item:OrganizerItem){if(await patchItem(item.id,{status:item.status==='done'?'open':'done'},item.status==='done'?'Reopened.':'Done. One less thing on your mind.'))setUndo({id:item.id,status:item.status});}
  async function captureNote(event:FormEvent){
    event.preventDefault();if(!capture.trim())return;setBusy(true);setError('');
    try {const result=await api<{item:OrganizerItem;suggestion:CaptureSuggestion}>('/api/capture',{method:'POST',body:JSON.stringify({text:capture})});setCapture('');setSuggestion(result);await reload();notify('Saved to your inbox.');}
    catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  function applySuggestion(){if(!suggestion)return;setEditingId(suggestion.item.id);setEditingVersion(suggestion.item.updatedAt);setEditing({...suggestion.item,...suggestion.suggestion,timezone:settings.timezone});setSuggestion(null);}
  async function generateBriefing(){setBusy(true);try{const data=await api<{text:string}>('/api/briefing');setBriefing(data.text);setError('');}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  function editSettings(patch:Partial<OrganizerSettings>){settingsDraftDirty.current=true;++settingsDraftRevision.current;settingsEdits.current={...settingsEdits.current,...patch};setSettings(current=>({...current,...patch}));}
  async function saveSettings(event:FormEvent){
    event.preventDefault();setBusy(true);const revision=settingsDraftRevision.current;
    try{
      // Saving an unrelated preference must not restore stale consent after a texted STOP.
      const submitted={...settingsEdits.current};
      const result=await api<{settings:OrganizerSettings}>('/api/settings',{method:'PUT',body:JSON.stringify(submitted)});
      for(const key of Object.keys(submitted) as (keyof OrganizerSettings)[])if(settingsEdits.current[key]===submitted[key])delete settingsEdits.current[key];
      if(settingsDraftRevision.current===revision){settingsDraftDirty.current=false;setSettings(result.settings);}
      setSmsRevision(value=>value+1);await reload();notify(settingsDraftDirty.current?'Saved. Your newer changes still need saving.':'Preferences saved.');
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  async function exportData(){setBusy(true);try{const data=await api('/api/export');const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download=`daybook-${today}.json`;link.click();URL.revokeObjectURL(url);notify('Your export is ready.');}catch(e){setError((e as Error).message);}finally{setBusy(false);}}

  const active=items.filter(i=>i.status!=='done'&&i.status!=='archived');
  const taskItems=active.filter(i=>i.kind==='task'||i.kind==='appointment');
  const daily = buildBriefing(items,settings);
  const appointments=daily.sections.appointments;
  const calendarToday=eventsOnDay(calendar.events,today,settings.timezone);
  const due=daily.sections.deadlines;
  const appointmentIds = new Set(appointments.map(item=>item.id));
  const todayList=[...new Map([...due,...daily.sections.next].filter(item=>!appointmentIds.has(item.id)).map(item=>[item.id,item])).values()];
  const focus=active.filter(item=>item.kind==='task'&&item.status==='open');
  const upcoming:UpcomingEntry[]=[
    ...active.filter(i=>i.status!=='someday').flatMap<UpcomingEntry>(item=>{
      const dates=[item.dueDate,item.scheduledAt?dateKey(settings.timezone,new Date(item.scheduledAt)):null]
        .filter((date):date is string=>!!date&&date>today).sort();
      return dates.length?[{item,date:dates[0]}]:[];
    }),
    ...upcomingCalendarEvents(calendar.events,today,settings.timezone),
  ].sort((a,b)=>a.date.localeCompare(b.date)).slice(0,5);
  const waiting=active.filter(i=>i.status==='waiting');
  const inbox=active.filter(i=>isPendingReview(i,today));
  const matched=items.filter(i=>i.status!=='archived'&&(showDone||i.status!=='done')&&`${i.title} ${i.body} ${i.company} ${i.nextAction}`.toLowerCase().includes(search.toLowerCase()));
  const viewItems=matched.filter(i=>view==='inbox'?i.kind==='note':view==='tasks'?['task','appointment'].includes(i.kind):view==='people'?['person','deal'].includes(i.kind):view==='projects'?i.kind==='project':true);
  const field=(name:keyof ItemInput,value:unknown)=>setEditing(current=>current?{...current,[name]:value}:current);

  function ItemRow({item,compact=false}:{item:OrganizerItem;compact?:boolean}){
    const Icon=iconFor(item.kind);const time=item.scheduledAt?new Intl.DateTimeFormat('en-US',{hour:'numeric',minute:'2-digit',timeZone:settings.timezone}).format(new Date(item.scheduledAt)):'';
    const overdue=!!item.dueDate&&item.dueDate<today&&item.status!=='done';
    return <article className={`item-row ${item.status==='done'?'is-done':''} ${compact?'compact':''}`}>
      {['task','appointment'].includes(item.kind)?<button className={`complete-toggle ${item.status==='done'?'checked':''}`} aria-label={`${item.status==='done'?'Reopen':'Complete'} ${item.title}`} disabled={busy} onClick={()=>complete(item)}>{item.status==='done'?<Check size={15}/>:null}</button>:<span className={`kind-icon ${item.kind}`}><Icon size={19}/></span>}
      <button className="item-main" onClick={()=>item.kind==='project'?openProject(item.id):openEditor(item.kind,item)}><strong>{item.title}</strong><span className="item-meta">{item.kind==='appointment'&&time&&<span>{time}</span>}{item.dueDate&&<span className={overdue?'overdue':''}>{overdue?'Overdue · ':''}{dateLabel(item.dueDate,today)}</span>}{item.company&&<span>{item.company}</span>}{item.stage&&<span>{item.stage}</span>}{item.status==='waiting'&&<span>Waiting</span>}{item.status==='someday'&&<span>Someday</span>}{item.deferUntil&&item.deferUntil>today&&<span>Returns {dateLabel(item.deferUntil,today)}</span>}{item.nextAction&&<span className="next-action">{item.nextAction}</span>}</span></button>
      {item.priority===3&&<span className="priority-mark" title="High priority">!</span>}
      {['task','appointment'].includes(item.kind)&&item.status!=='done'&&<button className="icon-button row-action" title="Defer" aria-label={`Defer ${item.title}`} onClick={()=>{setDeferItem(item);setDeferDate(item.deferUntil||'');}}><Clock3 size={17}/></button>}
      <button className="icon-button row-action" aria-label={`Edit ${item.title}`} onClick={()=>openEditor(item.kind,item)}><MoreHorizontal size={18}/></button>
    </article>;
  }
  function Empty({title,body,kind='task'}:{title:string;body:string;kind?:ItemKind}){return <div className="empty-state"><div className="empty-icon"><Plus size={22}/></div><h3>{title}</h3><p>{body}</p><button className="button secondary" onClick={()=>openEditor(kind)}>Add {kinds.find(k=>k.value===kind)?.label.toLowerCase()}</button></div>;}
  function UpcomingRow({entry}:{entry:UpcomingEntry}){
    if('item' in entry)return <button className="upcoming-item" onClick={()=>entry.item.kind==='project'?openProject(entry.item.id):openEditor(entry.item.kind,entry.item)}><span className="date-tile">{dateLabel(entry.date,today)}</span><strong>{entry.item.title}</strong><ChevronRight size={15}/></button>;
    const event=entry.event,href=calendarLink(event.htmlLink);
    const content=<><span className="date-tile">{dateLabel(entry.date,today)}</span><span className="upcoming-details"><strong>{event.title}</strong><span>{calendarTime(event,settings.timezone)}</span><span>{event.accountEmail}</span></span>{href&&<ChevronRight size={15} aria-hidden="true"/>}</>;
    return href?<a className="upcoming-item" href={href} target="_blank" rel="noopener noreferrer" aria-label={`Open ${event.title} in Google Calendar`}>{content}</a>:<div className="upcoming-item">{content}</div>;
  }

  if(!auth)return <main className="auth-screen"><span className="brand-mark">D</span><p>{error||'Opening your day…'}</p>{error&&<button className="button" onClick={()=>window.location.reload()}>Retry</button>}</main>;
  if(!auth.authenticated)return <main className="auth-screen"><section className="auth-card"><div className="brand"><span className="brand-mark">D</span><span>daybook<span className="brand-period">.</span></span></div><span className="eyebrow">YOUR PRIVATE ORGANIZER</span><h1>{auth.setupRequired?'Make room for what matters.':'Welcome back.'}</h1><p>{auth.setupRequired?'One place for your plans, people, and everything you want to remember. Create your private password to begin.':'Your notes and commitments are right where you left them.'}</p><form onSubmit={login}>{auth.setupRequired&&<label>Private setup key<input type="password" name="setup-token" value={setupToken} onChange={e=>setSetupToken(e.target.value)} autoComplete="off" required/></label>}<label>{auth.setupRequired?'Choose a password':'Password'}<input type="password" autoComplete={auth.setupRequired?'new-password':'current-password'} minLength={auth.setupRequired?12:1} value={password} onChange={e=>setPassword(e.target.value)} placeholder={auth.setupRequired?'At least 12 characters':''} required autoFocus/></label>{error&&<p role="alert" className="error-text">{error}</p>}<button className="button full" disabled={busy}>{busy?<LoaderCircle className="spin" size={18}/>:null}{auth.setupRequired?'Create my space':'Open Daybook'}<ArrowRight size={17}/></button></form><div className="auth-foot"><ShieldCheck size={16}/>Your life stays private.</div></section></main>;

  return <div className="app-shell">
    <aside className="sidebar"><div className="brand"><span className="brand-mark">D</span><span>daybook<span className="brand-period">.</span></span></div><div className="workspace-label">YOUR PERSONAL SPACE</div><nav aria-label="Main navigation">{navigation.map(({id,label,icon:Icon})=><button key={id} aria-label={label} className={`nav-item ${view===id?'selected':''}`} onClick={()=>{setView(id);setSelectedProjectId(null);setSearch('');}}><Icon size={19}/><span>{label}</span>{id==='inbox'&&inbox.length>0&&<span className="nav-count">{inbox.length}</span>}</button>)}{isLocalWorkspace&&<a className="nav-item" href="/daybook" style={{textDecoration:'none'}}><MessageCircle size={19}/><span>Daybook &amp; Ash</span></a>}</nav><div className="sidebar-note"><span className="small-label">A LITTLE LESS TO CARRY</span><p>Capture it here.<br/>Come back when it counts.</p><button onClick={()=>captureInput.current?.focus()}>Add a thought <Plus size={16}/></button></div><div className="sidebar-bottom"><button className={`nav-item ${view==='settings'?'selected':''}`} onClick={()=>setView('settings')}><Settings2 size={19}/>Preferences</button><div className="profile"><span className="avatar">{settings.displayName.slice(0,1).toUpperCase()}</span><div><strong>{settings.displayName}</strong><span>Private organizer</span></div>{!auth.desktopAccess&&<button className="icon-button" aria-label="Sign out" onClick={logout}><LogOut size={16}/></button>}</div></div></aside>
    <div className="main-shell"><header className="topbar"><span className="breadcrumb">Your space <ChevronRight size={14}/> {navigation.find(n=>n.id===view)?.label||'Preferences'}</span><span className="topbar-right"><button className="phone-help-button" onClick={()=>setPhoneHelp(true)}><Smartphone size={15}/>iPhone setup</button><ShieldCheck size={15}/> Private <span className="divider"/><span>{new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',timeZone:settings.timezone}).format(new Date())}</span></span></header>
      <main className="main-content"><div className="page-heading"><div><span className="eyebrow">{view==='today'?new Intl.DateTimeFormat('en-US',{weekday:'long',month:'long',day:'numeric',timeZone:settings.timezone}).format(new Date()):'YOUR SPACE, ORGANIZED'}</span><h1>{view==='today'?'Today':navigation.find(n=>n.id===view)?.label||'Preferences'}<span className="heading-period">.</span></h1><p>{view==='today'?`A clear starting point, ${settings.displayName}.`:view==='inbox'?'A few decisions. A little less to carry.':view==='tasks'?'Commitments with a next step.':view==='people'?'Remember the person. Keep the promise.':view==='projects'?'Give your ideas somewhere to land.':view==='food'?'Remember where to go and what to order.':'Make Daybook fit your day.'}</p></div>{view!=='settings'&&view!=='food'&&!selectedProject&&<button className="button secondary add-item" onClick={()=>openEditor(view==='people'?'person':view==='projects'?'project':'task')}><Plus size={17}/>Add {view==='people'?'person':view==='projects'?'project':'task'}</button>}</div>
      {error&&<div className="error-banner" role="alert"><span>{error}</span><button className="icon-button" aria-label="Dismiss error" onClick={()=>setError('')}><X size={17}/></button></div>}
      {view!=='settings'&&view!=='food'&&!selectedProject&&<form className="capture-box" onSubmit={captureNote}><span className="capture-symbol"><Plus size={21}/></span><textarea ref={captureInput} value={capture} onChange={e=>setCapture(e.target.value)} placeholder="What's on your mind? A to-do, a person, a half-formed idea…" aria-label="Capture a thought" rows={2} maxLength={20000} onKeyDown={e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}/><div className="capture-actions"><span>{integrations.ai?<><Sparkles size={13}/>AI helps sort it</>:'Saved exactly as you write it'}</span><button className="button" disabled={busy||!capture.trim()}>{busy?<LoaderCircle size={16} className="spin"/>:<ArrowRight size={17}/>}<span>Capture</span></button></div></form>}
      {suggestion&&view!=='inbox'&&view!=='food'&&!selectedProject&&items.some(item=>item.id===suggestion.item.id&&item.updatedAt===suggestion.item.updatedAt&&isPendingReview(item,today))&&<div className="suggestion-panel"><Sparkles size={20}/><div><strong>Saved. {suggestion.suggestion.kind!=='note'?`This looks like a ${suggestion.suggestion.kind}.`:'Keep it as a note, or give it a next step.'}</strong><p>{suggestion.suggestion.clarification||suggestion.suggestion.title}</p></div><button className="button secondary" onClick={applySuggestion}>Review & organize</button><button className="icon-button" aria-label="Review later" onClick={()=>setSuggestion(null)}><X size={17}/></button></div>}
      {loading&&<div className="loading-line"><LoaderCircle size={15} className="spin"/> Updating your space…</div>}

      {view==='today'&&<div className="today-layout"><div className="today-primary"><div className="day-overview"><div><span className="overview-number">{appointments.length+calendarToday.length}</span><span>appointments today</span></div><div><span className="overview-number">{due.length}</span><span>due or overdue</span></div><div><span className="overview-number">{inbox.length}</span><span>ready to review</span></div></div>
        {inbox.length>0&&<section className="review-prompt"><div><strong>{inbox.length} {inbox.length===1?'thought is':'thoughts are'} ready to review</strong><p>{emailTriage?`${active.filter(item=>isPendingReview(item,today)&&emailTriage.assessments[item.id]?.priority==='important').length} emails flagged important. Review them before turning them into commitments.`:'Decide what needs action, what to save, and what can wait.'}</p></div><button className="button secondary small" onClick={()=>setView('inbox')}>Review Inbox<ArrowRight size={15}/></button></section>}
        {appointments.length>0&&<section className="panel"><div className="section-heading"><h2><CalendarDays size={18}/>On the calendar</h2><span className="small-label">TODAY</span></div>{appointments.map(item=><ItemRow key={item.id} item={item}/>)}</section>}
        {(calendarToday.length>0||calendar.staleAccounts.length>0||calendarError||autoRefreshError)&&<section className="panel calendar-panel"><div className="section-heading"><h2><CalendarDays size={18}/>From Google Calendar</h2><span className="small-label">TODAY</span></div>{(calendar.staleAccounts.length>0||calendarError||autoRefreshError)&&<p className="connection-notice">{calendarError||autoRefreshError||'Your calendar needs a refresh. These saved events may have changed.'} <button className="inline-link" onClick={()=>setView('settings')}>Open connections</button></p>}{calendarToday.map(event=><article className="item-row" key={`${event.accountId}:${event.id}`}><span className="kind-icon"><CalendarDays size={18}/></span><div className="calendar-event-main"><strong>{event.title}</strong><span className="item-meta">{calendarTime(event,settings.timezone)}{event.location&&` · ${event.location}`}</span><span className="calendar-account">{event.accountEmail}</span></div>{calendarLink(event.htmlLink)&&<a href={calendarLink(event.htmlLink)} target="_blank" rel="noreferrer" aria-label={`Open ${event.title} in Google Calendar`}><ArrowRight size={18}/></a>}</article>)}</section>}
        <section className="panel focus-panel"><div className="section-heading"><div><h2><Sun size={19}/>A good place to start</h2><p>Deadlines first. Then a few useful next steps.</p></div><span className="count-badge">{todayList.length}</span></div>{todayList.length?todayList.map(item=><ItemRow key={item.id} item={item}/>):<Empty title="A little breathing room." body="Add your next commitment or capture whatever is on your mind."/>}{focus.length>todayList.length&&<button className="panel-link" onClick={()=>setView('tasks')}>See all {focus.length} open tasks<ArrowRight size={15}/></button>}</section>
        <ProjectResumeCards projects={resumeProjects} onOpen={openProject} onAllProjects={allProjects} onAddProject={()=>openEditor('project')}/>
        <section className="panel"><div className="section-heading"><h2><Clock3 size={18}/>Waiting on someone</h2><span className="count-badge">{waiting.length}</span></div>{waiting.length?waiting.slice(0,4).map(item=><ItemRow key={item.id} item={item} compact/>):<p className="quiet-empty">Nothing waiting. When a reply or decision is out of your hands, put it here.</p>}</section>
      </div><aside className="today-aside"><section className="brief-card"><div className="brief-icon"><MessageCircle size={22}/></div><span className="eyebrow">YOUR DAILY BRIEF</span><h2>The day,<br/>at a glance.</h2><p>{settings.digestEnabled&&settings.smsConsent&&integrations.smsVerified&&integrations.scheduler?`Your daily text is set for ${settings.digestTime}.`:'A short briefing of your appointments, deadlines, and next steps.'}</p><button className="button" onClick={generateBriefing} disabled={busy}>Read my briefing<ArrowRight size={16}/></button>{briefing&&<pre className="brief-text">{briefing}</pre>}<button className="text-link" onClick={()=>setView('settings')}><Bell size={14}/>{integrations.sms?'Reminder preferences':'Set up daily texting'}</button></section><section className="upcoming"><div className="section-heading"><h2>Coming up</h2><CalendarDays size={17}/></div>{upcoming.length?upcoming.map(entry=><UpcomingRow key={'item' in entry?`item:${entry.item.id}`:`google:${entry.event.accountId}:${entry.event.id}`} entry={entry}/>):<p className="quiet-empty">Upcoming dates will appear here.</p>}</section><div className="gentle-note"><Lightbulb size={19}/><p>An idea doesn't need a deadline. Save it now; decide later.</p></div></aside></div>}

      {view==='food'&&<FoodJournal timezone={settings.timezone}/>}
      {view==='inbox'&&<ReviewQueue items={items} timezone={settings.timezone} emailTriage={emailTriage} emailError={emailError} onChanged={reload} onOrganize={organizeCapture} onEdit={item=>openEditor(item.kind,item)}/> }

      {view==='projects'&&selectedProject&&<ProjectResume key={selectedProject.project.id} context={selectedProject} busy={busy} onBack={allProjects} onEdit={item=>openEditor(item.kind,item)} onAdd={addProjectItem} onComplete={item=>void complete(item)}/>}

      {['tasks','people','projects'].includes(view)&&!(view==='projects'&&selectedProject)&&<section className="panel list-panel"><div className="list-toolbar"><div className="search-box"><Search size={17}/><input aria-label="Search this view" placeholder={`Search ${view==='people'?'people and deals':view==='projects'?'projects and ideas':view}…`} value={search} onChange={e=>setSearch(e.target.value)}/></div><label className="inline-check"><input type="checkbox" checked={showDone} onChange={e=>setShowDone(e.target.checked)}/>Show completed</label>{view==='people'&&<button className="button secondary small" onClick={()=>openEditor('deal')}><Plus size={15}/>Deal</button>}</div><div className="section-heading"><h2 ref={view==='projects'?projectListHeading:undefined} tabIndex={view==='projects'?-1:undefined}>{search?'Search results':view==='inbox'?'Captured thoughts':view==='tasks'?'Your commitments':view==='people'?'Your connections':'Your possibilities'}</h2><span className="count-badge">{viewItems.length}</span></div>{viewItems.length?viewItems.map(item=><ItemRow key={item.id} item={item}/>):<Empty title={search?'No matches yet.':view==='inbox'?'Clear head. Open inbox.':view==='people'?'Start with a conversation.':view==='projects'?'Every project starts somewhere.':'Your next step starts here.'} body={search?'Try a different name or phrase.':view==='inbox'?'Use the capture box above. Sorting can wait.':view==='people'?'Add a person, the context you want to remember, and your next follow-up.':view==='projects'?'Add an active project, or capture an idea for someday.':'Add a task with a due date, or an appointment with a time.'} kind={view==='inbox'?'note':view==='people'?'person':view==='projects'?'project':'task'}/>}</section>}

      {view==='settings'&&<div className="settings-layout"><form className="panel settings-form" onSubmit={saveSettings}><div className="section-heading"><h2>Your day, your way</h2></div><label>Your name<input value={settings.displayName} maxLength={80} required onChange={e=>editSettings({displayName:e.target.value})}/></label><div className="form-grid"><label>Timezone<select value={settings.timezone} onChange={e=>editSettings({timezone:e.target.value})}>{Array.from(new Set([settings.timezone,'America/Los_Angeles','America/Denver','America/Chicago','America/New_York','Europe/London','Europe/Paris','Australia/Sydney','UTC'])).map(zone=><option key={zone}>{zone}</option>)}</select></label><label>Daily briefing time<input type="time" value={settings.digestTime} onChange={e=>editSettings({digestTime:e.target.value})} required/></label></div><div className="form-divider"/><h3>Text messages</h3><p className="field-help">Your assistant needs a connected texting service before it can send or receive messages.</p><label>Your mobile number<input type="tel" placeholder="+1…" value={settings.phone} onChange={e=>editSettings({phone:e.target.value})}/></label><label className="inline-check"><input type="checkbox" checked={settings.smsConsent} onChange={e=>editSettings({smsConsent:e.target.checked})}/>I agree to Daybook texts at this number: one daily briefing if enabled, requested tests and replies to my messages. Message and data rates may apply. Reply STOP to opt out or HELP for help.</label><p className="field-help">Read the <a href="/texting" target="_blank" rel="noopener noreferrer">texting terms &amp; help</a> and <a href="/privacy" target="_blank" rel="noopener noreferrer">privacy policy</a>.</p><label className="inline-check"><input type="checkbox" checked={settings.digestEnabled} onChange={e=>editSettings({digestEnabled:e.target.checked})}/>Send one daily briefing</label>{!integrations.sms&&<p className="status-note">Texting is not connected yet. Saving preferences does not send a message.</p>}<div className="settings-actions"><button className="button" disabled={busy}>Save preferences<Check size={17}/></button>{!auth.desktopAccess&&<button type="button" className="button secondary" onClick={logout}>Sign out<LogOut size={16}/></button>}</div></form><div><section className="panel connections"><div className="section-heading"><h2>Connections</h2></div>{[{label:'Saved records',on:integrations.cloud,yes:'Cloud storage connected',no:'Saved on this computer'},{label:'AI organization',on:integrations.ai,yes:'Model connected',no:'Notes still save without AI'},{label:'Two-way texting',on:!!integrations.smsVerified,yes:'Incoming phone connection verified',no:integrations.sms?'Connect your phone below':'Account setup pending'}].map(connection=><div className="connection-row" key={connection.label}><span className={`connection-icon ${connection.on?'active':''}`}>{connection.on?<Check size={16}/>:<Circle size={14}/>}</span><div><strong>{connection.label}</strong><span>{connection.on?connection.yes:connection.no}</span></div></div>)}</section><SMSConnectionPanel revision={smsRevision} unsaved={settingsDraftDirty.current} onChanged={()=>void reload()}/><section className="panel delivery-panel"><div className="section-heading"><h2>Daily text history</h2></div>{deliveries.length?deliveries.map(delivery=><div className="connection-row" key={delivery.localDay}><div><strong>{delivery.localDay} · {delivery.status}</strong><span>{delivery.errorCode||"Provider status recorded"}</span></div></div>):<p className="quiet-empty">No daily texts have been sent yet.</p>}</section><section className="panel export-panel"><ArrowDownToLine size={24}/><h3>Your information belongs to you.</h3><p>Download your saved records and preferences as a readable file.</p><button className="button secondary" disabled={busy} onClick={exportData}>Export my organizer</button></section></div></div>}
      {view==='settings'&&<div className="integration-layout"><div><GoogleConnections expectedEmail={expectedGoogleEmail} onChanged={()=>void reload()}/><ChatImport onImported={()=>void reload()}/></div><IPhoneSetup/></div>}
      <footer className="page-footer"><span>One place to put it down.</span><a href="/privacy" target="_blank" rel="noopener noreferrer">Privacy & data use</a><span>{integrations.cloud?'Saved across your devices':'Local preview · cloud connection pending'}</span></footer>
      </main></div>
    <nav className="mobile-nav" aria-label="Mobile navigation">{navigation.map(({id,label,icon:Icon})=><button key={id} aria-label={label} className={view===id?'selected':''} onClick={()=>{setView(id);setSelectedProjectId(null);setSearch('');}}><Icon size={21}/><span>{id==='people'?'People':id==='projects'?'Projects':id==='food'?'Food':label}</span></button>)}<button className={view==='settings'?'selected':''} aria-label="Preferences" onClick={()=>setView('settings')}><Settings2 size={21}/><span>Settings</span></button></nav>
    {notice&&<div className="toast" role="status"><Check size={17}/><span>{notice}</span>{undo&&<button onClick={async()=>{await patchItem(undo.id,{status:undo.status},'Restored.');setUndo(null);}}><Undo2 size={14}/>Undo</button>}</div>}

    <dialog ref={phoneDialog} className="phone-help-dialog" onClose={()=>setPhoneHelp(false)}><div className="dialog-heading"><h2>Keep Daybook close</h2><button className="icon-button" aria-label="Close iPhone setup" onClick={()=>{phoneDialog.current?.close();setPhoneHelp(false);}}><X size={20}/></button></div><IPhoneSetup/></dialog>
    <dialog ref={editor} className="editor-dialog" onClose={()=>{setEditing(null);setEditingId(null);setEditingVersion(null);}}>{editing&&<form onSubmit={saveItem}><div className="dialog-heading"><div><span className="eyebrow">{editingId?'MAKE IT YOURS':'A LITTLE MORE CLARITY'}</span><h2>{editingId?'Edit item':'Add to Daybook'}</h2></div><button type="button" className="icon-button" aria-label="Close editor" onClick={closeEditor}><X size={21}/></button></div>{error&&<p role="alert" className="error-text">{error}</p>}<div className="kind-selector">{kinds.map(kind=><button type="button" key={kind.value} className={editing.kind===kind.value?'active':''} onClick={()=>field('kind',kind.value)}>{kind.label}</button>)}</div><label>{editing.kind==='person'?'Name':'Title'}<input required maxLength={300} value={editing.title} onChange={e=>field('title',e.target.value)} autoFocus/></label><label>Notes<textarea rows={4} maxLength={20000} value={editing.body||''} onChange={e=>field('body',e.target.value)} placeholder="The context you'll want to remember."/></label>
      {editing.kind==='person'&&<><div className="form-grid"><label>Email<input type="email" value={editing.email||''} onChange={e=>field('email',e.target.value)}/></label><label>Phone<input type="tel" value={editing.phone||''} onChange={e=>field('phone',e.target.value)}/></label></div><label>Company or context<input value={editing.company||''} onChange={e=>field('company',e.target.value)}/></label></>}
      {editing.kind==='deal'&&<><div className="form-grid"><label>Stage<select value={editing.stage||'Lead'} onChange={e=>field('stage',e.target.value)}>{['Lead','Conversation','Proposal','Negotiation','Won','Lost'].map(s=><option key={s}>{s}</option>)}</select></label><label>Value, if known<input type="number" min="0" step="0.01" value={editing.value??''} onChange={e=>field('value',e.target.value?Number(e.target.value):null)}/></label></div><label>Currency<input maxLength={3} value={editing.currency||'USD'} onChange={e=>field('currency',e.target.value.toUpperCase())}/></label></>}
      {editing.kind!=='note'&&<><label>Next action<input maxLength={1000} value={editing.nextAction||''} onChange={e=>field('nextAction',e.target.value)} placeholder="One concrete step."/></label><div className="form-grid"><label>{editing.kind==='person'||editing.kind==='deal'?'Follow-up date':'Due date'}<input type="date" value={editing.dueDate||''} onChange={e=>field('dueDate',e.target.value||null)}/></label><label>Priority<select value={editing.priority||2} onChange={e=>field('priority',Number(e.target.value))}><option value={1}>Low</option><option value={2}>Normal</option><option value={3}>High</option></select></label></div></>}
      {editing.kind==='appointment'&&<label>Appointment time · this device's timezone<input type="datetime-local" value={localDateTime(editing.scheduledAt)} onChange={e=>field('scheduledAt',e.target.value?new Date(e.target.value).toISOString():null)}/><span className="field-help">Leave blank if the time is still unconfirmed.</span></label>}
      <div className="form-grid"><label>Status<select value={editing.status||'open'} onChange={e=>field('status',e.target.value)}><option value="open">Active</option><option value="waiting">Waiting on someone</option><option value="someday">Someday / paused</option><option value="done">Completed</option><option value="archived">Archived</option></select></label>{editing.kind!=='person'&&<label>Related person<select value={editing.contactId||''} onChange={e=>field('contactId',e.target.value||null)}><option value="">No person linked</option>{items.filter(i=>i.kind==='person'&&i.id!==editingId).map(i=><option key={i.id} value={i.id}>{i.title}</option>)}</select></label>}</div>
      {editing.kind!=='project'&&<label>Related project<select value={editing.projectId||''} onChange={e=>field('projectId',e.target.value||null)}><option value="">No project linked</option>{items.filter(i=>i.kind==='project'&&i.id!==editingId).map(i=><option key={i.id} value={i.id}>{i.title}</option>)}</select></label>}
      {editing.rawText&&<details className="original-note"><summary>Original capture</summary><p>{editing.rawText}</p></details>}
      <div className="dialog-footer"><button type="button" className="button secondary" onClick={closeEditor}>Cancel</button><button className="button" disabled={busy}>{busy?<LoaderCircle size={17} className="spin"/>:<Check size={17}/>}Save item</button></div></form>}</dialog>
    <dialog ref={deferDialog} className="defer-dialog" onClose={()=>setDeferItem(null)}>{deferItem&&<form onSubmit={async e=>{e.preventDefault();if(await patchItem(deferItem.id,{deferUntil:deferDate||null},deferDate?'Deferred. The original deadline stays the same.':'Deferral removed.')){deferDialog.current?.close();setDeferItem(null);}}}><div className="dialog-heading"><h2>A better time for this</h2><button type="button" className="icon-button" aria-label="Close deferral" onClick={()=>deferDialog.current?.close()}><X size={20}/></button></div><p>{deferItem.title}</p>{error&&<p role="alert" className="error-text">{error}</p>}<label>Bring it back on<input type="date" value={deferDate} onChange={e=>setDeferDate(e.target.value)}/></label><p className="field-help">Its deadline stays {deferItem.dueDate?dateLabel(deferItem.dueDate,today):'unchanged'}. Due and overdue tasks still appear in Today.</p><div className="dialog-footer"><button type="button" className="button secondary" onClick={()=>deferDialog.current?.close()}>Cancel</button><button className="button" disabled={busy}>Save</button></div></form>}</dialog>
  </div>;
}
