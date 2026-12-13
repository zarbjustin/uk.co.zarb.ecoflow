'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const code = fs.readFileSync(path.join(__dirname, '../docs/examples/solis-shortfall.homeyscript'), 'utf8');
const run = new AsyncFunction('Homey', 'global', '__script_id__', 'Date', code);
function scenario() {
  const store = new Map();
  return (tick, watts, percent, gridTick = tick, socTick = tick) => {
    const origin = 1700000000000;
    const at = minute => origin + minute * 60000;
    const cap = (value, units, minute) => ({ value, units, lastUpdated: new Date(at(minute)).toISOString() });
    const Homey = { devices: { getDevice: async ({ id }) => ({ available: true, capabilitiesObj:
      id === 'PROPERTY_METER_ID' ? { measure_power: cap(watts, 'W', gridTick) }
        : { measure_battery: cap(percent, '%', socTick) } }) } };
    return run(Homey, store, 'one-script', { now: () => at(tick), parse: Date.parse });
  };
}
test('notification accepts either event order and rearms only after a fresh exit', async () => {
  for (const lowFirst of [true, false]) {
    const step = scenario();
    assert.equal(await step(0, 400, lowFirst ? 10 : 50), false);
    assert.equal(await step(1, 400, lowFirst ? 10 : 50), false);
    assert.equal(await step(2, 400, 10), true);
    assert.equal(await step(3, 400, 10), false);
    assert.equal(await step(4, 400, null), false);
    assert.equal(await step(5, 400, 10), false);
    assert.equal(await step(6, 400, 10), false);
    assert.equal(await step(7, 400, 10), false);
    assert.equal(await step(8, -400, 10), false);
    assert.equal(await step(9, 400, 10), false);
    assert.equal(await step(10, 400, 10), false);
    assert.equal(await step(11, 400, 10), true);
  }
});
test('missing, expired, future and out-of-order inputs interrupt the grid dwell', async () => {
  for (const invalid of [[null,10,2,2],[400,null,2,2],[400,10,0,2],[400,10,2,0],[400,10,3,2],[400,110,2,2],[400,10,0.75,2]]) {
    const step = scenario();
    assert.equal(await step(0, 400, 10), false);
    assert.equal(await step(1, 400, 10), false);
    assert.equal(await step(2, ...invalid), false);
    assert.equal(await step(3, 400, 10), false);
    assert.equal(await step(4, 400, 10), false);
    assert.equal(await step(5, 400, 10), true);
  }
});
test('a cached value or an unobserved long interval cannot complete dwell', async () => {
  const step = scenario();
  assert.equal(await step(0, 400, 20), false);
  assert.equal(await step(1, 400, 20, 0), false);
  assert.equal(await step(2, 400, 20, 0), false);
  assert.equal(await step(4, 400, 20), false);
});
