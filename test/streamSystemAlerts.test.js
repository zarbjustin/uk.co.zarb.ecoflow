'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AlertDispatch, SystemAlerts } = require('../.homeybuild/lib/streamSystemAlerts');

function fixture() {
  const a = new SystemAlerts();
  const events = [];
  const send = (kind,slot,tags,matches) => events.push({kind,slot,tags,matches});
  const read = (field, value, seconds, now = seconds) =>
    a.update(field,value == null ? undefined : {value,at:seconds*1000,ttl:180000},now*1000,send);
  return {events,read,local:(available, seconds)=>a.local(available,seconds*1000,send)};
}

test('system charge arms either side, ignores equality and rejects jitter, wrong direction and invalid levels', () => {
  const {read,events} = fixture();
  [19,20,20.2,20.1,19.9,20.1,21,19,21].forEach((v,i)=>read('soc',v,i+1));
  const matches = direction=>events.filter(e=>e.matches({level:20,direction})).map(e=>e.tags.battery);
  assert.deepEqual(matches('above'),[20.2,21]);
  assert.deepEqual(matches('below'),[19]);
  assert.deepEqual(matches('up'),[]);
  assert.equal(events[0].matches({level:'20',direction:'above'}),false);
});

test('first, future, retired and stale samples never bridge a level crossing', () => {
  const {read,events} = fixture();
  read('soc',5,1);read('soc',80,182);read('soc',15,181);read('soc',90,183);
  read('soc',2,190,189);read('soc',85,191);read('soc',5,400);
  assert.equal(events.length,0);
});

test('two minutes require more than a repeated receipt, tolerate a short reversal and support direct direction changes', () => {
  const {read,events} = fixture();
  const observe=(value,t,now)=>read('state',value,t,now);
  observe('idle',1);observe('charging',4);observe('charging',4,130);
  observe('idle',131);observe('charging',132);observe('charging',251);
  assert.equal(events.length,0);
  observe('charging',252);observe('discharging',253);observe('discharging',373);
  observe('idle',374);observe('idle',494);observe('idle',600);
  assert.equal(events.length,3);
  assert.ok(events[0].matches({activity:'charging',change:'starts'})===false,'older transition cannot dispatch');
  const {read:read2,events:changes}=fixture();
  read2('state','charging',1);read2('state','discharging',2);read2('state','discharging',122);
  assert.ok(changes[0].matches({change:'stops',activity:'charging'}));
  assert.ok(changes[0].matches({change:'starts',activity:'discharging'}));
  assert.equal(changes[0].matches({change:'starts',activity:'idle'}),false);
  assert.deepEqual(events[2].tags,{previous:'discharging',current:'idle'});
});

test('a state gap never signals idle, stale events and recovery are once per expired field', () => {
  const {read,events}=fixture();
  read('power',0,1);read('state','charging',1);read('state','idle',5);
  read('power',null,181);read('power',null,182);read('state',null,186);read('state',null,201);
  assert.equal(events.length,2);
  assert.ok(events[0].matches({field:'power',change:'stale'}));
  assert.equal(events[0].matches({field:'state',change:'stale'}),false);
  read('state','idle',202);read('power',0,202);read('state','idle',203);
  assert.equal(events.length,4);
  assert.ok(events[2].matches({field:'state',change:'recovered'}));
  assert.equal(events[0].matches({field:'power',change:'stale'}),false);
  assert.ok(events.every(e=>e.kind==='freshness'));
});

test('local loss needs a successful sample and sustained absence, and disabling never emits loss or recovery', () => {
  const {local,events}=fixture();
  local(false,0);local(false,40);local(true,41);local(false,42);local(false,71);local(true,72);
  local(false,80);local(false,109);
  assert.equal(events.length,0);
  local(false,110);local(false,150);
  assert.ok(events[0].matches({change:'lost'}));
  local(true,160);local(true,170);local(null,175);local(false,280);local(true,300);
  assert.deepEqual(events.map(e=>e.tags.change),['lost','recovered']);
});

