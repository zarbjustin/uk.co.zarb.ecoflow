'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BatteryHealth, PairStudy, reliabilitySummary, meterCondition } = require('../.homeybuild/lib/streamReliability');
const { comparePower, DirectionAlert } = require('../.homeybuild/lib/stream5000PairDiagnostics');
const { ContinuityStudy } = require('../.homeybuild/lib/stream5000Continuity');
const { LocalMonitor, localPin } = require('../.homeybuild/lib/stream5000LocalMonitor');
const { dualCtEnergyRecoverySnapshot } = require('../.homeybuild/lib/dualCtRecoveryDiagnostics');

const pair = (at, local, cloud, gap=0) =>
  comparePower({at,value:local},{at:at+gap,value:cloud},at+Math.max(0,gap));

test('one-sided low readings and a large same-direction event stay distinct and have no control effect',()=>{
  const study=new PairStudy();
  const alert=new DirectionAlert();
  for(let i=1;i<=44;i++) {
    const p=pair(i*10000,-16,23,500);
    study.observe(p);
    study.observe(p);
    study.observe({...p,cloudAt:p.cloudAt+1});
  }
  const a=pair(450000,2600,3900,700);
  study.observe(a);
  assert.equal(alert.update(a.localAt,a),false);
  study.observe(pair(460000,-31,31));
  study.observe(pair(470000,31,-31));
  study.observe(pair(480000,-32,31));
  study.observe(pair(490000,0,12));
  assert.deepEqual(study.snapshot(),{paired:49,same:1,oneIdle:1,lowOpposite:46,opposite:1,
    oppositeAfterStep:0,oppositeWithoutStep:1,oppositeUnanchored:0,oppositePersistedNext:0,
    oppositeReversedNext:0,oppositeResolvedNext:0,oppositeIndeterminateNext:1,oppositeInterrupted:0,
    lowLocalDischarge:45,longestLowRun:44,difference100:1,difference500:1,sameDirection500:1,
    repeatedCloseLocalLarger:0,repeatedCloseCloudLarger:0,
    sameDirection500LocalLarger:0,sameDirection500CloudLarger:1,sameDirection500StableUnder1s:0,
    pairedLocalLater:0,pairedCloudLater:45,pairedSimultaneous:4,
    resolvedSingle:1,resolvedDouble:0,cutShort:0,sustainedRuns:0,
    pairedUnder1s:49,paired1To2s:0,paired2To5s:0,
    difference500Under1s:1,difference500At1To2s:0,difference500At2To5s:0,
    difference500LocalLater:0,difference500CloudLater:1,difference500Simultaneous:0,
    stepLocalOnly:0,stepCloudOnly:0,stepBoth:1,
    difference500AfterStep:1,difference500WithoutStep:0,difference500Unanchored:0,longestDifference500Run:1,
    difference500NextUnder100:1,difference500Next100To499:0,difference500Next500:0,difference500Interrupted:0});
});

test('receipt reuse, a 20 s gap and an explicit interruption cannot extend a low-power run',()=>{
  const s=new PairStudy();
  s.observe(pair(10000,-8,14));
  s.observe(pair(30000,-8,14));
  s.interrupt();
  s.observe(pair(40000,-8,14));
  s.observe(pair(40500,-8,14,-500));
  assert.equal(s.snapshot().longestLowRun,1);
  assert.equal(s.snapshot().paired,3);
});

test('late or mismatched callbacks invalidate a partial Flow vote',()=>{
  for(const stale of [a=>a.update(9000),a=>a.update(12000,pair(13000,20,-20))]){
    const a=new DirectionAlert();
    assert.equal(a.update(10000,pair(10000,20,-20)),false);
    assert.equal(stale(a),false);
    assert.equal(a.update(20000,pair(20000,20,-20)),false);
    assert.equal(a.update(30000,pair(30000,20,-20)),true);
  }
});

