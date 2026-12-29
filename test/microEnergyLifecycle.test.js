'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const source = 'MICROSYNTHETIC0001';
class FakeDevice {
  constructor() { this.store = {}; this.values = {}; this.writes = []; this.errors = []; this.storeWrites = []; this.data = Object.freeze({ sn: source }); }
  getData() { return this.data; }
  getStoreValue(k) { return this.store[k]; }
  getSetting() { return undefined; }
  hasCapability() { return true; }
  async addCapability() {}
  getCapabilityValue(k) { return this.values[k]; }
  async setCapabilityValue(k, value) { this.writes.push({ k, value }); this.values[k] = value; }
  async setStoreValue(k, value) { this.storeWrites.push(k); this.store[k] = value; }
  log() {}
  error(...args) { this.errors.push(args); }
}
class OfflineClient { async getQuota() { throw Error('Network forbidden'); } }
const originalLoad = Module._load;
let Micro;
try {
  Module._load = function load(request, ...args) {
    if (request === 'homey') return { Device: FakeDevice };
    if (request === './EcoFlowClient') return { EcoFlowClient: OfflineClient };
    return originalLoad.call(this, request, ...args);
  };
  Micro = require('../.homeybuild/drivers/stream_micro/device');
} finally { Module._load = originalLoad; }
function harness(store = {}, values = {}) {
  const device = new Micro(); Object.assign(device.store, store); Object.assign(device.values, values);
  const timers = new Map(); let n = 0;
  device.homey = {
    settings: { get: k => ['accessKey', 'secretKey'].includes(k) ? 'synthetic-offline' : undefined },
    app: { subscribeRealtime: async () => {}, unsubscribeRealtime() {} },
    setTimeout: fn => { timers.set(++n, fn); return n; }, clearTimeout: id => timers.delete(id),
    setInterval: fn => { timers.set(++n, fn); return n; }, clearInterval: id => timers.delete(id),
  };
  device.poll = async () => {}; device.setOnlineState = async () => {};
  return { device, timers };
}
const sample = (d, receivedAt, watts = 600) => d.applyQuota({ powGetPv: watts, powGetPv2: 0 }, { source: 'mqtt', sourceSn: source, receivedAt });

test('micro optional projection failures do not mask fresh required power and remain separately stale', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  for (const failStartup of [false, true]) {
    const { device } = harness();
    const write = device.setCapabilityValue.bind(device);
    let fail = failStartup; let available = false;
    device.setCapabilityValue = async (cap, value) => {
      if (fail && cap === 'stream_micro_power_grid_feed') throw Error('synthetic optional projection failure');
      await write(cap, value);
    };
    await device.onInit();
    device.getAvailable = () => available;
    device.setAvailable = async () => { available = true; };
    device.setUnavailable = async () => { available = false; };
    device.setOnlineState = Object.getPrototypeOf(Micro.prototype).setOnlineState.bind(device);
    fail = true;
    await device.applyQuota({ powGetPv: 300, powGetPv2: 300, gridConnectionPower: 500 },
      { source: 'mqtt', sourceSn: source, receivedAt: now });
    now++;
    await sample(device, now, 0);
    await device.setOnlineState(true);
    assert.equal(available, true, 'optional grid alias failure must not invalidate fresh required total power');
    assert.equal(device.getReadingDiagnostics().stream_micro_power_grid_feed.stale, true);
    fail = false; now++;
    await device.applyQuota({ gridConnectionPower: 0 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
    assert.equal(device.getReadingDiagnostics().stream_micro_power_grid_feed.stale, false);
    await device.onUninit();
  }
});

test('micro failed expiry clear is diagnosed, retries and fresh zero recovers without bridging lost reports', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 });
  await device.onInit(); await sample(device, now);
  const write = device.setCapabilityValue.bind(device);
  let rejectClear = true;
  device.setCapabilityValue = async (cap, value) => {
    if (rejectClear && cap === 'measure_power' && value === null) throw Error('synthetic clear failure');
    await write(cap, value);
  };
  now += 180001;
  await device.expireLiveReadings();
  assert.equal(device.getReadingDiagnostics().measure_power.applicationStatus, 'write_failed');
  rejectClear = false; await device.expireLiveReadings();
  assert.equal(device.values.measure_power, null);
  now += 60000;
  await device.applyQuota({ powGetPv: 600, powGetPv2: 0 },
    { source: 'mqtt', sourceSn: source, receivedAt: now, accountingDiscontinuity: true });
  assert.equal(device.values.meter_power, 1);
  now += 60000; await sample(device, now, 0);
  assert.equal(device.values.measure_power, 0);
  assert.equal(device.getReadingDiagnostics().measure_power.stale, false);
  await device.onUninit();
});

test('micro independent PV and grid expiry retains counters, rejects older field reports and clears persisted live tiles', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1, measure_power: 900 });
  await device.onInit();
  assert.equal(device.values.measure_power, null);
  await device.applyQuota({ powGetPv: 300, powGetPv2: 300, gridConnectionPower: 500 },
    { source: 'mqtt', sourceSn: source, receivedAt: now });
  now += 180001;
  await device.applyQuota({ gridConnectionPower: 0 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  await device.expireLiveReadings();
  assert.equal(device.values.measure_power, null);
  assert.equal(device.values['measure_power.pv1'], null);
  assert.equal(device.values['measure_power.pv2'], null);
  assert.equal(device.values['measure_power.grid'], 0);
  await device.applyQuota({ gridConnectionPower: 999 }, { source: 'mqtt', sourceSn: source, receivedAt: now - 1 });
  assert.equal(device.values['measure_power.grid'], 0);
  now++;
  await sample(device, now, 600);
  assert.equal(device.values.meter_power, 1, 'a stale power interval must not be integrated');
  await device.onUninit();
});

test('micro partial PV reports retain a fresh complete total but break accounting continuity and distinguish explicit zero', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness(); await device.onInit();
  const deliver = quota => device.applyQuota(quota, { source: 'mqtt', sourceSn: source, receivedAt: now });
  await deliver({ powGetPv: 300, powGetPv2: 300 });
  now += 60000; await deliver({ powGetPv: 300 });
  assert.equal(device.values['measure_power.pv1'], 300);
  assert.equal(device.values.measure_power, 600);
  assert.equal(device.values.stream_micro_power_solar, 600);
  assert.equal(device.values.meter_power, 0, 'an omitted channel cannot authorize a guessed interval');
  now += 60000; await deliver({ powGetPv2: 300 });
  assert.equal(device.values.measure_power, 600);
  now += 60000; await deliver({ powGetPv: 300, powGetPv2: 0 });
  assert.equal(device.values.measure_power, 300, 'explicit zero is a complete channel reading');
  assert.equal(device.values.meter_power, 0, 'recovery anchors without backfilling partial reports');
  now += 60000; await deliver({ powGetPv: 300, powGetPv2: 0 });
  assert.equal(device.values.meter_power, 0.005);
  await device.onUninit();
});

test('micro partial reports cannot erase accepted receipt order or revive an older accounting anchor', async t => {
  // Keep even the oldest synthetic report on the inclusive live boundary.
  // Expired queued reports have their own rejection test.
  t.mock.method(Date, 'now', () => 1180000);
  for (const partialAt of [1030000, 1090000]) {
    const { device } = harness(); await device.onInit();
    await sample(device, 1000000); await sample(device, 1060000);
    await device.applyQuota({ powGetPv: 900 }, { source: 'mqtt', sourceSn: source, receivedAt: partialAt });
    await sample(device, 1000000);
    await sample(device, 1120000);
    const expected = partialAt < 1060000 ? 0.02 : 0.01;
    assert.equal(device.values.meter_power, expected, 'older receipts cannot revive an anchor cleared by partial PV');
    await sample(device, 1180000);
    assert.equal(device.values.meter_power, expected + 0.01);
    await device.onUninit();
  }
});

