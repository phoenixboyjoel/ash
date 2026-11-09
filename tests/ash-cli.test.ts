import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { executeCli, parseCommand } from '../scripts/ash-cli/commands';
import { loadCliProfile } from '../scripts/ash-cli/profile';
import { activityDatabase, listCliActivity, readCliRun, cliActivityGET, claimCliRun, advanceCliRun } from '../src/lib/ash-cli-activity';
import { cliDisplayStatus } from '../src/lib/ash-cli-activity-types';
import { changeLibrary, getLibrary, libraryDatabase } from '../src/lib/ash-library';
import { ashHomeFolderDatabase, getAshHomeFolderLayout } from '../src/lib/ash-home-folders';
import { createDaybookSource, getDaybookSource, type DaybookSnapshot } from '../src/lib/daybook-source';
import { closeDatabase, execute, itemSchema } from '../src/lib/store';
import { setupOwner, sessionCookie } from '../src/lib/auth';

const env = { ...process.env }, origin = 'https://cli.example.test';
let directory: string, cookie: string;
const projectId = randomUUID();
async function run(args: string[]) { const events: any[] = []; const code = await executeCli(args, event => events.push(event)); return { code, events, last: events.at(-1) }; }
before(async () => {
 directory = await mkdtemp(join(tmpdir(), 'ash-cli-test-'));
 Object.assign(process.env, { NODE_ENV:'development', DATABASE_URL:`file:${join(directory,'test.db').replaceAll('\\','/')}`, APP_URL:'http://localhost:3047', SESSION_SECRET:'cli-test-secret-at-least-thirty-two-characters', SETUP_TOKEN:'fixture-setup-token-long-enough', DAYBOOK_SOURCE_URL:origin, DAYBOOK_SOURCE_TOKEN_FILE:join(directory,'token') });
 for (const key of ['VERCEL','DATABASE_AUTH_TOKEN','TURSO_AUTH_TOKEN','ASH_DESKTOP_RUNTIME']) delete process.env[key];
 cookie = sessionCookie(await setupOwner('fixture-setup-token-long-enough','cli-fixture-password'));
 await getDaybookSource(); await libraryDatabase(); await ashHomeFolderDatabase(); await activityDatabase();
 const now = new Date().toISOString();
 const snapshot: DaybookSnapshot = { formatVersion:1,generatedAt:now,source:{id:'daybook',origin},items:[{...itemSchema.parse({kind:'project',title:'CLI fixture project'}),id:projectId,createdAt:now,updatedAt:now}],settings:{displayName:'Fixture',timezone:'Etc/UTC'},calendar:{events:[],staleAccounts:[]},health:{accounts:[],automatic:null} };
 await createDaybookSource({readToken:async()=>`ashd_${'a'.repeat(43)}`,fetch:async()=>Response.json(snapshot)}).refreshDaybookSource();
});
beforeEach(async () => {
 await execute('DELETE FROM ash_cli_activity'); await execute('DELETE FROM ash_project_libraries'); await execute('DELETE FROM ash_project_library_requests');
 await execute('DELETE FROM ash_home_folder_layouts'); await execute('DELETE FROM ash_home_folder_requests');
});
after(async () => { closeDatabase(); process.env = env; assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep)); await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100}); });

