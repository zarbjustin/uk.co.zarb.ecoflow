'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

class FakeDevice {
  constructor() {
    this.store = {};
    this.values = {};
    this.settings = {};
    this.writes = [];
    this.storeWrites = [];
    this.settingsWrites = [];
    this.errors = [];
    this.data = Object.freeze({ sn: 'BK61SOLARSYNTHETIC0001' });
  }
  getData() { return this.data; }
  getStoreValue(key) { return this.store[key]; }
  getSetting(key) { return this.settings[key]; }
  hasCapability(capability) { return ['measure_power', 'meter_power'].includes(capability); }
  getCapabilityValue(capability) { return this.values[capability]; }
  async setCapabilityValue(capability, value) {
    this.writes.push({ capability, value });
    this.values[capability] = value;
  }
  async setStoreValue(key, value) { this.storeWrites.push({ key, value }); this.store[key] = value; }
  async setSettings(settings) { this.settingsWrites.push(settings); Object.assign(this.settings, settings); }
  log() {}
  error(...args) { this.errors.push(args); }
}

class OfflineClient {
  async collectStreamUnits() { return OfflineClient.discover ? OfflineClient.discover() : []; }
  async getQuota() { throw new Error('Network forbidden in solar lifecycle tests'); }
}

const originalLoad = Module._load;
let SolarDevice;
try {
  Module._load = function load(request, ...args) {
    if (request === 'homey') return { Device: FakeDevice };
    if (request === './EcoFlowClient') return { EcoFlowClient: OfflineClient };
    if (request === '../../lib/streamPairing') {
      return { collectStreamUnits: client => client.collectStreamUnits() };
    }
    return originalLoad.call(this, request, ...args);
  };
  SolarDevice = require('../.homeybuild/drivers/stream_solar/device');
} finally {
  Module._load = originalLoad;
}

function harness(store = {}, values = {}) {
  const device = new SolarDevice();
  Object.assign(device.store, store);
  Object.assign(device.values, values);
  const timers = new Map();
  let nextTimer = 0;
  device.homey = {
    __: key => key,
    settings: { get: key => ['accessKey', 'secretKey'].includes(key) ? 'synthetic-offline' : undefined },
    app: { subscribeRealtime: async () => {}, unsubscribeRealtime() {} },
    setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; },
    clearTimeout: id => timers.delete(id),
    setInterval: fn => { timers.set(++nextTimer, fn); return nextTimer; },
    clearInterval: id => timers.delete(id),
  };
  device.client = new OfflineClient();
  // These counter-only cases inject readings directly. Real route checks,
  // subscription replacement and recovery run in originalSolarRoute.test.js.
  device.originalCurrent = () => true;
  device.pollOriginal = async () => {};
  device.poll = async () => {};
  device.setOnlineState = async () => {};
  return { device, timers };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const source = 'BK61SOLARSYNTHETIC0001';
const context = receivedAt => ({ receivedAt, source: 'mqtt', sourceSn: source });
const sample = (device, receivedAt, power = 600) =>
  device.applyQuota({ powGetPvSum: power }, context(receivedAt));

test('solar clears persisted live power before a blocked optional attribution discovery', async () => {
  const wait = deferred();
  OfflineClient.discover = () => wait.promise;
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1, measure_power: 900 });
  const startup = device.onInit();
  try {
    await settle();
    assert.equal(device.values.measure_power, null);
  } finally {
    wait.resolve([]);
    OfflineClient.discover = undefined;
    await startup;
    await device.onUninit();
  }
});

