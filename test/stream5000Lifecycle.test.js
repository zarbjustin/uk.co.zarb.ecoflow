'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const captures = require('./fixtures/stream5000Telemetry.json');
const { Stream5000TimeObserver } = require('../.homeybuild/lib/stream5000TimeObserver');

// Homey's runtime exists on the hub, not in this test runner. Only replace the
// Device base class; use the real adapter, parser, role mapping and accounting.
class FakeDevice {
  constructor() {
    this.capabilities = new Set([
      'measure_battery', 'measure_power', 'battery_charging_state',
      'measure_power.load', 'measure_temperature', 'battery_soh',
      'meter_power.charged', 'meter_power.discharged',
    ]);
    this.values = {};
    this.settings = {};
    this.store = {};
    this.available = false;
    this.onlineTransitions = 0;
    this.logs = [];
    this.errors = [];
    this.options = {};
  }

  getData() { return { sn: this.sn || captures.pair.unit_a }; }
  getSetting(key) { return this.settings[key]; }
  getStoreValue(key) { return this.store[key]; }
  getCapabilityValue(key) { return this.values[key]; }
  getCapabilityOptions(key) { return this.options[key] || {}; }
  async setCapabilityOptions(key, options) { this.options[key] = options; }
  hasCapability(key) { return this.capabilities.has(key); }
  getAvailable() { return this.available; }
  async addCapability(key) { this.capabilities.add(key); }
  async removeCapability(key) { this.capabilities.delete(key); delete this.values[key]; }
  async setCapabilityValue(key, value) { this.values[key] = value; }
  async setStoreValue(key, value) { this.store[key] = value; }
  async setSettings(values) { Object.assign(this.settings, values); }
  async setAvailable() { this.available = true; this.onlineTransitions += 1; }
  async setUnavailable(message) { this.available = false; this.unavailableMessage = message; }
  async setWarning(message) { this.warning = message; }
  log(...args) { this.logs.push(args.join(' ')); }
  error(...args) { this.errors.push(args); }
}

const originalLoad = Module._load;
let classes;
try {
  Module._load = function load(request, ...args) {
    if (request === 'homey') return { Device: FakeDevice };
    return originalLoad.call(this, request, ...args);
  };
  classes = require('../.homeybuild/lib/Stream5000UnitDevice');
} finally {
  Module._load = originalLoad;
}

function varint(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    const byte = Number(n & 127n);
    n >>= 7n;
    bytes.push(byte | (n ? 128 : 0));
  } while (n);
  return Buffer.from(bytes);
}

test('follow-on configuration authority is withdrawn before stopped SDK work settles, including disabled reserve', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const h = await harness(classes.Stream5000UnitDevice);
  await h.emit(frame(Buffer.concat([varint(200), varint(2), group(30, Buffer.from([8, 0, 16, 0]))])));
  assert.equal(await h.device.configurationModeIs('custom'), true);
  assert.equal(await h.device.configurationReserveEnabled(), false);
  let release; let enter;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { enter = resolve; });
  const write = h.device.setCapabilityValue.bind(h.device);
  h.device.setCapabilityValue = async (id, value) => {
    if (id === 'measure_power.load' && value === 42) { enter(); await held; }
    return write(id, value);
  };
  const pending = h.device.queueTelemetry({ 'measure_power.load': 42 }, 100000, true);
  await entered;
  const stopped = h.device.onUninit();
  try {
    const results = await Promise.allSettled([
      h.device.configurationModeIs('custom'), h.device.configurationReserveEnabled(),
    ]);
    assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected']);
  } finally { release(); await Promise.all([pending, stopped]); }
});

test('follow-on configuration conditions reject nonfinite current time independently of display', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000UnitDevice);
  try {
    await h.emit(frame(Buffer.concat([varint(200), varint(2), group(30, Buffer.from([8, 1]))])));
    now = NaN;
    const results = await Promise.allSettled([
      h.device.configurationModeIs('custom'), h.device.configurationReserveEnabled(),
    ]);
    assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected']);
  } finally { now = 100000; await h.device.onUninit(); }
});

test('follow-on late configuration display completion is corrected at its own receipt expiry', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000UnitDevice);
  let release; let enter;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { enter = resolve; });
  const write = h.device.setCapabilityValue.bind(h.device);
  h.device.setCapabilityValue = async (id, value) => {
    if (id === 'stream_5000_mode' && value === 'custom') { enter(); await held; }
    return write(id, value);
  };
  h.deliver(frame(Buffer.concat([varint(200), varint(2)]))); await entered;
  try {
    assert.equal(await h.device.configurationModeIs('custom'), true, 'reported configuration is not a UI application predicate');
    now += 1200001;
    await assert.rejects(h.device.configurationModeIs('custom'), /unavailable/);
    release(); await h.device.applyChain;
    assert.equal(h.device.values.stream_5000_mode, null);
  } finally { release(); await h.device.applyChain; await h.device.onUninit(); }
});

test('follow-on stopped late configuration SDK completion retires its field rather than publishing the old session', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const h = await harness(classes.Stream5000UnitDevice);
  let release; let enter;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { enter = resolve; });
  const write = h.device.setCapabilityValue.bind(h.device);
  h.device.setCapabilityValue = async (id, value) => {
    if (id === 'stream_5000_mode' && value === 'custom') { enter(); await held; }
    return write(id, value);
  };
  h.deliver(frame(Buffer.concat([varint(200), varint(2)]))); await entered;
  const stopped = h.device.onUninit();
  try {
    release(); await stopped;
    assert.equal(h.device.values.stream_5000_mode, null);
    await assert.rejects(h.device.configurationModeIs('custom'), /unavailable/);
  } finally { release(); await stopped; }
});

test('reported configuration retains native receipt semantics after a failed own UI write', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const h = await harness(classes.Stream5000UnitDevice);
  const write = h.device.setCapabilityValue.bind(h.device);
  h.device.setCapabilityValue = async (id, value) => {
    if (['stream_5000_mode', 'stream_5000_backup_reserve_state'].includes(id) && value !== null) {
      throw Error('synthetic UI rejection');
    }
    return write(id, value);
  };
  try {
    await h.emit(frame(Buffer.concat([varint(200), varint(2), group(30, Buffer.from([8, 0, 16, 0]))])));
    assert.equal(h.device.values.stream_5000_mode, null);
    assert.equal(h.device.values.stream_5000_backup_reserve_state, null);
    assert.equal(await h.device.configurationModeIs('custom'), true);
    assert.equal(await h.device.configurationReserveEnabled(), false);
  } finally { await h.device.onUninit(); }
});

test('monitoring guard requires independently applied native field, matching source role and live generation', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  for (const [DeviceClass, role] of [[classes.Stream5000UnitDevice, 'system'], [classes.Stream5000PhysicalUnitDevice, 'unit']]) {
    const { device } = await harness(DeviceClass);
    const current = field => device.monitoringReadingCurrent(field, role);
    assert.throws(() => current('soc'));
    await device.queueTelemetry({ measure_battery: 0, measure_power: 0, battery_charging_state: 'idle' }, now, true);
    for (const field of ['soc', 'power', 'state']) assert.equal(current(field), true);
    assert.throws(() => device.monitoringReadingCurrent('power', role === 'unit' ? 'system' : 'unit'));
    assert.throws(() => current('temperature'));
    const power = role === 'unit' ? 'stream_unit_power_battery_flow' : 'measure_power';
    device.values[power] = 123; assert.throws(() => current('power')); device.values[power] = 0;
    now += 180001; await device.queueTelemetry({ measure_temperature: 32 }, now, true);
    assert.throws(() => current('power')); assert.throws(() => current('state')); assert.equal(current('soc'), true);
    await device.queueTelemetry({ measure_power: -20, battery_charging_state: 'discharging' }, now, true);
    assert.equal(current('power'), true);
    if (role === 'unit') { device.linkedPowerWarning = true; assert.throws(() => current('power')); assert.equal(current('soc'), true); device.linkedPowerWarning = false; }
    device.officialSocEvidence = {}; assert.throws(() => current('soc')); device.officialSocEvidence = null;
    device.deliveryGeneration++; assert.throws(() => current('soc'));
    await device.queueTelemetry({ measure_battery: 50 }, now, true); assert.equal(current('soc'), true);
    const time = now; now = NaN; assert.throws(() => current('soc')); now = time;
    await device.onUninit(); assert.throws(() => current('soc'));
  }
});

test('monitoring guard rejects a pending/failed field while unrelated fresh SOC remains usable and recovery is current', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  await device.queueTelemetry({ measure_power: 20, measure_battery: 50 }, now, true);
  const write = device.setCapabilityValue.bind(device); let release; let entered;
  const started = new Promise(resolve => { entered = resolve; });
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_power' && value === 30) { entered(); await new Promise(resolve => { release = resolve; }); throw new Error('synthetic rejection'); }
    await write(key, value);
  };
  now += 1; const applying = device.queueTelemetry({ measure_power: 30 }, now, true); await started;
  assert.throws(() => device.monitoringReadingCurrent('power', 'system'));
  assert.equal(device.monitoringReadingCurrent('soc', 'system'), true);
  release(); await applying; assert.throws(() => device.monitoringReadingCurrent('power', 'system'));
  device.setCapabilityValue = write; now += 1;
  await device.queueTelemetry({ measure_power: 0 }, now, true);
  assert.equal(device.monitoringReadingCurrent('power', 'system'), true);
  await device.onUninit();
});

test('registered monitoring AND rejects unknown even when inverted, but valid false grid comparisons may invert', async t => {
  const load = Module._load; let App;
  try {
    Module._load = function (name, ...args) {
      if (name === 'homey') return { App: class { log() {} } };
      return load.call(this, name, ...args);
    };
    App = require('../.homeybuild/app');
  } finally { Module._load = load; }
  const listeners = {};
  const app = new App();
  app.homey = { settings: { get() {}, on() {} },
    flow: { getConditionCard: id => ({ registerRunListener: fn => { listeners[id] = fn; } }) } };
  await app.onInit();
  const { device } = await harness(classes.Stream5000UnitDevice);
  const evaluate = async (args, inverted) => { const value = await listeners.stream_5000_reading_current(args); return inverted ? !value : value; };
  await assert.rejects(evaluate({ device, field: 'soc', role: 'system' }, true));
  await device.queueTelemetry({ measure_battery: 50 }, Date.now(), true);
  assert.equal(await evaluate({ device, field: 'soc', role: 'system' }, false), true);
  assert.equal(await evaluate({ device, field: 'soc', role: 'system' }, true), false);
  assert.equal(await listeners.smartmeter_grid_power_above({ device: { gridPowerAbove: () => false }, direction: 'export', watts: 100 }), false);
  await device.onUninit();
});

test('failed live write never refreshes applied age, unrelated fields cannot restore availability, zero can recover', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  await device.queueTelemetry({ 'measure_power.load': 42 }, now, true);
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'measure_power.load' && value === 100) throw new Error('synthetic SDK rejection');
    await write(key, value);
  });
  now += 10000;
  await device.queueTelemetry({ 'measure_power.load': 100, measure_temperature: 31 }, now, true);
  assert.equal(device.getAvailable(), false);
  assert.equal(device.values['measure_power.load'], null);
  assert.equal(device.values.measure_temperature, 31);
  assert.deepEqual(device.getReadingDiagnostics()['measure_power.load'], {
    ageSec: 10, receivedAgeSec: 0, stale: true, applicationStatus: 'write_failed',
  });
  assert.match(device.unavailableMessage, /could not be applied/);
  now += 1000;
  await device.queueTelemetry({ measure_temperature: 32 }, now, true);
  assert.equal(device.getAvailable(), false);
  await device.queueTelemetry({ 'measure_power.load': 0 }, now, true);
  assert.equal(device.getAvailable(), true);
  assert.equal(device.values['measure_power.load'], 0);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].applicationStatus, 'applied');
  await device.onUninit();
});

test('failed expiry clear retains failure evidence, retries independently and does not invent a receipt', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  await device.queueTelemetry({ measure_power: 100, 'measure_power.load': 42 }, now, true);
  const write = device.setCapabilityValue.bind(device);
  let reject = true;
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (reject && key === 'measure_power.load' && value === null) throw new Error('synthetic clear rejection');
    await write(key, value);
  });
  now += 180001;
  await device.checkAvailability();
  assert.equal(device.values.measure_power, null, 'other expired fields still clear');
  assert.equal(device.values['measure_power.load'], 42);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].receivedAgeSec, 180);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].applicationStatus, 'write_failed');
  assert.equal(device.getAvailable(), false);
  reject = false;
  await device.checkAvailability();
  assert.equal(device.values['measure_power.load'], null);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].applicationStatus, 'write_failed', 'clearing is not new data');
  await device.queueTelemetry({ 'measure_power.load': 0 }, now, true);
  assert.equal(device.getAvailable(), true);
  await device.onUninit();
});

test('first-frame write failure explains application failure rather than a missing connection', async (t) => {
  t.mock.method(Date, 'now', () => 100000);
  const { device } = await harness(classes.Stream5000UnitDevice);
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'measure_power.load' && value === 42) throw new Error('synthetic first write rejection');
    await write(key, value);
  });
  await device.queueTelemetry({ 'measure_power.load': 42 }, 100000, true);
  assert.equal(device.getAvailable(), false);
  assert.match(device.unavailableMessage, /could not be applied/);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].ageSec, null);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].receivedAgeSec, 0);
  await device.onUninit();
});

test('slow writes and delayed/future queued packets cannot revive expired readings', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'measure_power.load' && value === 100) now += 180001;
    await write(key, value);
  });
  await device.queueTelemetry({ 'measure_power.load': 100 }, now, true);
  assert.equal(device.values['measure_power.load'], null);
  assert.equal(device.getAvailable(), false);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].stale, true);
  await device.queueTelemetry({ 'measure_power.load': 0 }, now - 180001, true);
  await device.queueTelemetry({ 'measure_power.load': 0 }, now + 1, true);
  assert.equal(device.values['measure_power.load'], null);
  await device.queueTelemetry({ 'measure_power.load': 0 }, now, true);
  assert.equal(device.values['measure_power.load'], 0);
  assert.equal(device.getAvailable(), true);
  await device.onUninit();
});

test('accessory write/add failures stay visible and recover without Energy contribution', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  await device.queueTelemetry({ measure_battery: 50 }, now, true);
  const add = device.addCapability.bind(device);
  let reject = true;
  t.mock.method(device, 'addCapability', async key => {
    if (reject && key === 'stream_5000_socket_power') throw new Error('synthetic add rejection');
    await add(key);
  });
  await device.queueAccessories({ acSocketW: 20, directPv: { totalW: 10 } }, now);
  assert.equal(device.values.stream_5000_direct_pv, 10);
  assert.equal(device.getAvailable(), false);
  assert.equal(device.getReadingDiagnostics().stream_5000_socket_power.applicationStatus, 'write_failed');
  reject = false; now += 1000;
  await device.queueAccessories({ acSocketW: 20 }, now);
  await device.queueTelemetry({ measure_battery: 51 }, now, true);
  assert.equal(device.getAvailable(), true);
  assert.equal(device.values.stream_5000_socket_power, 20);
  assert.equal(device.hasCapability('measure_power'), false);
  assert.equal(device.hasCapability('meter_power.discharged'), false);
  await device.onUninit();
});

test('deletion during a pending write cannot promote availability or schedule later writes', async (t) => {
  t.mock.method(Date, 'now', () => 100000);
  const { device } = await harness(classes.Stream5000UnitDevice);
  const write = device.setCapabilityValue.bind(device);
  let release; let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'measure_power.load' && value === 100) { entered(); await pending; }
    await write(key, value);
  });
  const apply = device.queueTelemetry({ 'measure_power.load': 100, measure_temperature: 32 }, 100000, true);
  await started;
  const teardown = device.onUninit();
  release();
  await Promise.all([apply, teardown]);
  assert.equal(device.getAvailable(), false);
  assert.equal(device.values.measure_temperature, null);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].ageSec, null);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].applicationStatus, 'unavailable');
});

test('old/future queued deltas do not replace a fresh reading or declare its connection lost', async (t) => {
  t.mock.method(Date, 'now', () => 100000);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  await device.queueTelemetry({ 'measure_power.load': 42 }, 100000, true);
  await device.queueTelemetry({ 'measure_power.load': 100 }, 99999, true);
  await device.queueTelemetry({ 'measure_power.load': 100 }, 100001, true);
  assert.equal(device.values['measure_power.load'], 42);
  assert.equal(device.getAvailable(), true);
  assert.equal(device.getReadingDiagnostics()['measure_power.load'].applicationStatus, 'applied');
  await device.queueAccessories({ acSocketW: 100 }, -80001);
  assert.equal(device.hasCapability('stream_5000_socket_power'), false);
  await device.onUninit();
});

function group(number, payload) {
  return Buffer.concat([varint(number * 8 + 2), varint(payload.length), payload]);
}

function frame(pdata) {
  return group(1, Buffer.concat([group(1, pdata), varint(64), varint(254), varint(72), varint(39)]));
}

async function harness(DeviceClass, savedStore = {}, sn = captures.pair.unit_a, initialOptions = {}, configure) {
  const device = new DeviceClass();
  device.sn = sn;
  Object.assign(device.store, savedStore);
  Object.assign(device.options, initialOptions);
  let handler;
  let nextTimer = 0;
  const timers = new Set();
  const intervals = new Map();
  const subscriptions = new Set();
  device.homey = {
    __: (key) => key,
    app: {
      subscribeAppRealtime: async (address, callback) => { subscriptions.add(address); handler = callback; return true; },
      unsubscribeAppRealtime: address => subscriptions.delete(address),
    },
    setInterval: (callback, ms) => { timers.add(++nextTimer); intervals.set(nextTimer, { callback, ms }); return nextTimer; },
    clearInterval: id => { timers.delete(id); intervals.delete(id); },
    setTimeout: () => { timers.add(++nextTimer); return nextTimer; },
    clearTimeout: id => timers.delete(id),
  };
  if (configure) configure(device);
  await device.onInit();
  const deliver = (payload, ...delivery) => {
    const metadata = delivery.length ? delivery[0] : {
      receivedAt: Date.now(), receivedMonoMs: performance.now(),
      retained: false, duplicate: false, connectionEpoch: 1,
    };
    handler(payload, `/app/device/property/${sn}`, metadata);
  };
  return {
    device,
    intervals,
    resources: () => ({ timers: timers.size, subscriptions: subscriptions.size }),
    deliver,
    emit: async (payload, ...delivery) => {
      deliver(payload, ...delivery);
      await device.applyChain;
    },
  };
}

test('a stalled SDK write bounds a mixed-frame burst and preserves sparse receipts and qualified zero', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000PhysicalUnitDevice);
  const write = h.device.setCapabilityValue.bind(h.device);
  let release; let entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  let loadWrites = 0;
  h.device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_power.load' && value !== null) {
      loadWrites += 1;
      if (value === 42) { entered(); await blocked; }
    }
    await write(key, value);
  };
  h.device.queueTelemetry({ 'measure_power.load': 42 }, now, true);
  await started;
  now += 1;
  h.device.queueTelemetry({ measure_temperature: 31 }, now, true);
  const temperatureAt = now;
  for (let i = 0; i < 10000; i += 1) {
    now += 1;
    h.deliver(frame(group(54, group(1, Buffer.concat([
      group(1, Buffer.from(captures.pair.unit_a)), varint(16), varint(i % 100),
    ])))));
    h.deliver(frame(group(30, Buffer.concat([varint(8), varint(1), varint(16), varint(i % 100)]))));
    h.device.queueTelemetry({ 'measure_power.load': i % 2 ? 0 : 100 }, now, true);
    h.device.queueAccessories({ acSocketW: i % 2 ? 0 : 100 }, now);
    h.device.queueReadingExpiry();
  }
  const drained = h.device.applyChain;
  release();
  await drained;
  assert.ok(loadWrites <= 2, `${loadWrites} obsolete SDK load writes escaped coalescing`);
  assert.equal(h.device.values['measure_power.load'], 0);
  assert.equal(h.device.values.measure_battery, 99);
  assert.equal(h.device.values.stream_5000_socket_power, 0, 'positive observation must qualify its later zero');
  assert.equal(h.device.values.measure_temperature, 31);
  assert.equal(h.device.getAppliedReadingAt('measure_temperature'), temperatureAt);
  assert.equal(h.device.getAppliedReadingAt('measure_power.load'), now);
  assert.equal(h.device.getAppliedReadingAt('stream_5000_socket_power'), now);
  await h.device.onUninit();
});

test('coalesced power drops break integration without losing the last qualified sample', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000UnitDevice);
  await h.device.queueTelemetry({ measure_power: 1000 }, now, true);
  const before = h.device.getEnergyDiagnostics();
  const write = h.device.setCapabilityValue.bind(h.device);
  let release; let entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  h.device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_power.load' && value === 42) { entered(); await blocked; }
    await write(key, value);
  };
  h.device.queueTelemetry({ 'measure_power.load': 42 }, now, true);
  await started;
  for (const watts of [1000, 0, 500]) {
    now += 10000;
    h.device.queueTelemetry({ measure_power: watts }, now, true);
  }
  h.device.queueTelemetry({ measure_power: -900 }, now - 15000, true);
  release();
  await h.device.applyChain;
  assert.equal(h.device.values.measure_power, 500);
  assert.equal(h.device.getEnergyDiagnostics().chargedKWh, before.chargedKWh);
  assert.equal(h.device.getEnergyDiagnostics().dischargedKWh, before.dischargedKWh);
  now += 10000;
  await h.device.queueTelemetry({ measure_power: 500 }, now, true);
  assert.ok(Math.abs(h.device.getEnergyDiagnostics().chargedKWh - 500 * 10000 / 3600000000) < 1e-12);
  assert.equal(h.device.getEnergyDiagnostics().dischargedKWh, before.dischargedKWh);
  await h.device.onUninit();
});

test('a coalesced missing value cannot promote availability from a discarded usable reading', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  const write = device.setCapabilityValue.bind(device);
  let release; let entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_power.load' && value === 42) { entered(); await blocked; }
    await write(key, value);
  };
  device.queueTelemetry({ 'measure_power.load': 42 }, 100000, false);
  await started;
  device.queueTelemetry({ measure_battery: 50 }, 100000, true);
  device.queueTelemetry({ measure_battery: null }, 100000, false);
  release();
  await device.applyChain;
  assert.equal(device.values.measure_battery, null);
  assert.equal(device.getAppliedReadingAt('measure_battery'), null);
  assert.equal(device.getAvailable(), false);
  await device.onUninit();
});

