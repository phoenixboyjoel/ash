import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildAshRevisitProjects, evaluateAshRevisitProjects } from '../src/lib/ash-revisit-engine';
import { emptyRevisitControl, revisitKey, type RevisitControl, type RevisitEngineInput } from '../src/lib/ash-revisit-types';
import { itemSchema } from '../src/lib/store';
import type { OrganizerItem } from '../src/lib/types';

const now = new Date('2026-10-22T12:00:00.000Z');
const old = '2026-09-01T12:00:00.000Z';
function item(extra: Partial<OrganizerItem> = {}): OrganizerItem {
  return { ...itemSchema.parse({ kind: 'project', title: 'Synthetic project' }), id: randomUUID(), createdAt: old, updatedAt: old, ...extra };
}
function input(items: OrganizerItem[], extra: Partial<RevisitEngineInput> = {}): RevisitEngineInput {
  return { items, activities: [], controls: [], now, timezone: 'America/Los_Angeles', ...extra };
}
function control(project: OrganizerItem, extra: Partial<RevisitControl> = {}): RevisitControl {
  return { ...emptyRevisitControl(revisitKey({kind:'project',id:project.id})), ...extra };
}

test('imports and name matches do not reset attention; direct app edits and completed discussion do', () => {
  const project = item(), other = item({title:'Other'});
  const email = item({kind:'note',source:'gmail',projectId:project.id,updatedAt:now.toISOString()});
  const named = item({kind:'note',title:project.title,updatedAt:now.toISOString()});
  const nested = item({kind:'project',projectId:project.id});
  const nestedNote = item({kind:'note',projectId:nested.id,updatedAt:now.toISOString()});
  let card = evaluateAshRevisitProjects(input([project,email,named,nested,nestedNote], {activities:[{projectId:other.id,kind:'discussion',at:now.toISOString()}]})).find(card=>card.projectId===project.id)!;
  assert.equal(card.attentionAt,old);assert.equal(card.quietDays,51);assert.equal(card.mode,'quiet');
  const recent = '2026-10-21T12:00:00.000Z';
  card = evaluateAshRevisitProjects(input([project,{...email,source:'app',updatedAt:recent}]))[0];
  assert.equal(card.attentionAt,recent);assert.equal(card.attentionKind,'saved_change');assert.equal(card.mode,'current');
  card = evaluateAshRevisitProjects(input([project], {activities:[{projectId:project.id,kind:'discussion',at:recent}]}))[0];
  assert.equal(card.attentionKind,'discussion');assert.match(card.reasons.join(' '),/discussion/);
});

test('eligibility honors explicit statuses and the owner local deferral day', () => {
  const sameDay = item({deferUntil:'2026-10-21'}), tomorrow=item({deferUntil:'2026-10-22'});
  const records=[sameDay,tomorrow,...(['waiting','someday','done','archived'] as const).map(status=>item({status})),item({kind:'task'})];
  const result=buildAshRevisitProjects(input(records,{now:new Date('2026-10-22T02:00:00Z')}));
  assert.deepEqual(result.suggestions.map(card=>card.projectId),[sameDay.id]);assert.equal(result.eligibleCount,1);
});

test('local Archive suppresses automatic suggestions while keeping canonical project and controls unchanged', () => {
  const archived = item({ dueDate: '2026-10-20', priority: 3 }), active = item();
  const saved = input([archived, active], { archivedProjectIds: [archived.id.toUpperCase()], controls: [control(archived)] });
  const before = structuredClone(saved.items), controls = structuredClone(saved.controls);
  assert.deepEqual(evaluateAshRevisitProjects(saved).map(card => card.projectId), [active.id]);
  assert.equal(buildAshRevisitProjects(saved).eligibleCount, 1);
  assert.deepEqual(saved.items, before); assert.deepEqual(saved.controls, controls);
  assert.equal(evaluateAshRevisitProjects({ ...saved, archivedProjectIds: [] }).length, 2);
});

