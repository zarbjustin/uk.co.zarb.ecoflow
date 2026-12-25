'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Study, FakePeer, epoch, fixed } = require('../scripts/stream-5000-fake-peer.cjs');
const { profile, blockers } = require('../scripts/stream-5000-confirmation.cjs');

test('shorter stop observations keep both member checks and the absolute exclusive deadline', async () => {
  const rows = await profile();
  assert.deepEqual(rows.map(r=>[r.linked,r.full,r.requests,r.trials,r.missed,r.latestAckMs,r.worstMs]), [
    [false,true,38,63,44,1925,8200],
    [false,false,11,63,12,1975,2800],
    [true,true,58,63,46,1850,12200],
    [true,false,21,63,28,1975,4800],
  ]);
});

test('a shorter stop observation cannot stand in for either complete eligibility observation', () => {
  const peer = new FakePeer();
  const details = { authorisedUntil:epoch+61000,membersVerified:true, memberModels:['ES21'], backupVerified:true, backupEnabled:true };
  const now = epoch+1000;
  const d = { ...fixed, mode:'discharge', stopAt:25 };
  const row = at => peer.observe(at,details);
  assert.deepEqual(blockers(d,row(epoch),row(now),now),[]);
  for (const i of [0,1]) {
    for (const [issue,extra,values] of [
      ['scope',{main:'different'}],['scope',{owner:'other'}],['scope',{role:'member'}],
      ['participants',{membersVerified:undefined}],['participants',{memberModels:['BK61']}],
      ['backup',{backupEnabled:false},{reserve:100}],['backup',{backupVerified:false}],
      ['retained',{targetAfter:10}],['selector',{}, {pointAfter:1}],
      ['authority',{authorisedUntil:epoch+60999}],['tasks',{tasksClear:false}],['ownership',{coordinatorIdle:false}],['ownership',{exclusive:false}],
      ['stop',{nativeStop:false}],['measurement',{independentWatts:undefined}],
      ['measurement',{batteryAt:0}],['measurement',{measuredAt:0}],
      ['portOutput.zero',{}, {portOutput:0}],['dischargeLimit.missing',{}, {dischargeLimit:null}],
      ['meterOutput.invalid',{}, {meterOutput:4294967295}],['availableDischarge.low',{}, {availableDischarge:99}],
    ]) {
      const pair = [row(epoch),row(now)];
      pair[i] = peer.observe(pair[i].at,{...details,...extra},values);
      assert.ok(blockers(d,...pair,now).includes(issue),issue);
    }
  }
  assert.ok(blockers(d,row(now),row(now),now).includes('timing'));
  assert.deepEqual(peer.events,[]);
});

test('no stop acknowledgement or retry survives a peer switch, session loss or late response', () => {
  for (const cause of ['peer','disconnect','timeout','lostAck','competitor','clock','partial','retained','native','meter']) {
    const s = new Study({retain:cause==='retained',nativeResumeWatts:cause==='native' ? -40 : 0});
    try {
      s.select();
      assert.equal(s.step(500).state,'observed');
      const peer = s.peer;
      const op = s.step(1000,{}, {}, true);
      const deliver = s.send(op,1010);
      assert.ok(deliver);
      if (cause==='peer') s.peer = new FakePeer();
      if (cause==='disconnect') peer.disconnect();
      if (cause==='timeout') s.pilot.tick(epoch+3000);
      deliver(cause==='timeout' ? 3000 : 1100,cause==='lostAck');
      const count = peer.events.length;
      if (cause==='lostAck') s.pilot.tick(epoch+3000);
      if (cause==='clock') s.pilot.tick(epoch+1050);
      const evidence = {competitor:{owner:'other'},partial:{physicalStop:false},meter:{measuredAt:1000}};
      s.step(3200,evidence[cause] ?? {});
      assert.equal(s.pilot.status.state,'review',cause);
      assert.equal(s.pilot.status.action,'operator-stop-required');
      assert.equal(s.pilot.status.evidence.restored,undefined);
      deliver(3500);
      assert.equal(s.pilot.stop(epoch+4000).state,'review');
      assert.equal(s.step(5000).frame,undefined);
      assert.equal(peer.events.length,count);
      assert.ok(peer.events.filter(x=>x==='stop').length<=1);
      assert.equal(peer.duplicates,0);
      assert.equal(s.journal.size,1);
      // Simulated fresh process, same unresolved journal and overlapping resources.
      const reopened = new Study({},s.journal,epoch+90000);
      assert.equal(reopened.begin().frame,undefined);
      assert.equal(s.journal.size,1);
      assert.deepEqual(reopened.peer.events,[]);
    } finally { s.journal.close(); }
  }
});

test('no charging rehearsal before the London evening window, including British Summer Time', () => {
  for (const month of [0,6]) {
    const hour = month === 6 ? 22 : 23;
    for (const [offset,expected] of [[-1,false],[0,false],[1000,true],[3530000,false]]) {
      const s = new Study({},undefined,Date.UTC(2026,month,7,hour)+offset);
      try { assert.equal(!!s.begin().frame,expected); } finally { s.journal.close(); }
    }
  }
});