test('a stuck event cannot queue duplicate dispatches, leak across sessions or mask a newer event', async () => {
  const d=new AlertDispatch();const states=[];let resolve;
  const device={homey:{flow:{getDeviceTriggerCard:()=>({trigger:(_,tags,state)=>{
    states.push(state); return new Promise(r=>{resolve=r;});
  }})}}};
  const send=()=>d.send(device,'local','one',{},()=>true);
  send();send();
  assert.equal(states.length,1);
  assert.equal(d.current('activity',{},states[0]),false);
  assert.equal(d.current('local',{},states[0]),true);
  d.reset();const finishOld=resolve;send();finishOld();await Promise.resolve();
  assert.equal(d.current('local',{},states[0]),false);
  assert.equal(d.current('local',{},states[1]),true);
  resolve();await Promise.resolve();assert.equal(d.current('local',{},states[1]),false);
});

test('held trigger expires and rejections or a missing Flow service cannot escape the producer', async t => {
  let now=9000;t.mock.method(Date,'now',()=>now);
  const d=new AlertDispatch();let state;
  const device={homey:{flow:{getDeviceTriggerCard:()=>({trigger:(_,tags,s)=>{state=s;return Promise.reject(Error('mock'));}})}}};
  d.send(device,'soc','level',{},()=>true);
  now+=10000;assert.equal(d.current('soc',{},state),false);
  await Promise.resolve();now=9000;assert.equal(d.current('soc',{},state),false);
  d.send({},'soc','level',{},()=>true);
});

test('a never-settled delivery cannot suppress future alerts beyond its validity', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const d = new AlertDispatch();
  const states = [];
  const device = { homey: { flow: { getDeviceTriggerCard: () => ({
    trigger: (_, tags, state) => { states.push(state); return new Promise(() => {}); },
  }) } } };
  const send = () => d.send(device, 'local', 'one', {}, () => true);
  send();
  now += 10000;
  send();
  assert.equal(states.length, 2);
  assert.equal(d.current('local', {}, states[0]), false);
  assert.equal(d.current('local', {}, states[1]), true);
});

test('invalid local observation clocks cannot produce a loss or recovery Flow',()=>{
  for (const stamp of [NaN,Infinity,-10,0.0001]) {
    const {local,events}=fixture();
    local(true,1);local(false,4);local(false,stamp);local(true,90);
    assert.equal(events.length,0);
  }
});

test('a waiting local recovery cannot revive on the first healthy reading of a new monitor',()=>{
  const {local,events}=fixture();
  local(true,1);local(false,2);local(false,32);local(true,33);
  const recovered=events[1];
  assert.equal(recovered.matches({change:'recovered'}),true);
  local(null,34);
  local(true,35);
  assert.equal(recovered.matches({change:'recovered'}),false);
  assert.equal(events.length,2);
});

test('short interruptions stay silent and each sustained fallback emits exactly one event per transition',()=>{
  const {local,events}=fixture();
  local(true,0);
  for(let i=0;i<21;i++){
    const t=1+i*120;
    local(false,t);local(true,t+4);
    local(false,t+5);local(false,t+35);local(false,t+36);local(true,t+40);local(true,t+41);
  }
  assert.deepEqual(events.map(e=>e.tags.change),Array(21).fill(['lost','recovered']).flat());
  assert.equal(events.filter(e=>e.matches({change:'recovered'})).length,1);
});

test('an unresolved loss dispatch cannot mask a quick recovery',async()=>{
  const dispatch=new AlertDispatch(), a=new SystemAlerts(), sent=[];
  const device={homey:{flow:{getDeviceTriggerCard:()=>({
    trigger:(_,tags,state)=>new Promise(resolve=>sent.push({tags,state,resolve}))
  })}}};
  const emit=(...args)=>dispatch.send(device,...args);
  a.local(true,1000,emit);a.local(false,2000,emit);a.local(false,32000,emit);a.local(true,33000,emit);
  assert.equal(sent.length,2);
  assert.equal(dispatch.current('local',{change:'lost'},sent[0].state),false);
  assert.equal(dispatch.current('local',{change:'recovered'},sent[1].state),true);
  sent.forEach(s=>s.resolve());
  await Promise.resolve();
});
