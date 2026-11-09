import {lstat,readFile,readdir,realpath,stat} from 'node:fs/promises';
import path from 'node:path';
import type {CatalogChat,CatalogDiscoveredEntry,CatalogLink,CatalogObservation,CatalogSourceReport} from './ash-catalog-types';
import {catalogLocalEnvironment,readNativeCatalog,type NativeCatalogResult} from './ash-catalog-native';
import {mergeCatalogChat,meaningfulCatalogTitle} from './ash-catalog-chat-merge';

export interface CatalogDiscoveryOptions {env?:()=>NodeJS.ProcessEnv;now?:()=>number;native?:()=>Promise<NativeCatalogResult>}
const MAX_FILE=2*1024*1024,MAX_CHILDREN=500,DAY=86_400_000;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const string=(value:unknown)=>typeof value==='string'?value:'';
const clean=(value:string,limit:number)=>Array.from(value.replaceAll('\0','').replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g,'')).slice(0,limit).join('').trim();
const unique=(values:string[])=>[...new Set(values)];
const keyPath=(value:string)=>/^[a-z]:[\\/]/i.test(value)?path.win32.normalize(value).replaceAll('\\','/').replace(/\/$/,'').toLowerCase():path.resolve(value).replaceAll('\\','/').replace(/\/$/,'');
const absolute=(value:string)=>value.length<=2048&&!value.includes('\0')&&!/^\\\\/.test(value)&&(path.isAbsolute(value)||path.win32.isAbsolute(value));
const sourceKey=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)?value:null;
function time(value:unknown,now:number):string|null {
  let parsed:number;
  if(typeof value==='number')parsed=value>10_000_000_000?value:value*1000;
  else if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}(?:T.+)?$/.test(value))parsed=Date.parse(value.length===10?value+'T00:00:00Z':value);
  else return null;
  return Number.isFinite(parsed)&&parsed>=Date.UTC(2000,0,1)&&parsed<=now+60_000?new Date(parsed).toISOString():null;
}
export const normalizeCatalogTimestamp=time;
async function boundedFile(file:string,limit=MAX_FILE) {
  if(!absolute(file))throw new Error('Invalid configured file.');
  const metadata=await lstat(file);if(!metadata.isFile()||metadata.size>limit)throw new Error('Unsupported or oversized source.');
  const content=await readFile(file,'utf8');if(Buffer.byteLength(content)>limit)throw new Error('Oversized source.');return content;
}
async function existing(value:string){try{return (await stat(value)).isDirectory();}catch{return false;}}
function frontmatter(content:string) {
  const match=content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);if(!match)return null;
  const result:Record<string,string>={};
  for(const line of match[1].split(/\r?\n/)){
    const field=line.match(/^([a-z_][a-z0-9_]*):[ \t]*(.*)$/);if(!field)continue;
    let value=field[2].trim();
    if(value.startsWith('"')&&value.endsWith('"')){try{value=JSON.parse(value);}catch{value=value.slice(1,-1);}}
    else if(value.startsWith("'")&&value.endsWith("'"))value=value.slice(1,-1).replaceAll("''","'");
    result[field[1]]=clean(value,2000);
  }
  return {fields:result,body:content.slice(match[0].length)};
}
function excerpt(content:string,limit=1400){return clean(content.replace(/```[\s\S]*?```/g,'[code omitted]').replace(/^\s*<!--[^]*?-->\s*$/gm,'').replace(/^#+\s*/gm,'').replace(/\n{3,}/g,'\n\n'),limit);}
const excludedName=(name:string)=>/^\./.test(name)||/^_(?:kits|legacy|archive|scratch)/i.test(name)||/^(?:tmp|temp|outputs|src|node_modules|dist|build|artifacts|scratch|assets?|downloads?)$/i.test(name);
const utilityLocation=(value:string)=>excludedName(keyPath(value).split('/').pop()??'')||/(?:^|\/)_(?:kits|legacy|archive|scratch)(?:\/|$)/i.test(keyPath(value));
const isWorktree=(value:string)=>/[\\/]\.(?:claude|codex)[\\/]worktrees[\\/]/i.test(value);
async function declaredWorktree(value:string){
  if(isWorktree(value))return true;
  try{
    // A linked Git worktree can live anywhere (for example P:/work). Read only its small pointer file, never the target.
    const pointer=(await boundedFile(path.join(value,'.git'),4096)).trim().match(/^gitdir:[ \t]*([^\r\n]+)$/);
    if(!pointer)return false;
    const target=absolute(pointer[1])?pointer[1]:path.resolve(value,pointer[1]);
    return /\/worktrees\/[^/]+$/i.test(keyPath(target));
  }catch{return false;}
}
const isSynthetic=(cwd:string|null)=>!!cwd&&/[\\/](?:temp|tmp)[\\/](?:ash-chat-|ash-actions-|ash-preview-|ash-test-)/i.test(cwd);
const chatUrl=(source:'codex'|'chatgpt',id:string)=>uuid.test(id)?source==='codex'?`codex://threads/${id}`:`https://chatgpt.com/c/${id}`:null;
const chatTitle=(value:string,truncated=false)=>truncated||value.length>300||/[\r\n]/.test(value)?'Saved chat (long source title)':clean(value,300);

/** Reads only configured local catalog roots and supported metadata APIs. Source text is never executed. */
export async function discoverAshCatalog(options:CatalogDiscoveryOptions={}):Promise<CatalogObservation> {
  const env=(options.env??(()=>process.env))(),now=(options.now??Date.now)(),observedAt=new Date(now).toISOString();
  const result:CatalogObservation={formatVersion:1,observedAt,sources:[],entries:[],chats:[]};
  if(!catalogLocalEnvironment(env))return {...result,sources:[{key:'catalog',state:'unavailable',observedAt:null,coverage:'Catalog discovery is disabled outside the configured local app.',count:0,error:'Project discovery is not enabled on this device.'}]};
  const report=(key:string,coverage:string):CatalogSourceReport=>({key,state:'current',observedAt,coverage,count:0,error:null});
  const unavailable=(row:CatalogSourceReport,message:string)=>{row.state='unavailable';row.error=message;};
  const partial=(row:CatalogSourceReport,message:string)=>{if(row.state!=='unavailable')row.state='partial';row.error=message;};
  const roots:string[]=[];
  try{const values:unknown=JSON.parse(env.ASH_CATALOG_PROJECT_ROOTS??'[]');if(!Array.isArray(values)||values.length>10||values.some(value=>typeof value!=='string'||!absolute(value)))throw new Error();roots.push(...values);}catch{/* Report invalid roots below without falling back to a broad scan. */}
  const rootKeys=new Set(roots.map(keyPath));
  const aliases=new Map<string,Set<string>>();
  const migrations:{source:string;destination:string}[]=[];
  const addAlias=(a:string,b:string)=>{const left=keyPath(a),right=keyPath(b);if(left===right||rootKeys.has(left)||rootKeys.has(right))return;
    if(!aliases.has(left))aliases.set(left,new Set());if(!aliases.has(right))aliases.set(right,new Set());aliases.get(left)!.add(right);aliases.get(right)!.add(left);};
  let migrationProblem=false;
  if(env.ASH_CATALOG_MIGRATION_FILE){try{
    const lines=(await boundedFile(env.ASH_CATALOG_MIGRATION_FILE)).split(/\r?\n/);if(lines.length>5001)throw new Error();
    if(lines[0]!=='src\tdst\tkind\tstatus')throw new Error();
    for(const line of lines.slice(1)){if(!line.trim())continue;const cells=line.split('\t');if(cells.length!==4||!absolute(cells[0])||!absolute(cells[1])){migrationProblem=true;continue;}
      if(/^OK\(\d+\)$/.test(cells[3])&&['code','docs'].includes(cells[2])){addAlias(cells[0],cells[1]);migrations.push({source:cells[0],destination:cells[1]});}}
  }catch{migrationProblem=true;}}
  const physical=async(values:string[])=>{
    const paths=unique(values.filter(absolute));
    for(const value of [...paths])try{const resolved=await realpath(value);if(absolute(resolved)){addAlias(value,resolved);paths.push(resolved);}}catch{/* A historical path remains an attributed reference. */}
    return unique(paths);
  };
  const desktop=report('desktop','Available project registrations; recent 50 chats plus pinned chats only. Missing chats are not deletions.');result.sources.push(desktop);
  const chats=new Map<string,CatalogChat>();
  try {
    const data=object(JSON.parse(await boundedFile(env.ASH_CATALOG_DESKTOP_FILE??'')));
    const savedAt=time(data.observedAt,now);if(!savedAt)throw new Error();desktop.observedAt=savedAt;
    const projectData=object(data.projects),threadData=object(data.threads);
    if(!Array.isArray(projectData.projects)||projectData.projects.length>2000||!Array.isArray(threadData.threads)||!Array.isArray(threadData.pinnedThreads)||threadData.threads.length>50||threadData.pinnedThreads.length>500)throw new Error();
    if(now-Date.parse(savedAt)>DAY)partial(desktop,'The desktop catalog copy is more than a day old.');
    if((Array.isArray(threadData.unavailableHosts)&&threadData.unavailableHosts.length)||(Array.isArray(threadData.unavailableSources)&&threadData.unavailableSources.length))partial(desktop,'Some desktop sources could not be read.');
    const knownProjects=new Map<string,string>();
    const registrationPaths=projectData.projects.map(value=>object(value)).filter(value=>value.projectKind==='local'&&absolute(string(value.path))).map(value=>keyPath(string(value.path)));
    const registeredContainer=(location:string)=>{
      const prefix=keyPath(location)+'/';
      // Multiple separately registered child directories are explicit collection evidence; a display name is not.
      return new Set(registrationPaths.filter(value=>value.startsWith(prefix)).map(value=>value.slice(prefix.length).split('/')[0])).size>=2;
    };
    for(const value of projectData.projects){
      const project=object(value),id=sourceKey(project.projectId),title=clean(string(project.label),300);
      if(!id||!title||!['local','chatgpt'].includes(string(project.projectKind))){partial(desktop,'Some project registrations were incomplete.');continue;}
      const kind=project.projectKind as 'local'|'chatgpt',key=`desktop:${kind}:${id}`;knownProjects.set(id,key);
      const location=absolute(string(project.path))?string(project.path):null;
      const paths=location?await physical([location]):[];
      const worktree=location&&await declaredWorktree(location);
      const classification=worktree?'worktree':paths.some(utilityLocation)?'folder':location&&(rootKeys.has(keyPath(location))||registeredContainer(location))?'collection':'project';
      result.entries.push({sourceKeys:[key],title,kind:classification,paths,links:location?[{kind:'folder',label:'Registered workspace',target:location}]:[],
        summary:kind==='chatgpt'?'ChatGPT project registration. Full project instructions and conversation history are not included in this catalog.':'Codex project registration. Workspace availability and linked chats are shown separately; registration does not establish current work status.',
        sourceUpdatedAt:null,reportedStatus:null,aliases:[],available:true});
      desktop.count++;
    }
    for(const [pinned,list] of [[false,threadData.threads],[true,threadData.pinnedThreads]] as const)for(const value of list){
      const row=object(value),id=string(row.id),source=row.kind;if(!uuid.test(id)||!['codex','chatgpt'].includes(string(source)))continue;
      const cwd=absolute(string(row.cwd))?string(row.cwd):null;if(isSynthetic(cwd))continue;
      const host=source==='codex'?clean(string(row.hostId)||'local',100):null,key=source==='codex'?`codex:${host}:${id}`:`chatgpt:${id}`;
      const title=chatTitle(string(row.title),row.titleTruncated===true)||'Untitled chat';
      const projectId=sourceKey(row.projectId),projectKey=projectId?knownProjects.get(projectId):undefined,summary=clean(string(row.summary),600);
      // A snapshot reread is not a new observation. Unknown explicit memberships must also block directory guesses.
      const incoming:CatalogChat={key,source:source as 'codex'|'chatgpt',id,hostId:host,title,summary,updatedAt:time(row.updatedAt,now),
        projectSourceKeys:projectKey?[projectKey]:[],cwd,url:chatUrl(source as 'codex'|'chatgpt',id),pinned,available:true,
        evidence:{...(meaningfulCatalogTitle(title)?{title:savedAt}:{}),...(summary?{summary:savedAt}:{}),pinned:savedAt,...(cwd?{cwd:savedAt}:{}),
          ...(projectId?{project:{kind:'explicit' as const,observedAt:savedAt}}:{}),...(projectId&&!projectKey?{unresolvedProject:savedAt}:{})}};
      const previous=chats.get(key);chats.set(key,previous?mergeCatalogChat(previous,incoming,savedAt):incoming);
    }
  }catch{unavailable(desktop,'The saved desktop catalog could not be read. Its previous good copy is retained.');}
  const studio=report('studio','Bounded PRJ project dossiers and explicit migration paths. Recorded status is historical, not owner-confirmed current intent.');result.sources.push(studio);
  try {
    const root=env.ASH_CATALOG_VAULT_ROOT??'';if(!absolute(root))throw new Error();
    const children=await readdir(root,{withFileTypes:true});const folders=children.filter(row=>row.isDirectory()&&/^PRJ-/.test(row.name));
    if(folders.length>MAX_CHILDREN)partial(studio,'The studio catalog exceeded the bounded scan.');
    const ids=new Set<string>();
    for(const folder of folders.slice(0,MAX_CHILDREN))try{
      const directory=path.join(root,folder.name),files=(await readdir(directory,{withFileTypes:true})).filter(row=>row.isFile()&&/\.md$/i.test(row.name));
      if(files.length>20){partial(studio,'Some project dossiers exceeded the bounded scan.');continue;}
      let found=false;
      for(const file of files){
        const filename=path.join(directory,file.name),content=await boundedFile(filename,128*1024),parsed=frontmatter(content);
        if(!parsed||parsed.fields.type!=='project')continue;
        const fields=parsed.fields,id=sourceKey(fields.id),title=clean(fields.title??'',300);
        if(!id||!title||ids.has(id)){partial(studio,'Some project dossiers had missing or duplicate identities.');continue;}ids.add(id);found=true;
        const paths=await physical([fields.repo,fields.code_path,fields.docs_path].filter((value):value is string=>!!value&&absolute(value)));
        const body=excerpt(parsed.body,1100),recorded=time(fields.updated,now)??time(fields.created,now);
        const lines=['Historical studio project dossier. Status and stage were recorded in that source and may be inferred or out of date.',
          fields.one_liner?`Description: ${fields.one_liner}`:'',fields.engine?`Recorded engine: ${fields.engine}`:'',fields.last_touched?`Source reports last touched: ${fields.last_touched} (not independently verified).`:'',body].filter(Boolean);
        const links:CatalogLink[]=[{kind:'note',label:'Studio project dossier',target:filename},...paths.slice(0,6).map(target=>({kind:'folder' as const,label:'Recorded project location',target}))];
        result.entries.push({sourceKeys:[`studio:${id}`],title,kind:'project',paths,links,summary:clean(lines.join('\n'),2000),sourceUpdatedAt:recorded,
          reportedStatus:fields.status?clean(fields.status,100):null,aliases:fields.slug?[fields.slug]:[],available:true});studio.count++;
      }
      if(!found)partial(studio,'Some studio project folders had no readable project dossier.');
    }catch{partial(studio,'Some studio project dossiers could not be read.');}
    if(migrationProblem)partial(studio,'Some migration mappings could not be verified. Existing identities are preserved.');
  }catch{unavailable(studio,'The studio project catalog could not be read. Its previous good copy is retained.');}
  // A successful migration to a subdirectory belongs to a dossier only when that dossier explicitly names its root.
  // This does not infer identity from arbitrary ancestors, siblings, similar names or a failed migration row.
  const dossiers=result.entries.filter(entry=>entry.sourceKeys.some(key=>key.startsWith('studio:')));
  for(const migration of migrations){
    const destination=keyPath(migration.destination);
    const matches=dossiers.map(entry=>({entry,roots:entry.paths.filter(value=>!rootKeys.has(keyPath(value))&&destination.startsWith(keyPath(value)+'/'))}))
      .filter(match=>match.roots.length);
    if(matches.length===1){
      const root=matches[0].roots.sort((a,b)=>keyPath(b).length-keyPath(a).length)[0];
      addAlias(migration.destination,root);
      matches[0].entry.paths=unique([...matches[0].entry.paths,migration.source,migration.destination]);
    }
  }
  const folders=report('folders','Immediate project directories under configured roots. Only directories with project markers are treated as projects; utilities and temporary folders remain separate.');result.sources.push(folders);
  if(!roots.length)unavailable(folders,'No valid project roots are configured.');
  for(const root of roots)try{
    const rows=(await readdir(root,{withFileTypes:true})).filter(row=>row.isDirectory()||row.isSymbolicLink());
    if(rows.length>MAX_CHILDREN)partial(folders,'The folder catalog exceeded the bounded scan.');
    for(const row of rows.slice(0,MAX_CHILDREN))try{
      const directory=path.join(root,row.name);if(!(await existing(directory)))continue;
      const paths=await physical([directory]);const utility=paths.some(utilityLocation),worktree=await declaredWorktree(directory);
      let kind:CatalogDiscoveredEntry['kind']=worktree?'worktree':'folder',summary='Folder discovered under a configured project root. Its role and current work status have not been confirmed.',sourceUpdatedAt:string|null=null,title=row.name;
      const links:CatalogLink[]=[{kind:'folder',label:'Project folder',target:directory}];
      if(!utility&&!worktree){
        const names=new Set((await readdir(directory)).slice(0,2000));
        const markers=['package.json','project.godot','Cargo.toml','pyproject.toml','default.project.json','AGENTS.md','README.md','README','readme.md'];
        const unity=names.has('Assets')&&names.has('ProjectSettings');
        if(unity||names.has('.git')||markers.some(name=>names.has(name))||[...names].some(name=>/\.(?:sln|uproject|rbxl|rbxlx)$/i.test(name)))kind='project';
        const readme=['README.md','readme.md','README'].find(name=>names.has(name));
        if(readme){const filename=path.join(directory,readme),content=await boundedFile(filename,128*1024);summary=`Saved project README excerpt; source text is unverified context.\n${excerpt(content,1500)}`;
          sourceUpdatedAt=time((await stat(filename)).mtime.toISOString(),now);links.push({kind:'note',label:'Project README',target:filename});}
        else if(names.has('package.json')){const filename=path.join(directory,'package.json'),packageData=object(JSON.parse(await boundedFile(filename,64*1024)));
          const description=clean(string(packageData.description),700);summary=description?`Package description: ${description}`:'A package-based project was found. No project summary is recorded.';
          sourceUpdatedAt=time((await stat(filename)).mtime.toISOString(),now);}
        else if(kind==='project')summary='Project files were found in this folder. No bounded README summary was available; current work status is not confirmed.';
      }
      result.entries.push({sourceKeys:[`folders:${keyPath(directory)}`],title:clean(title,300),kind,paths,links,summary,sourceUpdatedAt,reportedStatus:null,aliases:[],available:true});folders.count++;
    }catch{partial(folders,'Some project folders could not be inspected.');}
  }catch{partial(folders,'One or more configured project roots could not be read.');}
  const nativeReport=report('local_chats','Active local Codex chat metadata, paginated through the supported App Server. No transcript bodies or inferred project memberships.');result.sources.push(nativeReport);
  try {
    const native=await (options.native??(()=>readNativeCatalog({env:()=>env})))();if(!native.complete)partial(nativeReport,'The local chat list exceeded the bounded scan.');
    for(const thread of native.threads){
      const cwd=absolute(string(thread.cwd))?thread.cwd:null;
      if(thread.ephemeral||isSynthetic(cwd)||!uuid.test(thread.id))continue;
      const key=`codex:local:${thread.id}`,saved=chats.get(key);
      const title=thread.name?chatTitle(thread.name):'Untitled local chat';
      const current=time(thread.updatedAt,now);
      const incoming:CatalogChat={key,source:'codex',id:thread.id,hostId:'local',title,summary:'',
        updatedAt:current,projectSourceKeys:[],cwd,url:chatUrl('codex',thread.id),pinned:thread.isPinned===true,available:true,
        evidence:{...(meaningfulCatalogTitle(title)?{title:observedAt}:{}),...(typeof thread.isPinned==='boolean'?{pinned:observedAt}:{}),...(cwd?{cwd:observedAt}:{})}};
      chats.set(key,saved?mergeCatalogChat(saved,incoming,desktop.observedAt??observedAt):incoming);nativeReport.count++;
    }
  }catch{unavailable(nativeReport,'The local chat catalog could not be read. Its previous good copy is retained.');}
  // Expand only explicit aliases. Names, similar titles, shared ancestors and thread previews never join identities.
  const expand=(paths:string[])=>{const found=new Set(paths.map(keyPath)),queue=[...found];while(queue.length){for(const key of aliases.get(queue.pop()!)??[])if(!found.has(key)){found.add(key);queue.push(key);}}return found;};
  const merged:CatalogDiscoveredEntry[]=[],identities:Set<string>[]=[];
  const rank=(entry:CatalogDiscoveredEntry)=>entry.sourceKeys.some(key=>key.startsWith('studio:'))?0:entry.sourceKeys.some(key=>key.startsWith('desktop:'))?1:2;
  for(const entry of [...result.entries].sort((a,b)=>rank(a)-rank(b))){
    const identity=entry.kind==='project'?expand(entry.paths.filter(value=>!rootKeys.has(keyPath(value)))):new Set<string>();
    const matches=identities.flatMap((keys,index)=>merged[index].kind==='project'&&[...identity].some(key=>keys.has(key))?[index]:[]);
    if(!matches.length){merged.push(entry);identities.push(identity);continue;}
    const target=merged[matches[0]],combine=[entry,...matches.slice(1).map(index=>merged[index])];
    for(const extra of combine){target.sourceKeys=unique([...target.sourceKeys,...extra.sourceKeys]);target.paths=unique([...target.paths,...extra.paths]);
      target.aliases=unique([...target.aliases,...extra.aliases,...(extra.title!==target.title?[extra.title]:[])]);
      target.links=[...new Map([...target.links,...extra.links].map(link=>[`${link.kind}:${link.target}`,link])).values()].slice(0,20);
      if(!target.summary&&extra.summary)target.summary=extra.summary;
      for(const key of expand(extra.paths))identities[matches[0]].add(key);
    }
    for(const index of matches.slice(1).sort((a,b)=>b-a)){merged.splice(index,1);identities.splice(index,1);}
  }
  result.entries=merged;
  // Historical paths still identify projects, but only existing, correctly typed locations are actionable links.
  const linkAvailability=new Map<string,Promise<boolean>>();
  for(const entry of result.entries){
    const available=await Promise.all(entry.links.map(link=>{
      if(link.kind!=='folder'&&link.kind!=='note')return true;
      const key=link.kind+':'+keyPath(link.target);
      if(!linkAvailability.has(key))linkAvailability.set(key,stat(link.target).then(info=>link.kind==='folder'?info.isDirectory():info.isFile()).catch(()=>false));
      return linkAvailability.get(key)!;
    }));
    entry.links=entry.links.filter((_link,index)=>available[index]);
  }
  for(const chat of chats.values()){
    if(!chat.projectSourceKeys.length&&chat.evidence?.project?.kind!=='explicit'&&!chat.evidence?.unresolvedProject&&chat.evidence?.cwd&&chat.cwd&&!rootKeys.has(keyPath(chat.cwd))&&!isWorktree(chat.cwd)){
      const cwd=keyPath(chat.cwd),matches=merged.filter((entry,index)=>entry.kind==='project'&&identities[index].has(cwd));
      if(matches.length===1){chat.projectSourceKeys=[...matches[0].sourceKeys];chat.evidence={...chat.evidence,project:{kind:'directory',observedAt:chat.evidence.cwd}};}
    }
  }
  result.chats=[...chats.values()].sort((a,b)=>(b.updatedAt??'').localeCompare(a.updatedAt??'')||a.key.localeCompare(b.key));
  return result;
}