test('power that expires behind a stalled SDK write cannot bridge the next accepted interval', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  await device.queueTelemetry({ measure_power: 600 }, now, true);
  const write = device.setCapabilityValue.bind(device);
  let release; let entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_power.load' && value === 42) { entered(); await blocked; }
    await write(key, value);
  };
  device.queueTelemetry({ 'measure_power.load': 42 }, now, false);
  await started;
  now += 1000;
  device.queueTelemetry({ measure_power: 1000 }, now, true);
  now += 180001;
  device.queueTelemetry({ measure_battery: 0 }, now, true);
  release();
  await device.applyChain;
  assert.equal(device.values.measure_battery, 0);
  assert.equal(device.getAppliedReadingAt('measure_battery'), now);
  assert.equal(device.getAppliedReadingAt('measure_power'), 100000, 'discarded power cannot gain a new receipt');
  now += 1000;
  await device.queueTelemetry({ measure_power: 600 }, now, true);
  assert.equal(device.getEnergyDiagnostics().chargedKWh, 0);
  now += 10000;
  await device.queueTelemetry({ measure_power: 600 }, now, true);
  assert.ok(Math.abs(device.getEnergyDiagnostics().chargedKWh - 600 * 10000 / 3600000000) < 1e-12);
  await device.onUninit();
});

test('consecutive epochs discard queued retired work and recover zero after a failed reset clear', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000UnitDevice);
  await h.device.queueTelemetry({ measure_power: 600 }, now, true);
  const write = h.device.setCapabilityValue.bind(h.device);
  let release; let entered; let failedClear = false;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const writes = [];
  h.device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_power.load' && value === 42) { entered(); await blocked; }
    if (key === 'measure_power' && value === null && !failedClear) {
      failedClear = true;
      throw new Error('synthetic reset clear failure');
    }
    writes.push({ key, value });
    await write(key, value);
  };
  h.device.queueTelemetry({ 'measure_power.load': 42 }, now, true);
  await started;
  for (const [epoch, soc] of [[1, 50], [2, 60], [3, 0]]) {
    now += 1000;
    h.deliver(frame(group(11, Buffer.concat([varint(40), varint(soc)]))), {
      receivedAt: now, receivedMonoMs: now, retained: false, duplicate: false, connectionEpoch: epoch,
    });
    if (epoch === 2) h.device.queueTelemetry({ measure_power: 999 }, now, true);
  }
  release();
  await h.device.applyChain;
  assert.equal(writes.some(({ key, value }) => key === 'measure_power' && value === 999), false);
  assert.equal(h.device.values.measure_battery, 0);
  assert.equal(h.device.getAvailable(), false, 'failed power clear must not be masked by fresh SOC');
  assert.equal(h.device.getReadingDiagnostics().measure_power.applicationStatus, 'write_failed');
  h.device.queueTelemetry({ measure_power: 0 }, now, true);
  await h.device.applyChain;
  assert.equal(h.device.values.measure_power, 0);
  assert.equal(h.device.getAvailable(), true);
  assert.equal(h.device.getEnergyDiagnostics().chargedKWh, 0);
  h.deliver(frame(group(11, Buffer.concat([varint(40), varint(99)]))), {
    receivedAt: now, receivedMonoMs: now, retained: false, duplicate: false, connectionEpoch: 2,
  });
  await h.device.applyChain;
  assert.equal(h.device.values.measure_battery, 0);
  await h.device.onUninit();
  assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
});

test('configuration application crossing a session reset starts no further retired writes', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const { device } = await harness(classes.Stream5000UnitDevice);
  device.configurationTracker = { snapshot: () => ({ values: {
    mode: { value: 'custom', stale: false }, maxChargeSocPct: { value: 65, stale: false },
  } }) };
  const write = device.setCapabilityValue.bind(device);
  let release; let entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const writes = [];
  device.setCapabilityValue = async (key, value) => {
    if (key === 'stream_5000_mode' && value === 'custom') { entered(); await blocked; }
    writes.push({ key, value });
    await write(key, value);
  };
  device.queueConfiguration();
  await started;
  device.resetDeliverySession();
  device.queueConfiguration();
  release();
  await device.applyChain;
  assert.equal(writes.some(({ key, value }) => key === 'stream_5000_charge_limit' && value === 65), false);
  assert.equal(device.values.stream_5000_mode, null);
  assert.equal(device.values.stream_5000_charge_limit, null);
  await device.onUninit();
});

test('retained and duplicate STREAM 5000 frames cannot refresh readings or integrate Energy', async t => {
    let now = 100000;
    t.mock.method(Date, 'now', () => now);
    const h = await harness(classes.Stream5000UnitDevice);
    const payload = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
    const delivery = () => ({ receivedAt: now, receivedMonoMs: now, retained: false, duplicate: false, connectionEpoch: 1 });
    await h.emit(payload, delivery());
    const before = h.device.getEnergyDiagnostics();
    const powerAt = h.device.getAppliedReadingAt('measure_power');
    assert.equal(powerAt, now);
    for (const flags of [{ retained: true }, { duplicate: true }]) {
      now += 60000;
      await h.emit(payload, { ...delivery(), ...flags });
      assert.equal(h.device.getAppliedReadingAt('measure_power'), powerAt);
      assert.equal(h.device.getEnergyDiagnostics().samples, before.samples);
      assert.equal(h.device.getEnergyDiagnostics().chargedKWh, before.chargedKWh);
      assert.equal(h.device.getEnergyDiagnostics().dischargedKWh, before.dischargedKWh);
    }
    await h.device.onUninit();
  });

test('STREAM 5000 delivery age is not renewed by a delayed subscriber callback', async t => {
    t.mock.method(Date, 'now', () => 160000);
    const h = await harness(classes.Stream5000UnitDevice);
    const payload = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
    await h.emit(payload, { receivedAt: 100000, receivedMonoMs: 100000, retained: false, duplicate: false, connectionEpoch: 1 });
    assert.equal(h.device.getAppliedReadingAt('measure_power'), 100000);
    assert.equal(h.device.getReadingDiagnostics().measure_power.ageSec, 60);
    await h.device.onUninit();
  });

test('STREAM 5000 socket epochs clear session evidence and re-anchor Energy without backfill', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000UnitDevice);
  const power = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
  const config = frame(group(30, Buffer.concat([varint(8), varint(1), varint(16), varint(40)])));
  const delivery = epoch => ({ receivedAt: now, receivedMonoMs: now, retained: false, duplicate: false, connectionEpoch: epoch });
  await h.emit(power, delivery(1));
  await h.emit(config, delivery(1));
  const before = h.device.getEnergyDiagnostics();
  now += 60000;
  await h.emit(frame(group(11, Buffer.concat([varint(40), varint(61)]))), delivery(2));
  assert.equal(h.device.getAppliedReadingAt('measure_power'), null);
  assert.equal(h.device.values.stream_5000_backup_reserve, null);
  await assert.rejects(h.device.configurationReserveEnabled(), /unavailable/);
  await h.emit(power, delivery(2));
  assert.equal(h.device.getEnergyDiagnostics().chargedKWh, before.chargedKWh);
  assert.equal(h.device.getEnergyDiagnostics().dischargedKWh, before.dischargedKWh);
  const samples = h.device.getEnergyDiagnostics().samples;
  now += 1000;
  await h.emit(power, delivery(1));
  assert.equal(h.device.getEnergyDiagnostics().samples, samples, 'retired socket callbacks are rejected');
  await h.device.onUninit();
});

test('invalid STREAM 5000 delivery metadata cannot fabricate a fresh reading', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const h = await harness(classes.Stream5000UnitDevice);
  const payload = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
  const valid = { receivedAt: 100000, receivedMonoMs: 100000, retained: false, duplicate: false, connectionEpoch: 1 };
  for (const bad of [{ receivedAt: null }, { receivedAt: 100001 }, { receivedAt: NaN },
    { receivedMonoMs: -1 }, { retained: undefined }, { connectionEpoch: 0 }, { connectionEpoch: 1.5 }]) {
    await h.emit(payload, { ...valid, ...bad });
    assert.equal(h.device.getAppliedReadingAt('measure_power'), null);
    assert.equal(h.device.getEnergyDiagnostics().samples, 0);
  }
  await h.device.onUninit();
});

test('missing transport metadata cannot refresh STREAM 5000 evidence or Energy', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000UnitDevice);
  const payload = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
  await h.emit(payload);
  const receipt = h.device.getAppliedReadingAt('measure_power');
  now += 60000;
  const energy = h.device.getEnergyDiagnostics();
  for (const missing of [undefined, null]) {
    await h.emit(payload, missing);
    assert.equal(h.device.getAppliedReadingAt('measure_power'), receipt);
    assert.deepEqual(h.device.getEnergyDiagnostics(), energy);
  }
  await h.device.onUninit();
});

test('accessory capability creation crossing a reset cannot publish retired numeric readings', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const h = await harness(classes.Stream5000UnitDevice);
  let release;
  let started;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const add = h.device.addCapability.bind(h.device);
  h.device.addCapability = async key => { started(); await blocked; await add(key); };
  const writes = [];
  const write = h.device.setCapabilityValue.bind(h.device);
  h.device.setCapabilityValue = async (key, value) => { writes.push({ key, value }); await write(key, value); };
  const queued = h.device.queueAccessories({ acSocketW: 20 }, 100000);
  await entered;
  const reset = h.device.resetDeliverySession();
  release();
  await queued; await reset;
  assert.equal(writes.some(item => item.key === 'stream_5000_socket_power' && item.value === 20), false);
  assert.equal(h.device.getAppliedReadingAt('stream_5000_socket_power'), null);
  await h.device.onUninit();
});

test('peer qualification survives socket epochs and never re-admits aggregate power as unit power', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const pv = require('./fixtures/stream5000PvResearch.json');
  const h = await harness(classes.Stream5000PhysicalUnitDevice, {}, pv.unit_b);
  const delivery = epoch => ({ receivedAt: 100000, receivedMonoMs: 100000,
    retained: false, duplicate: false, connectionEpoch: epoch });
  await h.emit(frame(Buffer.from(pv.frames[2].pdata_hex, 'hex')), delivery(1));
  assert.equal(h.device.values.stream_unit_power_battery_flow, null);
  await h.emit(Buffer.alloc(0), delivery(2));
  const mapped = h.device.mapTelemetry({ battW: -900 });
  await h.device.queueTelemetry(h.device.capabilityValuesForRole(mapped), 100000, true);
  assert.equal(h.device.values.stream_unit_power_battery_flow, null);
  assert.equal(h.device.values.battery_charging_state, null);
  assert.equal(h.device.getAppliedReadingAt('stream_unit_power_battery_flow'), null);
  await h.device.onUninit();
});

test('physical expiry timer clears watts/state within five seconds without running connection recovery', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000PhysicalUnitDevice);
  const { device } = h;
  const expiry = [...h.intervals.values()].find(x => x.ms === 5000);
  assert.ok(expiry);
  assert.ok([...h.intervals.values()].some(x => x.ms === 60000), 'connection watchdog remains unchanged');
  device.lastTelemetryAt = now;
  await device.queueTelemetry({ measure_power: 0, battery_charging_state: 'idle', measure_temperature: 21 }, now, true);
  now += 180000;
  device.lastTelemetryAt = now; // Real frame handling, outside queueTelemetry, records connection liveness.
  expiry.callback(); await device.applyChain; await Promise.resolve();
  assert.equal(device.values.stream_unit_power_battery_flow, 0, 'inclusive boundary is still fresh');
  now += 1;
  device.lastTelemetryAt = now;
  await device.queueTelemetry({ measure_temperature: 22 }, now, true);
  expiry.callback(); await device.applyChain; await Promise.resolve();
  assert.equal(device.values.stream_unit_power_battery_flow, null);
  assert.equal(device.values.battery_charging_state, null);
  assert.equal(device.values.measure_temperature, 22);
  assert.equal(device.values.stream_5000_reading_status, 'last_reported_standby');
  assert.equal(device.getAvailable(), true);
  assert.equal(device.subscriptionAttempts, 1, 'local expiry does not resubscribe');
  now += 1000;
  await device.queueTelemetry({ measure_power: -120, battery_charging_state: 'discharging' }, now, true);
  expiry.callback(); await device.applyChain; await Promise.resolve();
  assert.equal(device.values.stream_unit_power_battery_flow, -120, 'fresh recovery wins over the old deadline');
  assert.equal(device.values.stream_5000_reading_status, 'live');
  await device.onUninit();
  assert.equal(h.intervals.size, 0);
  expiry.callback(); await device.applyChain;
  assert.equal(h.resources().timers, 0, 'late timer callbacks do not restart work');
  const system = await harness(classes.Stream5000UnitDevice);
  assert.equal([...system.intervals.values()].some(x => x.ms === 5000), false, 'aggregate scheduling/accounting unchanged');
  await system.device.onUninit();
});

test('physical expiry timer coalesces slow clears and retries failures without renewing receipt age', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000PhysicalUnitDevice);
  const { device } = h;
  const expiry = [...h.intervals.values()].find(x => x.ms === 5000);
  await device.queueTelemetry({ measure_power: 0, battery_charging_state: 'idle' }, now, true);
  now += 180001;
  const write = device.setCapabilityValue.bind(device);
  let release; let entered; let attempts = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'stream_unit_power_battery_flow' && value === null && ++attempts === 1) {
      entered(); await pending; throw new Error('synthetic slow clear failure');
    }
    await write(key, value);
  });
  expiry.callback(); await started;
  const queued = device.applyChain;
  expiry.callback(); expiry.callback();
  assert.equal(device.applyChain, queued, 'only one expiry operation may be pending');
  release(); await device.applyChain; await Promise.resolve(); await Promise.resolve();
  assert.equal(device.values.battery_charging_state, null, 'failure cannot block other expired tiles');
  assert.equal(device.getReadingDiagnostics().stream_unit_power_battery_flow.applicationStatus, 'write_failed');
  now += 5000;
  expiry.callback(); await device.applyChain; await Promise.resolve();
  assert.equal(device.values.stream_unit_power_battery_flow, null);
  assert.equal(device.getReadingDiagnostics().stream_unit_power_battery_flow.ageSec, 185);
  await device.onUninit();
});

test('sparse idle has an explicit last-reported tile without reviving expired watts, state or accounting', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  assert.equal(device.values.stream_5000_reading_status, 'waiting');
  const send = async (values) => { device.lastTelemetryAt = now; await device.queueTelemetry(values, now, true); };
  await send({ measure_power: 0, battery_charging_state: 'idle' });
  assert.equal(device.values.stream_5000_reading_status, 'live');
  now += 180001;
  await send({ measure_temperature: 21 });
  await device.checkAvailability();
  assert.equal(device.values.stream_unit_power_battery_flow, null);
  assert.equal(device.values.battery_charging_state, null);
  assert.equal(device.values.stream_5000_reading_status, 'last_reported_standby');
  assert.equal(device.getBatteryReadingStatusDiagnostics().live, false);
  assert.equal(device.getPhysicalPowerDiagnostics().status, 'waiting_for_unit_evidence');
  assert.equal(device.getReadingDiagnostics().stream_unit_power_battery_flow.stale, true);
  assert.equal(device.energySamples, 0);
  assert.equal(device.hasCapability('measure_power'), false);
  now = 1300001;
  await send({ measure_temperature: 22 });
  await device.checkAvailability();
  assert.equal(device.values.stream_5000_reading_status, 'expired');
  await send({ measure_power: -100, battery_charging_state: 'discharging' });
  assert.equal(device.values.stream_5000_reading_status, 'live');
  assert.equal(device.values.stream_unit_power_battery_flow, -100);
  assert.equal(device.getBatteryReadingStatusDiagnostics().lastStandbyAgeSec, null);
  await device.onUninit();
});

test('presentation resets across reconnect and failed writes; aggregate gets no presentation tile', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  device.lastTelemetryAt = now;
  await device.queueTelemetry({ measure_power: 0, battery_charging_state: 'idle' }, now, true);
  now += 180001;
  await device.checkAvailability();
  assert.equal(device.values.stream_5000_reading_status, 'last_reported_standby');
  await device.resubscribe();
  assert.notEqual(device.getBatteryReadingStatusDiagnostics().status, 'last_reported_standby');
  // A fresh unrelated delta after reconnect does not resurrect an old zero/idle pair.
  device.lastTelemetryAt = now;
  await device.queueTelemetry({ measure_temperature: 22 }, now, true);
  assert.notEqual(device.values.stream_5000_reading_status, 'last_reported_standby');
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'stream_unit_power_battery_flow' && value === 0) throw new Error('synthetic failure');
    await write(key, value);
  });
  await device.queueTelemetry({ measure_power: 0, battery_charging_state: 'idle' }, now, true);
  assert.equal(device.values.stream_5000_reading_status, 'write_failed');
  assert.equal(device.getBatteryReadingStatusDiagnostics().lastStandbyAgeSec, null);
  await device.onUninit();
  const aggregate = (await harness(classes.Stream5000UnitDevice)).device;
  assert.equal(aggregate.hasCapability('stream_5000_reading_status'), false);
  assert.equal(aggregate.getBatteryReadingStatusDiagnostics(), null);
  await aggregate.onUninit();
});

test('optional presentation tile failure cannot prevent subscription or valid battery readings', async () => {
  const { device, resources } = await harness(classes.Stream5000PhysicalUnitDevice, {}, captures.pair.unit_a, {}, d => {
    const add = d.addCapability.bind(d);
    d.addCapability = async key => {
      if (key === 'stream_5000_reading_status') throw new Error('synthetic tile failure');
      return add(key);
    };
  });
  assert.equal(resources().subscriptions, 1);
  device.lastTelemetryAt = Date.now();
  await device.queueTelemetry({ measure_power: 0, battery_charging_state: 'idle' }, Date.now(), true);
  assert.equal(device.values.stream_unit_power_battery_flow, 0);
  assert.equal(device.getAvailable(), true);
  await device.onUninit();
});

test('slow presentation writes stay ordered with newer telemetry and presentation failures clear best-effort', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  device.lastTelemetryAt = now;
  await device.queueTelemetry({ measure_power: 0, battery_charging_state: 'idle' }, now, true);
  now += 180001;
  device.lastTelemetryAt = now;
  let release, entered;
  const began = new Promise(resolve => { entered = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'stream_5000_reading_status' && value === 'last_reported_standby') {
      entered(); await paused;
    }
    await write(key, value);
  });
  const checking = device.checkAvailability();
  await began;
  now += 1;
  const newer = device.queueTelemetry({ measure_power: -100, battery_charging_state: 'discharging' }, now, true);
  release(); await checking; await newer;
  assert.equal(device.values.stream_5000_reading_status, 'live');
  assert.equal(device.values.stream_unit_power_battery_flow, -100);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'stream_5000_reading_status' && value !== null) throw new Error('synthetic status rejection');
    await write(key, value);
  });
  now += 180001;
  device.lastTelemetryAt = now;
  await device.checkAvailability();
  assert.equal(device.values.stream_5000_reading_status, null);
  assert.equal(device.getAvailable(), true, 'optional display failure does not disconnect valid telemetry');
  await device.onUninit();
});

test('timer observer cannot be activated by saved settings, stored flags, normal frames or settings changes', async () => {
  const h = await harness(classes.Stream5000PhysicalUnitDevice, { time_observer_enabled: true },
    captures.pair.unit_a, {}, device => { device.settings.time_observer_enabled = true; });
  await h.emit(frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex')));
  await h.device.onSettings({ newSettings: { time_observer_enabled: true }, changedKeys: ['time_observer_enabled'] });
  assert.equal(h.device.getTimeObserverDiagnostics().status, 'disabled');
  assert.equal(h.device.getTimeObserverDiagnostics().inspectedFrames, 0);
  assert.equal(h.device.getTimeObserverDiagnostics().retainedSamples, 0);
  assert.deepEqual(h.device.timeObserver.readEvidence().samples, []);
  assert.equal(h.device.values.measure_battery, 87);
  assert.equal(h.resources().subscriptions, 1);
  assert.equal(h.resources().timers, 2, 'connection watchdog plus local reading expiry; observer remains disabled');
  await h.device.onUninit();
  assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
});

test('test-only passive observer does not alter telemetry, availability, accounting, logs or resources', async (t) => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const baseline = await harness(classes.Stream5000UnitDevice);
  const observed = await harness(classes.Stream5000UnitDevice);
  // Explicit local injection only: current device runtime never starts/enables one.
  observed.device.timeObserver = new Stream5000TimeObserver(captures.pair.unit_a, true, () => now);
  assert.equal(observed.device.timeObserver.start(), true);
  const payload = frame(Buffer.concat([group(11, Buffer.concat([varint(40), varint(61)])),
    group(12, Buffer.concat([varint(32), varint(250)])), group(33, Buffer.concat([varint(80), varint(1234)]))]));
  for (let count = 0; count < 3; count++) {
    await baseline.emit(payload); await observed.emit(payload); now += 5000;
  }
  assert.deepEqual(observed.device.values, baseline.device.values);
  assert.deepEqual(observed.device.getEnergyDiagnostics(), baseline.device.getEnergyDiagnostics());
  assert.equal(observed.device.available, baseline.device.available);
  assert.deepEqual(observed.resources(), baseline.resources());
  assert.equal(observed.device.getTimeObserverDiagnostics().retainedSamples, 3);
  assert.doesNotMatch(JSON.stringify(observed.device.getTimeObserverDiagnostics()), /receivedAt|f33|1234|TESTUNIT/);
  assert.doesNotMatch(JSON.stringify(observed.device.logs), /f33|1234/);
  assert.deepEqual(observed.device.logs, baseline.device.logs);
  assert.deepEqual(observed.device.store, baseline.device.store);
  await observed.device.onUninit(); await baseline.device.onUninit();
  assert.deepEqual(observed.device.timeObserver.readEvidence().samples, []);
  await observed.emit(payload); // A late callback after teardown cannot revive research or readings.
  assert.deepEqual(observed.device.timeObserver.readEvidence().samples, []);
  assert.deepEqual(observed.resources(), { timers: 0, subscriptions: 0 });
});

test('existing watchdog expires passive evidence and reconnect discards it without automatic restart', async (t) => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000PhysicalUnitDevice);
  h.device.timeObserver = new Stream5000TimeObserver(captures.pair.unit_a, true, () => now);
  h.device.timeObserver.start();
  await h.emit(frame(group(11, Buffer.concat([varint(40), varint(61)]))));
  assert.equal(h.device.getTimeObserverDiagnostics().retainedSamples, 1);
  now += 120000;
  await h.device.checkAvailability();
  assert.equal(h.device.getTimeObserverDiagnostics().reason, 'time_limit');
  now += 480000;
  await h.device.checkAvailability();
  assert.equal(h.device.getTimeObserverDiagnostics().reason, 'retention_expired');
  assert.deepEqual(h.device.timeObserver.readEvidence().samples, []);
  h.device.timeObserver = new Stream5000TimeObserver(captures.pair.unit_a, true, () => now);
  h.device.timeObserver.start();
  await h.emit(frame(group(11, Buffer.concat([varint(40), varint(61)]))));
  assert.equal(h.device.getTimeObserverDiagnostics().retainedSamples, 1);
  await h.device.resubscribe();
  assert.equal(h.device.getTimeObserverDiagnostics().status, 'stopped');
  await h.emit(frame(group(11, Buffer.concat([varint(40), varint(60)]))));
  assert.equal(h.device.getTimeObserverDiagnostics().retainedSamples, 0);
  assert.equal(h.resources().subscriptions, 1);
  await h.device.onUninit();
  assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
});