test('separate partial returns, startup absence and clock discontinuities are counted per field',()=>{
  const h=new BatteryHealth();
  h.update(10,false,false);
  h.update(20,true,true);
  h.update(30,false,false);
  h.update(40,true,false);
  h.update(50,false,true);
  h.update(60,true,true);
  const snap=h.snapshot();
  assert.deepEqual(snap,{bothMissing:2,healthy:2,powerMissingOnly:1,socMissingOnly:1,clockBreaks:0,
    powerLosses:2,powerReturns:2,powerMaxMs:10,socLosses:1,socReturns:1,socMaxMs:20,
    timeoutOpening:0,timeoutMain:0,timeoutClosing:0,timeoutUnattributed:0,
    discoveryFailures:0,busyFailures:0,timeoutFailures:0,readFailures:0,emptyReplies:0,batteryFieldsAbsent:2});
  snap.healthy=99;
  h.update(70,false,false);
  h.update(69,false,false);
  h.update(70,true,true);
  h.update(80,true,true);
  assert.equal(h.snapshot().clockBreaks,2);
  assert.equal(h.snapshot().powerReturns,2);
  assert.equal(h.snapshot().healthy,3);
});

test('a grid-only poll does not recover local battery fields, and support reads cannot poll',async()=>{
  let now=10000, calls=0;
  const pin=key=>localPin('test','test','test',key);
  const m=new LocalMonitor(pin('group'),async()=>{
    calls++;
    if(calls===2)throw Error('timeout');
    const at=value=>({value,receivedAt:now});
    const fields={systemGridW:at(0)};
    if(calls!==3) fields.systemBatteryW=at(0);
    if(calls===1||calls>=5) fields.systemSoc=at(0);
    return {groupKey:'group',fields};
  },pin,()=>now);
  for(const at of [10000,20000,30000,40000,50000]){
    now=at;await m.tick();
    for(let j=0;j<100;j++)m.healthSnapshot();
  }
  assert.equal(calls,4);
  assert.equal(m.view({}).health.recoveries,1);
  assert.equal(m.healthSnapshot().bothMissing,2);
  assert.equal(m.healthSnapshot().powerReturns,1);
  assert.equal(m.healthSnapshot().socReturns,0);
  now=60000;await m.tick();
  assert.equal(m.healthSnapshot().socReturns,1);
  assert.equal(m.healthSnapshot().socMaxMs,40000);
  m.stop();
  assert.equal(m.healthSnapshot(),undefined);
});

test('support projection restricts fields and rejects malformed and throwing sources',()=>{
  const body={...new PairStudy().snapshot(),...new BatteryHealth().snapshot()};
  const project=raw=>reliabilitySummary({getBatteryReliability:()=>raw});
  assert.deepEqual(project({...body,serial:'private',url:'private'}),body);
  for(const bad of [NaN,-1,'1',Infinity,1.2,undefined])assert.equal(project({...body,paired:bad}),null);
  assert.equal(reliabilitySummary({getBatteryReliability(){throw Error('private');}}),null);
});

test('meter availability, missing power, relay display and direct CT1 have separate meanings',()=>{
  assert.equal(meterCondition(null,true,'direct_ct1_active'),'unknown');
  assert.equal(meterCondition(false,true,'direct_ct1_active'),'unavailable');
  assert.equal(meterCondition(true,false,'direct_ct1_active'),'no_watts');
  assert.equal(meterCondition(true,true,'direct_ct1_active'),'direct');
  for(const origin of ['displaying_linked_watts','phase_relay_available']){
    assert.equal(meterCondition(true,true,origin),'relay');
  }
  for(const origin of ['eligible_awaiting_display','direct_ct1_unavailable','active',null]){
    assert.equal(meterCondition(true,true,origin),'unverified');
  }
  const data={mode:'single_phase',availability:true,numericPower:true,linkedPowerStatus:'direct_ct1_active'};
  const row=dualCtEnergyRecoverySnapshot({...data,active:true,condition:'anything'});
  assert.equal(dualCtEnergyRecoverySnapshot(row).condition,'direct');
  assert.equal(dualCtEnergyRecoverySnapshot(data).condition,'unverified');
  assert.equal(dualCtEnergyRecoverySnapshot({...data,mode:'three_phase_community'}).condition,undefined);
});

