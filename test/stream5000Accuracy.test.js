'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarizeAccuracy, summarizeSoak } = require('../scripts/stream-5000-accuracy.cjs');
const sample = (at, watts=90, uncertaintyMs=0, epoch=1) => ({ at, watts, uncertaintyMs, epoch });
const data = { scope:'linked-system', reference:'homey-applied', expectedEpoch:1 };
const summarize = (remote, local=[sample(10000,100)]) => summarizeAccuracy({ ...data, local, remote });

test('signed, stable brackets are independent by direction, sorted by receipt not watts', () => {
  const items = [sample(30000,-150), sample(10000,100), sample(20000,70), sample(20000,70)];
  const result = summarize([sample(31000,-140),sample(9000),sample(9000),sample(11000),
    sample(18000),sample(21000),sample(29999,-140)], items);
  assert.deepEqual(result.charge, { count:2,minW:-20,maxW:10,meanW:-5,maxGapMs:2000 });
  assert.deepEqual(result.discharge, { count:1,minW:-10,maxW:-10,meanW:-10,maxGapMs:1000 });
  assert.deepEqual(result.rejected, {});
  assert.deepEqual(result.observed, {charge:2, discharge:1, nearIdle:0});
  assert.equal(result.repeatedLocal, 1);
  assert.equal(result.repeatedRemote, 1);
  assert.equal(result.unmatchedRemote, 0);
  assert.equal(items[0].at, 30000);
});

test('uncertainty, intervening samples and scope changes cannot produce a stable comparison', () => {
  const start = sample(9000), end = sample(11000);
  for (const [reason, remote, local] of [
    ['invalidRemote', [start,sample(9000,100),end]],
    ['invalidLocal', [start,end], [sample(10000),sample(10000,50)]],
    ['invalidRemote', [start,sample(9999,null),end]],
    ['ambiguous', [start,sample(10000),end]],
    ['ambiguous', [start,sample(11000,90,1000)]],
    ['ambiguous', [start,end,sample(21000,90,13000)]],
    ['changed', [start,sample(9500,111),end]],
    ['timing', [sample(5001,90,1),end]],
    ['timing', [start,sample(14999)], [sample(10000,90,1)]],
    ['unbracketed', [start]],
    ['scopeChanged', [start,sample(11000,90,0,2)]],
    ['scopeChanged', [sample(9000,90,0,2),sample(11000,90,0,2)], [sample(10000,100,0,2)]],
    ['nearIdle', [start,end], [sample(10000,-5)]],
    ['opposed', [start,end], [sample(10000,-6)]],
  ]) {
    const r = summarize(remote,local);
    assert.deepEqual(r.rejected,{ [reason]:1 });
    assert.equal(r.charge.meanW,null);
    assert.equal(r.discharge.count,0);
  }
  assert.equal(summarize([sample(5001),sample(14999)]).charge.maxGapMs,4999);
  assert.throws(() => summarize([sample(12,100,12)]), /clock/);
  assert.throws(() => summarizeAccuracy({...data,reference:'derived-local'}), /source/);
  assert.throws(() => summarizeAccuracy({...data,scope:'unit'}), /source/);
  const r = summarize([start,end,sample(13000)], [sample(10000),sample(12000)]);
  assert.deepEqual(r.rejected, { reused:1 });
  assert.equal(r.charge.count,1);
  assert.equal(r.observed.charge,2);
});

test('48 simulated hours retain every scheduled minute, including missed, duplicate and ineligible pairs', () => {
  function row(slot,gap=0) {
    const now = 100000+slot*60000;
    return {slot,epoch:1,now,reference:'homey-applied',local:{at:now,value:0},cloud:{at:now-gap,value:0}};
  }
  const rows = Array.from({length:2880},(_,i)=>row(i));
  assert.deepEqual(summarizeSoak(rows,2880,1),{expectedSlots:2880,paired:2880,rejected:{}});
  rows[0]=row(0,4999);
  rows[1]=row(1,5000);
  rows[2].epoch=2;
  rows[3].reference='local';
  rows[4].now=rows[3].now;
  rows[5].cloud=null;
  rows[6].local=null;
  rows[7].local=rows[7].cloud=null;
  rows[9]={...row(8),slot:9,now:rows[8].now+1};
  rows.pop();
  rows.push(row(10));
  const report=summarizeSoak(rows.reverse(),2880,1);
  assert.equal(report.paired,2870);
  assert.deepEqual(report.rejected,{pairMissingTiming:1,scope:1,source:1,clock:1,pairMissingCloud:1,
    pairMissingLocal:1,pairMissing:1,repeated:1,duplicate:1,missed:1});
  assert.throws(()=>summarizeSoak(rows,100,1),/slot/);
});

test('matching nearest receipts cannot mask a changing five-second comparison window', () => {
  const middle = [sample(9000), sample(11000)];
  for (const at of [5001, 14999]) {
    const r = summarize([...middle, sample(at, -60)]);
    assert.deepEqual(r.rejected, { changed: 1 });
    assert.equal(r.charge.count, 0);
    assert.equal(r.charge.meanW, null);
  }
  assert.equal(summarize([...middle, sample(5000, -60), sample(15000, -60)]).charge.count, 1);
  assert.equal(summarize([...middle, sample(5100), sample(14900)]).charge.count, 1);
  assert.deepEqual(summarize([...middle, sample(14000, null)]).rejected, {invalidRemote:1});
  assert.deepEqual(summarize([...middle, sample(6000, 90, 0, 2)]).rejected, {scopeChanged:1});
});

test('changes age out and early relative times never acquire a fictitious barrier', () => {
  const r = summarize([sample(10), sample(30), sample(9000, -40), sample(9900), sample(10100),
    sample(14000), sample(15500)], [sample(20), sample(10000), sample(15000)]);
  assert.equal(r.charge.count, 2);
  assert.deepEqual(r.rejected, { changed: 1 });
});