test('an unexpected optional observer error cannot block production frame handling or leak error content', async () => {
  const h = await harness(classes.Stream5000PhysicalUnitDevice);
  h.device.timeObserver.observe = () => { throw new Error('PRIVATE_CANDIDATE'); };
  await h.emit(frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex')));
  assert.equal(h.device.values.measure_battery, 87);
  assert.equal(h.device.getAvailable(), true);
  assert.doesNotMatch(JSON.stringify([...h.device.logs, ...h.device.errors]), /PRIVATE_CANDIDATE/);
  await h.device.onUninit();
});

test('5000 physical monitoring still starts when optional scope-title metadata cannot be read', async () => {
  const h = await harness(classes.Stream5000PhysicalUnitDevice, {}, captures.pair.unit_a, {}, device => {
    device.getCapabilityOptions = cap => { throw new Error(`Invalid Capability: ${cap}`); };
  });
  assert.equal(h.resources().subscriptions, 1);
  await h.emit(frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex')));
  assert.equal(h.device.values.measure_battery, 87);
  assert.equal(h.device.hasCapability('measure_power'), false);
  await h.device.onUninit();
  assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
});

test('an optional reserve-status tile add failure does not lose the device or its subscription', async () => {
  const h = await harness(classes.Stream5000PhysicalUnitDevice, {}, captures.pair.unit_a, {}, device => {
    const add = device.addCapability.bind(device);
    device.addCapability = async cap => {
      if (cap === 'stream_5000_backup_reserve_state') throw new Error('synthetic optional capability failure');
      await add(cap);
    };
  });
  assert.equal(h.resources().subscriptions, 1);
  assert.equal(h.device.hasCapability('stream_5000_backup_reserve_state'), false);
  await h.emit(frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex')));
  assert.equal(h.device.values.measure_battery, 87);
  assert.equal(h.device.getAvailable(), true);
  assert.equal(h.device.hasCapability('measure_power'), false);
  assert.equal(h.device.hasCapability('meter_power.discharged'), false);
  await h.device.onUninit();
  assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
});

test('failed startup configuration clear preserves the subscription, clears other tiles and retries', async t => {
  t.mock.method(Date, 'now', () => 100000);
  let reject = true;
  const h = await harness(classes.Stream5000PhysicalUnitDevice, {}, captures.pair.unit_a, {}, device => {
    t.after(() => device.onUninit());
    device.values.stream_5000_mode = 'custom';
    const write = device.setCapabilityValue.bind(device);
    device.setCapabilityValue = async (cap, value) => {
      if (reject && cap === 'stream_5000_mode' && value === null) throw Error('synthetic startup clear failure');
      await write(cap, value);
    };
  });
  assert.equal(h.resources().subscriptions, 1);
  assert.equal(h.device.values.stream_5000_backup_reserve, null);
  assert.deepEqual(h.device.getConfigurationDiagnostics().values, {});
  await assert.rejects(h.device.configurationModeIs('custom'), /unavailable/);
  assert.ok(h.device.errors.some(args => args.join(' ').includes('startup clear')));
  await h.device.queueTelemetry({ measure_battery: 50 }, 100000, true);
  assert.equal(h.device.getAvailable(), false, 'fresh SOC cannot hide a persistent stale configuration tile');
  assert.equal(h.device.getReadingDiagnostics().stream_5000_mode?.applicationStatus, 'write_failed');
  reject = false;
  await h.device.checkAvailability();
  assert.equal(h.device.values.stream_5000_mode, null);
  assert.equal(h.device.getAvailable(), false, 'a successful configuration clear is not a measurement');
  await h.device.queueTelemetry({ measure_battery: 51 }, 100000, true);
  assert.equal(h.device.getAvailable(), true);
});

test('failed startup live clear stays unavailable until that field recovers without inventing a receipt', async t => {
  t.mock.method(Date, 'now', () => 100000);
  let reject = true;
  const h = await harness(classes.Stream5000PhysicalUnitDevice, {}, captures.pair.unit_a, {}, device => {
    t.after(() => device.onUninit());
    device.values['measure_power.load'] = 999;
    const write = device.setCapabilityValue.bind(device);
    device.setCapabilityValue = async (cap, value) => {
      if (reject && cap === 'measure_power.load' && value === null) throw Error('synthetic startup live clear failure');
      await write(cap, value);
    };
  });
  assert.equal(h.resources().subscriptions, 1);
  assert.equal(h.device.getReadingDiagnostics()['measure_power.load'].applicationStatus, 'write_failed');
  assert.equal(h.device.getReadingDiagnostics()['measure_power.load'].receivedAgeSec, null);
  await h.device.queueTelemetry({ measure_battery: 50 }, 100000, true);
  assert.equal(h.device.getAvailable(), false, 'unrelated battery data cannot hide a failed live clear');
  reject = false;
  await h.device.checkAvailability();
  assert.equal(h.device.values['measure_power.load'], null);
  assert.equal(h.device.getAvailable(), false, 'a successful clear is not a measurement');
  await h.device.queueTelemetry({ 'measure_power.load': 0 }, 100000, true);
  assert.equal(h.device.getAvailable(), true);
});

test('5000 corrupt existing energy without a usable projection remains unknown and read-only', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  for (const invalid of [{ old: 'unknown format' }, '12', -1, Infinity]) {
    const saved = { chargedWh: invalid, dischargedWh: 50, marker: 'preserve' };
    const h = await harness(classes.Stream5000UnitDevice, structuredClone(saved), captures.pair.unit_a, {}, device => {
      device.values['meter_power.charged'] = null;
    });
    assert.equal(h.device.values['meter_power.charged'], null);
    await h.device.queueTelemetry({ measure_power: 600 }, now, true);
    now += 60000;
    await h.device.queueTelemetry({ measure_power: 600 }, now, true);
    assert.equal(h.device.values.measure_power, 600, 'unrecoverable accounting must not disable live monitoring');
    assert.equal(h.device.values['meter_power.charged'], null);
    await h.device.onUninit();
    assert.deepEqual(h.device.store, saved);
  }
});

test('5000 failed terminal checkpoint leaves no retired timer and preserves explicit retry evidence', async () => {
  const h = await harness(classes.Stream5000UnitDevice, { chargedWh: 1000 });
  h.device.energyCheckpoint.mark();
  h.device.setStoreValue = async () => { throw Error('synthetic terminal store failure'); };
  await assert.rejects(h.device.onUninit(), /terminal store failure/);
  assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
  assert.equal(h.device.energyCheckpoint.diagnostics().pending, true);
});

test('reconnect invalidates old configuration without guessing reserve state or changing identity and counters', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device, emit } = await harness(classes.Stream5000PhysicalUnitDevice);
  const identity = device.getData();
  const store = structuredClone(device.store);
  const pdata = Buffer.concat([varint(25 * 8), varint(2),
    group(30, Buffer.concat([varint(1 * 8), varint(1), varint(2 * 8), varint(40)]))]);
  await emit(frame(pdata));
  assert.equal(await device.configurationModeIs('custom'), true);
  assert.equal(await device.configurationReserveEnabled(), true);
  assert.equal(device.values.stream_5000_backup_reserve, 40);
  now += 1000;
  await device.resubscribe();
  assert.equal(device.values.stream_5000_mode, null);
  assert.equal(device.values.stream_5000_backup_reserve_state, null);
  assert.equal(device.values.stream_5000_backup_reserve, null);
  await assert.rejects(device.configurationModeIs('custom'), /unavailable/);
  await assert.rejects(device.configurationReserveEnabled(), /unavailable/);
  await device.queueTelemetry({ measure_temperature: 22 }, now, true);
  assert.equal(device.values.stream_5000_backup_reserve_state, null);
  assert.deepEqual(device.getData(), identity);
  assert.deepEqual(device.store, store);
  assert.equal(device.hasCapability('meter_power.charged'), false);
  now += 1000;
  await emit(frame(group(30, Buffer.alloc(0))));
  await assert.rejects(device.configurationReserveEnabled(), /unavailable/);
  assert.equal(device.values.stream_5000_backup_reserve_state, null);
  await emit(frame(group(30, Buffer.concat([varint(1 * 8), varint(0)]))));
  assert.equal(await device.configurationReserveEnabled(), false);
  assert.equal(device.values.stream_5000_backup_reserve_state, 'disabled');
  assert.equal(device.values.stream_5000_backup_reserve, null);
  assert.equal(device.values.stream_5000_mode, null);
  await device.onUninit();
});

test('a failed configuration clear cannot retain unrelated old settings or stop reconnect; watchdog retries it', async (t) => {
  t.mock.method(Date, 'now', () => 100000);
  const { device, emit } = await harness(classes.Stream5000PhysicalUnitDevice);
  await emit(frame(Buffer.concat([varint(25 * 8), varint(2), group(30, Buffer.concat([
    varint(1 * 8), varint(1), varint(2 * 8), varint(40),
  ]))])));
  const write = device.setCapabilityValue.bind(device);
  let reject = true;
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (reject && key === 'stream_5000_mode' && value === null) throw new Error('synthetic configuration clear failure');
    await write(key, value);
  });
  await device.resubscribe();
  assert.equal(device.values.stream_5000_mode, 'custom', 'failed SDK clear is not hidden');
  assert.equal(device.values.stream_5000_backup_reserve_state, null);
  assert.equal(device.values.stream_5000_backup_reserve, null);
  await assert.rejects(device.configurationModeIs('custom'), /unavailable/);
  assert.deepEqual(device.getConfigurationDiagnostics().values, {});
  reject = false;
  await device.checkAvailability();
  assert.equal(device.values.stream_5000_mode, null);
  await device.onUninit();
});

test('monitoring charge/discharge/idle transitions retain scope and expire independently without timers or Energy', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  for (const [power, state] of [[250, 'charging'], [-250, 'discharging'], [0, 'idle']]) {
    now += 1000;
    device.lastTelemetryAt = now;
    await device.queueTelemetry({ measure_power: power, battery_charging_state: state, measure_battery: 50 }, now, true);
    assert.equal(device.values.stream_unit_power_battery_flow, power);
    assert.equal(device.values.battery_charging_state, state);
    assert.equal(device.values.stream_5000_reading_status, 'live');
    assert.equal(device.hasCapability('measure_power'), false);
    assert.equal(device.hasCapability('meter_power.discharged'), false);
    assert.equal(device.hasCapability('charge_remaining'), false);
    assert.equal(device.hasCapability('discharge_remaining'), false);
    now += 180001;
    device.lastTelemetryAt = now;
    await device.queueTelemetry({ measure_temperature: 22 }, now, true);
    await device.checkAvailability();
    assert.equal(device.values.stream_unit_power_battery_flow, null);
    assert.equal(device.values.battery_charging_state, null);
    assert.equal(device.values.measure_battery, 50);
    assert.equal(device.values.stream_5000_reading_status, state === 'idle' ? 'last_reported_standby' : 'expired');
  }
  await device.onUninit();
});

test('physical startup migrates legacy scope labels in place and preserves custom titles and units', async () => {
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice, {}, captures.pair.unit_a, {
    'measure_power.load': { title: 'House consumption', units: 'W', decimals: 2 },
    measure_temperature: { title: 'My battery temperature', decimals: 1 },
  });
  assert.equal(device.options['measure_power.load'].title.en, 'System house consumption');
  assert.equal(device.options['measure_power.load'].units, 'W');
  assert.equal(device.options['measure_power.load'].decimals, 2);
  assert.equal(device.options.measure_temperature.title, 'My battery temperature');
  assert.equal(device.getData().sn, captures.pair.unit_a);
  assert.equal(device.hasCapability('measure_power'), false);
  await device.onUninit();
});

test('repeated physical monitor sessions release every timer and subscription', async () => {
  for (let session = 0; session < 100; session++) {
    const h = await harness(classes.Stream5000UnitDevice);
    assert.equal(h.resources().subscriptions, 1);
    assert.ok(h.resources().timers > 0 && h.resources().timers <= 4);
    assert.deepEqual(h.device.getTopologyEvidence().peers, []);
    await h.device.onUninit();
    assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
    await h.device.onUninit();
    assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
  }
});

test('socket discharge advances only aggregate energy and preserves totals across restart', async (t) => {
  const { decodeFrameHeaders } = require('../.homeybuild/lib/streamAc5000Protocol');
  const sample = require('./fixtures/stream5000ContractAudit.json').captures.es22SocketBattery.frames[0];
  const header = decodeFrameHeaders(Buffer.from(sample.hex, 'hex')).find((entry) => entry.cmdFunc === 254 && entry.cmdId === 39);
  const payload = frame(header.pdata); // public masked bytes, only outer test identity omitted
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const system = await harness(classes.Stream5000UnitDevice, { chargedWh: 10, dischargedWh: 20 });
  const unit = await harness(classes.Stream5000PhysicalUnitDevice);
  await system.emit(payload);
  await unit.emit(payload);
  assert.equal(system.device.values.measure_power, -44);
  assert.equal(unit.device.values.stream_5000_socket_power, 46);
  assert.equal(system.device.hasCapability('stream_5000_socket_power'), false);
  assert.equal(system.device.values.battery_charging_state, 'discharging');
  assert.equal(unit.device.values.stream_unit_power_battery_flow, null,
    'linked public capture cannot establish signed power for one physical unit');
  assert.match(unit.device.warning, /individual battery power and direction are not verified/);
  assert.equal(unit.device.getPhysicalPowerDiagnostics().status, 'linked_power_unverified');
  assert.equal(unit.device.getPhysicalPowerDiagnostics().energyContribution, false);
  now += 60000;
  await system.emit(payload);
  await unit.emit(payload);
  assert.equal(system.device.values['meter_power.charged'], 0.01);
  assert.ok(Math.abs(system.device.values['meter_power.discharged'] - (20 + 44 / 60) / 1000) < 1e-12);
  assert.equal(unit.device.values['meter_power.discharged'], undefined);
  await system.device.onUninit();
  await unit.device.onUninit();
  const restarted = await harness(classes.Stream5000UnitDevice, system.device.store);
  const previous = restarted.device.values['meter_power.discharged'];
  now += 3600000;
  await restarted.emit(payload);
  assert.equal(restarted.device.values['meter_power.discharged'], previous, 'first sample never backfills downtime');
  await restarted.device.onUninit();
});

test('serial-keyed self record reaches diagnostics without becoming signed physical power or Energy', async (t) => {
  t.mock.method(Date, 'now', () => 100000);
  const sn = captures.pair.unit_a;
  const { device, emit } = await harness(classes.Stream5000PhysicalUnitDevice, {}, sn);
  const entry = (serial, soc, watts) => group(1, Buffer.concat([
    group(1, Buffer.from(serial)), varint(16), varint(soc), varint(32), varint(watts * 2),
  ]));
  await emit(frame(group(54, Buffer.concat([entry(sn, 70, 2260), entry('BK11SYNTHETIC', 68, 1030)]))));
  assert.equal(device.getOwnUnitDiagnostics().fields.socPct.value, 70);
  assert.equal(device.getOwnUnitDiagnostics().fields.batteryPowerRawW.value, 2260);
  assert.equal(device.getOwnUnitDiagnostics().rawBatteryPowerSignAndScaleVerified, false);
  assert.equal(device.values.stream_unit_power_battery_flow, null);
  assert.equal(device.values.battery_charging_state, null);
  assert.equal(device.getEnergyDiagnostics(), null);
  await device.onUninit();
});

test('physical diagnostics distinguish fresh applied power including zero from absent, expired and failed readings', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  const status = () => device.getPhysicalPowerDiagnostics();
  assert.equal(status().status, 'waiting_for_unit_evidence');
  await device.queueTelemetry({ measure_power: -42, battery_charging_state: 'discharging' }, now, true);
  assert.equal(status().status, 'unit_reading_available');
  assert.equal(status().physicalScopeVerified, false);
  assert.equal(status().energyContribution, false);
  now += 180001;
  await device.queueTelemetry({ measure_temperature: 21 }, now, true);
  assert.equal(status().status, 'waiting_for_unit_evidence', 'unrelated receipts cannot refresh watts');
  await device.queueTelemetry({ measure_power: 0, battery_charging_state: 'idle' }, now, true);
  assert.equal(status().status, 'unit_reading_available', 'a successfully applied zero is data');
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'stream_unit_power_battery_flow' && value === 42) throw new Error('synthetic write failure');
    await write(key, value);
  });
  now += 1000;
  await device.queueTelemetry({ measure_power: 42, battery_charging_state: 'charging' }, now, true);
  assert.equal(status().status, 'waiting_for_unit_evidence');
  assert.equal(device.getReadingDiagnostics().stream_unit_power_battery_flow.applicationStatus, 'write_failed');
  now += 1000;
  await device.queueTelemetry({ measure_power: 0 }, now, true);
  assert.equal(status().status, 'unit_reading_available');
  assert.equal(device.hasCapability('measure_power'), false);
  assert.equal(device.getEnergyDiagnostics(), null);
  await device.onUninit();
  assert.equal(status().status, 'waiting_for_unit_evidence');
});

test('physical diagnostic availability cannot remove a linked-scope warning or promote an aggregate', async (t) => {
  t.mock.method(Date, 'now', () => 100000);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  await device.queueTelemetry({ measure_power: null, battery_charging_state: null }, 100000, true);
  await device.queueTelemetry({ measure_power: 0, battery_charging_state: 'idle' }, 100000, true);
  assert.equal(device.getPhysicalPowerDiagnostics().status, 'linked_power_unverified');
  assert.equal(device.getPhysicalPowerDiagnostics().physicalScopeVerified, false);
  await device.onUninit();
  const system = await harness(classes.Stream5000UnitDevice);
  assert.equal(system.device.getPhysicalPowerDiagnostics(), null);
  await system.device.onUninit();
});

test('configuration-only frames populate diagnostics without availability, power samples or Energy changes', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const system = await harness(classes.Stream5000UnitDevice, { dischargedWh: 20 });
  const config = frame(group(10, Buffer.concat([varint(16), varint(1800)])));
  await system.emit(config);
  assert.equal(system.device.getConfigurationDiagnostics().values.maxGridInputW.value, 1800);
  assert.equal(system.device.lastTelemetryAt, 0);
  assert.equal(system.device.getAvailable(), false);
  assert.equal(system.device.getEnergyDiagnostics().samples, 0);
  assert.equal(system.device.values['meter_power.discharged'], 0.02);
  now += 1200001;
  assert.equal(system.device.getConfigurationDiagnostics().values.maxGridInputW.stale, true);
  await system.device.onUninit();
});

test('ES21 raw core captures replay through both real roles, with aggregate-only persistent energy', async (t) => {
  const { decodeFrameHeaders } = require('../.homeybuild/lib/streamAc5000Protocol');
  const samples = require('./fixtures/stream5000Es21Core.json').frames;
  const sn = 'ES21TESTUNITAAAA';
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const system = await harness(classes.Stream5000UnitDevice, {}, sn);
  const unit = await harness(classes.Stream5000PhysicalUnitDevice, {}, sn);
  const replay = (index) => {
    const sample = samples.find((entry) => entry.index === index);
    const header = decodeFrameHeaders(Buffer.from(sample.hex, 'hex'))[0];
    // Only test identity is substituted. Core numerical payload is verbatim.
    const pdata = Buffer.from(header.pdata);
    const masked = Buffer.from('XXXXXXXXXXXXXXXX');
    let offset = pdata.indexOf(masked);
    while (offset !== -1) {
      Buffer.from(sn).copy(pdata, offset);
      offset = pdata.indexOf(masked, offset + masked.length);
    }
    return group(1, Buffer.concat([
      group(1, pdata), varint(64), varint(header.cmdFunc), varint(72), varint(header.cmdId), group(25, Buffer.from(sn)),
    ]));
  };
  for (const target of [system, unit]) {
    await target.emit(replay(0));
    await target.emit(replay(1));
    await target.emit(replay(3));
    assert.equal(target.device.settings.model, 'STREAM 5000');
    assert.equal(target.device.values.measure_battery, 74);
    assert.equal(target.device.values.measure_temperature, 45);
    assert.equal(target.device.values.battery_soh, 100);
    assert.equal(target.device.available, true);
  }
  assert.equal(system.device.values.measure_power, -630);
  assert.equal(unit.device.values.stream_unit_power_battery_flow, -630);
  assert.equal(unit.device.hasCapability('measure_power'), false);
  now += 60000;
  await system.emit(replay(3));
  await unit.emit(replay(3));
  assert.equal(system.device.values['meter_power.discharged'], 0.0105);
  assert.equal(unit.device.values['meter_power.discharged'], undefined);
  const usableAt = system.device.lastTelemetryAt;
  now += 1000;
  await system.emit(replay(4));
  assert.equal(system.device.lastTelemetryAt, usableAt, 'unknown 254/40 cannot renew availability');
  await system.device.onUninit();
  await unit.device.onUninit();
  const restarted = await harness(classes.Stream5000UnitDevice, system.device.store, sn);
  assert.equal(restarted.device.values['meter_power.discharged'], 0.0105);
  await restarted.emit(replay(3));
  assert.equal(restarted.device.values['meter_power.discharged'], 0.0105, 'restart does not integrate an outage');
  await restarted.device.onUninit();
});