test('directional charge and discharge residuals require equal windows, with no interpolation or netting',()=>{
  const c=new ContinuityStudy();
  const step=(at,value,input,output,offset=0)=>c.sample(at+offset,{receivedAt:at,value},
    {generation:1,skipped:0,failures:0,gaps:0,lastAt:at+offset,coveredMs:at+offset,
      chargedWh:input,dischargedWh:output});
  step(10000,0,0,0);
  assert.equal(c.reconciliation().chargeResidualWh,null);
  step(20000,720,1,0);
  step(30000,-360,1,2);
  step(40000,360,2,2,500);
  c.sample(50000);
  step(60000,120,5,3);
  assert.deepEqual(c.reconciliation(),{alignedIntervals:2,alignedMs:20000,offsetIntervals:1,
    chargeResidualWh:1,dischargeResidualWh:-1});
});

test('receipt skew partitions accepted comparisons once, including zero, both orders and exact thresholds', () => {
  const study = new PairStudy();
  for (const [i, skew] of [0, 999, -1000, 1999, -2000, 4999].entries()) {
    const observation = pair(20000 + 10000 * i, 700, i % 2 ? 201 : 200, skew);
    study.observe(observation);
    study.observe(observation);
    study.observe({...observation, cloudAt: observation.cloudAt + 1});
  }
  const s = study.snapshot();
  assert.equal(s.paired, 6);
  assert.equal(s.difference500, 3);
  assert.equal(s.pairedUnder1s, 2);
  assert.equal(s.paired1To2s, 2);
  assert.equal(s.paired2To5s, 2);
  assert.equal(s.difference500Under1s, 1);
  assert.equal(s.difference500At1To2s, 1);
  assert.equal(s.difference500At2To5s, 1);
  assert.equal(s.difference500LocalLater, 2);
  assert.equal(s.difference500CloudLater, 0);
  assert.equal(s.difference500Simultaneous, 1);
  assert.equal(pair(20000, 700, 200, 5000), undefined);
  study.observe(pair(90000, -510, 10, 2001));
  assert.equal(study.snapshot().difference500CloudLater, 1);
  assert.equal(study.snapshot().difference500At2To5s, 2);
});

test('clock correction during a poll cannot be classified as a battery outage followed by recovery',async()=>{
  let now=100000, call=0;
  const pin=key=>localPin('test','test','test',key);
  const m=new LocalMonitor(pin('group'),async()=>{
    if(++call===2) now-=3000;
    return {groupKey:'group',fields:{systemBatteryW:{value:0,receivedAt:now},systemSoc:{value:0,receivedAt:now}}};
  },pin,()=>now);
  await m.tick(); now+=10000; await m.tick();
  assert.equal(m.batteryPoint(),undefined);
  now+=10000; await m.tick();
  const s=m.healthSnapshot();
  assert.equal(s.clockBreaks,1);
  assert.equal(s.powerLosses,0);
  assert.equal(s.socReturns,0);
  assert.equal(s.healthy,2);
  assert.equal(m.batteryPoint().value,0);
});

