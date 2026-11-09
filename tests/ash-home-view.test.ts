import assert from 'node:assert/strict';
import test from 'node:test';
import { homeAgenda, homeChatHref, orderHomeProjects, homeProjectColor, homeProjectDescription, type AshHomeProject } from '../src/lib/ash-home-view';
import type { DaybookSnapshot } from '../src/lib/daybook-source';

test('original chat links allow only exact supported origins and conversation paths', () => {
  const id = '01020304-0506-4708-8910-111213141516';
  assert.equal(homeChatHref({ source: 'codex', url: `codex://threads/${id}` }), `codex://threads/${id}`);
  assert.equal(homeChatHref({ source: 'chatgpt', url: `https://chatgpt.com/c/${id}` }), `https://chatgpt.com/c/${id}`);
  for (const url of ['javascript:alert(1)', `https://chatgpt.com.evil.example/c/${id}`, `https://user:secret@chatgpt.com/c/${id}`, `https://chatgpt.com/c/${id}?redirect=other`, `codex://threads/${id}`]) assert.equal(homeChatHref({ source: 'chatgpt', url }), undefined);
});

test('folder order and colors are stable across refreshes with terminal projects last', () => {
  const input = [{ id: 'b', title: 'Zulu', status: 'open' }, { id: 'a', title: 'Alpha', status: 'archived' }, { id: 'c', title: 'Beta', status: 'open' }] as AshHomeProject[];
  assert.deepEqual(orderHomeProjects(input).map(p => p.id), ['c', 'b', 'a']);
  assert.deepEqual(orderHomeProjects([...input].reverse()), orderHomeProjects(input));
  assert.deepEqual(homeProjectColor('unchanged-id'), homeProjectColor('unchanged-id'));
});

test('project descriptions use validated summaries instead of import envelopes without rewriting owner text', () => {
  const project = { catalogId: 'linked', needsReview: true, body: 'Imported for tracking at your request. Historical reference.\n\n{"summary":"raw source JSON must stay out of Home"}', nextAction: '', importedSummary: 'A small gardening game about seasons.' } as AshHomeProject;
  assert.equal(homeProjectDescription(project), 'A small gardening game about seasons.');
  assert.equal(homeProjectDescription(project, false), 'A small gardening game about seasons.');
  assert.equal(homeProjectDescription({ ...project, needsReview: false }), 'A small gardening game about seasons.');
  assert.equal(homeProjectDescription({ ...project, importedSummary: null }), 'A connected project. Open it to review the saved context.');
  assert.equal(homeProjectDescription({ ...project, nextAction: 'Sketch the first evening' }), 'Sketch the first evening');
  assert.equal(homeProjectDescription({ ...project, body: 'An owner-written description.' }), 'An owner-written description.');
  assert.equal(homeProjectDescription({ ...project, catalogId: null, importedSummary: null, body: 'A native project.' }), 'A native project.');
  assert.match(project.body, /raw source JSON/);
});

test('agenda uses actual snapshot dates, excludes unscheduled/completed tasks and preserves all-day dates', () => {
  const snapshot = { calendar: { events: [{ id: 'all', accountId: 'account', title: 'All day', start: '2026-10-28', end: '2026-10-29', allDay: true, timeZone: 'America/Los_Angeles', location: '', htmlLink: '', accountEmail: '' }] },
    items: [{ id: 'task', title: 'Real task', kind: 'task', status: 'open', dueDate: '2026-10-28', scheduledAt: null }, { id: 'none', title: 'No date', kind: 'task', status: 'open' }, { id: 'done', kind: 'task', status: 'done', dueDate: '2026-10-28' }] } as DaybookSnapshot;
  const agenda = homeAgenda(snapshot, new Date('2026-10-28T01:00:00Z'), 'America/Los_Angeles');
  assert.equal(agenda.length, 2);
  assert.ok(agenda.every(entry => entry.day === '2026-10-28'));
  assert.equal(agenda.find(entry => entry.kind === 'Calendar')?.time, 'All day');
  assert.deepEqual(homeAgenda(null, new Date(), 'UTC'), []);
});
