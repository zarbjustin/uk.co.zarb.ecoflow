'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  higherCounterWh,
  needsCounterRecovery,
  integrateSignedPower,
  integrateTimedSignedPower,
  integratePositivePower,
  followResettableCounter,
} = require('../.homeybuild/lib/energyIntegration.js');

test('integrateSignedPower splits charge/import (pos) and discharge/export (neg)', () => {
  let s = { posWh: 0, negWh: 0 };
  s = integrateSignedPower(s, 3600, 1000); // 1 Wh charge
  assert.ok(Math.abs(s.posWh - 1) < 1e-9);
  assert.strictEqual(s.negWh, 0);
  s = integrateSignedPower(s, -3600, 1000); // 1 Wh discharge
  assert.ok(Math.abs(s.posWh - 1) < 1e-9);
  assert.ok(Math.abs(s.negWh - 1) < 1e-9);
});

test('integrateSignedPower rejects invalid/oversized intervals', () => {
  const base = { posWh: 5, negWh: 2 };
  assert.deepStrictEqual(integrateSignedPower(base, 1000, 0), base);
  assert.deepStrictEqual(integrateSignedPower(base, 1000, -1), base);
  assert.deepStrictEqual(integrateSignedPower(base, 1000, 2 * 60 * 60 * 1000), base);
  assert.deepStrictEqual(integrateSignedPower(base, NaN, 1000), base);
});

test('integrateTimedSignedPower anchors first, accumulates Patrick snapshot, and ignores stale gaps', () => {
  let state = { posWh: 0, negWh: 0, lastSampleAt: 0 };
  state = integrateTimedSignedPower(state, -249, 1_000);
  assert.deepStrictEqual(state, { posWh: 0, negWh: 0, lastSampleAt: 1_000 });

  state = integrateTimedSignedPower(state, -249, 901_000); // 15 minutes at 249 W
  assert.ok(Math.abs(state.negWh - 62.25) < 1e-9);
  assert.strictEqual(state.posWh, 0);

  const beforeGap = state.negWh;
  state = integrateTimedSignedPower(state, -249, 901_000 + (2 * 60 * 60 * 1000));
  assert.strictEqual(state.negWh, beforeGap, 'a two-hour telemetry gap must not invent energy');

  state = integrateTimedSignedPower(state, 500, state.lastSampleAt + (30 * 60 * 1000));
  assert.ok(Math.abs(state.posWh - 250) < 1e-9);
  assert.strictEqual(state.negWh, beforeGap);
});

test('integratePositivePower only accumulates positive power', () => {
  assert.ok(Math.abs(integratePositivePower(0, 3600, 1000) - 1) < 1e-9);
  assert.strictEqual(integratePositivePower(5, 0, 1000), 5);
  assert.strictEqual(integratePositivePower(5, -100, 1000), 5);
  assert.strictEqual(integratePositivePower(5, 1000, 0), 5);
});

test('integration is monotonic over a sequence', () => {
  let gen = 0;
  let prev = gen;
  for (const p of [0, 500, 1500, 0, 2000, -10]) {
    gen = integratePositivePower(gen, p, 1000);
    assert.ok(gen >= prev, 'generated energy never decreases');
    prev = gen;
  }
});

test('followResettableCounter anchors and advances without assuming a lower report proves a reset', () => {
  // First sample only anchors (no jump).
  let s = followResettableCounter(0, undefined, 1000);
  assert.strictEqual(s.totalWh, 0);
  assert.strictEqual(s.lastRawWh, 1000);
  // Normal increase adds the delta.
  s = followResettableCounter(s.totalWh, s.lastRawWh, 1500);
  assert.strictEqual(s.totalWh, 500);
  // A lower report is ambiguous without an independent reset contract.
  s = followResettableCounter(s.totalWh, s.lastRawWh, 200);
  assert.strictEqual(s.totalWh, 500);
  assert.strictEqual(s.lastRawWh, 1500);
  // Invalid raw leaves the total unchanged.
  s = followResettableCounter(s.totalWh, s.lastRawWh, NaN);
  assert.strictEqual(s.totalWh, 500);
});

