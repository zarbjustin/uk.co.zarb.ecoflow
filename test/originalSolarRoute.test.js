'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EcoFlowClient } = require('../.homeybuild/lib/EcoFlowClient');

const a = 'BK11SYNTHETIC0001', b = 'BK31SYNTHETIC0002', c = 'BK61SYNTHETIC0003';
const initial = 50.585;
class Device {
  getData() { return this.data; }
  getStoreValue(k) { return this.store[k]; }
  async setStoreValue(k, v) {
    if (this.failedKey === k) throw Error('write rejected');
    this.store[k] = v;
  }
  getSetting(k) { return this.settings[k]; }
  async setSettings(patch) { Object.assign(this.settings, patch); }
  hasCapability(k) { return ['measure_power', 'meter_power'].includes(k); }
  getCapabilityValue(k) { return this.values[k]; }
  async setCapabilityValue(k, v) { this.values[k] = v; }
  getAvailable() { return this.online; }
  async setAvailable() { this.online = true; }
  async setUnavailable(reason) { this.online = false; this.reason = reason; }
  log() {}
  error(...args) { this.errors.push(args); }
}
const load = Module._load;
let Solar, Driver;
try {
  Module._load = function (id, ...args) {
    if (id === 'homey') return { Device, Driver: class {} };
    return load.call(this, id, ...args);
  };
  Solar = require('../.homeybuild/drivers/stream_solar/device');
  Driver = require('../.homeybuild/drivers/stream_solar/driver');
} finally { Module._load = load; }

function fixture(t) {
  const f = {
    main: a, units: [a, b], other: {}, routes: {}, now: 1000000, reads: [], listeners: new Map(),
    keys: { accessKey: 'offline', secretKey: 'synthetic' }, store: { mainSn: a, generatedWh: initial * 1000 },
    values: { meter_power: initial, measure_power: 777 }, power: 149, timers: new Set(),
  };
  t.mock.method(Date, 'now', () => f.now);
  t.mock.method(EcoFlowClient.prototype, 'getDeviceList', async options => {
    if (options?.fresh && f.hold) await f.hold;
    if (!options?.fresh && f.attributionDelay) await f.attributionDelay;
    if (f.failed) throw Error('offline');
    return (f.skipAttribution && !options?.fresh ? [] : f.units).map(sn => ({ sn, shared: f.shared === sn }));
  });
  t.mock.method(EcoFlowClient.prototype, 'getMainSn', async (sn, options) => {
    if (sn === f.broken) throw Error('missing identity');
    if (options?.fresh) assert.ok(options.signal);
    return f.routes[sn] || f.main;
  });
  t.mock.method(EcoFlowClient.prototype, 'getQuotaAll', async (sn, options) => {
    if (options?.fresh) f.reads.push(sn);
    if (sn !== f.main) return f.silent ? {} : { powGetPvSum: 0 };
    return f.power === undefined ? {} : { powGetPvSum: f.power };
  });
  const timer = fn => { f.timers.add(fn); return fn; };
  f.start = async () => {
    const d = f.device = new Solar();
    Object.assign(d, { data: Object.freeze({ sn: a }), settings: { title: 'Keep' },
      store: f.store, values: f.values, errors: [] });
    d.homey = {
      settings: { get: k => f.keys[k] },
      __: (key, args) => key + (args?.count || ''),
      drivers: { getDriver: id => ({ getDevices: () => [...(id === 'stream_solar' ? [d] : []), ...(f.other[id] || [])] }) },
      app: {
        subscribeRealtime: async (sn, fn) => { f.listeners.set(sn, fn); return true; },
        unsubscribeRealtime: (sn, fn) => { if (f.listeners.get(sn) === fn) f.listeners.delete(sn); },
      },
      setTimeout: timer, clearTimeout: id => f.timers.delete(id),
      setInterval: timer, clearInterval: id => f.timers.delete(id),
    };
    await d.onInit();
    return d;
  };
  f.messages = async () => {
    const driver = new Driver();
    driver.homey = f.device.homey;
    const handlers = {};
    await driver.onRepair({ setHandler: (k, fn) => { handlers[k] = fn; } }, f.device);
    return handlers;
  };
  f.poll = async (delta = 61000) => { f.now += delta; await f.device.poll(); };
  f.emit = async (power, delta = 10000, handler = f.listeners.get(f.main), delivery) => {
    f.now += delta;
    handler({ powGetPvSum: power }, delivery);
    await f.device.queueDeviceWork(async () => {});
  };
  t.after(async () => {
    await f.device?.onUninit();
    assert.equal(f.listeners.size, 0);
    assert.equal(f.timers.size, 0);
  });
  return f;
}

