import {spawn,type ChildProcessWithoutNullStreams,type SpawnOptionsWithoutStdio} from 'node:child_process';
import path from 'node:path';
import {isLocalAshRuntime} from './runtime-mode';

export interface NativeCatalogThread {id:string;name:string|null;preview:string;cwd:string|null;updatedAt:number;isPinned?:boolean;ephemeral:boolean}
export interface NativeCatalogResult {threads:NativeCatalogThread[];complete:boolean}
export interface NativeCatalogOptions {
  env?:()=>NodeJS.ProcessEnv;
  spawn?:(binary:string,args:string[],options:SpawnOptionsWithoutStdio)=>ChildProcessWithoutNullStreams;
  timeoutMs?:number;
}
const safeFailure=()=>new Error('The local chat catalog could not be read. The previous saved catalog is retained.');
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function catalogLocalEnvironment(env:NodeJS.ProcessEnv) {
  if(env.ASH_CATALOG_ENABLED!=='1'||!isLocalAshRuntime(env))return false;
  // Saved catalog authority can live on the Mac, but its Windows filesystem
  // and native metadata discovery cannot. A future collector must be explicitly
  // routed to the PC instead of scanning the central server's local directories.
  if(env.ASH_DATA_HOST==='mac'||(env.ASH_CATALOG_DISCOVERY_ENABLED!==undefined&&env.ASH_CATALOG_DISCOVERY_ENABLED!=='1'))return false;
  try{const u=new URL(env.APP_URL??'');return ['http:','https:'].includes(u.protocol)&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)
    && !u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash;}catch{return false;}
}
/** Metadata-only native RPC. It never loads/resumes a thread, starts inference or repairs log metadata. */
export async function readNativeCatalog(options:NativeCatalogOptions={}):Promise<NativeCatalogResult> {
  const env=(options.env??(()=>process.env))();
  if(!catalogLocalEnvironment(env))throw safeFailure();
  const binary=env.ASH_CODEX_BINARY??'';
  if(!path.isAbsolute(binary)||(process.platform==='win32'&&path.extname(binary).toLowerCase()!=='.exe'))throw safeFailure();
  const childEnv:NodeJS.ProcessEnv={NODE_ENV:'development'};
  for(const key of ['SystemRoot','WINDIR','ComSpec','PATHEXT','TEMP','TMP','TMPDIR','USERPROFILE','HOME','HOMEDRIVE','HOMEPATH','APPDATA','LOCALAPPDATA','PROGRAMDATA','PATH','Path','CODEX_HOME','LANG','LC_ALL','USER','LOGNAME','SHELL'])if(env[key])childEnv[key]=env[key];
  const args=['app-server','--stdio','-c','approval_policy="never"','-c','sandbox_mode="read-only"','-c','project_doc_max_bytes=0','-c','mcp_servers={}','-c','notify=[]','-c','analytics.enabled=false','-c','feedback.enabled=false'];
  for(const feature of ['apps','plugins','hooks','plugin_hooks','shell_tool','unified_exec','multi_agent','multi_agent_v2','browser_use','computer_use','remote_plugin','memories','workspace_dependencies','shell_snapshot'])args.push('--disable',feature);
  args.push('--enable','skip_host_skill_discovery');
  let child:ChildProcessWithoutNullStreams;
  try{child=(options.spawn??((exe,parameters,settings)=>spawn(exe,parameters,{...settings,stdio:['pipe','pipe','pipe']})))(binary,args,{env:childEnv,cwd:process.cwd(),windowsHide:true});}catch{throw safeFailure();}
  let nextId=1,buffer='',total=0,closing=false,failure:Error|undefined;
  const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>();
  const fail=()=>{failure=safeFailure();for(const item of pending.values())item.reject(failure);pending.clear();};
  const send=(value:unknown)=>{if(child.stdin.writable&&!child.stdin.destroyed)child.stdin.write(JSON.stringify(value)+'\n');else fail();};
  child.stderr.on('data',()=>{}); // Never log account/configuration diagnostics.
  child.stdin.on('error',fail);child.on('error',fail);child.on('exit',()=>{if(!closing)fail();});
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',(chunk:string)=>{
    total+=Buffer.byteLength(chunk);buffer+=chunk;
    if(total>16*1024*1024||buffer.length>2*1024*1024){fail();return;}
    let index:number;
    while((index=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,index);buffer=buffer.slice(index+1);if(!line.trim())continue;
      let message:Record<string,unknown>;try{message=object(JSON.parse(line));}catch{fail();return;}
      if(message.id!==undefined&&typeof message.method==='string'){
        send({id:message.id,error:{code:-32601,message:'This connection only reads chat metadata.'}});fail();return;
      }
      if(typeof message.id==='number'){
        const request=pending.get(message.id);if(!request)continue;pending.delete(message.id);
        if(message.error)request.reject(safeFailure());else request.resolve(message.result);
      }
    }
  });
  const rpc=(method:string,params:Record<string,unknown>)=>new Promise<unknown>((resolve,reject)=>{
    if(failure){reject(failure);return;}const id=nextId++;pending.set(id,{resolve,reject});send({id,method,params});
  });
  const timeout=setTimeout(fail,options.timeoutMs??25_000);
  try {
    await rpc('initialize',{clientInfo:{name:'ash_project_catalog',title:'ASH project catalog',version:'0.1.0'},capabilities:{experimentalApi:true}});
    send({method:'initialized',params:{}});
    const threads=new Map<string,NativeCatalogThread>(),cursors=new Set<string>();let cursor:string|null=null;
    for(let page=0;page<50;page++){
      const result=object(await rpc('thread/list',{cursor,limit:100,sortKey:'updated_at',sortDirection:'desc',archived:false,useStateDbOnly:true,sourceKinds:['cli','vscode']}));
      if(!Array.isArray(result.data)||result.data.length>100||!(result.nextCursor===null||typeof result.nextCursor==='string'))throw safeFailure();
      for(const value of result.data){
        const row=object(value);
        if(typeof row.id!=='string'||!uuid.test(row.id)||typeof row.updatedAt!=='number'||!Number.isFinite(row.updatedAt))throw safeFailure();
        if(row.name!=null&&typeof row.name!=='string'||row.cwd!=null&&typeof row.cwd!=='string')throw safeFailure();
        const name=typeof row.name==='string'?(row.name.length>300||/[\r\n]/.test(row.name)?'Saved chat (long source title)':row.name):null;
        const cwd=typeof row.cwd==='string'&&row.cwd.length<=2048&&!row.cwd.includes('\0')&&(path.isAbsolute(row.cwd)||path.win32.isAbsolute(row.cwd))?row.cwd:null;
        threads.set(row.id,{id:row.id,name,
          preview:typeof row.preview==='string'?row.preview.slice(0,600):'',cwd,
          updatedAt:row.updatedAt,...(typeof row.isPinned==='boolean'?{isPinned:row.isPinned}:{}),ephemeral:row.ephemeral===true});
      }
      cursor=result.nextCursor as string|null;
      if(cursor===null)return {threads:[...threads.values()],complete:true};
      if(!cursor||cursor.length>4096||cursors.has(cursor))throw safeFailure();cursors.add(cursor);
    }
    return {threads:[...threads.values()],complete:false};
  }finally{
    clearTimeout(timeout);closing=true;fail();child.stdin.end();
    if(child.exitCode===null&&child.signalCode===null){
      await new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);resolve();};const timer=setTimeout(()=>{child.off('exit',done);child.kill();resolve();},500);child.once('exit',done);});
    }
  }
}