test('solar accounting quarantine preserves history while same-source live power and zero remain usable', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  for (const store of [
    { generatedWh: { corrupt: true } },
    { solarEnergyState: { version: 2, sourceSn: source, generatedWh: 900000 } },
    { solarEnergyState: { version: 1, sourceSn: 'BK61OTHERINSTALLATION', generatedWh: 900000 } },
  ]) {
    const original = structuredClone(store);
    const { device } = harness(store, { meter_power: 123, measure_power: 900 });
    await device.onInit();
    await sample(device, now, 600);
    assert.equal(device.values.measure_power, 600);
    assert.equal(device.getReadingDiagnostics().measure_power.stale, false);
    now += 60000; await sample(device, now, 0);
    assert.equal(device.values.measure_power, 0);
    now++;
    await device.applyQuota({ powGetPvSum: 999 }, { ...context(now), sourceSn: 'BK61OTHERINSTALLATION' });
    assert.equal(device.values.measure_power, 0, 'foreign source still cannot refresh a quarantined device');
    await device.onUninit();
    assert.equal(device.values.meter_power, 123);
    assert.deepEqual(device.store, original);
    assert.equal(device.storeWrites.length, 0);
  }
});

test('solar startup/live SDK failures stay unknown and an overload boundary breaks only power integration', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1, measure_power: 900 });
  const write = device.setCapabilityValue.bind(device); let fail = true;
  device.setCapabilityValue = async (cap, value) => {
    if (cap === 'measure_power' && fail) throw Error('synthetic SDK failure');
    await write(cap, value);
  };
  await device.onInit();
  assert.equal(device.getReadingDiagnostics().measure_power.stale, true);
  await sample(device, now);
  assert.equal(device.getReadingDiagnostics().measure_power.applicationStatus, 'write_failed');
  fail = false; await device.expireLiveReadings();
  assert.equal(device.values.measure_power, null);
  now += 60000;
  await device.applyQuota({ powGetPvSum: 600 }, { ...context(now), accountingDiscontinuity: true });
  assert.equal(device.values.meter_power, 1);
  assert.equal(device.getReadingDiagnostics().measure_power.stale, false);
  now += 60000; await sample(device, now);
  assert.equal(device.values.meter_power, 1.01);
  await device.onUninit();
});

test('solar persisted and expired power becomes unknown independently of unrelated traffic and recovers at explicit zero', async t => {
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  const { device, timers } = harness({ generatedWh: 123000 }, { meter_power: 123, measure_power: 900 });
  await device.onInit();
  assert.equal(device.values.measure_power, null, 'persisted power is not a session receipt');
  await sample(device, now, 600);
  now += 180001;
  await device.applyQuota({ cmsBattSoc: 80 }, context(now));
  for (const tick of [...timers.values()]) tick();
  await device.applyChain;
  assert.equal(device.values.measure_power, null);
  assert.equal(device.values.meter_power, 123, 'expiry cannot change cumulative energy');
  now++;
  await sample(device, now, 0);
  assert.equal(device.values.measure_power, 0);
  assert.equal(device.values.meter_power, 123, 'expired integration anchor cannot bridge a gap');
  await device.onUninit();
});

test('solar startup retains the higher same-device projection instead of losing 4 Wh', async () => {
  const { device } = harness({ generatedWh: 123000 }, { meter_power: 123.004 });
  await device.onInit();
  assert.equal(device.values.meter_power, 123.004);
  await device.onUninit();
  assert.ok(Math.abs(device.store.generatedWh - 123004) < 1e-8);
  assert.equal(device.store.solarEnergyState.sourceSn, source);
  await device.onInit();
  await sample(device, 1000000);
  assert.equal(device.values.meter_power, 123.004);
  await device.onUninit();
});

test('solar restores validated totals, retaining zero and fractional Wh precision', async () => {
  const cases = [
    { stored: 123006.125, projected: 123.004, expected: 123.006125 },
    { stored: 0, projected: 0, expected: 0 },
    { stored: undefined, projected: 0.000000125, expected: 0.000000125 },
    ...[-1, NaN, Infinity, '123000', null].map(stored => ({
      stored, projected: 123.004125, expected: 123.004125,
    })),
    ...[undefined, null, NaN, Infinity, -1].map(projected => ({
      stored: 123004.125, projected, expected: 123.004125,
    })),
  ];
  for (const { stored, projected, expected } of cases) {
    const { device } = harness({ generatedWh: stored }, { meter_power: projected });
    await device.onInit();
    assert.equal(device.values.meter_power, expected);
    await device.onUninit();
    assert.ok(Math.abs(device.store.generatedWh - expected * 1000) < 1e-8);
  }
});