test('micro startup retains the higher same-device cumulative projection and persists it', async () => {
  const { device } = harness({ generatedWh: 123000 }, { meter_power: 123.004 });
  await device.onInit();
  assert.equal(device.values.meter_power, 123.004);
  await device.onUninit();
  assert.ok(Math.abs(device.store.generatedWh - 123004) < 1e-8);
  assert.equal(device.store.microEnergyState.sourceSn, source);
});

function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
const settle = () => new Promise(resolve => setImmediate(resolve));

test('micro restoration validates scalar/projection values and preserves fractional precision', async () => {
  for (const row of [
    { saved: 123000.6, projected: 123.001, precise: 123000.6 },
    { saved: 123006.125, projected: 123.004, precise: 123006.125 },
    { saved: 0, projected: 0, precise: 0 },
    ...[-1, NaN, Infinity, '123000', null, undefined].map(saved => ({ saved, projected: 123.004125, precise: 123004.125 })),
    ...[-1, NaN, Infinity, 'bad', null].map(projected => ({ saved: 123004.125, projected, precise: 123004.125 })),
  ]) {
    const { device } = harness({ generatedWh: row.saved }, { meter_power: row.projected });
    await device.onInit(); await device.onUninit();
    assert.ok(Math.abs(device.store.generatedWh - row.precise) < 1e-8);
    if (Number.isFinite(row.projected) && row.projected >= 0) assert.ok(device.values.meter_power >= row.projected);
  }
});

test('micro new device waits for a measured first anchor while corrupt history never restarts at zero', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness(); await device.onInit();
  assert.equal(device.values.meter_power, undefined);
  await sample(device, now, 0); assert.equal(device.values.meter_power, 0);
  now += 60000; await sample(device, now); assert.equal(device.values.meter_power, 0.01);
  await device.onUninit();
  for (const invalid of [-1, NaN, Infinity, '0']) {
    const { device: bad } = harness({ generatedWh: invalid }); await bad.onInit();
    await sample(bad, now); now += 60000; await sample(bad, now); await bad.onUninit();
    assert.equal(bad.values.meter_power, undefined);
    assert.equal(bad.storeWrites.length, 0);
    assert.equal(bad.values.measure_power, 600, 'counter failure must not hide valid live power');
  }
});

test('micro unknown formats and foreign source state survive unchanged without disabling live readings', async t => {
  t.mock.method(Date, 'now', () => 1060000);
  for (const store of [
    { generatedWh: { version: 2, Wh: 123000 } },
    { generatedWh: 900000, microEnergyState: { version: 2, sourceSn: source, generatedWh: 123000 } },
    { generatedWh: 900000, microEnergyState: { version: 1, sourceSn: 'OTHERINSTALLATION', generatedWh: 123000 } },
  ]) {
    const { device } = harness(structuredClone(store), { meter_power: 123.004 });
    await device.onInit(); await sample(device, 1000000); await sample(device, 1060000); await device.onUninit();
    assert.equal(device.values.meter_power, 123.004); assert.deepEqual(device.store, store);
    assert.equal(device.values.measure_power, 600); assert.equal(device.storeWrites.length, 0);
  }
});

test('micro coherent precision wins over stale mirror after either persistence key fails', async () => {
  for (const failedKey of ['microEnergyState', 'generatedWh']) {
    const { device, timers } = harness({ generatedWh: 900000, microEnergyState: { version: 1, sourceSn: source, generatedWh: Infinity } }, { meter_power: 123.004 });
    await device.onInit(); const write = device.setStoreValue.bind(device);
    device.setStoreValue = async (key, value) => { if (key === failedKey) throw Error('synthetic store failure'); return write(key, value); };
    await assert.rejects(device.onUninit(), /store failure/);
    const next = harness(structuredClone(device.store), { meter_power: 123.004 }).device;
    await next.onInit(); await next.onUninit();
    assert.ok(Math.abs(next.store.generatedWh - 123004) < 1e-8);
    assert.equal(next.values.meter_power, 123.004);
    assert.equal(timers.size, 0, 'failed teardown must leave no retired retry timer');
  }
});

test('micro failed checkpoint retry cannot overwrite a newly unsupported source record', async () => {
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1.004 });
  await device.onInit(); const write = device.setStoreValue.bind(device);
  device.setStoreValue = async () => { throw Error('synthetic failure'); };
  await assert.rejects(device.energyCheckpoint.flush(), /failure/);
  device.setStoreValue = write;
  const future = { version: 2, sourceSn: source, generatedWh: 5000 };
  device.store.microEnergyState = future;
  await assert.rejects(device.onUninit(), /ownership changed/);
  assert.deepEqual(device.store.microEnergyState, future);
});

test('micro uses receipt time across held SDK writes and does not integrate stopped time', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 }); await device.onInit();
  const hold = deferred(); const write = device.setCapabilityValue.bind(device); let first = true;
  device.setCapabilityValue = async (key, value) => { if (key === 'stream_micro_power_pv1' && first) { first = false; await hold.promise; } await write(key, value); };
  const applying = sample(device, now); await settle(); now += 30000; hold.resolve(); await applying;
  now = 1060000; await sample(device, now); assert.equal(device.values.meter_power, 1.01);
  await device.onUninit(); now += 60000; await device.onInit(); await sample(device, now);
  assert.equal(device.values.meter_power, 1.01, 'restart cannot integrate stopped time');
  now += 60000; await sample(device, now); assert.equal(device.values.meter_power, 1.02);
  await device.onUninit();
});

test('micro rejects old/duplicate/foreign receipts, recovers clock rollback and skips long gaps', async t => {
  let now = 1180000; t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 }); await device.onInit();
  await sample(device, 1000000); await sample(device, 1060000); assert.equal(device.values.meter_power, 1.01);
  await sample(device, 1060000, 1200); await sample(device, 1030000, 1200);
  assert.equal(device.values.measure_power, 600);
  await device.applyQuota({ powGetPv: 600 }, { source: 'mqtt', sourceSn: 'OTHERINSTALLATION', receivedAt: 1120000 });
  await sample(device, 1180000); assert.equal(device.values.meter_power, 1.01, 'foreign receipt resets anchor');
  now = 1000000; await sample(device, now, 1200); assert.equal(device.values.measure_power, 1200);
  now += 60000; await sample(device, now, 1200); assert.equal(device.values.meter_power, 1.03);
  now += 3600001; await sample(device, now); assert.equal(device.values.meter_power, 1.03);
  await device.onUninit();
});

test('micro pending startup SDK write is drained before teardown and reinitialisation', async () => {
  const { device, timers } = harness({ generatedWh: 1000 }, { meter_power: 0.9 });
  const hold = deferred(); const entered = deferred(); const write = device.setCapabilityValue.bind(device); let first = true;
  device.setCapabilityValue = async (key, value) => { if (key === 'meter_power' && first) { first = false; entered.resolve(); await hold.promise; } await write(key, value); };
  const starting = device.onInit(); await entered.promise;
  let stopped = false; const stopping = device.onUninit().then(() => { stopped = true; });
  await settle(); assert.equal(stopped, false); hold.resolve(); await Promise.all([starting, stopping]);
  assert.equal(timers.size, 0); const count = device.writes.length; await settle(); assert.equal(device.writes.length, count);
  await device.onInit(); assert.equal(device.values.meter_power, 1); await device.onUninit();
  assert.equal(device.getData().sn, source);
});


