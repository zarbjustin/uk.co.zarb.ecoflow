'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reviewWindow } = require('../scripts/stream-supplier-review.cjs');
const id = 'PRIVATE_DEVICE';
const hour = 3600000;
function day(date, from, hours, total, period, peer = 0, key = 'imported') {
  const devices = { [key]: { [id]: { period,total }, other:{ period:peer } } };
  const subReports = {};
  for(let i=0;i<hours;i++) {
    subReports[new Date(Date.parse(from)+hour*i).toISOString()] =
      { electricity:{ [key+'Period']:(period+peer)/hours } };
  }
  return { date, electricity:{devices,[key+'Period']:period+peer},subReports };
}
const ref = (date, count, kwh) => ({ date, expected:count, count, unit:'kWh', complete:true, kwh });
function fixture(key='imported') {
  return { startDate:'2026-12-19', dayCount:2, asOf:Date.parse('2026-12-21T00:00Z'), direction:key,
    deviceId:id, sameProperty:true, supplier:{kind:key==='imported'?'electricity':'export',days:{
      '2026-12-19':ref('2026-12-19',48,10), '2026-12-20':ref('2026-12-20',48,30) }},
    reports:[
      day('2026-12-18','2026-12-18',24,123,1,0,key),
      day('2026-12-19','2026-12-19',24,132,8.984,25,key),
      day('2026-12-20','2026-12-20',24,162,30,0,key),
    ] };
}

test('compare consecutive device boundaries, distinguish Homey periods and peers, weight by actual supplier energy', () => {
  const result=reviewWindow(fixture());
  assert.equal(result.matched,2);
  assert.equal(result.rows[0].differencePercent,-10);
  assert.equal(result.rows[0].periodMinusCounterWh,-16);
  assert.deepEqual(result.summary,{supplierIntervals:96,differenceWh:-1000,differencePercent:-2.5,periodMinusCounterWh:-16});
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|123|132|162|kwh/i);
});
test('require the correct export register and handle an actual zero without dividing or assuming zero import', () => {
  const q=fixture('exported');
  assert.equal(reviewWindow(q).summary.differenceWh,-1000);
  q.dayCount=1; q.supplier.days[q.startDate].kwh=0;
  assert.equal(reviewWindow(q).summary.differencePercent,null);
  assert.equal(reviewWindow(q).summary.differenceWh,9000);
  for(const supplier of [null,fixture().supplier]){
    const r=reviewWindow({...q,supplier});
    assert.equal(r.rows[0].reason,'no_matching_register');
    assert.equal(r.summary,null);
  }
});
test('a malformed day, changed scope or missing counter withholds the full window', () => {
  for(const mutate of [
    q=>q.sameProperty=false, q=>q.asOf--, q=>q.deviceId='MISSING', q=>q.reports.shift(),
    q=>q.reports.push(q.reports[1]), q=>q.reports[2].electricity.devices.imported[id].total=null,
    q=>q.reports[2].electricity.devices.imported[id].total=2,
    q=>q.reports[2].electricity.importedPeriod+=1,
    q=>q.reports[2].electricity.devices.imported.other.period=-1,
    q=>delete q.reports[2].subReports['2026-12-20T05:00:00.000Z'],
    q=>q.reports[2].subReports['2026-12-20T03:00:00.000Z'].electricity.importedPeriod+=1,
    ...[{unit:'Wh'},{count:47},{expected:46},{complete:false},{kwh:null},{kwh:Infinity},{date:'2026-12-20'}]
      .map(patch=>q=>Object.assign(q.supplier.days[q.startDate],patch)),
  ]){
    const q=fixture(); mutate(q);
    assert.equal(reviewWindow(q).summary,null,String(mutate));
  }
  for(const startDate of ['2026-02-29','2026-01-01T00:00Z',null]) assert.throws(()=>reviewWindow({...fixture(),startDate}));
});
test('match UK civil days using actual UTC boundaries at both clock changes', () => {
  for (const [date,prev,from,hours] of [
    ['2026-03-29','2026-03-28','2026-03-29T00:00Z',23],
    ['2026-10-25','2026-10-24','2026-10-24T23:00Z',25],
    ['2026-07-13','2026-07-12','2026-07-12T23:00Z',24],
  ]) {
    const q={...fixture(),startDate:date,dayCount:1};
    q.supplier.days[date]=ref(date,hours*2,4);
    q.reports=[day(prev,prev,24,120,2),day(date,from,hours,124,4)];
    assert.equal(reviewWindow(q).summary.differenceWh,0);
    q.asOf=Date.parse(from)+hours*hour-1;
    assert.equal(reviewWindow(q).rows[0].reason,'open_day');
    q.asOf++; q.reports[1]=day(date,new Date(Date.parse(from)+hour).toISOString(),hours,124,4);
    assert.equal(reviewWindow(q).summary,null);
  }
});

