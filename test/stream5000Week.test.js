'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {monitoringView}=require('../.homeybuild/lib/stream5000LocalMonitor');
const {ContinuityStudy}=require('../.homeybuild/lib/stream5000Continuity');

test('seven simulated days of sparse updates, finite signed fallback and reconnects',()=>{
  let seed=42;
  function pick(list){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return list[Math.floor(seed/4294967296*list.length)];
  }
  const coverage={local:0,app:0,cloud:0,unknown:0,zero:0,paired:0,reconnecting:0};
  const sources=['local','app','cloud'];
  const offline=[0,0,0], samples=[{},{},{}];
  let resetAt=0;
  for(let i=0;i<60480;i++){
    const now=1000000+i*10000;
    if(i%197===0)resetAt=now;
    const expected=[];
    for(const [j,source] of sources.entries()){
      if(i>=offline[j]){
        if(pick([0,1,2,3,4,5,6,7])===0)offline[j]=i+pick([2,3,5,8]);
        else {
          const age=pick([-1,0,4999,5000,10000,19999,20000,29999,30000]);
          const value=pick([-90,0,15,NaN,Infinity,0,100,-200]);
          samples[j]=age<0?{}:{systemBatteryW:{value,receivedAt:now-age}};
        }
      }
      const s=samples[j].systemBatteryW;
      if(s&&Number.isFinite(s.value)&&now>=s.receivedAt&&now-s.receivedAt<(j===0?20000:30000))
        expected.push({...s,source});
    }
    const v=monitoringView({...samples[0],systemLoadW:{value:500,receivedAt:now}},samples[1],samples[2],'ready',now,undefined,false,resetAt);
    const [primary,remote]=expected;
    assert.equal(v.readings.systemBatteryW?.value,primary?.value);
    assert.equal(v.readings.systemBatteryW?.source,primary?.source);
    assert.equal(v.readings.systemLoadW,undefined);
    coverage[primary?.source??'unknown']++;
    if(primary?.value===0)coverage.zero++;
    const paired=primary?.source==='local'&&remote&&primary.receivedAt>resetAt&&Math.abs(primary.receivedAt-remote.receivedAt)<=10000;
    assert.equal(v.differenceW,paired?primary.value-remote.value:null);
    if(paired)coverage.paired++;
    if(v.timing==='reconnecting')coverage.reconnecting++;
  }
  for(const count of Object.values(coverage))assert.ok(count>0);
});

test('week of 10-second counter comparisons with 14 missing intervals, no inference over gaps',()=>{
  const study=new ContinuityStudy();
  const totals={lastAt:0,chargedWh:60,dischargedWh:20,coveredMs:0,generation:1,failures:0,gaps:0,skipped:0};
  const start=100000;
  for(let i=0;i<=60480;i++){
    totals.lastAt=start+i*10000;
    if(i){totals.coveredMs+=10000;totals.chargedWh++;}
    if(i%8640===300)continue;
    const ref={...totals};
    study.sample(totals.lastAt,{value:360,receivedAt:totals.lastAt},ref);
    assert.deepEqual(ref,totals);
  }
  const report=study.summary();
  assert.equal(report.localInWh,60466);
  assert.equal(report.homeyInWh,60466);
  assert.equal(report.localOutWh,0);
  assert.equal(report.pairedMs,604660000);
});