test('a new solar counter anchors at its first valid sample, not a missing startup reading', async () => {
  for (const stored of [undefined, null]) {
    const { device } = harness({ generatedWh: stored });
    await device.onInit();
    assert.equal(device.values.meter_power, undefined);
    assert.equal(device.storeWrites.length, 0);
    await sample(device, 1000000, 0);
    assert.equal(device.values.meter_power, 0);
    await sample(device, 1060000);
    assert.equal(device.values.meter_power, 0.01);
    await device.onUninit();
  }
});

test('solar preserves unrecoverable invalid history instead of silently starting over', async () => {
  for (const stored of [-1, NaN, Infinity, '0']) {
    const { device } = harness({ generatedWh: stored });
    await device.onInit();
    await sample(device, 1000000, 0);
    await sample(device, 1600000);
    await device.onUninit();
    assert.equal(device.values.meter_power, undefined);
    assert.equal(device.storeWrites.length, 0);
    assert.equal(device.store.generatedWh, stored);
  }
});

test('solar preserves unsupported formats, unrepresentable projections and unrelated source totals', async () => {
  const future = { version: 2, sourceSn: source, generatedWh: 900000 };
  const cases = [
    { store: { generatedWh: future }, projection: 123.004 },
    { store: { generatedWh: future, solarEnergyState: {
      version: 1, sourceSn: source, generatedWh: 123000,
    } }, projection: 123.004 },
    { store: { generatedWh: 900000, solarEnergyState: future }, projection: 123.004 },
    { store: { generatedWh: 900000, mainSn: 'BK61OTHERINSTALLATION' }, projection: 123.004 },
    { store: { generatedWh: 900000, mainSn: {} }, projection: 123.004 },
    { store: { generatedWh: 900000, solarEnergyState: {
      version: 1, sourceSn: 'BK61OTHERINSTALLATION', generatedWh: 900000,
    } }, projection: 123.004 },
    { store: { generatedWh: 123000 }, projection: Number.MAX_VALUE },
  ];
  for (const { store, projection } of cases) {
    const { device } = harness(store, { meter_power: projection });
    await device.onInit();
    await sample(device, 1000000);
    await sample(device, 1600000);
    await device.onUninit();
    assert.equal(device.values.meter_power, projection);
    assert.equal(device.storeWrites.length, 0);
    assert.deepEqual(device.store, store);
  }
});

test('solar recovers a malformed known-source checkpoint without losing its valid projection', async () => {
  const { device } = harness({
    generatedWh: 900000,
    solarEnergyState: { version: 1, sourceSn: source, generatedWh: Infinity },
  }, { meter_power: 123.004 });
  await device.onInit();
  await device.onUninit();
  assert.ok(Math.abs(device.store.solarEnergyState.generatedWh - 123004) < 1e-8);
});

test('solar retains fractional Wh across repeated restarts with a native rounded projection', async () => {
  const { device } = harness({ generatedWh: 123000.6 }, { meter_power: 123.001 });
  for (let restart = 0; restart < 3; restart += 1) {
    await device.onInit();
    assert.equal(device.values.meter_power, 123.001);
    await device.onUninit();
    assert.equal(device.store.generatedWh, 123000.6);
  }
});

test('solar rejects a queued old-source sample and re-anchors after binding changes', async () => {
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 });
  await device.onInit();
  await sample(device, 1000000);
  device.store.mainSn = 'BK61OTHERINSTALLATION';
  await sample(device, 1600000);
  device.store.mainSn = source;
  await device.applyQuota({ powGetPvSum: 600 }, { ...context(1700000), sourceSn: 'BK61OTHERINSTALLATION' });
  await sample(device, 1800000);
  assert.equal(device.values.meter_power, 1);
  await sample(device, 1860000);
  assert.equal(device.values.meter_power, 1.01);
  await device.onUninit();
});

