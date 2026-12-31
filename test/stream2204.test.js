'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { LocalMonitor, localPin } = require('../.homeybuild/lib/stream5000LocalMonitor');
const { PollTimeout, PairStudy } = require('../.homeybuild/lib/streamReliability');
const { LinkedPollTiming } = require('../.homeybuild/lib/linkedPollTiming');
const { recoverySummary } = require('../.homeybuild/lib/recoveryTiming');

test('a slow last success cannot enable the short retry on an expired prior receipt', async () => {
  const pin = key => localPin('member','main','epoch',key);
  let time=100000, calls=0;
  const m=new LocalMonitor(pin('g'), async () => {
    if (++calls>1) throw new PollTimeout('main');
    const at = time;
    time += 7000;
    return {groupKey:'g', fields:{systemBatteryW:{receivedAt:at,value:0},systemSoc:{receivedAt:time,value:90}}};
  },pin,()=>time);
  await m.tick();
  for (time of [125000,145000,165000]) await m.tick();
  assert.equal(calls,3);
  time=185000; await m.tick(); assert.equal(calls,4);
});

test('after scheduler jitter, wait out the remaining retry delay without skipping a full poll',async()=>{
  const pin = key => localPin('unit','main','epoch',key);
  let time=100000, calls=0;
  const m=new LocalMonitor(pin('g'),async()=>{
    if (++calls>1) throw new PollTimeout('main');
    const point={value:0,receivedAt:time};
    return {groupKey:'g',fields:{systemSoc:point,systemBatteryW:point}};
  },pin,()=>time);
  await m.tick(); time+=10000;
  await m.tick();
  time+=19750;
  assert.equal(await m.tick(),250);
  assert.equal(calls,2);
  time+=250;await m.tick();assert.equal(calls,3);
  time+=10000; assert.equal(await m.tick(),undefined); assert.equal(calls,3);
});

const { fallbackStudy, collectionHealth } = require('../scripts/stream-soak-continuity.cjs');
test('collector clock flags stale evidence and reboots even if the saved dashboard still says running',()=>{
  const p={start:100000,last:160100,observed:2,lastSlot:1,now:180000,worker:true,supervisor:true};
  const state=patch=>collectionHealth({...p,...patch}).state;
  assert.equal(state({}),'collecting');
  assert.equal(state({worker:undefined}),'unverified');
  assert.equal(state({supervisor:false}),'process_missing');
  assert.equal(state({bootAt:160101}),'reboot_since_sample');
  assert.equal(state({now:250000}),'stale');
  assert.equal(collectionHealth({...p,now:249999}).overdue,0);
  assert.equal(collectionHealth({...p,now:250000}).overdue,1);
  assert.equal(collectionHealth({...p,now:p.start+3000*60000}).overdue,2879);
  assert.throws(()=>state({now:159999}));
  assert.throws(()=>state({lastSlot:2}));
  const end=p.start+2880*60000;
  const final=collectionHealth({...p,last:end,now:end+1,lastSlot:2880,observed:2880});
  assert.equal(final.state,'ended'); assert.equal(final.needsReview,true);
});
test('cloud fallback accounting preserves unresolved, interrupted and multi-minute episodes separately',()=>{
  const f=fallbackStudy();
  f.observe(false,true,true);f.observe(false,true,true);f.observe(true,false,true);
  f.observe(false,true,true);f.observe(false,false,true); f.observe(true,true,true);
  f.observe(false,true,true);f.breakRun();f.observe(true,true,true);
  f.observe(false,true,true);f.observe(true,true,false);f.observe(false,true,true);
  assert.deepEqual(f.report(),{samples:6,episodes:5,recovered:1,interrupted:3,extended:1,pending:1,longest:2});
});