test('5000 subscription completing after shutdown cannot restart watchdogs or retain a handler', async () => {
  const device = new classes.Stream5000PhysicalUnitDevice();
  let complete;
  let entered;
  const subscribed = new Promise((resolve) => { complete = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  let intervals = 0;
  let unsubscribed = 0;
  const app = {
    subscribeAppRealtime: async () => { entered(); return subscribed; },
    unsubscribeAppRealtime: () => { unsubscribed += 1; },
  };
  device.homey = {
    __: (key) => key,
    app,
    setInterval: () => { intervals += 1; return intervals; },
    clearInterval() {},
  };
  const init = device.onInit();
  await started;
  await device.onUninit();
  Object.defineProperty(device.homey, 'app', { get() { throw new Error('app instance destroyed'); } });
  complete(true);
  await init;
  assert.equal(intervals, 0);
  assert.equal(device.subscriptionState, 'stopped');
  assert.equal(unsubscribed, 1);
});

test('ES21 linked records preserve system SOC and attribute physical SOC without copying aggregate power', async (t) => {
  const pv = require('./fixtures/stream5000PvResearch.json');
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const system = await harness(classes.Stream5000UnitDevice, {}, pv.unit_b);
  const unit = await harness(classes.Stream5000PhysicalUnitDevice, {}, pv.unit_b);
  const core = Buffer.from(require('./fixtures/stream5000Es21Core.json').frames[0].hex, 'hex');
  await system.emit(core);
  const systemAt = system.device.lastTelemetryAt;
  now += 1000;
  const linked = frame(Buffer.from(pv.frames[2].pdata_hex, 'hex'));
  await system.emit(linked);
  await unit.emit(linked);
  assert.equal(system.device.values.measure_battery, 74);
  assert.equal(system.device.lastTelemetryAt, systemAt, 'unit-only records cannot renew installation SOC');
  assert.equal(unit.device.values.measure_battery, 48);
  assert.equal(unit.device.values.stream_unit_power_battery_flow, null);
  assert.equal(unit.device.getTopologyEvidence().source, 'es21_peer_records');
  assert.equal(unit.device.hasCapability('meter_power.charged'), false);
  await system.device.onUninit();
  await unit.device.onUninit();
});

test('failed 5000 subscription completing after shutdown cannot start a retry timer', async () => {
  const device = new classes.Stream5000PhysicalUnitDevice();
  let complete;
  let entered;
  const subscribed = new Promise((resolve) => { complete = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  let intervals = 0;
  device.homey = {
    __: (key) => key,
    app: { subscribeAppRealtime: async () => { entered(); return subscribed; } },
    setInterval: () => { intervals += 1; return intervals; },
    clearInterval() {},
  };
  const init = device.onInit();
  await started;
  await device.onUninit();
  complete(false);
  await init;
  assert.equal(intervals, 0);
  assert.equal(device.subscriptionState, 'stopped');
});

test('real lifecycle applies different system/unit readings and only the aggregate integrates energy', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const system = await harness(classes.Stream5000UnitDevice);
  const unit = await harness(classes.Stream5000PhysicalUnitDevice);
  const payload = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
  await system.emit(payload);
  await unit.emit(payload);
  assert.equal(system.device.values.measure_battery, 76);
  assert.equal(unit.device.values.measure_battery, 87);
  assert.equal(system.device.values.measure_power, 461);
  assert.equal(unit.device.values.stream_unit_power_battery_flow, null, 'linked-unit direction is not verified');
  assert.equal(unit.device.values.battery_charging_state, null);
  assert.equal(unit.device.hasCapability('measure_power'), false);
  assert.equal(unit.device.hasCapability('meter_power.charged'), false);
  assert.equal(unit.device.hasCapability('meter_power.discharged'), false);
  now += 60000;
  await system.emit(payload);
  await unit.emit(payload);
  assert.ok(system.device.values['meter_power.charged'] > 0);
  assert.equal(unit.device.values['meter_power.charged'], undefined);
  await system.device.onUninit();
  await unit.device.onUninit();
  assert.ok(system.device.store.chargedWh > 0);
  assert.equal(unit.device.store.chargedWh, undefined);
});

test('parsed but unprojectable unit delta cannot mark Home Battery online or refresh its age', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const system = await harness(classes.Stream5000UnitDevice);
  const buffer = Buffer.alloc(4);
  buffer.writeFloatLE(87);
  const unitOnly = frame(group(33, Buffer.concat([varint(6 * 8 + 5), buffer])));
  await system.emit(unitOnly);
  assert.equal(system.device.parsedFrames, 1);
  assert.equal(system.device.lastTelemetryAt, 0);
  assert.equal(system.device.onlineTransitions, 0);
  now += 1000;
  await system.emit(frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex')));
  const usableAt = system.device.lastTelemetryAt;
  now += 1000;
  await system.emit(unitOnly);
  assert.equal(system.device.lastTelemetryAt, usableAt);
  assert.equal(system.device.values.measure_battery, 76);
  await system.device.onUninit();
});

test('observed direct PV adds physical-only tiles without keeping battery online or advancing Energy', async () => {
  const system = await harness(classes.Stream5000UnitDevice);
  const unit = await harness(classes.Stream5000PhysicalUnitDevice);
  const initialSystemValues = { ...system.device.values };
  const initialUnitValues = { ...unit.device.values };
  const f = (number, value) => {
    const bytes = Buffer.alloc(4);
    bytes.writeFloatLE(value);
    return Buffer.concat([varint(number * 8 + 5), bytes]);
  };
  const payload = frame(group(50, group(1, Buffer.concat([
    group(1, Buffer.from(captures.pair.unit_a)), f(3, 100), f(9, 100),
  ]))));
  await system.emit(payload);
  await unit.emit(payload);
  assert.equal(system.device.parsedFrames, 1);
  assert.equal(system.device.lastTelemetryAt, 0);
  assert.equal(unit.device.lastTelemetryAt, 0);
  assert.equal(system.device.onlineTransitions, 0);
  assert.equal(unit.device.onlineTransitions, 0);
  assert.deepEqual(system.device.values, initialSystemValues);
  assert.deepEqual(unit.device.values, { ...initialUnitValues, stream_5000_direct_pv: 100, stream_unit_power_pv1: 100 });
  assert.equal(unit.device.hasCapability('stream_unit_power_pv2'), false, 'absent string is not invented');
  const night = frame(group(50, group(1, Buffer.concat([
    group(1, Buffer.from(captures.pair.unit_a)), f(3, 0), f(9, 0),
  ]))));
  await unit.emit(night);
  assert.equal(unit.device.values.stream_5000_direct_pv, 0);
  assert.equal(unit.device.values.stream_unit_power_pv1, 0);
  assert.equal(unit.device.hasCapability('stream_unit_power_pv2'), false);
  assert.equal(unit.device.hasCapability('meter_power.charged'), false);
  assert.equal(system.device.hasCapability('stream_unit_power_pv1'), false);
  await system.device.onUninit();
  await unit.device.onUninit();
});

test('ES21 public linked capture exposes only this unit MPPT, not the peer or an aggregate Energy source', async () => {
  const samples = require('./fixtures/stream5000PvResearch.json');
  const { device, emit } = await harness(classes.Stream5000PhysicalUnitDevice, {}, samples.unit_b);
  const payload = frame(Buffer.from(samples.frames[2].pdata_hex, 'hex'));
  await emit(payload);
  assert.ok(Math.abs(device.values.stream_5000_direct_pv - 201.96947) < 0.001);
  assert.ok(Math.abs(device.values.stream_unit_power_pv1 - 62.68369) < 0.001);
  assert.notEqual(device.values.stream_5000_direct_pv, 216, 'never borrow peer total');
  assert.equal(device.hasCapability('measure_power'), false);
  assert.equal(device.hasCapability('meter_power.charged'), false);
  await device.onUninit();
});

test('independent reading expiry clears stale power despite fresh temperature and preserves cumulative totals', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 100, dischargedWh: 200 });
  await device.queueTelemetry({ measure_power: 200, battery_charging_state: 'charging' }, now, true);
  now += 1200001;
  await device.queueTelemetry({ measure_temperature: 36 }, now, true);
  device.lastTelemetryAt = now; // Synthetic accepted-temperature delta, normally assigned by the frame handler.
  await device.checkAvailability();
  assert.equal(device.values.measure_power, null);
  assert.equal(device.values.battery_charging_state, null);
  assert.equal(device.values.measure_temperature, 36);
  assert.equal(device.getAvailable(), true);
  assert.equal(device.values['meter_power.charged'], 0.1);
  assert.equal(device.values['meter_power.discharged'], 0.2);
  assert.equal(device.getReadingDiagnostics().measure_power.stale, true);
  await device.queueTelemetry({ measure_power: 400, battery_charging_state: 'charging' }, now + 1, true);
  assert.equal(device.values.measure_power, null, 'future packets must not overwrite displayed readings');
  assert.equal(device.values['meter_power.charged'], 0.1, 'returning positive power must not backfill stale interval');
  assert.equal(device.getReadingDiagnostics().measure_power.stale, true, 'future receipt fails closed until clock catches up');
  now += 1;
  await device.queueTelemetry({ measure_power: 400, battery_charging_state: 'charging' }, now, true);
  assert.equal(device.values.measure_power, 400);
  assert.equal(device.getReadingDiagnostics().measure_power.stale, false);
  assert.equal(device.getEnergyDiagnostics().ignoredGaps, 1);
  now += 60000;
  await device.queueTelemetry({ measure_power: 400 }, now, true);
  assert.ok(Math.abs(device.values['meter_power.charged'] - (0.1 + 400 / 60 / 1000)) < 1e-12);
  await device.onUninit();
});

test('physical watt tiles expire after three minutes without declaring a healthy temperature feed offline', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000PhysicalUnitDevice);
  await device.queueTelemetry({ measure_power: 200, battery_charging_state: 'charging', 'measure_power.load': 25 }, now, true);
  now += 181000;
  await device.queueTelemetry({ measure_temperature: 31 }, now, true);
  device.lastTelemetryAt = now;
  await device.checkAvailability();
  assert.equal(device.getAvailable(), true);
  assert.equal(device.values.stream_unit_power_battery_flow, null);
  assert.equal(device.values['measure_power.load'], null);
  assert.equal(device.values.battery_charging_state, null);
  assert.equal(device.values.measure_temperature, 31);
  assert.equal(device.hasCapability('measure_power'), false);
  assert.equal(device.getEnergyDiagnostics(), null);
  await device.onUninit();
});

test('configuration tiles and conditions use fresh readback, never make a configuration-only frame battery data', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device, emit } = await harness(classes.Stream5000UnitDevice);
  await assert.rejects(device.configurationModeIs('custom'), /unavailable/);
  await assert.rejects(device.configurationReserveEnabled(), /unavailable/);
  await emit(frame(Buffer.concat([varint(200), varint(2), group(30, Buffer.concat([varint(8), varint(1), varint(16), varint(20)]))])));
  assert.equal(device.values.stream_5000_mode, 'custom');
  assert.equal(device.values.stream_5000_backup_reserve, 20);
  assert.equal(device.values.stream_5000_backup_reserve_state, 'enabled');
  assert.equal(await device.configurationModeIs('custom'), true);
  assert.equal(await device.configurationModeIs('self_powered'), false);
  assert.equal(await device.configurationReserveEnabled(), true);
  assert.equal(device.lastTelemetryAt, 0);
  assert.equal(device.getEnergyDiagnostics().samples, 0);
  now += 1200001;
  await device.checkAvailability();
  assert.equal(device.values.stream_5000_mode, null);
  assert.equal(device.values.stream_5000_backup_reserve_state, null);
  await assert.rejects(device.configurationModeIs('custom'), /unavailable/);
  await assert.rejects(device.configurationReserveEnabled(), /unavailable/);
  await device.onUninit();
});

test('reserve status migrates in place, clears after restart and expires independently from its stored target', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  for (const DeviceClass of [classes.Stream5000UnitDevice, classes.Stream5000PhysicalUnitDevice]) {
    const h = await harness(DeviceClass, {}, captures.pair.unit_a, {
      stream_5000_grid_input_limit: { title: 'Reported grid input limit', units: 'W', decimals: 2 },
      stream_5000_backup_reserve: { title: 'My reserve target', decimals: 0 },
    }, device => { device.values.stream_5000_backup_reserve_state = 'enabled'; });
    const { device, emit } = h;
    assert.equal(device.hasCapability('stream_5000_backup_reserve_state'), true);
    assert.equal(device.values.stream_5000_backup_reserve_state, null, 'persisted state is not fresh readback');
    assert.equal(device.options.stream_5000_grid_input_limit.title.en, 'Max Power from Grid');
    assert.equal(device.options.stream_5000_grid_input_limit.decimals, 2);
    assert.equal(device.options.stream_5000_backup_reserve.title, 'My reserve target');
    const reserve = (...parts) => frame(group(30, Buffer.concat(parts)));
    await emit(reserve(varint(8), varint(0), varint(16), varint(40)));
    assert.equal(device.values.stream_5000_backup_reserve_state, 'disabled');
    assert.equal(device.values.stream_5000_backup_reserve, 40);
    assert.equal(await device.configurationReserveEnabled(), false);
    const before = device.getEnergyDiagnostics();
    now += 1200001;
    // Limits are another message, not a refresh of reserve status/target.
    await emit(frame(Buffer.concat([varint(200), varint(2)])));
    assert.equal(device.values.stream_5000_backup_reserve_state, null);
    assert.equal(device.values.stream_5000_backup_reserve, null);
    await assert.rejects(device.configurationReserveEnabled(), /unavailable/);
    // Enabled flag on its own is real evidence, not evidence of a fresh percentage.
    await emit(reserve(varint(8), varint(1)));
    assert.equal(device.values.stream_5000_backup_reserve_state, 'enabled');
    assert.equal(device.values.stream_5000_backup_reserve, null);
    assert.equal(await device.configurationReserveEnabled(), true);
    assert.equal(device.lastTelemetryAt, 0);
    if (before) assert.equal(device.getEnergyDiagnostics().samples, before.samples);
    else assert.equal(device.getEnergyDiagnostics(), null);
    assert.equal(device.getData().sn, captures.pair.unit_a);
    await device.onUninit();
    assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
  }
});

test('real parsed peer frames feed private topology evidence without changing pairing, capability roles or persisted stores', async () => {
  const system = await harness(classes.Stream5000UnitDevice);
  const unit = await harness(classes.Stream5000PhysicalUnitDevice);
  const payload = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
  const pairedBefore = system.device.getData();
  await system.emit(payload);
  await unit.emit(payload);
  const evidence = system.device.getTopologyEvidence();
  assert.equal(evidence.source, 'es22_peer_records');
  assert.equal(evidence.systemSocObserved, true);
  assert.ok(evidence.peers.length > 0);
  assert.deepEqual(system.device.getData(), pairedBefore);
  assert.equal(unit.device.hasCapability('meter_power.charged'), false);
  assert.equal(unit.device.getEnergyDiagnostics(), null);
  await system.device.onUninit();
  await unit.device.onUninit();
  assert.ok(!JSON.stringify(system.device.store).includes(captures.pair.unit_a), 'no serial membership is persisted');
  assert.ok(!JSON.stringify(unit.device.store).includes(captures.pair.unit_a));
});

test('aggregate restores saved kWh across restart without integrating downtime or duplicate samples', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const charging = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
  const discharging = Buffer.from(captures.discharge.frames[0].hex, 'hex');
  const original = await harness(classes.Stream5000UnitDevice, { chargedWh: 1250, dischargedWh: 500 });
  assert.equal(original.device.values['meter_power.charged'], 1.25);
  assert.equal(original.device.values['meter_power.discharged'], 0.5);
  await original.emit(charging);
  assert.equal(original.device.values['meter_power.charged'], 1.25, 'first sample only anchors');
  now += 60000;
  await original.emit(charging);
  const chargedKWh = 1.25 + (461 / 60 / 1000);
  assert.ok(Math.abs(original.device.values['meter_power.charged'] - chargedKWh) < 1e-9);
  await original.device.onUninit();

  now += 15 * 60000;
  const restarted = await harness(classes.Stream5000UnitDevice, { ...original.device.store });
  assert.ok(Math.abs(restarted.device.values['meter_power.charged'] - chargedKWh) < 1e-9);
  assert.equal(restarted.device.values['meter_power.discharged'], 0.5);
  await restarted.emit(discharging);
  assert.equal(restarted.device.values['meter_power.discharged'], 0.5, 'restart cannot backfill downtime');
  now += 60000;
  await restarted.emit(discharging);
  const dischargeW = Math.abs(restarted.device.values.measure_power);
  assert.equal(dischargeW, 536);
  const dischargedKWh = 0.5 + (dischargeW / 60 / 1000);
  assert.ok(Math.abs(restarted.device.values['meter_power.discharged'] - dischargedKWh) < 1e-9);
  await restarted.emit(discharging);
  assert.ok(Math.abs(restarted.device.values['meter_power.discharged'] - dischargedKWh) < 1e-9,
    'same timestamp cannot accumulate twice');

  now += 2 * 60 * 60000;
  await restarted.emit(discharging);
  assert.ok(Math.abs(restarted.device.values['meter_power.discharged'] - dischargedKWh) < 1e-9,
    'an oversized reconnect gap cannot invent energy');
  assert.equal(restarted.device.getEnergyDiagnostics().ignoredGaps, 1);
  assert.equal(restarted.device.getEnergyDiagnostics().source, 'integrated_power');
  now += 60000;
  await restarted.emit(discharging);
  const resumedKWh = dischargedKWh + (dischargeW / 60 / 1000);
  assert.ok(Math.abs(restarted.device.values['meter_power.discharged'] - resumedKWh) < 1e-9);
  await restarted.device.onUninit();
  assert.ok(Math.abs(restarted.device.store.chargedWh / 1000 - chargedKWh) < 1e-9);
  assert.ok(Math.abs(restarted.device.store.dischargedWh / 1000 - resumedKWh) < 1e-9);
});

test('5000 aggregate retries failed energy persistence; physical monitor has no accounting report', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const system = await harness(classes.Stream5000UnitDevice);
  const unit = await harness(classes.Stream5000PhysicalUnitDevice);
  assert.equal(unit.device.getEnergyDiagnostics(), null);
  const payload = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
  await system.emit(payload);
  now += 60000; await system.emit(payload);
  let fail = true;
  system.device.setStoreValue = async (key, value) => {
    if (fail) { fail = false; throw new Error('store unavailable'); }
    system.device.store[key] = value;
  };
  await assert.rejects(system.device.onUninit(), /store unavailable/);
  assert.equal(system.device.getEnergyDiagnostics().checkpoint.pending, true);
  await system.device.onUninit();
  assert.ok(system.device.store.chargedWh > 0);
  assert.equal(system.device.getEnergyDiagnostics().checkpoint.failures, 1);
  await unit.device.onUninit();
});

test('pairing opt-out cannot disable already-paired unit or aggregate telemetry and accounting', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  for (const DeviceClass of [classes.Stream5000UnitDevice, classes.Stream5000PhysicalUnitDevice]) {
    const gateReads = [];
    const target = await harness(DeviceClass, { chargedWh: 1250, dischargedWh: 500 }, captures.pair.unit_a, {}, device => {
      device.homey.settings = { get: key => { gateReads.push(key); return false; } };
    });
    const payload = frame(Buffer.from(captures.pair.frames[2].pdata_hex, 'hex'));
    await target.emit(payload);
    now += 60000;
    await target.emit(payload);
    assert.equal(target.device.available, true);
    assert.deepEqual(gateReads, [], 'new-pairing consent is not a runtime switch');
    if (DeviceClass === classes.Stream5000UnitDevice) {
      assert.ok(target.device.values['meter_power.charged'] > 1.25);
      assert.equal(target.device.values['meter_power.discharged'], 0.5);
    } else {
      assert.equal(target.device.hasCapability('measure_power'), false);
      assert.equal(target.device.hasCapability('meter_power.charged'), false);
      assert.equal(target.device.getEnergyDiagnostics(), null);
    }
    await target.device.onUninit();
  }
});


test('aggregate counters cannot advance from rejected stale, future or older power packets', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 100 });
  await device.queueTelemetry({ measure_power: 300 }, now, true);
  now += 60_000;
  await device.queueTelemetry({ measure_power: 300 }, now + 1, true);
  assert.equal(device.values['meter_power.charged'], 0.1, 'future power must not update accounting');
  await device.queueTelemetry({ measure_power: 300 }, now - 240_000, true);
  await device.queueTelemetry({ measure_power: 300 }, now - 90_000, true);
  assert.equal(device.values['meter_power.charged'], 0.1, 'stale and older packets must not update accounting');
  await device.queueTelemetry({ measure_power: 300 }, now, true);
  assert.equal(device.values['meter_power.charged'], 0.105, 'rejected packets cannot move the accepted anchor');
  await device.onUninit();
});

test('aggregate accounting never bridges a three-minute expired power interval', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 100 });
  await device.queueTelemetry({ measure_power: 300 }, now, true);
  now += 240_000;
  await device.queueTelemetry({ measure_temperature: 22 }, now, true);
  await device.queueTelemetry({ measure_power: 600 }, now, true);
  assert.equal(device.values['meter_power.charged'], 0.1, 'fresh temperature cannot authorise filling expired power');
  now += 60_000;
  await device.queueTelemetry({ measure_power: 600 }, now, true);
  assert.equal(device.values['meter_power.charged'], 0.11);
  await device.onUninit();
});

for (const failure of ['missing', 'write_failed', 'slow_write']) {
  test(`aggregate accounting re-anchors after ${failure} battery power`, async (t) => {
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 100 });
    await device.queueTelemetry({ measure_power: 300 }, now, true);
    now += 30_000;
    const write = device.setCapabilityValue.bind(device);
    let fail = true;
    t.mock.method(device, 'setCapabilityValue', async (key, value) => {
      if (fail && key === 'measure_power' && value === 600) {
        fail = false;
        if (failure === 'write_failed') throw new Error('synthetic power write failure');
        if (failure === 'slow_write') now += 180_001;
      }
      await write(key, value);
    });
    await device.queueTelemetry({ measure_power: failure === 'missing' ? null : 600 }, now, true);
    assert.equal(device.values['meter_power.charged'], 0.1, 'unapplied power cannot add energy');
    now += 30_000;
    await device.queueTelemetry({ measure_power: 300 }, now, true);
    assert.equal(device.values['meter_power.charged'], 0.1, 'first recovery anchors without filling unknown power');
    now += 60_000;
    await device.queueTelemetry({ measure_power: 300 }, now, true);
    assert.equal(device.values['meter_power.charged'], 0.105);
    await device.onUninit();
  });
}

test('aggregate restart preserves higher projected Homey counters over an older or missing checkpoint', async () => {
  const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 100 }, undefined, {}, device => {
    device.values['meter_power.charged'] = 1.25;
    device.values['meter_power.discharged'] = 0.5;
  });
  assert.equal(device.values['meter_power.charged'], 1.25);
  assert.equal(device.values['meter_power.discharged'], 0.5);
  await device.onUninit();
  assert.equal(device.store.chargedWh, 1250);
  assert.equal(device.store.dischargedWh, 500);
});


test('aggregate keeps accepted power accounting independent of an unrelated failed reading', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 100 });
  await device.queueTelemetry({ measure_power: 300 }, now, true);
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'measure_temperature') throw new Error('synthetic temperature write failure');
    await write(key, value);
  });
  now += 60_000;
  await device.queueTelemetry({ measure_power: 300, measure_temperature: 22 }, now, true);
  assert.equal(device.values['meter_power.charged'], 0.105);
  assert.equal(device.values.measure_power, 300);
  assert.equal(device.getAvailable(), false, 'unrelated write failure remains visible');
  await device.onUninit();
});

test('aggregate restoration rejects invalid projected totals without losing the saved floor', async () => {
  for (const invalid of [NaN, Infinity, -5, '12', null]) {
    const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 1250, dischargedWh: 500 }, undefined, {}, device => {
      device.values['meter_power.charged'] = invalid;
      device.values['meter_power.discharged'] = invalid;
    });
    assert.equal(device.values['meter_power.charged'], 1.25);
    assert.equal(device.values['meter_power.discharged'], 0.5);
    await device.onUninit();
  }
});

test('aggregate retries a failed counter projection even when subsequent accepted power is zero', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 100 });
  await device.queueTelemetry({ measure_power: 300 }, now, true);
  const write = device.setCapabilityValue.bind(device);
  let reject = true;
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (reject && key === 'meter_power.charged') throw new Error('synthetic counter write failure');
    await write(key, value);
  });
  now += 60_000;
  await device.queueTelemetry({ measure_power: 300 }, now, true);
  assert.equal(device.values['meter_power.charged'], 0.1);
  reject = false;
  now += 60_000;
  await device.queueTelemetry({ measure_power: 0 }, now, true);
  assert.equal(device.values['meter_power.charged'], 0.105, 'idle recovery must publish the previously accumulated total');
  await device.onUninit();
  assert.equal(device.store.chargedWh, 105);
});