test('solar does not backfill downtime, duplicate/out-of-order samples or excessive gaps', async () => {
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 });
  await device.onInit();
  await sample(device, 1000000);
  await device.onUninit();
  await device.onInit();
  await sample(device, 1600000);
  assert.equal(device.values.meter_power, 1);
  await sample(device, 1600000);
  await sample(device, 1500000);
  await sample(device, 1660000);
  assert.equal(device.values.meter_power, 1.01);
  await sample(device, 6200000);
  assert.equal(device.values.meter_power, 1.01);
  await sample(device, 6260000);
  assert.equal(device.values.meter_power, 1.02);
  await sample(device, NaN);
  await sample(device, Number.MAX_VALUE);
  await sample(device, 6900000);
  assert.equal(device.values.meter_power, 1.02);
  await device.onUninit();
  await device.onInit();
  await sample(device, 1000000);
  assert.equal(device.values.meter_power, 1.02);
  await device.onUninit();
});

test('solar re-anchors an actual clock rollback without freezing fresh power or adding downtime', async (t) => {
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 });
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  await device.onInit();
  await sample(device, now);
  now = 1060000;
  await sample(device, now);
  assert.equal(device.values.meter_power, 1.01);
  now = 460000;
  await sample(device, now, 1200);
  assert.equal(device.values.measure_power, 1200);
  assert.equal(device.values.meter_power, 1.01);
  now = 520000;
  await sample(device, now, 1200);
  assert.equal(device.values.meter_power, 1.03);
  await device.onUninit();
});

test('solar uses queued receipt times even when a power capability write is delayed', async (t) => {
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1 });
  await device.onInit();
  const hold = deferred();
  const entered = deferred();
  const write = device.setCapabilityValue.bind(device);
  device.setCapabilityValue = async (capability, value) => {
    if (capability === 'measure_power') { entered.resolve(); await hold.promise; }
    return write(capability, value);
  };
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const first = device.queueQuota({ powGetPvSum: 600 }, 'mqtt');
  await entered.promise;
  now += 60000;
  const second = device.queueQuota({ powGetPvSum: 600 }, 'mqtt');
  now += 30000;
  hold.resolve();
  await Promise.all([first, second]);
  assert.equal(device.values.meter_power, 1.01);
  await device.onUninit();
});

test('solar retries a failed projection without losing its durable counter floor', async () => {
  const { device } = harness({ generatedWh: 123004 }, { meter_power: 123 });
  const write = device.setCapabilityValue.bind(device);
  device.setCapabilityValue = async (capability, value) => {
    if (capability === 'meter_power') throw new Error('SDK unavailable');
    return write(capability, value);
  };
  await device.onInit();
  await device.onUninit();
  assert.equal(device.store.generatedWh, 123004);
  device.setCapabilityValue = write;
  await device.onInit();
  assert.equal(device.values.meter_power, 123.004);
  await device.onUninit();
});

test('solar closes failed persistence without retired retries and reconciles before reinit', async () => {
  for (const failingKey of ['solarEnergyState', 'generatedWh']) {
    const { device, timers } = harness({ generatedWh: 123000 }, { meter_power: 123.004 });
    await device.onInit();
    const retiredTimers = [...timers.values()];
    const write = device.setStoreValue.bind(device);
    let fail = true;
    device.setStoreValue = async (key, value) => {
      if (key === failingKey && fail) throw new Error('store unavailable');
      return write(key, value);
    };
    await assert.rejects(device.onUninit(), /store unavailable/);
    assert.equal(timers.size, 0);
    const writes = device.storeWrites.length;
    retiredTimers.forEach(callback => callback());
    await settle();
    assert.equal(device.storeWrites.length, writes);
    fail = false;
    await device.onInit();
    assert.equal(device.values.meter_power, 123.004);
    await device.onUninit();
    assert.ok(Math.abs(device.store.generatedWh - 123004) < 1e-8);
  }
});

