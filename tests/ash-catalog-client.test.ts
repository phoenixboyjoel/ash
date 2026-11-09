import {strict as assert} from 'node:assert';
import test from 'node:test';
import type {CatalogChat, CatalogEntry, CatalogView} from '../src/lib/ash-catalog-types';
import {catalogChatHref, catalogEntryStatus, catalogLinkHref, catalogMatches, catalogNeedsReview,
  catalogProjectChats, readCatalogOperation, readCatalogView, readPendingCatalogOperation} from '../src/components/ash-catalog-client';

const origin = 'https://daybook.example.test';
const entryId = '11111111-1111-4111-8111-111111111111';
const projectId = '22222222-2222-4222-8222-222222222222';
const chatId = '33333333-3333-4333-8333-333333333333';
const requestId = '44444444-4444-4444-8444-444444444444';
const observedAt = '2026-10-22T19:00:00.000Z';
function project(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {id:entryId,revision:1,sourceKeys:['desktop:one'],title:'The same name',kind:'project',paths:[],links:[],
    summary:'Saved project context',sourceUpdatedAt:null,reportedStatus:null,aliases:[],available:true,
    daybookProjectId:projectId,connectedAt:observedAt,importedUpdatedAt:observedAt,reviewedAt:null,lastSeenAt:observedAt,
    sourceMissing:false,conflict:false,...overrides};
}
function chat(overrides: Partial<CatalogChat> = {}): CatalogChat {
  return {key:`codex:${chatId}`,source:'codex',id:chatId,hostId:'local',title:'The same name',summary:'Saved summary',
    updatedAt:observedAt,projectSourceKeys:['desktop:one'],cwd:null,url:`codex://threads/${chatId}`,pinned:false,available:true,...overrides};
}
function view(overrides: Partial<CatalogView> = {}): CatalogView {
  return {sourceOrigin:origin,enabled:true,automatic:true,nextRefreshAt:null,entries:[project()],chats:[chat()],
    sources:[{key:'desktop',state:'partial',observedAt,coverage:'Only available metadata.',count:1,error:null}],
    observedAt,refreshing:false,lastError:null,counts:{projects:1,connected:1,needsReview:1,collections:0,folders:0,chats:1},...overrides};
}

test('catalog reads bind their identity to the selected source and reject ambiguous duplicate records', () => {
  const valid = view();
  assert.equal(readCatalogView(valid,origin),valid);
  assert.throws(() => readCatalogView(valid,'https://another.example.test'));
  assert.throws(() => readCatalogView(view({entries:[project(),project()]}),origin));
  assert.throws(() => readCatalogView(view({chats:[chat(),chat()]}),origin));
  assert.throws(() => readCatalogView(view({entries:[project({revision:-1})]}),origin));
  assert.throws(() => readCatalogView(view({entries:[project({daybookProjectId:'unexpected'})]}),origin));
});

test('chat relationships use recorded identities rather than similar names or inferred folders', () => {
  const linked = chat();
  const unrelated = chat({key:'unrelated',projectSourceKeys:['desktop:other']});
  const unassigned = chat({key:'unassigned',projectSourceKeys:[],cwd:'Q:\\Projects\\The same name'});
  assert.deepEqual(catalogProjectChats(project(),[linked,unrelated,unassigned]),[linked]);
});

test('original chat links preserve the exact allowed host and conversation identity', () => {
  assert.equal(catalogChatHref(chat()),`codex://threads/${chatId}`);
  assert.equal(catalogChatHref(chat({source:'chatgpt',url:`https://chatgpt.com/c/${chatId}`})),`https://chatgpt.com/c/${chatId}`);
  for (const url of [`https://chatgpt.com/c/${entryId}`,`https://chatgpt.com.example.test/c/${chatId}`,
    `https://chatgpt.com/c/${chatId}?action=delete`,`https://chatgpt.com/c/${chatId}#anything`,
    `https://user@chatgpt.com/c/${chatId}`,`https://chatgpt.com/c/\n${chatId}`,`javascript:alert(1)`,`file:///Q:/Projects/test`]) {
    assert.equal(catalogChatHref(chat({source:'chatgpt',url})),null,url);
  }
  assert.equal(catalogChatHref(chat({url:`codex://threads/${entryId}`})),null);
});