test('CLI reads report source freshness, never fetch remotely, and record redacted lifecycle events', async () => {
 const fetch = globalThis.fetch; globalThis.fetch = async () => { throw new Error('network must not be used'); };
 try {
  for (const name of ['status','projects','folders','channels','library']) {
   const result = await run([name]); assert.equal(result.code,0,JSON.stringify(result.last));
   assert.deepEqual(result.events.map(e=>e.type),['progress','progress','result']);
   if(name==='status') { assert.equal(result.last.result.projects,1); assert.equal(result.last.result.snapshotOnly,true); assert.ok(result.last.result.sourceFetchedAt); }
  }
  const history = await listCliActivity(origin); assert.equal(history.runs.length,5);
  assert.ok(history.runs.every(r=>r.status==='succeeded' && r.events.length===3));
  assert.ok(!JSON.stringify(history).includes('CLI fixture project')); assert.ok(!JSON.stringify(history).includes(process.env.SESSION_SECRET!));
  await run(['activity']); assert.equal((await listCliActivity(origin)).runs.length,5);
 } finally { globalThis.fetch = fetch; }
});
test('favorite changes survive reopen, refresh their revision, and preserve all source projects', async () => {
 const snapshot = JSON.stringify((await getDaybookSource()).snapshot), id=randomUUID();
 assert.equal((await run(['favorite',projectId,'on','--request-id',id])).code,0);
 assert.deepEqual((await getLibrary(origin)).favorites,[projectId]); closeDatabase();
 assert.deepEqual((await getLibrary(origin)).favorites,[projectId]);
 assert.equal((await run(['favorite',projectId,'on','--request-id',id])).last.repeated,true);
 assert.equal((await getLibrary(origin)).revision,1);
 assert.equal((await run(['favorite',projectId,'off','--request-id',id])).code,1);
 assert.deepEqual((await getLibrary(origin)).favorites,[projectId]);
 assert.equal((await run(['favorite',projectId,'off','--expect-revision','0'])).code,1);
 assert.equal((await run(['favorite',projectId,'off'])).code,0);
 assert.equal(JSON.stringify((await getDaybookSource()).snapshot),snapshot);
});
test('collections and folders support names, membership and guarded duplicate creation', async () => {
 const created=await run(['collection','create','Special projects']); assert.equal(created.code,0); const id=created.last.result.id;
 assert.equal((await run(['collection','add',id,projectId])).code,0);
 assert.equal((await run(['collection','rename',id,'More attention'])).code,0);
 assert.deepEqual((await getLibrary(origin)).collections,[{id,name:'More attention',projectIds:[projectId]}]);
 assert.equal((await run(['collection','remove',id,projectId])).code,0);
 const folder=await run(['folder','create','A folder']); assert.equal(folder.code,0);
 assert.equal((await run(['folder','create','a folder'])).code,1);
 assert.equal((await run(['folder','rename',folder.last.result.id,'Renamed folder'])).code,0);
 assert.ok((await getAshHomeFolderLayout(origin)).folders.some(f=>f.name==='Renamed folder'));
 assert.equal((await run(['folder','create','Child','--parent',folder.last.result.id])).code,0);
});
test('invalid, arbitrary, destructive and unexpected flags are rejected and safely logged', async () => {
 for (const args of [['exec','whoami'],['favorite',projectId,'maybe'],['collection','delete',randomUUID()],['folder','remove',randomUUID()],['status','--environment','secret'],['status','--query','x'],['projects','--query','x','--query','y'],['favorite',projectId,'on','--expect-revision','-1']]) {
  assert.throws(()=>parseCommand(args)); assert.equal((await run(args)).code,1);
 }
 assert.equal((await getLibrary(origin)).revision,0);
 const history=await listCliActivity(origin); assert.ok(history.runs.every(r=>r.status==='failed'));
 assert.ok(!JSON.stringify(history).includes('whoami')); assert.ok(!JSON.stringify(history).includes('secret'));
});
test('uncertain exact receipt recovery confirms an already committed mutation without applying it twice', async () => {
 const id=randomUUID(), request={sourceOrigin:origin,expectedRevision:0,requestId:id,command:{type:'favorite' as const,projectId,favorite:true}};
 await claimCliRun(origin,id,'favorite','{}'); await advanceCliRun(origin,id,'saving','Saving.',{prepared:{domain:'library',request}});
 await changeLibrary(request); // Simulated crash between commit and the activity acknowledgement.
 await execute("UPDATE ash_cli_activity SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=?",[id]);
 const result=await run(['retry',id]); assert.equal(result.code,0); assert.equal((await getLibrary(origin)).revision,1);
 assert.equal((await readCliRun(origin,id)).status,'succeeded');
 assert.equal((await run(['retry',id])).last.repeated,true);
});
test('fresh in-progress command cannot be retried; stale running state is displayed honestly', async () => {
 const id=randomUUID(); await claimCliRun(origin,id,'favorite','{}');
 await advanceCliRun(origin,id,'saving','Saving.',{prepared:{domain:'library',request:{sourceOrigin:origin,requestId:id,expectedRevision:0,command:{type:'favorite',projectId,favorite:true}}}});
 assert.equal((await run(['retry',id])).code,1); assert.equal((await readCliRun(origin,id)).status,'running');
 const runInfo=(await listCliActivity(origin)).runs[0]; assert.equal(cliDisplayStatus(runInfo,Date.parse(runInfo.updatedAt)+61000),'uncertain');
 assert.equal((await getLibrary(origin)).revision,0);
});
test('Activity API requires owner authentication, source scope, and does not expose private receipts', async () => {
 await run(['favorite',projectId,'on']);
 const url=`http://localhost:3047/api/daybook/home/activity?sourceOrigin=${encodeURIComponent(origin)}`;
 assert.equal((await cliActivityGET(new Request(url))).status,401);
 const response=await cliActivityGET(new Request(url,{headers:{cookie}})); assert.equal(response.status,200);
 const body=await response.text(); assert.ok(!body.includes('prepared_json')); assert.ok(!body.includes(projectId));
 assert.notEqual((await cliActivityGET(new Request(url.replace(encodeURIComponent(origin),encodeURIComponent('https://other.example.test')),{headers:{cookie}}))).status,200);
});
test('profile validation refuses missing database without creating a replacement', async () => {
 const root=join(directory,'missing-profile'); await mkdir(root); const environment=join(root,'environment.mjs'), database=join(root,'missing.db');
 await writeFile(environment,`export const personalEnv=${JSON.stringify({DATABASE_URL:'file:'+database})};`);
 await writeFile(join(root,'desktop-profile.json'),JSON.stringify({version:1,environmentModule:environment,workingDirectory:root}));
 await assert.rejects(()=>loadCliProfile(root));
 const {stat}=await import('node:fs/promises'); await assert.rejects(()=>stat(database));
});