test('a fresh solar instance ignores a stale legacy mirror after partial checkpoint recovery', async () => {
  const { device } = harness({
    generatedWh: 900000,
    solarEnergyState: { version: 1, sourceSn: source, generatedWh: Infinity },
  }, { meter_power: 123.004 });
  await device.onInit();
  const write = device.setStoreValue.bind(device);
  device.setStoreValue = async (key, value) => {
    if (key === 'generatedWh') throw new Error('legacy mirror unavailable');
    return write(key, value);
  };
  await assert.rejects(device.onUninit(), /legacy mirror unavailable/);
  const { device: restarted } = harness(device.store, device.values);
  await restarted.onInit();
  assert.equal(restarted.values.meter_power, 123.004);
  await restarted.onUninit();
  assert.ok(Math.abs(restarted.store.generatedWh - 123004) < 1e-8);
});

test('solar cannot retry a retired checkpoint over a newly unsupported store format', async () => {
  const { device, timers } = harness({ generatedWh: 1000 }, { meter_power: 1.004 });
  await device.onInit();
  const write = device.setStoreValue.bind(device);
  device.setStoreValue = async (key, value) => {
    if (key === 'generatedWh') throw new Error('legacy mirror unavailable');
    return write(key, value);
  };
  await assert.rejects(device.onUninit(), /legacy mirror unavailable/);
  const future = { version: 2, sourceSn: source, generatedWh: 2000 };
  device.store.solarEnergyState = future;
  await assert.rejects(device.onInit(), /checkpoint ownership changed/);
  assert.strictEqual(device.store.solarEnergyState, future);
  await assert.rejects(device.onUninit(), /checkpoint ownership changed/);
  assert.equal(timers.size, 0);
});

test('solar drains slow checkpoints and newly accepted marks before allowing reinitialization', async () => {
  const { device } = harness({ generatedWh: 1000 }, { meter_power: 1.004 });
  await device.onInit();
  const hold = deferred();
  const entered = deferred();
  const write = device.setStoreValue.bind(device);
  let first = true;
  let active = 0;
  let maxActive = 0;
  device.setStoreValue = async (key, value) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (first) { first = false; entered.resolve(); await hold.promise; }
    await write(key, value);
    active -= 1;
  };
  const checkpoint = device.energyCheckpoint.flush();
  await entered.promise;
  await sample(device, 1000000);
  await sample(device, 1060000);
  let restarted = false;
  const stopping = device.onUninit();
  const starting = device.onInit().then(() => { restarted = true; });
  await settle();
  assert.equal(restarted, false);
  hold.resolve();
  await Promise.all([checkpoint, stopping, starting]);
  assert.equal(maxActive, 1);
  assert.equal(device.values.meter_power, 1.014);
  await device.onUninit();
  assert.ok(Math.abs(device.store.generatedWh - 1014) < 1e-8);
});

test('solar teardown owns pending startup SDK and attribution work before a new lifecycle', async (t) => {
  t.after(() => { delete OfflineClient.discover; });
  for (const kind of ['projection', 'attribution']) {
    const { device, timers } = harness({ generatedWh: 123004 }, { meter_power: 123 });
    const hold = deferred();
    const entered = deferred();
    const write = device.setCapabilityValue.bind(device);
    let first = true;
    const block = async () => {
      if (first) { first = false; entered.resolve(); await hold.promise; }
    };
    if (kind === 'projection') {
      device.setCapabilityValue = async (capability, value) => {
        if (capability === 'meter_power') await block();
        return write(capability, value);
      };
    } else {
      OfflineClient.discover = async () => { await block(); return []; };
    }
    const oldStart = device.onInit();
    await entered.promise;
    const stopping = device.onUninit();
    let restarted = false;
    const newStart = device.onInit().then(() => { restarted = true; });
    await settle();
    assert.equal(restarted, false);
    hold.resolve();
    await Promise.all([oldStart, stopping, newStart]);
    assert.equal(device.settingsWrites.length, 1);
    assert.equal(timers.size, 5);
    await device.onUninit();
    assert.equal(timers.size, 0);
    delete OfflineClient.discover;
  }
});

