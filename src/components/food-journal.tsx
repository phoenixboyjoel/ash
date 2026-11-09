'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Archive, ArrowUpRight, Bike, Check, Heart, MapPin, Pencil, Plus, RefreshCw, Search, Star, Trash2, Utensils, X } from 'lucide-react';
import { filterFoodVisits, foodInput, type FoodChannel, type FoodDish, type FoodFilter, type FoodVerdict, type FoodVisit, type FoodVisitInput } from '@/lib/food-types';
import './food-journal.css';

async function foodRequest<T>(path='',init?:RequestInit):Promise<T> {
  const response=await fetch(`/api/food${path}`,{cache:'no-store',...init,headers:{'Content-Type':'application/json',...init?.headers}});
  const data=await response.json().catch(()=>({error:'The connection was interrupted. Your draft is still here.'}));
  if(!response.ok)throw new Error(data.error || 'Your food journal could not be updated.');
  return data;
}
const dishBlank=():FoodDish=>({name:'',orderAgain:'unsure',notes:''});
const dateLabel=(value:string)=>new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeZone:'UTC'}).format(new Date(`${value}T12:00:00Z`));
const verdictLabel:Record<FoodVerdict,string>={yes:'Order again',no:'Skip next time',maybe:'Maybe again',unsure:'Not rated yet'};

