'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Study, fixed, epoch } = require('../scripts/stream-5000-fake-peer.cjs');
const { StudyChannel } = require('../scripts/stream-5000-study-channel.cjs');

function study(t, options = {}, start = epoch) {
  const s = new Study(options, undefined, start);
  t.after(() => s.journal.close());
  return s;
}

function queue(t, stage) {
  const s = study(t);
  const first = s.begin();
  if (stage === 'initial') return [s,first,0];
  s.deliver(first, 0);
  const beat = s.step(100);
  if (stage === 'prime') return [s,beat,100];
  s.deliver(beat,100);
  const selection = s.step(200);
  if (stage === 'select') return [s,selection,200];
  s.deliver(selection,200);
  assert.equal(s.step(500).state,'observed');
  if (stage === 'stop') return [s,s.step(600,{}, {}, true),600];
  if (stage === 'reduce') return [s,s.step(600,{}, {}, false,50),600];
  s.step(10000);
  return [s,s.step(20100),20100];
}

test('revalidate the paired system and the external owner at every simulated handoff', t => {
  for (const stage of ['initial','prime','select','reduce','renew','stop']) {
    for (const change of [
      s => { s.target = s.targetAfter = 77; }, s => { s.targetAfter = 77; },
      s => { s.values.pointAfter ^= 1; }, s => { s.members = ['new-member']; },
      s => { s.group = 'different'; }, s => { s.version = '4.3.2.1'; },
      s => { s.exclusive = false; }, s => { s.at--; }, s => { s.last++; },
    ]) {
      const [s, op, at] = queue(t, stage);
      assert.ok(op.frame, stage);
      const read = s.peer.observe.bind(s.peer);
      s.peer.observe = now => { const changed = read(now); change(changed); return changed; };
      const before = [...s.peer.events];
      assert.equal(s.send(op, at+1), undefined, stage);
      assert.equal(s.pilot.status.state, 'review', stage);
      assert.equal(s.pilot.status.action, 'operator-stop-required');
      assert.equal(s.send(op, at+2), undefined);
      assert.deepEqual(s.peer.events, before);
      assert.equal(s.journal.size, 1);
      assert.equal(new Study({},s.journal).begin().frame, undefined);
    }
  }
});

test('an outside task, expired approval or changed limit cancels queued activity but cannot suppress a verified stop', t => {
  for (const stage of ['initial','prime','select','reduce','renew','stop']) {
    const [s,op,at] = queue(t, stage);
    const original = s.peer.observe.bind(s.peer);
    s.peer.observe = now => original(now, { tasksClear: false, authorisedUntil: now }, {chargeLimit: 0});
    const reply = new StudyChannel(s).transmit(op,at+1);
    assert.equal(!!reply, stage === 'stop', stage);
    assert.equal(s.peer.events.includes('stop'), stage === 'stop');
    if (!reply) assert.equal(s.pilot.status.state, ['renew','reduce'].includes(stage) ? 'stop-due' : 'review');
  }
});

test('a queued handoff needs a new peer observation even when the claim is valid', t => {
  const [s,op,at] = queue(t,'select');
  assert.equal(s.pilot.take(op, epoch+at+1),undefined);
  assert.equal(s.pilot.status.state,'review');
  assert.equal(s.peer.point,0);
  assert.equal(s.journal.size,1);
});

test('an active one-minute simulation cannot run into the next London day in winter or summer', t => {
  for (const day of ['2026-12-24T23:59:50Z','2026-07-01T22:59:50Z']) {
    for (const mode of ['charge','solar']) {
      const s = study(t,{},Date.parse(day));
      const result = s.begin({...fixed,mode});
      assert.equal(result.reason,'outside-window');
      assert.equal(result.frame,undefined);
      assert.equal(s.journal.size,0);
      assert.deepEqual(s.peer.events,[]);
    }
  }
});

