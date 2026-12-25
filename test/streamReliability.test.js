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
    lowLocalDischarge:45,longestLowRun:44,difference100:1,difference500:1,sameDirection500:1});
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
    powerLosses:2,powerReturns:2,powerMaxMs:10,socLosses:1,socReturns:1,socMaxMs:20});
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