test('validate both midnights against the same pinned, non-decreasing soak with no missing slot',()=>{
  const q=fixture(); q.dayCount=1;
  const start=Date.parse(q.startDate);
  q.study={deviceId:id,version:'2.20.6',samples:Array.from({length:1442},(_,slot)=>{
    const at=start+(slot-1)*60000+8000;
    const kwh=slot===0?122.9:slot===1441?132.1:123.1+(slot-1)*8.8/1439;
    return {at,began:at-600,slot,counters:[kwh,0,0,0,0,0,0,0],definitionsMatch:true,checkpointFailures:0,version:'2.20.6'};
  })};
  assert.deepEqual(reviewWindow(q).rows[0].bounds,{lowWh:-1200,highWh:-800,lowPercent:-12,highPercent:-8});
  for(const mutate of [
    s=>s.deviceId='wrong',s=>s.samples.splice(1,1),s=>s.samples.at(-1).counters[0]=131.95,
    s=>s.samples[10].counters[0]=0,s=>s.samples.shift(),s=>s.samples.pop(),
    s=>s.samples[100].version='2.20.5',s=>s.samples[100].definitionsMatch=false,
    s=>s.samples[200].checkpointFailures=1,s=>s.samples[300].began+=6000,
  ]){
    const study=structuredClone(q.study);mutate(study);
    const result=reviewWindow({...q,study});
    assert.equal(result.rows[0].reason,'unverified_bracket');
    assert.equal(result.summary,null);
  }
});

test('matched ten-minute studies split interruptions from clear windows and reject uncertain evidence',()=>{
  const { reviewGapWindows }=require('../scripts/stream-supplier-review.cjs');
  const start=Date.parse('2026-12-28T01:00Z');
  const stream = f=>({step:60000,values:Array.from({length:21},(_,i)=>({t:new Date(start+i*60000).toISOString(),v:f(i)}))});
  const readings={deviceId:id,power:stream(()=>600),imported:stream(i=>i*.01-(i > 12 ? .003 : 0)),exported:stream(()=>0)};
  const study={deviceId:id,version:'2.20.6',samples:Array.from({length:21},(_,i)=>{
    const at=start+i*60000+3500; const n=Number(i>=13);
    return {version:'2.20.6',slot:i,at,began:at-200,definitionsMatch:true,checkpointFailures:0,coverage:{
      ct:{interruptions:n,recoveries:n,clockBreaks:0,delayedRefreshes:0,unresolvedGaps:0,observedRecoveryMs:n*2200}
    }};
  })};
  const input={deviceId:id,study,start,windows:2,direction:'imported',readings};
  const r=reviewGapWindows(input);
  assert.deepEqual(r.uninterrupted,{windows:1,sumOfRoundedWh:0,interruptions:0,observedRecoveryMs:0});
  assert.deepEqual(r.interrupted,{windows:1,sumOfRoundedWh:-3,interruptions:1,observedRecoveryMs:2200});
  assert.equal(r.unverified,0);
  assert.throws(()=>reviewGapWindows({...input,deviceId:'different'}));
  for(const change of [
    x=>x.study.samples[12].coverage.ct.clockBreaks++, x=>x.readings.power.values.splice(16,1),
    x=>x.study.samples[19].version='2.20.5',x=>x.study.samples[13].readFailed=true,
    x=>x.study.samples[12].at+=18000,x=>x.study.samples[20].coverage.ct.recoveries=0,
    x=>x.readings.exported.values[19].v=0.1,
  ]){
    const x=structuredClone(input);change(x);
    assert.equal(reviewGapWindows(x).unverified,1);
  }
});