test('zero, expiry, pre-route, clock and malformed readings are distinct at the timeout itself',()=>{
  const {BatteryHealth}=require('../.homeybuild/lib/streamReliability');
  const pin=k=>localPin('unit','main','revision',k);
  const m=new LocalMonitor(pin('g'),async()=>{throw Error('unexpected read');},pin,()=>100000);
  const point=(value,receivedAt)=>({systemBatteryW:{value,receivedAt}});
  const t=new LinkedPollTiming();
  for (const [app,remote,route,reason] of [
    [{},{},0,'missing'],[{},point(0,70000),0,'expired'],[point(10,99999),{},99999,'beforeRoute'],
    [point(1,100001),{},0,'clock'],[point(NaN,100000),{},0,'invalid']
  ]) {
    t.begin('main')(undefined,true,true);
    const e=m.fallbackEvidence(app,remote,route);assert.equal(e.reason,reason);
    t.recordFallback(()=>e);
  }
  t.begin('main')(undefined,true,true);
  t.recordFallback(()=>m.fallbackEvidence(point(NaN,100000),point(0,99999),0));
  assert.equal(t.recovery().powerFallback.cloud,1);
  assert.deepEqual(t.recovery().missingPower,{missing:1,beforeRoute:1,expired:1,clock:1,invalid:1,unknown:0});
  const data={...t.recovery(),...new BatteryHealth().recovery()};
  data.missingPower.secret='PRIVATE';
  const report=()=>recoverySummary({getLocalRecovery:()=>data});
  assert.ok(report());assert.doesNotMatch(JSON.stringify(report()),/PRIVATE/);
  data.missingPower.expired++; assert.equal(report(),null);
});
test('linked timeout distinguishes residual budget from time spent on the failed leg',t=>{
  let now=100000;t.mock.method(Date,'now',()=>now);
  const timing=new LinkedPollTiming();
  const a=timing.begin('opening');now+=5000;a('main');now+=3000;a(undefined,true,true);
  const b=timing.begin('opening');now+=500;b('main');now+=6800;b('closing');now+=700;b(undefined,true,true);
  const {timeouts}=timing.recovery();
  assert.equal(timeouts.mainUnderHalfBudget,1);assert.equal(timeouts.closingUnderSecond,1);
  assert.equal(timeouts.sharedDeadline,2);
});
test('a delayed main socket cannot issue another request once the shared linked deadline is reached',async t=>{
  const {groupReadDeadline,readLocalMonitor}=require('../.homeybuild/lib/stream5000LocalComparison');
  const {EventEmitter}=require('node:events');
  let now=100000;t.mock.method(Date,'now',()=>now);
  const signal=new AbortController().signal, sn='ES21SYNTHETIC001';
  const deadline=groupReadDeadline(signal,8000);now+=7000;
  assert.equal(groupReadDeadline(signal,8000),deadline);
  const socket=new EventEmitter();let requests=0,closed=false;
  socket.destroy=()=>{closed=true;};socket.write=()=>{requests++;};
  const run=()=>readLocalMonitor('192.168.1.10',sn,signal,()=>socket);
  const reading=run();socket.emit('connect');assert.equal(requests,1);
  now+=1000;
  socket.emit('data',Buffer.concat([Buffer.from([0,1,0,0,0,19,1,3,16]),Buffer.from(sn)]));
  assert.equal(requests,1);assert.ok(closed);
  await assert.rejects(reading,/timeout/);
  await assert.rejects(run(),/timeout/);
});

test('same-direction differences compare magnitudes for both signs without assigning truth to a source',()=>{
  const {comparePower}=require('../.homeybuild/lib/stream5000PairDiagnostics');
  const {comparisonSummary}=require('../.homeybuild/lib/streamReliability');
  const p=new PairStudy();
  let t=50000;
  for(const [a,b,skew] of [[-1200,-300,0],[-1150,-310,500],[300,840,999],[320,850,1000],[-400,400,0]]){
    t+=6000;
    p.observe(comparePower({at:t,value:a},{at:t+skew,value:b},t+skew));
  }
  const h=p.snapshot();
  assert.equal(h.sameDirection500,4);
  assert.equal(h.sameDirection500LocalLarger,2);assert.equal(h.sameDirection500CloudLarger,2);
  assert.equal(h.sameDirection500StableUnder1s,1);
  assert.ok(comparisonSummary(h));
  for (const key of ['sameDirection500StableUnder1s','sameDirection500LocalLarger'])
    assert.equal(comparisonSummary({...h,[key]:5}),undefined);
});
test('a failed source lookup cannot confirm the absence of a fallback',()=>{
  const {LocalSession}=require('../.homeybuild/lib/stream5000LocalSession');
  const pin=k=>localPin('unit','main','revision',k);
  const fail=()=>{throw Error('PRIVATE');};
  const device={homey:{app:{latestStream5000Report:fail}},getData:()=>({sn:'mock'}),getSetting:()=>true,getComparisonReadings:fail};
  const session=new LocalSession(device);
  session.monitor=new LocalMonitor(pin('g'),fail,pin,()=>100000);
  const timing=session.timing=new LinkedPollTiming();
  const vote=()=>{
    timing.begin('main')(undefined,true,true);
    session.recordFallback(0);
  };
  vote();
  assert.equal(timing.recovery().powerFallback.unknown,1);
  device.homey.app.latestStream5000Report=()=>({fields:{systemBatteryW:{receivedAt:99999,value:0}}});
  vote();
  assert.equal(timing.recovery().powerFallback.cloud,1);assert.equal(timing.recovery().socFallback.unknown,2);
  device.getComparisonReadings=()=>({systemSoc:{receivedAt:99999,value:92}});
  device.homey.app.latestStream5000Report=fail;
  vote();
  assert.equal(timing.recovery().socFallback.app,1);assert.equal(timing.recovery().powerFallback.unknown,2);
  assert.equal(timing.recovery().missingPower.missing,0);
});
