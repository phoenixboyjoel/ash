import assert from 'node:assert/strict';
import test from 'node:test';
import { homeConversationIsArchived } from '../src/lib/ash-home-archive-view';
import type { AshHomeConversation, AshHomeProject } from '../src/lib/ash-home-types';
import type { AshHomeFolderLayout } from '../src/lib/ash-home-folder-types';
const layout: AshHomeFolderLayout = { revision: 1, folders: [
  { id: 'archive', name: 'Archive', parentId: null, position: 0, disposition: 'archived' },
  { id: 'collection', name: 'Older work', parentId: 'archive', position: 0 },
], placements: [{projectId:'parked',parentId:'collection',position:0},{projectId:'active',parentId:null,position:1}], conversations:[] };
const chat=(projectIds:string[]):AshHomeConversation=>({key:'chat',title:'Shared discussion',summary:'',updatedAt:null,kind:'catalog',source:'codex',projectIds,starred:true,available:true,url:null,projectId:null});
test('archived-only conversations disappear from ordinary lists without changing stars or mixed active discussions',()=>{
 const archived=chat(['parked']);assert.equal(homeConversationIsArchived(layout,archived,[]),true);assert.equal(archived.starred,true);
 assert.equal(homeConversationIsArchived(layout,chat(['parked','active']),[]),false);
 assert.equal(homeConversationIsArchived(layout,chat([]),[]),false);
 assert.equal(homeConversationIsArchived(layout,chat(['unknown']),[]),false);
 const restored=structuredClone(layout);restored.placements[0].parentId=null;
 assert.equal(homeConversationIsArchived(restored,archived,[]),false);
});
test('explicit archived conversation placement wins, and canonical archived projects remain inactive',()=>{
 const placed=structuredClone(layout);placed.conversations.push({chatKey:'chat',parentId:'archive',position:1});
 assert.equal(homeConversationIsArchived(placed,chat(['active']),[]),true);
 const project={id:'external',status:'archived'} as AshHomeProject;
 assert.equal(homeConversationIsArchived(layout,chat(['external']),[project]),true);
 assert.equal(homeConversationIsArchived(layout,chat(['external','active']),[project]),false);
});