for (const silent of [false, true]) {
  test('original Solar follows the same members across restart when the old main ' + (silent ? 'is silent' : 'reports zero'), async t => {
    const f = fixture(t);
    const first = await f.start();
    assert.equal(f.values.measure_power, 149);
    await first.onUninit();
    f.main = b; f.silent = silent; f.units.reverse(); f.now += 65000;
    const d = await f.start();
    assert.equal(d.getData().sn, a);
    assert.equal(d.getOriginalSolarReporter(), b);
    assert.equal(d.settings.pv_attribution.split('\n').length, 2);
    assert.deepEqual(f.reads, [a, b]);
    assert.deepEqual([...f.listeners.keys()], [b]);
    assert.equal(f.values.measure_power, 149);
    assert.equal(f.values.meter_power, initial);
    await f.emit(600, 60000);
    assert.equal(f.values.meter_power, 50.595);
    await d.onUninit();
    assert.equal(f.store.solarEnergyState.sourceSn, a);
    assert.equal(f.store.solarEnergyState.generatedWh, 50595);
    assert.equal(f.store.mainSn, a);
    assert.deepEqual(d.errors, []);
  });
}

test('a legacy relink requires fresh, one-shot, in-place review and keeps the old counter', async t => {
  const f = fixture(t);
  f.main = b;
  const d = await f.start();
  assert.equal(d.online, false);
  assert.equal(d.reason, 'original_solar.needsReview');
  assert.equal(f.values.measure_power, null);
  assert.equal(f.listeners.size, 0);
  assert.deepEqual(f.reads, []);
  const handlers = await f.messages();
  await assert.rejects(handlers.confirm_original_source());
  assert.deepEqual(await handlers.review_original_source(), { suffix: '0002', count: 2 });
  assert.equal(f.store.solarOriginalScope, undefined);
  assert.equal(await handlers.confirm_original_source(), true);
  await assert.rejects(handlers.confirm_original_source());
  assert.equal(d.online, true);
  assert.equal(f.values.measure_power, 149);
  assert.equal(f.values.meter_power, initial);
  assert.equal(f.store.originalSolarBinding, undefined);
  assert.equal(d.settings.title, 'Keep');
  assert.deepEqual([...f.listeners.keys()], [b]);
});

test('a live main change drops an old handler, re-anchors and counts the new reporter exactly once', async t => {
  const f = fixture(t);
  await f.start();
  const late = f.listeners.get(a);
  f.main = b;
  await f.poll();
  await f.emit(3600, 5000, late);
  assert.equal(f.values.measure_power, 149);
  assert.equal(f.values.meter_power, initial);
  await f.emit(3600, 5000);
  assert.equal(f.values.meter_power, 50.595);
  f.main = a;
  await f.poll();
  assert.equal(f.values.meter_power, 50.595);
  assert.deepEqual([...f.listeners.keys()], [a]);
});

for (const [scenario, mutate] of Object.entries({
  'split with unchanged main': f => { f.routes[b] = b; },
  'merged group': f => { f.units.push(c); },
  'shared reporter': f => { f.shared = b; f.main = b; },
  'foreign reporter': f => { f.main = c; },
  '5000 main': f => { f.main = 'ES21SYNTHETIC0042'; },
  'missing anchor': f => { f.units = [b]; f.main = b; },
  'duplicate inventory entry': f => { f.units.push(b); },
  'unresolved unit': f => { f.broken = b; },
  'no ownership evidence': f => { f.units = []; },
  'lost developer API': f => { f.failed = true; },
  'another Solar owner': f => { f.other.stream_solar = [{ getData: () => ({ sn: b }), getStoreValue() {} }]; },
  'overlapping microinverter': f => { f.other.stream_micro = [{ getData: () => ({ sn: 'BK01SYNTHETIC0003' }), getStoreValue() {} }]; },
})) {
  test('original Solar stops safely on ' + scenario, async t => {
    const f = fixture(t);
    const d = await f.start();
    const stamp = f.store.solarOriginalScope, old = f.listeners.get(a);
    mutate(f); await f.poll();
    assert.equal(f.values.measure_power, null);
    assert.equal(d.online, false);
    assert.equal(f.listeners.size, 0);
    await f.emit(1500, 5000, old);
    assert.equal(f.values.meter_power, initial);
    assert.equal(f.store.solarOriginalScope, stamp);
  });
}