test('only ready direct tasks supply due urgency and the fallback next step', () => {
  const project=item({nextAction:''});
  const future=item({kind:'task',projectId:project.id,title:'Deferred',dueDate:'2026-01-01',deferUntil:'2026-10-23'});
  const waiting=item({kind:'task',projectId:project.id,title:'Waiting',status:'waiting',dueDate:'2026-01-01'});
  const ready=item({kind:'task',projectId:project.id,title:'Check the draft',dueDate:'2026-10-24',nextAction:'Read the first paragraph'});
  const other=item({kind:'task',dueDate:'2026-01-01'});
  const card=buildAshRevisitProjects(input([project,future,waiting,ready,other])) .suggestions[0];
  assert.equal(card.dueDate,'2026-10-24');assert.equal(card.mode,'due');assert.equal(card.openTaskCount,1);
  assert.equal(card.nextStep,'Read the first paragraph');assert.equal(card.nextStepSource,'task');
  const explicit=buildAshRevisitProjects(input([{...project,nextAction:'Saved project action'},ready])).suggestions[0];
  assert.equal(explicit.nextStep,'Saved project action');assert.equal(explicit.nextStepSource,'project');
});

test('ranking explains due urgency before quiet status and priority, with deterministic ties', () => {
  const overdue=item({title:'overdue',dueDate:'2026-10-21',priority:1,updatedAt:now.toISOString()});
  const today=item({title:'today',dueDate:'2026-10-22',priority:3});
  const soon=item({title:'soon',dueDate:'2026-10-29'}), beyond=item({title:'beyond',dueDate:'2026-10-30',priority:1});
  const high=item({title:'high',priority:3}), low=item({title:'low',priority:1});
  const records=[low,high,beyond,soon,today,overdue];
  const selection=buildAshRevisitProjects(input(records));
  assert.deepEqual(selection.suggestions.slice(0,4).map(card=>card.title),['overdue','today','soon','high']);
  assert.match(selection.suggestions[0].reasons.join(' '),/check whether it still applies/);
  assert.match(selection.suggestions[3].reasons.join(' '),/high priority/);
  assert.deepEqual(buildAshRevisitProjects(input([...records].reverse())).suggestions,selection.suggestions);
});

test('a current fallback is truthful and limited to one only when no quiet or due picks exist', () => {
  const first=item({updatedAt:now.toISOString(),priority:3}), second=item({updatedAt:now.toISOString(),priority:1});
  const selection=buildAshRevisitProjects(input([second,first]));
  assert.equal(selection.suggestions.length,1);assert.equal(selection.suggestions[0].projectId,first.id);
  assert.equal(selection.suggestions[0].mode,'current');assert.match(selection.suggestions[0].reasons[0],/current place/);
  const quiet=item();assert.deepEqual(buildAshRevisitProjects(input([first,quiet])).suggestions.map(card=>card.projectId),[quiet.id]);
});

test('cadence, reviewed attention, snooze and dismissal remain explicit owner decisions across source changes', () => {
  const project=item({updatedAt:'2026-10-12T12:00:00.000Z'}), key=revisitKey({kind:'project',id:project.id});
  assert.equal(evaluateAshRevisitProjects(input([project]))[0].mode,'current');
  assert.equal(evaluateAshRevisitProjects(input([project],{controls:[control(project,{thresholdDays:7})]}))[0].mode,'quiet');
  const reviewed=control(project,{lastReviewedAt:'2026-10-20T12:00:00.000Z',thresholdDays:7});
  let result=buildAshRevisitProjects(input([{...project,dueDate:'2026-10-01',nextAction:'Changed after review'}],{controls:[reviewed]}));
  assert.equal(result.suggestions.length,0);assert.equal(result.later[0].returnAt,'2026-10-27T12:00:00.000Z');
  result=buildAshRevisitProjects(input([project],{controls:[{...reviewed,snoozedUntil:'2026-10-29T12:00:00.000Z'}]}));
  assert.equal(result.later[0].returnAt,'2026-10-29T12:00:00.000Z');
  result=buildAshRevisitProjects(input([project],{controls:[{...reviewed,dismissed:true}]}));
  assert.equal(result.suggestions.length,0);assert.equal(result.later.length,0);assert.equal(result.dismissed[0].key,key);
  result=buildAshRevisitProjects(input([project],{now:new Date('2026-10-27T12:00:00Z'),controls:[reviewed]}));
  assert.equal(result.suggestions.length,1);assert.equal(result.later.length,0);
});

test('quietness has an exact interval boundary; future activity does not hide older recorded attention', () => {
  const project=item({updatedAt:'2026-10-08T12:00:00.000Z'});
  assert.equal(evaluateAshRevisitProjects(input([project]))[0].mode,'quiet');
  assert.equal(evaluateAshRevisitProjects(input([project],{now:new Date(now.valueOf()-1)}))[0].mode,'current');
  const card=evaluateAshRevisitProjects(input([project],{activities:[{projectId:project.id,kind:'discussion',at:'2099-01-01T00:00:00Z'}]}))[0];
  assert.equal(card.attentionAt,project.updatedAt);assert.equal(card.mode,'quiet');
});