test('micro sparse updates preserve last complete total age but cannot refresh it or integrate missing intervals', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 }); await device.onInit();
  await sample(device, now, 600);
  now += 60000; await device.applyQuota({ powGetPv2: 50 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  assert.equal(device.values.measure_power, 600);
  assert.equal(device.getReadingDiagnostics().measure_power.ageSec, 60);
  assert.equal(device.values.meter_power, 1);
  now += 60000; await device.applyQuota({ powGetPv2: 70 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  assert.equal(device.values.measure_power, 600); assert.equal(device.getReadingDiagnostics().measure_power.ageSec, 120);
  now += 60001; await device.applyQuota({ powGetPv2: 80 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  await device.expireLiveReadings(); assert.equal(device.values.measure_power, null);
  assert.equal(device.values['measure_power.pv2'], 80); assert.equal(device.values.meter_power, 1);
  now += 1000; await sample(device, now, 600); assert.equal(device.values.meter_power, 1, 'complete recovery anchors without backfill');
  now += 60000; await sample(device, now, 600); assert.equal(device.values.meter_power, 1.01);
  await device.onUninit();
});
test('micro startup partial updates and interleaved channels cannot fabricate a complete total', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1, measure_power: 999 });await device.onInit();
  await device.applyQuota({ powGetPv: 0 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  now += 1000;await device.applyQuota({ powGetPv2: 400 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  assert.equal(device.values.measure_power, null);assert.equal(device.values.meter_power, 1);
  now += 1000;await sample(device, now, 0);assert.equal(device.values.measure_power, 0);
  assert.equal(device.getReadingDiagnostics().measure_power.stale, false);await device.onUninit();
});

test('micro sparse traffic does not toggle availability while the original complete total is fresh', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness(); let available = false;
  const { BaseEcoFlowDevice } = require('../.homeybuild/lib/BaseEcoFlowDevice');
  device.homey.__ = key => key; device.getAvailable = () => available;
  device.setAvailable = async () => { available = true; }; device.setUnavailable = async () => { available = false; };
  device.setOnlineState = BaseEcoFlowDevice.prototype.setOnlineState.bind(device);
  await device.onInit(); await sample(device, now, 600); await device.setOnlineState(true); assert.equal(available, true);
  now += 1000; await device.applyQuota({ powGetPv2: 20 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  await device.setOnlineState(true); assert.equal(available, true);
  now += 180000; await device.applyQuota({ powGetPv2: 30 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  assert.equal(available, false); assert.equal(device.values.measure_power, null);
  now++; await sample(device, now, 0); await device.setOnlineState(true);
  assert.equal(available, true); assert.equal(device.values.measure_power, 0);
  await device.onUninit();
});

test('micro overnight silence and a partial dawn report never contribute generated energy', async t => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1, measure_power: 999 });
  await device.onInit(); t.after(() => device.onUninit());
  await sample(device, now);
  now += 60000; await sample(device, now);
  assert.equal(device.values.meter_power, 1.01);
  now += 12 * 3600000; await device.expireLiveReadings();
  await device.applyQuota({ powGetPv2: 100 }, { source: 'mqtt', sourceSn: source, receivedAt: now });
  assert.equal(device.values.measure_power, null);
  assert.equal(device.values.meter_power, 1.01);
  now += 1000; await sample(device, now);
  assert.equal(device.values.meter_power, 1.01);
  now += 60000; await sample(device, now);
  assert.equal(device.values.meter_power, 1.02);
});

test('sleeping microinverter recovers a rejected counter without a PV packet', async t => {
  const {device, timers} = harness({generatedWh:1250}, {});
  t.after(() => device.onUninit());
  const set = device.setCapabilityValue.bind(device);
  let calls = 0;
  device.setCapabilityValue = async (k, v) => {
    if (k === 'meter_power' && ++calls === 1) throw Error('SDK not ready');
    return set(k,v);
  };
  await device.onInit();
  assert.equal(calls,1);
  const tick = [...timers.values()][0];
  tick(); await device.applyChain;
  assert.equal(device.values.meter_power,1.25);
  assert.equal(device.values.measure_power,null);
  assert.equal(device.lastTs,0);
  await new Promise(resolve => setImmediate(resolve));
  tick(); await device.applyChain;
  assert.equal(calls,2);
});

test('microinverter watchdog leaves changed ownership and unfamiliar records untouched', async t => {
  const {device} = harness({generatedWh:1250}, {});
  t.after(() => device.onUninit());
  await device.onInit();
  device.values.meter_power = null;
  device.store.microEnergyState = {version:1, sourceSn:'ANOTHERDEVICE', generatedWh:500};
  await device.expireLiveReadings();
  assert.equal(device.values.meter_power, null);
  device.store.microEnergyState = {version:1, sourceSn:source, generatedWh:1250};
  device.store.generatedWh = {version:2, total:700};
  await device.expireLiveReadings();
  assert.equal(device.values.meter_power, null);
  device.store.generatedWh = 1250;
  device.data = {sn:'ANOTHERDEVICE'};
  await device.expireLiveReadings();
  assert.equal(device.values.meter_power, null);
  device.data = {sn:source};
  await device.expireLiveReadings();
  assert.equal(device.values.meter_power, 1.25);
});

test('microinverter startup avoids rewriting a matching rounded tile', async t => {
  const {device} = harness({generatedWh:1250.2}, {meter_power:1.25});
  t.after(() => device.onUninit());
  await device.onInit();
  await device.expireLiveReadings();
  assert.equal(device.writes.filter(w => w.k === 'meter_power').length,0);
  assert.equal(device.generatedWh,1250.2);
});

test('sleeping micro retains a higher late tile if the next maintenance read is blank', async () => {
  const {device} = harness({generatedWh:1250}, {});
  await device.onInit();
  try {
    device.lastTs = Date.now() - 1000;
    device.values.meter_power = 2;
    await device.expireLiveReadings();
    device.values.meter_power = null;
    await device.expireLiveReadings();
    assert.equal(device.values.meter_power, 2);
    assert.equal(device.lastTs, 0);
  } finally { await device.onUninit(); }
  assert.equal(device.store.microEnergyState.generatedWh, 2000);
  assert.equal(device.store.generatedWh, 2000);
});

test('micro distinguishes reported zero, missing reports, sparse PV and morning recovery without assuming darkness', async t => {
  let now=1000000;
  t.mock.method(Date,'now',()=>now);
  const {device:d}=harness({generatedWh:1000},{meter_power:1});
  d.homey.__=key=>key;
  let reason;
  d.setUnavailable=async message=>{reason=message;};
  d.setOnlineState=require('../.homeybuild/lib/BaseEcoFlowDevice').BaseEcoFlowDevice.prototype.setOnlineState.bind(d);
  await d.onInit();t.after(()=>d.onUninit());
  assert.equal(d.generationStatus(),'waiting');
  await sample(d,now,0);
  assert.equal(d.generationStatus(),'reported_zero');
  now+=180000;
  assert.equal(d.generationStatus(),'reported_zero');
  now++;await d.expireLiveReadings();
  assert.equal(d.generationStatus(),'expired_after_zero');
  assert.equal(reason,'stream_live.micro_after_zero');
  assert.equal(d.values.measure_power,null);
  now++;await d.applyQuota({powGetPv:5},{source:'mqtt',sourceSn:source,receivedAt:now});
  assert.equal(d.generationStatus(),'partial');
  assert.equal(reason,'stream_live.micro_partial');
  now++;await sample(d,now,500);
  assert.equal(d.generationStatus(),'generating');
  assert.equal(d.values.meter_power,1);
  now+=180001;await d.expireLiveReadings();
  assert.equal(d.generationStatus(),'expired_after_generation');
  assert.equal(reason,'stream_live.micro_missing');
  assert.equal(d.values.measure_power,null);
  await d.onUninit();await d.onInit();
  assert.equal(d.generationStatus(),'waiting');
});

test('micro does not charge an expired queued measurement to Energy or bridge the rejected interval',async t=>{
  let now=1000000;t.mock.method(Date,'now',()=>now);
  const {device:d}=harness({generatedWh:1000},{meter_power:1});
  await d.onInit();t.after(()=>d.onUninit());
  await sample(d,now);
  now+=240001;await sample(d,1060000);
  assert.equal(d.values.meter_power,1);
  await sample(d,now);
  assert.equal(d.values.meter_power,1);
});

test('micro rejects implausible fields and totals before accounting, including overflow and cancelling inputs',async t=>{
  let now=1000000;t.mock.method(Date,'now',()=>now);
  const {device:d}=harness({generatedWh:1000},{meter_power:1});
  await d.onInit();t.after(()=>d.onUninit());
  await sample(d,now);
  for(const values of [{powGetPv:100001,powGetPv2:0},{powGetPv:60000,powGetPv2:60000},
    {powGetPv:100900,powGetPv2:-100000},{powGetPv:620,powGetPv2:-20},
    {plugInInfoPvAmp:1e308,plugInInfoPvVol:1e308,powGetPv2:5}]) {
    now+=10000;await d.applyQuota(values,{source:'mqtt',receivedAt:now});
    assert.equal(d.values.meter_power,1);
    assert.equal(d.values.measure_power,null);
    assert.equal(d.generationStatus(),'invalid');
    now+=10000;await sample(d,now);
    assert.equal(d.values.meter_power,1);
  }
  now+=60000;await sample(d,now);
  assert.equal(d.values.meter_power,1.01);
});

test('micro counts live solar once across replay, retired sessions, reconnect and a real zero', async t=>{
  let now=1000000;t.mock.method(Date,'now',()=>now);
  const {device:d}=harness({generatedWh:1000},{meter_power:1});
  await d.onInit();t.after(()=>d.onUninit());
  const send=(epoch,extra={},watts=600)=>d.applyQuota({powGetPv:watts,powGetPv2:0},{source:'mqtt',receivedAt:now,sourceSn:source,
    mqttDelivery:{receivedAt:now,isCurrent:()=>true,retained:false,duplicate:false,connectionEpoch:epoch,...extra}});
  await send(1);
  now+=60000;await send(1);
  assert.equal(d.values.meter_power,1.01);
  for (const flags of [{retained:true},{duplicate:true},{isCurrent:()=>false}]) {
    now+=10000;await send(1,flags,3000);
    assert.equal(d.values.measure_power,600);
    assert.equal(d.values.meter_power,1.01);
  }
  now+=10000;await send(2);
  assert.equal(d.values.meter_power,1.01,'new connection anchors only');
  now+=10000;await send(1,{},4000);
  assert.equal(d.values.measure_power,600);
  now+=50000;await send(2);
  assert.equal(d.values.meter_power,1.02);
  now+=10000;await send(2,{},0);
  assert.equal(d.values.measure_power,0);
  assert.equal(d.values.meter_power,1.02);
  await d.onUninit();assert.equal(d.store.microEnergyState.generatedWh,1020);
});

test('malformed PV does not bridge a generation interval or suppress an independent grid field', async t => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 });
  await device.onInit();
  t.after(() => device.onUninit());
  await sample(device, now);
  for (const values of [
    { powGetPv: null, powGetPv2: 'invalid' },
    { powGetPv: -1, powGetPv2: 200 },
    { plugInInfoPvAmp: 2, plugInInfoPvVol: null, powGetPv2: 0 },
  ]) {
    now += 10000;
    await device.applyQuota({ ...values, gridConnectionPower: 75 }, { source: 'mqtt', receivedAt: now });
    assert.equal(device.values.measure_power, null);
    assert.equal(device.values['measure_power.pv1'], null);
    assert.equal(device.values['measure_power.grid'], 75);
    assert.equal(device.generationStatus(), 'invalid');
    now += 10000;
    await sample(device, now);
    assert.equal(device.values.meter_power, 1);
  }
  now += 60000;
  await sample(device, now);
  assert.equal(device.values.meter_power, 1.01);
});

test('a duplicate solar frame cannot displace valid REST generation, but newer live watts still win', async t => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const { device } = harness();
  let emit;
  device.homey.app.subscribeRealtime = async (_, callback) => { emit = callback; return true; };
  await device.onInit();
  t.after(() => device.onUninit());
  delete device.poll;
  const delivery = { receivedAt: now, connectionEpoch: 1, retained: false, isCurrent: () => true };
  device.readPollQuota = async () => {
    emit({ powGetPv: 1000, powGetPv2: 0 }, { ...delivery, duplicate: true });
    return { powGetPv: 125, powGetPv2: 325 };
  };
  await device.poll();
  assert.equal(device.values.measure_power, 450);
  assert.equal(device.getLiveReadingFreshness().measure_power.stale, false);
  now += 1000;
  device.readPollQuota = async () => {
    emit({ powGetPv: 100, powGetPv2: 0 }, { ...delivery, receivedAt: now, duplicate: false });
    return { powGetPv: 125, powGetPv2: 325 };
  };
  await device.poll();
  assert.equal(device.values.measure_power, 100);
});

async function linkedReports(t, initialStore = { generatedWh: 1000 }) {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const { device: d } = harness(initialStore, { meter_power: 1 });
  await d.onInit();
  t.after(() => d.onUninit());
  const send = async (offset, quota, changes = {}) => {
    now = 1000000 + offset;
    const { epoch = 1, ...context } = changes;
    await d.applyQuota(quota, {
      source: 'mqtt', sourceSn: source, receivedAt: now,
      mqttDelivery: { receivedAt: now, connectionEpoch: epoch, isCurrent: () => true, retained: false, duplicate: false },
      ...context,
    });
  };
  return { d, send, tick: step => { now = 1000000 + step * 5000; return now; } };
}

const balancedPv = { powGetPv: 300, powGetPv2: 300 };

test('micro ten minutes of complete renewable samples with intervening matching echoes count once', async t => {
  const { d, tick } = await linkedReports(t);
  for (let i = 0; i <= 120; i++) {
    const prior = d.values.meter_power;
    const echo = i % 4 === 1 ? { powGetPv: 300 } : { powGetPv2: 300 };
    const now = tick(i);
    d.quotaHandler(i % 2 ? echo : balancedPv, {
      receivedAt: now, connectionEpoch: 2, isCurrent: () => true, retained: false, duplicate: false,
    });
    await d.queueDeviceWork(async () => {});
    if (i % 2) assert.equal(d.values.meter_power, prior);
    assert.equal(d.values.measure_power, 600);
  }
  assert.equal(Math.round(d.values.meter_power * 1000), 1100);
  const c = d.getMicroCoverage();
  assert.equal(c.positiveReports, 61);
  assert.equal(c.partialReports, 60);
  assert.equal(c.coveredMs, 600000);
  assert.equal(c.confirmedEchoIntervals, 60);
  assert.equal(c.intervals, 60);
  await d.energyCheckpoint.flush();
  assert.equal(Math.round(d.store.generatedWh), 1100);
});

test('micro only closes a short matching echo bracket on the next complete report', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, balancedPv);
  await send(2000, { powGetPv: 300 });
  await send(6000, { powGetPv2: 300 });
  assert.equal(d.values.meter_power, 1);
  assert.equal(d.getReadingDiagnostics().measure_power.ageSec, 6);
  assert.equal(d.getMicroCoverage().awaitingConfirmation, true);
  await send(10000, balancedPv);
  await send(10000, balancedPv);
  await send(20000, balancedPv);
  assert.equal(Math.round((d.values.meter_power - 1) * 3600000), 600 * 20000 / 1000);
  assert.equal(d.getMicroCoverage().confirmedEchoIntervals, 1);
  assert.equal(d.getMicroCoverage().coveredMs, 20000);
});

