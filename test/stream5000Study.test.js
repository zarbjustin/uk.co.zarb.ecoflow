'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Pilot, StudyJournal } = require('../scripts/stream-5000-control-pilot.cjs');
const { binding } = require('../scripts/stream-5000-study-journal.cjs');
const { Study, fixed, epoch } = require('../scripts/stream-5000-fake-peer.cjs');
const discharge = { ...fixed, mode: 'discharge', stopAt: 20 };
function memory() { return new StudyJournal(':memory:', true); }
function location(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoflow-study-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return path.join(folder, 'study.sqlite');
}
function held(s) {
  assert.equal(s.pilot.status.state, 'review');
  assert.equal(s.pilot.status.action, 'operator-stop-required');
  assert.equal(s.journal.size, 1);
  assert.equal(s.step(90000).frame, undefined);
  assert.equal(new Study({}, s.journal).begin().frame, undefined);
}
function running(options, request) {
  const s = new Study(options);
  assert.equal(s.select(request).state, 'awaiting-power');
  assert.equal(s.step(500).state, 'observed');
  return s;
}
function progress(s) {
  for (let ms = 5000; ms <= 55000; ms += 5000) {
    const op = s.step(ms);
    if (op.frame) s.deliver(op, ms);
    assert.equal(s.pilot.status.state, 'observed');
  }
}