test('a late-joining ES21 aggregate waits through unrelated deltas then accepts explicit zero without backfill', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const sn = 'ES21TESTUNITAAAA';
  const callbacks = new Set();
  const setup = device => {
    device.capabilities.add('measure_power.grid');
    device.homey.app = {
      subscribeAppRealtime: async (address, callback) => { assert.equal(address, sn); callbacks.add(callback); return true; },
      unsubscribeAppRealtime: (_address, callback) => callbacks.delete(callback),
    };
  };
  const broadcast = async payload => {
    const delivery = { receivedAt: now, receivedMonoMs: performance.now(), retained: false, duplicate: false, connectionEpoch: 1 };
    for (const callback of callbacks) callback(payload, `/app/device/property/${sn}`, delivery);
    await Promise.all([unit.device.applyChain, system?.device.applyChain]);
  };
  const ownSocZero = frame(group(54, group(1, Buffer.concat([group(1, Buffer.from(sn)), varint(16), varint(0)]))));
  const emptyFlow = frame(group(12, Buffer.alloc(0)));
  const tempOnly = group(1, Buffer.concat([group(1, Buffer.concat([varint(72), varint(21), varint(120), varint(100)])), varint(64), varint(32), varint(72), varint(50)]));
  const grid = Buffer.alloc(4); grid.writeFloatLE(900);
  const gridOnly = frame(group(15, Buffer.concat([varint(29), grid])));
  const unit = await harness(classes.Stream5000PhysicalUnitDevice, {}, sn, {}, setup);
  let system;
  await broadcast(ownSocZero); await broadcast(emptyFlow);
  assert.equal(unit.device.values.measure_battery, 0);
  assert.equal(unit.device.values.stream_unit_power_battery_flow, 0);
  now += 600_000;
  system = await harness(classes.Stream5000UnitDevice, { chargedWh: 100, dischargedWh: 200 }, sn, {}, setup);
  await broadcast(tempOnly); await broadcast(gridOnly);
  assert.equal(system.device.values.measure_temperature, 21);
  assert.equal(system.device.values['measure_power.grid'], 900);
  assert.equal(system.device.values.measure_battery ?? null, null);
  assert.equal(system.device.values.measure_power ?? null, null);
  assert.equal(system.device.values.battery_charging_state ?? null, null);
  assert.equal(system.device.getEnergyDiagnostics().samples, 0);
  assert.equal(system.device.getEnergyDiagnostics().source, 'waiting');
  await broadcast(ownSocZero); await broadcast(emptyFlow);
  assert.equal(system.device.values.measure_battery, 0);
  assert.equal(system.device.values.measure_power, 0);
  assert.equal(system.device.values.battery_charging_state, 'idle');
  assert.equal(system.device.getEnergyDiagnostics().samples, 1);
  now += 60_000; await broadcast(tempOnly); await broadcast(emptyFlow);
  assert.equal(system.device.values['meter_power.charged'], 0.1);
  assert.equal(system.device.values['meter_power.discharged'], 0.2);
  assert.equal(system.device.getConnectionDiagnostics().subscriptionAttempts, 1);
  assert.equal(system.device.getConnectionDiagnostics().reconnectCount, 0);
  assert.equal(unit.device.hasCapability('meter_power.charged'), false);
  const peerRecord = frame(group(54, group(1, Buffer.concat([
    group(1, Buffer.from('ES21TESTPEERBBBB')), varint(16), varint(80),
  ]))));
  now += 1000; await broadcast(peerRecord);
  assert.equal(system.device.values.measure_battery, null, 'new peer invalidates a singleton SOC fallback');
  const explicitSystemSoc = frame(group(11, Buffer.concat([varint(40), varint(0)])));
  now += 1000; await broadcast(explicitSystemSoc);
  assert.equal(system.device.values.measure_battery, 0, 'explicit system zero is valid even with peers');
  now += 1000; await broadcast(peerRecord);
  assert.equal(system.device.values.measure_battery, 0, 'a peer delta cannot clear verified system zero');
  assert.equal(system.device.values['meter_power.charged'], 0.1);
  assert.equal(system.device.values['meter_power.discharged'], 0.2);
  await system.device.onUninit(); await unit.device.onUninit();
  assert.equal(callbacks.size, 0);
});

const officialSoc = (percent, at) => ({ percent, requestStartedAt: at, receivedAt: at,
  basis: 'cloud_latest_report', hardwareReportedAt: null });

test('cloud SOC cannot qualify between successful SDK settlement and fallback provenance commit', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  t.after(() => device.onUninit());
  let qualifiedAtSettlement;
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', (key, value) => {
    const pending = write(key, value);
    if (key === 'measure_battery' && value === 0) pending.then(() => queueMicrotask(() => {
      try { qualifiedAtSettlement = device.monitoringReadingCurrent('soc', 'system'); }
      catch { qualifiedAtSettlement = false; }
    }));
    return pending;
  });
  device.homey.app.readStream5000SystemSoc = async () => officialSoc(0, now);
  await device.refreshOfficialSystemSoc();
  assert.equal(device.values.measure_battery, 0);
  assert.equal(qualifiedAtSettlement, false);
  assert.throws(() => device.monitoringReadingCurrent('soc', 'system'));
  now++;
  await device.queueTelemetry({ measure_battery: 10 }, now, true);
  assert.equal(device.monitoringReadingCurrent('soc', 'system'), true);
});

test('official SOC fallback restores aggregate zero without touching power, availability or cumulative counters', async (t) => {
  const now = 100000; t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice, { chargedWh: 2500, dischargedWh: 1500 });
  const beforeStore = { ...device.store }; const beforePower = device.values.measure_power;
  const beforeCounters = [device.values['meter_power.charged'], device.values['meter_power.discharged']];
  device.homey.app.readStream5000SystemSoc = async () => officialSoc(0, now);
  await device.refreshOfficialSystemSoc();
  assert.equal(device.values.measure_battery, 0);
  assert.equal(device.values.measure_power, beforePower); assert.equal(device.available, false);
  assert.deepEqual(device.store, beforeStore);
  assert.deepEqual([device.values['meter_power.charged'], device.values['meter_power.discharged']], beforeCounters);
  assert.equal(device.getOfficialSocDiagnostics().basis, 'cloud_latest_report');
  assert.equal(device.getOfficialSocDiagnostics().hardwareReportedAt, null);
  await device.onUninit();
});

test('official SOC never replaces fresh MQTT SOC or routes an aggregate value to the physical unit', async (t) => {
  t.mock.method(Date, 'now', () => 100000);
  for (const Type of [classes.Stream5000UnitDevice, classes.Stream5000PhysicalUnitDevice]) {
    const { device } = await harness(Type);
    if (Type === classes.Stream5000UnitDevice) await device.queueTelemetry({ measure_battery: 25 }, 100000, true);
    device.homey.app.readStream5000SystemSoc = async () => assert.fail('must not read');
    await device.refreshOfficialSystemSoc();
    assert.equal(device.getOfficialSocDiagnostics(), null);
    if (Type === classes.Stream5000UnitDevice) assert.equal(device.values.measure_battery, 25);
    await device.onUninit();
  }
});

test('newer MQTT SOC wins over an in-flight official read, including a valid zero', async (t) => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice); let release;
  device.homey.app.readStream5000SystemSoc = () => new Promise(resolve => { release = resolve; });
  const pending = device.refreshOfficialSystemSoc();
  now += 100; await device.queueTelemetry({ measure_battery: 0 }, now, true);
  release(officialSoc(50, 100000)); await pending;
  assert.equal(device.values.measure_battery, 0); assert.equal(device.getOfficialSocDiagnostics(), null);
  await device.onUninit();
});

test('missing/failed official SOC does not invent zero; reads coalesce and stop safely on teardown', async (t) => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice); let calls = 0; let release; let signal;
  device.homey.app.readStream5000SystemSoc = async () => { calls++; return null; };
  await device.refreshOfficialSystemSoc(); await device.refreshOfficialSystemSoc();
  assert.equal(calls, 1); assert.equal(device.values.measure_battery, null);
  now += 60001;
  device.homey.app.readStream5000SystemSoc = async () => { throw new Error('synthetic private upstream message'); };
  await device.refreshOfficialSystemSoc(); assert.equal(device.values.measure_battery, null);
  assert.ok(!JSON.stringify(device.errors).includes('private upstream'));
  now += 60001;
  device.homey.app.readStream5000SystemSoc = (_sn, s) => { calls++; signal = s; return new Promise(resolve => { release = resolve; }); };
  const pending = device.refreshOfficialSystemSoc(); await device.refreshOfficialSystemSoc(); assert.equal(calls, 2);
  await device.onUninit(); assert.equal(signal.aborted, true);
  release(officialSoc(0, now)); await pending;
  assert.equal(device.values.measure_battery, null); assert.equal(device.getOfficialSocDiagnostics(), null);
});

test('expired official SOC clears normally and failed reads do not renew it; future or invalid samples are rejected', async (t) => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  for (const sample of [officialSoc(NaN, now), officialSoc(101, now), officialSoc(0, now + 1),
    { ...officialSoc(0, now), basis: 'hardware' }, { ...officialSoc(0, now), hardwareReportedAt: now }]) {
    device.homey.app.readStream5000SystemSoc = async () => sample;
    await device.refreshOfficialSystemSoc(); assert.equal(device.values.measure_battery, null); now += 60001;
  }
  device.homey.app.readStream5000SystemSoc = async () => officialSoc(0, now);
  await device.refreshOfficialSystemSoc(); assert.equal(device.values.measure_battery, 0);
  now += 21 * 60000; await device.queueReadingExpiry();
  assert.equal(device.values.measure_battery, null); assert.equal(device.getOfficialSocDiagnostics().stale, true);
  device.homey.app.readStream5000SystemSoc = async () => null;
  await device.refreshOfficialSystemSoc(); assert.equal(device.values.measure_battery, null);
  await device.onUninit();
});

test('failed Homey SOC write is not admitted as official evidence and a later MQTT report clears fallback provenance', async (t) => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  const write = device.setCapabilityValue.bind(device);
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    if (key === 'measure_battery' && value === 0) throw new Error('synthetic write rejection');
    return write(key, value);
  });
  device.homey.app.readStream5000SystemSoc = async () => officialSoc(0, now);
  await device.refreshOfficialSystemSoc();
  assert.equal(device.values.measure_battery, null); assert.equal(device.getOfficialSocDiagnostics(), null);
  t.mock.method(device, 'setCapabilityValue', write);
  now += 60001; await device.refreshOfficialSystemSoc();
  assert.equal(device.values.measure_battery, 0);
  assert.equal(device.getReadingDiagnostics().measure_battery.hardwareFreshnessVerified, false);
  now += 100; await device.queueTelemetry({ measure_battery: 1 }, now, true);
  assert.equal(device.getOfficialSocDiagnostics(), null);
  assert.equal(device.values.measure_battery, 1);
  assert.equal(device.getReadingDiagnostics().measure_battery.basis, undefined);
  await device.onUninit();
});

test('startup and existing watchdog use the SOC fallback only for aggregate devices, with no additional recurring timer', async (t) => {
  t.mock.method(Date, 'now', () => 100000);
  for (const Type of [classes.Stream5000UnitDevice, classes.Stream5000PhysicalUnitDevice]) {
    let calls = 0;
    const h = await harness(Type, {}, captures.pair.unit_a, {}, device => {
      device.homey.app.readStream5000SystemSoc = async () => { calls++; return officialSoc(0, 100000); };
    });
    await new Promise(resolve => setImmediate(resolve));
    const watchdog = [...h.intervals.values()].find(timer => timer.ms === 60000);
    await watchdog.callback();
    assert.equal(calls, Type === classes.Stream5000UnitDevice ? 1 : 0);
    assert.ok([...h.intervals.values()].every(timer => timer.ms === 60000 || timer.ms === 5000));
    if (Type === classes.Stream5000UnitDevice) assert.equal(h.device.values.measure_battery, 0);
    await h.device.onUninit(); assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
  }
});

test('5000 retry ticks coalesce a pending subscription and do not blame account credentials', async () => {
  let calls = 0; let complete;
  const h = await harness(classes.Stream5000PhysicalUnitDevice, {}, captures.pair.unit_a, {}, device => {
    device.homey.app.subscribeAppRealtime = async () => { calls++; return false; };
  });
  assert.doesNotMatch(h.device.unavailableMessage, /check or update|account in/i);
  h.device.homey.app.subscribeAppRealtime = async () => { calls++; return new Promise(resolve => { complete = resolve; }); };
  const first = h.device.subscribe();
  const second = h.device.subscribe();
  await new Promise(setImmediate);
  assert.equal(calls, 2, 'one initial failure and only one in-flight retry');
  complete(true); await Promise.all([first, second]);
  await h.device.onUninit();
});

test('startup floor preserves STREAM 5000 fractional Wh instead of promoting rounded native bins', async () => {
  let saved = { chargedWh: 1000.6, dischargedWh: 2000.125 };
  for (let restart = 0; restart < 3; restart++) {
    const { device } = await harness(classes.Stream5000UnitDevice, saved, undefined, {}, device => {
      device.values['meter_power.charged'] = 1.001;
      device.values['meter_power.discharged'] = 2;
    });
    assert.equal(device.getEnergyDiagnostics().chargedKWh, 1.0006);
    assert.equal(device.values['meter_power.charged'], 1.001);
    assert.equal(device.getEnergyDiagnostics().dischargedKWh, 2.000125);
    await device.onUninit();
    saved = structuredClone(device.store);
    assert.equal(saved.chargedWh, 1000.6);
  }
});

for (const phase of ['same-millisecond write', 'queued batch', 'unprocessed active-batch field']) {
  test(`5000 current guard rejects pending own-field reports: ${phase}`, async t => {
    let now = 100000;
    t.mock.method(Date, 'now', () => now);
    const { device } = await harness(classes.Stream5000UnitDevice);
    await device.queueTelemetry({ measure_power: 20, measure_battery: 50 }, now, true);
    const write = device.setCapabilityValue.bind(device);
    let release; let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const blockedField = phase === 'same-millisecond write' ? 'measure_power' : 'measure_temperature';
    device.setCapabilityValue = async (key, value) => {
      if (key === blockedField && value === 30) {
        entered();
        await new Promise(resolve => { release = resolve; });
      }
      await write(key, value);
    };
    if (phase !== 'same-millisecond write') now += 1;
    const values = phase === 'same-millisecond write' ? { measure_power: 30 }
      : phase === 'queued batch' ? { measure_temperature: 30 }
        : { measure_temperature: 30, measure_power: 30 };
    const applying = device.queueTelemetry(values, now, true);
    await started;
    const queued = phase === 'queued batch'
      ? device.queueTelemetry({ measure_power: 30 }, ++now, true) : Promise.resolve();
    try {
      assert.equal(device.monitoringReadingCurrent('soc', 'system'), true);
      assert.throws(() => device.monitoringReadingCurrent('power', 'system'), /unavailable/);
    } finally {
      release();
      await Promise.all([applying, queued]);
      try {
        assert.equal(device.monitoringReadingCurrent('power', 'system'), true);
        assert.equal(device.values.measure_power, 30);
      } finally {
        await device.onUninit();
      }
    }
  });
}

test('physical-power delivery guard rejects queued and old completions until the newest native report applies', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const float = (field, value) => {
    const bytes = Buffer.alloc(4); bytes.writeFloatLE(value);
    return Buffer.concat([varint(field * 8 + 5), bytes]);
  };
  const powerFrame = watts => frame(group(12, Buffer.concat([
    float(4, 0), float(5, Math.max(0, -watts)), float(7, Math.max(0, watts)),
  ])));
  const h = await harness(classes.Stream5000PhysicalUnitDevice);
  await h.emit(powerFrame(20));
  assert.equal(h.device.monitoringReadingCurrent('power', 'unit'), true);
  const write = h.device.setCapabilityValue.bind(h.device);
  let release30; let release40; let enter30; let enter40;
  const started30 = new Promise(resolve => { enter30 = resolve; });
  const started40 = new Promise(resolve => { enter40 = resolve; });
  h.device.setCapabilityValue = async (key, value) => {
    if (key === 'stream_unit_power_battery_flow' && value === 30) {
      enter30(); await new Promise(resolve => { release30 = resolve; });
    }
    if (key === 'stream_unit_power_battery_flow' && value === 40) {
      enter40(); await new Promise(resolve => { release40 = resolve; });
    }
    await write(key, value);
  };
  try {
    h.deliver(powerFrame(30));
    assert.throws(() => h.device.monitoringReadingCurrent('power', 'unit'), /unavailable/);
    await started30;
    assert.throws(() => h.device.monitoringReadingCurrent('power', 'unit'), /unavailable/);
    now += 1; h.deliver(powerFrame(40));
    release30(); await started40;
    assert.equal(h.device.values.stream_unit_power_battery_flow, 30);
    assert.throws(() => h.device.monitoringReadingCurrent('power', 'unit'), /unavailable/);
    release40(); await h.device.applyChain;
    assert.equal(h.device.values.stream_unit_power_battery_flow, 40);
    assert.equal(h.device.monitoringReadingCurrent('power', 'unit'), true);
  } finally {
    h.device.setCapabilityValue = write;
    if (release30) release30();
    if (release40) release40();
    await h.device.onUninit();
  }
});

test('physical ES21 fallback uses a new live meter field on the owned socket; sparse packets and replay never renew it', async t => {
  const sn = 'ES21HOUSE0001'; let now = 100000; let connected = true;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(classes.Stream5000PhysicalUnitDevice, {}, sn);
  t.after(() => h.device.onUninit());
  const { scalar } = require('./helpers/dualCtSynthetic');
  const grid = watts => frame(group(15, scalar(3, watts)));
  const meta = (extra = {}) => ({ retained: false, duplicate: false, receivedAt: now, receivedMonoMs: performance.now(),
    connectionEpoch: 1, isCurrent: () => connected, ...extra });
  let reason;
  const read = () => h.device.getLinkedGridObservation(sn, now, why => { reason = why; return null; });
  const wakes = [];
  const broken = h.device.onLinkedGridChange(() => { throw new Error('optional listener failed'); });
  const detach = h.device.onLinkedGridChange(() => wakes.push(read()?.watts));
  assert.equal(read(), null); assert.equal(reason, 'waiting_for_meter_field');
  await h.emit(grid(-75), meta()); assert.equal(read().watts, -75);
  assert.equal(h.device.getLinkedGridObservation('ES21OFFICE001', now), null);
  now += 4999;
  await h.emit(frame(group(11, scalar(1, 800))), meta()); assert.equal(read().watts, -75);
  now++;
  await h.emit(grid(123), meta({ retained: true })); await h.emit(grid(123), meta({ duplicate: true }));
  assert.equal(read(), null); assert.equal(reason, 'sample_expired');
  h.device.frameHandler(grid(999), '/app/device/property/' + sn + '/get_reply', meta()); assert.equal(read(), null);
  await h.emit(grid(0), meta()); assert.equal(read().watts, 0);
  assert.deepEqual(wakes, [-75, 0], 'only live grid changes wake observers after updating the cache');
  broken(); detach();
  connected = false; assert.equal(read(), null); assert.equal(reason, 'unit_connection_changed');
  now++; connected = true;
  await h.emit(frame(group(11, scalar(1, 100))), meta({ connectionEpoch: 2 })); assert.equal(read(), null);
  await h.emit(grid(24), meta({ connectionEpoch: 2 })); assert.equal(read().watts, 24);
  const meter = 'ES81HOUSE0001';
  const data = group(16, Buffer.concat([group(3, Buffer.from(meter)), scalar(4, 15200), scalar(7, 234), scalar(10, 65), scalar(16, 15200)]));
  const labelled = group(1, Buffer.concat([group(1, data), varint(64), varint(254), varint(72), varint(39), group(25, Buffer.from(sn))]));
  now++; await h.emit(labelled, meta({ connectionEpoch: 2 }));
  assert.deepEqual(read().phaseOne, { meter, power: 15200, voltage: 234, current: 65 });
  now++; await h.emit(grid(100), meta({ connectionEpoch: 2 }));
  assert.equal(read().phaseOne, undefined, 'an unlabelled net-only update cannot carry old amps forward');
  assert.equal(wakes.length, 2);
});

test('local comparison uses active, independently applied aggregate readings and never counts cloud SOC as app evidence', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  t.after(() => device.onUninit());
  device.homey.app.readStream5000SystemSoc = async () => officialSoc(0, now);
  await device.refreshOfficialSystemSoc();
  now += 100;
  await device.queueTelemetry({ measure_power: -200, 'measure_power.load': 700 }, now, true);
  assert.equal(device.values.measure_battery, 0);
  const first = device.getComparisonReadings();
  assert.equal(first.systemSoc, undefined);
  assert.deepEqual(first.systemBatteryW, { value: -200, receivedAt: now });
  assert.deepEqual(first.systemLoadW, { value: 700, receivedAt: now });
  now += 200;
  await device.queueTelemetry({ measure_battery: 0 }, now, true);
  const before = JSON.stringify([device.values, device.store, device.options]);
  const second = device.getComparisonReadings();
  assert.deepEqual(second.systemSoc, { value: 0, receivedAt: now });
  assert.equal(second.systemBatteryW.receivedAt, now - 200);
  assert.equal(JSON.stringify([device.values, device.store, device.options]), before);
  device.available = false;
  assert.deepEqual(device.getComparisonReadings(), {});
  device.available = true;
  now += 181000;
  assert.equal(device.getComparisonReadings().systemBatteryW, undefined);
  const unit = await harness(classes.Stream5000PhysicalUnitDevice);
  t.after(() => unit.device.onUninit());
  await unit.device.queueTelemetry({ measure_battery: 40 }, now, true);
  assert.deepEqual(unit.device.getComparisonReadings(), {});
});

test('one ES21 aggregate accumulates both directions once alongside two physical monitors', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const pair = require('./fixtures/stream5000PvResearch.json');
  const { device } = await harness(classes.Stream5000UnitDevice, {}, pair.unit_a);
  const monitors = [];
  t.after(async () => { for (const d of [device, ...monitors]) await d.onUninit(); });
  for (const sn of [pair.unit_a, pair.unit_b]) {
    monitors.push((await harness(classes.Stream5000PhysicalUnitDevice, {}, sn)).device);
  }
  for (const watts of [0, 3600, 3600, 0, -1800, -1800, 0]) {
    now += 1000;
    for (const d of [device, ...monitors, device]) await d.queueTelemetry({ measure_power: watts }, now, true);
  }
  for (const d of monitors) {
    for (const id of ['measure_power', 'meter_power.charged', 'meter_power.discharged']) assert.equal(d.hasCapability(id), false, id);
  }
  const check = () => {
    const totals = device.getEnergyDiagnostics();
    assert.ok(Math.abs(totals.chargedKWh - 0.002) < 1e-12);
    assert.ok(Math.abs(totals.dischargedKWh - 0.001) < 1e-12);
  };
  check();
  now += 181000;
  await device.queueTelemetry({ measure_power: 3600 }, now, true);
  check();
});