for (const [name, mid, end, changes, span] of [
  ['changed channel', { powGetPv: 305 }, balancedPv],
  ['compensating channels', { powGetPv: 300 }, { powGetPv: 305, powGetPv2: 295 }],
  ['changed other channel', { powGetPv: 300 }, { ...balancedPv, powGetPv2: 0 }],
  ['over 10 seconds', { powGetPv: 300 }, balancedPv, {}, 10001],
  ['missing connection proof', { powGetPv: 300 }, balancedPv, { mqttDelivery: undefined }],
  ['different epoch', { powGetPv: 300 }, balancedPv, { epoch: 2 }],
  ['REST between MQTT reports', { powGetPv: 300 }, balancedPv, { source: 'rest', mqttDelivery: undefined }],
  ['queue drop', { powGetPv: 300 }, balancedPv, { accountingDiscontinuity: true }],
  ['invalid second input', { powGetPv: 300, powGetPv2: null }, balancedPv],
  ['unresolved voltage', { powGetPv: 300, plugInInfoPv2Vol: 40 }, balancedPv],
  ['no matching source', { powGetPv: 300 }, balancedPv, { sourceSn: undefined }],
]) {
  test('micro does not integrate an uncertain bracket with ' + name, async t => {
    const { d, send } = await linkedReports(t);
    await send(0, balancedPv);
    await send(5000, mid, changes);
    await send(span || 10000, end, name === 'different epoch' ? { epoch: 2 } : {});
    assert.equal(d.values.meter_power, 1);
    assert.equal(d.getMicroCoverage().coveredMs, 0);
  });
}