test('solar attribution maintenance is coalesced and cannot publish after teardown', async () => {
  const { device, timers } = harness({ generatedWh: 0 }, { meter_power: 0 });
  await device.onInit();
  await device.attributionTask; // The startup lookup now runs alongside the first power read.
  const hold = deferred();
  let calls = 0;
  device.client.collectStreamUnits = async () => { calls += 1; await hold.promise; return []; };
  const tick = timers.get(device.attributionTimer);
  tick();
  tick();
  tick();
  await settle();
  assert.equal(calls, 1);
  const stopping = device.onUninit();
  hold.resolve();
  await stopping;
  assert.equal(device.settingsWrites.length, 1);
  assert.equal(timers.size, 0);
});

function linkedHouse(t, store = {}, opening = 2345.678) {
  const { device } = harness(store, { measure_power: 0, meter_power: opening });
  delete device.poll;
  device.readPollQuota = async () => ({});
  device.homey.__ = key => key;
  const main = 'ES21SOLARMAIN00001', peer = 'ES21SOLARPEER00002';
  const state = { reporter: main, other: [], shared: false, account: 'synthetic-owner', members: [source, main, peer] };
  const subscriptions = new Map();
  device.homey.app.subscribeRealtime = async (sn, handler) => { subscriptions.set(sn, handler); return true; };
  device.homey.app.unsubscribeRealtime = (sn, handler) => { if (subscriptions.get(sn) === handler) subscriptions.delete(sn); };
  device.homey.drivers = { getDriver: id => ({ getDevices: () => id === 'stream_solar' ? [device, ...state.other] : [] }) };
  const client = { getSession: async () => ({ host: 'https://api.ecoflow.com', userId: state.account }),
    getDeviceList: async () => state.members.map(sn => ({ sn, shared: sn === source && state.shared })) };
  t.mock.method(require('../.homeybuild/lib/appAuthPairing'), 'appAuthClientFromSettings', () => client);
  t.mock.method(require('../.homeybuild/lib/pairing'), 'clientFromSettings', () => ({
    getMainSn: async sn => sn === source ? state.reporter : main,
  }));
  return { device, subscriptions, main, peer, state };
}

test('original Solar switches only on confirmation and accounts fresh system PV once from the existing opening kWh', async t => {
  const opening = Number(process.env.SOLAR_TEST_OPENING_KWH || 2345.678);
  const { device, main, peer, subscriptions } = linkedHouse(t, { generatedWh: opening * 1000 }, opening);
  const id = device.getData(); let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(require('node:perf_hooks').performance, 'now', () => now);
  await device.onInit();
  const original = subscriptions.get(source);
  const preview = await device.reviewLinkedSource();
  assert.equal(preview.main, main);
  assert.equal(device.store.originalSolarBinding, undefined);
  assert.deepEqual([...subscriptions.keys()], [source]);
  await device.confirmLinkedSource(preview);
  assert.equal(device.getData(), id);
  assert.equal(device.values.meter_power, opening);
  assert.deepEqual([...subscriptions.keys()], [main]);
  const receipt = (overrides = {}) => ({ receivedAt: now, retained: false, duplicate: false, connectionEpoch: 1, isCurrent: () => true, ...overrides });
  const raw = { 'sysEnergyStreamReport-pvPwr': 150 };
  const publish = async (frame, overrides = {}) => { subscriptions.get(main)(frame, receipt(overrides)); await device.queueDeviceWork(async () => {}); };
  await publish(raw);
  assert.equal(device.values.measure_power, 150);
  assert.equal(device.values.meter_power, opening);
  now += 60000;
  original({ powGetPvSum: 800 }, receipt());
  await device.applyQuota(raw, { receivedAt: now, source: 'rest', sourceSn: main });
  await device.applyQuota(raw, { receivedAt: now, source: 'mqtt', sourceSn: peer, mqttDelivery: receipt() });
  await publish(raw, { duplicate: true }); await publish(raw, { retained: true });
  await publish(raw, { isCurrent: () => false });
  assert.equal(device.values.meter_power, opening);
  await publish(raw); await publish(raw);
  const total = (opening * 1000 + 2.5) / 1000;
  assert.equal(device.values.meter_power, total);
  now += 240000;
  await publish(raw, { connectionEpoch: 2 });
  assert.equal(device.values.meter_power, total, 'no yield across an outage');
  await device.onUninit();
  assert.equal(device.store.solarEnergyState.generatedWh, total * 1000);
  await device.onInit();
  assert.equal(device.values.meter_power, total);
  assert.deepEqual([...subscriptions.keys()], [main]);
  await device.onUninit();
});

