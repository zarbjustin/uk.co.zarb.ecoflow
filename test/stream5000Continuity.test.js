'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ContinuityStudy } = require('../.homeybuild/lib/stream5000Continuity');

const start = 100000;
const power = (receivedAt, value = 360) => ({ value, receivedAt });
const totals = (lastAt, chargedWh = 100, dischargedWh = 200) => ({
  lastAt, chargedWh, dischargedWh, generation: 1, coveredMs: lastAt - start, skipped: 0, gaps: 0, failures: 0,
});

test('separates both directions, zero and actual Homey deltas without netting or mutating a counter', () => {
  const s = new ContinuityStudy();
  const seed = Object.freeze(totals(start));
  s.sample(start, power(start), seed);
  s.sample(110000, power(110000), totals(110000, 102));
  s.sample(120000, power(120000, -720), totals(120000, 102, 201));
  s.sample(130000, power(130000, 0), totals(130000, 102, 201));
  const expected = { pairedMs: 30000, homeyMs: 30000, unmatchedMs: 0, breaks: 0,
    localInWh: 1, localOutWh: 2, homeyInWh: 2, homeyOutWh: 1, unmatchedInWh: 0, unmatchedOutWh: 0 };
  s.summary().localInWh = 999;
  assert.deepEqual(s.summary(), expected);
  assert.deepEqual(seed, totals(start));
});

test('a gap and the first returning endpoint stay unmatched even if a counter catches up', () => {
  const s = new ContinuityStudy();
  s.sample(start, power(start), totals(start));
  s.sample(110000, power(110000));
  s.sample(120000, power(120000, -360), totals(120000, 105, 202));
  s.sample(130000, power(130000), totals(130000, 106, 202));
  assert.deepEqual(s.summary(), { pairedMs: 10000, homeyMs: 10000, unmatchedMs: 20000, breaks: 0,
    localInWh: 1, localOutWh: 0, homeyInWh: 1, homeyOutWh: 0, unmatchedInWh: 1, unmatchedOutWh: 1 });
});

test('rejects skew, future timestamps, stale or partial coverage, implausible jumps and failed projections', () => {
  for (const change of [{lastAt: 105000, coveredMs: 5000}, {lastAt: 110001, coveredMs: 10001},
    {gaps: 1}, {generation: 2}, {skipped: 1}, {failures: 1}, {chargedWh: 99}, {dischargedWh: 199}, {coveredMs: 9999},
    {chargedWh: 1e9}, {coveredMs: NaN}, {chargedWh: Infinity}, {lastAt: start}]) {
    const s = new ContinuityStudy();
    s.sample(start, power(start), totals(start));
    s.sample(110000, power(110000), { ...totals(110000, 101), ...change });
    assert.equal(s.summary().pairedMs, 0, JSON.stringify(change));
    assert.equal(s.summary().unmatchedInWh, 1);
  }
  const s = new ContinuityStudy();
  s.sample(start, power(start), totals(start));
  s.sample(110000, power(110000), totals(105001, 101));
  assert.equal(s.summary().homeyMs, 5001);
  assert.equal(s.summary().pairedMs, 10000);
});

test('rollback and rebound never count as a second charge', () => {
  const s = new ContinuityStudy();
  [100, 101, 100, 101, 102].forEach((wh, i) => {
    const at = start + i * 10000;
    s.sample(at, power(at), totals(at, wh));
  });
  assert.equal(s.summary().homeyInWh, 2);
  assert.equal(s.summary().pairedMs, 20000);
  assert.equal(s.summary().unmatchedMs, 20000);
});

test('rejects replay, invalid or stale receipts, timeout boundaries and clock reversal without bridging gaps', () => {
  for (const [now, sample] of [[110000], [110000, power(start)], [99999, power(99999)],
    [110000, power(110001)], [110000, power(110000, NaN)], [110000, power(110000, 1e9)],
    [120000, power(120000)], [130000, power(110000)]]) {
    const s = new ContinuityStudy();
    s.sample(start, power(start), totals(start));
    s.sample(now, sample);
    assert.equal(s.summary().breaks, 1);
    assert.equal(s.summary().unmatchedMs, 0);
    assert.equal(s.summary().pairedMs, 0);
  }
  const s = new ContinuityStudy();
  s.sample(start, power(start));
  s.sample(110000, power(110000));
  s.sample(110000, power(110000));
  s.sample(111000, power(109999));
  s.sample(120000, power(120000));
  assert.equal(s.summary().unmatchedInWh, 1);
  assert.equal(s.summary().breaks, 1);
});

test('close endpoints with barely overlapping intervals remain separate', () => {
  const s = new ContinuityStudy();
  s.sample(104900, power(100000), totals(104900));
  s.sample(110000, power(110000), totals(105100, 100.1));
  assert.equal(s.summary().pairedMs, 0);
  assert.equal(s.summary().unmatchedInWh, 1);
});

test('a new cloud delivery session must establish its own baseline', () => {
  const s = new ContinuityStudy();
  s.sample(start, power(start), totals(start));
  s.sample(110000, power(110000), { ...totals(110000, 101), generation: 2 });
  s.sample(120000, power(120000), { ...totals(120000, 102), generation: 2 });
  assert.equal(s.summary().pairedMs, 10000);
  assert.equal(s.summary().unmatchedInWh, 1);
  assert.equal(s.summary().homeyInWh, 1);
});