test('micro partial echoes cannot replace a newer tile floor or mint a zero baseline', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, balancedPv);
  await send(5000, { powGetPv: 300 });
  d.values.meter_power = 2;
  await send(10000, balancedPv);
  assert.equal(d.values.meter_power, 2);
  assert.equal(d.getMicroCoverage().coveredMs, 0);
  await send(20000, { powGetPv: 0, powGetPv2: 0 });
  assert.equal(d.getMicroCoverage().zeroReports, 1);
  assert.equal(d.getMicroCoverage().confirmedEchoIntervals, 0);
});

test('micro diagnostics distinguish a protected counter from missing generation', async t => {
  const { d, send } = await linkedReports(t, { microEnergyState: { version: 7, sourceSn: source, generatedWh: 9876 } });
  await send(0, balancedPv);
  await send(10000, balancedPv);
  assert.equal(d.getMicroCoverage().readOnly, true);
  assert.equal(d.getMicroCoverage().coveredMs, 0);
  assert.equal(d.getMicroCoverage().positiveReports, 2);
  assert.equal(d.values.meter_power, 1);
  assert.equal(d.store.microEnergyState.version, 7);
});

test('failed micro projections and checkpoint writes remain distinct after successful retry', async t => {
  const { d, send } = await linkedReports(t);
  const write = d.setCapabilityValue.bind(d);
  const store = d.setStoreValue.bind(d);
  await send(0, balancedPv);
  d.setCapabilityValue = async (key, value) => {
    if (key === 'meter_power') throw Error('synthetic projection failure');
    await write(key, value);
  };
  await send(5000, { powGetPv: 300 });
  await send(10000, balancedPv);
  assert.equal(d.values.meter_power, 1);
  assert.equal(d.getMicroCoverage().projectionFailures, 1);
  d.setStoreValue = async () => { throw Error('synthetic checkpoint failure'); };
  await assert.rejects(d.energyCheckpoint.flush(), /synthetic checkpoint/);
  d.setCapabilityValue = write;
  d.setStoreValue = store;
  await d.energyCheckpoint.flush();
  await d.expireLiveReadings();
  assert.ok(Math.abs(d.values.meter_power - (1 + 1 / 600)) < 1e-10);
  assert.equal(d.getMicroCoverage().projectionFailures, 1);
  assert.equal(d.getMicroCoverage().checkpointFailures, 1);
  assert.equal(d.getMicroCoverage().coveredMs, 10000);
});

test('a pending echo expires and never makes zero or stale generation look current', async t => {
  const { d, send, tick } = await linkedReports(t);
  await send(0, balancedPv);
  await send(5000, { powGetPv: 300 });
  tick(3);
  assert.equal(d.getMicroCoverage().awaitingConfirmation, false);
  await send(20000, { powGetPv: 0, powGetPv2: 0 });
  await send(25000, { powGetPv: 0 });
  await send(30000, { powGetPv: 0, powGetPv2: 0 });
  assert.equal(d.generationStatus(), 'reported_zero');
  assert.equal(d.getMicroCoverage().zeroReports, 2);
  assert.equal(d.values.meter_power, 1);
  assert.equal(d.getMicroCoverage().coveredMs, 10000);
});

test('micro separates energy added, rejected writes and resolved writes without a matching tile', async t => {
  const { d, send } = await linkedReports(t);
  const write = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = async (cap, value) => {
    if (cap !== 'meter_power') await write(cap, value);
  };
  await send(0, balancedPv);
  await send(120000, balancedPv);
  await d.energyCheckpoint.flush();
  const before = d.getMicroCoverage();
  assert.equal(d.store.microEnergyState.generatedWh, 1020);
  assert.equal(d.values.meter_power, 1);
  assert.equal(before.energyAdvances, 1);
  assert.equal(before.wholeWhAdvances, 1);
  assert.equal(before.projectionAttempts, 1);
  assert.equal(before.projectionFailures, 0);
  assert.equal(before.projectionUnconfirmed, 1);
  assert.equal(before.projectionConfirmed, 0);
  d.setCapabilityValue = write;
  await d.expireLiveReadings();
  await d.expireLiveReadings();
  assert.equal(d.values.meter_power, 1.02);
  assert.equal(d.getMicroCoverage().projectionAttempts, 2);
  assert.equal(d.getMicroCoverage().projectionConfirmed, 1);
  assert.equal(d.getMicroCoverage().energyAdvances, 1);
});

test('micro recognises whole Wh readback while retaining precision across low power and a restart', async t => {
  const { d, send } = await linkedReports(t);
  const write = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = (cap, value) => write(cap, cap === 'meter_power' ? Math.round(value * 1000) / 1000 : value);
  const low = { powGetPv: 3, powGetPv2: 0 };
  for (let i = 0; i <= 12; i++) await send(i * 120000, low);
  await d.energyCheckpoint.flush();
  assert.equal(d.getMicroCoverage().projectionUnconfirmed, 0);
  assert.equal(d.getMicroCoverage().energyAdvances, 12);
  assert.equal(d.getMicroCoverage().wholeWhAdvances, 1);
  assert.equal(d.values.meter_power, 1.001);
  assert.ok(Math.abs(d.store.generatedWh - 1001.2) < 1e-8);
  await d.onUninit();
  await d.onInit();
  assert.equal(d.getMicroCoverage().energyAdvances, 0);
  assert.ok(Math.abs(d.generatedWh - 1001.2) < 1e-8);
});

test('micro live packets respect a changed checkpoint owner and re-anchor after recovery', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, balancedPv);
  await d.energyCheckpoint.flush();
  const saved = d.store.microEnergyState;
  d.store.microEnergyState = { version: 1, sourceSn: 'OTHER', generatedWh: 1000 };
  await send(60000, balancedPv);
  assert.equal(d.values.meter_power, 1);
  assert.equal(d.generatedWh, 1000);
  assert.equal(d.values.measure_power, 600);
  assert.equal(d.getMicroCoverage().readOnly, true);
  d.store.microEnergyState = saved;
  await send(120000, balancedPv);
  assert.equal(d.values.meter_power, 1);
  await send(180000, balancedPv);
  assert.equal(d.values.meter_power, 1.01);
  assert.equal(d.getMicroCoverage().readOnly, false);
});

test('micro never publishes against a checkpoint replaced while a live tile write is pending', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, balancedPv);
  await d.energyCheckpoint.flush();
  const saved = d.store.microEnergyState;
  const write = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = async (cap, value) => {
    if (cap === 'measure_power') d.store.microEnergyState = { ...saved, version: 2 };
    await write(cap, value);
  };
  try {
    await send(60000, { powGetPv: 600, powGetPv2: 300 });
    assert.equal(d.values.meter_power, 1);
    assert.equal(d.store.microEnergyState.version, 2);
    assert.equal(d.getMicroCoverage().readOnly, true);
  } finally { d.store.microEnergyState = saved; }
});