test('local monitoring is default off and a Unit Monitor cannot start a system poll', async () => {
  const manifest = require('../app.json');
  const enabled = 'local_monitoring_enabled';
  assert.deepEqual(manifest.drivers.filter(d => d.settings?.some(s => s.id === enabled)).map(d => d.id),
    ['stream_5000_system']);
  assert.equal(manifest.drivers.find(d => d.id === 'stream_5000_system').settings.find(s => s.id === enabled).value, false);
  for (const Model of [classes.Stream5000UnitDevice, classes.Stream5000PhysicalUnitDevice]) {
    const h = await harness(Model);
    const before = h.resources();
    assert.equal(h.device.getLocalMonitoring(), null);
    await assert.rejects(h.device.onSettings({ changedKeys: [enabled, 'reserve_request_enabled'],
      newSettings: { [enabled]: true, reserve_request_enabled: true } }), /local_monitor.separate/);
    await assert.rejects(h.device.onSettings({ changedKeys: [enabled], newSettings: { [enabled]: true } }),
      /local_monitor.(separate|verify)/);
    assert.deepEqual(h.resources(), before);
    assert.equal(h.device.store.localMonitorBindingV1, undefined);
    await h.device.onUninit();
  }
});

test('real aggregate opt-in verifies once, resumes only the stored group and never writes local values to Homey', async t => {
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  const sn = 'ES21SYNTHETIC001';
  let calls = 0, group = 'one', account = 'initial';
  const key = 'local_monitoring_enabled';
  const setup = device => {
    device.homey.settings = { get: () => account };
    device.homey.discovery = { getStrategy: () => ({ getDiscoveryResults: () => ({
      a: { id: sn, txt: { serial: sn }, address: '192.168.1.10', port: 502 },
    }) }) };
  };
  t.mock.method(local, 'readLocalMonitor', async (_, serial, signal) => {
    calls++;
    assert.equal(signal.aborted, false);
    assert.equal(serial, sn);
    return { fields: { systemBatteryW: { value: 6, receivedAt: Date.now() } }, groupKey: group };
  });
  const h = await harness(classes.Stream5000UnitDevice, {}, sn, {}, setup);
  const before = structuredClone(h.device.values);
  assert.equal(calls, 0);
  await h.device.onSettings({ newSettings: { [key]: true }, changedKeys: [key] });
  h.device.settings[key] = true;
  assert.equal(calls, 1);
  const pin = structuredClone(h.device.store.localMonitorBindingV1);
  assert.doesNotMatch(JSON.stringify(pin), /SYNTHETIC|initial|192\.168|one/);
  const poll = [...h.intervals.values()].find(x => x.ms === 10000);
  poll.callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.device.getLocalMonitoring().readings.systemBatteryW.value, 6);
  assert.equal(calls, 2);
  assert.deepEqual(h.device.values, before);
  assert.equal(h.device.getAvailable(), false);
  await h.device.onUninit();
  assert.deepEqual(h.resources(), { timers: 0, subscriptions: 0 });
  const resume = () => harness(classes.Stream5000UnitDevice, {localMonitorBindingV1: pin}, sn, {}, d => {
    setup(d); d.settings[key] = true;
  });
  const restored = await resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restored.device.getLocalMonitoring().source, 'local');
  account = 'changed';
  assert.equal(restored.device.getLocalMonitoring().status, 'scope');
  await restored.device.onUninit();
  const unverified = await resume();
  assert.equal(unverified.device.getLocalMonitoring().validMs, 0);
  assert.equal(calls, 3);
  await unverified.device.onUninit();
  account = 'initial';
  group = 'different';
  const linked = await resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(linked.device.getLocalMonitoring().status, 'scope');
  assert.deepEqual(linked.device.store.localMonitorBindingV1, pin);
  await linked.device.onSettings({ newSettings: { [key]: false }, changedKeys: [key] });
  linked.device.settings[key] = false;
  assert.equal(linked.device.getLocalMonitoring(), null);
  assert.ok(![...linked.intervals.values()].some(x => x.ms === 10000));
  await linked.device.onUninit();
});

test('member-paired battery follows only one paired API-confirmed main in the same group on both checks', async t => {
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  const sn = 'ES21SYNTHETIC001', main = 'ES21SYNTHETIC002';
  const key = 'local_monitoring_enabled';
  const device = { getData: () => ({ sn: main }) };
  const calls = [];
  let units = [], changed = false, reported = main;
  const h = await harness(classes.Stream5000UnitDevice, {}, sn, {}, d => {
    d.homey.settings = { get: () => null };
    d.homey.app.latestStream5000Report = () => ({ main: reported, fields: {systemSoc: { value: 2, receivedAt: Date.now() }} });
    d.homey.drivers = { getDriver: id => ({ getDevices: () => id === 'stream_5000_unit' ? units : [] }) };
    d.homey.discovery = { getStrategy: () => ({ getDiscoveryResults: () => [sn,main].map((id,i) => ({
      id, txt:{serial:id}, address:'192.168.1.' + (20+i), port:502,
    })) }) };
  });
  t.mock.method(local, 'readLocalMonitor', async (_, serial, signal, connect, port, memberOnly) => {
    calls.push([serial,memberOnly]);
    return { fields: memberOnly ? {} : {systemSoc: { value: 2, receivedAt: Date.now() }},
      groupKey: changed && calls.length === 3 ? 'relinked' : 'group' };
  });
  const enable = () => h.device.onSettings({ changedKeys:[key], newSettings:{[key]:true} });
  await assert.rejects(enable(), /local_monitor.verify/);
  units = [device, device];
  await assert.rejects(enable(), /local_monitor.verify/);
  assert.equal(calls.length, 0);
  units = [device];
  changed = true;
  await assert.rejects(enable(), /local_monitor.verify/);
  assert.equal(h.device.store.localMonitorBindingV1, undefined);
  changed = false;
  calls.length = 0;
  await enable();
  h.device.settings[key] = true;
  assert.deepEqual(calls, [[sn,true],[main,false],[sn,true]]);
  [...h.intervals.values()].find(x => x.ms === 10000).callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.device.getLocalMonitoring().readings.systemSoc.source, 'local');
  reported = sn;
  assert.equal(h.device.getLocalMonitoring().status, 'scope');
  assert.equal(h.device.getLocalMonitoring().validMs, 0);
  await h.device.onUninit();
});

test('only one fresh verified Solar route can corroborate the main, and uninit cancels a stalled check', async t => {
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  const sn = 'ES21SYNTHETIC001', main = 'ES21SYNTHETIC002';
  const key = 'local_monitoring_enabled';
  const target = { getData: () => ({ sn: main }) };
  let route = main, age = 0, stall = false, active, entered;
  const checking = new Promise(resolve => { entered = resolve; });
  const solar = { getSolarComparison(address) {
    assert.equal(address, sn);
    return { main:route, watts:202, receivedAt:Date.now() - age };
  } };
  let solarDevices = [solar, solar];
  const h = await harness(classes.Stream5000UnitDevice, {}, sn, {}, d => {
    d.homey.settings = { get: () => null };
    d.homey.drivers = { getDriver: id => ({ getDevices: () => {
      if (id === 'stream_5000_unit') return [target];
      if (id === 'stream_5000_solar') return solarDevices;
      return [];
    } }) };
    d.homey.discovery = { getStrategy: () => ({ getDiscoveryResults: () => [sn,main].map((id,i) => ({
      id, txt:{serial:id}, address:'192.168.1.' + (20+i), port:502,
    })) }) };
  });
  t.mock.method(local, 'readLocalMonitor', async (_, serial, signal, connect, port, memberOnly) => {
    if (stall) return new Promise((resolve,reject) => {
      active = signal;
      signal.addEventListener('abort',() => reject(Error('cancelled')), {once:true});
      entered();
    });
    if (memberOnly !== (serial === sn)) throw Error('scope');
    return { fields: memberOnly ? {} : {systemBatteryW: { value: 7, receivedAt: Date.now() }}, groupKey: 'group' };
  });
  const enable = () => h.device.onSettings({changedKeys:[key],newSettings:{[key]:true}});
  await assert.rejects(enable(), /local_monitor.verify/);
  solarDevices = [solar]; age = 31000;
  await assert.rejects(enable(), /local_monitor.verify/);
  age = 5;
  await enable();
  h.device.settings[key] = true;
  [...h.intervals.values()].find(x => x.ms === 10000).callback();
  await new Promise(resolve => setImmediate(resolve));
  const result = h.device.getLocalMonitoring();
  assert.equal(result.readings.systemPvW.value, 202);
  assert.equal(result.readings.systemBatteryW.value, 7);
  assert.doesNotMatch(JSON.stringify(result),/SYNTHETIC|192\.168|group/);
  route = sn;
  assert.equal(h.device.getLocalMonitoring().status, 'scope');
  await h.device.onSettings({changedKeys:[key],newSettings:{[key]:false}});
  h.device.settings[key] = false;
  route = main;
  stall = true;
  const pending = assert.rejects(enable(), /local_monitor.verify/);
  await checking;
  await h.device.onUninit();
  await pending;
  assert.ok(active.aborted);
  assert.deepEqual(h.resources(), {timers:0,subscriptions:0});
});

test('system counter checks compare only the paired main, without enabling monitoring or changing energy', async t => {
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  const {CounterComparison} = require('../.homeybuild/lib/stream5000CounterComparison');
  const sn = 'ES21SYNTHETIC001', main = 'ES21SYNTHETIC002';
  const phase = new CounterComparison();
  const calls = [];
  let now = 500000, groupKey = 'group1', account = 'account1';
  t.mock.method(Date,'now',()=>now);
  const unit = {getData:()=>({sn:main})};
  const h = await harness(classes.Stream5000UnitDevice,{chargedWh:200000,dischargedWh:100000},sn,{},d=>{
    d.homey.settings={get:()=>account};
    d.homey.app.latestStream5000Report=()=>({main,fields:{systemSoc:{value:10,receivedAt:now}}});
    d.homey.drivers={getDriver:id=>({getDevices:()=>id==='stream_5000_unit'?[unit]:[]})};
    d.homey.discovery={getStrategy:()=>({getDiscoveryResults:()=>[sn,main].map((id,i)=>({
      id,txt:{serial:id},address:'192.168.1.'+(20+i),port:502,
    }))})};
  });
  t.mock.method(local,'readLocalMonitor',async (_,serial,signal,connect,port,memberOnly)=>{
    assert.equal(serial,sn);
    assert.equal(memberOnly,true);
    calls.push('member');
    return {fields:{},groupKey};
  });
  t.mock.method(local,'readLocalCounters',async (_,serial)=>{
    assert.equal(serial,main);
    calls.push('main');
    return {groupKey,version:'1.1.7.34',counters:{
      charged:{kWh:now===500000 ? 100 : 100.01,at:now},discharged:{kWh:50,at:now},
    }};
  });
  const {device}=h;
  const check=op=>phase.run(op,signal=>device.readCounterComparison(signal));
  try {
    assert.equal((await check('start')).status,'unavailable');
    assert.deepEqual(calls,[]);
    await device.queueTelemetry({measure_power:600},now,true);
    const untouched=()=>JSON.stringify([device.values,device.settings,device.store,device.getEnergyDiagnostics(),h.resources()]);
    const before=untouched();
    assert.equal((await check('start')).status,'started');
    assert.equal(untouched(),before);
    assert.equal(device.getLocalMonitoring(),null);
    for(let i=0;i<6;i++){now+=10000;await device.queueTelemetry({measure_power:600},now,true);}
    const after=untouched();
    const result=await check('finish');
    assert.equal(result.status,'compared');
    assert.ok(Math.abs(result.rows[0].integratedWh-10)<1e-8);
    assert.ok(Math.abs(result.rows[0].differenceWh)<1e-8);
    assert.equal(untouched(),after);
    assert.deepEqual(calls,['member','main','member','member','main','member']);
    assert.equal(device.store.localMonitorBindingV1,undefined);
    for(const change of ['group','account']) {
      assert.equal((await check('start')).status,'started');
      now+=70000;
      await device.queueTelemetry({measure_power:0},now,true);
      if(change==='group')groupKey='group2';
      else account='account2';
      assert.equal((await check('finish')).status,'scope');
    }
    assert.equal((await check('start')).status,'started');
    await device.resetDeliverySession();
    now+=70000;
    await device.queueTelemetry({measure_power:600},now,true);
    assert.equal((await check('finish')).status,'gap');
    device.values['meter_power.charged']=0;
    assert.equal((await check('start')).status,'unavailable');
  } finally { await device.onUninit(); }
  assert.deepEqual(h.resources(),{timers:0,subscriptions:0});
});

function overviewHarness(Device, sn, api, units = []) {
  return harness(Device, {}, sn, {}, d => {
    d.homey.app.stream5000OverviewEpoch = () => api.epoch;
    d.homey.app.readStream5000Overview = api.read;
    d.homey.app.latestStream5000Report = () => api.report;
    d.homey.drivers = { getDriver: id => ({ getDevices: () => id === 'stream_5000_unit' ? units : [] }) };
  });
}
test('Home Battery paired through a member uses the verified main and never reads the member limits as system limits', async t => {
  let now = 100000, requests = 0;
  t.mock.method(Date, 'now', () => now);
  const main = 'ES21TEST1111', member = 'ES21TEST2222';
  const api = {epoch: 1, read: async sn => {
    assert.equal(sn, member); requests++;
    return {main, received:now, mode:'custom', reserve:true, level:0, feed:false};
  }};
  const unit = await overviewHarness(classes.Stream5000PhysicalUnitDevice, main, api);
  const units = [unit.device];
  const battery = await overviewHarness(classes.Stream5000UnitDevice, member, api, units);
  const d = battery.device;
  t.after(async () => { await d.onUninit(); await unit.device.onUninit(); });
  const limits = n => frame(group(10,Buffer.concat([varint(8),varint(n),varint(16),varint(5000)])));
  await battery.emit(limits(77));
  await unit.emit(limits(1200));
  d.available = unit.device.available = true;
  const copy = structuredClone([d.settings,d.store,d.values,d.getData(),unit.device.values]);
  const [view,feed,zero,above] = await Promise.all([
    d.getSystemOverview(),d.systemFeedInLimitEnabled(),d.systemReserveAtLeast(0),d.systemReserveAtLeast(1),
  ]);
  assert.equal(view.rows.output.value,1200);
  assert.equal(view.rows.input.value,5000);
  assert.equal(view.local,'off');
  assert.equal(feed,false);assert.equal(zero,true);assert.equal(above,false);
  assert.equal(requests,1);
  assert.deepEqual([d.settings,d.store,d.values,d.getData(),unit.device.values],copy);
  assert.doesNotMatch(JSON.stringify(view),/ES21|credentials|password|apiKey/);
  units.push(unit.device);
  assert.equal((await d.getSystemOverview()).rows.output.value,null);
  units.length=0;
  assert.equal((await d.getSystemOverview()).rows.output.value,null);
  await assert.rejects(unit.device.systemFeedInLimitEnabled(),/unavailable/);
  assert.equal(requests,1);
  api.report = {main:'ES21TEST3333', fields:{systemSoc:{value:0,receivedAt:now}}};
  await assert.rejects(d.systemFeedInLimitEnabled(),/unavailable/);
  api.report = null;
  await d.getSystemOverview();assert.equal(requests,2);
  for(const bad of [101,-1,NaN,1.5,'0',null])await assert.rejects(d.systemReserveAtLeast(bad),/percent/);
  assert.equal(requests,2);
});
test('new conditions stop inverted Flows on missing, disabled, contradictory or unverified reports', async t => {
  let now=100000, data={reserve:false,level:25};
  t.mock.method(Date,'now',()=>now);
  const main='ES22TEST0001';
  const api={epoch:0, read:async()=>({main,received:now,...data})};
  const h=await overviewHarness(classes.Stream5000UnitDevice,main,api);
  const d=h.device;
  t.after(()=>d.onUninit());d.available=true;
  const inverted=async fn=>!(await fn());
  const reserve=()=>d.systemReserveAtLeast(25);
  await assert.rejects(inverted(reserve),/no_reserve/);
  await assert.rejects(inverted(()=>d.systemFeedInLimitEnabled()),/unavailable/);
  data={reserve:true,level:25,feed:true};now+=30000;
  assert.equal(await reserve(),true);assert.equal(await d.systemFeedInLimitEnabled(),true);
  await h.emit(frame(group(30,Buffer.from([8,1,16,40]))));
  d.available=true;
  assert.equal((await d.getSystemOverview()).rows.level.source,'conflict');
  await assert.rejects(inverted(reserve),/no_reserve/);
  now+=30000;data={};
  await assert.rejects(inverted(reserve),/no_reserve/);
  d.available=false;
  await assert.rejects(inverted(()=>d.systemFeedInLimitEnabled()),/unavailable/);
});
test('overview drops a late request on account change, reconnect and teardown, without reusing a successful reply', async t => {
  const main='ES21TEST1111';
  const api={epoch:1};
  let release, signal, calls=0;
  api.read=async(sn,abort)=>{
    calls++;signal=abort;
    await new Promise(resolve=>{release=resolve;});
    return {main,received:Date.now(),feed:true};
  };
  const h=await overviewHarness(classes.Stream5000UnitDevice, main, api);
  const d=h.device;
  d.available=true;
  const change=d.systemFeedInLimitEnabled();
  api.epoch++;release();await assert.rejects(change,/unavailable/);
  const pending=d.getSystemOverview();
  await d.resubscribe();
  assert.equal(signal.aborted,true);
  release();await assert.rejects(pending,/unavailable/);
  d.available=true;
  const read=d.systemFeedInLimitEnabled();release();assert.equal(await read,true);
  await d.resubscribe();d.available=true;
  const last=d.systemFeedInLimitEnabled();
  await d.onUninit();assert.equal(signal.aborted,true);release();
  await assert.rejects(last,/unavailable/);
  assert.equal(calls,4);
  assert.deepEqual(h.resources(),{timers:0,subscriptions:0});
});

test('system view cannot combine a different account’s fresh field with the previous main limits', async t => {
  const main='ES21TEST1111';
  const api={epoch:1,read:async()=>({main,received:Date.now(),mode:'custom',feed:false})};
  const h=await overviewHarness(classes.Stream5000UnitDevice,main,api);
  const d=h.device;
  t.after(()=>d.onUninit());
  await h.emit(frame(group(10,Buffer.concat([varint(8),varint(800)]))));
  d.available=true;
  assert.equal((await d.getSystemOverview()).rows.output.value,800);
  api.epoch++;
  await h.emit(frame(Buffer.concat([varint(200),varint(2)])));
  d.available=true;
  const view=await d.getSystemOverview();
  assert.equal(view.rows.output.value,null);
  assert.equal(view.rows.mode.source,'both');
  assert.equal(await d.configurationModeIs('custom'),true);
  assert.equal(d.getConfigurationDiagnostics().values.maxGridOutputW.value,800);
});

test('read-only local limits follow the verified main once, reject linked drift and leave Energy, Flows and opt-in alone', async t => {
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  const sn = 'ES21SYNTHETIC001', main = 'ES21SYNTHETIC002';
  const unit = {getData:()=>({sn:main})};
  let units = [unit], account='first', reported=main, action, holdMain, key='group', memberKey='group';
  const calls = [];
  const h = await harness(classes.Stream5000UnitDevice,{chargedWh:1200,dischargedWh:800},sn,{},d=>{
    d.homey.settings = {get:()=>account};
    d.homey.app.latestStream5000Report = () => ({main:reported, fields:{systemSoc:{value:0,receivedAt:Date.now()}}});
    d.homey.drivers = {getDriver:id=>({getDevices:()=>id==='stream_5000_unit'?units:[]})};
    d.homey.discovery = {getStrategy:()=>({getDiscoveryResults:()=>[sn,main].map((id,i)=>({
      id,txt:{serial:id},address:'192.168.1.'+(20+i),port:1502,
    }))})};
  });
  const { device } = h;
  const sample = {version:'1.1.7.34',rows:[{key:'availableCharge',status:'read',value:0,unit:'W'}]};
  t.mock.method(local,'readLocalMonitor',async (_,serial,signal,connect,port,memberOnly)=>{
    calls.push([serial,memberOnly]);
    if (!memberOnly && holdMain) await holdMain;
    return {fields:memberOnly?{}:{systemSoc:{value:0,receivedAt:Date.now()}},groupKey:memberOnly?memberKey:key};
  });
  t.mock.method(local,'readLocalLimits',async (host,serial,signal,connect,port)=>{
    calls.push([serial,'limits']);
    assert.equal(host,'192.168.1.21');
    assert.equal(serial,main);
    assert.equal(port,1502);
    await action?.(signal);
    return {groupKey:key,...sample};
  });
  const run = () => device.readLocalLimits(new AbortController().signal);
  const persisted = () => JSON.stringify([device.values,device.store,device.settings,device.getEnergyDiagnostics(),h.resources()]);
  try {
    const before = persisted();
    assert.deepEqual(calls,[]);
    assert.deepEqual(await run(),{firmware:sample.version,rows:sample.rows});
    assert.deepEqual(calls,[[sn,true],[main,'limits'],[sn,true]]);
    assert.equal(device.getLocalMonitoring(),null);
    calls.length=0;
    units=[];
    await assert.rejects(run(),/scope/);
    units=[unit,unit];
    await assert.rejects(run(),/scope/);
    assert.deepEqual(calls,[]);
    units=[unit];
    for (action of [
      () => {memberKey='relinked';},
      () => {account='another';},
      () => {reported=sn;},
      () => {units=[{getData:unit.getData}];},
      () => {device.deliveryGeneration++;},
    ]) {
      await assert.rejects(run(),/scope|unavailable/);
      memberKey=key; account='first'; reported=main; units=[unit];
    }
    action=undefined;
    assert.equal(persisted(),before);
    const setting='local_monitoring_enabled';
    await device.onSettings({changedKeys:[setting],newSettings:{[setting]:true}});
    device.settings[setting]=true;
    const saved = persisted();
    assert.deepEqual(await run(),{firmware:sample.version,rows:sample.rows});
    key=memberKey='new-group';
    await assert.rejects(run(), /scope/);
    assert.equal(persisted(),saved);
    key=memberKey='group';
    // A widget poll holding the main must also prevent another read on its anchor.
    let releasePoll;
    holdMain = new Promise(resolve=>{releasePoll=resolve;});
    [...h.intervals.values()].find(x=>x.ms===10000).callback();
    await new Promise(resolve=>setImmediate(resolve));
    const count = calls.length;
    assert.deepEqual(calls.at(-1),[main,false]);
    try {
      await assert.rejects(run(), /busy/);
      assert.equal(calls.length,count);
    } finally {releasePoll();}
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(device.getLocalMonitoring().readings.systemSoc.value,0);
    let active, release;
    action=signal=>new Promise(resolve=>{active=signal;release=resolve;});
    const pending=run();
    await new Promise(resolve=>setImmediate(resolve));
    await assert.rejects(run(), /busy/);
    assert.equal(active.aborted,false);
    await device.onUninit();
    assert.equal(active.aborted,true);
    release();
    await assert.rejects(pending,/unavailable|scope/);
  } finally { if (device.localSession) await device.onUninit(); }
  assert.deepEqual(h.resources(),{timers:0,subscriptions:0});
});

