import { createHash, randomUUID } from 'node:crypto';
import { readPrivateFundingFile } from './ash-funding-monitor-state';

export const FUNDING_MAIL_ACCOUNT = 'joel@phoenixfeather.games';
export type FundingGmailPart = { mimeType?: string; filename?: string; headers?: Array<{name:string;value:string}>; body?: {data?:string;size?:number;attachmentId?:string}; parts?: FundingGmailPart[] };
export type FundingGmailMessage = { id:string;threadId:string;labelIds?:string[];internalDate?:string;sizeEstimate?:number;snippet?:string;payload?:FundingGmailPart };
type Wire = { operation:string;accountEmail:string;providerRequests:number;profile?:{emailAddress:string};list?:{messages?:Array<{id:string;threadId:string}>;nextPageToken?:string};message?:FundingGmailMessage;renewal?:{requestId:string;device:{scope:string;expiresAt:string;revokedAt:string|null}};query?:string;includeSpamTrash?:boolean };
export type FundingMailClient = { readonly providerRequests:number;readonly remaining:number;readonly accountingComplete?:boolean;profile():Promise<void>;list(query:string,pageToken?:string):Promise<{messages:Array<{id:string;threadId:string}>;nextPageToken?:string}>;get(messageId:string):Promise<FundingGmailMessage>;renew(requestId?:string):Promise<void> };
export class FundingMailLimitError extends Error { constructor() { super('Funding mail provider request budget or deadline reached.'); } }
export function createFundingMailClient(options: { env?:NodeJS.ProcessEnv;transport?:typeof fetch;maxProviderRequests?:number;deadlineMs?:number;clock?:()=>number } = {}): FundingMailClient {
  const env=options.env ?? process.env, clock=options.clock ?? Date.now, end=clock()+(options.deadlineMs ?? 180_000), max=Math.min(40,options.maxProviderRequests ?? 40);
  let used=0,renewed=false,blocked=false,accountingComplete=true;
  async function request(operation: string, fields: Record<string,unknown> = {}) {
    const minimum = operation === 'renew' ? 0 : operation === 'profile' ? 1 : 2;
    if (blocked || used + minimum > max || clock() >= end) throw new FundingMailLimitError();
    if (!env.ASH_FUNDING_MAIL_TOKEN_FILE) throw new Error('Private funding mail grant is not configured.');
    const bytes=await readPrivateFundingFile(env.ASH_FUNDING_MAIL_TOKEN_FILE,16_384); let grant;
    try { grant=JSON.parse(bytes.toString('utf8')); } catch { throw new Error('Private funding mail grant is invalid.'); }
    if (grant.formatVersion!==1 || !/^ashfm_[A-Za-z0-9_-]{43}$/.test(grant.token)) throw new Error('Private funding mail grant is invalid.');
    let base:URL; try {base=new URL(env.DAYBOOK_SOURCE_URL || '');} catch {throw new Error('Funding mail endpoint is not configured.');}
    if(base.protocol!=='https:' || base.username || base.password)throw new Error('Funding mail endpoint is invalid.');
    const endpoint=new URL('/api/desktop/funding-mail',base).href;
    // The file cannot redirect this bearer to a second endpoint.
    if(grant.endpoint && grant.endpoint!==endpoint)throw new Error('Funding mail grant endpoint does not match fixed configuration.');
    if(operation!=='renew'&&!renewed){
      // Stable per grant/day, so restart or an uncertain HTTP reply replays the
      // server's same receipt. This renews the existing bearer without rotation.
      const hex=createHash('sha256').update(grant.token+'|'+new Date(clock()).toISOString().slice(0,10)).digest('hex');
      const requestId=hex.slice(0,8)+'-'+hex.slice(8,12)+'-5'+hex.slice(13,16)+'-a'+hex.slice(17,20)+'-'+hex.slice(20,32);
      await request('renew',{requestId});renewed=true;
    }
    let accounted=false;
    try {
      const response=await (options.transport ?? fetch)(endpoint,{method:'POST',headers:{Authorization:'Bearer '+grant.token,'Content-Type':'application/json'},body:JSON.stringify({operation,...fields,...(operation==='renew'?{}:{maxProviderRequests:max-used})}),redirect:'error',signal:AbortSignal.timeout(Math.max(1,Math.min(end-clock(),180_000)))});
      if(Number(response.headers.get('content-length')||0)>2_500_000)throw new Error('Funding mail evidence exceeds response bound.');
      const reader=response.body?.getReader();if(!reader)throw new Error('Funding mail gateway returned empty evidence.');
      const chunks:Uint8Array[]=[];let length=0;
      try {while(true){const part=await reader.read();if(part.done)break;length+=part.value.byteLength;if(length>2_500_000){await reader.cancel();throw new Error('Funding mail evidence exceeds response bound.');}chunks.push(part.value);}}finally{reader.releaseLock();}
      let wire:Wire;try {wire=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch {throw new Error('Funding mail gateway returned invalid evidence.');}
      if(!Number.isSafeInteger(wire.providerRequests)||wire.providerRequests<0||wire.providerRequests>max-used)throw new Error('Funding mail provider budget accounting is invalid.');
      used+=wire.providerRequests;accounted=true;
      if(!response.ok)throw response.status===429||response.status===504?new FundingMailLimitError():new Error('Funding mail gateway is unavailable or authorization failed.');
      if(wire.providerRequests<minimum)throw new Error('Funding mail provider budget accounting is incomplete.');
      if(wire.operation!==operation||wire.accountEmail!==FUNDING_MAIL_ACCOUNT||operation==='profile'&&wire.profile?.emailAddress?.toLowerCase()!==FUNDING_MAIL_ACCOUNT)throw new Error('Funding mail account identity did not match the studio mailbox.');
      if(operation==='renew'&&(wire.renewal?.requestId!==fields.requestId||wire.renewal?.device.scope!=='funding_mail:read'||wire.renewal.device.revokedAt!==null||!Number.isFinite(Date.parse(wire.renewal.device.expiresAt))||Date.parse(wire.renewal.device.expiresAt)<=clock()))throw new Error('Funding mail renewal receipt could not be verified.');
      if(operation==='list'&&(!wire.list||!Array.isArray(wire.list.messages)||wire.query!==fields.query||wire.includeSpamTrash!==true))throw new Error('Funding mail search coverage must include Spam and Trash.');
      if(operation==='get'&&(!wire.message||wire.message.id!==fields.messageId))throw new Error('Funding mail message identity is invalid.');
      return wire;
    }catch(error){
      blocked=true;
      // With an interrupted or malformed reply the provider cost is unknown.
      // Charge the remaining allowance conservatively and perform no more reads.
      if(!accounted){accountingComplete=false;used=max;}
      throw error;
    }
  }
  return {get providerRequests(){return used;},get accountingComplete(){return accountingComplete;},get remaining(){return blocked?0:max-used;},async profile(){await request('profile');},async list(query,pageToken){const wire=await request('list',{query,...(pageToken?{pageToken}:{}),maxResults:100});return {messages:wire.list!.messages!,nextPageToken:wire.list!.nextPageToken};},async get(messageId){return (await request('get',{messageId})).message!;},async renew(requestId=randomUUID()){await request('renew',{requestId});}};
}