test('unreadable checkpoint stops only counter work, and the next trusted reading is an anchor', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, balancedPv);
  const get = d.getStoreValue.bind(d);
  try {
    d.getStoreValue = () => { throw Error('temporary unavailability'); };
    await send(60000, { powGetPv: 400, powGetPv2: 200 });
    assert.equal(d.values['measure_power.pv1'], 400);
    assert.equal(d.getMicroCoverage().readOnly, true);
    assert.equal(d.values.meter_power, 1);
  } finally { d.getStoreValue = get; }
  await send(120000, balancedPv);
  assert.equal(d.values.meter_power, 1);
  await send(180000, balancedPv);
  assert.equal(d.values.meter_power, 1.01);
});

test('a changed state during a checkpoint write prevents a conflicting legacy mirror write', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, balancedPv);
  await d.energyCheckpoint.flush();
  await send(60000, balancedPv);
  const save = d.setStoreValue.bind(d);
  d.setStoreValue = async (key, value) => {
    await save(key, value);
    if (key === 'microEnergyState') d.store.microEnergyState = { sourceSn: 'OTHER', version: 1, generatedWh: 400 };
  };
  try {
    await assert.rejects(d.energyCheckpoint.flush(), /ownership changed/);
    assert.equal(d.store.generatedWh, 1000);
    assert.equal(d.store.microEnergyState.generatedWh, 400);
  } finally {
    d.setStoreValue = save;
    d.store.microEnergyState = { sourceSn: source, version: 1, generatedWh: 1010 };
  }
});

test('a tiny accepted interval retains sub-Wh precision and never appears as a full Wh advance', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, balancedPv);
  await send(1000, balancedPv);
  assert.ok(d.values.meter_power > 1 && d.values.meter_power < 1.001);
  assert.equal(d.getMicroCoverage().energyAdvances, 1);
  assert.equal(d.getMicroCoverage().wholeWhAdvances, 0);
  assert.equal(d.getMicroCoverage().projectionConfirmed, 1);
});

test('ten hours at 0.01 W keep fractional energy and avoid repeated whole-Wh writes', async t => {
  const { d, send } = await linkedReports(t);
  const write = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = (cap, value) => write(cap, cap === 'meter_power' ? Math.round(value * 1000) / 1000 : value);
  for (let i = 0; i <= 300; i++) await send(i * 120000, {powGetPv:0.01, powGetPv2:0});
  await d.energyCheckpoint.flush();
  assert.ok(Math.abs(d.store.microEnergyState.generatedWh - 1000.1) < 1e-8);
  assert.equal(d.values.meter_power, 1);
  const c = d.getMicroCoverage();
  assert.equal(c.subWattReports, 301);
  assert.equal(c.positiveReports, 301);
  assert.equal(c.wholeWhAdvances, 0);
  assert.equal(c.projectionAttempts, 1);
  assert.equal(c.roundedReadbacks, 1);
  assert.equal(c.roundedSkips, 299);
  await send(36120000, {powGetPv:30, powGetPv2:0});
  assert.equal(d.values.meter_power, 1.001);
  assert.equal(d.getMicroCoverage().projectionAttempts, 2);
  d.values.meter_power = null;
  await d.expireLiveReadings();
  assert.equal(d.values.meter_power, 1.001);
  assert.equal(d.getMicroCoverage().projectionAttempts, 3);
});

test('micro rejects impossible inferred power from two negative factors and a corrupt primary field', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, balancedPv);
  await send(60000, {plugInInfoPvAmp:-3, plugInInfoPvVol:-30, powGetPv2:0});
  assert.equal(d.values.measure_power, null);
  await send(90000, {powGetPv:'bad', plugInInfoPvAmp:3, plugInInfoPvVol:30, powGetPv2:0});
  assert.equal(d.values.measure_power, null);
  await send(120000, {plugInInfoPvAmp:3, plugInInfoPvVol:30, powGetPv2:0});
  assert.equal(d.values.measure_power, 90);
  assert.equal(d.generatedWh, 1000);
  assert.equal(d.getMicroCoverage().invalidReports, 2);
});

test('exact micro readbacks retain sub-Wh precision, and a loss of precision does not inflate the total', async t => {
  const { d, send } = await linkedReports(t);
  for (let i = 0; i <= 3; i++) await send(i * 60000, {powGetPv:'0.6',powGetPv2:0});
  assert.ok(Math.abs(d.values.meter_power - 1.00003) < 1e-10);
  assert.equal(d.getMicroCoverage().projectionAttempts, 3);
  assert.equal(d.getMicroCoverage().roundedReadbacks, 0);
  assert.equal(d.getMicroCoverage().roundedSkips, 0);
  await send(240000, {powGetPv:1,powGetPv2:0});
  assert.equal(d.getMicroCoverage().subWattReports, 4);
});

for (const active of ['powGetPv', 'powGetPv2']) {
  test('micro confirms only measured short spans for one varying input on ' + active, async t => {
    const { d, send } = await linkedReports(t);
    const both = watts => ({ powGetPv: 0, powGetPv2: 0, [active]: watts });
    await send(0, both(20));
    await send(5000, { [active]: 30, gridConnectionPower: 800 });
    await send(10000, { [active]: 40 });
    await send(110000, { [active]: 90 });
    await send(115000, { [active]: 80 });
    assert.equal(d.values.measure_power, 20);
    assert.equal(d.values.meter_power, 1);
    await send(120000, both(70));
    await send(120000, both(70));
    // Four 5s intervals at the lower endpoint, no credit for the 100s gap.
    assert.equal(Math.round((d.values.meter_power - 1) * 3600000), 5 * (20 + 30 + 80 + 70));
    assert.equal(d.getMicroCoverage().coveredMs, 20000);
    assert.equal(d.getMicroCoverage().singleChannelIntervals, 1);
    assert.equal(d.getMicroCoverage().confirmedEchoIntervals, 0);
    await send(125000, both(70));
    await d.energyCheckpoint.flush();
    assert.equal(Math.round((d.store.generatedWh - 1000) * 3600), 1350);
  });
}

for (const [what, replacement, changes, end, time] of [
  ['inactive side', { powGetPv: 6 }], ['other PV active at close', null, {}, { powGetPv: 7, powGetPv2: 60 }],
  ['missing power', { plugInInfoPv2Vol: 30 }], ['voltage-only other side', { powGetPv2: 40, plugInInfoPvAmp: 0 }],
  ['calculated power', { plugInInfoPv2Amp: 1, plugInInfoPv2Vol: 40 }],
  ['invalid power', { powGetPv2: null }], ['zero', { powGetPv2: 0 }],
  ['different source', null, { sourceSn: 'other' }], ['reconnect', null, { epoch: 2 }],
  ['drop', null, { accountingDiscontinuity: true }], ['missing proof', null, { mqttDelivery: undefined }],
  ['expiry', null, {}, undefined, 180001],
]) {
  test('micro rejects an unconfirmed single-input window on ' + what, async t => {
    const { d, send } = await linkedReports(t);
    await send(0, { powGetPv: 0, powGetPv2: 20 });
    await send(5000, { powGetPv2: 30 });
    await send(10000, replacement || { powGetPv2: 40 }, changes);
    await send(15000, { powGetPv2: 50 });
    await send(time || 20000, end || { powGetPv: 0, powGetPv2: 60 });
    assert.equal(d.values.meter_power, 1);
    assert.equal(d.getMicroCoverage().coveredMs, 0);
  });
}

test('a single active input echo uses the existing interval once and ignores an isolated changing sample', async t => {
  const { d, send } = await linkedReports(t);
  const both = { powGetPv: 0, powGetPv2: 60 };
  await send(0, both);
  await send(5000, { powGetPv2: 60 });
  await send(10000, both);
  await send(15000, { powGetPv2: 80 });
  await send(20000, both);
  assert.equal(d.getMicroCoverage().coveredMs, 10000);
  assert.equal(d.getMicroCoverage().confirmedEchoIntervals, 1);
  assert.equal(d.getMicroCoverage().singleChannelIntervals, 0);
});

