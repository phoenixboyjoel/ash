import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { closeDatabase, db, execute, getSettings, listItems, updateSettings } from '../src/lib/store';
import { compactSMSText, ensureMessagingTables, getSMSConnection, ingestSMS, recordDeliveryStatus, runDailyDigest, sendSMSTest, smsConfigured, smsPhoneVerified, startSMSPairing } from '../src/lib/messaging';
import { sessionCookie, setupOwner } from '../src/lib/auth';
import { GET, POST } from '../src/app/api/sms/route';
import { GET as deliveries } from '../src/app/api/deliveries/route';

const saved={...process.env};
const directory=mkdtempSync(join(tmpdir(),'daybook-sms-'));
const now=new Date('2026-09-28T16:00:00Z');
let cookie=''; let seq=0;
const incoming=(Body:string)=>({Body,From:'+15555550102',To:process.env.TWILIO_PHONE_NUMBER!,AccountSid:process.env.TWILIO_ACCOUNT_SID!,MessageSid:`SM${(++seq).toString(16).padStart(32,'0')}`});
before(async()=>{
  Object.assign(process.env,{NODE_ENV:'test',DATABASE_URL:`file:${join(directory,'test.db').replaceAll('\\','/')}`,APP_URL:'https://organizer.example.test',TWILIO_ACCOUNT_SID:`AC${'1'.repeat(32)}`,TWILIO_AUTH_TOKEN:'test-token',TWILIO_PHONE_NUMBER:'+15555550101',SESSION_SECRET:'test-only-session-secret-longer-than-32',SETUP_TOKEN:'test-only-setup-token-longer-than-24'});
  cookie=sessionCookie(await setupOwner(process.env.SETUP_TOKEN!,'disposable test owner password'));
  await ensureMessagingTables();
});
beforeEach(async()=>{
  await (await db()).batch(['DELETE FROM sms_inbound','DELETE FROM sms_deliveries','DELETE FROM sms_phone_link','DELETE FROM settings','DELETE FROM items'],'write');
  await updateSettings({phone:'+15555550102',smsConsent:true,digestEnabled:true});
});
after(async()=>{
  closeDatabase();
  for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];
  Object.assign(process.env,saved);
  assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep));
  await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});
});
async function connect() {
  const pairing=await startSMSPairing(now);
  await ingestSMS(incoming(`CONNECT ${pairing.code}`),now);
  assert.equal(await smsPhoneVerified('+15555550102'),true);
  return pairing;
}
function request(action?:string,origin='https://organizer.example.test',auth=true) {
  return new Request('https://organizer.example.test/api/sms',{method:action?'POST':'GET',headers:{...(auth?{cookie}:{}),origin,'content-type':'application/json'},...(action?{body:JSON.stringify({action})}:{})});
}