test('scope and provenance checks reject a changed register or a shifted supplier day without inferring missing values',()=>{
  for(const patch of [{end:'2026-12-20T00:30:00Z'},{start:'2026-12-18T23:00:00Z'},{meterId:'DIFFERENT'},{estimated:true}]){
    const q=fixture();q.supplier.meterId='METER';
    Object.assign(q.supplier.days[q.startDate],patch);
    assert.equal(reviewWindow(q).summary,null);
  }
  const q=fixture();
  q.supplier.meterId='METER';
  Object.assign(q.supplier.days[q.startDate],{meterId:'METER',start:'2026-12-19T00:00:00Z',end:'2026-12-20T00:00:00Z'});
  assert.equal(reviewWindow(q).matched,2);
});

test('a positive, directionally valid reading still needs full coverage and no unresolved relay-only time',()=>{
  const {reviewGapWindows}=require('../scripts/stream-supplier-review.cjs');
  const start=Date.parse('2026-12-28T01:00Z');
  const stream = f=>({step:60000,values:Array.from({length:11},(_,i)=>({t:new Date(start+i*60000).toISOString(),v:f(i)}))});
  const readings={deviceId:id,power:stream(()=>600),imported:stream(i=>i*.01),exported:stream(()=>0)};
  const study={deviceId:id,version:'2.20.6',samples:Array.from({length:11},(_,i)=>{
    const at=start+i*60000+2500;
    return {version:'2.20.6',slot:i,at,began:at-200,definitionsMatch:true,checkpointFailures:0,coverage:{
      ct:{interruptions:0,recoveries:0,clockBreaks:0,delayedRefreshes:0,unresolvedGaps:0,observedRecoveryMs:0,
        relay:i>5?8:0,direct:i*60-(i>5?8:0)}
    }};
  })};
  const review=()=>reviewGapWindows({deviceId:id,study,start,windows:1,direction:'imported',readings});
  assert.equal(review().uninterrupted.windows,0);
  assert.equal(review().relayed.windows,1);
  assert.equal(review().accounting.unknown.windows,1);
  const {DualCtIntervalCoverage}=require('../.homeybuild/lib/dualCtIntervalCoverage');
  const log=new DualCtIntervalCoverage();
  log.record('anchor',start,0);
  for(let i=0;i<=600;i++){
    if(i===308)log.record('anchor',start+i*1000,0);
    else if(i>0 && (i<=300 || i>308))log.record('eligible_interval',start+i*1000,1000);
    if(i%60===0)study.samples[i/60].coverage.ctIntervals=log.snapshot(start+i*1000+2500);
  }
  assert.equal(review().accounting.gapped.windows,1);
  assert.equal(review().accounting.gapped.uncoveredMs,8000);
  assert.equal(review().accounting.covered.windows,0);
  for(const row of study.samples)row.coverage.ct.relay=0;
  assert.equal(review().uninterrupted.windows,1);
  assert.equal(review().accounting.gapped.windows,1);
  const last=study.samples.at(-1).coverage.ctIntervals;
  last.series=last.series===2?1:2;
  assert.equal(review().accounting.unknown.windows,1);
  study.samples[8].coverage.ct.relay=3;
  assert.equal(review().unverified,1);
});