export default function FoodJournal({timezone}:{timezone:string}) {
  const [visits,setVisits]=useState<FoodVisit[]>([]);
  const [channel,setChannel]=useState<FoodChannel>('restaurant');
  const [filter,setFilter]=useState<FoodFilter>('all');
  const [search,setSearch]=useState('');
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [draft,setDraft]=useState<FoodVisitInput|null>(null);
  const [editError,setEditError]=useState('');
  const [editing,setEditing]=useState<FoodVisit|null>(null);
  const [requestId,setRequestId]=useState('');
  const [undo,setUndo]=useState<FoodVisit|null>(null);
  const dialog=useRef<HTMLDialogElement>(null);
  const generation=useRef(0);
  const draftRef=useRef(draft);draftRef.current=draft;
  const blank=(mode:FoodChannel,status:'visited'|'want-to-try'='visited'):FoodVisitInput=>({channel:mode,restaurant:'',location:'',cuisine:'',status,visitedOn:status==='visited'?new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()):null,rating:null,wouldReturn:'unsure',dishes:[dishBlank()],notes:'',archived:false});
  const refresh=useCallback(async()=>{
    const request=++generation.current;setLoading(true);
    try {const data=await foodRequest<{visits:FoodVisit[]}>();if(request===generation.current){setVisits(data.visits);setError('');}}
    catch(e){if(request===generation.current)setError((e as Error).message);}
    finally{if(request===generation.current)setLoading(false);}
  },[]);
  useEffect(()=>{
    void refresh();
    const focus=()=>{if(!draftRef.current&&document.visibilityState==='visible')void refresh();};
    window.addEventListener('focus',focus);document.addEventListener('visibilitychange',focus);
    return()=>{++generation.current;window.removeEventListener('focus',focus);document.removeEventListener('visibilitychange',focus);};
  },[refresh]);
  useEffect(()=>{if(draft&&!dialog.current?.open)dialog.current?.showModal();},[draft]);
  function openNew(status:'visited'|'want-to-try',place?:FoodVisit) {
    setEditing(null);setRequestId(crypto.randomUUID());setEditError('');
    setDraft({...blank(place?.channel||channel,status),...(place?{restaurant:place.restaurant,location:place.location,cuisine:place.cuisine}:{})});
  }
  function openEdit(visit:FoodVisit){setEditing(visit);setRequestId(visit.id);setEditError('');setDraft({...foodInput(visit),dishes:visit.dishes.length?visit.dishes.map(dish=>({...dish})):[dishBlank()]});}
  function closeEditor(){if(busy)return;dialog.current?.close();setDraft(null);setEditError('');}
  function change(patch:Partial<FoodVisitInput>){setDraft(current=>current?{...current,...patch}:null);}
  function changeDish(index:number,patch:Partial<FoodDish>){setDraft(current=>current?{...current,dishes:current.dishes.map((dish,i)=>i===index?{...dish,...patch}:dish)}:null);}
  async function save(event:FormEvent) {
    event.preventDefault();if(!draft||busy)return;setBusy(true);setEditError('');
    const visit={...draft,dishes:draft.dishes.filter(dish=>dish.name.trim()||dish.notes.trim()||dish.orderAgain!=='unsure')};
    try {
      const result=await foodRequest<{visit:FoodVisit}>(editing?`/${editing.id}`:'',{method:editing?'PATCH':'POST',body:JSON.stringify(editing?{visit,expectedUpdatedAt:editing.updatedAt}:{id:requestId,visit})});
      ++generation.current;setLoading(false);setVisits(current=>[result.visit,...current.filter(entry=>entry.id!==result.visit.id)]);
      setChannel(result.visit.channel);setFilter(result.visit.archived?'archived':result.visit.status==='want-to-try'?'want-to-try':'all');setSearch('');
      dialog.current?.close();setDraft(null);setNotice(editing?'Food entry updated.':visit.status==='want-to-try'?'Saved to your places to try.':'Saved. Future you will know what to order.');setUndo(null);
    }catch(e){setEditError((e as Error).message);}finally{setBusy(false);}
  }
  async function archive(visit:FoodVisit,archived:boolean) {
    setBusy(true);setError('');
    try {
      const result=await foodRequest<{visit:FoodVisit}>(`/${visit.id}`,{method:'PATCH',body:JSON.stringify({visit:{...foodInput(visit),archived},expectedUpdatedAt:visit.updatedAt})});
      ++generation.current;setLoading(false);setVisits(current=>current.map(entry=>entry.id===visit.id?result.visit:entry));
      setUndo(archived?result.visit:null);setNotice(archived?'Entry archived. You can restore it anytime.':'Entry restored.');
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  const visible=filterFoodVisits(visits,filter,search,channel);
  const active=visits.filter(visit=>!visit.archived&&visit.channel===channel);
  const count=(choice:FoodFilter)=>filterFoodVisits(visits,choice,'',channel).length;
  const cities=Array.from(new Set(active.map(visit=>visit.location).filter(Boolean)));
  const modeLabel=channel==='restaurant'?'Eating out':'DoorDash';
  return <div className="food-journal">
    <div className="food-channel" role="group" aria-label="Food journal type">
      <button aria-pressed={channel==='restaurant'} className={channel==='restaurant'?'selected':''} onClick={()=>{setChannel('restaurant');setFilter('all');}}><Utensils size={19}/>Eating out<span>Restaurant visits</span></button>
      <button aria-pressed={channel==='doordash'} className={channel==='doordash'?'selected':''} onClick={()=>{setChannel('doordash');setFilter('all');}}><Bike size={20}/>DoorDash<span>Orders at home</span></button>
    </div>
    <section className="food-intro"><div><span className="eyebrow">{modeLabel.toUpperCase()} · YOUR TASTE, REMEMBERED</span><h2>{channel==='restaurant'?'Good places. Great orders.':'Keep the orders worth repeating.'}</h2><p>{channel==='restaurant'?'A little memory of where you ate, what you loved, and what to skip next time.':'Save what arrived well, what tasted good, and what you’d order again.'}</p></div><div className="food-add-actions"><button className="button" onClick={()=>openNew('visited')}><Plus size={17}/>{channel==='restaurant'?'Log a meal':'Log an order'}</button><button className="button secondary" onClick={()=>openNew('want-to-try')}>Save a place to try</button></div></section>
    {error&&<p className="error-banner" role="alert">{error}<button className="button secondary small" onClick={()=>void refresh()}>Retry</button></p>}
    {notice&&<div className="food-notice" role="status"><Check size={16}/><span>{notice}</span>{undo&&<button type="button" className="button secondary small" disabled={busy} onClick={()=>void archive(undo,false)}>Undo archive</button>}<button type="button" className="icon-button" aria-label="Dismiss food journal message" onClick={()=>{setNotice('');setUndo(null);}}><X size={16}/></button></div>}
    <section className="panel food-list-panel" aria-label={`${modeLabel} memories`}>
      <div className="food-toolbar"><label className="search-box"><Search size={18}/><input aria-label="Search food journal" placeholder="Search a place, city, or dish…" value={search} onChange={event=>setSearch(event.target.value)}/></label><button className="icon-button" aria-label="Refresh food journal" disabled={loading||busy} onClick={()=>void refresh()}><RefreshCw size={18} className={loading?'spin':''}/></button></div>
      <div className="food-filters" role="group" aria-label="Filter food journal">{([{key:'all',label:'All entries'},{key:'favorites',label:'Favorites'},{key:'want-to-try',label:'Want to try'},{key:'archived',label:'Archived'}] as {key:FoodFilter;label:string}[]).map(choice=><button key={choice.key} className={filter===choice.key?'selected':''} aria-pressed={filter===choice.key} onClick={()=>setFilter(choice.key)}>{choice.key==='favorites'&&<Heart size={14}/>}<span>{choice.label}</span><span className="food-count">{count(choice.key)}</span></button>)}</div>
      {filter==='favorites'&&<p className="food-filter-help">Places you’d return to, rated 4–5, or with an order you loved. “Wouldn’t return” stays out of Favorites.</p>}
      {cities.length>1&&!search&&<div className="food-city-shortcuts"><MapPin size={14}/><span>Find a city:</span>{cities.slice(0,6).map(city=><button key={city} onClick={()=>setSearch(city)}>{city}</button>)}</div>}
      {loading&&!visits.length?<p className="quiet-empty">Opening your food journal…</p>:!visible.length?<div className="food-empty"><span className="food-empty-icon">{channel==='restaurant'?<Utensils size={28}/>:<Bike size={28}/>}</span><h3>{search?'No matching memories yet.':filter==='favorites'?'Your go-to orders will live here.':filter==='want-to-try'?'Somewhere you want to try?':filter==='archived'?'Nothing archived.':channel==='restaurant'?'Remember your next great meal.':'Remember your next great delivery.'}</h3><p>{search?'Try the restaurant, city, cuisine, or dish name.':filter==='favorites'?'Rate a visit or mark a dish “Order again” to find it here.':filter==='archived'?'Archived entries stay saved and can be restored.':'Start with a restaurant name. Add the dishes and details whenever you have a moment.'}</p>{search?<button className="button secondary" onClick={()=>setSearch('')}>Clear search</button>:filter!=='archived'&&<button className="button secondary" onClick={()=>openNew(filter==='want-to-try'?'want-to-try':'visited')}><Plus size={16}/>{filter==='want-to-try'?'Save a place':channel==='restaurant'?'Log a meal':'Log an order'}</button>}</div>:<div className="food-cards">{visible.map(visit=><article className="food-card" key={visit.id}>
        <div className="food-card-heading"><div><span className="food-card-date">{visit.status==='want-to-try'?'ON YOUR LIST':visit.visitedOn?dateLabel(visit.visitedOn).toUpperCase():'VISIT DATE NOT RECORDED'}</span><h3>{visit.restaurant}</h3><p className="food-place-details">{visit.location&&<span><MapPin size={13}/>{visit.location}</span>}{visit.cuisine&&<span>{visit.cuisine}</span>}</p></div><button className="icon-button" aria-label={`Edit ${visit.restaurant}`} disabled={busy} onClick={()=>openEdit(visit)}><Pencil size={16}/></button></div>
        {visit.status==='visited'&&<div className="food-verdicts">{visit.rating&&<span className="food-rating" aria-label={`${visit.rating} out of 5`}><Star size={14} fill="currentColor"/>{visit.rating}/5</span>}{visit.wouldReturn!=='unsure'&&<span className={`food-return ${visit.wouldReturn}`}>{visit.wouldReturn==='yes'?'Would return':visit.wouldReturn==='no'?'Wouldn’t return':'Maybe return'}</span>}</div>}
        {visit.dishes.length>0&&<div className="food-dish-list"><span className="small-label">{visit.status==='want-to-try'?'ON MY RADAR':'WHAT I ORDERED'}</span>{visit.dishes.map((dish,index)=><div className="food-dish" key={index}><div><strong>{dish.name}</strong>{dish.notes&&<p>{dish.notes}</p>}</div>{dish.orderAgain!=='unsure'&&<span className={`food-dish-verdict ${dish.orderAgain}`}>{verdictLabel[dish.orderAgain]}</span>}</div>)}</div>}
        {visit.notes&&<p className="food-notes">{visit.notes}</p>}
        <div className="food-card-actions">{visit.archived?<button className="button secondary small" disabled={busy} onClick={()=>void archive(visit,false)}>Restore entry</button>:<><button className="food-again" onClick={()=>visit.status==='want-to-try'?openEdit({...visit,status:'visited',visitedOn:blank(channel).visitedOn}):openNew('visited',visit)}><Plus size={15}/>{visit.status==='want-to-try'?'I tried it':channel==='restaurant'?'Log another visit':'Log another order'}</button><button className="icon-button" aria-label={`Archive ${visit.restaurant}`} disabled={busy} onClick={()=>void archive(visit,true)}><Archive size={16}/></button></>}{visit.location&&<a className="icon-button" aria-label={`Find ${visit.restaurant} on Google Maps`} href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${visit.restaurant} ${visit.location}`)}`} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={17}/></a>}</div>
      </article>)}</div>}
    </section>
    <p className="food-footnote">Private notes you add yourself, saved across your devices. DoorDash orders are logged manually; your account isn’t connected.</p>
    <dialog ref={dialog} className="editor-dialog food-dialog" aria-labelledby="food-editor-title" onCancel={event=>{event.preventDefault();closeEditor();}}>
      {draft&&<form onSubmit={save}><div className="dialog-heading"><div><span className="eyebrow">YOUR FOOD JOURNAL</span><h2 id="food-editor-title">{editing?'Edit your food memory':draft.status==='want-to-try'?'A place to try':draft.channel==='doordash'?'Log an order':'Log a meal'}</h2></div><button type="button" className="icon-button" aria-label="Close food editor" disabled={busy} onClick={closeEditor}><X size={20}/></button></div>
        {editError&&<p className="error-text" role="alert">{editError} Your draft is still here.</p>}
        <fieldset disabled={busy} className="food-fields"><label>Restaurant or place<input autoFocus required maxLength={200} value={draft.restaurant} placeholder="Where was it?" onChange={event=>change({restaurant:event.target.value})}/></label>
        <div className="form-grid"><label>City or neighborhood<input maxLength={300} value={draft.location} placeholder="e.g. Santa Monica, CA" onChange={event=>change({location:event.target.value})}/></label><label>Cuisine <span className="food-optional">optional</span><input maxLength={100} value={draft.cuisine} placeholder="e.g. Thai, pizza, sushi" onChange={event=>change({cuisine:event.target.value})}/></label></div>
        <div className="form-grid"><label>Journal<select value={draft.channel} onChange={event=>change({channel:event.target.value as FoodChannel})}><option value="restaurant">Eating out</option><option value="doordash">DoorDash</option></select></label><label>Entry type<select value={draft.status} onChange={event=>{const status=event.target.value as FoodVisitInput['status'];change({status,visitedOn:status==='want-to-try'?null:blank(draft.channel).visitedOn});}}><option value="visited">Tried it</option><option value="want-to-try">Want to try</option></select></label></div>
        {draft.status==='visited'&&<><div className="form-grid"><label>{draft.channel==='doordash'?'Order date':'Visit date'}<input type="date" value={draft.visitedOn||''} onChange={event=>change({visitedOn:event.target.value||null})}/><span className="field-help">Leave blank if you don’t remember.</span></label><label>Would you {draft.channel==='doordash'?'order from here':'go back'}?<select value={draft.wouldReturn} onChange={event=>change({wouldReturn:event.target.value as FoodVerdict})}><option value="unsure">Not decided</option><option value="yes">Yes, definitely</option><option value="maybe">Maybe</option><option value="no">No</option></select></label></div>
        <fieldset className="food-rating-input"><legend>Overall rating</legend><div>{[1,2,3,4,5].map(value=><button key={value} type="button" aria-label={`Rate ${value} out of 5`} aria-pressed={draft.rating===value} onClick={()=>change({rating:value})}><Star size={27} fill={(draft.rating??0)>=value?'currentColor':'none'}/></button>)}<button className="food-clear-rating" type="button" onClick={()=>change({rating:null})}>Clear</button><span>{draft.rating?`${draft.rating}/5`:'Not rated'}</span></div></fieldset></>}
        <div className="food-dish-editor"><h3>{draft.status==='want-to-try'?'Dishes to try':'What did you order?'}</h3><p className="field-help">The dish name is enough. A quick verdict makes it easy to choose next time.</p>{draft.dishes.map((dish,index)=><fieldset className="food-dish-fields" key={index}><legend>Dish {index+1}</legend><div className="food-dish-edit-top"><label>Dish name<input aria-label={`Dish ${index+1} name`} maxLength={200} value={dish.name} placeholder="The thing worth remembering" onChange={event=>changeDish(index,{name:event.target.value})}/></label><button type="button" className="icon-button" aria-label={`Remove dish ${index+1}`} onClick={()=>change({dishes:draft.dishes.filter((_,i)=>i!==index)})}><Trash2 size={17}/></button></div><label>Order again?<select aria-label={`Dish ${index+1} order again`} value={dish.orderAgain} onChange={event=>changeDish(index,{orderAgain:event.target.value as FoodVerdict})}><option value="unsure">Not rated yet</option><option value="yes">Yes — order again</option><option value="maybe">Maybe again</option><option value="no">No — skip next time</option></select></label><label>Dish notes<input aria-label={`Dish ${index+1} notes`} maxLength={1500} value={dish.notes} placeholder={draft.channel==='doordash'?'Taste, portions, how it traveled…':'Flavor, portions, changes for next time…'} onChange={event=>changeDish(index,{notes:event.target.value})}/></label></fieldset>)}<button type="button" className="button secondary small" disabled={draft.dishes.length>=20} onClick={()=>change({dishes:[...draft.dishes,dishBlank()]})}><Plus size={16}/>Add a dish</button></div>
        <label>Anything else to remember?<textarea rows={3} maxLength={10000} value={draft.notes} placeholder={draft.channel==='doordash'?'Delivery notes, sides to add, what to avoid…':'The occasion, atmosphere, travel notes, what to avoid…'} onChange={event=>change({notes:event.target.value})}/></label></fieldset>
        <div className="dialog-footer"><button type="button" className="button secondary" disabled={busy} onClick={closeEditor}>Cancel</button><button type="submit" className="button" disabled={busy}>{busy?'Saving…':'Save food entry'}<Check size={16}/></button></div>
      </form>}
    </dialog>
  </div>;
}
