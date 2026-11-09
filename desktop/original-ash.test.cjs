'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { createOriginalAshController } = require('./original-ash.cjs');
const { DOT_URL, PARTITION } = require('./original-ash-policy.cjs');
function harness() {
  const sessions = new Map(), views = [], external = [], statuses = [], diagnostics = [];
  let failLoad = false, failViewNumber = 0;
  class Contents extends EventEmitter {
    constructor() { super(); this.destroyed=false; this.url=''; this.loads=[]; this.files=[]; this.focusCount=0; this.goBackCount=0; this.goForwardCount=0; this.reloadCount=0;this.cacheBypassCount=0;
      this.navigationHistory={ canGoBack:()=>true,canGoForward:()=>true,goBack:()=>this.goBackCount++,goForward:()=>this.goForwardCount++ }; }
    isDestroyed(){return this.destroyed;} close(){this.destroyed=true;} getURL(){return this.url;} focus(){this.focusCount++;}
    setWindowOpenHandler(fn){this.openHandler=fn;}
    loadURL(url){this.url=url;this.loads.push(url);return failLoad ? Promise.reject(new Error('private token-like detail')) : Promise.resolve();}
    loadFile(file){this.url=pathToFileURL(file).href;this.files.push(file);return Promise.resolve();}
    reload(){this.reloadCount++;}
    reloadIgnoringCache(){this.reloadCount++;this.cacheBypassCount++;}
  }
  class Host extends EventEmitter {
    constructor(){super();this.webContents=new Contents();this.webContents.url='http://127.0.0.1:3056/';this.children=[];this.destroyed=false;this.title='ASH';this.size=[1180,850];
      this.contentView={addChildView:view=>{this.children=this.children.filter(v=>v!==view);this.children.push(view);},removeChildView:view=>{this.children=this.children.filter(v=>v!==view);}};}
    isDestroyed(){return this.destroyed;} destroy(){this.destroyed=true;this.webContents.close();this.emit('closed');}
    getContentSize(){return this.size;}
    // Controller must never call window management, title/menu, or navigation methods.
    show(){throw new Error('Host show forbidden');} focus(){throw new Error('Host focus forbidden');}
    setTitle(){throw new Error('Host title forbidden');} setMenu(){throw new Error('Host menu forbidden');}
    loadURL(){throw new Error('Host navigation forbidden');} loadFile(){throw new Error('Host navigation forbidden');}
  }
  class View {
    constructor(options){if(failViewNumber && views.length+1===failViewNumber)throw new Error('view failed');this.options=options;this.contents=new Contents();Object.defineProperty(this,'webContents',{get:()=>{if(this.wrapperDestroyed)throw new Error('Native wrapper destroyed');return this.contents;}});views.push(this);}
    setBounds(bounds){this.bounds=bounds;} setVisible(value){if(this.wrapperDestroyed)throw new Error('Native wrapper destroyed');this.visible=value;} setBackgroundColor(value){this.background=value;}
  }
  function fromPartition(name){if(!sessions.has(name)){const s=new EventEmitter();s.partition=name;s.hooks={};
    s.setPermissionRequestHandler=fn=>s.permissionRequest=fn;s.setPermissionCheckHandler=fn=>s.permissionCheck=fn;s.setDevicePermissionHandler=fn=>s.devicePermission=fn;
    s.webRequest={onBeforeRequest:(_filter,fn)=>s.hooks.request=fn,onBeforeSendHeaders:(_filter,fn)=>s.hooks.headers=fn,onErrorOccurred:(filter,fn)=>s.hooks.error=filter===null?null:fn,onResponseStarted:(filter,fn)=>s.hooks.response=filter===null?null:fn};
    s.resolveHost=async()=>({endpoints:[{address:'1.1.1.1'}]});sessions.set(name,s);}return sessions.get(name);}
  const host = new Host();
  const controller=createOriginalAshController({hostWindow:host,WebContentsView:View,session:{fromPartition},shell:{openExternal:async url=>external.push(url)},onStatus:s=>statuses.push(s),onDiagnostic:d=>diagnostics.push(d)});
  return {controller,host,sessions,views,external,statuses,diagnostics,setFailLoad:()=>{failLoad=true;},setFailView:n=>{failViewNumber=n;}};
}
function event(details={}){return {prevented:false,...details,preventDefault(){this.prevented=true;}};}
function request(s,url,resourceType='xhr'){return new Promise(resolve=>s.hooks.request({url,resourceType},resolve));}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('two isolated views overlay the existing host without navigating or changing it',()=>{
  const h=harness();const result=h.controller.show();
  assert.equal(result.open,true);assert.equal(result.visible,true);assert.equal(result.initialized,true);assert.equal(h.views.length,2);
  assert.equal(h.views[0].options.webPreferences.session.partition,'ash-original-toolbar');
  assert.equal(h.views[1].options.webPreferences.session.partition,PARTITION);
  for(const view of h.views){
    assert.equal(view.options.webPreferences.nodeIntegration,false);assert.equal(view.options.webPreferences.contextIsolation,true);assert.equal(view.options.webPreferences.sandbox,true);
    assert.equal(view.options.webPreferences.webSecurity,true);assert.equal(view.options.webPreferences.webviewTag,false);assert.equal(view.options.webPreferences.preload,undefined);
    assert.equal(view.visible,true);assert.match(view.background,/^#[0-9a-f]{6}$/);
  }
  assert.deepEqual(h.host.children,[h.views[1],h.views[0]]);assert.deepEqual(h.views[1].webContents.loads,[DOT_URL]);
  assert.deepEqual(h.host.webContents.loads,[]);assert.equal(h.host.webContents.url,'http://127.0.0.1:3056/');assert.equal(h.host.title,'ASH');
  h.views[1].webContents.emit('did-finish-load');assert.equal(h.controller.getStatus().phase,'ready_unverified');
  assert.equal(h.controller.getStatus().originalAshVerified,false);assert.equal(h.controller.getStatus().signInVerified,false);
  h.controller.destroy();assert.equal(h.host.isDestroyed(),false);assert.equal(h.host.webContents.isDestroyed(),false);
});
test('hide/show preserves the page and draft, focuses the right contents, and does not duplicate listeners',()=>{
  const h=harness();h.controller.show();const toolbar=h.views[0],remote=h.views[1];remote.webContents.draft='unfinished message';
  const remoteFocus=remote.webContents.focusCount;
  for(let i=0;i<5;i++){
    h.controller.hide();assert.deepEqual(h.host.children,[]);assert.equal(remote.visible,false);assert.equal(toolbar.visible,false);
    assert.equal(remote.webContents.isDestroyed(),false);assert.equal(h.controller.getStatus().visible,false);assert.equal(h.controller.getStatus().initialized,true);
    h.controller.show();assert.deepEqual(h.host.children,[remote,toolbar]);assert.equal(remote.webContents.draft,'unfinished message');
  }
  assert.equal(h.host.webContents.focusCount,5);assert.equal(remote.webContents.focusCount,remoteFocus+5);
  assert.equal(h.views.length,2);assert.deepEqual(remote.webContents.loads,[DOT_URL]);assert.equal(toolbar.webContents.files.length,1);
  assert.equal(h.host.listenerCount('resize'),1);assert.equal(h.host.listenerCount('closed'),1);
  assert.equal(h.sessions.get(PARTITION).listenerCount('will-download'),1);
  h.controller.destroy();assert.equal(h.host.listenerCount('resize'),0);assert.equal(h.host.listenerCount('closed'),0);
  assert.equal(h.sessions.get(PARTITION).listenerCount('will-download'),0);assert.equal(remote.webContents.isDestroyed(),true);assert.equal(toolbar.webContents.isDestroyed(),true);
});
test('responsive layouts fit 420px and minimized dimensions without negative bounds',()=>{
  const h=harness();h.controller.show();const [toolbar,remote]=h.views;
  assert.deepEqual(toolbar.bounds,{x:0,y:0,width:1180,height:142});assert.deepEqual(remote.bounds,{x:0,y:142,width:1180,height:708});
  h.host.size=[420,600];h.host.emit('resize');assert.deepEqual(toolbar.bounds,{x:0,y:0,width:420,height:228});assert.deepEqual(remote.bounds,{x:0,y:228,width:420,height:372});
  h.controller.hide();h.host.size=[0,0];h.host.emit('resize');assert.deepEqual(remote.bounds,{x:0,y:0,width:0,height:0});
  h.host.size=[420,100];h.controller.show();assert.deepEqual(remote.bounds,{x:0,y:100,width:420,height:0});h.controller.destroy();
});
test('network interception blocks private/literal/arbitrary hosts, main-frame data, mixed DNS and WSS',async()=>{
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION);
  for(const url of ['https://127.0.0.1:3056/','https://[::ffff:7f00:1]/','https://router.local/','https://attacker.example/','wss://localhost./socket']) assert.deepEqual(await request(s,url),{cancel:true});
  assert.deepEqual(await request(s,'data:text/html,test','mainFrame'),{cancel:true});
  assert.deepEqual(await request(s,'https://cdn.oaistatic.com/app.js'),{cancel:false});
  assert.deepEqual(await request(s,'wss://ws.chatgpt.com/socket','webSocket'),{cancel:false});
  assert.deepEqual(await request(s,'https://cdn.oaistatic.com/page','mainFrame'),{cancel:true});
  s.resolveHost=async()=>({endpoints:[{address:'1.1.1.1'},{address:'192.168.1.1'}]});
  assert.deepEqual(await request(s,DOT_URL,'mainFrame'),{cancel:true});
  s.resolveHost=async()=>({endpoints:[{address:'::ffff:10.0.0.1'}]});assert.deepEqual(await request(s,'wss://ws.chatgpt.com/','webSocket'),{cancel:true});
  s.resolveHost=async()=>({endpoints:[]});assert.deepEqual(await request(s,DOT_URL,'mainFrame'),{cancel:true});
  s.resolveHost=async()=>{throw new Error('resolution failed');};assert.deepEqual(await request(s,DOT_URL,'mainFrame'),{cancel:true});h.controller.destroy();
});
test('pending requests may finish while hidden but never cross a destroy/recreate boundary',async()=>{
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION);let release;
  s.resolveHost=()=>new Promise(resolve=>{release=resolve;});let pending=request(s,DOT_URL,'mainFrame');await flush();
  h.controller.hide();release({endpoints:[{address:'1.1.1.1'}]});assert.deepEqual(await pending,{cancel:false});
  pending=request(s,DOT_URL,'mainFrame');await flush();const oldViews=[...h.views];
  h.controller.destroy();h.controller.show();release({endpoints:[{address:'1.1.1.1'}]});assert.deepEqual(await pending,{cancel:true});
  assert.equal(h.views.length,4);assert.equal(oldViews.every(v=>v.webContents.isDestroyed()),true);assert.equal(h.host.listenerCount('resize'),1);
  h.controller.destroy();
});
test('host closed while hidden disposes both views; close-to-tray is not treated as destruction',()=>{
  const h=harness();h.controller.show();h.controller.hide();h.host.emit('close',event());
  assert.equal(h.controller.getStatus().initialized,true);assert.equal(h.views.some(v=>v.webContents.isDestroyed()),false);
  h.host.destroy();assert.equal(h.views.every(v=>v.webContents.isDestroyed()),true);assert.equal(h.controller.getStatus().phase,'closed');
  assert.equal(h.host.listenerCount('resize'),0);assert.equal(h.host.listenerCount('closed'),0);
  assert.equal(h.controller.show().phase,'open_failed');assert.equal(h.views.length,2);
});
test('deny permissions/downloads and strip owner-only headers, preserving ordinary site credentials',()=>{
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION);let allowed=true;
  s.permissionRequest(null,'media',value=>allowed=value);assert.equal(allowed,false);assert.equal(s.permissionCheck(null,'local-network-access'),false);assert.equal(s.devicePermission({}),false);
  const download=event();s.emit('will-download',download);assert.equal(download.prevented,true);
  s.hooks.headers({requestHeaders:{'X-Ash-Desktop-Access':'secret','X-Ash-Desktop-Token':'secret',Cookie:'opaque'}}, result=>assert.deepEqual(result,{requestHeaders:{Cookie:'opaque'}}));h.controller.destroy();
});
test('remote navigation/popups cannot launch a browser, local controls, or another native window',()=>{
  const h=harness();h.controller.show();const wc=h.views[1].webContents;
  for(const name of ['will-navigate','will-frame-navigate','will-redirect']){
    for(const url of ['https://example.com/','ash-original-control://close','file:///C:/secret','data:text/html,test']){
      const e=event({url,isMainFrame:true});wc.emit(name,e);assert.equal(e.prevented,true);
    }
  }
  const good=event({url:'https://auth.openai.com/authorize?opaque=secret',isMainFrame:true});wc.emit('will-redirect',good);assert.equal(good.prevented,false);
  assert.deepEqual(wc.openHandler({url:'https://example.com/'}),{action:'deny'});assert.deepEqual(h.external,[]);
  assert.deepEqual(wc.openHandler({url:'https://auth.openai.com/login',postBody:{data:'secret'}}),{action:'deny'});assert.deepEqual(wc.loads,[DOT_URL]);
  assert.deepEqual(wc.openHandler({url:'https://auth.openai.com/login'}),{action:'deny'});assert.deepEqual(wc.loads,[DOT_URL,'https://auth.openai.com/login']);
  assert.equal(h.views.length,2);const webview=event();wc.emit('will-attach-webview',webview);assert.equal(webview.prevented,true);
  assert.equal(JSON.stringify(h.statuses).includes('secret'),false);h.controller.destroy();
});
test('toolbar Back to workspace hides without destroying; hidden toolbar cannot dispatch commands',async()=>{
  const h=harness();h.controller.show();const toolbar=h.views[0].webContents,remote=h.views[1].webContents;
  toolbar.emit('will-frame-navigate',event(),'ash-original-control://close');
  assert.equal(h.controller.getStatus().visible,false);assert.equal(remote.isDestroyed(),false);assert.equal(h.host.webContents.focusCount,1);
  toolbar.emit('will-frame-navigate',event(),'ash-original-control://browser');await flush();assert.deepEqual(h.external,[]);
  h.controller.show();assert.deepEqual(remote.loads,[DOT_URL]);h.controller.destroy();
});
test('only local fixed toolbar controls act; browser fallback never carries an auth URL',async()=>{
  const h=harness();h.controller.show();const toolbar=h.views[0].webContents,remote=h.views[1].webContents;
  remote.url='https://auth.openai.com/callback?secret=private';
  toolbar.emit('will-frame-navigate',event(),'ash-original-control://browser');await flush();assert.deepEqual(h.external,[DOT_URL]);
  toolbar.emit('will-frame-navigate',event(),'ash-original-control://back');assert.equal(remote.goBackCount,1);
  toolbar.emit('will-frame-navigate',event(),'ash-original-control://forward');assert.equal(remote.goForwardCount,1);
  toolbar.emit('will-frame-navigate',event(),'ash-original-control://reload');assert.equal(remote.reloadCount,1);
  h.controller.reload();assert.equal(remote.reloadCount,2);
  toolbar.emit('will-frame-navigate',event(),'ash-original-control://browser?url=https://example.com/');assert.equal(h.external.length,1);
  toolbar.url='https://chatgpt.com/';toolbar.emit('will-frame-navigate',event(),'ash-original-control://close');assert.equal(h.controller.getStatus().visible,true);
  const ts=h.sessions.get('ash-original-toolbar');assert.deepEqual(await request(ts,'https://chatgpt.com/'),{cancel:true});h.controller.destroy();
});
test('load failures are caught and sanitized without host title/navigation changes',async()=>{
  const h=harness();h.setFailLoad();h.controller.show();await flush();assert.equal(h.controller.getStatus().phase,'load_failed');
  assert.equal(h.host.title,'ASH');assert.equal(JSON.stringify(h.statuses).includes('private'),false);assert.deepEqual(h.host.webContents.loads,[]);h.controller.destroy();
});
test('HTTP errors remain failures after load finishes, and one toolbar navigation only dispatches once',async()=>{
  const h=harness();h.controller.show();const wc=h.views[1].webContents;
  wc.emit('did-navigate',event(),DOT_URL,403,'Forbidden');wc.emit('did-finish-load');assert.equal(h.controller.getStatus().phase,'http_error');
  const toolbar=h.views[0].webContents;toolbar.emit('will-frame-navigate',event({url:'ash-original-control://browser',isMainFrame:true}));
  toolbar.emit('will-navigate',event(),'ash-original-control://browser');await flush();assert.deepEqual(h.external,[DOT_URL]);h.controller.destroy();
});
test('partial view creation failure releases created contents and does not affect host',()=>{
  const h=harness();h.setFailView(2);assert.equal(h.controller.show().phase,'open_failed');
  assert.equal(h.views.length,1);assert.equal(h.views[0].webContents.isDestroyed(),true);assert.equal(h.host.isDestroyed(),false);assert.deepEqual(h.host.children,[]);
  assert.equal(h.host.listenerCount('resize'),0);assert.equal(h.sessions.get(PARTITION).listenerCount('will-download'),0);
});
test('host shutdown closes cached contents even after native view wrappers are destroyed',()=>{
  const h=harness();h.controller.show();const contents=h.views.map(v=>v.webContents);
  for(const view of h.views)view.wrapperDestroyed=true;
  assert.doesNotThrow(()=>h.host.destroy());assert.equal(contents.every(wc=>wc.isDestroyed()),true);
  assert.equal(h.controller.getStatus().initialized,false);assert.equal(h.host.listenerCount('resize'),0);
});
test('missing host returns a bounded failure status, never a rejected promise',()=>{
  const controller=createOriginalAshController({});const result=controller.show();assert.equal(result.phase,'open_failed');assert.equal(result.open,false);assert.equal(result.then,undefined);controller.destroy();
});

