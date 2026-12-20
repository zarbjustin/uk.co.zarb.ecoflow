'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LocalMonitor, localPin, monitoringView, freshMain } = require('../.homeybuild/lib/stream5000LocalMonitor');
const { getFlow } = require('../widgets/stream_flow/api');
const { streamData } = require('../widgets/stream_common');
const now = 100000;
const at = (value, age = 0) => ({ value, receivedAt: now - age });
const power = (value, age = 0) => ({ systemBatteryW: at(value, age) });
const pin = key => localPin('paired', 'paired', 'account', key);
const result = (watts = 7) => ({ fields: power(watts), groupKey: 'system' });

test('low local watts remain signed readings independent of the reported system charge state', () => {
  for (const [direct, reported] of [[5, 32], [6, 32], [7, 34], [0, 33], [-5, -31]]) {
    const view = monitoringView({ ...power(direct), systemSoc: at(2) }, power(reported, 2000), power(40), 'ready', now);
    assert.equal(view.readings.systemBatteryW.value, direct);
    assert.equal(view.reference.value, reported);
    assert.equal(view.reference.source, 'app');
    assert.equal(view.reportedState, reported > 0 ? 'charging' : 'discharging');
    assert.equal(view.differenceW, direct - reported);
    assert.equal(view.readings.systemSoc.value, 2);
  }
  assert.equal(monitoringView(power(5), {}, undefined, 'ready', now).reportedState, null);
  assert.equal(monitoringView({}, power(5), undefined, 'waiting', now).reportedState, 'idle');
  assert.equal(monitoringView({}, power(-5), undefined, 'waiting', now).reportedState, 'idle');
});

test('expiry and validity are per field, including zero, clock skew and safe developer fallback', () => {
  const direct = { ...power(9, 20000), systemGridW: at(0, 19999), systemSoc: at(101), systemPvW: at(-1), systemLoadW: at(1000) };
  const app = { ...power(99, 30000), systemSoc: at(0), systemPvW: at(270, -1) };
  const cloud = { ...power(-400), systemPvW: at(100), systemGridW: at(56) };
  const v = monitoringView(direct, app, cloud, 'ready', now);
  assert.equal(v.source, 'mixed');
  assert.equal(v.validMs, 1);
  assert.equal(v.readings.systemBatteryW.source, 'cloud');
  assert.equal(v.readings.systemBatteryW.value, -400);
  assert.equal(v.readings.systemGridW.value, 0);
  assert.equal(v.readings.systemSoc.value, 0);
  assert.equal(v.readings.systemSoc.source, 'app');
  assert.equal(v.readings.systemPvW.value, 100);
  assert.equal(v.readings.systemLoadW, undefined);
  assert.equal(freshMain({ main: 'a', fields: power(0, 29999) }, now), 'a');
  assert.equal(freshMain({ main: 'a', fields: power(0, 30000) }, now), undefined);
  for (const invalid of [at(Infinity), at(22000000), at(NaN), at(null), at(0, -1), at(3, NaN)]) {
    assert.equal(monitoringView({ systemBatteryW: invalid }, {}, undefined, 'ready', now).validMs, 0);
  }
});

test('only aligned receipts get a difference or direction comparison', () => {
  for (const [age, delta] of [[10000, -60], [10001, null]]) {
    const v = monitoringView(power(-30), {}, power(30, age), 'ready', now);
    assert.equal(v.opposite, delta !== null);
    assert.equal(v.differenceW, delta);
    assert.equal(v.reference.value, 30);
  }
});

test('failed reads withdraw local values, back off to one minute and recover without carrying sparse values', async () => {
  let clock = now;
  const calls = [];
  const monitor = new LocalMonitor(pin('system'), async () => {
    calls.push(clock);
    if (calls.length === 1) return result();
    if (calls.length < 5) throw Error('discovery');
    return { fields: { systemSoc: { value: 0, receivedAt: clock } }, groupKey: 'system' };
  }, pin, () => clock);
  await monitor.tick();
  assert.equal(monitor.view({}).source, 'local');
  for (let i = 1; i <= 13; i++) {
    clock = now + 10000 * i;
    await monitor.tick();
    const v = monitor.view({ systemBatteryW: { value: 30, receivedAt: clock } });
    assert.equal(v.readings.systemBatteryW.source, 'app');
    assert.equal(v.source, i === 13 ? 'mixed' : 'remote');
  }
  assert.deepEqual(calls.map(n => n - now), [0, 10000, 30000, 70000, 130000]);
  assert.equal(monitor.view({}).readings.systemSoc.value, 0);
  clock += 20000;
  assert.equal(monitor.view({}).source, 'waiting');
});

