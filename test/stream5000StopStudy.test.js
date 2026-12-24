'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { schedule, trial, profile } = require('../scripts/stream-5000-stop-study.cjs');
const { Study, epoch, fixed } = require('../scripts/stream-5000-fake-peer.cjs');

const fast = { paired:true, setup:100, perRead:50, ack:100 };

test('only selector and target are grouped and both member checks remain intact', () => {
  const bracket = ['member.serial','member.role','member.group','member.role','member.group'];
  for (const paired of [true,false]) {
    assert.deepEqual(schedule(paired), [...bracket,'main.serial','main.role','main.group','main.version',
      ...(paired ? ['main.pair','main.pair'] : ['main.point','main.target','main.target','main.point']),
      'main.version','main.role','main.group',...bracket]);
  }
});

test('cost grid distinguishes stop withheld from late reply without assuming the next latency', () => {
  assert.deepEqual(profile().map(r=>[r.requests,r.replyMargin,r.trials,r.missed,r.skipped,r.uncertain,
    r.deferred,r.latestAckMs,r.worstProjectedMs]), [
    [21,0,63,28,27,1,0,1975,4800],
    [19,0,63,27,24,3,0,1925,4400],
    [21,300,63,30,30,0,3,1975,4800],
    [19,300,63,30,30,0,6,1825,4400],
  ]);
});

test('acknowledgement must precede the same absolute deadline on either path', () => {
  for (const [paired, count] of [[true,19],[false,21]]) {
    const timing = { paired, setup:100, perRead:85 };
    const remaining = 2000-100-85*count;
    const good = trial({ ...timing, ack:remaining-1 });
    assert.equal(good.accepted,true);
    assert.equal(good.projected,1999);
    const late = trial({ ...timing, ack:remaining });
    assert.equal(late.sent,1);
    assert.equal(late.projected,2000);
    assert.equal(late.action,'operator-stop-required');
    const withheld = trial({ ...timing, ack:1, replyMargin:remaining });
    assert.equal(withheld.deferred,true);
    assert.equal(withheld.sent,0);
    assert.equal(withheld.action,'operator-stop-required');
    // Misjudging the margin never extends the deadline.
    assert.equal(trial({ ...timing, ack:remaining, replyMargin:remaining-1 }).action,'operator-stop-required');
  }
  let calls = 0;
  const slow = trial({ ...fast, perRead:100 }, row => { calls++; return row; });
  assert.equal(slow.sent,0);
  assert.equal(calls,18);
  assert.equal(slow.action,'operator-stop-required');
});

test('all response positions fail closed on lost, replayed, conflicting or truncated replies', () => {
  for (const paired of [false,true]) {
    for (const [index,key] of schedule(paired).entries()) {
      const faults = [() => undefined, r=>({ ...r, pin:'relinked' }), r=>({ ...r, index:index-1 }),
        r=>({ ...r, key:'different' }), r=>({ ...r, values:[] }), r=>({ ...r, values:[null,...r.values.slice(1)] })];
      if (key === 'main.pair') faults.push(r=>({ ...r, values:[1] }),r=>({ ...r, values:[1,99] }),
        r=>({ ...r, values:[0,100] }),r=>({ ...r, values:[1,100,0] }),r=>({ ...r, values:[1,'100'] }));
      for (const fault of faults) {
        const row = trial({ ...fast, paired }, r=>r.index === index ? fault(r) : r);
        assert.equal(row.reads,index+1);
        assert.equal(row.sent,0);
        assert.equal(row.action,'operator-stop-required');
      }
    }
  }
});

test('missing or invalid timing never defaults to a fast response', () => {
  for (const bad of [{ paired:0 },{ perRead:0 },{ perRead:0.5 },{ setup:-1 },{ ack:0 },{ ack:NaN },
    { replyMargin:null },{ replyMargin:Infinity },{ setup:undefined }]) {
    assert.throws(()=>trial({ ...fast, ...bad }),/plan|timing/);
  }
});

function study(options, run) {
  const s = new Study(options);
  try { run(s); } finally { s.journal.close(); }
}

function refused(s) {
  assert.equal(s.pilot.status.state,'review');
  assert.equal(s.pilot.status.action,'operator-stop-required');
  assert.equal(s.pilot.status.evidence.restored,undefined);
  assert.equal(s.journal.size,1);
  assert.equal(s.step(12000).frame,undefined);
  assert.equal(new Study({},s.journal,epoch+90000).begin().frame,undefined);
  assert.equal(s.peer.events.filter(e=>e==='stop').length <= 1,true);
  assert.equal(s.peer.duplicates,0);
}

test('neither zero reading may predate the attested native return, even by 1 ms', () => {
  for (const [device, meter, released] of [[999,1000,false],[1000,999,false],[999,999,false],
    [1000,1000,true],[1001,1001,true]]) study({},s=>{
    s.select();
    s.step(500);
    s.deliver(s.step(800,{},{},true),800);
    const status = s.step(1200,{ at:epoch+900, last:epoch+1100, measuredAt:epoch+meter,
      batteryAt:epoch+device, restoredAt:epoch+1000 });
    if (!released) return refused(s);
    assert.equal(status.state,'released');
    assert.equal(status.evidence.independentRecovery,undefined);
    assert.equal(s.journal.size,0);
  });
});