test('a saved linked monitor waits for driver startup, then resumes only the exact stored main and account', async t => {
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  const {localPin} = require('../.homeybuild/lib/stream5000LocalMonitor');
  const {appAuthCredentialsRevision} = require('../.homeybuild/lib/appAuthPairing');
  const sn = 'ES21SYNTHETIC001', main = 'ES21SYNTHETIC002';
  const settings = {get:()=>null};
  const saved=localPin(sn,main,appAuthCredentialsRevision({settings}),'system');
  const anchor={getData:()=>({sn})}, unit={getData:()=>({sn:main})};
  const calls = [];
  let units=[];
  t.mock.method(local,'readLocalMonitor',async (_,serial,signal,connect,port,memberOnly) => {
    calls.push([serial,memberOnly]);
    return {groupKey:'system',fields:memberOnly?{}:{systemSoc:{value:0,receivedAt:Date.now()}}};
  });
  const h=await harness(classes.Stream5000UnitDevice,{localMonitorBindingV1:saved},sn,{},d=>{
    d.homey.settings=settings;
    d.settings.local_monitoring_enabled=true;
    d.homey.drivers={getDriver:id=>({getDevices:()=>id==='stream_5000_unit'?units:[]})};
    d.homey.discovery={getStrategy:()=>({getDiscoveryResults:()=>[sn,main].map((id,i)=>({
      id,txt:{serial:id},address:'192.168.1.'+(30+i),port:'502',
    }))})};
  });
  const tick=async()=>{
    const jobs=[...h.intervals.values()].filter(x=>x.ms===10000);
    assert.equal(jobs.length,1);
    jobs[0].callback();
    await new Promise(resolve=>setImmediate(resolve));
  };
  try {
    units=[anchor];
    await tick();
    assert.equal(calls.length,0);
    units=[unit];
    await tick();
    assert.deepEqual(calls,[[sn,true],[main,false],[sn,true]]);
    assert.equal(h.device.getLocalMonitoring().readings.systemSoc.value,0);
    assert.deepEqual(h.device.store.localMonitorBindingV1,saved);
    assert.equal([...h.intervals.values()].filter(x=>x.ms===10000).length,1);
  } finally {await h.device.onUninit();}
  assert.deepEqual(h.resources(),{timers:0,subscriptions:0});
});

test('5000 alerts run only for a committed aggregate in this session and conditions never coerce missing data', async t => {
  let now=100000;t.mock.method(Date,'now',()=>now);
  const h=await harness(classes.Stream5000UnitDevice);
  const d=h.device; t.after(()=>d.onUninit());
  const events=[];
  d.homey.flow={getDeviceTriggerCard:id=>({ trigger:async(device,tags,state)=>{
    const matched=device.systemAlertCurrent('soc',{direction:'below',level:20},state);
    events.push({id,matched,tags});
  }})};
  const condition=(kind,props)=>d.systemStatusCondition(kind,props);
  assert.throws(()=>condition('activity',{activity:'idle'}));
  assert.throws(()=>condition('source',{field:'power',source:'local'}));
  const reported=soc=>d.queueTelemetry({measure_power:0,battery_charging_state:'idle',measure_battery:soc},now+=1000,true);
  await reported(21);await reported(19);
  assert.equal(events.length,1);
  assert.equal(events[0].id,'stream_5000_soc_crossed');assert.equal(events[0].matched,true);
  assert.ok(condition('activity',{activity:'idle'}));
  assert.ok(condition('source',{field:'power',source:'app'}));
  assert.ok(condition('soc',{level:20,direction:'below'}));
  assert.throws(()=>condition('soc',{level:'20',direction:'below'}));
  d.officialSocEvidence={requestStartedAt:now,receivedAt:now};
  assert.throws(()=>condition('soc',{level:25,direction:'above'}));
  await d.resetDeliverySession();
  await reported(80);
  assert.equal(events.length,1,'first fresh report after session reset is silent');
  now+=181000;
  await d.queueTelemetry({measure_temperature:21},now,true);
  assert.equal(condition('source',{field:'power',source:'app'}),false);
  assert.throws(()=>condition('activity',{activity:'idle'}));
  assert.ok(events.some(e=>e.id==='stream_5000_freshness_changed' && e.tags.field==='power'));
});

test('Unit Monitors never fire system triggers or satisfy system conditions',async t=>{
  let now=100000;t.mock.method(Date,'now',()=>now);
  const {device:d}=await harness(classes.Stream5000PhysicalUnitDevice);
  t.after(()=>d.onUninit());
  let calls=0;
  d.homey.flow={getDeviceTriggerCard:()=>({trigger:()=>{ calls++; }})};
  for(const value of [25,0,100])await d.queueTelemetry({measure_battery:value},now+=1000,true);
  assert.equal(calls,0);
  assert.throws(()=>d.systemStatusCondition('soc',{level:5,direction:'above'}));
});

// Fixed, independently specified traces exercise the real aggregate, ledger, SDK
// projection and explicit comparison. The simulated counters have unrelated origins.
async function energyReplay(t) {
  const { CounterComparison } = require('../.homeybuild/lib/stream5000CounterComparison');
  const phase = new CounterComparison();
  let now = 2000000;
  let nativeIn = 12000, nativeOut = 89000;
  t.mock.method(Date, 'now', () => now);
  const { device: d } = await harness(classes.Stream5000UnitDevice, { chargedWh: 300, dischargedWh: 600 });
  t.after(() => d.onUninit());
  t.mock.method(d.localSession, 'counterSample', async () => ({
    scope: 'same-group', firmware: 'synthetic',
    counters: {
      charged: { kWh: nativeIn / 1000, at: now - 1000 },
      discharged: { kWh: nativeOut / 1000, at: now - 1000 },
    },
  }));
  const check = op => phase.run(op, signal => d.readCounterComparison(signal));
  const feed = async (watts, seconds = 10) => {
    now += seconds * 1000;
    await d.queueTelemetry({ measure_power: watts }, now, true);
  };
  const pair = () => [d.values['meter_power.charged'], d.values['meter_power.discharged']];
  await feed(0, 0);
  return { d, check, feed, pair, counters: (input, output) => { nativeIn += input; nativeOut += output; } };
}

for (const key of ['charged', 'discharged']) {
  test('a recovered ' + key + ' tile write cannot certify an uninterrupted comparison', async t => {
    const { d, check, feed, pair, counters } = await energyReplay(t);
    assert.equal((await check('start')).status, 'started');
    const write = d.setCapabilityValue.bind(d);
    let failed = false;
    t.mock.method(d, 'setCapabilityValue', async (cap, value) => {
      if (cap === 'meter_power.' + key && !failed) {
        failed = true;
        throw Error('synthetic write failure');
      }
      return write(cap, value);
    });
    const charging = key === 'charged';
    await feed(charging ? 600 : -600, 60);
    assert.equal(failed, true);
    assert.deepEqual(pair(), [0.3, 0.6]);
    await feed(0, 10);
    counters(charging ? 10 : 0, charging ? 0 : 10);
    assert.deepEqual(pair(), charging ? [0.31, 0.6] : [0.3, 0.61]);
    assert.equal((await check('finish')).status, 'gap');
    assert.equal((await check('start')).status, 'started');
    await feed(0, 60);
    const verified = await check('finish');
    assert.equal(verified.status, 'compared');
    assert.equal(verified.rows.find(row => row.name === key).status, 'stationary');
  });
}

test('30-minute charge, idle and discharge replay keeps local lifetime evidence out of Homey balances', async t => {
  const { d, check, feed, pair, counters } = await energyReplay(t);
  const local = t.mock.method(d.localSession, 'snapshot', () => ({
    readings: { systemBatteryW: { value: -9000, source: 'local', ageSec: 1 } },
  }));
  assert.equal((await check('start')).status, 'started');
  for (const watts of [600, 0, -300]) {
    for (let i = 0; i < 60; i++) {
      await feed(watts);
      assert.equal(d.getLocalMonitoring().readings.systemBatteryW.value, -9000);
      await feed(watts, 0); // duplicate timestamp
    }
  }
  assert.equal(local.mock.callCount(), 180);
  const before = pair();
  assert.ok(Math.abs(before[0] - 0.4) < 1e-8);
  assert.ok(Math.abs(before[1] - 0.65) < 1e-8);
  counters(110, 48);
  const result = await check('finish');
  assert.equal(result.status, 'compared');
  assert.equal(result.homeySec, 1800);
  for (const [key, estimate, native] of [['charged', 100, 110], ['discharged', 50, 48]]) {
    const row = result.rows.find(r => r.name === key);
    assert.equal(row.status, 'measured');
    assert.equal(row.skewSec, 1);
    assert.ok(row.resolutionWh > 0);
    assert.ok(Math.abs(row.nativeWh - native) < 1e-8);
    assert.ok(Math.abs(row.integratedWh - estimate) < 1e-8);
    assert.ok(Math.abs(row.homeyWh - estimate) < 1e-8);
    assert.ok(Math.abs(row.differenceWh - (native - estimate)) < 1e-8);
  }
  assert.deepEqual(pair(), before);
});

test('an unobserved power interval cannot be filled from local lifetime totals', async t => {
  const { check, feed, counters, pair } = await energyReplay(t);
  assert.equal((await check('start')).status, 'started');
  await feed(600, 60);
  await feed(600, 181);
  await feed(-300, 60);
  counters(52, 11);
  assert.equal((await check('finish')).status, 'gap');
  assert.deepEqual(pair(), [0.31, 0.605]);
});

test('a retained target never supplies watts, Energy, counters, settings, a preview event or a Flow tag',async()=>{
  const {device:d}=await harness(classes.Stream5000UnitDevice,{},'ES21SYNTHETIC001');
  d.available=true;
  const events=[];
  d.homey.flow={getDeviceTriggerCard:id=>({trigger:async()=>events.push(id)})};
  const before=structuredClone([d.values,d.settings,d.store]);
  const read=()=>d.inspectControlState(new AbortController().signal);
  for (const target of [-100,0,300]) {
    d.localSession.controlStateSample=async()=>({version:'1.2.3.4',point:0,target,at:Date.now()});
    assert.equal((await read()).target,target);
  }
  assert.equal(d.latestPowerPreview(),undefined);
  assert.deepEqual(events,[]);
  assert.deepEqual([d.values,d.settings,d.store],before);
  let finish;
  d.localSession.controlStateSample=()=>new Promise(resolve=>{finish=resolve;});
  const result=read();
  await d.onUninit();
  finish({version:'1.2.3.4',point:0,target:0,at:Date.now()});
  await assert.rejects(result,/unavailable/);
  await assert.rejects(read(),/unavailable/);
});

test('power plan opt-in, local loss, changed account and teardown invalidate preview events without changing Energy',async t=>{
  const sn='ES21SYNTHETIC001', events=[];
  const {device:d}=await harness(classes.Stream5000UnitDevice,{},sn);
  d.available=true;
  let reads=0, current=true, account=true, now=Date.now();
  t.mock.method(Date,'now',()=>now);
  d.homey.flow={getDeviceTriggerCard:id=>({trigger:async(device,tags,state)=>events.push({id,tags,state})})};
  d.localSession.current=()=>current;
  d.localSession.previewSample=async()=>{
    reads++;
    return {snapshot:{at:now,last:now,version:'1.2.3.4',model:'ES21',values:{
      point:0,pointAfter:0,faults:0,connection:'onGrid',soc:0,floor:10,reserve:20,ceiling:90,
      availableCharge:500,chargeLimit:900,portInput:800,meterInput:600,inverterInput:700,
    }},current:()=>account};
  };
  const input={mode:'charge',minutes:10,watts:60,stopAt:80};
  await assert.rejects(d.previewPower(input),/disabled/);
  d.settings.local_power_preview=true;
  await assert.rejects(d.previewPower(input),/disabled/);
  assert.equal(reads,0);
  const direct=await d.previewPower(input,new AbortController().signal);
  assert.equal(direct.maxWh,10);
  assert.equal(events.length,0);
  assert.equal(d.latestPowerPreview(),undefined);
  d.settings.local_monitoring_enabled=true;
  const before=structuredClone([d.values,d.settings,d.store]);
  now+=11000;
  await d.previewPower(input);
  assert.equal(events.length,1);
  assert.equal(events[0].id,'stream_5000_power_previewed');
  assert.deepEqual(events[0].tags,{mode:'charge',watts:60,maxWh:10,soc:0});
  assert.equal(d.latestPowerPreview().id,events[0].state.id);
  account=false;
  assert.equal(d.latestPowerPreview(),undefined);
  account=true;
  now+=11000; await d.previewPower(input);
  current=false;
  assert.equal(d.latestPowerPreview(),undefined);
  await assert.rejects(d.previewPower(input),/unavailable/);
  current=true;
  now+=11000; await d.previewPower(input);
  assert.deepEqual([d.values,d.settings,d.store],before);
  await d.onUninit();
  assert.equal(d.latestPowerPreview(),undefined);
  await assert.rejects(d.previewPower(input),/unavailable/);
});

test('comparison omits a power update mid-application and readings from a previous delivery generation', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const { device } = await harness(classes.Stream5000UnitDevice);
  t.after(() => device.onUninit());
  await device.queueTelemetry({ measure_power: -200, 'measure_power.load': 700 }, now, true);
  const write = device.setCapabilityValue.bind(device);
  let release; let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(device, 'setCapabilityValue', async (key, value) => {
    await write(key, value);
    if (key === 'measure_power' && value === -300) { entered(); await pending; }
  });
  now += 1000;
  const apply = device.queueTelemetry({ measure_power: -300 }, now, true);
  await started;
  try {
    assert.equal(device.getCapabilityValue('measure_power'), -300);
    assert.equal(device.getComparisonReadings().systemBatteryW, undefined);
    assert.equal(device.getComparisonReadings().systemLoadW.value, 700);
  } finally { release(); await apply; }
  assert.deepEqual(device.getComparisonReadings().systemBatteryW, { value: -300, receivedAt: now });
  device.deliveryGeneration++;
  assert.deepEqual(device.getComparisonReadings(), {});
});

test('local preference and comparison leave the Home Battery as sole writer, including cloud return', async t => {
  let now = 100000, watts = 360, polls = 0;
  t.mock.method(Date, 'now', () => now);
  const sn = 'ES21SYNTHETIC001';
  const key = 'local_monitoring_enabled';
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  t.mock.method(local, 'readLocalMonitor', async () => {
    polls++;
    if (watts === null) throw Error('discovery');
    return { fields: { systemBatteryW: { value: watts, receivedAt: now } }, groupKey: 'test' };
  });
  const h = await harness(classes.Stream5000UnitDevice, {}, sn, {}, d => {
    d.homey.settings = { get: () => 'test' };
    d.homey.discovery = { getStrategy: () => ({ getDiscoveryResults: () => ({
      a: { id: sn, txt: { serial: sn }, address: '192.168.1.10', port: 502 },
    }) }) };
  });
  const d = h.device;
  t.after(() => d.onUninit());
  assert.equal(d.getLocalMonitoring(), null);
  await d.onSettings({ newSettings: { [key]: true }, changedKeys: [key] });
  d.settings[key] = true;
  const poll = [...h.intervals.values()].find(x => x.ms === 10000);
  const sample = async (advance, cloudPower) => {
    now += advance;
    if (cloudPower !== undefined) await d.queueTelemetry({ measure_power: cloudPower }, now, true);
    const baseline = structuredClone([d.values, d.store, d.options, d.settings]);
    poll.callback();
    await new Promise(resolve => setImmediate(resolve));
    const view = d.getLocalMonitoring(true);
    assert.deepEqual([d.values, d.store, d.options, d.settings], baseline);
    return view;
  };
  assert.equal((await sample(0, 720)).widgetPreference, 'preferLocal');
  const first = await sample(10000, 720);
  assert.equal(first.continuity.homeyInWh, 2);
  assert.equal(first.continuity.localInWh, 1);
  assert.equal(d.values['meter_power.charged'], 0.002);
  assert.equal(first.readings.systemBatteryW.value, 360);
  assert.equal(first.later[0].readings.systemBatteryW.value, 720);
  assert.equal(first.later[0].readings.systemBatteryW.source, 'app');
  d.settings.local_widget_cloud_only = true;
  const snapshot = () => d.getLocalMonitoring(true);
  assert.equal(snapshot().widgetPreference, 'cloudOnly');
  assert.equal(snapshot().continuity.homeyInWh, 2);
  assert.equal(polls, 3);
  d.settings.local_widget_cloud_only = false;
  const missing = await sample(10000);
  assert.equal(missing.continuity.unmatchedInWh, 1);
  assert.equal(d.values['meter_power.charged'], 0.002);
  const back = await sample(10000, 720);
  assert.equal(back.continuity.unmatchedInWh, 2);
  assert.equal(d.values['meter_power.charged'], 0.006);
  watts = null;
  const lost = await sample(10000, -360);
  assert.equal(lost.source, 'remote');
  assert.equal(lost.readings.systemBatteryW.value, -360);
  watts = -720;
  const resumed = await sample(20000, -360);
  assert.equal(resumed.health.recoveries, 1);
  assert.equal(resumed.continuity.homeyOutWh, 0);
  assert.equal(d.values['meter_power.discharged'], 0.003);
  assert.equal(d.values['meter_power.charged'], 0.006);
  d.values['meter_power.charged'] = 0;
  assert.equal(d.localComparisonTotals(), undefined);
});

async function pairedFlows(t) {
  let now = 100000, watts = 100, polls = 0;
  t.mock.method(Date, 'now', () => now);
  const sn = 'ES21SYNTHETIC001';
  const key = 'local_monitoring_enabled';
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  t.mock.method(local, 'readLocalMonitor', async () => {
    polls++;
    if (watts === null) throw Error('discovery');
    return { fields: { systemBatteryW: { value: watts, receivedAt: now } }, groupKey: 'test' };
  });
  const h = await harness(classes.Stream5000UnitDevice, {}, sn, {}, d => {
    d.homey.settings = { get: () => 'test' };
    d.homey.discovery = { getStrategy: () => ({ getDiscoveryResults: () => ({
      a: { id: sn, txt: { serial: sn }, address: '192.168.1.10', port: 502 },
    }) }) };
  });
  const d = h.device;
  const events = [];
  let settle;
  const pending = new Promise(resolve => { settle = resolve; });
  t.after(() => { settle(); return d.onUninit(); });
  d.homey.__ = k => k;
  d.homey.flow = { getDeviceTriggerCard: id => ({ trigger(device, tags, state) {
    if (id !== 'stream_5000_power_disagreement') return;
    events.push({ tags, state });
    return pending;
  } }) };
  assert.throws(() => d.compareBatteryPower(), /pairMissing/);
  await d.onSettings({ newSettings: { [key]: true }, changedKeys: [key] });
  d.settings[key] = true;
  const poll = [...h.intervals.values()].find(x => x.ms === 10000);
  return {
    device: d, events,
    advance(ms) { now += ms; },
    get polls() { return polls; },
    cloud: value => d.queueTelemetry({ measure_power: value }, now, true),
    card: () => d.compareBatteryPower(),
    async poll(value, concurrentCloud) {
      watts = value;
      const before = structuredClone([d.values, d.store, d.options, d.settings]);
      poll.callback();
      if (concurrentCloud) await concurrentCloud();
      await new Promise(resolve => setImmediate(resolve));
      if (!concurrentCloud) assert.deepEqual([d.values, d.store, d.options, d.settings], before);
    },
  };
}

test('diagnostic cards never poll, compare cloud to itself or count one receipt twice', async t => {
  const h = await pairedFlows(t);
  const { device: d, events } = h;
  let watts = 100;
  const sample = async () => {
    await h.cloud(-80);
    await h.poll(watts);
  };
  await sample();
  assert.equal(events.length, 0);
  h.advance(10000);
  await sample();
  assert.equal(events.length, 1);
  const count = h.polls;
  const result = { local_watts: 100, cloud_watts: -80, difference_watts: 180, receipt_gap_ms: 0 };
  assert.deepEqual(events[0].tags, result);
  assert.deepEqual(d.compareBatteryPower(), result);
  assert.equal(d.batteryDifferenceAbove(180), false);
  assert.equal(d.batteryDifferenceAbove(179), true);
  for (const n of ['0', null, -1, 0.5, NaN, Infinity, 100001]) {
    assert.throws(() => d.batteryDifferenceAbove(n), /thresholdInvalid/);
  }
  assert.equal(d.systemAlertCurrent('disagreement', {}, events[0].state), true);
  h.advance(1);
  await h.cloud(-80);
  assert.equal(d.systemAlertCurrent('disagreement', {}, events[0].state), false);
  assert.equal(h.polls, count);
  // A new MQTT session must not compare its first cloud packet to
  // a cached local sample from before the reconnect.
  await d.resetDeliverySession();
  h.advance(1);
  await h.cloud(-80);
  assert.throws(() => d.compareBatteryPower(), /pairMissingLocal/);
  const display = d.getLocalMonitoring(true);
  assert.equal(display.readings.systemBatteryW.value, 100);
  assert.equal(display.timing, 'reconnecting');
  assert.equal(display.differenceW, null);
  assert.equal(display.opposite, false);
  assert.ok(display.later.every(x => x.differenceW === null));
  h.advance(9998);
  await sample();
  assert.deepEqual(d.compareBatteryPower(), result);
  h.advance(10000);
  watts = null;
  await sample();
  assert.equal(d.getLocalMonitoring(true).source, 'remote');
  assert.throws(() => d.compareBatteryPower(), /pairMissing/);
  assert.throws(() => d.batteryDifferenceAbove(0), /pairMissing/);
  assert.equal(events.length, 1);
});

test('opposite readings alert when cloud trails each Modbus poll by one second', async t => {
  const h = await pairedFlows(t);
  await h.poll(100);
  h.advance(1000);
  await h.cloud(-80);
  assert.equal(h.card().difference_watts, 180);
  assert.equal(h.events.length, 0);
  h.advance(9000);
  await h.poll(100);
  assert.throws(h.card, /pairMissing/);
  h.advance(1000);
  await h.cloud(-80);
  assert.equal(h.card().difference_watts, 180);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].tags.receipt_gap_ms, 1000);
  assert.equal(h.device.systemAlertCurrent('disagreement', {}, h.events[0].state), true);
  assert.equal(h.polls, 3); // verification plus two scheduled reads
});

test('no alert when the cloud delay is exactly five seconds', async t => {
  const h = await pairedFlows(t);
  for (let i = 0; i < 3; i++) {
    await h.poll(100);
    h.advance(5000);
    await h.cloud(-80);
    assert.throws(h.card, /pairMissing/);
    h.advance(5000);
  }
  assert.equal(h.events.length, 0);
});