test('timer, fresh sample and manual stop in either order issue one release with a fixed end', () => {
  for (const ms of [1000, 58000, 59998]) for (const first of [true, false]) {
    const s = running();
    if (ms > 1000) progress(s);
    const stop = () => ms === 1000 ? s.pilot.stop(epoch + ms) : s.pilot.tick(epoch + ms);
    if (first) assert.equal(stop().state, 'stop-due');
    const request = s.step(ms, {}, {}, ms === 1000, 50);
    assert.equal(request.state, 'releasing');
    assert.equal(request.deadline, epoch + 60000);
    assert.equal(stop().frame, undefined);
    assert.equal(s.deliver(request, ms).state, 'verifying-release');
    assert.equal(s.step(ms + 50).state, 'released');
    assert.equal(s.peer.events.filter(x => x === 'stop').length, 1);
    assert.equal(s.journal.size, 0);
  }
  const late = running();
  progress(late);
  late.pilot.tick(epoch + 58000);
  assert.equal(late.step(60001).frame, undefined);
  held(late);
});
test('stop with a staged target or uncertain selection cannot speculate or retry', () => {
  for (const stage of ['target-pending','staged','primed','point-pending']) {
    const s = new Study();
    let op = s.begin();
    if (stage !== 'target-pending') s.deliver(op, 0);
    if (['primed','point-pending'].includes(stage)) s.deliver(s.step(100), 100);
    if (stage === 'point-pending') op = s.step(200);
    const result = s.pilot.stop(epoch + 250);
    assert.equal(result.frame, undefined);
    assert.equal(s.pilot.acknowledge(op.frame, epoch + 300, op.ticket).state, 'review');
    held(s);
    assert.equal(s.peer.point, 0);
  }
  const s = running();
  const stop = s.step(1000, {}, {}, true);
  s.deliver(stop, 1000, true);
  assert.equal(s.pilot.stop(epoch + 1050).frame, undefined);
  s.pilot.tick(epoch + 3000);
  assert.equal(s.journal.unresolved[0].intent, 'stop');
  held(s);
});
test('dispatch checks the first field age even if the last field arrived later', () => {
  for (const delay of [0,1,500]) {
    const s = new Study();
    const op = s.begin(fixed, {at:epoch-14999, last:epoch-12000});
    assert.equal(op.state,'staging');
    s.deliver(op,delay);
    assert.equal(s.peer.target,delay === 0 ? 100 : 0);
    if (delay) held(s);
  }
});
test('cancel can suppress a queued selection but cannot undo one already in flight', () => {
  for (const sent of [false,true]) {
    const s = new Study();
    s.deliver(s.begin(),0);
    s.deliver(s.step(100),100);
    const op = s.step(200);
    const late = sent && s.send(op,200);
    s.pilot.stop(epoch+250);
    if (sent) late(300);
    else s.deliver(op,300);
    assert.equal(s.peer.power, sent ? 100 : 0);
    assert.equal(s.peer.events.filter(e=>e==='select').length, Number(sent));
    held(s);
  }
});
test('only a fresh independent measurement after the right acknowledgement qualifies', () => {
  const s = new Study();
  const other = new Study({}, s.journal);
  const first = s.begin();
  const otherScope = { group: 'office', main: 'different', members: [], session: 'other' };
  const second = other.begin(fixed, otherScope);
  assert.deepEqual(first.frame, second.frame);
  assert.ok(s.pilot.take(first,epoch,s.peer.observe(epoch)));
  assert.ok(other.pilot.take(second,epoch,other.peer.observe(epoch,otherScope)));
  assert.equal(s.pilot.acknowledge(second.frame, epoch + 1, second.ticket).state, 'review');
  other.pilot.tick(epoch + 2001);
  assert.equal(new Set(s.journal.unresolved.map(x => x.reference)).size, 2);
  assert.doesNotMatch(JSON.stringify([s.journal.unresolved, s.pilot.timeline]), /office|synthetic|revision|channel|token|group/);
  const r = new Study();
  r.select();
  assert.equal(r.pilot.step(r.peer.observe(epoch + 900, { measuredAt: epoch + 1000 }), epoch + 1000).state, 'observed');
  assert.equal(r.step(1000, {}, {}, false, 50).state, 'releasing');
  const simultaneous = running();
  simultaneous.deliver(simultaneous.step(1000, {}, {}, true),1000);
  simultaneous.step(1020,{at:epoch+1001,last:epoch+1001});
  held(simultaneous);
  for (const extra of [{ independentWatts:100 }, { measuredAt:epoch+1001 }, { physicalStop:false },
    { nativeRestored:false }, { targetAfter:1 }, { restoredAt:epoch+1001 }]) {
    const trial = running();
    trial.deliver(trial.step(1000, {}, {}, true), 1000);
    trial.step(1100, extra);
    held(trial);
  }
});
test('baseline, signed movement and non-overlapping bands matter separately from a matching echo', () => {
  for (const request of [fixed, discharge]) {
    const sign = request === fixed ? 1 : -1;
    for (const watts of [1, 10, 19]) assert.equal(new Study().begin({ ...request, watts }).frame, undefined);
    for (const w of [90,99,100,110]) assert.equal(new Study().begin(request, {independentWatts: sign*w}).frame, undefined);
    for (const w of [99,88,82,1]) assert.equal(running({},request).step(1000, {}, {}, false, w).state,'releasing');
    for (const w of [90, 99.5, 109.9]) {
      const s = new Study();
      s.select(request);
      assert.deepEqual(s.step(500,{independentWatts: sign*w}).evidence,
        {requested: sign*100, acknowledged:true, within:true, moved:true});
    }
    for (const w of [-100,1,20,89,111]) {
      const s = new Study();
      s.select(request);
      assert.equal(s.step(500,{independentWatts: sign*w}).state, 'releasing');
    }
    const s = running({},request);
    const reduction = s.step(1000, {}, {}, false, 50);
    assert.equal(reduction.evidence.acknowledged, false);
    assert.equal(s.deliver(reduction, 1000).evidence.moved, undefined);
    assert.equal(s.step(1200, {independentWatts:sign*100}).state,'releasing');
  }
});
test('a matching reading cannot arrive after the observation deadline and rescue a trial', () => {
  for (const tickFirst of [true, false]) for (const reduction of [true, false]) {
    const s = new Study();
    s.select();
    if (reduction) {
      s.step(400);
      s.deliver(s.step(500, {}, {}, false, 50), 500);
    }
    const due = reduction ? 10500 : 10200;
    assert.equal(s.step(due-1, {independentWatts:0}, {battery:0}).state, 'awaiting-power');
    if (tickFirst) assert.equal(s.pilot.tick(epoch+due).state, 'stop-due');
    assert.equal(s.step(due).state, 'releasing');
  }
});
test('no assumption about heartbeats, closed sockets, native takeover or a retained target', () => {
  for (const closed of [false,true]) for (const clears of [false,true]) for (const retain of [true,false]) {
    const s = running({timeoutClears:!closed && clears,disconnectClears:closed && clears,retain});
    if (closed) s.peer.disconnect();
    s.peer.elapse(epoch+61000);
    assert.equal(s.peer.connected,!closed);
    assert.equal(s.peer.point,clears?0:1);
    assert.equal(s.peer.target,clears && !retain ? 0 : 100);
    s.pilot.tick(epoch+61000);
    held(s);
  }
  for (const opts of [{retain:true},{resume:false}]) {
    const s = running(opts);
    s.deliver(s.step(1000, {}, {}, true), 1000);
    s.step(1200);
    held(s);
  }
});
test('London start boundary, DST, midnight, elapsed clock drift, suspension and frozen approval', () => {
  for (const [date, allowed] of [
    ['2026-12-01T23:00:00Z',false],['2026-12-01T23:00:01Z',true],['2026-12-02T00:00:01Z',false],
    ['2026-07-01T22:00:00Z',false],['2026-07-01T22:00:01Z',true],['2026-07-01T23:00:01Z',false],
    ['2026-03-29T01:00:00Z',false],['2026-10-25T01:00:00Z',false],
  ]) assert.equal(!!new Study({},memory(),Date.parse(date)).begin().frame, allowed);
  const midnight = new Study({},memory(),Date.parse('2026-12-01T23:59:59.950Z'));
  const refused = midnight.begin();
  assert.equal(refused.reason,'outside-window');
  assert.equal(refused.frame,undefined);
  assert.equal(midnight.journal.size,0);
  for (const jump of [1,-1,60000]) {
    let drift = 0;
    const s = new Study({},memory(),epoch, now => now-epoch+drift);
    s.select();
    drift = jump;
    s.pilot.tick(epoch+500);
    held(s);
  }
  const s = running();
  s.pilot.tick(epoch+30000);
  held(s);
  assert.equal(running().step(900, {authorisedUntil:epoch+999999}).deadline,epoch+60000);
});
test('competing tasks, reserves and unknown inputs block staging or renewals', () => {
  for (const k of ['tasksClear','reserveIdle','coordinatorIdle']) for (const value of [false,null,undefined]) {
    assert.equal(new Study().begin(fixed,{[k]:value}).frame,undefined);
    assert.equal(running().step(1000,{[k]:value}).state,'releasing');
  }
  for (const extra of [{target:90},{targetAfter:-1},{target:null},{members:null},{members:['synthetic-main']},
    {accountRevision:''},{members:['a','a']}]) assert.equal(new Study().begin(fixed, extra).frame,undefined);
  for (const extra of [{members:[]},{accountRevision:'other'},{owner:'another'},{permission:'view-only'},
    {version:'new',qualified:'ES21/new'},{main:'other'},{role:'member'}]) {
    const s = running();
    s.step(1000,extra,{},true);
    held(s);
  }
});
test('two database handles serialize group and all main/member claims across relinking', t => {
  const file = location(t);
  const a = new StudyJournal(file, true), b = new StudyJournal(file);
  t.after(() => { a.close(); b.close(); });
  const s = new Study({},a);
  s.select();
  for (const edit of [{accountRevision:'next'},{group:'other'},{group:'other',main:'synthetic-member',members:[]},
    {group:'other',main:'new',members:['synthetic-main']},{main:'other',members:[]}]) {
    assert.equal(new Study({},b).begin(fixed, edit).frame,undefined);
    assert.equal(b.size,1);
  }
  const previous = s.step(500, {}, {}, true);
  s.deliver(previous,500);
  assert.equal(s.step(600).state,'released');
  const next = new Study({}, b);
  assert.ok(next.begin().frame);
  assert.equal(s.pilot.stop(epoch+700).frame, undefined);
  assert.equal(s.pilot.acknowledge(previous.frame,epoch+701,previous.ticket).state,'released');
  assert.equal(a.size,1);
});
test('invalid transitions, stale journal writers and failed persistence cannot authorise an effect', t => {
  const db = memory();
  const key = db.claim(binding(new Study().peer.observe(epoch)),epoch+60000,100);
  const old = { ...key };
  assert.throws(()=>db.advance(key,'verifying-release',100), /invalid-transition/);
  db.advance(key,'intent-target',100);
  assert.throws(()=>db.advance(old,'intent-target',100),/lost-study/);
  const file = location(t);
  assert.throws(()=>new StudyJournal(file));
  fs.writeFileSync(file,'');
  assert.throws(()=>new StudyJournal(file),/invalid-study/);
  assert.throws(()=>new StudyJournal(file,true));
  const s = running();
  s.journal.close();
  assert.equal(s.step(900, {}, {}, true).frame,undefined);
  assert.equal(s.pilot.status.action,'operator-stop-required');
  assert.throws(()=>new Pilot(new Map()),/journal/);
  const queued = new Study();
  const op = queued.begin();
  queued.journal.close();
  assert.equal(queued.pilot.take(op,epoch),undefined);
  assert.equal(queued.pilot.status.action,'operator-stop-required');
});
test('a process lost on either side of a reply leaves a durable, redacted, non-replayable record', t => {
  for (const [phase, body] of [
    ['intent-target','s.begin()'], ['staged','s.deliver(s.begin(),0)'],
    ['intent-heartbeat','s.deliver(s.begin(),0);s.step(100)'],
    ['primed','s.deliver(s.begin(),0);s.deliver(s.step(100),100)'],
    ['intent-point','s.deliver(s.begin(),0);s.deliver(s.step(100),100);s.step(200)'],
    ['awaiting-power','s.select()'],
    ['observed','s.select();s.step(500)'],
    ['stop-due','s.select();s.step(500);s.pilot.stop(s.start+600)'],
    ['intent-stop','s.select();s.step(500,{}, {}, true)'],
    ['verifying-release','s.select();s.deliver(s.step(500,{}, {}, true),500)'],
  ]) {
    const file=location(t);
    const child=spawnSync(process.execPath,['-e',`
      const {StudyJournal}=require('./scripts/stream-5000-control-pilot.cjs');
      const {Study}=require('./scripts/stream-5000-fake-peer.cjs');
      const s=new Study({},new StudyJournal(process.argv[1], true));
      ${body};
      process.exit(73);
    `,file],{encoding:'utf8'});
    assert.equal(child.status,73,child.stderr);
    const db = new StudyJournal(file);
    assert.equal(db.unresolved[0].phase,phase);
    assert.equal(new Study({},db).begin().frame,undefined);
    db.close();
    assert.doesNotMatch(fs.readFileSync(file).toString('latin1'),/synthetic-main|study-owner|study-group|synthetic-member/);
  }
});
test('a stalled widget, Repair or Flow read cannot queue ahead of stop or return old watts afterwards', () => {
  for (const kind of ['widget','repair','flow']) {
    const s=running();
    s.peer.enqueue(kind);
    const stale=s.peer.beginRead();
    for (let i=0;i<100;i++) s.peer.enqueue(kind);
    assert.equal(s.peer.queue.size,1);
    const stop=s.step(1000,{}, {},true);
    assert.equal(s.deliver(stop,1000).state,'verifying-release');
    assert.equal(s.peer.events.at(-1),'stop');
    assert.equal(stale(),undefined);
    assert.equal(s.peer.queue.size,0);
    assert.equal(s.step(1200).state,'released');
    s.peer.enqueue(kind);
    assert.deepEqual(s.peer.beginRead()(),{read:kind,watts:0});
  }
});
test('seeded peer faults, read contention, reply loss and recovery obey the same invariants', () => {
  const { runStudy } = require('../scripts/stream-5000-fault-study.cjs');
  const result = runStudy(256);
  assert.equal(Object.keys(result.byFault).length, 16);
  assert.equal(result.released + result.review, 256);
  assert.ok(result.droppedReplies > 0 && result.contendedStops > 0);
});
