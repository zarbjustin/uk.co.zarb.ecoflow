'use strict';
const {test}=require('node:test');
const a=require('node:assert/strict');
const { analyseRun,startup,AnomalyWindow }=require('../scripts/stream-reliability.cjs');
const baseline=Array(8).fill(2);
const start=100000;
const version=require('../package.json').version;
const epoch=1;
const minute=(slot,patch={})=>{
  const now=start+slot*60000;
  return {slot,now,version,epoch,kind:'minute',definitionsMatch:true,counters:baseline,
    meter:{available:true,numericPower:true,mode:'single_phase',active:true,origin:'direct_ct1_active'},
    socFresh:true,direct:true,sameGroup:true,localScope:'system',cloudScope:'system',reference:'homey-applied',
    local:{value:0,at:now},cloud:{value:0,at:now},...patch};
};
const terminal={version,epoch,at:start+172800000,identities:true,settings:true,history:true,flows:true,energyRoles:true};
const run=(rows,patch={})=>analyseRun({start,baseline,epoch,version,rows,terminal,...patch});
const series=Array.from({length:2881},(_,i)=>minute(i));

test('startup accounts for simultaneous missing counters once, and distinguishes loss from a missing poll',()=>{
  const polls=[{at:1,counters:baseline},{at:3001,counters:Array(8).fill(null)},{at:6001,counters:baseline}];
  const result=startup(baseline,polls);
  a.deepEqual(result,{summary:{visibility:'returned',ledger:'nondecreasing',cause:'other_or_mixed',
    currentReady:0,allReady:false},status:'returned-with-gap',missing:8,missingPolls:1,allMissingPolls:1,longestGapPolls:1,
    drops:0,returns:1,lastReturnMs:3000,pending:false});
  a.equal(startup(baseline,polls.slice(0,2)).status,'missing');
  a.equal(startup(baseline,[...polls,{at:9000,counters:[1,...baseline.slice(1)]}]).status,'decrease');
  a.throws(()=>startup(baseline,polls.reverse()),/clock/);
  a.throws(()=>startup(new Array(8),polls),/baseline/);
});

test('exact endpoint, unique minute slots and terminal preservation are separate requirements',()=>{
  const r=run(series);
  a.equal(r.fullCoverage,true);a.equal(r.monitoring,'review-required');
  a.equal(r.proposedWindows,0);
  a.equal(r.pairs.paired,2881);a.equal(r.meters.direct,2881);
  a.equal(r.physicalControls,false);a.equal(r.decision,'hold');
  for(const patch of [{epoch:9},{at:terminal.at-1},{version:'older'},{history:false},{settings:null}]){
    const out=run(series,{terminal:{...terminal,...patch}});
    a.equal(out.fullCoverage,true);a.equal(out.preserved,false);a.equal(out.monitoring,'incomplete');
  }
  const duplicate=run([...series,minute(200)]);
  a.equal(duplicate.fullCoverage,false);a.equal(duplicate.coverage.duplicateSlots,1);
  a.equal(duplicate.coverage.missed,0);
  for(const patch of [{epoch:2},{version:'older'},{now:start+1},{now:start-1}]){
    a.equal(run([minute(0,patch),...series.slice(1)]).fullCoverage,false);
  }
  for(const patch of [{definitionsMatch:false},{local:null,cloud:null},{sameGroup:false},{socFresh:false},
    {meter:{available:false}},{counters:[1,...baseline.slice(1)]},{counters:[]}]){
    if(patch.counters?.length===0)a.throws(()=>run([minute(0,patch)]),/counter/);
    else a.equal(run([minute(0,patch),...series.slice(1)]).monitoring,'incomplete');
  }
});

test('unobserved, duplicate and relinked slots cannot supply fallback or recovery evidence',()=>{
  const loss=minute(0,{local:null,socFresh:false});
  const result=run([loss,minute(1)]);
  a.equal(result.sources.cloudOnly,1);a.equal(result.sources.jointLoss,1);
  a.equal(result.sources.nextMinuteReturns,1);a.equal(result.coverage.missed,2879);
  for(const rows of [[loss,minute(2)],[loss,minute(1),minute(1),minute(2)],
    [loss,minute(1,{epoch:9}),minute(2)],[loss,minute(1,{sameGroup:false})]]){
    a.equal(run(rows).sources.nextMinuteReturns,0);
  }
  const wrongMode=run([minute(0,{meter:{...minute(0).meter,mode:'three_phase_community'}})]);
  a.equal(wrongMode.meters.direct,0);a.equal(wrongMode.meters.unverified,1);
});