test('same-document navigation does not reset ready status, including legacy event shape',()=>{
  const h=harness();h.controller.show();const remote=h.views[1].webContents;remote.emit('did-finish-load');
  remote.emit('did-start-navigation',event({isMainFrame:true,isSameDocument:true}));assert.equal(h.controller.getStatus().phase,'ready_unverified');
  remote.emit('did-start-navigation',event(),DOT_URL,true,true);assert.equal(h.controller.getStatus().phase,'ready_unverified');
  remote.emit('did-start-navigation',event({isMainFrame:true,isSameDocument:false}));assert.equal(h.controller.getStatus().phase,'loading');h.controller.destroy();
});
test('recovery bypasses cache without clearing cookies/storage or replacing the partition',()=>{
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION),remote=h.views[1].webContents;
  s.cookies={sentinel:'unchanged-test-value'};s.storage={sentinel:'unchanged-test-value'};
  h.controller.reload();assert.equal(remote.cacheBypassCount,1);assert.equal(h.views.length,2);assert.equal(h.sessions.get(PARTITION),s);
  assert.deepEqual(s.cookies,{sentinel:'unchanged-test-value'});assert.deepEqual(s.storage,{sentinel:'unchanged-test-value'});
  h.controller.home();assert.deepEqual(remote.loads,[DOT_URL,DOT_URL]);assert.equal(h.sessions.get(PARTITION),s);h.controller.destroy();
});
test('provider navigation/popup diagnostics have fixed categories and no URL/auth/private content',()=>{
  const h=harness();h.controller.show();const remote=h.views[1].webContents;
  const cases=[['https://accounts.google.com/o/oauth2/auth?code=PRIVATE_AUTH_CODE&state=SECRET','google_sign_in'],['https://appleid.apple.com/auth/authorize?private=SECRET','apple_sign_in'],['https://login.microsoftonline.com/PRIVATE_TENANT/oauth?token=SECRET','microsoft_sign_in']];
  for(const [url,destination] of cases){
    const e=event({url,isMainFrame:true});remote.emit('will-frame-navigate',e);assert.equal(e.prevented,true);
    assert.deepEqual(h.diagnostics.at(-1),{kind:'policy_blocked',resourceType:'mainFrame',destination});
  }
  assert.equal(JSON.stringify(h.diagnostics).includes('SECRET'),false);assert.equal(JSON.stringify(h.diagnostics).includes('PRIVATE'),false);assert.equal(JSON.stringify(h.diagnostics).includes('https:'),false);
  const before=h.diagnostics.length;remote.openHandler({url:cases[0][0]});assert.equal(h.diagnostics.length,before);
  h.controller.home();remote.openHandler({url:cases[0][0]});assert.equal(h.diagnostics.length,before+1);assert.equal(h.diagnostics.at(-1).destination,'google_sign_in');
  assert.deepEqual(h.external,[]);assert.equal(h.views.length,2);h.controller.destroy();
});
test('DNS diagnostics distinguish rejection reasons without recording endpoints or messages',async()=>{
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION);
  s.resolveHost=async()=>{throw new Error('PRIVATE_DNS_SECRET');};await request(s,'https://chatgpt.com/path?token=SECRET');assert.equal(h.diagnostics.at(-1).kind,'dns_failed');
  s.resolveHost=async()=>({endpoints:[]});await request(s,DOT_URL);assert.equal(h.diagnostics.at(-1).kind,'dns_empty');
  s.resolveHost=async()=>({endpoints:[{address:'192.168.42.8'}]});await request(s,DOT_URL);assert.equal(h.diagnostics.at(-1).kind,'dns_nonpublic');
  await request(s,'https://unknown-secret.example/private?token=SECRET');assert.deepEqual(h.diagnostics.at(-1),{kind:'policy_blocked',resourceType:'xhr',destination:'other'});
  const output=JSON.stringify(h.diagnostics);for(const secret of ['SECRET','192.168.42.8','unknown-secret','path?'])assert.equal(output.includes(secret),false);h.controller.destroy();
});
test('failure observers coexist with policy, sanitize errors, and are removed on disposal',async()=>{
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION);const errorHandler=s.hooks.error,responseHandler=s.hooks.response;
  const before=s.hooks.request;
  errorHandler({url:'https://chatgpt.com/private?token=SECRET',resourceType:'webSocket',error:'net::ERR_CONNECTION_RESET'});
  assert.deepEqual(h.diagnostics.at(-1),{kind:'network_failed',resourceType:'webSocket',destination:'chatgpt',error:'connection'});
  errorHandler({url:'https://chatgpt.com/private',resourceType:'PRIVATE_TYPE',error:'SECRET https://private.example/'});
  assert.deepEqual(h.diagnostics.at(-1),{kind:'network_failed',resourceType:'other',destination:'chatgpt',error:'other'});
  responseHandler({url:'https://auth.openai.com/private?code=SECRET',resourceType:'xhr',statusCode:401});
  assert.deepEqual(h.diagnostics.at(-1),{kind:'http_error',resourceType:'xhr',destination:'openai_auth',status:401});
  const count=h.diagnostics.length;responseHandler({url:DOT_URL,statusCode:999});assert.equal(h.diagnostics.length,count);
  assert.equal(s.hooks.request,before);assert.deepEqual(await request(s,'https://127.0.0.1/'),{cancel:true});
  h.controller.destroy();assert.equal(s.hooks.error,null);assert.equal(s.hooks.response,null);
  const after=h.diagnostics.length;errorHandler({url:DOT_URL,error:'net::ERR_TIMED_OUT'});responseHandler({url:DOT_URL,statusCode:500});assert.equal(h.diagnostics.length,after);
  h.controller.show();errorHandler({url:DOT_URL,error:'net::ERR_CONNECTION_CLOSED'});assert.equal(h.diagnostics.length,after);assert.equal(h.sessions.get(PARTITION).listenerCount('will-download'),1);h.controller.destroy();
});
test('diagnostics are deduplicated/capped and explicit reload begins a new bounded cycle',()=>{
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION);
  const types=['mainFrame','subFrame','stylesheet','script','image','font','object','xhr','ping','cspReport','media','webSocket','other'];
  for(const type of types)for(const error of ['net::ERR_CONNECTION_RESET','net::ERR_TIMED_OUT','net::ERR_ABORTED','net::ERR_NAME_NOT_RESOLVED','net::ERR_SSL_PROTOCOL_ERROR'])s.hooks.error({url:DOT_URL,resourceType:type,error});
  assert.equal(h.diagnostics.length,45);
  for(let i=0;i<100;i++)s.hooks.error({url:DOT_URL,resourceType:'xhr',error:'net::ERR_CONNECTION_RESET'});
  assert.equal(h.diagnostics.length,45);
  for(const url of ['https://accounts.google.com/','https://appleid.apple.com/','https://login.live.com/'])h.views[1].webContents.openHandler({url});
  assert.equal(h.diagnostics.length,48);assert.equal(h.diagnostics.at(-1).destination,'microsoft_sign_in');
  h.controller.reload();s.hooks.error({url:DOT_URL,resourceType:'xhr',error:'net::ERR_CONNECTION_RESET'});assert.equal(h.diagnostics.length,49);h.controller.destroy();
});
test('late DNS rejection after disposal does not emit status or diagnostics into the next page',async()=>{
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION);let rejectDns;
  s.resolveHost=()=>new Promise((_resolve,reject)=>{rejectDns=reject;});const pending=request(s,DOT_URL);await flush();
  h.controller.destroy();h.controller.show();const diagnostics=h.diagnostics.length,statuses=h.statuses.length;
  rejectDns(new Error('PRIVATE'));assert.deepEqual(await pending,{cancel:true});assert.equal(h.diagnostics.length,diagnostics);assert.equal(h.statuses.length,statuses);h.controller.destroy();
});

test('DNS timeout is bounded and emits no late duplicate when resolution eventually returns',async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=harness();h.controller.show();const s=h.sessions.get(PARTITION);let release;
  s.resolveHost=()=>new Promise(resolve=>{release=resolve;});const pending=request(s,DOT_URL);await Promise.resolve();
  t.mock.timers.tick(6001);assert.deepEqual(await pending,{cancel:true});assert.equal(h.diagnostics.at(-1).kind,'dns_timeout');
  const count=h.diagnostics.length;release({endpoints:[{address:'1.1.1.1'}]});await Promise.resolve();await Promise.resolve();assert.equal(h.diagnostics.length,count);
  h.controller.destroy();t.mock.timers.reset();
});