test('connection API requires owner authentication, same origin and a known action',async()=>{
  assert.equal((await GET(request(undefined,undefined,false))).status,401);
  assert.equal((await POST(request('test',undefined,false))).status,401);
  assert.equal((await POST(request('connect','https://foreign.example'))).status,403);
  assert.equal((await POST(request('surprise'))).status,400);
  assert.equal((await GET(request())).status,200);
});
test('unconnected phones cannot capture, change records or trigger daily delivery',async()=>{
  const result=await ingestSMS(incoming('Remember this'),now);
  assert.match(result.reply,/connect your phone/);
  assert.equal((await listItems()).length,0);
  assert.equal((await runDailyDigest(now,async()=>{throw new Error('Must not send');})).state,'phone-not-connected');
  await assert.rejects(sendSMSTest(now),/Connect your phone/);
});
test('connection code is hashed, expires, and only the configured phone can use it',async()=>{
  const code=await startSMSPairing(now);
  const stored=(await execute('SELECT code_hash FROM sms_phone_link')).rows[0];
  assert.notEqual(stored.code_hash,code.code);
  await assert.rejects(ingestSMS({...incoming(`CONNECT ${code.code}`),From:'+15555550999'},now),/only accepts/);
  const expired=await ingestSMS(incoming(`CONNECT ${code.code}`),new Date(now.getTime()+15*60000));
  assert.match(expired.reply,/expired/);
  assert.equal(await smsPhoneVerified('+15555550102'),false);
});
test('wrong codes lock after five attempts and fresh codes are rate limited',async()=>{
  const code=await startSMSPairing(now);
  await assert.rejects(startSMSPairing(new Date(now.getTime()+30000)),/one minute/);
  const wrong=code.code==='00000000'?'11111111':'00000000';
  for(let i=0;i<5;i++)await ingestSMS(incoming(`CONNECT ${wrong}`),now);
  assert.match((await ingestSMS(incoming(`CONNECT ${code.code}`),now)).reply,/unavailable/);
  assert.equal(await smsPhoneVerified('+15555550102'),false);
});
test('successful connection consumes code, redacts it from history and deduplicates',async()=>{
  const pairing=await startSMSPairing(now); const message=incoming(`CONNECT ${pairing.code}`);
  assert.match((await ingestSMS(message,now)).reply,/phone is connected/);
  assert.deepEqual(await ingestSMS(message,now),{duplicate:true,reply:''});
  const link=(await execute('SELECT code_hash,verified_at FROM sms_phone_link')).rows[0];
  assert.equal(link.code_hash,null);assert.equal(link.verified_at,now.toISOString());
  assert.equal((await execute('SELECT raw_text FROM sms_inbound')).rows[0].raw_text,'[phone connection attempt]');
  assert.equal((await listItems()).length,0);
});
test('changing phone or service invalidates connection and returning to the old phone does not restore it',async()=>{
  await connect();
  const old=process.env.TWILIO_PHONE_NUMBER;process.env.TWILIO_PHONE_NUMBER='+15555550103';
  assert.equal(await smsPhoneVerified('+15555550102'),false);
  process.env.TWILIO_PHONE_NUMBER=old;
  await updateSettings({phone:'+15555550104',smsConsent:true});
  assert.equal((await getSettings()).smsConsent,false);
  await updateSettings({phone:'+15555550102',smsConsent:true});
  assert.equal(await smsPhoneVerified('+15555550102'),false);
});
test('provider opt-out events take precedence and START never restores daily consent',async()=>{
  await connect();
  const stop=await ingestSMS({...incoming('custom carrier keyword'),OptOutType:'STOP'},now);
  assert.equal(stop.reply,'');
  assert.equal((await getSettings()).smsConsent,false);
  assert.equal((await getSettings()).digestEnabled,false);
  const start=await ingestSMS({...incoming('custom start keyword'),OptOutType:'START'},now);
  assert.equal(start.reply,'');assert.equal((await getSettings()).smsConsent,false);
  assert.equal((await listItems()).length,0);
  await assert.rejects(sendSMSTest(now),/consent/);
});
test('requested test sends only once, has fixed content and reports delivered only after callback',async()=>{
  await connect();let count=0;let key='';
  const transport=async(args:{body:string;to:string;statusCallback:string})=>{
    count++;assert.equal(args.to,'+15555550102');assert.match(args.body,/connection test/);
    key=new URL(args.statusCallback).searchParams.get('key')!;
    return {sid:`SM${'e'.repeat(32)}`,status:'queued'};
  };
  assert.equal((await sendSMSTest(now,transport)).state,'submitted');
  assert.equal((await sendSMSTest(now,transport)).state,'already-attempted');assert.equal(count,1);
  assert.equal((await getSMSConnection()).testDelivery?.status,'queued');
  await recordDeliveryStatus(key,{MessageSid:`SM${'e'.repeat(32)}`,MessageStatus:'delivered'});
  assert.equal((await getSMSConnection()).testDelivery?.status,'delivered');
  assert.deepEqual((await (await deliveries(request())).json()).deliveries,[]);
  const old=process.env.TWILIO_PHONE_NUMBER;process.env.TWILIO_PHONE_NUMBER='+15555550103';
  assert.equal((await getSMSConnection()).testDelivery,null);process.env.TWILIO_PHONE_NUMBER=old;
});
test('uncertain test results never automatically send again',async()=>{
  await connect();let count=0;
  const transport=async()=>{count++;throw new Error('timeout');};
  assert.equal((await sendSMSTest(now,transport)).state,'unknown');
  assert.equal((await sendSMSTest(now,transport)).state,'already-attempted');
  assert.equal(count,1);assert.equal((await getSMSConnection()).testDelivery?.status,'unknown');
});
test('compact briefings stay within three GSM segments even with Unicode and huge links',()=>{
  for(const origin of ['https://organizer.example.test','https://'+ 'a'.repeat(500)+'.test']){
    const body=compactSMSText('Dentist 🦷 – café ` reminder [ab123456] € 今日\n'.repeat(100),origin);
    assert.ok(body.length<=459);assert.match(body,/STOP to opt out/);
    assert.doesNotMatch(body,/[^\x20-\x7e\n]|[\^{}\\\[\]~|`]/);
  }
});
test('configuration status is false for invalid credentials and insecure origins',async()=>{
  for(const [key,bad] of [['APP_URL','http://example.test'],['TWILIO_ACCOUNT_SID','wrong'],['TWILIO_PHONE_NUMBER','123']]){
    const old=process.env[key];process.env[key]=bad;assert.equal(smsConfigured(),false);process.env[key]=old;
  }
  await updateSettings({smsConsent:false});
  await assert.rejects(startSMSPairing(now),/consent/);
});