test('power quality buckets retain the sign of a small bias without inventing a sign fault for a charge spike',()=>{
  const rows=Array.from({length:44},(_,i)=>{
    const m=minute(i);
    return {...m,local:{at:m.now,value:-9},cloud:{at:m.now-900,value:17}};
  });
  const x=minute(44);
  rows.push({...x,local:{at:x.now,value:3000},cloud:{at:x.now-650,value:4300}});
  rows.push(minute(45,{cloud:{at:minute(45).now-5000,value:0}}));
  rows.push(minute(46,{direct:false}),minute(47,{reference:'local'}));
  const r=run(rows);
  a.equal(r.pairs.longestLowRun,44);a.equal(r.pairs.lowLocalDischarge,44);
  a.equal(r.pairs.difference500,1);a.equal(r.pairs.sameDirection500,1);
  a.equal(r.pairs.opposite,0);a.equal(r.pairs.paired,45);
  a.equal(r.reasons.timing,1);a.equal(r.reasons.local,1);a.equal(r.reasons.cloud,1);
  a.equal(r.reviewPower,true);
  a.equal(r.proposedWindows,10); // Low bias, spike and missing data in one bounded timeline.
});

test('limited anomaly observations never change the minute stream or schedule overlapping checks',()=>{
  const x=new AnomalyWindow(1000000);
  a.equal(x.trigger(100),true);
  for(let i=1;i<=6;i++){
    const now=100+i*5000;
    a.equal(x.next,now);a.equal(x.trigger(now),false);a.equal(x.sample(now),true);a.equal(x.sample(now),false);
  }
  a.equal(x.next,null);a.equal(x.trigger(300099),false);
  a.equal(x.trigger(300100),true);a.equal(x.sample(320100),true);a.equal(x.next,325100);
  a.equal(x.sample(331100),false);a.equal(x.next,null);a.equal(x.trigger(300000),false);
  a.equal(x.trigger(900000),false);
  a.equal(new AnomalyWindow(5100).trigger(100),false);
  a.throws(()=>run([minute(0,{kind:'burst'})]),/minute/);
});

test('a failed minute is not a successful empty map, and cannot carry over a cached healthy sample',()=>{
  const failed=minute(1,{readFailed:true,counters:null});
  const r=run([minute(0),failed,minute(2)]);
  a.equal(r.counters.allMissingPolls,0);
  a.equal(r.counters.missingPolls,1);
  a.equal(r.coverage.failedReads,1);
  a.equal(r.coverage.observed,2);
  a.equal(r.pairs.paired,2);
  a.equal(r.meters.direct,2);
  a.throws(()=>run([minute(0,{readFailed:true})]),/inconsistent read/);
  const rows=series.slice();
  rows[1]=failed;
  a.equal(run(rows).fullCoverage,false);
});

test('a missed minute breaks a consecutive run of blanks without resetting a counter high',()=>{
  const blank={counters:Array(8).fill(null)};
  const r=run([minute(0,blank),minute(2,blank),minute(3,{counters:[0,...baseline.slice(1)]})]);
  a.equal(r.counters.longestGapPolls,1);
  a.equal(r.counters.allMissingPolls,2);
  a.equal(r.counters.drops,1);
});

test('a changed device definition cannot confirm a same-system fallback return',()=>{
  for (const slot of [0,1]) {
    const rows=[minute(0,{local:null}),minute(1)];
    rows[slot].definitionsMatch=false;
    a.equal(run(rows).sources.nextMinuteReturns,0);
  }
});

test('several remote-only minutes form one episode, with immediate return still checked separately',()=>{
  const rows=series.slice();
  rows[1]=minute(1,{local:null});rows[2]=minute(2,{local:null});
  const r=run(rows);
  a.equal(r.sources.cloudOnly,2); a.equal(r.sources.nextMinuteReturns,1);
  a.equal(r.fallback.episodes,1); a.equal(r.fallback.recovered,1);
  a.equal(r.fallback.extended,1); a.equal(r.fallback.longest,2);
  a.equal(r.monitoring,'incomplete');
});
