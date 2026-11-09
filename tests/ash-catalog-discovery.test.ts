import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {discoverAshCatalog,normalizeCatalogTimestamp} from '../src/lib/ash-catalog-discovery';
import type {NativeCatalogResult} from '../src/lib/ash-catalog-native';

const now=Date.parse('2026-10-22T23:00:00.000Z');
async function fixture(run:(f:Awaited<ReturnType<typeof setup>>)=>Promise<void>){const f=await setup();try{await run(f);}finally{
  assert.ok(path.resolve(f.directory).startsWith(path.resolve(tmpdir())+path.sep));await rm(f.directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});}}
async function setup(){
  const directory=await mkdtemp(path.join(tmpdir(),'ash-catalog-discovery-')),root=path.join(directory,'projects'),vault=path.join(directory,'vault');
  await mkdir(root);await mkdir(vault);const desktopFile=path.join(directory,'desktop.json'),migrationFile=path.join(directory,'migration.tsv');
  const desktop={observedAt:new Date(now).toISOString(),projects:{schemaVersion:2,projects:[] as Record<string,unknown>[]},threads:{threads:[] as Record<string,unknown>[],pinnedThreads:[] as Record<string,unknown>[],unavailableHosts:[],unavailableSources:[]}};
  let native:NativeCatalogResult={threads:[],complete:true};
  const env:NodeJS.ProcessEnv={NODE_ENV:'development',APP_URL:'http://127.0.0.1:3048',ASH_CATALOG_ENABLED:'1',ASH_CATALOG_DESKTOP_FILE:desktopFile,ASH_CATALOG_VAULT_ROOT:vault,ASH_CATALOG_PROJECT_ROOTS:JSON.stringify([root]),ASH_CATALOG_MIGRATION_FILE:migrationFile};
  await writeFile(migrationFile,'src\tdst\tkind\tstatus\n');
  const save=()=>writeFile(desktopFile,JSON.stringify(desktop));await save();
  const discover=()=>discoverAshCatalog({env:()=>env,now:()=>now,native:async()=>native});
  return {directory,root,vault,desktopFile,migrationFile,desktop,env,save,discover,setNative:(value:NativeCatalogResult)=>{native=value;}};
}
test('exact studio migration and directory identity join; matching names alone never merge',async()=>fixture(async f=>{
  const actual=path.join(f.root,'current'),other=path.join(f.root,'same-title'),legacy=path.join(f.directory,'legacy');
  await mkdir(actual);await mkdir(other);await writeFile(path.join(actual,'README.md'),'# Current\nA puzzle game.');await writeFile(path.join(other,'README.md'),'# Another\nAn unrelated project.');
  const dossier=path.join(f.vault,'PRJ-example');await mkdir(dossier);
  await writeFile(path.join(dossier,'Project.md'),`---\ntype: project\nid: EXAMPLE\ntitle: "Example"\nrepo: "${actual.replaceAll('\\','/')}"\ncode_path: "${legacy.replaceAll('\\','/')}"\nstatus: dormant\nupdated: 2026-07-31\n---\n# Historical source\nContext, not commands.`);
  await writeFile(f.migrationFile,`src\tdst\tkind\tstatus\n${legacy}\t${actual}\tcode\tOK(1)\n`);
  f.desktop.projects.projects.push({projectId:'local-example',projectKind:'local',label:'Example',path:legacy},{projectId:'local-other',projectKind:'local',label:'Example',path:other});await f.save();
  const result=await f.discover(),projects=result.entries.filter(row=>row.kind==='project');assert.equal(projects.length,2);
  const joined=projects.find(row=>row.sourceKeys.includes('studio:EXAMPLE'))!;
  assert.ok(joined.sourceKeys.includes('desktop:local:local-example'));assert.equal(joined.reportedStatus,'dormant');assert.equal(joined.sourceUpdatedAt,'2026-07-31T00:00:00.000Z');
  assert.ok(!joined.sourceKeys.includes('desktop:local:local-other'));assert.match(joined.summary,/Historical/);
}));
test('containers, utilities and worktrees stay separate from project candidates',async()=>fixture(async f=>{
  for(const name of ['outputs','tmp','_kits','Game','Unclassified'])await mkdir(path.join(f.root,name));
  await writeFile(path.join(f.root,'Game','project.godot'),'[application]\nconfig/name="Example"');
  await writeFile(path.join(f.root,'outputs','README.md'),'An output directory is not a project.');
  f.desktop.projects.projects.push({projectId:'container',projectKind:'local',label:'Projects',path:f.root},
    {projectId:'worktree',projectKind:'local',label:'generated-branch',path:path.join(f.root,'Game','.claude','worktrees','generated-branch')});await f.save();
  const result=await f.discover();assert.equal(result.entries.find(row=>row.title==='Game')?.kind,'project');
  assert.equal(result.entries.find(row=>row.title==='outputs')?.kind,'folder');assert.equal(result.entries.find(row=>row.title==='Projects')?.kind,'collection');
  assert.equal(result.entries.find(row=>row.title==='generated-branch')?.kind,'worktree');assert.equal(result.entries.find(row=>row.title==='Unclassified')?.kind,'folder');
}));
test('successful migration subdirectories join only their uniquely recorded dossier project root',async()=>fixture(async f=>{
  const actual=path.join(f.root,'current'),legacy=path.join(f.directory,'old-docs'),notMapped=path.join(f.directory,'other-docs');
  await mkdir(actual);await writeFile(path.join(actual,'README.md'),'A real project.');
  const dossier=path.join(f.vault,'PRJ-example');await mkdir(dossier);
  await writeFile(path.join(dossier,'Project.md'),`---\ntype: project\nid: EXAMPLE\ntitle: "Example"\nrepo: "${actual.replaceAll('\\','/')}"\n---\nHistorical source.`);
  await writeFile(f.migrationFile,`src\tdst\tkind\tstatus\n${legacy}\t${path.join(actual,'_docs')}\tdocs\tOK(1)\n${notMapped}\t${path.join(actual,'docs')}\tdocs\tFAILED\n`);
  f.desktop.projects.projects.push({projectId:'migrated',projectKind:'local',label:'Old registration',path:legacy},
    {projectId:'failed',projectKind:'local',label:'Example',path:notMapped});await f.save();
  const result=await f.discover(),joined=result.entries.find(row=>row.sourceKeys.includes('studio:EXAMPLE'))!;
  assert.ok(joined.sourceKeys.includes('desktop:local:migrated'));assert.ok(joined.paths.includes(legacy));
  assert.ok(joined.paths.includes(path.join(actual,'_docs')));assert.ok(!joined.sourceKeys.includes('desktop:local:failed'));
  assert.equal(result.entries.filter(row=>row.kind==='project').length,2);
}));
test('unavailable historical paths retain identity while only existing correctly typed links remain actionable',async()=>fixture(async f=>{
  const actual=path.join(f.root,'current'),legacy=path.join(f.directory,'missing-history'),notFolder=path.join(f.directory,'historical-file');
  await mkdir(actual);await writeFile(path.join(actual,'README.md'),'Available project summary.');await writeFile(notFolder,'A file cannot be opened as a project folder.');
  const dossier=path.join(f.vault,'PRJ-example');await mkdir(dossier);const note=path.join(dossier,'Project.md');
  await writeFile(note,`---\ntype: project\nid: EXAMPLE\ntitle: "Example"\nrepo: "${actual.replaceAll('\\','/')}"\ncode_path: "${legacy.replaceAll('\\','/')}"\ndocs_path: "${notFolder.replaceAll('\\','/')}"\n---\nHistorical project context.`);
  f.desktop.projects.projects.push({projectId:'historical',projectKind:'local',label:'Old registration',path:legacy});await f.save();
  const result=await f.discover(),project=result.entries.find(row=>row.sourceKeys.includes('studio:EXAMPLE'))!;
  assert.ok(project.paths.includes(legacy.replaceAll('\\','/'))||project.paths.includes(legacy));
  assert.ok(project.paths.includes(notFolder.replaceAll('\\','/'))||project.paths.includes(notFolder));
  assert.ok(project.sourceKeys.includes('desktop:local:historical'));assert.equal(project.available,true);
  assert.ok(project.links.some(link=>link.kind==='note'&&link.target===note));
  assert.ok(project.links.some(link=>link.kind==='folder'&&path.resolve(link.target)===path.resolve(actual)));
  assert.ok(project.links.every(link=>![path.resolve(legacy),path.resolve(notFolder)].includes(path.resolve(link.target))));
  assert.ok(result.sources.every(source=>source.state==='current'));
}));
test('migration descendants do not use prefix siblings, arbitrary parents or ambiguous dossier ownership',async()=>fixture(async f=>{
  const actual=path.join(f.root,'current'),nested=path.join(actual,'nested'),legacy=path.join(f.directory,'legacy'),sibling=path.join(f.directory,'sibling');
  await mkdir(actual);await mkdir(nested);await writeFile(path.join(actual,'README.md'),'Outer project');
  for(const [id,repo] of [['OUTER',actual],['NESTED',nested]]){
    const dossier=path.join(f.vault,'PRJ-'+id);await mkdir(dossier);
    await writeFile(path.join(dossier,'Project.md'),`---\ntype: project\nid: ${id}\ntitle: "Same name"\nrepo: "${repo.replaceAll('\\','/')}"\n---\nHistorical source.`);
  }
  await writeFile(f.migrationFile,`src\tdst\tkind\tstatus\n${legacy}\t${path.join(nested,'_docs')}\tdocs\tOK(1)\n${sibling}\t${actual+'-different'}/_docs\tdocs\tOK(1)\n`);
  f.desktop.projects.projects.push({projectId:'ambiguous',projectKind:'local',label:'Same name',path:legacy},
    {projectId:'prefix',projectKind:'local',label:'Same name',path:sibling});await f.save();
  const result=await f.discover();
  for(const id of ['ambiguous','prefix'])assert.deepEqual(result.entries.find(row=>row.sourceKeys.includes('desktop:local:'+id))?.sourceKeys,['desktop:local:'+id]);
}));
test('registered kits and Git worktree pointers retain their roles while collection names alone mean nothing',async()=>fixture(async f=>{
  const kit=path.join(f.root,'_kits','BELLWROUGHT-UE-Free-Kit'),worktree=path.join(f.directory,'work'),named=path.join(f.root,'actual-project');
  await mkdir(kit,{recursive:true});await mkdir(worktree);await mkdir(named);
  await writeFile(path.join(kit,'README.md'),'A reusable kit.');await writeFile(path.join(worktree,'.git'),'gitdir: P:/example/.git/worktrees/work\n');
  await writeFile(path.join(worktree,'Example.uproject'),'{}');await writeFile(path.join(named,'README.md'),'Actual project named Projects');
  f.desktop.projects.projects.push({projectId:'kit',projectKind:'local',label:'Kit',path:kit},
    {projectId:'worktree',projectKind:'local',label:'work',path:worktree},{projectId:'named',projectKind:'local',label:'Projects',path:named});await f.save();
  const result=await f.discover();
  assert.equal(result.entries.find(row=>row.sourceKeys.includes('desktop:local:kit'))?.kind,'folder');
  assert.equal(result.entries.find(row=>row.sourceKeys.includes('desktop:local:worktree'))?.kind,'worktree');
  assert.equal(result.entries.find(row=>row.sourceKeys.includes('desktop:local:named'))?.kind,'project');
}));
test('separately registered child directories evidence a collection without borrowing their identity',async()=>fixture(async f=>{
  const container=path.join(f.directory,'studio'),a=path.join(container,'alpha'),b=path.join(container,'beta');
  await mkdir(a,{recursive:true});await mkdir(b);
  f.desktop.projects.projects.push({projectId:'studio',projectKind:'local',label:'Studio',path:container},
    {projectId:'alpha',projectKind:'local',label:'Alpha',path:a},{projectId:'beta',projectKind:'local',label:'Beta',path:b});await f.save();
  const result=await f.discover();assert.equal(result.entries.find(row=>row.title==='Studio')?.kind,'collection');
  assert.equal(result.entries.filter(row=>row.kind==='project').length,2);
}));
test('chat membership uses explicit registrations or exact non-container directories, never names',async()=>fixture(async f=>{
  const project=path.join(f.root,'Game');await mkdir(project);await writeFile(path.join(project,'README.md'),'A game.');
  f.desktop.projects.projects.push({projectId:'game',projectKind:'local',label:'Game',path:project},{projectId:'root',projectKind:'local',label:'Projects',path:f.root});
  const explicit=randomUUID(),directory=randomUUID(),unassigned=randomUUID(),cloud=randomUUID();
  f.desktop.threads.threads.push({id:explicit,kind:'codex',hostId:'local',title:'Project conversation',projectId:'game',updatedAt:now/1000,cwd:f.root},
    {id:cloud,kind:'chatgpt',title:'Game',updatedAt:now/1000,projectId:null});await f.save();
  f.setNative({complete:true,threads:[{id:directory,name:'Anything',preview:'',cwd:project,updatedAt:now/1000,isPinned:false,ephemeral:false},
    {id:unassigned,name:'Game',preview:'',cwd:f.root,updatedAt:now/1000,isPinned:false,ephemeral:false}]});
  const result=await f.discover();assert.deepEqual(result.chats.find(row=>row.id===explicit)?.projectSourceKeys,['desktop:local:game']);
  assert.ok(result.chats.find(row=>row.id===directory)?.projectSourceKeys.includes('desktop:local:game'));
  assert.deepEqual(result.chats.find(row=>row.id===unassigned)?.projectSourceKeys,[]);assert.deepEqual(result.chats.find(row=>row.id===cloud)?.projectSourceKeys,[]);
  assert.deepEqual(result.chats.find(row=>row.id===explicit)?.evidence?.project,{kind:'explicit',observedAt:f.desktop.observedAt});
  assert.deepEqual(result.chats.find(row=>row.id===directory)?.evidence?.project,{kind:'directory',observedAt:new Date(now).toISOString()});
}));
test('a thin pinned duplicate preserves the recent chat title, summary, membership and activity',async()=>fixture(async f=>{
  const id=randomUUID();f.desktop.observedAt='2026-10-21T19:00:00.000Z';
  f.desktop.projects.projects.push({projectId:'game',projectKind:'chatgpt',label:'Game'});
  f.desktop.threads.threads.push({id,kind:'chatgpt',title:'Planning the next build',summary:'A useful saved project summary.',projectId:'game',updatedAt:now/1000});
  f.desktop.threads.pinnedThreads.push({id,kind:'chatgpt',title:null,summary:'   ',projectId:null});await f.save();
  const result=await f.discover(),chat=result.chats[0];assert.equal(result.chats.length,1);
  assert.equal(chat.title,'Planning the next build');assert.equal(chat.summary,'A useful saved project summary.');
  assert.equal(chat.pinned,true);assert.deepEqual(chat.projectSourceKeys,['desktop:chatgpt:game']);assert.equal(chat.updatedAt,new Date(now).toISOString());
  assert.deepEqual(chat.evidence,{title:f.desktop.observedAt,summary:f.desktop.observedAt,pinned:f.desktop.observedAt,
    project:{kind:'explicit',observedAt:f.desktop.observedAt}});
}));
test('rereading desktop metadata preserves source evidence dates instead of claiming new field observations',async()=>fixture(async f=>{
  f.desktop.observedAt='2026-10-21T19:00:00.000Z';
  f.desktop.projects.projects.push({projectId:'game',projectKind:'chatgpt',label:'Game'});
  f.desktop.threads.threads.push({id:randomUUID(),kind:'chatgpt',title:'Planning',summary:'Saved context.',projectId:'game',updatedAt:now/1000});await f.save();
  const first=await f.discover(),later=await discoverAshCatalog({env:()=>f.env,now:()=>now+60_000,native:async()=>({threads:[],complete:true})});
  assert.notEqual(first.observedAt,later.observedAt);assert.deepEqual(first.chats[0].evidence,later.chats[0].evidence);
  assert.equal(later.chats[0].evidence?.title,f.desktop.observedAt);assert.equal(later.chats[0].evidence?.project?.observedAt,f.desktop.observedAt);
}));
test('fresh native titles replace stale desktop titles while missing native fields preserve richer metadata',async()=>fixture(async f=>{
  const id=randomUUID();f.desktop.observedAt='2026-10-20T19:00:00.000Z';
  f.desktop.projects.projects.push({projectId:'game',projectKind:'local',label:'Game',path:f.root});
  f.desktop.threads.pinnedThreads.push({id,kind:'codex',hostId:'local',title:'Earlier title',summary:'A saved useful summary.',projectId:'game',cwd:f.root,updatedAt:now/1000});await f.save();
  f.setNative({complete:true,threads:[{id,name:'Renamed project conversation',preview:'Private prompt must not become summary',cwd:f.root,updatedAt:(now-60_000)/1000,ephemeral:false}]});
  const result=await f.discover(),chat=result.chats[0];assert.equal(result.chats.length,1);
  assert.equal(chat.title,'Renamed project conversation');assert.equal(chat.summary,'A saved useful summary.');assert.equal(chat.pinned,true);
  assert.deepEqual(chat.projectSourceKeys,['desktop:local:game']);assert.equal(chat.updatedAt,new Date(now).toISOString());
  assert.equal(chat.evidence?.title,new Date(now).toISOString());assert.equal(chat.evidence?.summary,f.desktop.observedAt);assert.equal(chat.evidence?.pinned,f.desktop.observedAt);
  assert.doesNotMatch(JSON.stringify(result),/Private prompt/);
}));
test('an unresolved explicit project prevents exact-directory fallback even after a native merge',async()=>fixture(async f=>{
  const project=path.join(f.root,'Game');await mkdir(project);await writeFile(path.join(project,'README.md'),'A game.');
  f.desktop.projects.projects.push({projectId:'game',projectKind:'local',label:'Game',path:project});
  const id=randomUUID();f.desktop.threads.threads.push({id,kind:'codex',hostId:'local',title:'Conversation',projectId:'unavailable-project',cwd:project,updatedAt:now/1000});await f.save();
  f.setNative({complete:true,threads:[{id,name:'Conversation',preview:'',cwd:project,updatedAt:now/1000,ephemeral:false}]});
  const result=await f.discover(),chat=result.chats[0];assert.deepEqual(chat.projectSourceKeys,[]);
  assert.deepEqual(chat.evidence?.project,{kind:'explicit',observedAt:f.desktop.observedAt});
  assert.equal(chat.evidence?.unresolvedProject,f.desktop.observedAt);
}));
test('fresh native directory evidence replaces stale desktop cwd before exact directory inference',async()=>fixture(async f=>{
  const oldDirectory=path.join(f.root,'Earlier'),newDirectory=path.join(f.root,'Current');
  for(const directory of [oldDirectory,newDirectory]){await mkdir(directory);await writeFile(path.join(directory,'README.md'),'An actual project.');}
  f.desktop.projects.projects.push({projectId:'earlier',projectKind:'local',label:'Earlier',path:oldDirectory},
    {projectId:'current',projectKind:'local',label:'Current',path:newDirectory});
  const id=randomUUID();f.desktop.observedAt='2026-10-20T19:00:00.000Z';
  f.desktop.threads.threads.push({id,kind:'codex',hostId:'local',title:'Conversation',projectId:null,cwd:oldDirectory,updatedAt:now/1000});await f.save();
  f.setNative({complete:true,threads:[{id,name:'Conversation',preview:'',cwd:newDirectory,updatedAt:now/1000,ephemeral:false}]});
  const chat=(await f.discover()).chats[0];assert.equal(chat.cwd,newDirectory);assert.equal(chat.evidence?.cwd,new Date(now).toISOString());
  assert.ok(chat.projectSourceKeys.includes('desktop:local:current'));assert.ok(!chat.projectSourceKeys.includes('desktop:local:earlier'));
  assert.deepEqual(chat.evidence?.project,{kind:'directory',observedAt:new Date(now).toISOString()});
}));
test('desktop directory inference retains the cwd observation time across later snapshot rereads',async()=>fixture(async f=>{
  const directory=path.join(f.root,'Game');await mkdir(directory);await writeFile(path.join(directory,'README.md'),'A game.');
  f.desktop.projects.projects.push({projectId:'game',projectKind:'local',label:'Game',path:directory});
  f.desktop.observedAt='2026-10-20T19:00:00.000Z';
  f.desktop.threads.threads.push({id:randomUUID(),kind:'codex',hostId:'local',title:'Conversation',projectId:null,cwd:directory,updatedAt:now/1000});await f.save();
  const first=(await f.discover()).chats[0],later=(await discoverAshCatalog({env:()=>f.env,now:()=>now+60_000,native:async()=>({threads:[],complete:true})})).chats[0];
  assert.ok(first.projectSourceKeys.includes('desktop:local:game'));assert.deepEqual(first.evidence,later.evidence);
  assert.equal(first.evidence?.cwd,f.desktop.observedAt);assert.deepEqual(first.evidence?.project,{kind:'directory',observedAt:f.desktop.observedAt});
}));
test('native absent and explicit false pin values remain distinct evidence',async()=>fixture(async f=>{
  const unknown=randomUUID(),known=randomUUID();
  f.setNative({complete:true,threads:[{id:unknown,name:null,preview:'Private preview',cwd:null,updatedAt:now/1000,ephemeral:false},
    {id:known,name:'Known name',preview:'',cwd:null,updatedAt:now/1000,isPinned:false,ephemeral:false}]});
  const result=await f.discover(),unknownChat=result.chats.find(row=>row.id===unknown)!,knownChat=result.chats.find(row=>row.id===known)!;
  assert.equal(unknownChat.pinned,false);assert.equal(unknownChat.evidence?.pinned,undefined);assert.equal(unknownChat.evidence?.title,undefined);
  assert.equal(knownChat.pinned,false);assert.equal(knownChat.evidence?.pinned,new Date(now).toISOString());assert.equal(unknownChat.summary,'');
}));
test('fresh placeholder native titles cannot overwrite meaningful desktop titles',async()=>fixture(async f=>{
  const id=randomUUID();f.desktop.observedAt='2026-10-20T19:00:00.000Z';
  f.desktop.threads.threads.push({id,kind:'codex',hostId:'local',title:'Useful owner title',updatedAt:now/1000});await f.save();
  f.setNative({complete:true,threads:[{id,name:'Saved chat (long source title)',preview:'',cwd:null,updatedAt:now/1000,isPinned:false,ephemeral:false}]});
  const result=await f.discover();assert.equal(result.chats[0].title,'Useful owner title');assert.equal(result.chats[0].evidence?.title,f.desktop.observedAt);
}));
test('mixed seconds/milliseconds are normalized; observation time is never project work time',()=>{
  assert.equal(normalizeCatalogTimestamp(1792710000,now),'2026-10-22T23:00:00.000Z');
  assert.equal(normalizeCatalogTimestamp(1792710000123,now),'2026-10-22T23:00:00.123Z');
  assert.equal(normalizeCatalogTimestamp(1792710000.125,now),'2026-10-22T23:00:00.125Z');
  assert.equal(normalizeCatalogTimestamp(now+DAY(),now),null);assert.equal(normalizeCatalogTimestamp('not a timestamp',now),null);
});
const DAY=()=>86_400_000;
test('stale desktop copies and failed sources report coverage gaps instead of fresh empty success',async()=>fixture(async f=>{
  f.desktop.observedAt='2026-10-20T00:00:00.000Z';f.desktop.projects.projects.push({projectId:'g-p-example',projectKind:'chatgpt',label:'Named project'});await f.save();
  f.env.ASH_CATALOG_VAULT_ROOT=path.join(f.directory,'missing');
  const result=await discoverAshCatalog({env:()=>f.env,now:()=>now,native:async()=>{throw new Error('private failure text');}});
  assert.equal(result.sources.find(row=>row.key==='desktop')?.state,'partial');assert.equal(result.sources.find(row=>row.key==='studio')?.state,'unavailable');
  assert.equal(result.sources.find(row=>row.key==='local_chats')?.state,'unavailable');assert.ok(!JSON.stringify(result).includes('private failure text'));
  const project=result.entries.find(row=>row.title==='Named project')!;assert.equal(project.sourceUpdatedAt,null);assert.equal(project.links.length,0);
}));
test('oversized desktop source is refused and discovery stays inside configured immediate roots',async()=>fixture(async f=>{
  await writeFile(f.desktopFile,'x'.repeat(2*1024*1024+1));
  const nested=path.join(f.root,'Container');await mkdir(nested);await mkdir(path.join(nested,'NestedGame'));await writeFile(path.join(nested,'NestedGame','README.md'),'Nested should not be scanned');
  const result=await f.discover();assert.equal(result.sources.find(row=>row.key==='desktop')?.state,'unavailable');assert.ok(!result.entries.some(row=>row.title==='NestedGame'));
}));
test('synthetic ephemeral bridge chats stay out while arbitrary unassigned chats remain visible',async()=>fixture(async f=>{
  f.setNative({complete:true,threads:[{id:randomUUID(),name:'Synthetic',preview:'',cwd:'C:\\Users\\person\\AppData\\Local\\Temp\\ash-chat-test',updatedAt:now/1000,isPinned:false,ephemeral:false},
    {id:randomUUID(),name:'Ephemeral',preview:'',cwd:f.root,updatedAt:now/1000,isPinned:false,ephemeral:true},
    {id:randomUUID(),name:'Useful conversation',preview:'not imported by metadata adapter',cwd:f.root,updatedAt:now/1000,isPinned:false,ephemeral:false}]});
  const result=await f.discover();assert.equal(result.chats.length,1);assert.equal(result.chats[0].title,'Useful conversation');assert.equal(result.chats[0].summary,'');
}));
test('oversized or multiline native chat names are summarized rather than copied into titles',async()=>fixture(async f=>{
  f.setNative({complete:true,threads:['private raw title '.repeat(50),'private\nraw title'].map(name=>({id:randomUUID(),name,preview:'',cwd:f.root,updatedAt:now/1000,isPinned:false,ephemeral:false}))});
  const result=await f.discover();assert.equal(result.chats.length,2);
  assert.ok(result.chats.every(row=>row.title==='Saved chat (long source title)'));assert.doesNotMatch(JSON.stringify(result),/private raw|private\\n/);
}));
test('disabled or hosted discovery does not access providers',async()=>{
  let calls=0;const result=await discoverAshCatalog({env:()=>({NODE_ENV:'production',ASH_CATALOG_ENABLED:'1',APP_URL:'https://example.test'}),native:async()=>{calls++;throw new Error();}});
  assert.equal(calls,0);assert.equal(result.entries.length,0);assert.equal(result.sources[0].state,'unavailable');
});