test('local poll outcome counters separate backoff, busy, discovery, timeout, empty and partial replies', async () => {
  let now=100000, call=0;
  const pin=key=>localPin('test','test','test',key);
  const m=new LocalMonitor(pin('group'),async()=>{
    const value={value:0,receivedAt:now};
    const reason=[null,'discovery','busy','timeout','PRIVATE_DETAIL'][call++];
    if(reason)throw Error(reason);
    return {groupKey:'group', fields: call===6 ? {} : call===7 ? {systemGridW:value} :
      call===8 ? {systemSoc:value} : {systemSoc:value,systemBatteryW:value}};
  },pin,()=>now);
  for(let i=0;i<9;i++) {
    await m.tick();
    for(let j=0;j<3;j++){await m.tick();m.healthSnapshot();}
    now+=60000;
  }
  const s=m.healthSnapshot();
  assert.equal(call,9);
  assert.deepEqual([s.discoveryFailures,s.busyFailures,s.timeoutFailures,s.readFailures,s.emptyReplies],[1,1,1,1,1]);
  assert.equal(s.batteryFieldsAbsent,1);
  assert.equal(s.powerReturns,1);
  assert.equal(s.socReturns,1);
  assert.equal(s.socMissingOnly,0);
  assert.equal(s.powerMissingOnly,1);
  assert.equal(s.healthy,2);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_DETAIL/);
});

test('last CT1 gap is anonymous, age-bounded and never attributed to community three-phase',()=>{
  const project=(gap,mode='single_phase')=>dualCtEnergyRecoverySnapshot({mode,lastPowerGap:gap});
  const good={reason:'sample_expired',ageSec:0};
  assert.deepEqual(project({...good,host:'PRIVATE'}).lastPowerGap,good);
  for(const bad of [{...good,ageSec:-1},{...good,ageSec:Infinity},{...good,reason:'PRIVATE'},null]) {
    assert.equal(project(bad).lastPowerGap,undefined);
  }
  assert.equal(project(good,'three_phase_community').lastPowerGap,undefined);
});

test('a clock step during a failed Modbus read permits an immediate poll without a false outage', async () => {
  let now = 100000, count = 0;
  const pin = key => localPin('test', 'test', 'test', key);
  const monitor = new LocalMonitor(pin('group'), async () => {
    count++;
    if (count === 2) {
      now -= 60000;
      throw Error('timeout');
    }
    return { groupKey: 'group', fields: { systemBatteryW: { value: 20, receivedAt: now }, systemSoc: { value: 10, receivedAt: now } } };
  }, pin, () => now);
  await monitor.tick();
  now += 10000;
  await monitor.tick();
  await monitor.tick();
  const health = monitor.healthSnapshot();
  assert.equal(count, 3);
  assert.equal(health.healthy, 2);
  assert.equal(health.clockBreaks, 1);
  assert.equal(health.timeoutFailures, 0);
  assert.equal(health.powerLosses, 0);
  assert.equal(health.powerReturns, 0);
});

test('500 W comparisons distinguish a step from repeated differences and missing predecessors', () => {
  const study = new PairStudy();
  const sample = (t, l, c) => study.observe(pair(t, l, c));
  sample(10000, 100, 600); // No ordered predecessor.
  sample(20000, 600, 1100); // Exact step on both sides.
  sample(20000, 100, 3000); // Repeated time must not change the baseline.
  sample(30000, 600, 1100);
  sample(40000, 1100, 1100); // Run ends.
  sample(50000, 1100, 1600); // Cloud changes alone.
  study.interrupt();
  sample(51000, 1100, 1600);
  sample(71000, 1100, 1600); // Lifetime boundary.
  sample(72000, 1100, 1600);
  const s = study.snapshot();
  assert.equal(s.paired, 8);
  assert.equal(s.difference500, 7);
  assert.equal(s.difference500Unanchored, 3);
  assert.equal(s.difference500AfterStep, 2);
  assert.equal(s.difference500WithoutStep, 2);
  assert.equal(s.longestDifference500Run, 3);
  assert.equal(s.difference500, s.difference500Unanchored + s.difference500AfterStep + s.difference500WithoutStep);
  assert.doesNotMatch(JSON.stringify(s), /1100|1600|72000/);
});

