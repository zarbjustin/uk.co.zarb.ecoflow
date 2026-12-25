'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { receiptDiagnostics, comparePower, comparisonTags, DirectionAlert } = require('../.homeybuild/lib/stream5000PairDiagnostics');

const pair = (at, a = 100, b = -80, gap = 0) =>
  comparePower({ value: a, at }, { value: b, at: at + gap }, Math.max(at, at + gap));

test('pairs require independently fresh receipts and strictly less than five seconds skew', () => {
  const now = 100000;
  const local = { value: 100, at: 99000 };
  assert.equal(comparePower(local, { value: 100, at: 94001 }, now).skewMs, 4999);
  assert.equal(comparePower(local, { value: 100, at: 94000 }, now), undefined);
  assert.equal(pair(99000, 0, 0, 5000), undefined);
  const edge = { value: 0, at: 80000 };
  assert.equal(comparePower(edge, edge, now), undefined);
  assert.ok(comparePower({ ...edge, at: 80001 }, edge, now));
  for (const point of [undefined, null, { ...local, at: now + 1 }, { ...local, at: 99999.1 },
    ...[NaN, Infinity, null, '0', 100001, -100001].map(value => ({ ...local, value }))]) {
    assert.equal(comparePower(local, point, now), undefined);
    assert.equal(comparePower(point, local, now), undefined);
  }
});

test('zero is data, idle includes both edges, signed difference is local minus cloud', () => {
  assert.equal(pair(99000, 0, 5).agree, true);
  assert.equal(pair(99000, -5, 5).agree, true);
  assert.equal(pair(99000, 0, 6).agree, false);
  assert.equal(pair(99000, -5, 6).opposite, false);
  assert.equal(pair(99000, -6, 6).opposite, true);
  assert.deepEqual(comparisonTags(pair(99000, -178, 22, -40)),
    { local_watts: -178, cloud_watts: 22, difference_watts: -200, receipt_gap_ms: 40 });
});

test('two different opposite pairs alert once, two fresh agreements re-arm', () => {
  const a = new DirectionAlert();
  const p = pair(1000);
  assert.deepEqual([p, p, pair(2000), pair(3000), pair(4000, 0, 10), pair(5000, 5, 4),
    undefined, pair(6000), pair(7000), pair(8000, 20, 30), pair(9000, 0, 0), pair(10000), pair(11000)]
    .map(x => a.observe(x)), [false, false, true, false, false, false, false, false, false, false, false, false, true]);
});

test('missing, reused, corrected and backwards receipts or a polling gap break a streak', () => {
  for (const disrupted of [undefined, pair(2000, 10, -10, -1000), pair(1000, 10, -10, 1000),
    pair(1000, 11, -20), pair(999)]) {
    const a = new DirectionAlert();
    assert.equal(a.observe(pair(1000)), false);
    assert.equal(a.observe(disrupted), false);
    assert.equal(a.observe(pair(3000)), false);
    assert.equal(a.observe(pair(4000)), true);
  }
  const a = new DirectionAlert();
  assert.equal(a.observe(pair(1000)), false);
  assert.equal(a.observe(pair(21000)), false);
  assert.equal(a.observe(pair(31000)), true);
});

test('two new pairs recover after an unpaired poll, including after an alert re-arms', () => {
  const a = new DirectionAlert();
  const send = (at, w) => a.update(at, pair(at, 100, w));
  assert.equal(send(10000, -90), false);
  assert.equal(send(20000, -90), true);
  assert.equal(send(30000, 0), false);
  assert.equal(send(40000, 85), false);
  assert.equal(send(50000, 85), false);
  assert.equal(send(60000, -90), false);
  assert.equal(a.update(70000, undefined), false);
  assert.equal(send(80000, -90), false);
  assert.equal(send(90000, -90), true);
  assert.equal(send(100000, -90), false);
});

test('all arrival order combinations count two fresh pairs once, with no votes at the skew limit', () => {
  const steps = [-5000, -4999, -500, -1, 0, 1, 500, 4999, 5000];
  for (const a of steps) for (const b of steps) for (const w of [-100, 100]) {
    const alert = new DirectionAlert();
    let triggerCount = 0;
    let prior, lastCloud;
    for (const [at, skew] of [[100000,a],[110000,b]]) {
      const point = { value: w, at };
      const report = { value: -w, at: at + skew };
      if (skew < 0) {
        const early = comparePower(prior, report, report.at);
        if (alert.update(prior?.at, early)) triggerCount++;
        lastCloud = report;
      }
      if (alert.update(at, comparePower(point, lastCloud, at))) triggerCount++;
      if (skew >= 0) {
        const late = comparePower(point, report, report.at);
        if (alert.update(at, late)) triggerCount++;
        lastCloud = report;
      }
      prior = point;
    }
    assert.equal(triggerCount, Number(Math.abs(a) < 5000 && Math.abs(b) < 5000), [a,b,w].join('/'));
  }
});

test('low opposing readings remain visible while a repeated local receipt gets just one vote', () => {
  const alert = new DirectionAlert();
  const initial = pair(10000, -12, 23, 600);
  assert.equal(initial.opposite, true);
  assert.equal(alert.update(10000, initial), false);
  assert.equal(alert.update(10000, pair(10000, -12, 21, 3500)), false);
  assert.equal(alert.update(20000, pair(20000, -10, 25, 700)), true);
  assert.equal(alert.update(30000, pair(30000, -10, 25, 700)), false);
});