test('micro ten minutes of confirmed variable input reaches a rounded tile and survives restart', async t => {
  const { d, send } = await linkedReports(t);
  const write = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = (cap, value) => write(cap, cap === 'meter_power' ? Math.round(value * 1000) / 1000 : value);
  // A complete frame every two minutes. The direct active channel alternates
  // between 24 W and 36 W. Each measured span contributes at its lower end.
  for (let i = 0; i <= 120; i++) {
    await send(i * 5000, { ...(i % 24 ? {} : {powGetPv: 0}), powGetPv2: i % 2 ? 36 : 24 });
  }
  const coverage = d.getMicroCoverage();
  assert.equal(coverage.singleChannelReports, 115);
  assert.equal(coverage.singleChannelIntervals, 5);
  assert.equal(coverage.singleChannelMs, 600000);
  assert.equal(coverage.coveredMs, 600000);
  assert.equal(d.values.meter_power, 1.004);
  await d.onUninit();
  assert.ok(Math.abs(d.store.microEnergyState.generatedWh - 1004) < 1e-9);
  await d.onInit();
  await send(660000, { powGetPv: 0, powGetPv2: 90 });
  assert.equal(d.values.meter_power, 1.004);
  assert.equal(d.getMicroCoverage().coveredMs, 0);
});

test('micro varying channel does not bill spans over ten seconds or carry them into the next report', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, { powGetPv: 0, powGetPv2: 30 });
  await send(10001, { powGetPv2: 20 });
  await send(20002, { powGetPv2: 40 });
  await send(30003, { powGetPv: 0, powGetPv2: 30 });
  assert.equal(d.values.meter_power, 1);
  assert.equal(d.getMicroCoverage().singleChannelMs, 0);
  await send(40003, { powGetPv: 0, powGetPv2: 30 });
  assert.equal(d.getMicroCoverage().coveredMs, 10000);
});

for (const change of ['protected store', 'higher tile']) {
  test('a partial single-input sequence is discarded on ' + change, async t => {
    const { d, send } = await linkedReports(t);
    const both = { powGetPv: 80, powGetPv2: 0 };
    await send(0, both);
    await send(5000, { powGetPv: 75 });
    const state = d.store.microEnergyState;
    if (change === 'protected store') d.store.microEnergyState = { version: 99 };
    else d.values.meter_power = 5;
    await send(10000, { powGetPv: 90 });
    d.store.microEnergyState = state;
    await send(15000, both);
    assert.equal(d.values.meter_power, change === 'higher tile' ? 5 : 1);
    assert.equal(d.getMicroCoverage().coveredMs, 0);
  });
}

test('a newer single-input reading cannot be described as the last complete zero or renew its age', async t => {
  const { d, send } = await linkedReports(t);
  await send(0, { powGetPv: 0, powGetPv2: 0 });
  await send(200, { powGetPv2: 32 });
  assert.equal(d.generationStatus(), 'partial');
  assert.equal(d.values.measure_power, 0);
  await send(5000, { powGetPv2: 38, gridConnectionPower: 38 });
  assert.equal(d.getReadingDiagnostics().measure_power.ageSec, 5);
  assert.equal(d.generationStatus(), 'partial');
  await send(10000, { powGetPv: 0, powGetPv2: 40 });
  assert.equal(d.generationStatus(), 'generating');
  assert.equal(d.values.measure_power, 40);
  assert.equal(d.getMicroCoverage().coveredMs, 0);
});

for (const active of ['powGetPv', 'powGetPv2']) {
  const inactive = active === 'powGetPv' ? 'powGetPv2' : 'powGetPv';
  const full = watts => ({ [active]: watts, [inactive]: 0 });
  test('repeated inactive zero preserves direct measured spans without renewing total on ' + active, async t => {
    const { d, send } = await linkedReports(t);
    await send(0, full(30));
    await send(4000, { [active]: 34 });
    await send(6000, { [inactive]: 0 });
    await send(8000, { [active]: 28 });
    await send(11000, { [inactive]: 0, gridConnectionPower: 750 });
    assert.equal(d.values.meter_power, 1);
    assert.equal(d.values.measure_power, 30);
    assert.equal(d.getReadingDiagnostics().measure_power.ageSec, 11);
    await send(12000, full(32));
    assert.equal(d.getMicroCoverage().coveredMs, 12000);
    assert.equal(Math.round((d.generatedWh - 1000) * 3600), 4 * (30 + 28 + 28));
  });

  test('voltage-only break saves independent measured runs and skips both adjacent gaps on ' + active, async t => {
    const { d, send } = await linkedReports(t);
    await send(0, full(20));
    await send(5000, { [active]: 30 });
    await send(10000, { [active]: 40 });
    await send(12000, { plugInInfoPvVol: 23 });
    await send(14000, { [active]: 50 });
    await send(18000, { [active]: 60 });
    assert.equal(d.values.meter_power, 1);
    await send(22000, full(70));
    // 0..10s and 14..22s. No contribution across the component-only packet.
    assert.equal(d.getMicroCoverage().coveredMs, 18000);
    assert.equal(Math.round((d.generatedWh - 1000) * 3600), 5 * (20 + 30) + 4 * (50 + 60));
    await send(22000, full(70));
    await send(27000, full(10));
    assert.equal(Math.round((d.generatedWh - 1000) * 3600), 740);
  });
}

test('sparse daytime reports on a single input move the rounded meter exactly once across restart', async t => {
  const { d, send } = await linkedReports(t);
  const write = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = (cap, v) => write(cap, cap === 'meter_power' ? Math.round(v * 1000) / 1000 : v);
  for (let i = 0; i <= 360; i++) {
    const at = i * 5000;
    if (i) await send(at - 1000, { powGetPv: 0 });
    await send(at, { ...(i % 24 ? {} : {powGetPv: 0}), powGetPv2: i % 2 ? 36 : 24, gridConnectionPower: 700 });
  }
  assert.equal(d.getMicroCoverage().singleChannelMs, 1800000);
  assert.equal(d.values.meter_power, 1.012);
  await d.onUninit();
  assert.ok(Math.abs(d.store.microEnergyState.generatedWh - 1012) < 1e-8);
  await d.onInit();
  await send(1805000, {powGetPv: 0, powGetPv2: 99});
  assert.equal(d.values.meter_power, 1.012);
});

test('inactive zeros alone neither certify a long span nor re-anchor power after expiry', async t => {
  const { d, send } = await linkedReports(t);
  const full = { powGetPv: 0, powGetPv2: 40 };
  await send(0, full);
  for (const time of [4000, 9000, 15000]) await send(time, { powGetPv: 0 });
  await send(20000, full);
  await send(25000, { powGetPv2: 30 });
  await send(29000, { powGetPv: 0 });
  await send(34000, { powGetPv: 0 });
  await send(39000, { powGetPv2: 35 });
  await send(44000, full);
  // Never connect 25..39s through the idle input.
  assert.equal(d.getMicroCoverage().coveredMs, 10000);
  assert.equal(d.getMicroCoverage().inactiveZeroReports, 5);
  assert.equal(d.getMicroCoverage().skippedLongSpans, 1);
  assert.equal(Math.round((d.generatedWh - 1000) * 3600), 325);
  await send(48000, { powGetPv2: 20 });
  await send(52000, { powGetPv2: 10 });
  await send(224001, { powGetPv: 0 });
  await d.expireLiveReadings();
  assert.equal(d.values.measure_power, null);
  await send(224002, full);
  assert.equal(d.getMicroCoverage().coveredMs, 10000);
  assert.equal(d.getMicroCoverage().partialExpired, 1);
});