test('large Modbus differences are reviewed only on the next independent timely pair', () => {
  const study = new PairStudy();
  const add = (time, difference) => study.observe(pair(time, 100, 100 + difference));
  add(10000, 500);
  add(10000, 0); // No new local reading.
  add(20000, 500);
  add(30000, 100);
  add(40000, 500);
  add(50000, 99);
  add(60000, 501);
  study.interrupt();
  add(70000, 5);
  add(80000, 500);
  add(100000, 0); // Receipt lifetime elapsed.
  add(110000, 500); // No next receipt yet.
  const stats = study.snapshot();
  assert.equal(stats.difference500, 6);
  assert.equal(stats.difference500NextUnder100, 1);
  assert.equal(stats.difference500Next100To499, 1);
  assert.equal(stats.difference500Next500, 1);
  assert.equal(stats.difference500Interrupted, 2);
});

test('support session ordinals are all-or-nothing, nonnegative integers and contain no route identity', () => {
  const body={...new PairStudy().snapshot(),...new BatteryHealth().snapshot()};
  const project=extra=>reliabilitySummary({getBatteryReliability:()=>({...body,...extra})});
  assert.deepEqual(project({monitorSession:2,deliverySession:1,secret:'PRIVATE'}),{...body,monitorSession:2,deliverySession:1});
  for (const x of [NaN,Infinity,-1,null,undefined,0.5,'PRIVATE']) {
    assert.equal(project({monitorSession:x,deliverySession:1}),null);
    assert.equal(project({monitorSession:2,deliverySession:x}),null);
  }
});

test('an extra cloud receipt inside overlapping poll windows cannot become a second independent pair', () => {
  const study = new PairStudy();
  study.observe(pair(10000, 400, -250));
  study.observe(pair(10000, 400, -260, 4999));
  study.observe(pair(19900, 400, -260, -4901));
  assert.equal(study.snapshot().paired, 1);
  assert.equal(study.snapshot().difference500Next500, 0);
  study.observe(pair(19900, 400, 400, 10));
  assert.equal(study.snapshot().paired, 2);
  assert.equal(study.snapshot().opposite, 1);
  assert.equal(study.snapshot().difference500NextUnder100, 1);
});

test('opposing power is attributed to a step only with a predecessor, and direction reversals stay distinct',()=>{
  const study=new PairStudy();
  const add=(t,a,b)=>study.observe(pair(t,a,b));
  add(10000,260,-260);
  add(20000,260,-260);
  add(30000,-240,240); // Exactly 500 W on both legs.
  add(40000,-90,-130);
  add(50000,600,-40);
  add(60000,0,0);
  add(70000,90,-600);
  add(90000,90,-600);
  study.interrupt();
  study.interrupt();
  const s=study.snapshot();
  assert.equal(s.opposite,6);
  assert.equal(s.oppositeAfterStep,3);
  assert.equal(s.oppositeWithoutStep,1);
  assert.equal(s.oppositeUnanchored,2);
  assert.equal(s.oppositePersistedNext,1);
  assert.equal(s.oppositeReversedNext,1);
  assert.equal(s.oppositeResolvedNext,1);
  assert.equal(s.oppositeIndeterminateNext,1);
  assert.equal(s.oppositeInterrupted,2);
});

test('idle, one idle and low opposing power cannot confirm agreement after a disagreement',()=>{
  for (const [a,b] of [[5,-5],[0,300],[-31,31]]) {
    const study=new PairStudy();
    study.observe(pair(10000,60,-80));
    study.observe(pair(20000,a,b));
    assert.equal(study.snapshot().oppositeResolvedNext,0);
    assert.equal(study.snapshot().oppositeIndeterminateNext,1);
  }
});

test('an extra cloud refresh cannot extend the lifetime of a previous independent comparison',()=>{
  const study=new PairStudy();
  study.observe(pair(10000,360,-370,-2000));
  study.observe(pair(10000,360,-380,4999));
  study.observe(pair(26000,360,-390,2000)); // 20 s from the original cloud receipt
  const s=study.snapshot();
  assert.equal(s.paired,2);
  assert.equal(s.oppositeInterrupted,1);
  assert.equal(s.oppositePersistedNext,0);
  assert.equal(s.difference500Interrupted,1);
});