for (const change of ['membership', 'credentials', 'expired', 'write', 'overlap']) {
  test('an original Solar review cannot commit after ' + change + ' failure', async t => {
    const f = fixture(t); f.main = b;
    const d = await f.start();
    const handlers = await f.messages();
    await handlers.review_original_source();
    if (change === 'membership') f.units.push(c);
    if (change === 'credentials') f.keys.accessKey = 'changed';
    if (change === 'expired') f.now += 125000;
    if (change === 'write') d.failedKey = 'solarOriginalScope';
    if (change === 'overlap') f.other.stream_micro = [{ getData: () => ({ sn: 'BK01SYNTHETIC0004' }), getStoreValue() {} }];
    await assert.rejects(handlers.confirm_original_source());
    assert.equal(f.store.solarOriginalScope, undefined);
    assert.equal(f.values.meter_power, initial);
    assert.equal(f.listeners.size, 0);
  });
}

test('no optional PV detail cannot manufacture a single unit or prevent a verified system reading', async t => {
  const f = fixture(t); f.skipAttribution = true;
  const d = await f.start();
  assert.equal(d.settings.aggregation_source, 'original_solar.group2');
  assert.equal(f.values.measure_power, 149);
  f.power = 0; await f.poll();
  assert.equal(f.values.measure_power, 0);
  assert.equal(f.values.meter_power, initial);
});

test('failure and recovery do not bridge the gap or reuse an old subscription', async t => {
  const f = fixture(t); await f.start();
  const old = f.listeners.get(a);
  f.failed = true; await f.poll();
  f.failed = false; await f.poll();
  await f.emit(999, 5000, old);
  assert.equal(f.values.measure_power, 149);
  assert.equal(f.values.meter_power, initial);
  await f.emit(3600, 5000);
  assert.equal(f.values.meter_power, 50.595);
});

test('delayed topology resolution cannot take over the next lifecycle', async t => {
  const f = fixture(t); const d = await f.start();
  let finish;
  f.hold = new Promise(resolve => { finish = resolve; });
  f.main = b;
  const pending = f.poll();
  await new Promise(resolve => setImmediate(resolve));
  await d.onUninit();
  f.hold = null; f.main = a;
  await f.start();
  finish(); await pending;
  assert.deepEqual([...f.listeners.keys()], [a]);
  assert.equal(f.values.meter_power, initial);
});

test('a relayed, duplicate, retained or retired message never adds another energy interval', async t => {
  const f = fixture(t); const d = await f.start();
  for (const delivery of [{ retained: true }, { duplicate: true }, { isCurrent: () => false }]) {
    await f.emit(999, 1000, f.listeners.get(a), delivery);
  }
  await d.applyQuota({ powGetPvSum: 999 }, { source: 'mqtt', sourceSn: b, receivedAt: f.now });
  assert.equal(f.values.measure_power, 149);
  assert.equal(f.values.meter_power, initial);
});

test('a fresh MQTT connection starts a new interval even within the live TTL', async t => {
  const f = fixture(t); await f.start();
  const frame = epoch => f.emit(3600, 1000, f.listeners.get(a), {
    connectionEpoch: epoch, retained: false, duplicate: false, isCurrent: () => true,
  });
  await frame(1);
  const before = f.values.meter_power;
  await frame(2);
  assert.equal(f.values.meter_power, before);
  await frame(2);
  assert.equal(f.values.meter_power, (before * 1000 + 1) / 1000);
});

test('a credential change during live reporting cannot publish the prior account reading', async t => {
  const f = fixture(t); const d = await f.start();
  f.keys.accessKey = 'replacement';
  await f.emit(3000);
  assert.equal(d.online, false);
  assert.equal(f.values.measure_power, null);
  assert.equal(f.values.meter_power, initial);
  assert.equal(f.listeners.size, 0);
});

test('a slow polling interval retains its REST poll when a route check is also due', async t => {
  const f = fixture(t); const d = await f.start();
  d.settings.poll_interval = 120;
  f.now += 60000;
  await d.runOriginalPoll(false);
  assert.deepEqual(f.reads, [a]);
  f.now += 60000;
  await Promise.all([d.runOriginalPoll(false), d.poll(), d.poll()]);
  assert.deepEqual(f.reads, [a, a]);
});

test('invalid Solar watts clear the tile and break integration while absent keys are ignored', async t => {
  const f = fixture(t); const d = await f.start();
  await d.applyQuota({ unrelated: 22 }, { source: 'mqtt', sourceSn: a, receivedAt: f.now });
  assert.equal(f.values.measure_power, 149);
  for (const invalid of [null, -1, 100001, 'bad']) {
    await f.emit(invalid);
    assert.equal(f.values.measure_power, null);
    await f.emit(600);
    assert.equal(f.values.meter_power, initial);
  }
});