test('source material cannot become script, file, or arbitrary native links', () => {
  assert.equal(catalogLinkHref({kind:'chat',label:'Original',target:`codex://threads/${chatId}`}),`codex://threads/${chatId}`);
  assert.equal(catalogLinkHref({kind:'chat',label:'Original',target:'codex://settings'}),null);
  assert.equal(catalogLinkHref({kind:'web',label:'Source',target:'https://example.test/project'}),'https://example.test/project');
  for (const target of ['javascript:alert(1)','file:///Q:/Projects/test','http://example.test','https://name:secret@example.test','https://exam\nple.test']) {
    assert.equal(catalogLinkHref({kind:'web',label:'Source',target}),null,target);
  }
  assert.equal(catalogLinkHref({kind:'folder',label:'Folder',target:'Q:\\Projects\\test'}),null);
  assert.equal(catalogLinkHref({kind:'note',label:'Note',target:'https://example.test/project'}),null);
});

test('canonical status can release a project from review without trusting historical source labels', () => {
  assert.equal(catalogNeedsReview(project({reportedStatus:'Active'})),true);
  assert.equal(catalogEntryStatus(project({reportedStatus:'Active'})),'Needs review');
  assert.equal(catalogEntryStatus(project({needsReview:false,projectStatus:'open'})),'Active');
  assert.equal(catalogEntryStatus(project({reviewedAt:observedAt,projectStatus:'someday'})),'Parked');
  assert.equal(catalogEntryStatus(project({daybookProjectId:null,kind:'worktree'})),'Working copy');
  assert.equal(catalogEntryStatus(project({conflict:true})),'Needs a link check');
});

test('search handles accents and multiple words without altering source content', () => {
  assert.equal(catalogMatches('cafe next',['Café story','The next step']),true);
  assert.equal(catalogMatches('cafe missing',['Café story','The next step']),false);
  assert.equal(catalogMatches('   ',['Anything']),true);
});

test('operation receipts must match the saved request and preserve uncertain results', () => {
  const receipt = {requestId,status:'uncertain',result:{connected:1,alreadyConnected:0,heldForReview:1,uncertain:1,failed:0,errors:[]}};
  assert.equal(readCatalogOperation(receipt,requestId),receipt);
  assert.throws(() => readCatalogOperation(receipt,entryId));
  assert.throws(() => readCatalogOperation({...receipt,status:'ok'},requestId));
  assert.throws(() => readCatalogOperation({...receipt,result:{...receipt.result,uncertain:-1}},requestId));
  assert.equal(readCatalogOperation({requestId,status:'completed'},requestId).status,'completed');
});

test('reload recovery keeps the exact wire body and rejects changed scope or unexpected action fields', () => {
  const body = JSON.stringify({sourceOrigin:origin,requestId,action:'connect',entryIds:[entryId]},null,2);
  const operation = {requestId,action:'connect',body};
  assert.deepEqual(readPendingCatalogOperation(JSON.stringify(operation),origin),operation);
  assert.equal(readPendingCatalogOperation(JSON.stringify(operation),'https://other.example.test'),null);
  assert.equal(readPendingCatalogOperation(JSON.stringify({...operation,requestId:entryId}),origin),null);
  assert.equal(readPendingCatalogOperation(JSON.stringify({...operation,body:JSON.stringify({...JSON.parse(body),path:'Q:\\other'})}),origin),null);
  assert.equal(readPendingCatalogOperation(JSON.stringify({...operation,body:JSON.stringify({...JSON.parse(body),entryIds:[entryId,entryId]})}),origin),null);
  assert.equal(readPendingCatalogOperation('x'.repeat(60_001),origin),null);
  const review = {requestId,action:'review',body:JSON.stringify({sourceOrigin:origin,requestId,action:'review',entryId,review:'active',expectedRevision:0})};
  assert.deepEqual(readPendingCatalogOperation(JSON.stringify(review),origin),review);
  assert.equal(readPendingCatalogOperation(JSON.stringify({...review,body:JSON.stringify({...JSON.parse(review.body),expectedRevision:-1})}),origin),null);
});
