'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reviewStartup, reviewInterval, compareImports } = require('../scripts/stream-startup-audit.cjs');

const initial = [1,0,2,0,3,4,5,0];
const row = (at, counters = initial) => ({ at, counters });
const blank = at => row(at, Array(8).fill(null));

test('eight totals can return unchanged before the first new interval on each source', () => {
  const before = [12,0,14,0,3,4,15,0];
  const rows = [row(1,before), blank(3001), row(6001,before),
    row(9001,[12,0,14,0,3,4,16,0]),row(12001,[12,0,15,0,3,4,16,0]),row(45001,[13,0,15,0,3,4,16,0])];
  const expect = structuredClone(rows);
  assert.deepEqual(reviewStartup(initial,rows), {
    status:'returned-with-gap',drops:0,episodes:[{
      comparison:'previous_poll',blankPolls:1,failedPolls:0,partialPolls:0,
      same:8,higher:0,lower:0,unknown:0,allReturnedMs:3000,
      firstIncreaseMs:{smartmeter_dual_ct_energy:42000, stream_5000_system:9000, stream_5000_solar:null,
        stream_micro:null, smartmeter:6000},
    }],
  });
  assert.deepEqual(rows,expect);
});

test('an incomplete return and rebound never hide a directional drop or a transport failure', () => {
  const result = reviewStartup(initial, [row(10),blank(20),row(30,null),row(40,[0,null,3,0,3,4,5,0]),row(50,[1,0,3,0,3,4,5,0])]);
  const [gap] = result.episodes;
  assert.equal(result.status,'decrease');
  assert.equal(result.drops,1);
  assert.deepEqual([gap.blankPolls,gap.failedPolls,gap.partialPolls,gap.higher,gap.same],[1,1,1,1,7]);
  assert.equal(gap.firstIncreaseMs.stream_5000_system,20);
  assert.equal(gap.firstIncreaseMs.smartmeter_dual_ct_energy,null);
});

test('successive gaps get separate baselines and never borrow later rises', () => {
  const next = [1,0,2,0,3,4,6,0];
  const result = reviewStartup(initial,[blank(1),row(2),row(3,next),blank(4),blank(5),row(6),
    row(7,[2,0,2,0,3,4,6,0])]);
  const [one,two] = result.episodes;
  assert.equal(one.comparison,'baseline_only');
  assert.equal(one.firstIncreaseMs.smartmeter_dual_ct_energy,null);
  assert.equal(two.firstIncreaseMs.smartmeter_dual_ct_energy,3);
  assert.equal(two.lower,1);
  assert.equal(two.blankPolls,2);
  assert.equal(result.status,'decrease');
});

test('missing at the end stays unknown, and zero counts as a valid return', () => {
  const zero = Array(8).fill(0);
  assert.deepEqual(reviewStartup(zero,[row(1,zero)]).episodes,[]);
  const report = reviewStartup(zero,[blank(1),row(2,zero),row(3,null)]);
  assert.equal(report.status,'missing');
  assert.equal(report.episodes[0].same,8);
  assert.equal(report.episodes[1].unknown,8);
  assert.equal(report.episodes[1].allReturnedMs,null);
  assert.throws(() => reviewStartup(zero,[row(4),blank(4)]),/clock/);
});

function stream(...values) {
  return { step:60000, values:values.map((v,i) => ({t:new Date(1000000000000+i*60000).toISOString(),v})) };
}
const series = () => [stream(600,600,600),stream(110,110.007,110.01),stream(4,4,4)];

test('consistent one-minute readings produce only an estimated difference, never a replacement total', () => {
  assert.deepEqual(reviewInterval(...series(),1), {
    reason:'estimate_only',minutes:2,differenceWh:-10,spreadPercent:0,
  });
  assert.deepEqual(reviewInterval(stream(-600,-1200,-600),stream(0,0.015,0.03),stream(0,0,0),-1),
    {reason:'estimate_only',minutes:2,differenceWh:0,spreadPercent:50});
  assert.equal(reviewInterval(...series(),-1).reason,'direction');
  assert.equal(reviewInterval(...series()).reason,'direction');
});