test('three cloud updates after each Modbus poll still give one vote per poll and re-arm on agreement', async t => {
  const h = await pairedFlows(t);
  for (const [watts, count] of [[-80,0],[-80,1],[-80,1],[80,1],[80,1],[-80,1],[-80,2]]) {
    await h.poll(100);
    for (let i = 0; i < 3; i++) {
      h.advance(1000);
      await h.cloud(watts + i);
      assert.equal(h.events.length, count);
    }
    h.advance(7000);
  }
});

test('a local-only poll between pairs or changed direction on a shared receipt breaks the streak', async t => {
  const h = await pairedFlows(t);
  for (const [updates, count] of [[[-80],0],[[],0],[[-80,30],0],[[-80],0],[[-80],1]]) {
    await h.poll(100);
    for (const cloud of updates) {
      h.advance(1000);
      await h.cloud(cloud);
      assert.equal(h.events.length, count);
    }
    h.advance(10000 - updates.length * 1000);
  }
});

test('adjacent 9.9 s polls wait for a distinct report at the edge of the five-second window', async t => {
  const h = await pairedFlows(t);
  await h.poll(100);
  h.advance(4999);
  await h.cloud(-80);
  h.advance(4901);
  await h.poll(100);
  // The previous cloud packet is still less than five seconds old. It
  // must neither fire the alert nor consume the new poll's single vote.
  assert.equal(h.events.length, 0);
  h.advance(4999);
  await h.cloud(-80);
  assert.equal(h.events.length, 1);
});

test('new Power events have to qualify again after a cloud reconnect', async t => {
  const h = await pairedFlows(t);
  await h.poll(100);
  h.advance(500);
  await h.cloud(-80);
  await h.device.resetDeliverySession();
  h.advance(500);
  await h.cloud(-80);
  assert.throws(h.card, /pairMissing/);
  h.advance(9000);
  await h.poll(100);
  h.advance(1000);
  await h.cloud(-80);
  assert.equal(h.events.length, 0);
  h.advance(9000);
  await h.poll(100);
  h.advance(1000);
  await h.cloud(-80);
  assert.equal(h.events.length, 1);
});

test('a cloud packet applied during a Modbus poll can complete just one vote', async t => {
  const h = await pairedFlows(t);
  for (let i = 0; i < 3; i++) {
    if (i) h.advance(10000);
    await h.poll(100, () => h.cloud(-80));
    assert.equal(h.device.values.measure_power, -80);
    assert.equal(h.card().difference_watts, 180);
    assert.equal(h.events.length, Math.min(i, 1));
  }
});

test('Advanced Flow distinguishes missing sources, receipt skew and fallback without polling', async t => {
  const h = await pairedFlows(t);
  await h.cloud(101); // start delivery before letting just this field expire
  h.advance(30000);
  await h.poll(104);
  assert.throws(h.card, /pairMissingCloud/);
  h.advance(4999);
  await h.cloud(101);
  assert.deepEqual(h.card(), { local_watts: 104, cloud_watts: 101, difference_watts: 3, receipt_gap_ms: 4999 });
  h.advance(1);
  await h.cloud(101);
  assert.throws(h.card, /pairMissingTiming/);
  assert.equal(h.device.getLocalMonitoring(true).timing, 'wide');
  h.advance(15000);
  assert.throws(h.card, /pairMissingLocal/);
  assert.equal(h.device.getLocalMonitoring(true).source, 'remote');
  h.advance(15000);
  assert.throws(h.card, /pairMissing$/);
  assert.equal(h.polls, 2);
  assert.equal(h.events.length, 0);
});

test('fictional battery events are default-off and never read the Modbus session, persist, or create live previews',async()=>{
  const {device:d}=await harness(classes.Stream5000UnitDevice,{},'ES21SYNTHETIC001');
  d.available=true;
  let sent=0;
  d.localSession.previewSample=()=>assert.fail('unexpected read');
  const args={scenario:'clear',strategy:'discharge',minutes:2,watts:50};
  const notify=async()=>{sent++;};
  await assert.rejects(d.simulateBattery(args,false,notify));
  d.settings.local_power_preview=true;
  const before=structuredClone([d.values,d.settings,d.store]);
  await d.simulateBattery(args,false,notify);
  assert.equal(sent,1);
  assert.equal(d.currentSimulation().result.watts,50);
  assert.equal(d.latestPowerPreview(),undefined);
  assert.deepEqual([d.values,d.settings,d.store],before);
  d.deliveryGeneration++;
  assert.equal(d.currentSimulation(),undefined);
  await d.onUninit();
  assert.equal(d.currentSimulation(),undefined);
  await assert.rejects(d.simulateBattery(args,false,notify));
});

test('power snapshot explains rejection and recovery without reusing fallback or polling', async t => {
  const h = await pairedFlows(t);
  const read = () => h.device.getPowerComparisonDiagnostics();
  await h.cloud(0);
  h.advance(30000);
  await h.poll(0);
  assert.deepEqual(read(), {
    localAgeMs: 0, cloudAgeMs: 30000, gapMs: 30000, localStatus: 'ready', cloudStatus: 'expired', result: 'cloud',
  });
  h.advance(5000);
  await h.cloud(20);
  const view = h.device.getLocalMonitoring(true);
  assert.deepEqual(view.powerComparison, read());
  assert.equal(view.powerComparison.result, 'timing');
  assert.throws(h.card, /pairMissingTiming/);
  h.advance(15000);
  assert.equal(read().localStatus, 'expired');
  assert.equal(read().localAgeMs, 20000);
  assert.equal(read().result, 'local');
  assert.throws(h.card, /pairMissingLocal/);
  await h.poll(10);
  await h.cloud(10);
  assert.equal(read().result, 'paired');
  assert.equal(read().gapMs, h.card().receipt_gap_ms);
  h.device.comparisonResetAt = Date.now();
  assert.equal(read().localStatus, 'reset');
  assert.throws(h.card, /pairMissingLocal/);
  h.device.applyingReadings.add('measure_power');
  assert.equal(read().cloudStatus, 'unapplied');
  assert.equal(read().result, 'both');
  h.device.applyingReadings.delete('measure_power');
  assert.equal(h.polls, 3);
  assert.equal(h.events.length, 0);
  h.device.settings.local_monitoring_enabled = false;
  assert.equal(read(), null);
});

test('replacing the local monitor retires pending votes and needs new cloud power before any comparison', async t => {
  const h = await pairedFlows(t);
  const d = h.device;
  await h.cloud(-50);
  await h.poll(60);
  assert.equal(d.getBatteryReliability().paired, 1);
  const before = h.polls;
  for (let i=0;i<12;i++) assert.equal(d.getBatteryReliability().paired, 1);
  assert.equal(h.polls, before);
  h.advance(9000);
  await h.cloud(-50);
  d.localSession.onRouteChange();
  h.advance(1000);
  await h.poll(70);
  assert.throws(h.card, /pairMissingCloud/);
  assert.equal(d.getLocalMonitoring(true).differenceW,null);
  assert.equal(d.getPowerComparisonDiagnostics().cloudStatus, 'reset');
  assert.equal(d.getBatteryReliability().paired, 0);
  await h.cloud(-60);
  assert.equal(h.events.length, 0);
  h.advance(10000);
  await h.poll(65);
  await h.cloud(-65);
  assert.equal(h.events.length, 1);
  assert.equal(d.getBatteryReliability().paired, 2);
  d.localSession.onRouteChange();
  assert.equal(d.systemAlertCurrent('disagreement', {}, h.events[0].state), false);
});

test('aggregate restores a rejected startup total without a battery report', async t => {
  let attempts = 0;
  const cap = 'meter_power.charged';
  const {device} = await harness(classes.Stream5000UnitDevice, {chargedWh:1250, dischargedWh:500}, undefined, {}, d => {
    const write = d.setCapabilityValue.bind(d);
    d.setCapabilityValue = async (key,value) => {
      if (key === cap && ++attempts === 1) throw Error('SDK not ready');
      return write(key,value);
    };
  });
  t.after(() => device.onUninit());
  assert.equal(attempts,1);
  assert.equal(device.values['meter_power.discharged'],0.5);
  await device.queueReadingExpiry();
  assert.equal(device.values[cap],1.25);
  assert.equal(device.values.measure_power,null);
  assert.equal(device.getAvailable(),false);
  await device.queueReadingExpiry();
  assert.equal(attempts,2);
  assert.equal(device.energyProjectionFailures,1);
});

test('a newer Homey battery floor appearing after initial restore cannot be lowered by a later packet', async t => {
  let now=100000;
  t.mock.method(Date,'now',()=>now);
  const {device} = await harness(classes.Stream5000UnitDevice, {chargedWh:1250,dischargedWh:500});
  await device.queueTelemetry({measure_power:300},now,true);
  device.values['meter_power.charged']=1.5;
  await device.queueReadingExpiry();
  now += 60000;
  await device.queueTelemetry({measure_power:300},now,true);
  assert.equal(device.values['meter_power.charged'],1.5,'no fill across the correction');
  assert.equal(device.ignoredEnergyGaps,1);
  now += 60000;
  await device.queueTelemetry({measure_power:300},now,true);
  assert.equal(device.values['meter_power.charged'],1.505);
  await device.onUninit();
  assert.equal(device.store.chargedWh,1505);
  assert.equal(device.store.dischargedWh,500);
});

test('settings read is cached and follows a verified main across relink, expiry and account changes', async t => {
  let now=100000, requests=0;
  t.mock.method(Date,'now',()=>now);
  const main='ES21TEST1111',member='ES21TEST2222';
  const api={epoch:1, read:async()=>{requests++;throw Error('unexpected remote action');}};
  const units=[];
  const u=await overviewHarness(classes.Stream5000PhysicalUnitDevice,main,api,units);
  units.push(u.device);
  const b=await overviewHarness(classes.Stream5000UnitDevice,member,api,units);
  t.after(async()=>{await b.device.onUninit();await u.device.onUninit();});
  const limit=n=>frame(group(10,Buffer.concat([varint(8),varint(n),varint(16),varint(5000)])));
  await u.emit(limit(1200)); await b.emit(limit(77));
  b.device.available=u.device.available=true;
  const read=()=>b.device.settingsEvidence(now)?.configuration?.values.maxGridOutputW?.value;
  assert.equal(read(),undefined);
  api.report={main,fields:{systemSoc:{value:0,receivedAt:now}}};
  assert.equal(read(),1200);
  assert.equal(b.device.settingsEvidence(now).anchor,member);
  api.report.main=member;
  assert.equal(read(),77);
  api.epoch++;
  assert.equal(read(),undefined);
  api.report.main=main;
  assert.equal(read(),undefined);
  now+=30000;
  assert.equal(b.device.settingsEvidence(now),undefined);
  assert.equal(requests,0);
});

test('aggregate re-anchors both directions when a small late correction arrives before the maintenance tick', async t => {
  let now=100000;
  t.mock.method(Date,'now',()=>now);
  for (const [key,cap,watts] of [['chargedWh','meter_power.charged',300],['dischargedWh','meter_power.discharged',-300]]) {
    const {device} = await harness(classes.Stream5000UnitDevice, {chargedWh:1250,dischargedWh:1250});
    try {
      await device.queueTelemetry({measure_power:watts},now,true);
      device.values[cap] = 1.251;
      now += 60000;
      await device.queueTelemetry({measure_power:watts},now,true);
      assert.equal(device.values[cap],1.251);
      assert.equal(device.ignoredEnergyGaps,1);
      assert.equal(device.coveredEnergyMs,0);
      now += 60000;
      await device.queueTelemetry({measure_power:watts},now,true);
      assert.equal(device.values[cap],1.256);
    } finally { await device.onUninit(); }
    assert.equal(device.store[key],1256);
  }
});

test('5000 preserves a visible total without publishing or saving a default for its missing partner', async () => {
  const {device} = await harness(classes.Stream5000UnitDevice, {}, undefined, {}, d => {
    d.values['meter_power.charged'] = 1.25;
  });
  try {
    await device.queueReadingExpiry();
    assert.equal(device.values['meter_power.discharged'], undefined);
    assert.equal(device.getEnergyDiagnostics().dischargedKWh, null);
    assert.equal(device.getEnergyDiagnostics().chargedKWh, 1.25);
  } finally { await device.onUninit(); }
  assert.equal(device.store.chargedWh, 1250);
  assert.equal(device.store.dischargedWh, undefined);
});

test('5000 unknown startup totals wait for actual battery power, explicit zero survives', async t => {
  const {device} = await harness(classes.Stream5000UnitDevice, {dischargedWh:0});
  t.after(() => device.onUninit());
  assert.equal(device.values['meter_power.discharged'], 0);
  await device.queueTelemetry({measure_temperature:22}, Date.now(), true);
  assert.equal(device.values['meter_power.charged'], undefined);
  await device.queueTelemetry({measure_power:0}, Date.now(), true);
  assert.equal(device.values['meter_power.charged'], 0);
  assert.equal(device.getEnergyDiagnostics().chargedKWh, 0);
});

test('5000 cannot replace an unknown structured checkpoint with a visible rounded total', async () => {
  const state = {version:2,wh:1299.8};
  const {device} = await harness(classes.Stream5000UnitDevice, {chargedWh:state}, undefined, {}, d => {
    d.values['meter_power.charged'] = 1.3;
  });
  try {
    await device.queueTelemetry({measure_power:200}, Date.now(), true);
    assert.equal(device.values.measure_power, 200);
    assert.equal(device.getEnergyDiagnostics().chargedKWh, null);
  } finally { await device.onUninit(); }
  assert.deepEqual(device.store.chargedWh,state);
});

test('missing cloud power interrupts a large Modbus difference before a new pair can classify it', async t => {
  const h = await pairedFlows(t);
  const d = h.device;
  await h.cloud(40);
  await h.poll(800);
  assert.equal(d.getBatteryReliability().difference500, 1);
  const original = d.cloudPowerPoint;
  d.cloudPowerPoint = () => undefined;
  d.observePowerPair();
  d.observePowerPair();
  d.cloudPowerPoint = original;
  h.advance(10000);
  await h.cloud(50);
  await h.poll(60);
  const report = d.getBatteryReliability();
  assert.equal(report.difference500Interrupted, 1);
  assert.equal(report.difference500NextUnder100, 0);
  assert.equal(report.paired, 2);
});

test('the support summary distinguishes replacing the reader from resetting cloud delivery', async t => {
  const h=await pairedFlows(t);
  const d=h.device;
  const a=d.getBatteryReliability();
  assert.ok(Number.isSafeInteger(a.monitorSession));
  assert.ok(Number.isSafeInteger(a.deliverySession));
  d.localSession.onRouteChange();
  const b=d.getBatteryReliability();
  assert.equal(b.monitorSession,a.monitorSession+1);
  assert.equal(b.deliverySession,a.deliverySession);
  await d.resetDeliverySession();
  const c=d.getBatteryReliability();
  assert.equal(c.deliverySession,b.deliverySession+1);
  assert.equal(c.monitorSession,b.monitorSession);
});

test('overlapping polls with a second cloud refresh agree on the next independent Flow vote and comparison',async t=>{
  const h=await pairedFlows(t);
  await h.poll(350);
  h.advance(50);await h.cloud(-240);
  h.advance(4949);await h.cloud(-260);
  h.advance(4901);await h.poll(350);
  assert.equal(h.events.length,0);
  assert.equal(h.device.getBatteryReliability().paired,1);
  h.advance(50);await h.cloud(350);
  const counts=h.device.getBatteryReliability();
  assert.equal(counts.paired,2);
  assert.equal(counts.difference500NextUnder100,1);
  assert.equal(counts.opposite,1);
  assert.equal(h.events.length,0);
});

test('one unavailable cloud source after an opposing pair breaks the partial disagreement vote', async t=>{
  const h=await pairedFlows(t);
  const d=h.device;
  await h.cloud(-600);
  await h.poll(600);
  // A scheduled local check sees an unavailable SDK reading before
  // the next Modbus poll is due. The last local field is still fresh.
  d.values.measure_power=null;
  h.advance(9700);await h.poll(600);
  assert.equal(h.polls,2);
  assert.equal(d.getBatteryReliability().oppositeInterrupted,1);
  h.advance(300);await h.cloud(-600);await h.poll(600);
  assert.equal(h.events.length,0);
  h.advance(10000);await h.cloud(-600);await h.poll(600);
  assert.equal(h.events.length,1);
});

test('losing local power, then both sources, cannot manufacture Energy or a disagreement on recovery',async t=>{
  const h=await pairedFlows(t);
  const d=h.device;
  const energy=()=>[d.values['meter_power.charged'],d.values['meter_power.discharged']];
  await h.cloud(0);await h.poll(0);
  const initial=energy();
  h.advance(10000);await h.cloud(360);await h.poll(-600);
  assert.deepEqual(energy(),[initial[0]+0.001,initial[1]]);
  assert.equal(h.events.length,0);
  h.advance(10000);await h.cloud(360);await h.poll(null);
  assert.equal(d.getLocalMonitoring(true).source,'remote');
  assert.equal(d.systemStatusCondition('source',{field:'power',source:'local'}),false);
  assert.throws(h.card,/pairMissingLocal/);
  const before=energy();
  assert.deepEqual(before,[initial[0]+0.002,initial[1]]);
  h.advance(30000);await h.poll(null);
  assert.equal(d.getLocalMonitoring(true).validMs,0);
  assert.throws(h.card,/pairMissing/);
  assert.deepEqual(energy(),before);
  await d.resetDeliverySession();
  h.advance(40000);await h.cloud(-360);await h.poll(600);
  assert.equal(h.events.length,0);
  assert.deepEqual(energy(),before,'first post-reconnect value anchors, no backfill');
  for(let i=0;i<20;i++)d.getLocalMonitoring(true);
  assert.deepEqual(energy(),before);
  h.advance(10000);await h.cloud(-360);await h.poll(600);
  assert.deepEqual(energy(),[before[0],before[1]+0.001]);
  assert.equal(h.events.length,1);
  assert.equal(h.polls,7);
});

test('a pending cloud write is neither an extra vote nor loss of a source before settlement',async t=>{
  const h=await pairedFlows(t);
  const d=h.device;
  await h.cloud(-270);
  await h.poll(310);
  const apply=d.setCapabilityValue.bind(d);
  let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const wait=new Promise(resolve=>{release=resolve;});
  t.mock.method(d,'setCapabilityValue',async(key,value)=>{
    if(key==='measure_power'&&value===-280){entered();await wait;}
    return apply(key,value);
  });
  h.advance(10000);
  const next=h.cloud(-280);
  await started;
  try {
    await h.poll(320);
    assert.throws(h.card,/pairMissingCloud/);
    assert.equal(h.events.length,0);
    assert.equal(d.getBatteryReliability().opposite,1);
  } finally { release();await next; }
  assert.equal(h.events.length,1);
  assert.equal(d.getBatteryReliability().oppositePersistedNext,1);
  assert.equal(d.getBatteryReliability().oppositeInterrupted,0);
  assert.equal(h.card().difference_watts,600);
});

test('a new main clears old meter references and pending alerts without dropping retained totals',async t=>{
  const h=await pairedFlows(t);
  const d=h.device;
  await h.cloud(-260);
  await h.poll(320);
  const totals=[d.values['meter_power.charged'],d.values['meter_power.discharged']];
  h.advance(1000);
  d.localSession.onRouteChange();
  assert.throws(h.card,/pairMissingCloud/);
  const v=d.getLocalMonitoring(true);
  assert.equal(v.reference,undefined);
  assert.ok(v.later.every(frame=>frame.reference===undefined));
  assert.deepEqual([d.values['meter_power.charged'],d.values['meter_power.discharged']],totals);
  h.advance(9000);
  await h.cloud(-240);
  await h.poll(320);
  assert.equal(h.events.length,0);
  assert.equal(d.getBatteryReliability().paired,1);
});

test('schedule disagreement is evaluated on applied power between watchdog ticks and cancels on shutdown',async(t)=>{
 let now=Date.UTC(2026,11,25,23,59);
 t.mock.method(Date,'now',()=>now);
 const {device}=await harness(classes.Stream5000UnitDevice);
 const events=[];
 device.homey.flow={getDeviceTriggerCard:id=>({trigger:async(d,tokens,state)=>{
   if(id==='stream_5000_window_activity')events.push(state);
 }})};
 device.homey.clock={getTimezone:()=>'UTC'};
 device.homey.app.stream5000OverviewEpoch=()=>2;
 device.energyReporter=()=>device.getData().sn;
 device.mainSettings=()=>({values:{
   mode:{value:'custom',stale:false,at:now},
   tasks:{value:[{enabled:true,startMinute:1380,endMinute:360,chargeW:300}],at:now,clockZone:'UTC',stale:false},
 }});
 try{
   for(let n=0;n<=12;n++){
     await device.queueTelemetry({measure_power:0,battery_charging_state:'idle'},now,true);
     if(n!==12)now+=10000;
   }
   assert.deepEqual(events.map(s=>s.change),['mismatch']);
   assert.equal(device.activityCurrent('mismatch',events[0]),true);
   assert.equal(device.activityCurrent('recovery',events[0]),false);
   now+=10000;
   await device.queueTelemetry({measure_power:150,battery_charging_state:'charging'},now,true);
   assert.deepEqual(events.map(s=>s.change),['mismatch','recovery']);
   assert.equal(device.activityCurrent('mismatch',events[0]),false);
   assert.equal(device.activityCurrent('recovery',events[1]),true);
 }finally{await device.onUninit();}
 assert.equal(device.activityCurrent('recovery',events[1]),false);
});

for (const source of ['startup', 'late', 'idle']) {
  test('5000 retains a confirmed zero across a blank restart from ' + source, async () => {
    const cap = 'meter_power.discharged';
    const {device} = await harness(classes.Stream5000UnitDevice, {}, undefined, {}, d => {
      if (source === 'startup') d.values[cap] = 0;
    });
    try {
      if (source === 'late') {
        device.values[cap] = 0;
        await device.queueReadingExpiry();
      }
      if (source === 'idle') await device.queueTelemetry({measure_power:0}, Date.now(), true);
    } finally { await device.onUninit(); }
    assert.equal(device.store.dischargedWh, 0);
    assert.equal(device.store.chargedWh, source === 'idle' ? 0 : undefined);
    const {device:next} = await harness(classes.Stream5000UnitDevice, {...device.store});
    try {
      assert.equal(next.values[cap], 0);
      assert.equal(next.values['meter_power.charged'], source === 'idle' ? 0 : undefined);
      assert.equal(next.energyCheckpoint.diagnostics().pending, false);
    } finally { await next.onUninit(); }
  });
}

test('a skipped local comparison cannot be counted as a resolution even with 100 ms tick jitter', async t => {
  const h = await pairedFlows(t);
  await h.cloud(40);
  await h.poll(800);
  h.advance(9900);
  await h.poll(850); // Cloud receipt outside the 5 s window.
  h.advance(9900);
  await h.cloud(40);
  await h.poll(41);
  const report = h.device.getBatteryReliability();
  assert.equal(report.paired, 2);
  assert.equal(report.difference500Interrupted, 1);
  assert.equal(report.difference500NextUnder100, 0);
});
