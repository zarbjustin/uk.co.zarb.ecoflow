'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DualCtIntervalCoverage,checkedIntervalCoverage } = require('../.homeybuild/lib/dualCtIntervalCoverage');
const { dualCtEnergyRecoverySnapshot } = require('../.homeybuild/lib/dualCtRecoveryDiagnostics');
const { dualCtPowerIntervalWh } = require('../.homeybuild/lib/dualCtPowerInterval');
const { dualCtHomeyEnergyKwh } = require('../.homeybuild/lib/dualCtEnergyCheckpoint');
const { intervalStudy } = require('../scripts/stream-soak-intervals.cjs');

test('signed slopes conserve net watt-hours and separate charge direction across 0 W',()=>{
  const close = (a,b) => assert.ok(Math.abs(a-b) < 1e-9);
  for(const dt of [1,399,1000,4999]) for(const p of [-100000,-5,0,5,3600,100000])
    for(const q of [-100000,-3600,-20,0,10,50000,100000]){
      const {importedWh:i,exportedWh:e}=dualCtPowerIntervalWh(p,q,dt);
      assert.ok(i>=0 && e>=0);
      close(i-e,(p+q)*dt/7200000);
      const a=Math.max(p,q,0); const b=-Math.min(p,q,0);
      if(a && b){
        close(i,a*a*dt/(7200000*(a+b)));
        close(e,b*b*dt/(7200000*(a+b)));
      }else assert.equal(Math.min(i,e),0);
    }
  for(const args of [[1,2,0],[NaN,1,100],[2,Infinity,2],[1,2,-1],[0,0,90000]]) assert.equal(dualCtPowerIntervalWh(...args),null);
});

test('preserve sub-Wh energy through a full synthetic day, round only once per endpoint',()=>{
  const before=34567.49; let total=before;
  for(let second=0;second<86400;second++){
    total+=dualCtPowerIntervalWh(27,27,1000).importedWh;
    dualCtHomeyEnergyKwh(total);
  }
  assert.ok(Math.abs(total-before-648)<0.00001);
  assert.ok(Math.abs((dualCtHomeyEnergyKwh(total)-dualCtHomeyEnergyKwh(before))*1000-648)<1);
});

test('support accepts only internally consistent relative durations for a single-phase meter',()=>{
  const log=new DualCtIntervalCoverage();
  log.record('anchor',1000,0);
  log.record('sequence_reset',2300,0);
  log.record('eligible_interval',2000,1000);
  log.record('anchor',4000,0);
  const c=log.snapshot(4100);
  assert.equal(c.sequenceResets,1);
  assert.equal(c.uncoveredMs,2000);
  const single={mode:'single_phase',intervalCoverage:{ ...c,identity:'SECRET' }};
  const sanitized=dualCtEnergyRecoverySnapshot(single);
  assert.deepEqual(sanitized.intervalCoverage,c);
  assert.deepEqual(dualCtEnergyRecoverySnapshot(sanitized).intervalCoverage,c);
  assert.doesNotMatch(JSON.stringify(sanitized),/SECRET/);
  assert.equal(dualCtEnergyRecoverySnapshot({...single,mode:'three_phase_community'}).intervalCoverage,undefined);
  for(const patch of [{tailMs:-1},{series:0},{longestGapMs:3000},{intervals:0},{coveredMs:2000},
    {anchors:1},{longestGapMs:0},{spanMs:Infinity},{sequenceResets:0.5}]) {
    assert.equal(checkedIntervalCoverage({...c,...patch}),undefined);
  }
  assert.equal(log.snapshot(3999),undefined);
  log.record('eligible_interval',5500,500);
  assert.equal(log.snapshot(5500),undefined);
  log.record('anchor',6000,0);
  assert.equal(log.snapshot(6000).spanMs,0);
  log.record('anchor',5900,0);
  assert.equal(log.snapshot(6100),undefined);
});

function series() {
  const log = new DualCtIntervalCoverage();
  const study = intervalStudy(1000);
  const record = (slot,patch={},continuous=true) => {
    const at = 1000+slot*60000;
    study.observe({at,definitionsMatch:true,checkpointFailures:0, counters:Array(8).fill(1),
      coverage:{ct:{clockBreaks:0},ctIntervals:{...log.snapshot(at),...patch}}},false,continuous);
  };
  log.record('anchor',1000,0); record(0);
  return {log,record,read:()=>study.report().accounting};
}

test('an open outage has no invented duration or kWh and the next anchor closes it only once',()=>{
  const {log,record,read}=series();
  for(let i=1;i<=60;i++)log.record('eligible_interval',1000+i*1000,1000);
  record(1); record(2);
  assert.equal(read().tailMs,60000);
  assert.equal(read().pendingOnly,1);
  assert.equal(read().uncoveredMs,0);
  log.record('connection_changed',140000,0);
  log.record('anchor',151000,0);
  for(let i=1;i<=30;i++)log.record('eligible_interval',151000+i*1000,1000);
  record(3);
  assert.equal(read().closedCoveragePercent,50);
  assert.equal(read().coveredMs,90000);
  assert.equal(read().uncoveredMs,90000);
  assert.equal(read().socketChanges,1);
  assert.equal(read().compared,3);
  assert.equal(read().tailMs,0);
});

test('missed slots, counter resets, clock breaks, frozen or implausible reads cannot improve coverage',()=>{
  for(const mode of ['reset','scope','drop','clock','bad','frozen','shift']) {
    const {log,record,read}=series();
    const first=log.snapshot(1000);
    for(let i=1;i<=60;i++)log.record('eligible_interval',1000+i*1000,1000);
    const patches={reset:{series:first.series===2?1:2},clock:{clockBreaks:1},bad:{anchors:-1},frozen:first,shift:{tailMs:20000}};
    record(mode==='drop'?2:1,patches[mode],mode!=='scope');
    assert.equal(read().unverified,1,mode);
    assert.equal(read().closedCoveragePercent,null,mode);
    assert.equal(read().compared,0);
  }
});
