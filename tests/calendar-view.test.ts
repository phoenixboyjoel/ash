import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildBriefing } from '../src/lib/briefing';
import { eventsOnDay, upcomingCalendarEvents, calendarLink, type CalendarEvent } from '../src/lib/calendar-view';
const event = (data: Partial<CalendarEvent>):CalendarEvent => ({id:'1',accountId:'a',accountEmail:'test@example.com',title:'Meeting',start:'2026-09-27T10:00:00-07:00',end:'2026-09-27T11:00:00-07:00',allDay:false,timeZone:'America/Los_Angeles',location:'',htmlLink:'',...data});

test('all-day events preserve dates across timezone changes and exclude the end date',()=>{
  const events=[event({allDay:true,start:'2026-09-27',end:'2026-09-29'})];
  for(const timezone of ['America/Los_Angeles','Pacific/Auckland']) {
    assert.equal(eventsOnDay(events,'2026-09-27',timezone).length,1);
    assert.equal(eventsOnDay(events,'2026-09-28',timezone).length,1);
    assert.equal(eventsOnDay(events,'2026-09-29',timezone).length,0);
  }
});
test('overnight events appear on each affected day, but midnight end belongs to the previous day',()=>{
  const events=[event({start:'2026-09-27T23:00:00-07:00',end:'2026-09-28T00:00:00-07:00'})];
  assert.equal(eventsOnDay(events,'2026-09-27','America/Los_Angeles').length,1);
  assert.equal(eventsOnDay(events,'2026-09-28','America/Los_Angeles').length,0);
  events[0].end='2026-09-28T01:00:00-07:00';
  assert.equal(eventsOnDay(events,'2026-09-28','America/Los_Angeles').length,1);
});
test('calendar links cannot navigate to a script or an unrelated host',()=>{
  assert.equal(calendarLink('javascript:alert(1)'),undefined);
  assert.equal(calendarLink('https://calendar.google.com.evil.test/'),undefined);
  assert.equal(calendarLink('https://calendar.google.com/calendar/event?id=1'),'https://calendar.google.com/calendar/event?id=1');
});

test('briefing includes saved calendar events and warns when stale',()=>{
  const value=buildBriefing([],{displayName:'Joel',timezone:'America/Los_Angeles'},new Date('2026-09-27T16:00:00Z'),[event({title:'Calendar appointment'})],true);
  assert.match(value.text,/Calendar appointment/);
  assert.match(value.text,/test@example.com/);
  assert.match(value.text,/needs a refresh/);
  assert.doesNotMatch(value.text,/No appointments/);
});

test('upcoming events use the owner timezone and exclude events already underway',()=>{
  const events = [
    event({id:'utc-tomorrow-local-today',start:'2026-09-28T01:00:00Z',end:'2026-09-28T02:00:00Z'}),
    event({id:'next-day',start:'2026-09-28T08:00:00Z',end:'2026-09-28T09:00:00Z'}),
    event({id:'ongoing',start:'2026-09-26T10:00:00-07:00',end:'2026-09-29T10:00:00-07:00'}),
    event({id:'ongoing-all-day',allDay:true,start:'2026-09-26',end:'2026-09-29'}),
  ];
  assert.deepEqual(upcomingCalendarEvents(events,'2026-09-27','America/Los_Angeles').map(({event,date})=>[event.id,date]),[
    ['next-day','2026-09-28'],
  ]);
  assert.deepEqual(upcomingCalendarEvents(events,'2026-09-27','Pacific/Auckland').map(({event,date})=>[event.id,date]),[
    ['utc-tomorrow-local-today','2026-09-28'], ['next-day','2026-09-28'],
  ]);
});

test('upcoming events keep all-day dates stable and sort timed events by instant across offsets',()=>{
  const events = [
    event({id:'later',start:'2026-09-28T10:00:00-07:00',end:'2026-09-28T11:00:00-07:00'}),
    event({id:'next-date',allDay:true,start:'2026-09-29',end:'2026-09-30'}),
    event({id:'earlier',start:'2026-09-28T12:00:00-04:00',end:'2026-09-28T13:00:00-04:00'}),
    event({id:'all-day',allDay:true,start:'2026-09-28',end:'2026-09-29'}),
  ];
  assert.deepEqual(upcomingCalendarEvents(events,'2026-09-27','America/Los_Angeles').map(({event,date})=>[event.id,date]),[
    ['all-day','2026-09-28'], ['earlier','2026-09-28'], ['later','2026-09-28'], ['next-date','2026-09-29'],
  ]);
  assert.deepEqual(upcomingCalendarEvents(events.filter(value=>value.allDay),'2026-09-27','Pacific/Auckland').map(value=>value.date),[
    '2026-09-28','2026-09-29',
  ]);
});

test('upcoming events ignore invalid dates and intervals without throwing',()=>{
  const events = [
    event({start:'not-a-date',end:'also-invalid'}),
    event({start:'2026-02-30T10:00:00Z',end:'2026-03-03T10:00:00Z'}),
    event({start:'2026-09-28T11:00:00Z',end:'2026-09-28T10:00:00Z'}),
    event({start:'2026-09-28T10:00:00',end:'2026-09-28T11:00:00'}),
    event({allDay:true,start:'2026-02-30',end:'2026-03-03'}),
    event({allDay:true,start:'2026-09-28',end:'2026-09-28'}),
    event({allDay:true,start:'tomorrow',end:'later'}),
  ];
  assert.deepEqual(upcomingCalendarEvents(events,'2026-01-01','America/Los_Angeles'),[]);
  assert.deepEqual(upcomingCalendarEvents([event({})],'2026-02-30','America/Los_Angeles'),[]);
  assert.deepEqual(upcomingCalendarEvents([event({})],'2026-01-01','invalid-timezone'),[]);
});