test('charging needs room to finish and observe handback before midnight, unlike discharging', t => {
  for (const [iso, allowed] of [
    ['2024-01-15T23:00:30.000Z',true], ['2024-01-15T23:58:49.999Z',true],
    ['2024-01-15T23:58:50.000Z',false], ['2024-07-15T21:59:30.000Z',false],
    ['2024-07-15T22:58:49.999Z',true], ['2024-07-15T22:58:50.000Z',false],
  ]) {
    const s = study(t,{},Date.parse(iso));
    assert.equal(!!s.begin().frame, allowed, iso);
    assert.equal(s.journal.size, Number(allowed));
    assert.ok(study(t,{},Date.parse(iso)).begin({...fixed,mode:'discharge',stopAt:20}).frame);
  }
});

test('a longer approval stays fixed through dispatch, renewal and explicit withdrawal', t => {
  for (const minutes of [2,30]) {
    const s = study(t);
    const end = epoch + minutes*60000;
    s.deliver(s.begin({...fixed,minutes},{authorisedUntil:end}),0);
    s.deliver(s.step(100),100);
    assert.equal(s.deliver(s.step(200),200).state,'awaiting-power');
    for (let ms=5000; ms<=65000; ms+=5000) {
      const step = s.step(ms);
      if (step.frame) s.deliver(step,ms);
      assert.equal(s.peer.observe(epoch+ms).authorisedUntil,end);
      assert.equal(s.pilot.status.state,'observed');
      assert.equal(s.pilot.status.deadline,end);
    }
    s.peer.authorisedUntil = epoch+65000;
    assert.equal(s.deliver(s.step(65100),65100).state,'verifying-release');
    assert.equal(s.step(65200).state,'released');
  }
});

test('a stale or already reached target at selection cannot count as movement caused by the plan', t => {
  for (const bad of ['prior','stale','disagree']) {
    const [s,op,at] = queue(t,'select');
    if (bad === 'prior') s.peer.power = 100;
    else {
      const original = s.peer.observe.bind(s.peer);
      s.peer.observe = now => original(now,bad === 'stale' ? {measuredAt:now-1} : {independentWatts:100});
    }
    assert.equal(s.send(op,at+1),undefined);
    assert.equal(s.peer.point,0);
    assert.equal(s.pilot.status.action,'operator-stop-required');
  }
});

test('known owner can still stop once if a pending renewal or reduction becomes unsafe', t => {
  for (const kind of ['task','grant','zero','level','power','missing','stale']) {
    for (const stage of ['renew','reduce']) {
      const [s,op,at] = queue(t,stage);
      const original = s.peer.observe.bind(s.peer);
      if (kind === 'power') s.peer.power = 50;
      const extra = {task:{tasksClear:false},grant:{authorisedUntil:epoch},missing:{independentWatts:null},
        stale:{measuredAt:epoch}}[kind];
      const values = {zero:{chargeLimit:0},level:{soc:80}}[kind];
      s.peer.observe = now => original(now,extra,values);
      assert.equal(s.send(op,at+1),undefined,kind);
      assert.equal(s.pilot.status.state,'stop-due',stage+' '+kind);
      assert.equal(s.peer.target,100);
      assert.equal(s.send(op,at+2),undefined);
      const stop = s.step(at+3);
      assert.equal(s.deliver(stop,at+4).state,'verifying-release');
      s.peer.observe = original;
      assert.equal(s.step(at+100).state,'released');
      assert.equal(s.peer.events.filter(k=>k==='stop').length,1);
    }
  }
});

test('London clock changes never open the evening charging window twice',t=>{
  for(const iso of ['2026-03-29T00:59:59Z','2026-03-29T01:00:00Z',
    '2026-10-25T00:30:00Z','2026-10-25T01:30:00Z']){
    for(const mode of ['charge','solar']){
      const s=study(t,{},Date.parse(iso));
      assert.equal(s.begin({...fixed,mode}).reason,'outside-window');
      assert.deepEqual(s.peer.events,[]);
      assert.equal(s.journal.size,0);
    }
  }
});