const native = (ms,patch={}) => ({
  nativeEvidence:{ id:'native-observer', source:'native', at:epoch+ms, owner:'ecoflow',
    ownershipEpoch:ms === 0 ? 'before' : 'returned', mode:'custom', tasks:'revision1', reserve:20,
    stopAvailable:true, independentAccess:true, main:'synthetic-main', members:['synthetic-member'], group:'study-group', ...patch },
});
const strict = (samples = [[1000,0],[1500,0]]) => ({
  independentRecovery:true,
  meterTrace:[[0,0],[100,0],[200,0],[500,100],...samples].map(([ms,watts])=>({ at:epoch+ms, watts })),
});

function stopped(s, initial = native(0)) {
  s.deliver(s.begin(fixed,initial),0);
  s.deliver(s.step(100),100);
  s.deliver(s.step(200),200);
  assert.equal(s.step(500).state,'observed');
  const reply = s.deliver(s.step(800,{},{},true),800);
  assert.equal(reply.state,'verifying-release');
  assert.equal(s.journal.size,1);
  assert.equal(reply.evidence.restored,undefined);
}

test('strict preflight requires a distinct native source, scripted battery meter and independent stop access', () => {
  for (const patch of [{ source:'cloud' },{ group:'other' },{ main:'other' },{ owner:'another' },
    { members:['relinked'] },{ members:{ 0:'synthetic-member' } },{ members:undefined },{ id:'SYNTHETIC-MAIN' },{ id:'independent-test-meter' },{ at:epoch+1 },{ ownershipEpoch:'' },
    { reserve:21 },{ mode:'' },{ tasks:null },{ independentAccess:false },{ stopAvailable:false }]) {
    study(strict(),s=>{
      assert.equal(s.begin(fixed,native(0,patch)).reason,'missing-independent-baseline');
      assert.equal(s.journal.size,0);
    });
  }
  study({ independentRecovery:true },s=>{
    assert.equal(s.begin(fixed,{ ...native(0), scriptedMeter:true }).frame,undefined);
    assert.equal(s.journal.size,0);
  });
  study(strict(),s=>assert.equal(s.begin().frame,undefined));
});

test('independent recovery requires two fresh matching observations 500 ms apart in one new interval', () => {
  study(strict(),s=>{
    stopped(s);
    assert.equal(s.step(1000,native(1000)).state,'verifying-release');
    assert.equal(s.journal.size,1);
    const result = s.step(1500,native(1500));
    assert.equal(result.state,'released');
    assert.equal(result.evidence.independentRecovery,true);
    assert.equal(s.journal.size,0);
  });
  study(strict([[1000,0],[1499,0]]),s=>{
    stopped(s);
    s.step(1000,native(1000));
    s.step(1499,native(1499));
    refused(s);
  });
});

test('native drift, reused proof, conflicting tasks and simulated meter substitution block release', () => {
  for (const extra of [{}, ...[{ id:'replacement' },{ members:[] },{ mode:'other' },{ tasks:'revision2' },{ reserve:21 },
    { owner:'other' },{ ownershipEpoch:'before' },{ ownershipEpoch:'changed-again' },{ at:epoch+1000 },
    { independentAccess:false },{ stopAvailable:false }].map(p=>native(1500,p)),
    { ...native(1500), tasksClear:false },{ ...native(1500), target:100, targetAfter:100 },
    { ...native(1500), meterId:'replacement' },{ ...native(1500), independentWatts:0 },
    { ...native(1500), members:['new-member'] }]) study(strict(),s=>{
    stopped(s);
    s.step(1000,native(1000));
    s.step(1500,extra);
    refused(s);
  });
  study(strict(),s=>{
    const first = native(0);
    stopped(s,first);
    first.nativeEvidence.mode = 'other';
    s.step(1000,native(1000,{ mode:'other' }));
    refused(s);
  });
});

test('the original acknowledgement anchors recovery even after a valid first witness', () => {
  for (const ms of [10800,10801]) study(strict([[1000,0],[ms,0]]),s=>{
    stopped(s);
    s.step(1000,native(1000));
    s.step(ms,native(ms));
    if (ms === 10801) return refused(s);
    assert.equal(s.pilot.status.state,'released');
  });
});

test('no second sample, nonzero native activity and loss of transport leave recovery unresolved', () => {
  for (const opts of [strict([[1000,0]]), strict([[1000,0],[1500,-1]]), { ...strict(), nativeResumeWatts:30 }]) {
    study(opts,s=>{
      stopped(s);
      s.step(1000,native(1000));
      s.step(1500,native(1500));
      refused(s);
    });
  }
  study(strict(),s=>{
    stopped(s);
    s.step(1000,native(1000));
    s.peer.disconnect();
    s.pilot.channelLost();
    s.step(1500,native(1500));
    refused(s);
  });
});