test('unverified native decreases and duplicates cannot manufacture energy or lower the raw watermark', () => {
  let state = { totalWh: 1000.125, lastRawWh: 1000 };
  for (const raw of [1010, 1005, 1005, 1010, 1015]) {
    state = followResettableCounter(state.totalWh, state.lastRawWh, raw);
  }
  assert.strictEqual(state.totalWh, 1015.125);
  assert.strictEqual(state.lastRawWh, 1015);
  // Even an actual reset to zero has no reset authority in this source contract.
  for (const raw of [0, 1, 200, 1015]) {
    state = followResettableCounter(state.totalWh, state.lastRawWh, raw);
    assert.strictEqual(state.totalWh, 1015.125);
    assert.strictEqual(state.lastRawWh, 1015);
  }
  state = followResettableCounter(state.totalWh, state.lastRawWh, 1015.5);
  assert.strictEqual(state.totalWh, 1015.625);
});

const { batteryEnergyMode } = require('../.homeybuild/lib/energyIntegration.js');

test('batteryEnergyMode: sample with counters uses the counter path', () => {
  assert.strictEqual(batteryEnergyMode(true, false), 'counter');
  assert.strictEqual(batteryEnergyMode(true, true), 'counter');
});

test('batteryEnergyMode: once counters seen, a counter-less sample is skipped (no double-count)', () => {
  assert.strictEqual(batteryEnergyMode(false, true), 'skip');
});

test('batteryEnergyMode: counters never seen -> integrate power fallback', () => {
  assert.strictEqual(batteryEnergyMode(false, false), 'integrate');
});

test('finite but overflowing observations cannot poison Energy buckets or advance a native watermark',()=>{
  const extreme=Number.MAX_VALUE;
  const base=Object.freeze({posWh:123,negWh:456});
  for(const watts of [extreme,-extreme])assert.deepStrictEqual(integrateSignedPower(base,watts,60000),base);
  assert.equal(integratePositivePower(500,extreme,60000),500);
  assert.deepStrictEqual(followResettableCounter(extreme,1,extreme),{totalWh:extreme,lastRawWh:1});
});

test('48 synthetic hours of alternating import, export and idle preserve units and suppress replayed samples',()=>{
  let state={lastSampleAt:1000,posWh:15,negWh:27},solar=50;
  for(let i=1;i<=2880;i++){
    const t=1000+i*60000,watts=[0,600,-300][i%3];
    state=integrateTimedSignedPower(state,watts,t);
    state=integrateTimedSignedPower(state,watts,t);
    solar=integratePositivePower(solar,watts,60000);
  }
  assert.deepStrictEqual(state,{posWh:9615,negWh:4827,lastSampleAt:172801000});
  assert.equal(solar,9650);
});

test('counter recovery respects whole Wh rounding, higher tiles and explicit zero only', () => {
  for (const missing of [undefined, null]) {
    assert.equal(needsCounterRecovery(missing, 0, false), false);
    assert.equal(needsCounterRecovery(missing, 0, true), true);
    assert.equal(needsCounterRecovery(missing, 1250.2, false), true);
  }
  assert.equal(needsCounterRecovery(1.249, 1250.2, false), true);
  for (const shown of [1.25, 1.2502, 1.251, 2, NaN, Infinity, -Infinity, -1, '1', false]) {
    assert.equal(needsCounterRecovery(shown, 1250.2, false), false);
  }
  for (const broken of [NaN, Infinity, -1, '0', undefined]) {
    assert.equal(needsCounterRecovery(null, broken, true), false);
  }
});

test('late cumulative floors ignore rounding, invalid values and unit conversion overflow', () => {
  for (const n of [0,0.125,0.6,1000.2,1000.6,1234.5,67890.321]) {
    for (const shown of [n/1000, Math.round(n)/1000, null, undefined, -1, 0, '3', NaN, Infinity, Number.MAX_VALUE]) {
      assert.equal(higherCounterWh(shown,n),undefined);
    }
  }
  assert.equal(higherCounterWh(1.235,1234.2),1235);
  assert.equal(higherCounterWh(1.235125,1234.5),1235.125);
  for (const bad of [NaN,Infinity,-1]) assert.equal(higherCounterWh(2,bad),undefined);
});
