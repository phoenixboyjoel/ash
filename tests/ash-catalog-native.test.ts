import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type {ChildProcessWithoutNullStreams,SpawnOptionsWithoutStdio} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readNativeCatalog} from '../src/lib/ash-catalog-native';

function fixture(mode:'normal'|'cycle'|'tool'|'hold'|'oversized'|'unsafe-metadata'|'known-pin'='normal') {
  const calls:Array<{method:string;params:Record<string,unknown>}> = [];let launched:SpawnOptionsWithoutStdio|undefined,closed=false;
  const env:NodeJS.ProcessEnv={NODE_ENV:'development',APP_URL:'http://127.0.0.1:3048',ASH_CATALOG_ENABLED:'1',ASH_CODEX_BINARY:process.execPath,
    PATH:process.env.PATH,OPENAI_API_KEY:'not-forwarded',DATABASE_AUTH_TOKEN:'not-forwarded',CODEX_API_KEY:'not-forwarded',OPENAI_BASE_URL:'https://not-forwarded.test'};
  const child=new EventEmitter() as ChildProcessWithoutNullStreams;
  Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,signalCode:null});
  const exit=()=>{closed=true;Object.defineProperty(child,'exitCode',{value:0,writable:true});child.emit('exit',0,null);};
  child.stdin.on('finish',exit);child.kill=()=>{exit();return true;};
  const first=randomUUID(),second=randomUUID();
  child.stdin.on('data',buffer=>{
    const value=JSON.parse(buffer.toString());if(!value.method)return;calls.push(value);
    if(value.method==='initialized'||mode==='hold')return;
    if(mode==='oversized'){child.stdout.emit('data','x'.repeat(2*1024*1024+1));return;}
    if(mode==='tool'){child.stdout.emit('data',JSON.stringify({id:999,method:'item/tool/call',params:{}})+'\n');return;}
    const result=value.method==='initialize'?{}:value.params.cursor?{data:[{id:second,name:'Second',cwd:'C:/Projects/Two',updatedAt:1792710000,...(mode==='known-pin'?{isPinned:false}:{})}],nextCursor:mode==='cycle'?'again':null}:
      {data:[{id:first,name:mode==='unsafe-metadata'?'private prompt '.repeat(100):'First',cwd:mode==='unsafe-metadata'?'relative/path':'C:/Projects/One',updatedAt:1792710000,...(mode==='known-pin'?{isPinned:true}:{})}],nextCursor:'again'};
    child.stdout.emit('data',JSON.stringify({id:value.id,result})+'\n');
  });
  return {calls,env,read:()=>readNativeCatalog({env:()=>env,spawn:(_binary,_args,options)=>{launched=options;return child;},timeoutMs:50}),getLaunch:()=>launched,wasClosed:()=>closed};
}
test('native catalog exhausts supported pagination using metadata-only calls and a sanitized environment',async()=>{
  const f=fixture(),result=await f.read();assert.equal(result.complete,true);assert.equal(result.threads.length,2);
  assert.deepEqual(f.calls.map(row=>row.method),['initialize','initialized','thread/list','thread/list']);
  for(const row of f.calls.filter(row=>row.method==='thread/list')){assert.equal(row.params.useStateDbOnly,true);assert.equal(row.params.archived,false);assert.deepEqual(row.params.sourceKinds,['cli','vscode']);}
  assert.equal(f.getLaunch()?.windowsHide,true);for(const key of ['OPENAI_API_KEY','CODEX_API_KEY','OPENAI_BASE_URL','DATABASE_AUTH_TOKEN'])assert.equal(f.getLaunch()?.env?.[key],undefined);
  assert.equal(f.wasClosed(),true);
});
test('native pin omission stays unknown while explicitly known true and false values are preserved',async()=>{
  const absent=await fixture().read();assert.ok(absent.threads.every(thread=>!Object.hasOwn(thread,'isPinned')));
  const known=await fixture('known-pin').read();assert.equal(known.threads[0].isPinned,true);assert.equal(known.threads[1].isPinned,false);
});
test('native catalog refuses repeated cursors instead of claiming complete coverage',async()=>{const f=fixture('cycle');await assert.rejects(f.read(),/could not be read/);assert.equal(f.wasClosed(),true);});
test('native metadata does not truncate a raw prompt into a title or resolve relative cwd as project identity',async()=>{
  const result=await fixture('unsafe-metadata').read();assert.equal(result.threads[0].name,'Saved chat (long source title)');
  assert.equal(result.threads[0].cwd,null);assert.doesNotMatch(JSON.stringify(result),/private prompt/);
});
test('native catalog refuses unexpected tool requests and closes without granting access',async()=>{const f=fixture('tool');await assert.rejects(f.read(),/could not be read/);assert.equal(f.wasClosed(),true);assert.equal(f.calls.some(row=>row.method==='turn/start'),false);});
test('native catalog bounds stalled and oversized responses',async()=>{
  for(const mode of ['hold','oversized'] as const){const f=fixture(mode);await assert.rejects(f.read(),/could not be read/);assert.equal(f.wasClosed(),true);}
});
test('native catalog refuses a remote or disabled app before launching',async()=>{
  for(const patch of [{APP_URL:'https://example.test'},{ASH_CATALOG_ENABLED:'0'},{VERCEL:'1'}]){
    const f=fixture();Object.assign(f.env,patch);await assert.rejects(f.read(),/could not be read/);assert.equal(f.getLaunch(),undefined);
  }
});
