'use client';

import { useEffect, useState } from 'react';
import { request } from '@/lib/daybook-request';
import { taskTypes, verdicts, type ScorecardRow, type TaskType, type Verdict, type WorkerFeedback } from '@/lib/ash-scorecard-types';
import styles from './ash-scorecard.module.css';

const endpoint = '/api/daybook/home/scorecard';
const workerName = {codex:'Codex',claude:'Claude'};
const verdictName = {accepted:'Accepted',edited:'Edited',rejected:'Rejected'};

function useScorecardRead<T>(url: string) {
  const [data,setData] = useState<T | null>(null);
  const [error,setError] = useState('');
  const [revision,setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError('');
    request<T>(url,{signal:controller.signal}).then(value=>{
      if (!controller.signal.aborted) setData(value);
    }).catch(error=>{
      if (!controller.signal.aborted) setError(error.message);
    });
    return () => controller.abort();
  },[url,revision]);
  return {data,error,reload:()=>setRevision(value=>value+1)};
}

function Feedback({initial}: {initial:WorkerFeedback}) {
  const [row,setRow] = useState(initial);
  const [rating,setRating] = useState(initial.rating?.toString() ?? '');
  const [note,setNote] = useState(initial.note ?? '');
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState('');
  async function save(edit: {kind:'verdict';verdict:Verdict} | {kind:'label';taskType:TaskType}) {
    if (saving) return;
    setSaving(true); setError('');
    try {
      const body = edit.kind === 'verdict' ? {...edit,id:row.id,
        ...(rating !== (row.rating?.toString() ?? '') ? {rating:rating ? Number(rating) : null} : {}),
        ...(note !== (row.note ?? '') ? {note:note || null} : {})} : {...edit,id:row.id};
      const saved = await request<WorkerFeedback>(endpoint,{method:'POST',body:JSON.stringify(body)});
      setRow(saved);
      if (edit.kind === 'verdict') {setNote(saved.note ?? '');setRating(saved.rating?.toString() ?? '');}
    } catch (error) {setError(error instanceof Error ? error.message : 'Feedback could not be saved.');}
    finally {setSaving(false);}
  }
  return <fieldset className={styles.feedback} disabled={saving}>
    <legend>{workerName[row.worker]} {row.role ?? 'worker'} result</legend>
    <div className={styles.controls}>{verdicts.map(verdict=><button key={verdict} type="button"
      aria-pressed={row.verdict === verdict} onClick={()=>void save({kind:'verdict',verdict})}>{verdictName[verdict]}</button>)}</div>
    <details><summary>Rating, note and task type</summary>
      <label>Rating <select value={rating} onChange={e=>setRating(e.target.value)}>
        <option value="">Unrated</option>{[1,2,3].map(value=><option key={value}>{value}</option>)}
      </select></label>
      <label>Note <textarea maxLength={2000} value={note} onChange={e=>setNote(e.target.value)} /></label>
      {row.verdict && (rating!==(row.rating?.toString() ?? '') || note!==(row.note ?? '')) &&
        <button type="button" onClick={()=>void save({kind:'verdict',verdict:row.verdict!})}>Save details</button>}
      <label>Task type <select value={row.taskType ?? ''} onChange={e=>void save({kind:'label',taskType:e.target.value as TaskType})}>
        <option value="" disabled>Unlabeled</option>{taskTypes.map(type=><option key={type}>{type}</option>)}
      </select></label>
    </details>
    {saving && <span role="status">Saving…</span>}{error && <p role="alert">{error}</p>}
  </fieldset>;
}

export function WorkerVerdicts({requestId}: {requestId:string}) {
  const {data,error,reload} = useScorecardRead<WorkerFeedback[]>(endpoint+'?'+new URLSearchParams({requestId}));
  if (error) return <p role="alert">{error} <button type="button" onClick={reload}>Reload feedback</button></p>;
  return data?.map(row=><Feedback key={row.id} initial={row} />) ?? null;
}

export function ScorecardTable({rows}: {rows:ScorecardRow[]}) {
  return <div className={styles.scroll}><table><caption>Task outcomes by worker</caption>
    <thead><tr>{['Task type','Worker','Tasks','Routing choices','Accepted','Edited','Rejected','No verdict'].map(name=><th key={name} scope="col">{name}</th>)}</tr></thead>
    <tbody>{rows.map(row=><tr key={String(row.taskType)+row.worker} className={row.typeVerdicts<20 || !row.taskType ? styles.provisional : undefined}>
      <th scope="row">{row.taskType ?? 'Unlabeled'}</th><td>{workerName[row.worker]}</td>
      {[row.tasks,row.routingChoices,row.accepted,row.edited,row.rejected,row.noVerdict].map((value,i)=><td key={i}>{value}</td>)}
    </tr>)}</tbody>
  </table></div>;
}

export function AshScorecard() {
  const [period,setPeriod] = useState('week');
  const {data,error,reload} = useScorecardRead<ScorecardRow[]>(endpoint+'?period='+period);
  return <section className={styles.panel}><h1>Scorecard</h1>
    <label>Period <select value={period} onChange={e=>setPeriod(e.target.value)}>
      <option value="week">Last 7 days</option><option value="all">All time</option>
    </select></label>
    <p>Counts are grey until a task type has 20 owner verdicts across both workers, over its lifetime.
      Routing choices count automatic selections and exclude quota switches.</p>
    {error ? <p role="alert">{error} <button type="button" onClick={reload}>Retry</button></p> :
      data ? <ScorecardTable rows={data} /> : <p role="status">Loading scorecard…</p>}
  </section>;
}