test('large changing charge differences are not opposite directions, and fresh can still be unpaired', () => {
  const alert = new DirectionAlert();
  for (const at of [10000, 20000]) {
    const p = pair(at, 5100, 6400, 700);
    assert.equal(p.deltaW, -1300);
    assert.equal(alert.update(at, p), false);
    assert.equal(pair(at, 5100, 6400, 5000), undefined);
  }
});

test('receiptDiagnostics – ready pair, gap, TTL edges, zero watts', () => {
  const now = 100000;
  const local = { at: 80001, value: 0 };   // age 19999 < 20000 → ready
  const cloud = { at: 70001, value: 42 };  // age 29999 < 30000 → ready
  const r = receiptDiagnostics(local, cloud, now);
  assert.equal(r.localAgeMs, 19999);
  assert.equal(r.cloudAgeMs, 29999);
  assert.equal(r.gapMs, 10000);
  assert.equal(r.localStatus, 'ready');
  assert.equal(r.cloudStatus, 'ready');
  assert.equal(r.result, 'timing');        // gap ≥ 5000
  assert.equal('value' in r, false);
  assert.equal('localValue' in r, false);
  assert.equal('cloudValue' in r, false);

  // exactly at TTL → expired
  const r2 = receiptDiagnostics(
    { at: 80000, value: 0 }, { at: 70000, value: 0 }, now
  );
  assert.equal(r2.localStatus, 'expired');
  assert.equal(r2.cloudStatus, 'expired');
  assert.equal(r2.localAgeMs, 20000);
  assert.equal(r2.cloudAgeMs, 30000);

  // paired: gap strictly < 5000
  const r3 = receiptDiagnostics(
    { at: 99999, value: 0 }, { at: 95000, value: 0 }, now
  );
  assert.equal(r3.gapMs, 4999);
  assert.equal(r3.result, 'paired');
});

test('receiptDiagnostics – missing, future, unusable sides, no raw values', () => {
  const now = 50000;

  // both missing
  const r1 = receiptDiagnostics(undefined, undefined, now);
  assert.equal(r1.localStatus, 'missing');
  assert.equal(r1.cloudStatus, 'missing');
  assert.equal(r1.localAgeMs, null);
  assert.equal(r1.cloudAgeMs, null);
  assert.equal(r1.gapMs, null);
  assert.equal(r1.result, 'both');

  // local future, cloud ready
  const r2 = receiptDiagnostics(
    { at: 50001, value: 0 }, { at: 30000, value: 0 }, now
  );
  assert.equal(r2.localStatus, 'future');
  assert.equal(r2.localAgeMs, null);
  assert.equal(r2.cloudStatus, 'ready');
  assert.equal(r2.cloudAgeMs, 20000);
  assert.equal(r2.gapMs, null);
  assert.equal(r2.result, 'local');

  // cloud future, local expired
  const r3 = receiptDiagnostics(
    { at: 29999, value: 0 }, { at: 50001, value: 0 }, now
  );
  assert.equal(r3.localStatus, 'expired');
  assert.equal(r3.localAgeMs, 20001);
  assert.equal(r3.cloudStatus, 'future');
  assert.equal(r3.cloudAgeMs, null);
  assert.equal(r3.gapMs, null);
  assert.equal(r3.result, 'both');

  // both unusable → 'both'
  const r4 = receiptDiagnostics(
    { at: 50001, value: 0 }, { at: 50001, value: 0 }, now
  );
  assert.equal(r4.result, 'both');

  // no raw values leak
  for (const r of [r1, r2, r3, r4]) {
    assert.deepEqual(Object.keys(r).sort(),
      ['cloudAgeMs','cloudStatus','gapMs','localAgeMs','localStatus','result']);
  }
});

test('untrusted receipt labels cannot qualify invalid power, timestamps or expiry', () => {
  const ok = { value: 0, at: 100000 };
  for (const [point, status] of [
    [{ value: Infinity, at: ok.at }, 'invalid'],
    [{ value: 1e9, at: ok.at }, 'invalid'],
    [{ value: 0, at: 0 }, 'clock'],
    [{ value: 0, at: 99999.5 }, 'clock'],
    [{ value: 0, at: 80000 }, 'expired'],
  ]) {
    const input = { ...point, withheld: 'ready', status: 'ready' };
    assert.equal(receiptDiagnostics(input, ok, ok.at).localStatus, status);
    assert.equal(comparePower(input, ok, ok.at), undefined);
  }
});

test('classification explains small disagreements without changing Flow thresholds or direction',()=>{
  const {powerDirection}=require('../.homeybuild/lib/stream5000PairDiagnostics');
  for(const [a,b,key] of [[5,-5,'same'],[6,-5,'oneIdle'],[0,10,'oneIdle'],[6,-6,'lowOpposite'],
    [31,-31,'lowOpposite'],[31.01,-6,'opposite'],[-120,100,'opposite'],[-150,-10,'same']]){
    assert.equal(powerDirection(a,b),key);
    assert.equal(powerDirection(b,a),key);
    assert.equal(pair(99999,a,b).opposite,['lowOpposite','opposite'].includes(key));
  }
});