test('matching inactive reports cannot revive an echo after the active side changes', async t => {
  const { d, send } = await linkedReports(t);
  const full = { powGetPv: 40, powGetPv2: 0 };
  await send(0, full);
  await send(1000, { powGetPv: 20 });
  await send(2000, { powGetPv2: 0 });
  await send(3000, full);
  assert.equal(d.getMicroCoverage().coveredMs, 0);
  await send(4000, { powGetPv2: 0 });
  await send(5000, { powGetPv: 40 });
  await send(6000, full);
  assert.equal(d.getMicroCoverage().confirmedEchoIntervals, 1);
  assert.equal(d.getMicroCoverage().singleChannelIntervals, 0);
  assert.equal(d.getMicroCoverage().coveredMs, 3000);
});

test('no joining isolated readings, no complete power synthesized from components', async t => {
  const { d, send } = await linkedReports(t);
  const full = { powGetPv: 0, powGetPv2: 25 };
  await send(0, full);
  await send(1000, { powGetPv2: 25 });
  await send(2000, { plugInInfoPv2Amp: '1.2' });
  await send(3000, { plugInInfoPv2Vol: 33 });
  await send(4000, { powGetPv2: 25 });
  await send(5000, full);
  const c = d.getMicroCoverage();
  assert.equal(c.componentBreaks, 2);
  assert.equal(c.singleChannelReports, 2);
  assert.equal(c.confirmedEchoIntervals, 0);
  assert.equal(c.coveredMs, 0);
  assert.equal(d.values.meter_power, 1);
});

for (const [name,frame,change={},close] of [
  ['zero on the active side', {powGetPv2:0}],
  ['power on the idle side', {powGetPv:5}],
  ['invalid current', {plugInInfoPvAmp:-1}],
  ['invalid voltage', {plugInInfoPv2Vol:'invalid'}],
  ['null voltage', {plugInInfoPvVol:null}],
  ['calculated partial', {plugInInfoPv2Vol:20,plugInInfoPv2Amp:2}],
  ['mixed partial', {powGetPv2:50,plugInInfoPvAmp:0}],
  ['different source', {powGetPv:0}, {sourceSn:'OTHER'}],
  ['new session at idle zero', {powGetPv:0}, {epoch:2}],
  ['queue gap at idle zero', {powGetPv:0}, {accountingDiscontinuity:true}],
  ['unproven session', {powGetPv:0}, {mqttDelivery:undefined}],
  ['both inputs active at closure', {powGetPv:0}, {}, {powGetPv:5,powGetPv2:50}],
  ['changed active input at closure', {powGetPv:0}, {}, {powGetPv:50,powGetPv2:0}],
]) {
  test('pending measured runs discarded on ' + name, async t => {
    const {d,send} = await linkedReports(t);
    const full = {powGetPv:0,powGetPv2:40};
    await send(0, full);
    await send(2000, {powGetPv2:42});
    await send(4000, {powGetPv2:45});
    await send(5000, {plugInInfoPv2Vol:30});
    assert.equal(d.getMicroCoverage().awaitingConfirmation, true);
    await send(6000, frame, change);
    await send(7000, close || full, {epoch:change.epoch || 1});
    assert.equal(d.getMicroCoverage().coveredMs, 0);
    assert.equal(d.getMicroCoverage().awaitingConfirmation, false);
    assert.equal(d.values.meter_power, 1);
  });
}

test('pending runs never persist or survive loss of ownership, restart or unconfirmed closure', async t => {
  const {d,send} = await linkedReports(t);
  const full = {powGetPv:0,powGetPv2:25};
  const prepare = async offset => {
    await send(offset + 3000, {powGetPv2:20});
    await send(offset + 6000, {powGetPv2:23});
    await send(offset + 7000, {plugInInfoPv2Amp:1});
    assert.equal(d.getMicroCoverage().awaitingConfirmation, true);
  };
  await send(0, full);
  await prepare(0);
  await d.onUninit();
  assert.equal(d.store.microEnergyState.generatedWh, 1000);
  await d.onInit();
  await send(9000, full);
  assert.equal(d.values.meter_power, 1);
  await prepare(9000);
  const previous = d.store.microEnergyState;
  d.store.microEnergyState = {version:2, sourceSn:source};
  await send(17000, {powGetPv:0});
  d.store.microEnergyState = previous;
  await send(18000, full);
  assert.equal(d.values.meter_power, 1);
  await prepare(18000);
  await send(198001, full);
  assert.equal(d.getMicroCoverage().coveredMs, 0);
  assert.equal(d.values.meter_power, 1);
});

for (const asleep of [0,0.01,120]) {
  test('a long idle interval after '+asleep+' W needs fresh complete PV and subsequent measured time', async t => {
    let now=1000000;
    t.mock.method(Date,'now',()=>now);
    const {device:d}=harness({generatedWh:1000},{meter_power:1});
    await d.onInit();t.after(()=>d.onUninit());
    const send = q => d.applyQuota(q,{source:'mqtt',sourceSn:source,receivedAt:now});
    await sample(d,now,asleep);
    now+=12*3600000;
    await d.expireLiveReadings();
    assert.equal(d.generationStatus(),asleep===0?'expired_after_zero':'expired_after_generation');
    for (const frame of [{gridConnectionPower:500},{plugInInfoPv2Vol:18},{powGetPv2:40},{powGetPv:0}]) {
      now+=5000; await send(frame);
      assert.equal(d.values.measure_power,null);
      assert.equal(d.values.meter_power,1);
      assert.equal(d.getMicroCoverage().energyAdvances,0);
    }
    now+=5000;await send({powGetPv:0,powGetPv2:36});
    assert.equal(d.generationStatus(),'generating');
    assert.equal(d.values.measure_power,36);
    assert.equal(d.values.meter_power,1);
    now+=60000;await send({powGetPv:0,powGetPv2:36});
    assert.equal(d.getMicroCoverage().coveredMs,60000);
    assert.equal(d.getMicroCoverage().energyAdvances,1);
    assert.ok(Math.abs(d.generatedWh-1000.6)<1e-7);
  });
}

test('Solar trace separates sub-Wh readback from partial input and the night gap',async t=>{
  const {d,send}=await linkedReports(t);
  d.getAvailable=()=>true;
  const write=d.setCapabilityValue.bind(d);
  d.setCapabilityValue=(cap,value)=>write(cap,cap==='meter_power'?Math.round(value*1000)/1000:value);
  await send(0,{powGetPv:0.01,powGetPv2:0});
  await send(30000,{powGetPv:0.01,powGetPv2:0});
  const proof=d.settingsSolar(Date.now()).progress;
  assert.equal(proof.status,'precision');
  assert.equal(proof.durationMs,30000);
  await send(35000,{powGetPv:0.01});
  const partial=d.settingsSolar(Date.now()).progress;
  assert.equal(partial.status,'partial');
  assert.equal(partial.receiptSec,5);
  const floor=d.generatedWh;
  await send(43200000,{powGetPv:150,powGetPv2:0});
  assert.equal(d.generatedWh,floor);
  assert.ok(d.settingsSolar(Date.now()).progress.creditSec>40000);
  await send(43210000,{powGetPv:150,powGetPv2:0});
  assert.ok(Math.abs(d.generatedWh-floor-150*10/3600)<1e-8);
});

test('sleeping micro learns a delayed explicit zero without a PV report or synthetic energy', async () => {
  const {device} = harness();
  await device.onInit();
  try {
    await device.expireLiveReadings();
    assert.equal(device.values.meter_power, undefined);
    device.values.meter_power = 0;
    await device.expireLiveReadings();
    device.values.meter_power = null;
    await device.expireLiveReadings();
    assert.equal(device.values.meter_power, 0);
    assert.equal(device.generationStatus(), 'waiting');
    assert.equal(device.lastTs, 0);
  } finally { await device.onUninit(); }
  assert.equal(device.store.microEnergyState.generatedWh, 0);
  assert.equal(device.store.generatedWh, 0);
});
