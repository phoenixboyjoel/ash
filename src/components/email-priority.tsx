'use client';
import { useEffect, useState } from 'react';
import type { OrganizerItem } from '@/lib/types';
import { priorityLabels, type EmailAssessment, type EmailPriority, type EmailTriageState } from '@/lib/email-priority';

async function decide(body: unknown) {
  const response=await fetch('/api/email/triage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(data?.error||'Sorting could not be saved. Refresh and try again.');
}
export function EmailPriorityDetails({item,assessment,revision,onChanged}:{item:OrganizerItem;assessment:EmailAssessment;revision:number;onChanged:()=>void|Promise<void>}) {
  const [choice,setChoice]=useState<EmailPriority>(assessment.priority);
  const [remember,setRemember]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{setChoice(assessment.priority);setRemember(false);setError('');},[item.id,assessment.priority]);
  async function save(priority:EmailPriority|null) {
    setBusy(true);setError('');
    try{await decide({action:'classify',id:item.id,expectedUpdatedAt:item.updatedAt,revision,priority,rememberSender:priority?remember:false});await onChanged();}
    catch(failure){setError(failure instanceof Error?failure.message:'Sorting could not be saved.');}
    finally{setBusy(false);}
  }
  return <section className={`email-assessment ${assessment.priority}`} aria-label="Email importance">
    <div className="email-assessment-heading"><strong>{priorityLabels[assessment.priority]}</strong><span>{assessment.basis==='message'?'Your choice':assessment.basis==='sender'?'Sender preference':'Suggested from email signals'}</span></div>
    <p className="email-topic">{assessment.topic}</p>
    <ul>{assessment.reasons.map(reason=><li key={reason}>{reason}</li>)}</ul>
    <p className="email-next-step"><strong>Suggested next step</strong>{assessment.nextAction}</p>
    <p className="field-help">Based on the subject, snippet and sender context. Read the full conversation before acting; this cannot confirm whether you already replied.</p>
    {assessment.account&&<a className="email-open-link" href={`https://mail.google.com/mail/u/?authuser=${encodeURIComponent(assessment.account)}`} target="_blank" rel="noopener noreferrer">Open Gmail for this account ↗</a>}
    <details><summary>Adjust this sorting</summary><div className="email-correction">
      <label>Importance<select aria-label="Email importance choice" value={choice} onChange={event=>setChoice(event.target.value as EmailPriority)} disabled={busy}>{Object.entries(priorityLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
      {!!assessment.sender&&!!assessment.account&&!assessment.limitedContext&&<label className="inline-check"><input type="checkbox" checked={remember} onChange={event=>setRemember(event.target.checked)} disabled={busy}/>Remember for {assessment.sender} in {assessment.account}</label>}
      <div className="review-actions"><button className="button small" type="button" disabled={busy} onClick={()=>void save(choice)}>Save sorting</button>{assessment.basis==='message'&&<button className="button secondary small" type="button" disabled={busy} onClick={()=>void save(null)}>Remove my choice</button>}</div>
      {error&&<p className="error-text" role="alert">{error}</p>}
    </div></details>
  </section>;
}
export function EmailSenderPreferences({triage,onChanged}:{triage:EmailTriageState;onChanged:()=>void|Promise<void>}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function remove(account:string,sender:string){setBusy(true);setError('');try{await decide({action:'remove-rule',account,sender,revision:triage.revision});await onChanged();}catch(failure){setError(failure instanceof Error?failure.message:'Please refresh and try again.');}finally{setBusy(false);}}
  if(!triage.rules.length)return null;
  return <details className="email-rules"><summary>Saved sender preferences ({triage.rules.length})</summary><p className="field-help">Applies to this exact sender and receiving account. Your choices on individual messages take precedence. Appointment, payment and account alerts still get a look when a sender is marked Routine.</p>{triage.rules.map(rule=><div className="email-rule" key={`${rule.account}:${rule.sender}`}><div><strong>{rule.sender}</strong><span>{rule.account} · {priorityLabels[rule.priority]}</span></div><button className="button secondary small" type="button" disabled={busy} onClick={()=>void remove(rule.account,rule.sender)}>Remove</button></div>)}{error&&<p className="error-text" role="alert">{error}</p>}</details>;
}