test('no estimate across a gap, duplicate, skew, malformed time or incomplete buckets', () => {
  for (const shift of [0,120000]) {
    const items = series();
    for (const item of items) item.values[1].t = new Date(1000000000000+shift).toISOString();
    assert.equal(reviewInterval(...items,1).reason,'alignment');
  }
  for (const item of [0,1,2]) {
    const data = series();
    data[item].values[1].t = 'yesterday';
    assert.equal(reviewInterval(...data,1).reason,'alignment');
    data[item].values.pop();
    assert.equal(reviewInterval(...data,1).reason,'coverage');
  }
  const data = series();
  data[0].step = 300000;
  assert.equal(reviewInterval(...data,1).reason,'coverage');
});

test('reject drops, mixed directions, invalid counters and stale zero-power intervals', () => {
  for (const [channel,value,reason] of [[1,109,'decrease'],[2,3,'decrease'],[2,5,'direction'],
    [0,-600,'direction'],[0,0,'direction'],[0,NaN,'missing'],[1,null,'missing'],[2,'4','missing']]) {
    const items = series();
    items[channel].values[1].v = value;
    assert.equal(reviewInterval(...items,1).reason,reason);
  }
});

test('diagnostics never return private IDs, household totals or observation timestamps', () => {
  const before = initial.map(n => 55555555 + n);
  const result = reviewStartup(before,[{...row(1234567890,before),id:'private-meter'},blank(1234567891),row(1234567892,before)]);
  assert.doesNotMatch(JSON.stringify(result), /55555|123456|private-meter/);
});

test('a rebound to the pre-gap high cannot count as newly accumulated energy', () => {
  const result = reviewStartup(initial,[row(1),row(2,[0,0,2,0,3,4,5,0]),blank(3),row(4)]);
  assert.equal(result.status,'decrease');
  assert.equal(result.episodes[0].higher,1);
  assert.equal(result.episodes[0].firstIncreaseMs.smartmeter_dual_ct_energy,null);
});

test('a separate incomer comparison uses changes, never absolute totals or an assumed correction', () => {
  const [power,imported,exported] = series();
  const pair = {power,imported,exported,peerPower:stream(614,620,600),peerTotal:stream(17,17.01,17.02)};
  assert.equal(compareImports(pair).reason,'scope');
  assert.deepEqual(compareImports({...pair,sameIncomer:true}),
    {reason:'comparison_only',minutes:2,differenceWh:-10,differencePercent:-50});
  assert.deepEqual(compareImports({...pair,sameIncomer:true,peerTotal:stream(0,0.004,0.008)}),
    {reason:'comparison_only',minutes:2,differenceWh:2,differencePercent:25});
});

test('incomer comparisons reject flat, stale, reversed, misaligned and missing peer evidence', () => {
  const [power,imported,exported] = series();
  const pair = {power,imported,exported,sameIncomer:true,peerPower:stream(600,600,610),peerTotal:stream(17,17.01,17.02)};
  for (const v of [17,16.99,null]) {
    assert.notEqual(compareImports({...pair,peerTotal:stream(17,v,17.02)}).reason,'comparison_only');
  }
  for (const v of [0,-10,null]) {
    assert.notEqual(compareImports({...pair,peerPower:stream(600,v,600)}).reason,'comparison_only');
  }
  assert.equal(compareImports({...pair,peerTotal:null}).reason,'coverage');
  assert.equal(compareImports({...pair,exported:stream(1,1,2)}).reason,'direction');
  const skew = structuredClone(pair);
  skew.peerTotal.values[1].t = skew.peerTotal.values[0].t;
  assert.equal(compareImports(skew).reason,'alignment');
});