function reports() {
  return [1100,1600].map(ms=>({
    native:{ ...native(ms).nativeEvidence, stopConfirmed:true },
    meter:{ kind:'battery', id:'independent-test-meter', group:'study-group', at:epoch+ms,
      watts:0, independentAccess:true },
    point:0, target:0,
  }));
}

test('after a lost stop reply, independent reports can inform review but cannot unlock the journal', () => {
  study(strict(),s=>{
    assert.equal(s.pilot.auditRecovery(reports(),epoch+1700),'unavailable');
    s.deliver(s.begin(fixed,native(0)),0);
    s.deliver(s.step(100),100);
    s.deliver(s.step(200),200);
    assert.equal(s.step(500).state,'observed');
    const op = s.step(800,{},{},true);
    s.deliver(op,800,true);
    s.peer.disconnect();
    s.pilot.channelLost();
    const status = s.pilot.status;
    const events = [...s.peer.events];
    // No peer read is possible or permitted on this evidence path.
    s.peer.observe = () => { throw Error('unexpected-read'); };
    assert.equal(s.pilot.auditRecovery(reports(),epoch+1700),'consistent-review-required');
    assert.equal(s.pilot.auditRecovery(reports(),epoch+6100),'unconfirmed');
    assert.equal(s.pilot.auditRecovery(reports(),epoch+1599),'unconfirmed');
    assert.equal(s.pilot.auditRecovery([reports()[0]],epoch+1700),'unconfirmed');
    for (const invalidate of [
      rows=>{rows[1].native.independentAccess=false;}, rows=>{rows[1].native.stopAvailable=false;},
      rows=>{rows[1].native.ownershipEpoch='later';}, rows=>{rows[1].native.mode='eco';},
      rows=>{rows[1].meter.watts=42;}, rows=>{rows[1].native.group=rows[1].meter.group='other';},
      rows=>{rows[0].meter.watts='0';}, rows=>{rows[0].meter.id=rows[0].native.id;},
      rows=>{rows[1].meter.independentAccess=false;}, rows=>{rows[1].meter.at=epoch+1599;},
      rows=>{rows[0].native.at=epoch+800;}, rows=>{rows[0].meter.at=epoch+1101;},
      rows=>{rows[1].native.stopConfirmed=false;}, rows=>{rows[1].native.reserve=0;},
      rows=>{rows[1].native.tasks='new-tasks';}, rows=>{rows[1].meter.kind='grid';},
      rows=>{rows[1].target=100;}, rows=>{delete rows[1].target;}, rows=>{rows[1].point=1;},
      rows=>{rows[1].native.members=['relinked'];}, rows=>{delete rows[1].native.members;},
      rows=>{delete rows[0];}, rows=>{rows.reverse();}, rows=>{rows[1]=rows[0];},
    ]) {
      const rows = reports();
      invalidate(rows);
      assert.equal(s.pilot.auditRecovery(rows,epoch+1700),'unconfirmed');
    }
    assert.deepEqual(s.pilot.status,status);
    assert.deepEqual(s.peer.events,events);
    assert.equal(s.journal.size,1);
    assert.equal(s.pilot.stop(epoch+1900).action,'operator-stop-required');
    assert.equal(new Study({},s.journal,epoch+90000).begin().frame,undefined);
  });
});

test('a failed release record cannot report recovery or free the disputed claim', () => {
  study(strict(),s=>{
    stopped(s);
    assert.equal(s.step(1000,native(1000)).state,'verifying-release');
    const advance = s.journal.advance.bind(s.journal);
    s.journal.advance = (key,phase,watts) => {
      if (phase === 'released') throw Error('persistence-fault');
      return advance(key,phase,watts);
    };
    const result = s.step(1500,native(1500));
    assert.equal(result.reason,'journal');
    refused(s);
    assert.equal(result.evidence.independentRecovery,undefined);
  });
});

test('restart between independent observations cannot acquire, replay or reuse the first observation',()=>{
  study(strict(),s=>{
    stopped(s);
    assert.equal(s.step(1000,native(1000)).state,'verifying-release');
    const initial=[...s.peer.events];
    const resumed=new Study(strict(),s.journal,epoch+2000);
    assert.equal(resumed.begin(fixed,native(2000)).frame,undefined);
    assert.equal(resumed.step(1500,native(3500)).frame,undefined);
    assert.equal(resumed.pilot.status.evidence.restored,undefined);
    assert.deepEqual(resumed.peer.events,[]);
    assert.deepEqual(s.peer.events,initial);
    assert.equal(s.journal.size,1);
  });
});

test('a second observer cannot clear a late task, controller change or retained target after the first witness',()=>{
  for(const [extra,values] of [
    [{reserveIdle:false},{}],[{coordinatorIdle:false},{}],[{exclusive:false},{}],
    [{targetAfter:100},{}],[{target:100,targetAfter:100},{}],[{session:'next'},{}],
    [{},{pointAfter:1}],[{},{battery:1}],[{},{faults:1}],[{},{connection:'offGrid'}],
  ])study(strict(),s=>{
    stopped(s);
    assert.equal(s.step(1000,native(1000)).state,'verifying-release');
    s.step(1500,{...native(1500),...extra},values);
    refused(s);
  });
});
