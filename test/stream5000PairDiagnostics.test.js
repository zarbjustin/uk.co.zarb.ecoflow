'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { comparePower, comparisonTags, DirectionAlert } = require('../.homeybuild/lib/stream5000PairDiagnostics');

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