test('in-flight reads do not overlap, survive stop, or cross an account, group or paired-device change', async () => {
  for (const reason of ['stop', 'account', 'group', 'identity', 'role']) {
    let resolve, scope = pin, count = 0, signal;
    const monitor = new LocalMonitor(pin('system'), s => {
      count++; signal = s; return new Promise(done => { resolve = done; });
    }, key => scope(key), () => now);
    const pending = monitor.tick();
    await monitor.tick();
    if (reason === 'stop') { monitor.stop(); assert.ok(signal.aborted); }
    if (reason === 'account') scope = key => localPin('paired', 'paired', 'other', key);
    if (reason === 'identity') scope = key => localPin('other', 'paired', 'account', key);
    if (reason === 'role') scope = () => null;
    resolve({ ...result(), groupKey: reason === 'group' ? 'other' : 'system' });
    await pending;
    await monitor.tick();
    assert.equal(count, 1);
    assert.equal(monitor.view(power(45)).validMs, 0);
  }
});

test('clock reversal clears the cache, so moving the clock forward cannot restore a local sample', async () => {
  let clock = now;
  const m = new LocalMonitor(pin('system'), async () => result(), pin, () => clock);
  await m.tick();
  clock -= 1;
  assert.equal(m.view({}).validMs, 0);
  clock += 2;
  assert.equal(m.view({}).validMs, 0);
});

test('local diagram can display independently while the actual device and other widgets remain unavailable', async () => {
  let enabled = false, checks = 0;
  const view = monitoringView(power(6), { ...power(32), systemLoadW: at(400) }, {}, 'ready', now);
  const device = { getId: () => 'one', getName: () => 'System', getAvailable: () => false,
    getSetting: key => key === 'local_monitoring_enabled' && enabled,
    getLocalMonitoring: () => { checks++; return { ...view, secret: 'SYNTHETIC' }; } };
  const homey = { drivers: { getDriver: id => ({ getDevices: () => id === 'stream_5000_system' ? [device] : [] }) } };
  const query = { deviceId: 'one' };
  assert.equal((await getFlow({ homey, query })).ok, false);
  enabled = true;
  assert.equal(streamData(homey, query).ok, false);
  assert.equal((await getFlow({ homey, query: { deviceId: 'missing' } })).ok, false);
  assert.equal(checks, 0);
  const value = await getFlow({ homey, query });
  assert.equal(value.state, null);
  assert.equal(value.battery, 6);
  assert.equal(value.localView.referenceW, 32);
  assert.equal(value.home, 400);
  assert.doesNotMatch(JSON.stringify(value), /SYNTHETIC|charged|controls|runtime|capacity/);
  assert.equal(device.getAvailable(), false);
  view.validMs = 0;
  assert.equal((await getFlow({ homey, query })).ok, false);
});

test('verified solar is a per-field fallback only and cannot contribute battery, grid or a second PV reading', () => {
  const solar = { ...power(950), systemGridW: at(1200), systemPvW: at(210) };
  const local = { systemPvW: at(0) };
  const v = (direct, generation) => monitoringView(direct, {}, {systemPvW:at(30)}, 'ready', now, generation);
  assert.equal(v(local, solar).readings.systemPvW.value, 0);
  assert.equal(v({}, solar).readings.systemPvW.source, 'solar');
  assert.equal(v({}, solar).readings.systemPvW.value, 210);
  assert.deepEqual(Object.keys(v({}, solar).readings), ['systemPvW']);
  assert.equal(v({}, {systemPvW:at(210,30000)}).readings.systemPvW.source, 'cloud');
});

test('identity conflicts block cached values and future reads until a new verification', async () => {
  for (const message of ['identity', 'scope']) {
    let reads = 0, time = now;
    const monitor = new LocalMonitor(pin('system'), async () => {
      if (reads++) throw Error(message);
      return result();
    }, pin, () => time);
    await monitor.tick();
    assert.equal(monitor.view({}).validMs, 20000);
    time += 10000;
    await monitor.tick();
    assert.equal(monitor.view(power(40)).status, message);
    assert.equal(monitor.view(power(40)).validMs, 0);
    time += 100000;
    await monitor.tick();
    assert.equal(reads, 2);
  }
});