test('imported project anchors are labelled saved records and missing next steps remain suggestions', () => {
  const project=item({source:'paste-import',updatedAt:now.toISOString()});
  const card=evaluateAshRevisitProjects(input([project]))[0];
  assert.equal(card.attentionKind,'saved_record');assert.equal(card.attentionAt,old);assert.equal(card.nextStepSource,'suggestion');
  assert.match(card.reasons[0],/was saved 51 days ago/);assert.match(card.nextStep,/choose one small next step/);
});

test('explicit owner reviews count across sources without treating imported note update noise as attention', () => {
  const project=item(), reviewedAt='2026-10-20T12:00:00.000Z';
  for (const source of ['gmail','paste-import','another-import']) {
    const note=item({kind:'note',source,projectId:project.id,reviewedAt,updatedAt:now.toISOString()});
    const card=evaluateAshRevisitProjects(input([project,note]))[0];
    assert.equal(card.attentionAt,reviewedAt);assert.equal(card.attentionKind,'saved_change');assert.equal(card.mode,'current');
    const unreviewed=evaluateAshRevisitProjects(input([project,{...note,reviewedAt:null}]))[0];
    assert.equal(unreviewed.attentionAt,old);assert.equal(unreviewed.mode,'quiet');
    assert.notEqual(card.fingerprint,unreviewed.fingerprint);
  }
  const unrelated=item({kind:'note',source:'gmail',reviewedAt,updatedAt:now.toISOString()});
  assert.equal(evaluateAshRevisitProjects(input([project,unrelated]))[0].attentionAt,old);
});

test('owner-converted projects and directly linked tasks retain later edits from known insert-only capture sources', () => {
  const reviewedAt='2026-10-01T12:00:00.000Z', updatedAt='2026-10-21T12:00:00.000Z';
  for (const source of ['gmail','capture','sms','chatgpt-import','claude-import','paste-import']) {
    const project=item({source,reviewedAt,updatedAt});
    const card=evaluateAshRevisitProjects(input([project]))[0];
    assert.equal(card.attentionAt,updatedAt);assert.equal(card.mode,'current');
    const unreviewed=evaluateAshRevisitProjects(input([{...project,reviewedAt:null}]))[0];
    assert.equal(unreviewed.attentionAt,old);assert.equal(unreviewed.attentionKind,'saved_record');
    const parent=item(), task=item({kind:'task',source,reviewedAt,updatedAt,projectId:parent.id});
    assert.equal(evaluateAshRevisitProjects(input([parent,task]))[0].attentionAt,updatedAt);
    assert.notEqual(evaluateAshRevisitProjects(input([parent,task]))[0].fingerprint,
      evaluateAshRevisitProjects(input([parent,{...task,updatedAt:reviewedAt}]))[0].fingerprint);
  }
  const unknown=item({source:'unknown-automated-source',reviewedAt,updatedAt});
  assert.equal(evaluateAshRevisitProjects(input([unknown]))[0].attentionAt,reviewedAt);
  const futureReview=item({source:'gmail',reviewedAt:'2099-01-01T00:00:00Z',updatedAt});
  assert.equal(evaluateAshRevisitProjects(input([futureReview]))[0].attentionKind,'saved_record');
});

test('fingerprints ignore evaluation time, controls and unrelated import noise but protect relevant decisions', () => {
  const project=item(), mail=item({kind:'note',source:'gmail',projectId:project.id});
  const baseline=evaluateAshRevisitProjects(input([project,mail]))[0].fingerprint;
  assert.equal(evaluateAshRevisitProjects(input([project,{...mail,updatedAt:now.toISOString(),body:'New email'}],
    {now:new Date(now.valueOf()+1000),controls:[control(project,{dismissed:true})]}))[0].fingerprint,baseline);
  assert.notEqual(evaluateAshRevisitProjects(input([{...project,nextAction:'New step'},mail]))[0].fingerprint,baseline);
  assert.notEqual(evaluateAshRevisitProjects(input([project,mail],{activities:[{projectId:project.id,kind:'memory_edit',at:now.toISOString()}]}))[0].fingerprint,baseline);
});
