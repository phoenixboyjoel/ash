'use client';
import { useCallback, useEffect, useState } from 'react';
import { Check, MessageCircle, RefreshCw, Send, Smartphone } from 'lucide-react';
import type { SMSConnection } from '@/lib/types';

async function request<T>(action?: 'connect'|'test'): Promise<T> {
  const response = await fetch('/api/sms', {cache:'no-store', ...(action ? {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action}),
  } : {})});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The texting connection could not be checked.');
  return data;
}
const stamp = (value:string) => new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(new Date(value));

export default function SMSConnectionPanel({revision,unsaved,onChanged}:{revision:number;unsaved:boolean;onChanged:()=>void}) {
  const [data,setData]=useState<SMSConnection|null>(null);
  const [pairing,setPairing]=useState<{code:string;expiresAt:string;assistantNumber:string;phone:string}|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const refresh=useCallback(async()=>{
    const next=await request<SMSConnection>(); setData(next); setError('');
    setPairing(current=>current && !next.phoneVerified && next.pairingExpiresAt===current.expiresAt && next.phone===current.phone && next.assistantNumber===current.assistantNumber ? current : null);
  },[]);
  useEffect(()=>{void refresh().catch(e=>setError(e.message));},[revision,refresh]);
  const awaiting=!!pairing || (!!data?.testDelivery && ['pending','accepted','queued','sending','sent'].includes(data.testDelivery.status));
  useEffect(()=>{
    if(!awaiting)return;
    const timer=setInterval(()=>{if(document.visibilityState==='visible')void refresh().catch(e=>setError(e.message));},5000);
    return ()=>clearInterval(timer);
  },[awaiting,refresh]);
  async function act(action:'connect'|'test'|'refresh') {
    setBusy(true);setError('');setNotice('');
    try {
      if(action==='connect')setPairing(await request<NonNullable<typeof pairing>>('connect'));
      if(action==='test') {
        const result=await request<{state:string}>('test');
        setNotice(result.state==='submitted'?'Test submitted. Waiting for the carrier’s delivery confirmation.':result.state==='already-attempted'?'A test has already been attempted today. Check its status below.':result.state==='cancelled'?'Test cancelled because your texting preferences changed.':'The test outcome is unconfirmed. Check Twilio’s message log before trying again.');
      }
      await refresh();onChanged();
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  const ready=!!data?.configured&&data.phoneVerified&&data.consent&&data.schedulerEnabled&&data.digestEnabled;
  return <section className="panel sms-panel" aria-label="Phone texting setup">
    <div className="section-heading"><h2><MessageCircle size={20}/> Your texting assistant</h2><button type="button" className="icon-button" aria-label="Check texting connection" disabled={busy} onClick={()=>void act('refresh')}><RefreshCw size={17}/></button></div>
    {error&&<p className="status-note" role="alert">{error}</p>}
    {notice&&<p className="status-note" role="status">{notice}</p>}
    {!data?<p className="field-help">Checking your connection…</p>:<>
      <p className="sms-state">{ready?'Daily texting enabled':data.phoneVerified?'Phone connected':data.configured?'Connect your phone':'Your Daybook number is next'}</p>
      {!data.configured?<><p className="field-help">The app is ready for a Twilio number. Account setup, a number and carrier registration still need to be completed before texting can work.</p><p className="status-note">No texts are being sent. Your organizer and Google connections keep working.</p></>:<>
        <div className="sms-number"><span className="small-label">DAYBOOK’S NUMBER</span><strong>{data.assistantNumber}</strong><span className="field-help">Save this contact as Daybook.</span></div>
        {unsaved&&<p className="status-note">Save your preferences before connecting or sending a test.</p>}
        {!data.phoneVerified?<>
          <p className="field-help">Save your mobile number and texting consent, then send a connection code from that phone. Only your connected phone can add notes or change items.</p>
          <button type="button" className="button secondary" disabled={busy||unsaved||!data.phone||!data.consent} onClick={()=>void act('connect')}><Smartphone size={16}/>{pairing?'Get a new code':'Connect my phone'}</button>
          {pairing&&<div className="sms-pairing"><p>From <strong>{pairing.phone}</strong>, text this to <strong>{pairing.assistantNumber}</strong>:</p><code>CONNECT {pairing.code}</code><p className="field-help">Expires {stamp(pairing.expiresAt)}. This page checks for your reply automatically.</p><a className="button secondary" href={`sms:${pairing.assistantNumber}&body=${encodeURIComponent(`CONNECT ${pairing.code}`)}`}>Open Messages on iPhone</a></div>}
        </>:<>
          <p className="field-help"><Check size={15}/> Incoming messages verified{data.lastReceivedAt?` · last received ${stamp(data.lastReceivedAt)}`:''}.</p>
          <button type="button" className="button secondary" disabled={busy||unsaved||!data.consent} onClick={()=>void act('test')}><Send size={16}/>Send me a test text</button>
          <p className="field-help">One test attempt per day. Normal messaging charges apply.</p>
        </>}
        {data.testDelivery&&<p className="status-note">Test text: <strong>{data.testDelivery.status==='delivered'?'Delivered':data.testDelivery.status==='sent'?'Sent · delivery not yet confirmed':data.testDelivery.status}</strong> · {stamp(data.testDelivery.updatedAt)}{data.testDelivery.errorCode?` · Twilio code ${data.testDelivery.errorCode}`:''}</p>}
        {!data.consent&&<p className="status-note">Text replies and daily delivery are off. After STOP, text START to unblock the carrier, then save texting consent again in Preferences.</p>}
        <p className="field-help">{ready?`One daily briefing at or after ${data.digestTime} (${data.timezone}), usually within 15 minutes.`:!data.schedulerEnabled?'Daily sending has not been activated yet.':!data.phoneVerified?'Daily sending waits until your phone is connected.':'Save texting consent and enable your daily briefing to receive it.'}</p>
      </>}
      <div className="sms-examples"><h3>Once connected</h3><p><strong>Capture:</strong> Text any note to save it to your Inbox.</p><p><strong>Finish:</strong> <code>done ID</code></p><p><strong>Defer:</strong> <code>defer ID 2026-10-05</code></p><p className="field-help">Use the item ID in your briefing. Deferring changes when an item resurfaces; its deadline and appointment stay intact. Notes keep your original words for review.</p></div>
      <a className="text-link" href="/texting" target="_blank" rel="noopener noreferrer">Texting terms & help</a>
    </>}
  </section>;
}