test('original Solar rejects unowned, overlapping or changed routes and stops on relinking', async t => {
  const { device, main, state } = linkedHouse(t);
  let now = 1000000; t.mock.method(Date, 'now', () => now);
  await device.onInit();
  state.shared = true;
  await assert.rejects(device.reviewLinkedSource());
  state.shared = false;
  const preview = await device.reviewLinkedSource();
  state.other = [{ getData: () => ({ sn: main }), getStoreValue: () => undefined }];
  await assert.rejects(device.confirmLinkedSource(preview));
  assert.equal(device.store.originalSolarBinding, undefined);
  state.other = [];
  state.account = 'different-owner';
  await assert.rejects(device.confirmLinkedSource(preview));
  state.account = 'synthetic-owner';
  await device.confirmLinkedSource(preview);
  const apply = () => device.applyQuota({ 'sysEnergyStreamReport-pvPwr': 165 }, { source: 'mqtt', sourceSn: main, receivedAt: now, receivedMonoMs: now,
    mqttDelivery: { receivedAt: now, connectionEpoch: 1, retained: false, duplicate: false, isCurrent: () => true } });
  await apply();
  assert.equal(device.values.measure_power, 165);
  state.reporter = 'ES21OTHERMAIN00003'; now += 61000;
  await device.poll(); await apply();
  assert.equal(device.values.measure_power, null);
  assert.equal(device.values.meter_power, 2345.678);
  await device.onUninit();
});

test('failed Solar conversion write leaves the original source active and the confirmed switch can be retried', async t => {
  const { device, main, subscriptions } = linkedHouse(t);
  await device.onInit();
  const preview = await device.reviewLinkedSource();
  const original = device.setStoreValue.bind(device);
  device.setStoreValue = async (key, value) => {
    if (key === 'originalSolarBinding') throw Error('synthetic write failure');
    return original(key, value);
  };
  await assert.rejects(device.confirmLinkedSource(preview), /write failure/);
  assert.deepEqual([...subscriptions.keys()], [source]);
  assert.equal(device.store.originalSolarBinding, undefined);
  assert.equal(device.values.meter_power, 2345.678);
  device.setStoreValue = original;
  await device.confirmLinkedSource(await device.reviewLinkedSource());
  assert.deepEqual([...subscriptions.keys()], [main]);
  await device.onUninit();
});

test('renewing expired source ownership cannot integrate the unverified interval', async t => {
  const { device, main, subscriptions } = linkedHouse(t);
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(require('node:perf_hooks').performance, 'now', () => now);
  await device.onInit();
  await device.confirmLinkedSource(await device.reviewLinkedSource());
  const deliver = async () => {
    subscriptions.get(main)({sysEnergyStreamReport:{pvPwr:150}}, {
      receivedAt: now, connectionEpoch: 1, retained: false, duplicate: false, isCurrent: () => true,
    });
    await device.queueDeviceWork(async () => {});
  };
  await deliver(); now += 125000;
  await device.poll(); await deliver();
  assert.equal(device.values.meter_power, 2345.678);
  assert.equal(device.values.measure_power, 150);
  await device.onUninit();
});

async function convertedSolar(t) {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(require('node:perf_hooks').performance, 'now', () => now);
  const { device, main, state, subscriptions } = linkedHouse(t, { generatedWh: 500 }, 0.5);
  t.after(() => device.onUninit());
  await device.onInit();
  await device.confirmLinkedSource(await device.reviewLinkedSource());
  const send = watts => subscriptions.get(main)({ 'sysEnergyStreamReport-pvPwr': watts }, {
    receivedAt: now, retained: false, duplicate: false, connectionEpoch: 1, isCurrent: () => true,
  });
  const drain = () => device.queueDeviceWork(async () => {});
  return { device, state, main, send, drain, advance: ms => { now += ms; } };
}

