'use strict';
const {test}=require('node:test');
const a=require('node:assert/strict');
const {PairStudy,BatteryHealth,comparisonSummary}=require('../.homeybuild/lib/streamReliability');
const {comparePower,DirectionAlert}=require('../.homeybuild/lib/stream5000PairDiagnostics');
const {DualCtSinglePhaseFeed}=require('../.homeybuild/lib/dualCtRecoveryDiagnostics');
const {projectChecks}=require('../.homeybuild/lib/settingsChecks');
const {LinkedPollTiming}=require('../.homeybuild/lib/linkedPollTiming');
function pair(i,local=900,cloud=100,offset=0) {
  const at=100000+i*10000;
  return comparePower({at,value:local},{at:at+offset,value:cloud},at+Math.max(offset,0));
}
function overview(study,timing){
  const row={driver:'stream_5000_system',available:true,local:true};
  const device={getBatteryReliability:()=>({...new BatteryHealth().snapshot(),...study.snapshot()}),
    localReadTiming:()=>timing,getStoreValue:()=>undefined};
  projectChecks([{device,row}],new Map(),200000,()=>a.fail('projection failed'));
  return row.health;
}
test('settings distinguish each next result from a change in load, a missing receipt and a pending pair',()=>{
  for(const [delta,key] of [[0,'settled'],[99,'settled'],[100,'middle'],[499,'middle'],[500,'persistent'],[null,'broken'],[undefined,'pending']]){
    const p=new PairStudy();
    p.observe(pair(0,100));p.observe(pair(1));
    if(delta===null){p.interrupt();p.interrupt();}
    else if(delta!==undefined)p.observe(pair(2,100+delta));
    const h=overview(p),s=h.comparison;
    a.equal(h.steps,1);
    a.equal((h[key]??s[key]),1);
    a.equal(h.settled+h.persistent+s.middle+s.broken+s.pending,s.total);
    a.equal(s.pending,(delta===500||delta===undefined)?1:0);
    a.equal(s.cut,delta===null?1:0);
    a.deepEqual(overview(p),h);
  }
});
test('one, two and long runs are disjoint and advancing receipt order has a denominator',()=>{
  const p=new PairStudy();
  let i=0;
  for(const size of [1,2,3,5]){
    for(let n=0;n<size;n++){
      const current=pair(i++,900,100,[0,300,-200][n%3]);
      p.observe(current);p.observe(current);
      p.observe({...current,cloudAt:current.cloudAt+1});
    }
    p.observe(pair(i++,100));
  }
  const h=overview(p).comparison;
  a.deepEqual([h.single,h.double,h.sustained,h.cut,h.pending,h.longestRun],[1,1,2,0,0,5]);
  a.deepEqual([h.localLarge,h.cloudLarge,h.togetherLarge],[2,4,5]);
  a.deepEqual([h.localLater,h.cloudLater,h.together],[2,4,9]);
  a.equal(h.pairs,i);
  a.equal(comparisonSummary({...p.snapshot(),pairedLocalLater:0}),undefined);
});
test('a relink, stale poll, duplicate or out-of-order receipt cannot add a sustained episode or alter Flow alerts',()=>{
  const p=new PairStudy(),flow=new DirectionAlert();
  for(const i of [0,1,4,4,3]){
    const reading=pair(i);
    p.observe(reading);
    a.equal(flow.update(reading.localAt,reading),false);
  }
  a.equal(overview(p).comparison.cut,1);
  a.equal(overview(p).comparison.sustained,0);
  a.equal(overview(p).comparison.total,3);
  p.interrupt();
  a.equal(overview(p).comparison.cut,2);
  a.equal(overview(new PairStudy()).comparison.total,0);
  const d=new DirectionAlert();
  a.equal(d.update(180000,pair(8,-600,100)),false);
  a.equal(d.update(190000,pair(9,-600,100)),true);
});
test('four short meter gaps retain separate causes, observations and return paths without promoting net-only watts',()=>{
  const feed=new DualCtSinglePhaseFeed(),direct={source:'direct',matchesTile:true};
  let t=1000;
  feed.observeTile(t,true,true,direct);
  for(const [index,ms] of [2992,2999,2992,994].entries()){
    const net=index===1;
    t+=1000;
    feed.observeTile(t,net,false,net?{source:'net_only',matchesTile:false}:undefined,net?undefined:'sample_expired');
    const cause=net?'netOnly':'expired';
    a.deepEqual(feed.gapDetails(t+500).current,{cause,ms:0});
    if(ms>2000) {
      feed.observeTile(t+1000,net,false);feed.observeTile(t+2000,net,false);
      a.equal(feed.gapDetails(t+2300).current.ms,2000);
    }
    t+=ms;
    feed.observeTile(t,true,true,direct);
    a.equal(feed.gapDetails(t).current,undefined);
    a.deepEqual(feed.gapDetails(t+1999).last,{ms,via:'direct',cause,ageSec:1});
  }
  const h=feed.gapDetails(t);
  a.deepEqual([h.expired,h.netOnly,h.noWatts,h.unavailable],[3,1,3,7]);
  a.equal(feed.powerCoverage().observedRecoveryMs,9977);
  a.equal(feed.powerCoverage().recoveredDirect,4);
  a.equal(feed.powerCoverage().relay,0);
  feed.observeTile(t+1000,false,false);
  feed.observeTile(t+2000,true,true,{source:'relay',matchesTile:true});
  a.equal(feed.gapDetails(t+2000).last.via,'relay');
});
test('stale refreshes, a clock reversal and support reads cannot extend a gap or invent recovery',()=>{
  const f=new DualCtSinglePhaseFeed(),direct={source:'direct',matchesTile:true};
  f.observeTile(5000,true,true,direct);
  f.observeTile(6000,false,false);
  a.equal(f.gapDetails(8501).current,undefined);
  f.observeTile(9000,true,true,direct);
  a.equal(f.gapDetails(9000).unresolved,1);
  a.equal(f.gapDetails(9000).last,undefined);
  f.observeTile(10000,false,false);f.observeTile(11000,true,true,direct);
  f.observeTile(3000,false,false);
  a.equal(f.gapDetails(12000).last,undefined);
});
test('timeline projection omits private, missing and malformed stage and meter information',()=>{
  const row={driver:'smartmeter_dual_ct_energy',role:'included',available:true};
  const device={settingsGrid:()=>({interruptions:2,recoveries:1,history:{
    expired:1,netOnly:0,otherGap:1,noWatts:0,unavailable:2,unresolved:0,current:{cause:'PRIVATE',ms:0},
    last:{ms:800,cause:'expired',via:'direct',ageSec:2,ip:'PRIVATE'},sn:'PRIVATE'}})};
  projectChecks([{device,row}],new Map(),1000,()=>a.fail());
  a.equal(row.ct.history.last.ms,800);
  a.equal(row.ct.history.current,undefined);
  const h=overview(new PairStudy(),{main:{attempts:1,lastMs:9,peakMs:20,leftMs:7990,serial:'PRIVATE'},
    opening:{attempts:1,lastMs:1,peakMs:0,leftMs:0},failure:{fallback:'PRIVATE',stage:'main',leftMs:1,spentMs:1}});
  a.equal(h.timing.main.peakMs,20);
  a.equal(h.timing.opening,undefined);
  a.equal(h.timing.failure,undefined);
  a.doesNotMatch(JSON.stringify([row,h]),/PRIVATE/);
});
test('optional fallback inspection samples once per timeout and cannot mutate observations',()=>{
  const study=new LinkedPollTiming();
  let calls=0;
  study.recordFallback(()=>calls++);
  study.begin('main')(undefined,true);
  study.recordFallback(()=>{calls++;throw Error('PRIVATE');});
  study.recordFallback(()=>calls++);
  a.equal(calls,1);
  const copy=study.snapshot();copy.main.lastMs=NaN;
  a.ok(Number.isSafeInteger(study.snapshot().main.lastMs));
  a.equal(study.snapshot().failure.fallback,'unknown');
});