test('a failed initial scope save cannot expose a new reporter or retire the saved energy balance', async t => {
  const f = fixture(t); const d = await f.start();
  f.units.push(c);
  await f.poll();
  const oldScope = f.store.solarOriginalScope;
  const handlers = await f.messages();
  await handlers.review_original_source();
  d.failedKey = 'solarOriginalScope';
  await assert.rejects(handlers.confirm_original_source());
  assert.equal(f.store.solarOriginalScope, oldScope);
  assert.equal(f.values.meter_power, initial);
  assert.equal(f.values.measure_power, null);
  assert.equal(f.listeners.size, 0);
});

test('unchanged main starts generation and subscribes while optional PV labels are delayed', async t => {
  const f = fixture(t);
  let release;
  f.attributionDelay = new Promise(resolve => { release = resolve; });
  const start = f.start();
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(f.values.measure_power, 149);
    assert.deepEqual([...f.listeners.keys()], [a]);
    assert.equal(f.values.meter_power, initial);
    await f.emit(600, 60000);
    assert.equal(f.values.meter_power, 50.595);
  } finally {
    release();
    await start;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.values.measure_power, 600);
  assert.equal(f.values.meter_power, 50.595);
});

test('unchanged main with a cold member list resumes only at a verified baseline', async t => {
  const f = fixture(t);
  f.units = [];
  const d = await f.start();
  assert.equal(f.values.measure_power, null);
  assert.equal(f.values.meter_power, initial);
  assert.equal(f.listeners.size, 0);
  f.units = [b, a];
  await f.poll();
  assert.equal(d.getOriginalSolarReporter(), a);
  assert.deepEqual([...f.listeners.keys()], [a]);
  assert.equal(f.values.measure_power, 149);
  assert.equal(f.values.meter_power, initial);
  await f.emit(0, 5000);
  assert.equal(f.values.measure_power, 0);
  assert.equal(f.values.meter_power, initial);
});

async function trackingFixture(t) {
  const f = fixture(t);
  f.power = 0;
  const d = await f.start();
  f.events = [];
  d.homey.flow = { getDeviceTriggerCard: id => ({ trigger: async (device, tags, state) => {
    if (device.systemAlertCurrent('solar', {}, state)) f.events.push({ id, tags });
  } }) };
  f.ref = 149;
  f.lag = 0;
  f.other.stream = [{ solarTrackingReference: main => main === a
    ? { watts: f.ref, at: f.now - f.lag } : null }];
  f.repeat = async times => {
    for (let i = 0; i < times; i++) await f.poll(60000);
  };
  return f;
}

test('a continuous verified daytime mismatch warns once, rearms on recovery and never adds estimated kWh', async t => {
  const f = await trackingFixture(t);
  await f.repeat(2);
  assert.equal(f.events.length, 0);
  await f.repeat(8);
  assert.deepEqual(f.events, [{ id: 'stream_solar_tracking_lost', tags: { watts: 149 } }]);
  assert.equal(f.values.meter_power, initial);
  f.ref = 0;
  await f.repeat(1);
  f.ref = 149;
  await f.repeat(3);
  assert.equal(f.events.length, 2);
  assert.equal(f.values.meter_power, initial);
});

test('night, delayed reference, overlap, gaps and missing scope cannot produce a Solar warning', async t => {
  const f = await trackingFixture(t);
  f.ref = 0;
  await f.repeat(3);
  f.ref = 149;
  f.lag = 31000;
  await f.repeat(3);
  f.lag = 0;
  f.other.stream.push(f.other.stream[0]);
  await f.repeat(3);
  f.other.stream.pop();
  await f.repeat(2);
  await f.poll(81000);
  await f.repeat(1);
  f.units = [];
  await f.repeat(3);
  assert.deepEqual(f.events, []);
  assert.equal(f.values.meter_power, initial);
});

test('2.18 explains positive battery PV against a flat original tile without repairing it or renewing a stale receipt',async t=>{
  const f=await trackingFixture(t);
  f.ref=150;
  await f.repeat(2);
  const before=f.values.meter_power;
  const solar=f.device.settingsSolar(f.now);
  assert.equal(solar.progress.status,'mismatch');
  assert.equal(solar.progress.receiptSec,0);
  assert.equal(solar.progress.creditSec,null);
  assert.equal(solar.main,a);
  assert.equal(f.device.settingsSolar(f.now+10000).progress.receiptSec,10);
  assert.equal(f.values.meter_power,before);
  assert.equal(f.events.length,0);
  f.ref=0;
  assert.equal(f.device.settingsSolar(f.now).progress.status,'zero');
});