test('converted Solar counts MQTT receipt intervals during a delayed SDK update', async t => {
  const r = await convertedSolar(t);
  r.send(3600); await r.drain();
  assert.equal(r.device.values.meter_power, 0.5);
  const held = deferred();
  const work = r.device.queueDeviceWork(() => held.promise);
  r.advance(5000); r.send(3600);
  r.advance(15000); held.resolve(); await work; await r.drain();
  assert.equal(r.device.values.meter_power, 0.505, '5 s at 3600 W adds 5 Wh, not 20 Wh');
  r.advance(1000); r.send(0); await r.drain();
  assert.equal(r.device.values.meter_power, 0.513);
});

test('converted Solar drops the old watts and anchors again when membership changes under the same main', async t => {
  const r = await convertedSolar(t);
  r.send(600); await r.drain();
  r.advance(59000); r.send(600); await r.drain();
  const before = r.device.values.meter_power;
  r.state.members.pop();
  r.advance(1000); await r.device.poll();
  assert.deepEqual(r.device.verified.members, [r.main]);
  const projected = r.device.values.measure_power;
  r.advance(10000); r.send(1200); await r.drain();
  assert.deepEqual({ projected, total: r.device.values.meter_power }, { projected: null, total: before });
  r.advance(3000); r.send(1200); await r.drain();
  assert.ok(Math.abs(r.device.values.meter_power - before - 0.001) < 1e-10);
});

test('converted Solar retains its interval when the inventory is only reordered', async t => {
  const r = await convertedSolar(t);
  r.send(600); await r.drain();
  const scope = r.device.verified.scope;
  r.state.members.reverse();
  r.advance(60000); await r.device.poll();
  assert.equal(r.device.verified.scope, scope);
  r.send(600); await r.drain();
  assert.equal(r.device.values.meter_power, 0.51);
});

test('converted Solar refuses to substitute processing time for missing receipt time', async t => {
  const r = await convertedSolar(t);
  r.send(600); await r.drain();
  r.advance(60000);
  await r.device.applyQuota({ 'sysEnergyStreamReport-pvPwr': 600 }, {
    receivedAt: Date.now(), source: 'mqtt', sourceSn: r.main,
    mqttDelivery: { receivedAt: Date.now(), retained: false, duplicate: false, connectionEpoch: 1, isCurrent: () => true },
  });
  assert.equal(r.device.values.measure_power, null);
  r.advance(1000); r.send(600); await r.drain();
  assert.equal(r.device.values.meter_power, 0.5);
});

test('original Solar refuses a stale linked preview and detects an original member change with the same main',async t=>{
  const {device,state,main}=linkedHouse(t);
  let now=1_000_000;
  t.mock.method(Date,'now',()=>now);
  await device.onInit();t.after(()=>device.onUninit());
  const before=device.values.meter_power;
  const preview=await device.reviewLinkedSource();
  state.members.push('BK31SOLARSECOND01');
  await assert.rejects(device.confirmLinkedSource(preview));
  const fresh=await device.reviewLinkedSource();
  assert.equal(fresh.main,main);
  assert.notEqual(fresh.membership,preview.membership);
  now+=60000;
  await assert.rejects(device.confirmLinkedSource(fresh));
  assert.equal(device.store.originalSolarBinding,undefined);
  assert.equal(device.values.meter_power,before);
  await device.confirmLinkedSource(await device.reviewLinkedSource());
  assert.deepEqual(Object.keys(device.store.originalSolarBinding).sort(),['account','main']);
  assert.equal(device.values.meter_power,before);
});

test('a converted original Solar tile drops an out-of-range system reading and cannot charge the missing time to the next sample', async t=>{
  const r=await convertedSolar(t);
  const next=async watts=>{r.advance(10000);r.send(watts);await r.drain();};
  await next(3600);
  await next(100001);
  assert.equal(r.device.values.meter_power,.5);
  assert.equal(r.device.values.measure_power,null);
  await next(3600);
  assert.equal(r.device.values.meter_power,.5);
  await next(3600);
  assert.equal(r.device.values.meter_power,.51);
});
